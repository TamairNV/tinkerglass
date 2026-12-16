// Shell commands in the session domain (init.session_domain, u:r:dji_services:s0) on goggles whose
// SELinux stays enforcing (Goggles N3, zv300). There root ADB (u:r:su:s0) may neither `runcon` into
// that domain nor write /vendor or run what is on it, so everything tgd does goes through here.
//
// The way in is dji_blackbox's log export (DUML 19/31), which runs its client string in a shell as
// uid 0 in that domain. Its string is capped at 254 bytes and only allow-listed strings are sent,
// so the command is always the same (contract adb_blackbox.elevate.command): it runs a script the
// host pushed over ADB first and leaves the script's output and exit code in a file, which the host
// reads back over ADB. The command backgrounds itself, so the export answers at once and is not
// left busy by a long script.

import type { ElevateConfig, FirmwareInfo } from "./contract.ts";
import { shq, sleep, type Device, type ShellResult } from "./device.ts";

/**
 * Send the allow-listed blackbox command `cmd`. Resolves with the status byte of the answer, or
 * null when none came (the command may still have run).
 */
export type BlackboxSend = (cmd: string) => Promise<number | null>;

export const BLACKBOX_OK = 0x00;
/** grep found nothing in `busybox df`: the shell still ran our part */
export const BLACKBOX_GREP_MISS = 0xe8;
export const BLACKBOX_BUSY = 0xd7;
export const BLACKBOX_NO_HANDLER = 0xe0;

export const ID_MARK = "__tg_elev_id=";
export const RC_MARK = "__tg_elev_rc=";

export interface ElevateOpts {
  /** how long to wait for the script to finish (default 60 s; a commit can take a while) */
  timeoutMs?: number;
  /** pause between reads of the output file (default 250 ms) */
  pollMs?: number;
  /** tries while dji_blackbox answers busy (default 6) */
  busyTries?: number;
}

/** The elevate config when this firmware needs it (it stays enforcing), else null. */
export function elevateConfig(fw?: FirmwareInfo): ElevateConfig | null {
  return fw?.runUnderEnforcing ? fw.adbBlackbox?.elevate ?? null : null;
}

/** Whether commands for the session domain must go through the blackbox on `dev`. */
export const needsElevation = (dev: Device) => elevateConfig(dev.firmware) !== null;

/** The script pushed for `cmd`: names the run first, so a stale output file is never taken. */
export function elevateScript(id: string, cmd: string): string {
  return `echo ${ID_MARK}${id}\n${cmd}\n`;
}

/**
 * The result in the output file of run `id`, or null when the file is not this run's or not
 * finished. The command writes one line ("s") before the script's output and the exit code after it.
 */
export function parseElevated(raw: string, id: string): ShellResult | null {
  const text = raw.replace(/\r/g, "");
  const idAt = text.indexOf(`${ID_MARK}${id}\n`);
  const rcAt = text.lastIndexOf(RC_MARK);
  if (idAt < 0 || rcAt < idAt) return null;
  const code = Number.parseInt(text.slice(rcAt + RC_MARK.length), 10);
  if (Number.isNaN(code)) return null;
  return { out: text.slice(idAt + ID_MARK.length + id.length + 1, rcAt), code };
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

/** One run at a time per device: they share the script and output paths. */
const queues = new WeakMap<Device, Promise<unknown>>();

/** Run `cmd` as uid 0 in the session domain through `send`. Never throws for a non-zero exit. */
export function elevatedSh(dev: Device, send: BlackboxSend, cmd: string, opts: ElevateOpts = {}): Promise<ShellResult> {
  const prev = queues.get(dev) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => runOnce(dev, send, cmd, opts));
  queues.set(dev, run);
  return run;
}

async function runOnce(dev: Device, send: BlackboxSend, cmd: string, opts: ElevateOpts): Promise<ShellResult> {
  const cfg = elevateConfig(dev.firmware);
  if (!cfg) throw new Error(`${dev.firmware?.platform ?? "this platform"} has no elevated shell`);
  const { timeoutMs = 60_000, pollMs = 250, busyTries = 6 } = opts;
  const id = randomId();
  const out = shq(cfg.out), script = shq(cfg.script);
  await dev.sh(`rm -f ${out}`);
  await dev.push(cfg.script, new TextEncoder().encode(elevateScript(id, cmd)), 0o644);
  try {
    for (let i = 0; ; i++) {
      const st = await send(cfg.command);
      if (st === BLACKBOX_NO_HANDLER) throw new Error("dji_blackbox has no log export handler on this firmware (reply 0xe0)");
      if (st !== BLACKBOX_BUSY) break;
      if (i + 1 >= busyTries) throw new Error("dji_blackbox stayed busy (reply 0xd7)");
      await sleep(500);
    }
    const end = Date.now() + timeoutMs;
    for (;;) {
      const r = await dev.sh(`cat ${out} 2>/dev/null`);
      const res = r.code === 0 ? parseElevated(r.out, id) : null;
      if (res) return res;
      if (Date.now() >= end) throw new Error(`no answer from the session domain within ${Math.round(timeoutMs / 1000)} s`);
      await sleep(pollMs);
    }
  } finally {
    // the script may carry a config value: never left behind
    await dev.sh(`rm -f ${script} ${out}`).catch(() => {});
  }
}

/**
 * Run `cmd` in the session domain: through the blackbox where the root shell cannot get there
 * (zv300), else in the root shell as before (Goggles 3: permissive, tgd switches domains itself).
 */
export async function sessionSh(dev: Device, cmd: string, opts?: ElevateOpts): Promise<ShellResult> {
  if (!needsElevation(dev)) return dev.sh(cmd);
  if (!dev.blackbox)
    throw new Error("this command needs the goggles' DUML USB interface as well as ADB (SELinux stays enforcing on this model)");
  return elevatedSh(dev, dev.blackbox, cmd, opts);
}
