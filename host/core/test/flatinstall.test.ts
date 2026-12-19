// installFlat pipeline tests: data files, flat /vendor push and gps.default.so boot hook.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo, type FirmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { installFlat, readFlatSnapshot, uninstallFlat } from "../src/flatinstall.ts";
import { getConfig, install, uninstall } from "../src/install.ts";
import { readInstalledMods } from "../src/mod/installed.ts";
import { log as tgdLog } from "../src/tgd.ts";
import { md5Hex, swapGpsHook, type GpsPatchConfig } from "../src/gpshook.ts";
import { validateManifest, type Manifest } from "../src/mod/manifest.ts";

const enc = (s: string) => new TextEncoder().encode(s);
interface Entry { data: Uint8Array; mode: string }

function w32(b: Uint8Array, o: number, v: number) { b[o] = v & 255; b[o + 1] = (v >>> 8) & 255; b[o + 2] = (v >>> 16) & 255; b[o + 3] = (v >>> 24) & 255; }
function w64(b: Uint8Array, o: number, v: number) { w32(b, o, v >>> 0); w32(b, o + 4, Math.floor(v / 0x100000000)); }
function syntheticElf(): Uint8Array {
  const b = new Uint8Array(0x200);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  w64(b, 0x20, 0x40); b[0x36] = 56; b[0x38] = 2;
  w32(b, 0x40, 1); w64(b, 0x40 + 8, 0x100); w64(b, 0x40 + 16, 0x10000); w64(b, 0x40 + 32, 0x100);
  const p1 = 0x40 + 56;
  w32(b, p1, 2); w64(b, p1 + 8, 0x140); w64(b, p1 + 16, 0x10040); w64(b, p1 + 32, 48);
  b.set(enc("\0gps.default.so\0"), 0x100);
  w64(b, 0x140, 5); w64(b, 0x148, 0x10000);
  w64(b, 0x150, 14); w64(b, 0x158, 1);
  return b;
}

async function fixture(version = "0.1.0") {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, enc(data));
    return { path, sha256: await sha256Hex(enc(data)), size: enc(data).length, mode, label } satisfies FileEntry;
  };
  const core = (id: string): Manifest => validateManifest({ schema: 2, id, name: id, version: "1.0.0", summary: "core", build: { preload: { src: ["x.c"] } } });
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: { files: [await entry("bin/tgd", "tgd", "exec", "0755"), await entry("lib/loader.so", "loader", "lib"),
      await entry("lib/b.so", "bso", "lib"), await entry("boot.sh", "#!/system/bin/sh\n", "exec", "0755")] },
    mods: [
      { manifest: core("core.menu"), files: [await entry("core/menu.so", "menu", "lib")] },
      { manifest: core("core.display"), files: [await entry("core/display.so", "display", "lib")] },
      {
        manifest: validateManifest({
          schema: 2, id: "analog", name: "Analog", version: "0.6.0", summary: "s", default: true,
          requires: ["core.display"], build: { preload: { src: ["hook.c"] } },
        }),
        files: [await entry("mods/analog/analog.so", "analog", "lib")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "local");
}

function fakeDevice(stockGps: Uint8Array) {
  const files = new Map<string, Entry>();
  files.set("/vendor/lib64/gps.default.so", { data: stockGps, mode: "0644" });
  let rw = false;
  const commands: string[] = [];
  const dev: Device & { files: Map<string, Entry>; commands: string[] } = {
    label: "fake-n3", files, commands,
    async sh(cmd: string): Promise<ShellResult> {
      commands.push(cmd);
      if (cmd === "mount -o remount,rw /vendor") { rw = true; return { out: "", code: 0 }; }
      if (cmd === "mount -o remount,ro /vendor") { rw = false; return { out: "", code: 0 }; }
      if (cmd === "mount") return { out: `/dev/block/x /vendor ext4 ${rw ? "rw" : "ro"},seclabel 0 0\n`, code: 0 };
      const rm = /^rm -f '([^']+)'$/.exec(cmd);
      if (rm) { files.delete(rm[1]); return { out: "", code: 0 }; }
      const rmSync = /^rm -f '([^']+)' && sync$/.exec(cmd);
      if (rmSync) { files.delete(rmSync[1]); return { out: "", code: 0 }; }
      const mvSync = /^sync && mv -f '([^']+)' '([^']+)' && sync$/.exec(cmd);
      if (mvSync) {
        const e = files.get(mvSync[1]);
        if (!e) return { out: "", code: 1 };
        files.set(mvSync[2], e); files.delete(mvSync[1]);
        return { out: "", code: 0 };
      }
      const gone = /^test ! -e '([^']+)'$/.exec(cmd);
      if (gone) return { out: "", code: files.has(gone[1]) ? 1 : 0 };
      const exists = /^test -e '([^']+)'$/.exec(cmd);
      if (exists) return { out: "", code: files.has(exists[1]) ? 0 : 1 };
      const head = /^head -c (\d+) '([^']+)'$/.exec(cmd);
      if (head) {
        const e = files.get(head[2]);
        if (!e) return { out: "", code: 1 };
        return { out: new TextDecoder().decode(e.data.subarray(0, Number(head[1]))), code: 0 };
      }
      if (cmd.startsWith("stat -c '%a %n' ")) {
        const out = [...files.entries()].map(([p, e]) => `${e.mode.padStart(4, "0")} ${p}`).join("\n") + "\n";
        return { out, code: 0 };
      }
      return { out: "", code: 0 };
    },
    async push(path: string, data: Uint8Array, mode = 0o644) {
      files.set(path, { data: new Uint8Array(data), mode: mode.toString(8) });
    },
    async pull(path: string) {
      const e = files.get(path);
      if (!e) throw new Error(`no file ${path}`);
      return new Uint8Array(e.data);
    },
  };
  const svc = async (cmd: string) => {
    const rmr = /^rm -f '([^']+)' && sync$/.exec(cmd);
    if (rmr) { files.delete(rmr[1]); return; }
    const rmrf = /^rm -rf '([^']+)'$/.exec(cmd);
    if (rmrf) { for (const k of [...files.keys()]) if (k === rmrf[1] || k.startsWith(rmrf[1] + "/")) files.delete(k); return; }
    const m = /^cp '([^']+)' '([^']+)' && sync && mv '([^']+)' '([^']+)' && chmod (\d+) '([^']+)' && sync && rm -f '([^']+)'$/.exec(cmd);
    if (!m) throw new Error(`unexpected service command: ${cmd}`);
    const [, stage, tmp, , dest, mode, , rm] = m;
    const src = files.get(stage);
    if (!src) throw new Error(`service cannot read stage ${stage}`);
    files.set(tmp, { data: src.data, mode: "0644" });
    const moved = files.get(tmp)!;
    files.delete(tmp);
    files.set(dest, { data: moved.data, mode });
    files.delete(rm);
  };
  return { dev, svc };
}

