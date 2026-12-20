// Session control for the enforcing flat /vendor backend (Goggles N3): the boot launcher
// /vendor/tg_boot.sh starts the modded UI; the host triggers it through dji_services, reads the
// pid from /data/local/tmp/tg/ui.pid and stops it with /data/local/tmp/tg/stop.
import { BUILD_ID_SH, device, devPath, type FirmwareInfo, type FlatInstallConfig } from "./contract.ts";
import type { TgdStatus } from "./tgd.ts";
import { retrying, shOk, shq, type Device } from "./device.ts";
import { vendorIsRo, type ServiceRunner } from "./vendorpush.ts";

export const FLAT_STATE_DIR = "/data/local/tmp/tg";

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
/** The health check (docs/safety.md): the same UI still runs this long after it started, all modules
 *  loaded. A field so that tests can shorten it (like session.ts's watchTiming). */
export const flatTiming = { healthMs: device.limits.health_check_s * 1000 };
/** the launcher waits up to 60 s for the stock UI, then the health check */
export const FLAT_START_MS = 90_000;

/** The firmware an install was made on (BUILD_ID_SH). */
export const BUILD_FILE = devPath("state", device.files.build);
export const LAST_CRASH_FILE = devPath("state", device.files.last_crash);

export interface FlatSessionOpts {
  timeoutMs?: number;
  pollMs?: number;
  log?: (s: string) => void;
  /** stop: also wait for a launcher without a UI, and fail if its lock stays: our programs may still run (before files change) */
  quiesce?: boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function numField(line: string, key: string): number | null {
  const m = new RegExp(`(?:^|\\s)${key}=(-?\\d+)`).exec(line);
  return m ? Number.parseInt(m[1], 10) : null;
}

const LOCK = `${FLAT_STATE_DIR}/launch.lock`;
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
async function launcherEnded(dev: Device, pollMs: number, log: (s: string) => void, required = false): Promise<void> {
  if (!(await exists(dev, "launch.lock")) || await lockIsStale(dev)) return;
  log("waiting for the stock UI to be back…");
  for (const end = Date.now() + LAUNCHER_END_MS; Date.now() <= end;) {
    await defaultSleep(pollMs);
    if (!(await exists(dev, "launch.lock"))) return;
  }
  // it reaps the UI's programs before it lets go: until then they may run from our files
  if (required) throw new Error(`a launcher still holds ${LOCK} after ${LAUNCHER_END_MS / 1000} s, so programs of ours may still run: try again, or restart the goggles`);
  log("the last launcher still holds its lock; going on");
}

export async function flatSessionStatus(dev: Device): Promise<FlatSessionStatus> {
  const empty: FlatSessionStatus = { running: false, pid: null, loaded: null, expected: null, frames: null, healthy: false };
  const r = await dev.sh(`cat ${shq(`${FLAT_STATE_DIR}/ui.pid`)} 2>/dev/null`);
  const pid = Number.parseInt(r.out.trim(), 10);
  // a launcher holds its lock as long as its UI runs: after a restart ui.pid may be left without it
  if (!Number.isInteger(pid) || pid <= 0 || !(await exists(dev, "launch.lock")) || await lockIsStale(dev)) return empty;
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
  const timeoutMs = opts.timeoutMs ?? FLAT_START_MS;
  const pollMs = opts.pollMs ?? 250;
  const healthMs = flatTiming.healthMs;
  let st = await flatSessionStatus(dev);
  if (st.running && st.healthy) return st;
  await refuseKilled(dev);
  if (!st.running) await launcherEnded(dev, pollMs, log);
  log("starting the mods through /vendor/tg_boot.sh…");
  const cmd = `/system/bin/sh ${cfg.boot_script} start </dev/null >/dev/null 2>&1 &`;
  await runService(cmd);
  const deadline = Date.now() + timeoutMs, see = `see ${FLAT_STATE_DIR}/boot.log, ui.log and ${HEALTH_PATH}`;
  // The loader's first report is not the health check: the same UI must still run, healthy, after
  // the check's interval. Only then may an install drop the version it replaced.
  let seen = null as { pid: number; at: number } | null, told = false;
  while (Date.now() <= deadline) {
    await defaultSleep(pollMs);
    st = await retrying(dev, () => flatSessionStatus(dev), 4, log);
    if (!st.running || st.pid === null) {
      if (seen) throw new Error(`the modded UI (pid ${seen.pid}) ended before its ${healthMs / 1000} s health check (${see})`);
      continue;
    }
    if (!seen || seen.pid !== st.pid) { seen = { pid: st.pid, at: Date.now() }; told = false; }
    const since = seen.at;
    if (!st.healthy) continue;
    if (!told) {
      told = true;
      log(`modded UI running (pid ${st.pid}, ${st.loaded}/${st.expected} modules, ${st.frames} frames)${healthMs ? `; the full check follows at ${healthMs / 1000} s` : ""}`);
    }
    if (Date.now() - since >= healthMs) return st;
  }
  throw new Error(`the flat session did not become healthy within ${timeoutMs} ms (${see})`);
}

/** Stop the modded UI through the launcher's stop file and wait for its pid to disappear. */
export async function stopFlatSession(dev: Device, opts: FlatSessionOpts = {}): Promise<boolean> {
  const log = opts.log ?? (() => {});
  const timeoutMs = opts.timeoutMs ?? STOP_MS;
  const pollMs = opts.pollMs ?? 250;
  // stopping the UI may re-enumerate USB (device.ts): every read retries
  const status = () => retrying(dev, () => flatSessionStatus(dev), 4, log);
  if (!(await status()).running) {
    // no UI, but a launcher may still be reaping its programs, or starting one
    if (opts.quiesce) await launcherEnded(dev, pollMs, log, true);
    return false;
  }
  log("stopping the modded UI…");
  await dev.sh(`touch ${shq(`${FLAT_STATE_DIR}/stop`)}`);
  const deadline = Date.now() + timeoutMs;
  let gone = false;
  try {
    while (Date.now() <= deadline) {
      await defaultSleep(pollMs);
      if (!(await status()).running) { gone = true; break; }
    }
  } finally {
    await dev.sh(`rm -f ${shq(`${FLAT_STATE_DIR}/stop`)}`).catch(() => undefined);
  }
  if (!gone) throw new Error(`the modded UI did not stop within ${timeoutMs} ms`);
  await launcherEnded(dev, pollMs, log, opts.quiesce === true);
  return true;
}

const exists = async (dev: Device, name: string) => (await dev.sh(`test -e ${shq(`${FLAT_STATE_DIR}/${name}`)}`)).code === 0;
const readFile = async (dev: Device, path: string): Promise<string | null> => {
  const r = await dev.sh(`cat ${shq(path)} 2>/dev/null`);
  return r.code === 0 ? r.out.trim() : null;
};
const read = (dev: Device, name: string) => readFile(dev, `${FLAT_STATE_DIR}/${name}`);

/** The launcher's switches (device/runtime/n3boot/tg_boot.sh): BOOT, start at power-on is on;
 *  DISABLED, the kill switch, no start at all. */
async function setSwitch(dev: Device, name: "BOOT" | "DISABLED", on: boolean): Promise<void> {
  const path = shq(`${FLAT_STATE_DIR}/${name}`);
  await shOk(dev, on ? `umask 022; mkdir -p ${shq(FLAT_STATE_DIR)} && touch ${path} && sync` : `rm -f ${path} && sync`);
}
/** Throws while the kill switch is on: the launcher would do nothing, without a word. */
export async function refuseKilled(dev: Device): Promise<void> {
  if (await exists(dev, "DISABLED")) throw new Error("the kill switch is on (start at power-on is set to never): turn it off first");
}
export const setFlatKillSwitch = (dev: Device, on: boolean) => setSwitch(dev, "DISABLED", on);

async function builds(dev: Device): Promise<{ current: string; installed: string | null }> {
  return { current: (await dev.sh(`echo "${BUILD_ID_SH}"`)).out.trim(), installed: await readFile(dev, BUILD_FILE) };
}

/** The fixed command line the stock upgrade_test reader runs on the next boot (same tag and
 *  files as tgd plants on the Goggles 3): loads the N3 boot rc and sets the trigger property. */
export function bootTriggerPayload(cfg: Pick<FlatInstallConfig, "boot_rc">): string {
  return `/system/bin/setprop ctl.loadrc ${cfg.boot_rc}; /system/bin/setprop ${device.init.boot_trigger_property} 1; : ${device.init.payload_marker}`;
}

/** Whether the tag/block pair would make the stock reader run our fixed command line. */
export function flatTriggerPresent(tag: string, block: string, cfg: FlatInstallConfig): boolean {
  const payload = bootTriggerPayload(cfg);
  if (block !== payload) return false;
  const lines = tag.split("\n");
  const key = `upgrade_tag:${device.init.cache_tag_key}`;
  for (let i = 0; i + 1 < lines.length; i++) {
    if (lines[i] !== key || !lines[i + 1].startsWith("value:")) continue;
    const raw = lines[i + 1].slice("value:".length).trim().replace(/^0x/i, "");
    if (!/^[0-9a-f]+$/i.test(raw)) return false;
    return Number.parseInt(raw, 16) === new TextEncoder().encode(payload).length;
  }
  return false;
}

const TRIGGER_RESULT = "trigger.result";
async function callTrigger(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, mode: "arm" | "disarm"): Promise<string | null> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) throw new Error(`${fw.platform} does not use the flat /vendor layout`);
  await dev.sh(`rm -f ${shq(`${FLAT_STATE_DIR}/${TRIGGER_RESULT}`)}`).catch(() => undefined);
  await runService(`/system/bin/sh ${cfg.boot_script} ${mode} </dev/null >/dev/null 2>&1`);
  return read(dev, TRIGGER_RESULT);
}
export async function armFlatTrigger(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, log: (s: string) => void = () => {}): Promise<void> {
  const res = await callTrigger(dev, fw, runService, "arm");
  if (res === "ok") { log("boot trigger planted"); return; }
  throw new Error(res?.replace(/^error:\s*/, "") || "start at power-on could not plant the boot trigger");
}
export async function disarmFlatTrigger(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, log: (s: string) => void = () => {}): Promise<void> {
  const res = await callTrigger(dev, fw, runService, "disarm");
  if (res !== null && res !== "ok") throw new Error(res.replace(/^error:\s*/, ""));
  if (res === null) {
    // no answer from the launcher: removed only if /cache says so (a command that is not ours stays as it is)
    const planted = await triggerPlanted(dev, fw.flat!);
    if (planted === null) throw new Error("could not confirm that the boot trigger is gone: /cache is not readable");
    if (planted) throw new Error("the launcher did not remove the boot trigger");
  }
  log("boot trigger removed");
}

