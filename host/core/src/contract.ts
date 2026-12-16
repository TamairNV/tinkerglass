// The device contract (contract/*.json), typed for TypeScript.
import device from "../../../contract/device.json" with { type: "json" };
import firmware from "../../../contract/firmware.json" with { type: "json" };

export { device, firmware };

export type FirmwareStatus = "supported" | "untested" | "unknown";

interface FirmwareEntry {
  status: string;
  build?: string;
  incremental?: string;
  boot_start?: boolean;
  boot_start_note?: string;
}

export interface AdbBlackboxConfig {
  sender: number;
  target: number;
  cmd_set: number;
  cmd_id: number;
  cmd_type: number;
  seq: number;
  payload_prefix: number[];
  command_prefix: string;
  max_client_bytes: number;
  adb_command: string;
  allowed_commands: string[];
  /** Run a pushed script in the session domain (zv300); see ElevateConfig. */
  elevate?: ElevateConfig;
}

/**
 * A fixed blackbox command that runs `script` as uid 0 in the session domain and leaves its output,
 * ended by a `__tg_elev_rc=<code>` line, in `out` once it finished. Both paths must be writable and
 * readable by root ADB. `command` must also be in `allowed_commands`.
 */
export interface ElevateConfig {
  script: string;
  out: string;
  command: string;
}

interface PlatformFirmware {
  name?: string;
  latest: string | null;
  selinux_state?: string[];
  /** true: mods run correctly under enforcing SELinux (started from the dji_services domain), so an enforcing
   *  device is not refused. For platforms with no known selinux_state address (N3). */
  run_under_enforcing?: boolean;
  adb_cmd_id: number | null;
  scan_cmd_ids?: number[];
  adb_blackbox?: AdbBlackboxConfig | null;
  firmware: Record<string, FirmwareEntry>;
}

const platforms = firmware.platforms as Record<string, PlatformFirmware>;

/** Platform IDs declared in contract/firmware.json (e.g. "zv902", "zv300"). */
export const KNOWN_PLATFORMS: readonly string[] = Object.keys(platforms);

const platformPatterns = KNOWN_PLATFORMS.map((id) => ({
  id,
  re: new RegExp(`(?:^|[^a-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`),
}));

/** Match a known platform ID from a DUML handshake device string or Android product property
 *  (e.g. "zv300", "e3t_zv300", "e3t_zv902"). First matching candidate wins; null when none match. */
export function detectPlatform(...candidates: (string | null | undefined)[]): string | null {
  for (const raw of candidates) {
    const s = raw?.trim().toLowerCase();
    if (!s) continue;
    for (const { id, re } of platformPatterns) if (s === id || re.test(s)) return id;
  }
  return null;
}

export interface FirmwareInfo {
  platform: string;              // DJI internal platform id, e.g. "zv902", "zv300"
  version: string | null;        // formal version from the DUML handshake, e.g. "01.00.1600"
  status: FirmwareStatus;
  latest: string | null;         // latest supported formal version on this platform (null when none yet)
  adbCmdId: number | null;
  scanCmdIds: number[];
  adbBlackbox: AdbBlackboxConfig | null;
  selinuxState: string[];
  /** see PlatformFirmware.run_under_enforcing */
  runUnderEnforcing: boolean;
  selinuxEnforceOffset: number;
  /** whether init on this firmware reads our .rc (boot start possible) */
  bootStart: boolean;
  bootStartNote?: string;
}

export function firmwareInfo(version: string | null, platform: string = device.platform): FirmwareInfo {
  const p = platforms[platform];
  const e = version ? p?.firmware[version] : undefined;
  return {
    platform,
    version,
    status: e ? (e.status === "supported" ? "supported" : "untested") : "unknown",
    latest: p?.latest ?? null,
    adbCmdId: p?.adb_cmd_id ?? null,
    scanCmdIds: p?.scan_cmd_ids ?? [],
    adbBlackbox: p?.adb_blackbox ?? null,
    selinuxState: p?.selinux_state ?? [],
    runUnderEnforcing: p?.run_under_enforcing === true,
    selinuxEnforceOffset: firmware.selinux_enforce_offset,
    bootStart: e?.boot_start === true,
    bootStartNote: e ? e.boot_start_note : "untested firmware",
  };
}

/** Device path of a file in a contract dir. */
export const devPath = (dir: keyof typeof device.paths, name?: string) =>
  name ? `${device.paths[dir]}/${name}` : device.paths[dir];

export const TGD = `${device.paths.current}/${device.files.tgd}`;

/** The command for an interactive root shell (web terminal, `tg dev shell` without a command).
 * DJI's /system/etc/mkshrc, which every interactive mksh runs, loops on `check_secure_debug` on
 * production units ("[sec_debug_state:206] secure debug value 0x0") and waits for a debug
 * password; ENV=/dev/null gives the shell an empty rc instead, and PS1 a prompt. */
export const INTERACTIVE_SHELL = `ENV=/dev/null PS1='tg:$PWD # ' exec ${device.paths.shell} -i`;

/** Formal version from the module build (ro.dji.build.version; the control link reports it joined with
 *  ro.build.display.id as "a|b", so only the part before "|" counts), when ADB is
 *  already on and no DUML handshake told us the formal version. */
export function firmwareFromBuild(build: string, platform: string = device.platform): string | null {
  const head = build.split("|")[0].trim();
  if (!head) return null;
  const fw = platforms[platform]?.firmware;
  if (!fw) return null;
  for (const [formal, e] of Object.entries(fw))
    if (e.build && e.build === head) return formal;
  return null;
}

/** Formal version from ro.build.version.incremental, used when ro.dji.build.version is not yet
 *  recorded for a platform/version in contract/firmware.json. */
export function firmwareFromIncremental(incremental: string, platform: string = device.platform): string | null {
  const v = incremental.trim();
  if (!v) return null;
  const fw = platforms[platform]?.firmware;
  if (!fw) return null;
  for (const [formal, e] of Object.entries(fw))
    if (e.incremental && e.incremental === v) return formal;
  return null;
}