function n3WithSyntheticGps(stock: Uint8Array, patched: Uint8Array): FirmwareInfo {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const cfg: GpsPatchConfig = { ...fw.flat!, gps_md5_stock: md5Hex(stock), gps_md5_patched: md5Hex(patched) };
  return { ...fw, flat: cfg };
}

test("installFlat writes data files, pushes flat /vendor libs and installs the gps boot hook", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  const logs: string[] = [];
  const res = await installFlat(dev, bundle, { mods: ["analog"], bootStart: false }, fw, svc, { log: (s) => logs.push(s) });
  assert.equal(res.gpsPatched, true);
  assert.deepEqual([...dev.files.keys()].filter((k) => k.startsWith("/vendor/")).sort(),
    ["/vendor/b.so", "/vendor/lib64/gps.default.so", "/vendor/tg_analog.so", "/vendor/tg_boot.sh",
     "/vendor/tg_core_display.so", "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd"]);
  assert.equal(dev.files.get("/vendor/tg_loader.so")!.mode, "0644");
  assert.equal(dev.files.get("/vendor/tg_tgd")!.mode, "0755");
  assert.ok(dev.files.has("/data/tinkerglass/current/flat.index"));
  assert.ok(dev.files.has("/data/tinkerglass/current/flat.index"));
  assert.deepEqual(dev.files.get("/vendor/lib64/gps.default.so")!.data, patched);
  assert.deepEqual(dev.files.get("/data/tinkerglass/orig/gps.default.so")!.data, stock);
  assert.ok(dev.commands.some((c) => c.startsWith("umask 022; mkdir -p ") && c.includes("/data/tinkerglass/current")));
  assert.ok(dev.commands.some((c) => c.includes("/data/tinkerglass/run") && c.includes("/data/tinkerglass/config")));
  assert.ok(dev.commands.includes("mount -o remount,ro /vendor"));
  assert.equal(logs.some((l) => l.includes("verified")), true);
});

test("installFlat skips the gps hook when already patched or bootHook false", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  {
    const { dev, svc } = fakeDevice(patched);
    const res = await installFlat(dev, bundle, { mods: [], bootStart: false }, fw, svc);
    assert.equal(res.gpsPatched, true);
    assert.equal(dev.files.has("/data/tinkerglass/orig/gps.default.so"), false);
  }
  {
    const { dev, svc } = fakeDevice(stock);
    const res = await installFlat(dev, bundle, { mods: [], bootStart: false }, fw, svc, { bootHook: false });
    assert.equal(res.gpsPatched, false);
    assert.deepEqual(dev.files.get("/vendor/lib64/gps.default.so")!.data, stock);
  }
  {
    const { dev, svc } = fakeDevice(enc("not a stock gps file"));
    await assert.rejects(() => installFlat(dev, bundle, { mods: [], bootStart: false }, fw, svc), /is not the expected .* for add/);
  }
});

