// SELinux for host connections: goggles that booted stock are made permissive once, when the ADB
// connection opens (docs/safety.md, I8). `setenforce 0` is not allowed there; toolya's method
// writes the enforce byte of the kernel's selinux_state through busybox devmem.
import { firmware, firmwareFromBuild, firmwareInfo, type FirmwareInfo } from "./contract.ts";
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
  const addrs = fw.selinuxState.join(" ");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in ${firmware.selinux_signature.join("|")}) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 0x00; break;; esac; done`;
}

/** Why goggles that stayed enforcing are refused: everything of ours needs permissive (`su` may
 *  not `runcon` into the session's domain, remount /vendor, write /cache or reach our tree). */
export const stayedEnforcing = (fw: FirmwareInfo | undefined) =>
  `SELinux stays enforcing: firmware ${fw?.version ?? "unknown"} has no known selinux_state address, ` +
  "so tinkerglass cannot switch it to permissive and does not work with these goggles. " +
  (fw?.status === "supported" ? "Restart the goggles and connect again."
    : `It is tested on firmware ${fw?.latest ?? "?"}: update the goggles to it with DJI Fly, or wait for a tinkerglass that knows this firmware.`);

/** Once per ADB connection: makes SELinux permissive until the next reboot and records the
 *  firmware; throws `stayedEnforcing` when the switch did not take. `firmware` is set only once it
 *  finished, so a transport can mark a connection that is not set up yet (no `firmware`). */
export async function connected(dev: Device): Promise<void> {
  const fw = firmwareInfo(firmwareFromBuild((await dev.sh("getprop ro.dji.build.version")).out.trim()));
  if ((await selinuxMode(dev)) !== "Permissive") {
    await dev.sh(devmemScript(fw));
    if ((await settled(dev, "Permissive")) !== "Permissive") throw new Error(stayedEnforcing(fw));
  }
  dev.firmware = fw;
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
