// Client for the on-device tgd binary (all commands print one JSON object).
import { TGD, device } from "./contract.ts";
import { shq, type Device } from "./device.ts";
import { ModKind, SessionMode, type LoaderHealth, type SessionInfo, type TgdStatus as LinkTgdStatus } from "./gen/tinkerglass-control.ts";

export interface TgdStatus {
  ok: true;
  tgd: string;
  installed: boolean;
  version?: string;
  dir?: string;
  index_error?: string;
  mods?: { id: string; version: string; kind: "core" | "mod" }[];
  other_versions: string[];
  boot_start_installed: boolean;
  /** the /cache trigger is planted for the next boot; null: the ADB shell may not read /cache
   * under enforcing */
  boot_trigger: boolean | null;
  armed: boolean;
  disabled: boolean;
  attempts: number;
  attempts_max: number;
  build: { current: string; installed: string | null };
  last_boot: string | null;
  last_crash: string | null;
  /** run/session and the loader's run/health; null while no session runs */
  session: { running: boolean; info: SessionInfo | null; health: LoaderHealth | null };
  stock_ui: string;
  vendor_ro: boolean | null;
  /** RAM try mounted over the vendor root */
  ram: boolean;
  /** first problem in the directory tree (read-only check), null when fine */
  tree: string | null;
  /** tinkerglass USB mode (own control 0, control 1 and video interfaces; ADB without DUML):
   * enabled = the setting, applied at boot start; active = the goggles are in it now.
   * Absent from older tgd versions. */
  usb?: { enabled: boolean; active: boolean };
  /** the goggles' own battery, from the pack's MCU report (the log line dji_sys keeps);
   * null while no report was read, absent from older tgd versions. `temp_c10`: tenths of °C */
  battery?: { soc: number; charging: boolean; temp_c10: number } | null;
}

/** The control link's TgdStatus in the shape of tgd's JSON (null where the JSON has null). */
export function fromLink(s: LinkTgdStatus): TgdStatus {
  const opt = (v = "") => v || null;
  return {
    ok: true,
    tgd: s.tgd,
    installed: s.installed,
    ...(s.installed
      ? { version: s.version, dir: s.dir, mods: s.mods.map((m) => ({ id: m.id, version: m.version, kind: m.kind === ModKind.CORE ? "core" : "mod" })) }
      : s.indexError ? { index_error: s.indexError } : {}),
    tree: opt(s.tree),
    ram: s.ram,
    other_versions: s.otherVersions,
    boot_start_installed: s.bootStartInstalled,
    boot_trigger: s.bootTrigger ?? null,
    armed: s.armed,
    disabled: s.disabled,
    attempts: s.attempts,
    attempts_max: s.attemptsMax,
    usb: { enabled: !!s.usb?.enabled, active: !!s.usb?.active },
    build: { current: s.build?.current ?? "", installed: opt(s.build?.installed) },
    last_boot: opt(s.lastBoot),
    last_crash: opt(s.lastCrash),
    battery: s.battery ? { soc: s.battery.soc, charging: s.battery.charging, temp_c10: s.battery.tempC10 } : null,
    session: { running: !!s.session?.running, info: s.session?.info ?? null, health: s.session?.health ?? null },
    stock_ui: s.stockUi,
    vendor_ro: s.vendorRo ?? null,
  };
}

/** tgd's JSON line, as the ADB shell gets it: run/session and run/health as their text */
export type TgdJson = Omit<TgdStatus, "session"> & { session: { running: boolean; info: string | null; health: string | null } };

/** "a=1 b=2" → { a: 1, b: 2 } (numbers only; anything else is left out) */
export function kv(line: string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of (line ?? "").matchAll(/([a-z_]+)=(-?\d+)/g)) out[m[1]] = Number(m[2]);
  return out;
}

