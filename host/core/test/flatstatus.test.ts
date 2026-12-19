// tgd-shaped status adapter for the flat /vendor backend (Goggles N3).
import assert from "node:assert/strict";
import { test } from "node:test";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { flatTgdStatus, parseFlatIndex } from "../src/flatsession.ts";
import { status as tgdStatus } from "../src/tgd.ts";
import { AdbGoggles } from "../src/goggles.ts";
import { md5Hex } from "../src/gpshook.ts";

const INDEX = `tinkerglass-flat 1
version 0.5.0-dev-abc
id deadbeef
layout vendor_flat
data /data/tinkerglass/current
boot_so /vendor/b.so
boot_script /vendor/tg_boot.sh
gps_lib /vendor/lib64/gps.default.so
file data /data/tinkerglass/current/menu 0644 aaa 10
file vendor /vendor/tg_loader.so 0644 bbb 100
file vendor /vendor/tg_analog.so 0644 ccc 200
preload /vendor/tg_loader.so lib/loader.so
preload /vendor/tg_analog.so mods/analog/analog.so
mod core.menu 1.0.0
mod analog 0.6.0
`;

function fakeDevice(patched = true, running = false, disabled = false) {
  const files = new Map<string, Uint8Array>();
  files.set("/data/tinkerglass/current/flat.index", new TextEncoder().encode(INDEX));
  files.set("/vendor/lib64/gps.default.so", new TextEncoder().encode(patched ? "PATCHED-GPS" : "STOCK-GPS"));
  if (running) {
    files.set("/data/local/tmp/tg/ui.pid", new TextEncoder().encode("77\n"));
    files.set("/data/local/tmp/tg/launch.lock", new Uint8Array());
  }
  if (running) files.set("/data/tinkerglass/run/health", new TextEncoder().encode("pid=77 loaded=2 expected=2 frames=9 t=3\n"));
  const pids = new Set<number>(running ? [77] : []);
  const dev: Device = {
    label: "fake-n3",
    async sh(cmd: string): Promise<ShellResult> {
      const cat = /^cat '([^']+)' 2>\/dev\/null$/.exec(cmd);
      if (cat) { const d = files.get(cat[1]); return { out: d ? new TextDecoder().decode(d) : "", code: d ? 0 : 1 }; }
      if (cmd === "cat '/data/tinkerglass/run/crash' 2>/dev/null") return { out: "", code: 1 };
      if (cmd === "getprop init.svc.dji_glasses") return { out: "running\n", code: 0 };
      const md5 = /^md5sum '([^']+)' 2>\/dev\/null$/.exec(cmd);
      if (md5) { const e = files.get(md5[1]); return e ? { out: `${md5Hex(e)}  ${md5[1]}\n`, code: 0 } : { out: "", code: 1 }; }
      if (cmd === "mount") return { out: "/dev/block/by-name/vendor /vendor ext4 ro,seclabel 0 0\n", code: 0 };
      const ex = /^test -e '([^']+)'$/.exec(cmd);
      if (ex) { const p = ex[1] === "/data/local/tmp/tg/DISABLED" ? disabled : files.has(ex[1]); return { out: "", code: p ? 0 : 1 }; }
      const pd = /^test -d \/proc\/(\d+)$/.exec(cmd);
      if (pd) return { out: "", code: pids.has(Number(pd[1])) ? 0 : 1 };
      return { out: "", code: 0 };
    },
    async push() {},
    async pull(path: string) { const d = files.get(path); if (!d) throw new Error(`no ${path}`); return new Uint8Array(d); },
  };
  return { dev, files };
}

test("parseFlatIndex reads version, id, mods and preloads", () => {
  const info = parseFlatIndex(INDEX);
  assert.ok(info);
  assert.equal(info!.version, "0.5.0-dev-abc");
  assert.equal(info!.id, "deadbeef");
  assert.deepEqual(info!.mods, [{ id: "core.menu", version: "1.0.0", kind: "core" }, { id: "analog", version: "0.6.0", kind: "mod" }]);
  assert.deepEqual(info!.vendor, ["/vendor/tg_loader.so", "/vendor/tg_analog.so"]);
  assert.deepEqual(info!.preload, ["/vendor/tg_loader.so", "/vendor/tg_analog.so"]);
  assert.equal(parseFlatIndex("not an index"), null);
});

test("flatTgdStatus builds tgd-shaped status from flat.index, health and gps checksum", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const patchedMd5 = md5Hex(new TextEncoder().encode("PATCHED-GPS"));
  const f = { ...fw, flat: { ...fw.flat!, gps_md5_patched: patchedMd5 } };
  const { dev, files } = fakeDevice(true, true, false);
  dev.firmware = f;
  const s = await flatTgdStatus(dev, f);
  assert.ok(s);
  assert.equal(s!.installed, true);
  assert.equal(s!.version, "0.5.0-dev-abc");
  assert.equal(s!.armed, true);
  assert.equal(s!.disabled, false);
  assert.equal(s!.boot_start_installed, true);
  assert.equal(s!.session.running, true);
  assert.equal(s!.session.health, "ok");
  assert.match(s!.session.info!, /pid=77 loaded=2\/2 frames=9/);
  assert.equal(s!.stock_ui, "running");
  assert.equal(s!.vendor_ro, true);
  assert.deepEqual(s!.mods!.map((m) => [m.id, m.kind]), [["core.menu", "core"], ["analog", "mod"]]);
  // via AdbGoggles.status and the shared tgd status helper
  const s2 = await new AdbGoggles(dev).status();
  assert.equal(s2?.installed, true);
  assert.equal((await tgdStatus(dev))?.version, "0.5.0-dev-abc");
  files.set("/data/local/tmp/tg/BOOT_OFF", new Uint8Array());
  assert.equal((await flatTgdStatus(dev, f))!.armed, false, "autostart off while manual start remains possible");
});

test("flatTgdStatus reports disabled/uninstalled and ignores non-flat firmware", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  {
    const { dev } = fakeDevice(false, false, true);
    const s = await flatTgdStatus(dev, fw);
    assert.ok(s);
    assert.equal(s!.armed, false);          // gps not patched
    assert.equal(s!.disabled, true);
    assert.equal(s!.session.running, false);
  }
  {
    const { dev, files } = fakeDevice();
    files.delete("/data/tinkerglass/current/flat.index");
    assert.equal(await flatTgdStatus(dev, fw), null);
  }
  {
    const { dev } = fakeDevice();
    const g3 = firmwareInfo("01.00.1600", "zv902");
    dev.firmware = g3;
    assert.equal(await flatTgdStatus(dev, g3), null);
  }
});
