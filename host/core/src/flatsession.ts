// Session control for the enforcing flat /vendor backend (Goggles N3): the boot launcher
// /vendor/tg_boot.sh starts the modded UI; the host triggers it through dji_services, reads the
// pid from /data/local/tmp/tg/ui.pid and stops it with /data/local/tmp/tg/stop.
import { device, type FirmwareInfo } from "./contract.ts";
import { md5Hex } from "./gpshook.ts";
import type { TgdStatus } from "./tgd.ts";
import { shq, type Device } from "./device.ts";
import { vendorIsRo, type ServiceRunner } from "./vendorpush.ts";

export const FLAT_STATE_DIR = "/data/local/tmp/tg";
const BOOT_OFF_FILE = `${FLAT_STATE_DIR}/BOOT_OFF`;

export interface FlatSessionStatus {
  running: boolean;
  pid: number | null;
  loaded: number | null;
  expected: number | null;
  frames: number | null;
  /** launcher pid alive and the loader's health report says all modules loaded and the UI drew */
  healthy: boolean;
}

const HEALTH_PATH = "/data/tinkerglass/run/health";
const LAUNCHER_END_MS = 30000;
const STOP_MS = 45000;             // with analog running the UI and its programs took 15 s to end

export interface FlatSessionOpts {
  timeoutMs?: number;
  pollMs?: number;
  log?: (s: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function numField(line: string, key: string): number | null {
  const m = new RegExp(`(?:^|\\s)${key}=(-?\\d+)`).exec(line);
  return m ? Number.parseInt(m[1], 10) : null;
}

const LOCK = `${FLAT_STATE_DIR}/launch.lock`;
async function hasPath(dev: Device, path: string): Promise<boolean> {
  return (await dev.sh(`test -e ${shq(path)}`)).code === 0;
}

/** The launcher's lock is from before the last power-on: what it and ui.pid say is over. A launcher
 *  from before the lock named its boot says nothing here. */
async function lockIsStale(dev: Device): Promise<boolean> {
  const then = (await dev.sh(`cat ${shq(`${LOCK}/boot`)} 2>/dev/null`)).out.trim();
  if (!then) return false;
  const now = (await dev.sh(`cat ${shq("/proc/sys/kernel/random/boot_id")} 2>/dev/null`)).out.trim();
  return !!now && now !== then;
}

/** Wait until a launcher that is ending has put the stock UI back. Until then it holds its lock, and
 *  a new launcher leaves without a word (measured on fw 0900: up to 10 s after the modded UI's end). */
async function launcherEnded(dev: Device, pollMs: number, log: (s: string) => void): Promise<void> {
  if (!(await hasPath(dev, LOCK)) || await lockIsStale(dev)) return;
  log("waiting for the stock UI to be back…");
  for (const end = Date.now() + LAUNCHER_END_MS; Date.now() <= end;) {
    await defaultSleep(pollMs);
    if (!(await hasPath(dev, LOCK))) return;
  }
  log("the last launcher still holds its lock; going on");
}

export async function flatSessionStatus(dev: Device): Promise<FlatSessionStatus> {
  const empty: FlatSessionStatus = { running: false, pid: null, loaded: null, expected: null, frames: null, healthy: false };
  const r = await dev.sh(`cat ${shq(`${FLAT_STATE_DIR}/ui.pid`)} 2>/dev/null`);
  const pid = Number.parseInt(r.out.trim(), 10);
  // a launcher holds its lock as long as its UI runs: after a restart ui.pid may be left without it
  if (!Number.isInteger(pid) || pid <= 0 || !(await hasPath(dev, LOCK)) || await lockIsStale(dev)) return empty;
  let alive = (await dev.sh(`test -d /proc/${pid}`)).code === 0;
  if (!alive) {
    // Enforcing N3: the su shell cannot read /proc of dji_services processes, but the
    // launcher (same domain as the UI) writes ui.pid when it starts it and removes it
    // when it exits, so the matching file is the liveness signal there.
    const again = await dev.sh(`cat ${shq(`${FLAT_STATE_DIR}/ui.pid`)} 2>/dev/null`);
    alive = Number.parseInt(again.out.trim(), 10) === pid;
  }
  if (!alive) return empty;
  let loaded: number | null = null, expected: number | null = null, frames: number | null = null;
  const h = await dev.sh(`cat ${shq(HEALTH_PATH)} 2>/dev/null`);
  if (h.code === 0 && h.out.trim()) {
    const line = h.out.trim().split("\n").pop() ?? "";
    const hpid = numField(line, "pid");
    if (hpid === null || hpid === pid) {
      loaded = numField(line, "loaded"); expected = numField(line, "expected"); frames = numField(line, "frames");
    }
  }
  const healthy = loaded !== null && expected !== null && expected > 0 && loaded === expected && (frames ?? 0) > 0;
  return { running: true, pid, loaded, expected, frames, healthy };
}

/** Ask dji_services to run /vendor/tg_boot.sh detached (it waits for the stock UI itself) and wait
 *  until the launcher reports the modded UI's pid. */
export async function startFlatSession(
  dev: Device, fw: FirmwareInfo, runService: ServiceRunner, opts: FlatSessionOpts = {},
): Promise<FlatSessionStatus> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) throw new Error(`${fw.platform} does not use the flat /vendor layout`);
  const log = opts.log ?? (() => {});
  const timeoutMs = opts.timeoutMs ?? 20000;
  const pollMs = opts.pollMs ?? 250;
  let st = await flatSessionStatus(dev);
  if (st.running && st.healthy) return st;
  if (st.running) {
    log("stopping the unhealthy modded UI before starting it…");
    await stopFlatSession(dev, { log });
  } else await launcherEnded(dev, pollMs, log);
  log("starting the mods through /vendor/tg_boot.sh…");
  const cmd = `/system/bin/sh ${cfg.boot_script} start </dev/null >/dev/null 2>&1 &`;
  await runService(cmd);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    await defaultSleep(pollMs);
    st = await flatSessionStatus(dev);
    if (st.running && st.healthy) {
      log(`modded UI running (pid ${st.pid}, ${st.loaded}/${st.expected} modules, ${st.frames} frames)`);
      return st;
    }
  }
  throw new Error(`the flat session did not become healthy within ${timeoutMs} ms (see ${FLAT_STATE_DIR}/boot.log, ui.log and ${HEALTH_PATH})`);
}