/** tgd's JSON in the link's shape: the run/session and run/health lines read as tgd reads them */
export function fromJson(j: TgdJson): TgdStatus {
  const { running, info, health } = j.session;
  const i = kv(info), h = kv(health), mode = /mode=(\w+)/.exec(info ?? "")?.[1];
  return {
    ...j,
    session: {
      running,
      info: info ? {
        mode: mode === "boot" ? SessionMode.BOOT : mode === "start" ? SessionMode.START : SessionMode.UNSPECIFIED,
        tgdPid: i.tgd ?? 0, uiPid: i.ui ?? 0, startedMs: i.started ?? 0, healthy: i.healthy === 1,
        dir: /dir=(\S+)/.exec(info)?.[1] ?? "",
      } : null,
      health: health ? { pid: h.pid ?? 0, loaded: h.loaded ?? 0, expected: h.expected ?? -1, frames: h.frames ?? -1, seconds: h.t ?? 0 } : null,
    },
  };
}

export type TgdResult = { ok: true; [k: string]: unknown } | { ok: false; error: string };

export async function tgd(dev: Device, args: string, bin = TGD): Promise<TgdResult> {
  const r = await dev.sh(`${bin} ${args} 2>&1`);
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  // a config reply carries passwords: never repeated in an error, whole or cut short
  const raw = args.startsWith("config") ? "" : r.out.trim().slice(-200);
  if (!line) return { ok: false, error: `tgd ${args.split(" ")[0]}: no answer (${raw || `exit ${r.code}`})` };
  try {
    return JSON.parse(line) as TgdResult;
  } catch {
    return { ok: false, error: `tgd ${args.split(" ")[0]}: bad answer (${line.length} bytes, not JSON)` };
  }
}

export async function tgdOk(dev: Device, args: string, bin = TGD): Promise<Record<string, unknown>> {
  const r = await tgd(dev, args, bin);
  if (!r.ok) throw new Error(r.error);
  return r;
}

/** null when tinkerglass is not installed (no tgd on the goggles). */
export async function status(dev: Device): Promise<TgdStatus | null> {
  // one round trip: whether tgd is there, and its status
  const r = await dev.sh(`if [ -x ${shq(TGD)} ]; then ${TGD} status 2>&1; else echo ${NO_TGD}; fi`);
  if (r.out.includes(NO_TGD)) return null;
  const line = r.out.trim().split("\n").filter((l) => l.startsWith("{")).pop();
  if (!line) throw new Error(`tgd status: no answer (${r.out.trim().slice(-200) || `exit ${r.code}`})`);
  const j = JSON.parse(line) as TgdResult;
  if (!j.ok) throw new Error(j.error);
  return fromJson(j as unknown as TgdJson);
}
const NO_TGD = "TG_NO_TGD";

export const isHealthy = (s: TgdStatus | null) => !!s?.session.running && !!s.session.info?.healthy;

/** The module the last crash points at, from "…; suspect=<id>; …" */
export function suspect(s: TgdStatus | null): string | null {
  const m = s?.last_crash?.match(/suspect=([A-Za-z0-9._-]+)/);
  return m && m[1] !== "unknown" ? m[1] : null;
}

export async function log(dev: Device, lines = 300): Promise<string> {
  const r = await tgd(dev, `log -n ${lines}`);
  return r.ok ? String(r.log ?? "") : "";
}

export async function journal(dev: Device, text: string): Promise<void> {
  await tgd(dev, `journal ${shq(text.replace(/[\r\n]/g, " ").slice(0, 300))}`);
}

/** Start a session now, the way boot does: `tgd` (and with it the modded UI, the mods and
 * the apps) in the stock UI's domain (`su` may `runcon` into it only while permissive). init only
 * knows our service after the boot trigger made it parse the rc, and `setprop` reports success
 * either way, so `ctl.start` is no path here. */
export async function start(dev: Device): Promise<void> {
  await tgdOk(dev, "start --detach", `runcon ${device.init.session_domain} ${TGD}`);
}

/** Put the goggles into the tinkerglass USB mode now, without a power-on start (the mode a boot
 * start enters by itself). `tgd usb switch` runs in the session's domain like `start` (init's
 * property service only lets that domain change the USB config), answers first and switches
 * about three seconds later, which ends this ADB connection: the goggles come back as the same
 * USB device with the control interfaces, and stay in the mode until the next power-cycle. */
export async function switchUsb(dev: Device): Promise<{ switching: boolean }> {
  const r = await tgd(dev, "usb switch", `runcon ${device.init.session_domain} ${TGD}`);
  if (!r.ok) throw new Error(r.error);
  return { switching: r.switching === true };
}
