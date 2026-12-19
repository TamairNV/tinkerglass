// Flat install pipeline for enforcing firmware (Goggles N3, zv300): plan -> data files as su ->
// flat /vendor preloads via the two-domain push -> optional gps.default.so boot hook (patched copy
// of the user's own stock file, original kept under backup_dir). The install is replaced in place,
// so flat.index is removed first and written last: a cut-off install never marks a mix of two
// versions as installed. What was installed before is read back (readFlatSnapshot) and can be put
// back when the new version fails (rollbackFlat). Unused files are swept only once it runs.
import { sha256Hex, type Bundle } from "./bundle.ts";
import { device, type FirmwareInfo, type FlatInstallConfig } from "./contract.ts";
import { shOk, shq, type Device } from "./device.ts";
import { flatIndexFiles, makeFlatPlan, type FlatPlan } from "./flat.ts";
import { md5Hex, patchGpsHook } from "./gpshook.ts";
import { makePlan, type Plan, type Selection } from "./plan.ts";
import { pushVendorFiles, removeVendorFiles, validVendorMode, type ServiceRunner } from "./vendorpush.ts";
import { FLAT_STATE_DIR, flatSessionStatus, stopFlatSession } from "./flatsession.ts";

type Log = (s: string) => void;

export interface FlatInstallOpts {
  /** patch /vendor/lib64/gps.default.so and install the original under backup_dir (default true) */
  bootHook?: boolean;
  log?: Log;
}

export interface FlatInstallResult {
  plan: Plan;
  flat: FlatPlan;
  /** true when the boot hook was already present or has just been installed */
  gpsPatched: boolean;
}

interface FlatFile { dest: string; data: Uint8Array; mode: string; sha256: string }

/** An installed version, complete and checked. */
export interface FlatSnapshot {
  index: Uint8Array;
  files: FlatFile[];
}

const indexPath = (cfg: FlatInstallConfig) => `${cfg.data_current}/flat.index`;
const inVendor = (f: { dest: string }) => f.dest.startsWith("/vendor/");

function layout(fw: FirmwareInfo): FlatInstallConfig {
  if (fw.installLayout !== "vendor_flat" || !fw.flat)
    throw new Error(`${fw.platform} firmware ${fw.version ?? "unknown"} does not use the flat /vendor layout`);
  return fw.flat;
}

/** Read the installed version back, to be able to return to it; null when there is none, or when a
 *  file is missing or is not the one its index names. */
