// SELinux for host connections: goggles that booted stock are made permissive by the host's own
// server (core.link --socket) before it serves, through the kernel's enforce byte (docs/safety.md,
// I8); it refuses to serve when that does not take. Here: the firmware a connection records, and
// the refusal hosts show (once, without retrying: a retry cannot change it).
import { firmwareFromBuild, firmwareInfo, type FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";

/** Why goggles that stayed enforcing are refused: everything of ours needs permissive (the
 *  server may not run tgd in the session's domain, remount /vendor, write /cache or reach our tree). */
export const stayedEnforcing = (fw: FirmwareInfo | undefined) =>
  `SELinux stays enforcing: firmware ${fw?.version ?? "unknown"} has no known selinux_state address, ` +
  "so tinkerglass cannot switch it to permissive and does not work with these goggles. " +
  (fw?.status === "supported" ? "Restart the goggles and connect again."
    : `It is tested on firmware ${fw?.latest ?? "?"}: update the goggles to it with DJI Fly, or wait for a tinkerglass that knows this firmware.`);

/** The host's server refused to serve: SELinux stayed enforcing (it said `enforcing`, exit 3). */
export class StaysEnforcing extends Error {
  constructor(fw: FirmwareInfo | undefined) { super(stayedEnforcing(fw)); this.name = "StaysEnforcing"; }
}

/** Once per ADB connection: records the firmware. `firmware` is set only once it finished, so a
 *  transport can mark a connection that is not set up yet (no `firmware`). */
export async function connected(dev: Device): Promise<void> {
  dev.firmware = firmwareInfo(firmwareFromBuild((await dev.sh("getprop ro.dji.build.version")).out.trim()));
}
