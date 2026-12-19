// Flat install pipeline for enforcing firmware (Goggles N3, zv300): plan -> data files as su ->
// flat /vendor preloads via the two-domain push -> optional gps.default.so boot hook (patched copy
// of the user's own stock file, original kept under backup_dir). Start/stop via the vendor launcher
// and uninstall/restore are not wired yet (docs/t1-enforcing.md).
import { sha256Hex, type Bundle } from "./bundle.ts";
import { device, type FirmwareInfo } from "./contract.ts";
import { shOk, shq, type Device } from "./device.ts";
import { makeFlatPlan, type FlatPlan } from "./flat.ts";
import { md5Hex, patchGpsHook } from "./gpshook.ts";
import { makePlan, type Plan, type Selection } from "./plan.ts";
import { pushVendorFiles, removeVendorFiles, type ServiceRunner } from "./vendorpush.ts";
import { flatSessionStatus, stopFlatSession } from "./flatsession.ts";

export interface FlatInstallOpts {
  /** patch /vendor/lib64/gps.default.so and install the original under backup_dir (default true) */
  bootHook?: boolean;
  log?: (s: string) => void;
}

/** The /vendor files already byte-identical with the wanted mode: leave them alone so a mapped
 *  library such as b.so (held by dji_sys since power-on) is not replaced and /vendor can go ro again. */
async function unchangedVendorFiles(dev: Device, files: { dest: string; data: Uint8Array; mode: string }[]): Promise<Set<string>> {
  const same = new Set<string>();
  if (!files.length) return same;
  const out = (await dev.sh(`stat -c '%a %n' ${files.map((f) => shq(f.dest)).join(" ")} 2>/dev/null`)).out;
  const modes = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\S+)\s+(\/\S+)\s*$/.exec(line);
    if (m) modes.set(m[2], m[1].padStart(4, "0"));
  }
  for (const f of files) {
    if (modes.get(f.dest) !== f.mode) continue;
    try {
      const cur = await dev.pull(f.dest);
      if (cur.length === f.data.length && await sha256Hex(cur) === await sha256Hex(f.data)) same.add(f.dest);
    } catch { /* missing: push it */ }
  }
  return same;
}

export interface FlatInstallResult {
  plan: Plan;
  flat: FlatPlan;
  /** true when the boot hook was already present or has just been installed */
  gpsPatched: boolean;
}

export async function installFlat(
  dev: Device,
  bundle: Bundle,
  sel: Selection,
  fw: FirmwareInfo,
  runService: ServiceRunner,
  opts: FlatInstallOpts = {},
): Promise<FlatInstallResult> {
  const log = opts.log ?? (() => {});
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg)
    throw new Error(`${fw.platform} firmware ${fw.version ?? "unknown"} does not use the flat /vendor layout`);
  const plan = await makePlan(bundle, sel, fw.version, fw.platform);
  const flat = await makeFlatPlan(plan, fw);
  if ((await flatSessionStatus(dev)).running) {
    log("stopping the running modded UI before replacing its files…");
    await stopFlatSession(dev, { log });
  }

  // 1. data files under data_current as su (adb push into /data)
  const dirs = new Set<string>();
  for (const k of device.tree.data_dirs) dirs.add(device.paths[k as keyof typeof device.paths]);
  for (const k of device.tree.mod_dirs) {
    const base = device.paths[k as keyof typeof device.paths];
    for (const d of flat.modDirs) dirs.add(`${base}/${d}`);
  }
  for (const f of flat.data) dirs.add(f.dest.replace(/\/[^/]+$/, ""));
  log(`creating data directories under ${cfg.data_current}…`);
  await shOk(dev, `umask 022; mkdir -p ${[...dirs].map(shq).join(" ")}`);
  for (const f of flat.data) await dev.push(f.dest, f.data, Number.parseInt(f.mode, 8));

  // 2. preload libraries flat in /vendor through the two-domain push (unchanged files are left alone)
  const vendorFiles = flat.vendor.map((f) => ({ dest: f.dest, data: f.data, mode: f.mode }));
  const same = await unchangedVendorFiles(dev, vendorFiles);
  const changed = vendorFiles.filter((f) => !same.has(f.dest));
  if (same.size) log(`${same.size} /vendor file(s) already current, leaving them alone`);
  if (changed.length) await pushVendorFiles(dev, fw, changed, runService, log);

  // 3. boot hook in the user's own gps.default.so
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

export interface FlatUninstallOpts {
  /** leave the gps.default.so boot hook in place (default: restore the backed-up original) */
  keepGps?: boolean;
  log?: (s: string) => void;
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
  const vendorDests: string[] = [];
  try {
    const raw = await dev.pull(`${cfg.data_current}/flat.index`);
    for (const line of new TextDecoder().decode(raw).split("\n")) {
      const m = /^file vendor (\/vendor\/\S+) / .exec(line);
      if (m) vendorDests.push(m[1]);
    }
  } catch { /* no manifest on device: nothing to remove */ }
  let gpsRestored = false;
  if (opts.keepGps !== true) {
    let backup: Uint8Array | null = null;
    try { backup = await dev.pull(`${cfg.backup_dir}/gps.default.so`); } catch { backup = null; }
    if (backup) {
      const bmd5 = md5Hex(backup);
      if (bmd5 !== cfg.gps_md5_stock.toLowerCase())
        throw new Error(`gps.default.so backup md5 ${bmd5} is not the stock file; not restoring it`);
      let cur: Uint8Array | null = null;
      try { cur = await dev.pull(cfg.gps_lib); } catch { cur = null; }
      const curMd5 = cur ? md5Hex(cur) : "";
      if (curMd5 === cfg.gps_md5_stock.toLowerCase()) {
        log("gps.default.so is already stock");
      } else if (curMd5 === cfg.gps_md5_patched.toLowerCase()) {
        log("restoring the original gps.default.so from backup");
        await pushVendorFiles(dev, fw, [{ dest: cfg.gps_lib, data: backup, mode: "0644" }], runService, log, { existing: true });
        gpsRestored = true;
      } else {
        throw new Error(`gps.default.so on the device is neither stock nor the patched file (md5 ${curMd5}); not touching it`);
      }
    }
  }
  await removeVendorFiles(dev, fw, vendorDests, runService, log);
  // the UI's own files: this shell may not remove its sockets, the UI's domain may
  await runService(`rm -rf ${shq(device.paths.run)}`);
  return { removed: vendorDests, gpsRestored };
}
