// SELinux for host connections: goggles that booted stock are made permissive once, when the ADB
// connection opens (docs/safety.md, I8). `setenforce 0` is not allowed there; toolya's method
// writes the enforce byte of the kernel's selinux_state through busybox devmem.
import { detectPlatform, device, firmware, firmwareFromBuild, firmwareFromIncremental, firmwareInfo, type FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";

export type SelinuxMode = "Enforcing" | "Permissive" | "unknown";

export async function selinuxMode(dev: Device): Promise<SelinuxMode> {
  // The ADB root shell (u:r:su:s0) may not read the mode while enforcing: both
  // getenforce and the sysfs file then say "Permission denied". A permissive
  // kernel denies nothing, so a denial itself means enforcing (seen on fw 01.00.1600).
  let denied = false;
  for (let i = 0; i < 3; i++) {
    const r = await dev.sh("getenforce 2>&1 || cat /sys/fs/selinux/enforce 2>&1");
    const t = r.out.trim();
    if (/^permissive$/i.test(t) || t === "0") return "Permissive";
    if (/^enforcing$/i.test(t) || t === "1") return "Enforcing";
    if (/permission denied/i.test(t)) denied = true;
  }
  return denied ? "Enforcing" : "unknown";
}

export function devmemScript(fw: FirmwareInfo): string {
  if (!fw.selinuxState.length) return ":";
  const addrs = fw.selinuxState.join(" ");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in ${firmware.selinux_signature.join("|")}) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 0x00; break;; esac; done`;
}

/** The one sentence for goggles that stayed enforcing: the warning when they connect and the
 *  error of every operation that needs permissive. */
export const stayedEnforcing = (fw: FirmwareInfo | undefined) =>
  `SELinux stays enforcing: ${fw && fw.platform !== device.platform ? `${fw.platform} ` : ""}firmware ${fw?.version ?? "unknown"} has no known selinux_state address; ` +
  "status, logs and the shell work, installing and starting the mods don't";

/** Detect the goggles' platform from Android product properties, preferring a known handshake hint. */
export async function detectDevicePlatform(dev: Device, hint?: string | null): Promise<string> {
  const fromHint = detectPlatform(hint);
  if (fromHint) return fromHint;
  const fromDevice = detectPlatform((await dev.sh("getprop ro.product.device")).out);
  if (fromDevice) return fromDevice;
  const fromName = detectPlatform((await dev.sh("getprop ro.product.name")).out);
  return fromName ?? device.platform;
}

/** Once per ADB connection: records the firmware and makes SELinux permissive until the next
 *  reboot; `dev.permissive` is false when the switch did not take. Both are set only once it
 *  finished, so a transport can mark the mode unknown (`permissive` false, no `firmware`). */
export async function connected(dev: Device, platformHint?: string | null): Promise<void> {
  const platform = await detectDevicePlatform(dev, platformHint);
  const build = (await dev.sh("getprop ro.dji.build.version")).out.trim();
  let version = firmwareFromBuild(build, platform);
  if (!version) {
    const incremental = (await dev.sh("getprop ro.build.version.incremental")).out.trim();
    version = firmwareFromIncremental(incremental, platform);
  }
  const fw = firmwareInfo(version, platform);
  let permissive = (await selinuxMode(dev)) === "Permissive";
  if (!permissive && fw.selinuxState.length) {
    await dev.sh(devmemScript(fw));
    permissive = (await settled(dev, "Permissive")) === "Permissive";
  }
  dev.firmware = fw;
  dev.permissive = permissive;
}

/** Refuses on goggles that stayed enforcing (`su` may not `runcon` into the session's domain,
 *  remount /vendor or write /cache), and while the mode is unknown. */
export function requirePermissive(dev: Device): void {
  if (dev.permissive !== false) return;
  if (dev.firmware?.runUnderEnforcing) return;   // N3: mods are built to run under enforcing
  throw new Error(dev.firmware ? stayedEnforcing(dev.firmware)
    : "the SELinux mode is not known: the ADB connection did not finish opening; reconnect");
}

/** The mode after a switch. Right after it the shell's answers can get lost for a few seconds
 * (the ADB shell's writes to adbd's socket were refused under enforcing), so
 * look again before giving up. */
async function settled(dev: Device, want: SelinuxMode): Promise<SelinuxMode> {
  let mode: SelinuxMode = "unknown";
  for (let i = 0; i < 30; i++) {
    mode = await selinuxMode(dev).catch(() => "unknown" as const);
    if (mode === want) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return mode;
}