export async function readFlatSnapshot(dev: Device, fw: FirmwareInfo, log: Log = () => {}): Promise<FlatSnapshot | null> {
  const cfg = layout(fw);
  let index: Uint8Array;
  try { index = await dev.pull(indexPath(cfg)); } catch { return null; }
  const files: FlatFile[] = [];
  try {
    for (const f of flatIndexFiles(new TextDecoder().decode(index), cfg).all) {
      const data = await dev.pull(f.dest);
      if (await sha256Hex(data) !== f.hash) throw new Error(`${f.dest} is not the installed file`);
      files.push({ dest: f.dest, data, mode: f.mode, sha256: f.hash });
    }
  } catch (e) {
    log(`the installed version is damaged and can't be returned to: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  // Returning null permits replacement without rollback. Keep a valid legacy
  // install intact when the writer would refuse one of its saved modes.
  for (const f of files)
    if (inVendor(f) && !validVendorMode(f.mode))
      throw new Error(`cannot restore ${f.dest} with mode ${f.mode}; update cancelled`);
  return { index, files };
}

/** The /vendor files already byte-identical with the wanted mode: leave them alone so a mapped
 *  library such as b.so (held by dji_sys since power-on) is not replaced and /vendor can go ro again. */
async function unchangedVendorFiles(dev: Device, files: { dest: string; data: Uint8Array; mode: string }[]): Promise<Set<string>> {
  const wanted = files.filter(inVendor), same = new Set<string>();
  if (!wanted.length) return same;
  const out = (await dev.sh(`stat -c '%a %n' ${wanted.map((f) => shq(f.dest)).join(" ")} 2>/dev/null`)).out;
  const modes = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\S+)\s+(\/\S+)\s*$/.exec(line);
    if (m) modes.set(m[2], m[1].padStart(4, "0"));
  }
  for (const f of wanted) {
    if (modes.get(f.dest) !== f.mode) continue;
    try {
      const cur = await dev.pull(f.dest);
      if (cur.length === f.data.length && await sha256Hex(cur) === await sha256Hex(f.data)) same.add(f.dest);
    } catch { /* missing: push it */ }
  }
  return same;
}

/** Put a version in place of what is there. `same`: the /vendor files that already are as wanted. */
async function writeFlat(
  dev: Device, fw: FirmwareInfo, version: FlatSnapshot, same: Set<string>, dirs: string[], run: ServiceRunner, log: Log,
): Promise<void> {
  const cfg = layout(fw), index = shq(indexPath(cfg));
  // Without flat.index the launcher stays stock: a cut-off install cannot run a mix of versions.
  await shOk(dev, `rm -f ${index} && sync`);
  const all = new Set(dirs);
  all.add(cfg.data_current);
  for (const f of version.files) if (!inVendor(f)) all.add(f.dest.replace(/\/[^/]+$/, ""));
  await shOk(dev, `umask 022; mkdir -p ${[...all].map(shq).join(" ")}`);
  const todo = version.files.filter((f) => !same.has(f.dest));
  log(`writing ${todo.length} file(s)${same.size ? `; ${same.size} in /vendor are unchanged` : ""}…`);
  for (const f of todo) if (!inVendor(f)) await dev.push(f.dest, f.data, Number.parseInt(f.mode, 8));
  const vendor = todo.filter(inVendor).map((f) => ({ dest: f.dest, data: f.data, mode: f.mode }));
  if (vendor.length) await pushVendorFiles(dev, fw, vendor, run, log);
  await dev.push(`${indexPath(cfg)}.new`, version.index, 0o644);
  await shOk(dev, `sync && mv -f ${shq(`${indexPath(cfg)}.new`)} ${index} && sync`);
}

export async function installFlat(
  dev: Device,
  bundle: Bundle,
  sel: Selection,
  fw: FirmwareInfo,
  runService: ServiceRunner,
  opts: FlatInstallOpts = {},
): Promise<FlatInstallResult> {
  const log = opts.log ?? (() => {}), cfg = layout(fw);
  const plan = await makePlan(bundle, sel, fw.version, fw.platform);
  const flat = await makeFlatPlan(plan, fw);
  const index = flat.files.find((f) => f.dest === indexPath(cfg));
  if (!index) throw new Error("the flat plan has no flat.index");
  if ((await flatSessionStatus(dev)).running) {
    log("stopping the running modded UI before replacing its files…");
    await stopFlatSession(dev, { log });
  }
  const dirs: string[] = [];
  for (const k of device.tree.data_dirs) dirs.push(device.paths[k as keyof typeof device.paths]);
  for (const k of device.tree.mod_dirs) {
    const base = device.paths[k as keyof typeof device.paths];
    for (const d of flat.modDirs) dirs.push(`${base}/${d}`);
  }
  const version: FlatSnapshot = { index: index.data, files: flat.files.filter((f) => f !== index) };
  await writeFlat(dev, fw, version, await unchangedVendorFiles(dev, version.files), dirs, runService, log);

  // boot hook in the user's own gps.default.so
  let gpsPatched = false;
  if (opts.bootHook !== false) {
    const cur = await dev.pull(cfg.gps_lib);
    const md5 = md5Hex(cur);
    if (md5 === cfg.gps_md5_patched.toLowerCase()) {
      log("gps.default.so boot hook already present");
      gpsPatched = true;
    } else {
      const patched = patchGpsHook(cur, cfg, "add");
      await shOk(dev, `umask 022; mkdir -p ${shq(cfg.backup_dir)}`);
      await dev.push(`${cfg.backup_dir}/gps.default.so`, cur, 0o644);
      log("installing the gps.default.so boot hook (original kept in backup_dir)");
      await pushVendorFiles(dev, fw, [{ dest: cfg.gps_lib, data: patched, mode: "0644" }], runService, log, { existing: true });
      gpsPatched = true;
    }
  }
  return { plan, flat, gpsPatched };
}

/** Return to the version read before a failed install. */
export async function rollbackFlat(dev: Device, fw: FirmwareInfo, previous: FlatSnapshot, runService: ServiceRunner, log: Log = () => {}): Promise<void> {
  if ((await flatSessionStatus(dev)).running) await stopFlatSession(dev, { log });
  await writeFlat(dev, fw, previous, await unchangedVendorFiles(dev, previous.files), [], runService, log);
}

/** Our files in /vendor that `keep` does not name, a cut-off push's temporary ones included. */
async function strayVendorFiles(dev: Device, cfg: FlatInstallConfig, keep: Set<string>): Promise<string[]> {
  const prefix = cfg.vendor_prefix.slice("/vendor/".length);
  return (await shOk(dev, "ls -a /vendor")).split(/\s+/)
    .filter((n) => (n.startsWith(prefix) && /^[A-Za-z0-9._-]+$/.test(n)) || /^\.tg_[0-9a-f]+$/.test(n))
    .map((n) => `/vendor/${n}`).filter((p) => !keep.has(p));
}

/** Remove files earlier versions and dropped mods left behind. Call only while the installed version
 *  runs or nothing does: an old program must not be in use any more. */
export async function sweepFlat(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, log: Log = () => {}): Promise<void> {
  const cfg = layout(fw);
  const keep = new Set(flatIndexFiles(new TextDecoder().decode(await dev.pull(indexPath(cfg))), cfg).all.map((f) => f.dest));
  const vendor = await strayVendorFiles(dev, cfg, keep);
  if (vendor.length) {
    log(`removing ${vendor.length} file(s) of earlier versions from /vendor`);
    await removeVendorFiles(dev, fw, vendor, runService, log);
  }
  const data = (await shOk(dev, `find ${shq(cfg.data_current)} -type f`)).split("\n")
    .filter((p) => p.startsWith(`${cfg.data_current}/`) && p !== indexPath(cfg) && !keep.has(p));
  for (let i = 0; i < data.length; i += 50) await shOk(dev, `rm -f ${data.slice(i, i + 50).map(shq).join(" ")}`);
}

export interface FlatUninstallOpts {
  /** leave the gps.default.so boot hook in place (default: restore the backed-up original) */
  keepGps?: boolean;
  log?: Log;
}

export interface FlatUninstallResult {
  removed: string[];
  gpsRestored: boolean;
}

/** Remove the flat /vendor files listed in flat.index and put the original gps.default.so back. */
export async function uninstallFlat(
  dev: Device,
  fw: FirmwareInfo,
  runService: ServiceRunner,
  opts: FlatUninstallOpts = {},
): Promise<FlatUninstallResult> {
  const log = opts.log ?? (() => {});
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) throw new Error(`${fw.platform} does not use the flat /vendor layout`);
  if ((await flatSessionStatus(dev)).running) {
    log("stopping the running modded UI before uninstalling…");
    await stopFlatSession(dev, { log });
  }
  const vendorDests = new Set<string>();
  try {
    const raw = await dev.pull(`${cfg.data_current}/flat.index`);
    for (const line of new TextDecoder().decode(raw).split("\n")) {
      const m = /^file vendor (\/vendor\/\S+) / .exec(line);
      if (m) vendorDests.add(m[1]);
    }
  } catch { /* no manifest on device: nothing to remove */ }
  vendorDests.add(cfg.boot_so);   // ours; also covers an uninstall cut off after flat.index was removed
  for (const p of await strayVendorFiles(dev, cfg, new Set()).catch(() => [])) vendorDests.add(p);
  // without flat.index the launcher stays stock if this shell is cut off mid-removal
  await shOk(dev, `rm -f ${shq(indexPath(cfg))} && sync`);
  let gpsRestored = false;
  if (opts.keepGps !== true) {
    const stock = cfg.gps_md5_stock.toLowerCase(), patched = cfg.gps_md5_patched.toLowerCase();
    let cur: Uint8Array | null = null;
    try { cur = await dev.pull(cfg.gps_lib); } catch { cur = null; }
    if (!cur) throw new Error("gps.default.so could not be read; not removing the boot hook files it may need");
    const curMd5 = md5Hex(cur);
    if (curMd5 === stock) {
      log("gps.default.so is already stock");
    } else if (curMd5 === patched) {
      // the backup is preferred; without one, undo our DT_NEEDED patch in place
      let backup: Uint8Array | null = null;
      try { backup = await dev.pull(`${cfg.backup_dir}/gps.default.so`); } catch { backup = null; }
      let original: Uint8Array;
      if (backup && md5Hex(backup) === stock) original = backup;
      else {
        original = patchGpsHook(cur, cfg, "remove");
        if (md5Hex(original) !== stock)
          throw new Error("could not restore the stock gps.default.so from the patched file; not removing vendor files");
      }
      log("restoring the original gps.default.so");
      await pushVendorFiles(dev, fw, [{ dest: cfg.gps_lib, data: original, mode: "0644" }], runService, log, { existing: true });
      gpsRestored = true;
    } else {
      throw new Error(`gps.default.so on the device is neither stock nor the patched file (md5 ${curMd5}); not touching it`);
    }
  }
  const removed = [...vendorDests];
  await removeVendorFiles(dev, fw, removed, runService, log);
  // program files under data_current are not user data (settings/data live elsewhere): remove them
  await shOk(dev, `rm -rf ${shq(cfg.data_current)}`);
  // the UI's own files: this shell may not remove its sockets or state files, the UI's domain may
  await runService(`rm -rf ${shq(device.paths.run)}`);
  // no marker or lock left behind may disable the next boot or install
  await runService(`rm -rf ${shq(FLAT_STATE_DIR)}`);
  return { removed, gpsRestored };
}