/** Start at power-on. Turning it on plants the /cache trigger and forgets the failed starts,
 *  so it also ends a pause; off removes the trigger again. */
export async function setFlatBootStart(dev: Device, fw: FirmwareInfo, on: boolean, runService: ServiceRunner, log: (s: string) => void = () => {}): Promise<void> {
  const build = on ? await builds(dev) : null;
  if (build?.installed && build.current !== build.installed)
    throw new Error("the goggles' firmware changed since the install: install again, then turn start at power-on on");
  if (on) {
    await armFlatTrigger(dev, fw, runService, log);
    await shOk(dev, `rm -f ${shq(`${FLAT_STATE_DIR}/attempts`)}`);
  } else {
    await disarmFlatTrigger(dev, fw, runService, log);
  }
  await setSwitch(dev, "BOOT", on);
}

/** Forget everything the launcher keeps (an uninstall). */
export const clearFlatBootState = (dev: Device) =>
  shOk(dev, `rm -f ${[...["BOOT", "DISABLED", "attempts", "last_boot", TRIGGER_RESULT].map((n) => `${FLAT_STATE_DIR}/${n}`), BUILD_FILE, LAST_CRASH_FILE].map(shq).join(" ")}`);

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

async function triggerPlanted(dev: Device, cfg: FlatInstallConfig): Promise<boolean | null> {
  const readTrigger = async (name: string) => {
    const r = await dev.sh(`cat ${shq(`${device.paths.cache_dir}/${name}`)} 2>&1`);
    if (r.code === 0) return { text: r.out };
    return /permission denied|operation not permitted|not readable/i.test(r.out) ? "unreadable" : null;
  };
  const tag = await readTrigger(device.files.cache_tag);
  if (tag === "unreadable") return null;
  if (tag === null) return false;
  const block = await readTrigger(device.files.cache_block);
  if (block === "unreadable") return null;
  if (block === null) return false;
  return flatTriggerPresent(tag.text, block.text, cfg);
}

