// The backend of the Goggles N3 (see backend.ts): SELinux stays enforcing there, so files go flat
// into /vendor through dji_services, the rest to /data/tinkerglass/current, and a launcher starts
// the mods. tgd is used for the mods' settings only, so that they keep their one writer.
import type { Backend, BootOpts, HostOpts } from "./backend.ts";
import { device, devPath, type FirmwareInfo, type FlatInstallConfig } from "./contract.ts";
import { shq, shOk, type Device } from "./device.ts";
import { flatBinName } from "./flat.ts";
import { installFlat, readFlatSnapshot, rollbackFlat, sweepFlat, uninstallFlat } from "./flatinstall.ts";
import { FLAT_START_MS, FLAT_STATE_DIR, clearFlatBootState, flatTgdStatus, refuseKilled, setFlatBootStart, setFlatKillSwitch, startFlatSession, stopFlatSession } from "./flatsession.ts";
import { readInstalledModsFrom } from "./mod/installed.ts";
import { makePlan } from "./plan.ts";
import { requireInstallable } from "./selinux.ts";
import { suspect, tgd, type TgdResult } from "./tgd.ts";
import type { ServiceRunner } from "./vendorpush.ts";

const SESSION_TIMEOUT_MS = FLAT_START_MS;
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

function layout(dev: Device): { fw: FirmwareInfo; cfg: FlatInstallConfig } {
  const fw = dev.firmware;
  if (!fw?.flat) throw new Error(`${fw?.platform ?? "this platform"} does not use the flat /vendor layout`);
  return { fw, cfg: fw.flat };
}

/** Runs `fn` with the service channel open. */
async function withService<T>(o: HostOpts, what: string, fn: (run: ServiceRunner) => Promise<T>): Promise<T> {
  if (!o.service) throw new Error(`${what} needs the goggles' dji_services channel over USB`);
  const channel = await o.service();
  try { return await fn(channel.run); } finally { await channel.close(); }
}

/** tgd, from a copy under /data: the ADB shell (su) may read the programs in /vendor but not
 *  execute them (measured on 01.00.0900). The copy is renewed when it differs. */
function flatTgd(dev: Device, args: string): Promise<TgdResult> {
  const { cfg } = layout(dev), bin = flatBinName(device.files.tgd, cfg), copy = `${cfg.data_current}/tgd`;
  const renew = `cmp -s ${bin} ${copy} || ( umask 022; cp ${bin} ${copy}.$$ && chmod 755 ${copy}.$$ && mv -f ${copy}.$$ ${copy} )`;
  return tgd(dev, args, `${renew}; TG_CURRENT_DIR=${cfg.data_current} ${copy}`);
}

async function config(dev: Device, args: string): Promise<Record<string, unknown>> {
  const r = await flatTgd(dev, `config ${args}`);
  if (!r.ok) throw new Error(r.error);
  return r;
}

/** Start at power-on is the /cache sentinel command (arm/disarm) and the launcher's switch: on
 *  plants the trigger for the next boot, off removes it. */
async function bootStart(dev: Device, on: boolean, o: BootOpts) {
  requireInstallable(dev);
  const { fw } = layout(dev);
  if (on && !(await flatTgdStatus(dev, fw))) throw new Error("tinkerglass is not installed");
  if (on && !fw.bootStart) throw new Error(`start at power-on is not possible on firmware ${fw.version ?? "unknown"}: ${fw.bootStartNote ?? "untested"}`);
  await withService(o, on ? "turning on start at power-on" : "turning off start at power-on",
    (run) => setFlatBootStart(dev, fw, on, run, o.log));
  return { ok: true, boot: on ? "armed" : "off" };
}

/** Also a reload: the launcher cannot restart the UI by itself, so a running session is stopped first. */
const start: Backend["start"] = async (dev, o) => {
  requireInstallable(dev);
  await refuseKilled(dev);   // before the stop: the mods would not come back
  const { fw } = layout(dev);
  const st = await withService(o, "starting the mods", async (run) => {
    await stopFlatSession(dev, { log: o.log });
    return startFlatSession(dev, fw, run, { log: o.log, timeoutMs: o.healthTimeoutMs ?? SESSION_TIMEOUT_MS });
  });
  return { ok: st.running, status: null };
};

const setSafeMode: Backend["setSafeMode"] = async (dev, on) => {
  requireInstallable(dev);
  await setFlatKillSwitch(dev, on);
  if (on) await stopFlatSession(dev);
  return { ok: true, safe: on };
};

