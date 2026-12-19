// Flat /vendor plan (enforcing N3 backend) and installability guard tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Device } from "../src/device.ts";
import { flatIndexFiles, makeFlatPlan } from "../src/flat.ts";
import { validateManifest, type Manifest } from "../src/mod/manifest.ts";
import { makePlan } from "../src/plan.ts";
import { installsEnforcing, requireInstallable } from "../src/selinux.ts";

const enc = (s: string) => new TextEncoder().encode(s);

async function fixture(extra: { path: string; data: string; label: FileEntry["label"]; mode?: FileEntry["mode"] }[] = []) {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, enc(data));
    return { path, sha256: await sha256Hex(enc(data)), size: enc(data).length, mode, label } satisfies FileEntry;
  };
  const core = (id: string): Manifest => validateManifest({
    schema: 2, id, name: id, version: "1.0.0", summary: "core", build: { preload: { src: ["x.c"] } },
  });
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version: "0.1.0", sdk: device.sdk,
    runtime: {
      files: [
        await entry("bin/tgd", "tgd", "exec", "0755"),
        await entry("lib/loader.so", "loader", "lib"),
        await entry("lib/b.so", "bso", "lib"),
        await entry("boot.sh", "#!/system/bin/sh\n", "exec", "0755"),
        await entry("boot.rc", "boot rc", "file"),
        ...(await Promise.all(extra.map((e) => entry(e.path, e.data, e.label, e.mode)))),
      ],
    },
    mods: [
      { manifest: core("core.menu"), files: [await entry("core/menu.so", "menu", "lib")] },
      { manifest: core("core.display"), files: [await entry("core/display.so", "display", "lib")] },
      {
        manifest: validateManifest({
          schema: 2, id: "analog", name: "Analog", version: "0.6.0", summary: "s", default: true,
          requires: ["core.display"], build: { preload: { src: ["hook.c"] } },
          config: { bandwidth: { type: "bool", label: "bw", default: true } },
        }),
        files: [await entry("mods/analog/analog.so", "analog", "lib"), await entry("mods/analog/assets/icon.rgba", "icon", "file")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "local");
}

test("flat plan maps preload libraries to /vendor and the rest to /data", async () => {
  const bundle = await fixture();
  const plan = await makePlan(bundle, { mods: ["analog"], bootStart: false }, "01.00.0900", "zv300");
  const fw = firmwareInfo("01.00.0900", "zv300");
  assert.equal(fw.installLayout, "vendor_flat");
  assert.equal(fw.sessionBackend, "vendor_hook");
  assert.ok(fw.flat);
  const flat = await makeFlatPlan(plan, fw);
  const vendorDest = flat.vendor.map((f) => f.dest).sort();
  // executables as well as libraries: dji_services may only execute vendor_file files on N3
  assert.deepEqual(vendorDest, ["/vendor/b.so", "/vendor/tg_analog.so", "/vendor/tg_boot.sh", "/vendor/tg_core_display.so",
    "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd"]);
  for (const f of flat.vendor) assert.equal(f.dest.split("/").length, 3, `${f.dest} must be a flat /vendor file`);
  assert.equal(new Set(vendorDest).size, vendorDest.length);
  const dataDest = flat.data.map((f) => f.dest);
  assert.ok(dataDest.includes("/data/tinkerglass/current/mods/analog/assets/icon.rgba"));
  assert.ok(dataDest.includes("/data/tinkerglass/current/flat.index"));
  assert.ok(flat.index.includes("layout vendor_flat"));
  assert.ok(flat.index.includes("preload /vendor/tg_loader.so lib/loader.so"));
  assert.ok(flat.index.includes("preload /vendor/tg_analog.so mods/analog/analog.so"));
  assert.equal(flat.dir, "/data/tinkerglass/current");
  assert.equal(flat.files.length, plan.files.length + 1); // + flat.index
});

test("flat plan refuses a versioned-only firmware", async () => {
  const bundle = await fixture();
  const plan = await makePlan(bundle, { mods: ["analog"], bootStart: false }, "01.00.1600", "zv902");
  await assert.rejects(() => makeFlatPlan(plan, firmwareInfo("01.00.1600", "zv902")), /does not use the flat \/vendor layout/);
});

test("requireInstallable accepts only permissive or flat-layout firmware", () => {
  const n3 = firmwareInfo("01.00.0900", "zv300");
  const g3 = firmwareInfo("01.00.1600", "zv902");
  assert.equal(installsEnforcing(n3), true);
  assert.equal(installsEnforcing(g3), false);
  const dev = (firmware: ReturnType<typeof firmwareInfo>, permissive: boolean): Device => ({
    label: "mock", permissive, firmware,
    async sh() { return { out: "", code: 0 }; },
    async push() {},
    async pull() { return new Uint8Array(); },
  });
  assert.doesNotThrow(() => requireInstallable(dev(n3, false)));
  assert.doesNotThrow(() => requireInstallable(dev(g3, true)));
  assert.throws(() => requireInstallable(dev(g3, false)), /SELinux stays enforcing/);
});

test("flat plan maps the boot starter and launcher to /vendor", async () => {
  const bundle = await fixture();
  const plan = await makePlan(bundle, { mods: [], bootStart: false }, "01.00.0900", "zv300");
  const flat = await makeFlatPlan(plan, firmwareInfo("01.00.0900", "zv300"));
  const vendorDest = flat.vendor.map((f) => f.dest).sort();
  assert.deepEqual(vendorDest, ["/vendor/b.so", "/vendor/tg_boot.sh", "/vendor/tg_core_display.so", "/vendor/tg_core_menu.so",
    "/vendor/tg_loader.so", "/vendor/tg_tgd"]);
  assert.equal(flat.vendor.find((f) => f.dest === "/vendor/tg_boot.sh")!.mode, "0755");
  assert.ok(flat.index.includes("file vendor /vendor/tg_boot.sh 0755"));
});

test("bundle ingress rejects a mode outside the file allowlist", async () => {
  await assert.rejects(fixture([{ path: "extra", data: "x", label: "file", mode: "0777" as FileEntry["mode"] }]), /invalid file mode/);
});

test("flatIndexFiles maps data, preloads, boot assets and executables back to bundle paths", async () => {
  const bundle = await fixture();
  const fw = firmwareInfo("01.00.0900", "zv300");
  const plan = await makePlan(bundle, { mods: ["analog"], bootStart: false }, "01.00.0900", "zv300");
  const flat = await makeFlatPlan(plan, fw);
  const idx = flatIndexFiles(flat.index, fw.flat!);
  assert.equal(idx.find("mods/analog/analog.so")?.dest, "/vendor/tg_analog.so");
  assert.equal(idx.find("mods/analog/bin/analog_view"), undefined);
  assert.equal(idx.find("mods/analog/assets/icon.rgba")?.dest, "/data/tinkerglass/current/mods/analog/assets/icon.rgba");
  assert.equal(idx.find("lib/b.so")?.dest, "/vendor/b.so");
  assert.equal(idx.find("boot.sh")?.dest, "/vendor/tg_boot.sh");
  assert.equal(idx.find("bin/tgd")?.dest, "/vendor/tg_tgd");
  assert.equal(idx.find("missing/file"), undefined);
  assert.throws(() => flatIndexFiles(flat.index.replace(/ 0644 [0-9a-f]{64} /, " 0777 x "), fw.flat!), /invalid installed index file/);
  assert.throws(() => flatIndexFiles(flat.index.replace(/file data (\S+) /, "file data /etc/passwd "), fw.flat!), /invalid installed index file/);
});