test("uninstallFlat removes the flat vendor files and restores stock gps.default.so", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  await installFlat(dev, bundle, { mods: ["analog"], bootStart: false }, fw, svc, { bootHook: true });
  const res = await uninstallFlat(dev, fw, svc);
  assert.equal(res.gpsRestored, true);
  assert.deepEqual(res.removed.sort(), ["/vendor/b.so", "/vendor/tg_analog.so", "/vendor/tg_boot.sh", "/vendor/tg_core_display.so",
    "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd"]);
  assert.deepEqual([...dev.files.keys()].filter((k) => k.startsWith("/vendor/")), ["/vendor/lib64/gps.default.so"]);
  assert.deepEqual(dev.files.get("/vendor/lib64/gps.default.so")!.data, stock);
  assert.ok(dev.commands.includes("mount -o remount,ro /vendor"));
  assert.equal(dev.files.has("/data/tinkerglass/current/flat.index"), false, "index removed first");
  assert.ok(dev.commands.some((c) => c.includes("rm -rf '/data/tinkerglass/current'")));
});

test("installFlat leaves unchanged /vendor files alone on a reinstall", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  await installFlat(dev, bundle, { mods: ["analog"], bootStart: false }, fw, svc, { bootHook: true });
  const calls: string[] = [];
  const wrapped = async (cmd: string) => { calls.push(cmd); return svc(cmd); };
  const logs: string[] = [];
  await installFlat(dev, bundle, { mods: ["analog"], bootStart: false }, fw, wrapped, { bootHook: true, log: (s) => logs.push(s) });
  assert.deepEqual(calls, [], "no /vendor file was rewritten");
  assert.ok(logs.some((l) => l.includes("unchanged")));
});

test("a previous install with a vendor mode the writer cannot restore is refused before changes", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  await installFlat(dev, bundle, { mods: ["analog"], bootStart: false }, fw, svc, { bootHook: true });
  const index = dev.files.get("/data/tinkerglass/current/flat.index")!;
  const text = new TextDecoder().decode(index.data).replace("file vendor /vendor/tg_loader.so 0644 ", "file vendor /vendor/tg_loader.so 0750 ");
  dev.files.set("/data/tinkerglass/current/flat.index", { data: enc(text), mode: "0644" });
  dev.files.get("/vendor/tg_loader.so")!.mode = "0750";
  await assert.rejects(() => readFlatSnapshot(dev, fw), /cannot restore \/vendor\/tg_loader\.so with mode 0750/);
  dev.firmware = fw; dev.permissive = false;
  const calls = dev.commands.length;
  await assert.rejects(() => install(dev, bundle, { mods: ["analog"], bootStart: false }, {
    firmware: fw, target: "vendor", log: () => {}, runService: svc, flatStart: async () => {},
  }), /cannot restore .*0750/);
  assert.equal(dev.commands.length, calls, "nothing was touched");
});