export const flatBackend: Backend = {
  can: { ramInstall: false, usbMode: false },
  bootRules: "launcher",

  status: (dev) => flatTgdStatus(dev, layout(dev).fw),
  installedMods: (dev) => readInstalledModsFrom(() => flatBackend.status(dev),
    (path, limit) => shOk(dev, `head -c ${limit + 1} ${shq(path)}`), layout(dev).cfg),

  // the rotated part first; a power cut can leave NUL bytes in the file
  async log(dev, lines = 300) {
    const path = devPath("log", device.files.log);
    return (await dev.sh(`cat ${shq(`${path}.1`)} ${shq(path)} 2>/dev/null | tr -d '\\000' | tail -n ${lines}`)).out;
  },

  async install(dev, bundle, sel, opts) {
    const { log, firmware: fw } = opts, selection = { mods: sel.mods, bootStart: false };
    opts.step?.("check");
    const plan = await makePlan(bundle, selection, fw.version, fw.platform);
    if (opts.target === "ram") throw new Error("a RAM install is not supported on this firmware: it installs flat into /vendor");
    requireInstallable(dev);
    await opts.preflight?.();
    await refuseKilled(dev);   // the start after the install would be refused
    return withService(opts, "installing", async (run) => {
      const timeoutMs = opts.healthTimeoutMs ?? SESSION_TIMEOUT_MS, start = () => startFlatSession(dev, fw, run, { log, timeoutMs });
      opts.step?.("prepare");
      const previous = await readFlatSnapshot(dev, fw, log);
      let written = false;
      try {
        opts.step?.("upload");
        log("installing flat into /vendor and /data (enforcing backend)…");
        await installFlat(dev, bundle, selection, fw, run, { log, progress: opts.progress });
        written = true;
        opts.step?.("commit");
        opts.step?.("start");
        await start();
      } catch (e) {
        const who = written ? suspect(await flatBackend.status(dev).catch(() => null)) : null;
        const why = `the new version ${written ? "did not start" : "could not be written"}${who && who !== "unknown" ? ` (suspect: ${who})` : ""}: ${message(e)}`;
        log(why);
        if (!previous) {
          await stopFlatSession(dev, { log }).catch(() => {});
          return { ok: false, plan, status: await flatBackend.status(dev).catch(() => null), rolledBack: false, error: why, ...(written ? { suspect: who } : {}) };
        }
        let rolledBack = false, rollbackError: string | undefined;
        try {
          log("returning to the previous version…");
          await rollbackFlat(dev, fw, previous, run, log);
          rolledBack = true;
          await start();
        } catch (f) { log(rollbackError = `${rolledBack ? "the previous version is back, but did not start" : "returning to the previous version failed"}: ${message(f)}`); }
        return { ok: false, plan, status: await flatBackend.status(dev).catch(() => null), rolledBack, rollbackError,
          error: rollbackError ? `${why}; ${rollbackError}` : why, ...(written ? { suspect: who } : {}) };
      }
      opts.step?.("finish");
      // the new version runs: nothing from here on undoes the install
      await sweepFlat(dev, fw, run, log).catch((e: unknown) => log(`warning: files of an earlier version stay in /vendor: ${message(e)}`));
      let boot = sel.bootStart && fw.bootStart && (opts.bootStartWanted?.() ?? true);
      if (boot) await setFlatBootStart(dev, fw, true, run, log).catch((e: unknown) => { boot = false; log(`warning: start at power-on stays off: ${message(e)}`); });
      if (!boot) await setFlatBootStart(dev, fw, false, run, log);
      log(boot ? "start at power-on is on" : "start at power-on is off");
      log("flat install finished");
      return { ok: true, plan, status: await flatBackend.status(dev), rolledBack: false };
    });
  },

  async uninstall(dev, purge, opts) {
    const { log } = opts, { fw } = layout(dev);
    requireInstallable(dev);
    return withService(opts, "uninstalling", async (run) => {
      log(purge ? "removing tinkerglass, its settings and data…" : "removing tinkerglass (settings and data are kept)…");
      const r = await uninstallFlat(dev, fw, run, { log });
      await clearFlatBootState(dev);
      if (purge) for (const dir of [device.paths.data_root, FLAT_STATE_DIR]) await shOk(dev, `rm -rf ${shq(dir)}`);
      log(`removed ${r.removed.length} flat file(s); the stock UI is running`);
      return { left: null };
    });
  },

  start,
  reload: start,
  stop: async (dev, log) => ({ ok: true, stopped: await stopFlatSession(dev, { log }) }),
  // the launcher is the session: it holds the session lock and answers power.req (tg_boot.sh)
  power: (dev, action) => flatTgd(dev, `power ${action}`),

  async enterUsbMode(dev, o) {
    o.log("tinkerglass USB mode is not available on the flat /vendor backend; keeping ADB");
    return dev;
  },
  maybeEnterUsbMode: async (dev) => dev,

  setBootStart: bootStart,
  async setBootMode(dev, mode, o) {
    if (mode === "never") return setSafeMode(dev, true);
    const r = await bootStart(dev, mode === "on", o);
    await setFlatKillSwitch(dev, false);   // last: nothing starts while the rest is not settled
    return r;
  },
  setSafeMode,

  getConfig: async (dev, mod) => (await config(dev, `get ${shq(mod)}`)).config as Record<string, string>,
  async setConfig(dev, mod, values) {
    const r = await config(dev, `set ${shq(mod)} ${Object.entries(values).map(([k, v]) => shq(`${k}=${v}`)).join(" ")}`);
    return { config: r.config as Record<string, string>, reload: !!r.reload };
  },
};