/** tgd-shaped status for the flat /vendor backend (Goggles N3) from flat.index, the health report
 *  and the /cache boot trigger files, so the web overview/status UI works without tgd. Null when
 *  no flat install is present. */
export async function flatTgdStatus(dev: Device, fw: FirmwareInfo): Promise<TgdStatus | null> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) return null;
  let indexText: string;
  try { indexText = new TextDecoder().decode(await dev.pull(`${cfg.data_current}/flat.index`)); }
  catch { return null; }
  const info = parseFlatIndex(indexText);
  if (!info) return null;
  const session = await flatSessionStatus(dev);
  const disabled = await exists(dev, "DISABLED"), armed = await exists(dev, "BOOT");
  const mounts = await dev.sh("mount"), checking = session.running && await exists(dev, "launch.lock/checking");
  const tried = await read(dev, "attempts"), max = device.limits.boot_attempts_max;
  return {
    ok: true,
    tgd: "flat",
    installed: true,
    version: info.version,
    dir: cfg.data_current,
    mods: info.mods,
    other_versions: [],
    boot_start_installed: true,
    boot_trigger: await triggerPlanted(dev, cfg),
    armed,
    disabled,
    attempts: tried === null ? 0 : /^\d+$/.test(tried) ? Number(tried) : max,   // as the launcher reads it
    attempts_max: max,
    build: await builds(dev),
    last_boot: await read(dev, "last_boot"),
    last_crash: (await readFile(dev, LAST_CRASH_FILE))?.split("\n")[0] || null,
    session: {
      running: session.running,
      info: session.running ? `pid=${session.pid} loaded=${session.loaded}/${session.expected} frames=${session.frames} healthy=${session.healthy ? 1 : 0}${checking ? " checking=1" : ""}` : null,
      health: session.healthy ? "ok" : null,
    },
    stock_ui: (await dev.sh("getprop init.svc.dji_glasses")).out.trim(),
    vendor_ro: mounts.code === 0 && / \/vendor /.test(mounts.out) ? vendorIsRo(mounts.out) : null,
    ram: false,
    tree: null,
  };
}