test("a new version that fails to start is rolled back to the previous one", async () => {
  const oldBundle = await fixture("0.1.0"), newBundle = await fixture("0.2.0");
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  dev.firmware = fw; dev.permissive = false;
  const first = await install(dev, oldBundle, { mods: ["analog"], bootStart: false }, {
    firmware: fw, target: "vendor", log: () => {}, runService: svc, flatStart: async () => {},
  });
  assert.equal(first.ok, true);
  let starts = 0;
  const res = await install(dev, newBundle, { mods: ["analog"], bootStart: false }, {
    firmware: fw, target: "vendor", log: () => {}, runService: svc,
    flatStart: async () => { if (++starts === 1) throw new Error("did not become healthy"); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.match(res.error ?? "", /did not start: did not become healthy/);
  assert.equal(starts, 2, "previous version restarted");
  const index = new TextDecoder().decode(dev.files.get("/data/tinkerglass/current/flat.index")!.data);
  assert.match(index, /^version 0\.1\.0$/m);
  assert.ok(dev.files.has("/vendor/tg_loader.so"));
});

test("uninstallFlat restores a patched gps.default.so even when the backup is gone", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  await installFlat(dev, bundle, { mods: ["analog"], bootStart: false }, fw, svc, { bootHook: true });
  dev.files.delete("/data/tinkerglass/orig/gps.default.so");
  const res = await uninstallFlat(dev, fw, svc);
  assert.equal(res.gpsRestored, true);
  assert.deepEqual(dev.files.get("/vendor/lib64/gps.default.so")!.data, stock);
  assert.equal([...dev.files.keys()].filter((k) => k.startsWith("/vendor/tg_") || k === "/vendor/b.so").length, 0);
});

test("flat config and logs run tgd from the /data copy with TG_CURRENT_DIR", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const stock = syntheticElf();
  const { dev } = fakeDevice(stock);
  dev.firmware = fw;
  const seen: string[] = [];
  const orig = dev.sh.bind(dev);
  dev.sh = async (cmd: string) => {
    seen.push(cmd);
    if (cmd.includes("config get")) return { out: JSON.stringify({ ok: true, config: { enabled: "1" } }) + "\n", code: 0 };
    if (cmd.includes("tinkerglass.log")) return { out: "line one\nline two\n", code: 0 };
    return orig(cmd);
  };
  assert.deepEqual(await getConfig(dev, "analog"), { enabled: "1" });
  assert.ok(seen[0].includes("/vendor/tg_tgd"), seen[0]);
  assert.ok(seen[0].includes("TG_CURRENT_DIR='/data/tinkerglass/current'"), seen[0]);
  assert.ok(seen[0].includes("config get 'analog'"), seen[0]);
  assert.equal(await tgdLog(dev, 10), "line one\nline two\n");
  assert.ok(seen[1].includes("/data/tinkerglass/log/tinkerglass.log"), seen[1]);
});

test("readInstalledMods reads a flat install snapshot", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  await installFlat(dev, bundle, { mods: ["analog"], bootStart: false }, fw, svc, { bootHook: true });
  dev.firmware = fw;
  const snap = await readInstalledMods(dev);
  assert.ok(snap);
  assert.equal(snap!.dir, fw.flat!.data_current);
  assert.equal(snap!.version, "0.1.0");
  assert.deepEqual(snap!.mods.map((m) => m.id), ["analog"]);
  assert.equal(snap!.mods[0].release, null);
  assert.equal(snap!.flat?.["mods/analog/release.json"], undefined);
});

test("install with bootStart clears a previous BOOT_OFF marker on flat", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  dev.firmware = fw; dev.permissive = false;
  dev.files.set("/data/local/tmp/tg/BOOT_OFF", { data: new Uint8Array(), mode: "0644" });
  const res = await install(dev, bundle, { mods: ["analog"], bootStart: true }, {
    firmware: fw, target: "vendor", log: () => {}, runService: svc, flatStart: async () => {},
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(dev.files.has("/data/local/tmp/tg/BOOT_OFF"), false);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), false);
});

test("uninstallFlat still removes the boot library when flat.index is gone", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  await installFlat(dev, bundle, { mods: ["analog"], bootStart: false }, fw, svc, { bootHook: true });
  dev.files.delete("/data/tinkerglass/current/flat.index");
  const res = await uninstallFlat(dev, fw, svc);
  assert.ok(res.removed.includes("/vendor/b.so"));
  assert.equal(dev.files.has("/vendor/b.so"), false);
  assert.deepEqual(dev.files.get("/vendor/lib64/gps.default.so")!.data, stock);
});

test("install()/uninstall() route vendor_flat firmware through the flat pipeline", async () => {
  const bundle = await fixture();
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/b.so" });
  const fw = n3WithSyntheticGps(stock, patched);
  const { dev, svc } = fakeDevice(stock);
  dev.firmware = fw;
  dev.permissive = false;
  const steps: string[] = [];
  let started = false;
  const res = await install(dev, bundle, { mods: ["analog"], bootStart: false }, {
    firmware: fw, target: "vendor", log: () => {}, runService: svc,
    step: (s) => { steps.push(s); },
    flatStart: async () => { started = true; },
  });
  assert.equal(res.ok, true);
  assert.equal(started, true);
  assert.deepEqual(steps, ["check", "prepare", "upload", "commit", "start", "finish"]);
  assert.ok(dev.files.has("/vendor/tg_loader.so"));
  assert.deepEqual(dev.files.get("/vendor/lib64/gps.default.so")!.data, patched);

  await assert.rejects(() => install(dev, bundle, { mods: [], bootStart: false }, {
    firmware: fw, target: "ram", log: () => {}, runService: svc,
  }), /RAM install is not supported/);
  await assert.rejects(() => install(dev, bundle, { mods: [], bootStart: false }, {
    firmware: fw, target: "vendor", log: () => {},
  }), /needs the dji_services command runner/);

  const un = await uninstall(dev, true, () => {}, svc);
  assert.deepEqual(un, { left: null });
  assert.ok(dev.commands.some((c) => c.includes("rm -rf '/data/tinkerglass'")));
  assert.deepEqual(dev.files.get("/vendor/lib64/gps.default.so")!.data, stock);
  assert.equal([...dev.files.keys()].filter((k) => k.startsWith("/vendor/tg_")).length, 0);
});