/** Stop the modded UI through the launcher's stop file and wait for its pid to disappear. */
export async function stopFlatSession(dev: Device, opts: FlatSessionOpts = {}): Promise<boolean> {
  const log = opts.log ?? (() => {});
  const timeoutMs = opts.timeoutMs ?? STOP_MS;
  const pollMs = opts.pollMs ?? 250;
  if (!(await flatSessionStatus(dev)).running) return false;
  log("stopping the modded UI…");
  await dev.sh(`touch ${shq(`${FLAT_STATE_DIR}/stop`)}`);
  const deadline = Date.now() + timeoutMs;
  let gone = false;
  while (Date.now() <= deadline) {
    await defaultSleep(pollMs);
    if (!(await flatSessionStatus(dev)).running) { gone = true; break; }
  }
  await dev.sh(`rm -f ${shq(`${FLAT_STATE_DIR}/stop`)}`).catch(() => undefined);
  if (!gone) throw new Error(`the modded UI did not stop within ${timeoutMs} ms`);
  await launcherEnded(dev, pollMs, log);
  return true;
}

/** Boot kill switch (/data/local/tmp/tg/DISABLED): true disables the boot launcher, false clears it. */
export async function setFlatBootDisabled(dev: Device, disabled: boolean): Promise<void> {
  if (disabled) await dev.sh(`mkdir -p ${shq(FLAT_STATE_DIR)} && touch ${shq(`${FLAT_STATE_DIR}/DISABLED`)}`);
  else await dev.sh(`rm -f ${shq(`${FLAT_STATE_DIR}/DISABLED`)}`);
}

/** Start at power-on off, manual starts still allowed (the launcher's BOOT_OFF marker). */
export async function setFlatBootOff(dev: Device, off: boolean): Promise<void> {
  if (off) await dev.sh(`mkdir -p ${shq(FLAT_STATE_DIR)} && touch ${shq(BOOT_OFF_FILE)}`);
  else await dev.sh(`rm -f ${shq(BOOT_OFF_FILE)}`);
}

export interface FlatIndexInfo {
  version: string;
  id: string;
  mods: { id: string; version: string; kind: "core" | "mod" }[];
  vendor: string[];
  preload: string[];
}

/** Parse flat.index (written by makeFlatPlan): version, id, file/preload/mod lines. */
export function parseFlatIndex(text: string): FlatIndexInfo | null {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.includes("tinkerglass-flat 1")) return null;
  let version = "", id = "";
  const mods: FlatIndexInfo["mods"] = [], vendor: string[] = [], preload: string[] = [];
  for (const line of lines) {
    const f = line.split(/\s+/);
    if (f[0] === "version") version = f[1] ?? "";
    else if (f[0] === "id") id = f[1] ?? "";
    else if (f[0] === "mod" && f[1] && f[2]) mods.push({ id: f[1], version: f[2], kind: f[1].startsWith("core.") ? "core" : "mod" });
    else if (f[0] === "file" && f[1] === "vendor" && f[2]) vendor.push(f[2]);
    else if (f[0] === "preload" && f[1]) preload.push(f[1]);
  }
  return { version, id, mods, vendor, preload };
}

/** tgd-shaped status for the flat /vendor backend (Goggles N3) from flat.index, the health report
 *  and the gps boot-hook checksum, so the web overview/status UI works without tgd. Null when no
 *  flat install is present. */
export async function flatTgdStatus(dev: Device, fw: FirmwareInfo): Promise<TgdStatus | null> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) return null;
  let indexText: string;
  try { indexText = new TextDecoder().decode(await dev.pull(`${cfg.data_current}/flat.index`)); }
  catch { return null; }
  const info = parseFlatIndex(indexText);
  if (!info) return null;
  const session = await flatSessionStatus(dev);
  let gpsPatched = false;
  const wantMd5 = cfg.gps_md5_patched.toLowerCase();
  const md5out = await dev.sh(`md5sum ${shq(cfg.gps_lib)} 2>/dev/null`).catch(() => null);
  const md5m = md5out && md5out.code === 0 ? /^([0-9a-f]{32})\s/.exec(md5out.out.trim()) : null;
  if (md5m) gpsPatched = md5m[1] === wantMd5;
  else try { gpsPatched = md5Hex(await dev.pull(cfg.gps_lib)) === wantMd5; } catch { gpsPatched = false; }
  const disabled = (await dev.sh(`test -e ${shq(`${FLAT_STATE_DIR}/DISABLED`)}`).catch(() => ({ out: "", code: 1 }))).code === 0;
  const bootOff = (await dev.sh(`test -e ${shq(BOOT_OFF_FILE)}`).catch(() => ({ out: "", code: 1 }))).code === 0;
  const mounts = await dev.sh("mount").catch(() => ({ out: "", code: 1 }));
  const stock = await dev.sh("getprop init.svc.dji_glasses").catch(() => ({ out: "", code: 1 }));
  const crash = await dev.sh(`cat ${shq("/data/tinkerglass/run/crash")} 2>/dev/null`).catch(() => ({ out: "", code: 1 }));
  const lastCrash = crash.code === 0 && crash.out.trim() ? crash.out.trim().split("\n")[0] : null;
  return {
    ok: true,
    tgd: "flat",
    installed: true,
    version: info.version,
    dir: cfg.data_current,
    mods: info.mods,
    other_versions: [],
    boot_start_installed: gpsPatched,
    boot_trigger: gpsPatched,
    armed: gpsPatched && !disabled && !bootOff,
    disabled,
    attempts: 0,
    attempts_max: device.limits.boot_attempts_max,
    build: { current: info.version, installed: null },
    last_boot: null,
    last_crash: lastCrash,
    session: {
      running: session.running,
      info: session.running ? `pid=${session.pid} loaded=${session.loaded}/${session.expected} frames=${session.frames} healthy=${session.healthy ? 1 : 0}` : null,
      health: session.healthy ? "ok" : null,
    },
    stock_ui: stock.out.trim(),
    vendor_ro: mounts.code === 0 && / \/vendor /.test(mounts.out) ? vendorIsRo(mounts.out) : null,
    ram: false,
    tree: null,
  };
}
