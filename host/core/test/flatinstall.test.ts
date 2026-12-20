// The Goggles N3's install, through its backend: what it writes, the /cache boot trigger, a
// return to the previous version, an install cut short anywhere, and the uninstall.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { backendOf } from "../src/backend.ts";
import { flatTiming, bootTriggerPayload } from "../src/flatsession.ts";

flatTiming.healthMs = 0;   // the health check's interval: covered by its own test
import { validateManifest, type Manifest } from "../src/mod/manifest.ts";

const enc = (s: string) => new TextEncoder().encode(s);
interface Entry { data: Uint8Array; mode: string }

async function fixture(version = "0.1.0") {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    const bytes = enc(`${data} ${version}`);
    files.set(path, bytes);
    return { path, sha256: await sha256Hex(bytes), size: bytes.length, mode, label } satisfies FileEntry;
  };
  const core = (id: string): Manifest => validateManifest({ schema: 2, id, name: id, version: "1.0.0", summary: "core", build: { preload: { src: ["x.c"] } } });
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: { files: [await entry("bin/tgd", "tgd", "exec", "0755"), await entry("lib/loader.so", "loader", "lib"),
      await entry("lib/bootstrap.so", "bootstrap", "lib"), await entry("boot.sh", "#!/system/bin/sh\n", "exec", "0755"),
      await entry("boot.rc", "service tinkerglass_boot\n", "file")] },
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

const SOCKET = "/data/tinkerglass/run/display/ui-sound.sock";   // the UI made it: the ADB shell may not remove it
const STATE = "/data/local/tmp/tg", LOCK = `${STATE}/launch.lock`, CURRENT = "/data/tinkerglass/current", GPS = "/vendor/lib64/gps.default.so";
const CACHE = "/cache/upgrade_test", TAG = `${CACHE}/upgrade_info`, BLOCK = `${CACHE}/UP_INFO_BLK_UP_TEST_SAVED_CMD`;

/** An N3 as files. `cutAfter`: the cable is pulled after that many changes to the files; `starts`:
 *  whether the launcher brings the installed version up healthy. */
function fakeDevice(opts: { starts?: (version: string) => boolean } = {}) {
  const files = new Map<string, Entry>([[GPS, { data: enc("stock-gps"), mode: "0644" }]]);
  const commands: string[] = [];
  let rw = false, changes = 0;
  const state = { cutAfter: Infinity, firmware: "build-1" };
  const change = (fn: () => void) => { if (changes++ >= state.cutAfter) throw new Error("the cable was pulled"); fn(); };
  const text = (path: string) => { const e = files.get(path); return e ? new TextDecoder().decode(e.data) : null; };
  const put = (path: string, data: Uint8Array | string, mode = "0644") => { files.set(path, { data: typeof data === "string" ? enc(data) : new Uint8Array(data), mode }); };
  const quoted = (s: string) => [...s.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const dev: Device & { files: Map<string, Entry>; commands: string[] } = {
    label: "fake-n3", files, commands,
    async sh(cmd: string): Promise<ShellResult> {
      if (changes > state.cutAfter) throw new Error("the cable was pulled");
      commands.push(cmd);
      const ok = (out = "", code = 0) => ({ out, code });
      if (cmd === "mount -o remount,rw /vendor") { rw = true; return ok(); }
      if (cmd === "mount -o remount,ro /vendor") { rw = false; return ok(); }
      if (cmd === "mount") return ok(`/dev/block/x /vendor ext4 ${rw ? "rw" : "ro"},seclabel 0 0\n`);
      if (cmd === "ls -a /vendor") return ok([...files.keys()].filter((f) => /^\/vendor\/[^/]+$/.test(f)).map((f) => f.slice(8)).concat(".", "..", "lib64", "tg").join("\n"));
      let m = /^find '([^']+)' -type f$/.exec(cmd);
      if (m) return ok([...files.keys()].filter((f) => f.startsWith(`${m![1]}/`)).join("\n"));
      if ((m = /^test -e '([^']+)'$/.exec(cmd))) {
        const there = files.has(m[1]);
        if (m[1] === LOCK && !files.has(`${STATE}/ui.pid`)) files.delete(LOCK);   // the ending launcher is done at the next look
        return ok("", there ? 0 : 1);
      }
      if ((m = /^test ! -e '([^']+)'$/.exec(cmd))) return ok("", files.has(m[1]) ? 1 : 0);
      if ((m = /^cat '([^']+)' 2>(?:\/dev\/null|&1)$/.exec(cmd))) {
        const t = text(m[1]);
        return ok(t ?? (cmd.endsWith("2>&1") ? "cat: No such file or directory\n" : ""), t === null ? 1 : 0);
      }
      if ((m = /^stat -c %a '([^']+)'$/.exec(cmd))) return files.has(m[1]) ? ok(`${files.get(m[1])!.mode.replace(/^0/, "")}\n`) : ok("", 1);
      if ((m = /^stat -c '%a %n' (.*) 2>\/dev\/null$/.exec(cmd)))
        return ok(quoted(m[1]).filter((f) => files.has(f)).map((f) => `${files.get(f)!.mode.replace(/^0/, "")} ${f}`).join("\n"));
      if (/^rm -rf '/.test(cmd) && files.has(SOCKET) && SOCKET.startsWith(`${quoted(cmd)[0]}/`)) return ok("Permission denied", 1);
      if (/^rm -rf '/.test(cmd)) { change(() => { for (const f of [...files.keys()]) if (f.startsWith(`${quoted(cmd)[0]}/`)) files.delete(f); }); return ok(); }
      if (/^rm -f '/.test(cmd)) { change(() => { for (const f of quoted(cmd)) files.delete(f); }); return ok(); }
      if ((m = /^sync && mv -f '([^']+)' '([^']+)' && sync$/.exec(cmd))) { change(() => { files.set(m![2], files.get(m![1])!); files.delete(m![1]); }); return ok(); }
      if ((m = /^umask 022; mkdir -p '[^']+' && touch '([^']+)' && sync$/.exec(cmd))) { change(() => put(m![1], "")); return ok(); }
      if ((m = /^umask 022; echo "\$\(getprop .*\)" > '([^']+)'$/.exec(cmd))) { change(() => put(m![1], "build-1\n")); return ok(); }
      if (/^echo "\$\(getprop /.test(cmd)) return ok(`${state.firmware}\n`);
      if ((m = /^touch '([^']+)'$/.exec(cmd))) { if (m[1] === `${STATE}/stop`) files.delete(`${STATE}/ui.pid`); return ok(); }
      if (/^test -d \/proc\//.test(cmd)) return ok("", files.has(`${STATE}/ui.pid`) ? 0 : 1);
      return ok();
    },
    async push(path, data, mode = 0o644) { change(() => put(path, data, mode.toString(8).padStart(4, "0"))); },
    async pull(path) {
      if (changes > state.cutAfter) throw new Error("the cable was pulled");
      const e = files.get(path);
      if (!e) throw new Error(`no file ${path}`);
      return new Uint8Array(e.data);
    },
  };
  const svc = async (cmd: string) => {
    const arm = /\/vendor\/tg_boot\.sh (arm|disarm) <\/dev\/null/.exec(cmd);
    if (arm) {
      // the launcher's arm/disarm mode: result file plus the trigger pair
      const payload = bootTriggerPayload(FW.flat!);
      const block = text(BLOCK), tag = text(TAG);
      const foreign = block !== null && block !== payload && block.includes(device.init.payload_marker) &&
        !block.includes(FW.flat!.boot_rc) && !block.includes(device.init.boot_trigger_property);
      if (foreign) {
        if (arm[1] === "arm") put(`${STATE}/trigger.result`, "error: DJI has a saved command pending\n");
        else put(`${STATE}/trigger.result`, "ok\n");
        return;
      }
      put(`${STATE}/trigger.result`, "ok\n");
      if (arm[1] === "arm") {
        put(TAG, `upgrade_tag:${device.init.cache_tag_key}\nvalue:0x${payload.length.toString(16)}\n`);
        put(BLOCK, payload);
      } else { files.delete(TAG); files.delete(BLOCK); }
      return;
    }
    const rm = /^rm -f '([^']+)' && sync$/.exec(cmd);
    if (rm) { change(() => files.delete(rm[1])); return; }
    if (cmd === "rm -rf '/data/tinkerglass/run'") { change(() => { for (const f of [...files.keys()]) if (f.startsWith("/data/tinkerglass/run/")) files.delete(f); }); return; }
    if (cmd.includes("/vendor/tg_boot.sh start </dev/null")) {
      const version = /^version (.*)$/m.exec(text(`${CURRENT}/flat.index`) ?? "")?.[1];
      if (files.has(LOCK) || !version) return;
      if (opts.starts?.(version) === false) { put("/data/tinkerglass/state/last_crash", "2026-12-18T20:00:00Z dji_glasses exited with 1; suspect=analog; sig=11\n"); return; }
      put(LOCK, "");
      put(`${STATE}/ui.pid`, "42\n");
      put(SOCKET, "");
      put("/data/tinkerglass/run/health", "pid=42 loaded=3 expected=3 frames=9 t=2\n");
      return;
    }
    const m = /^cp '([^']+)' '([^']+)' && chmod (\d+) '([^']+)' && sync && mv '([^']+)' '([^']+)' && sync && rm -f '([^']+)'$/.exec(cmd);
    if (!m) throw new Error(`unexpected service command: ${cmd}`);
    const src = files.get(m[1]);
    if (!src) throw new Error(`service cannot read stage ${m[1]}`);
    change(() => files.set(m[6], { data: src.data, mode: m[3] }));
  };
  const channel = { opened: 0, closed: 0 };
  const service = async () => { channel.opened++; return { run: svc, close: async () => { channel.closed++; } }; };
  return { dev, svc, service, channel, put, state, changes: () => changes,
    /** /vendor and the programs under /data, without the settings */
    programs: () => new Map([...files].filter(([f]) => f.startsWith("/vendor/") || f.startsWith(`${CURRENT}/`)).map(([f, e]) => [f, `${e.mode} ${new TextDecoder().decode(e.data)}`])) };
}

const FW = firmwareInfo("01.00.0900", "zv300"), N3 = backendOf(FW);
const quiet = { log: () => {}, healthTimeoutMs: 300 };
type Fake = ReturnType<typeof fakeDevice>;
function goggles(opts?: Parameters<typeof fakeDevice>[0]): Fake {
  const g = fakeDevice(opts);
  g.dev.firmware = FW;
  g.dev.permissive = false;
  return g;
}
const install = async (g: Fake, version: string, mods: string[], bootStart = false, more: object = {}) =>
  N3.install(g.dev, await fixture(version), { mods, bootStart }, { ...quiet, firmware: FW, target: "vendor", service: g.service, ...more });
const vendor = (g: Fake) => [...g.dev.files.keys()].filter((f) => f.startsWith("/vendor/")).sort();

test("an install writes the programs and boot files to /vendor and the rest to /data, and leaves DJI's library alone", async () => {
  const g = goggles(), steps: string[] = [];
  const res = await install(g, "0.1.0", ["analog"], false, { step: (s: string) => steps.push(s) });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(steps, ["check", "prepare", "upload", "commit", "start", "finish"]);
  assert.deepEqual(vendor(g), [GPS, "/vendor/tg_analog.so", "/vendor/tg_boot.rc", "/vendor/tg_boot.sh", "/vendor/tg_bootstrap.so",
    "/vendor/tg_core_display.so", "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd"]);
  assert.equal(g.dev.files.get("/vendor/tg_loader.so")!.mode, "0644");
  assert.equal(g.dev.files.get("/vendor/tg_tgd")!.mode, "0755");
  assert.equal(g.dev.files.get("/vendor/tg_bootstrap.so")!.mode, "0644");
  assert.equal(g.dev.files.get("/vendor/tg_boot.rc")!.mode, "0644");
  assert.equal(new TextDecoder().decode(g.dev.files.get(GPS)!.data), "stock-gps");
  assert.deepEqual([res.status?.version, res.status?.session.running, res.status?.armed], ["0.1.0", true, false]);
  assert.ok(g.dev.commands.some((c) => c.includes("/data/tinkerglass/run") && c.includes("/data/tinkerglass/config")));
  assert.equal(g.dev.commands.filter((c) => /^mount -o/.test(c)).at(-1), "mount -o remount,ro /vendor");
  assert.deepEqual(g.channel, { opened: 1, closed: 1 });
});

test("start at power-on plants the /cache trigger, survives an update, and leaves DJI's library alone", async () => {
  const g = goggles();
  await install(g, "0.1.0", []);
  await N3.setBootStart(g.dev, true, { log: () => {}, service: g.service });
  assert.equal((await N3.status(g.dev))?.armed, true);
  assert.equal((await N3.status(g.dev))?.boot_trigger, true);
  assert.equal(new TextDecoder().decode(g.dev.files.get(BLOCK)!.data), bootTriggerPayload(FW.flat!));
  assert.match(new TextDecoder().decode(g.dev.files.get(TAG)!.data), /^upgrade_tag:client_saved_cmd_size\nvalue:0x[0-9a-f]+\n$/);
  assert.equal(new TextDecoder().decode(g.dev.files.get(GPS)!.data), "stock-gps");
  const res = await install(g, "0.2.0", [], true);
  assert.deepEqual([res.ok, res.status?.version, res.status?.armed, res.status?.boot_trigger], [true, "0.2.0", true, true]);
  await N3.setBootStart(g.dev, false, { log: () => {}, service: g.service });
  const st = await N3.status(g.dev);
  assert.deepEqual([st?.armed, st?.boot_trigger], [false, false], "off removes the trigger");
  assert.ok(!g.dev.files.has(BLOCK));
  assert.equal(new TextDecoder().decode(g.dev.files.get(GPS)!.data), "stock-gps");
});

test("an install remembers its firmware; on another one start at power-on can't be turned on", async () => {
  const g = goggles(), boot = { log: () => {}, service: g.service };
  await install(g, "0.1.0", []);
  assert.deepEqual((await N3.status(g.dev))?.build, { current: "build-1", installed: "build-1" });
  g.state.firmware = "build-2";
  await assert.rejects(N3.setBootStart(g.dev, true, boot), /firmware changed since the install: install again/);
  assert.equal((await N3.status(g.dev))?.armed, false);
  await N3.setBootStart(g.dev, false, boot);
  g.state.firmware = "build-1";
  await N3.setBootStart(g.dev, true, boot);
  assert.equal((await N3.status(g.dev))?.armed, true);
});

test("a saved command of DJI's in /cache is never overwritten or removed", async () => {
  const g = goggles();
  await install(g, "0.1.0", []);
  const tag = "upgrade_tag:client_saved_cmd_size\nvalue:0x1e\n", block = "upgrade_test -t loop --count 3\n";
  g.put(TAG, tag); g.put(BLOCK, block);
  await assert.rejects(N3.setBootStart(g.dev, true, { log: () => {}, service: g.service }), /saved command pending/);
  assert.equal((await N3.status(g.dev))?.armed, false);
  assert.equal(new TextDecoder().decode(g.dev.files.get(TAG)!.data), tag);
  assert.equal(new TextDecoder().decode(g.dev.files.get(BLOCK)!.data), block);
  await N3.uninstall(g.dev, false, { log: () => {}, service: g.service });
  assert.equal(new TextDecoder().decode(g.dev.files.get(TAG)!.data), tag, "uninstall leaves DJI's command byte for byte");
  assert.equal(new TextDecoder().decode(g.dev.files.get(BLOCK)!.data), block);
});

test("an update removes what dropped mods and cut-off pushes left, only ours, and skips unchanged files", async () => {
  const g = goggles();
  await install(g, "0.1.0", ["analog"]);
  g.put("/vendor/tg_themes.so", "of an even earlier install");
  g.put("/vendor/.tg_0a1b2c3d", "half a push");
  g.put("/vendor/tgx_not_ours", "DJI's or the user's");
  g.put(`${CURRENT}/mods/analog/old.jpg`, "stale");
  g.put("/data/tinkerglass/config/analog.conf", "bandwidth=1\n");
  const logs: string[] = [];
  const res = await install(g, "0.1.0", [], false, { log: (s: string) => logs.push(s) });
  assert.equal(res.ok, true);
  assert.deepEqual(vendor(g), [GPS, "/vendor/tg_boot.rc", "/vendor/tg_boot.sh", "/vendor/tg_bootstrap.so",
    "/vendor/tg_core_display.so", "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd", "/vendor/tgx_not_ours"]);
  assert.ok(!g.dev.files.has(`${CURRENT}/mods/analog/old.jpg`));
  assert.ok(g.dev.files.has("/data/tinkerglass/config/analog.conf"), "settings stay");
  assert.ok(!logs.some((l) => l.includes("dji_services: installing")), "the same programs are not written again");
});

test("a version that does not start is replaced by the previous one", async () => {
  const g = goggles({ starts: (version) => version !== "0.2.0" });
  await install(g, "0.1.0", ["analog"], true);
  const before = g.programs();
  const res = await install(g, "0.2.0", [], true);
  assert.deepEqual([res.ok, res.rolledBack, res.rollbackError], [false, true, undefined]);
  assert.match(res.error!, /^the new version did not start \(suspect: analog\): /);
  assert.equal(res.suspect, "analog");
  assert.deepEqual([res.status?.version, res.status?.session.running, res.status?.armed], ["0.1.0", true, true]);
  assert.deepEqual(g.programs(), before);
});

test("a first install that does not start leaves the stock UI and start at power-on off", async () => {
  const g = goggles({ starts: () => false });
  const res = await install(g, "0.1.0", [], true);
  assert.deepEqual([res.ok, res.rolledBack, res.status?.session.running, res.status?.armed, res.status?.boot_trigger], [false, false, false, false, false]);
  assert.equal(new TextDecoder().decode(g.dev.files.get(GPS)!.data), "stock-gps");
});

test("a cable pulled at any point of an update never leaves a mix that counts as installed", async () => {
  const probe = goggles();
  await install(probe, "0.1.0", ["analog"]);
  const first = probe.changes(), old = probe.programs();
  await install(probe, "0.2.0", []);
  const last = probe.changes(), now = probe.programs();
  assert.ok(last - first > 10);
  const complete = (g: Fake, version: Map<string, string>) => [...version].every(([f, data]) => f === GPS || g.programs().get(f) === data);
  for (let cut = first; cut < last; cut++) {
    const g = goggles();
    await install(g, "0.1.0", ["analog"]);
    assert.equal(g.changes(), first);
    g.state.cutAfter = cut;
    await install(g, "0.2.0", []).catch(() => {});
    g.state.cutAfter = Infinity;                 // plugged in again, after a restart
    g.dev.files.delete(`${STATE}/ui.pid`);
    const status = await N3.status(g.dev);
    if (status) assert.ok(complete(g, status.version === "0.1.0" ? old : now), `cut at change ${cut - first}: ${status.version} counts as installed but is incomplete`);
    const again = await install(g, "0.2.0", []);
    assert.equal(again.ok, true, `installing again after a cut at change ${cut - first}`);
    assert.deepEqual(g.programs(), now, `cut at change ${cut - first}`);
  }
});

test("installing again after a cut leaves the boot files alone, and repairs a file that lost its mode", async () => {
  const g = goggles(), logs: string[] = [], log = (s: string) => logs.push(s);
  await install(g, "0.1.0", []);
  g.dev.files.delete(`${CURRENT}/flat.index`);                       // as a cut-off update leaves it
  g.dev.files.get("/vendor/tg_tgd")!.mode = "0644";
  const res = await install(g, "0.1.0", [], false, { log });
  assert.equal(res.ok, true);
  assert.deepEqual(logs.filter((l) => l.startsWith("dji_services: installing")), ["dji_services: installing /vendor/tg_tgd"]);
  assert.equal(g.dev.files.get("/vendor/tg_tgd")!.mode, "0755");
});

test("a damaged previous version is not returned to", async () => {
  const g = goggles({ starts: (version) => version !== "0.2.0" }), logs: string[] = [];
  await install(g, "0.1.0", ["analog"]);
  g.put("/vendor/tg_analog.so", "changed behind our back");
  const res = await install(g, "0.2.0", [], false, { log: (s: string) => logs.push(s) });
  assert.deepEqual([res.ok, res.rolledBack], [false, false]);
  assert.ok(logs.some((l) => /damaged .*tg_analog\.so is not the installed file/.test(l)), logs.join("\n"));
});

test("uninstall disarms the trigger first, removes all of ours, and keeps DJI's and settings unless purged", async () => {
  const g = goggles();
  await install(g, "0.1.0", ["analog"], true);
  g.put("/vendor/tg_themes.so", "left behind");
  g.put("/data/tinkerglass/config/analog.conf", "bandwidth=1\n");
  const order: string[] = [];
  const service = async () => ({ run: async (cmd: string) => { order.push(cmd); await g.svc(cmd); }, close: async () => {} });
  assert.deepEqual(await N3.uninstall(g.dev, false, { log: () => {}, service }), { left: null });
  assert.deepEqual(vendor(g), [GPS]);
  assert.equal(new TextDecoder().decode(g.dev.files.get(GPS)!.data), "stock-gps");
  assert.ok(order.findIndex((c) => c.includes("tg_boot.sh disarm")) < order.findIndex((c) => c.includes("rm -f '/vendor")));
  assert.ok(!g.dev.files.has(BLOCK), "the next boot does not load the boot rc");
  assert.equal(await N3.status(g.dev), null, "nothing counts as installed");
  assert.ok(g.dev.files.has("/data/tinkerglass/config/analog.conf"));
  assert.ok(!g.dev.files.has(`${STATE}/BOOT`));
  assert.equal((await install(g, "0.1.0", [])).ok, true, "and it can be installed again");

  const p = goggles();
  await install(p, "0.1.0", ["analog"]);
  p.put("/data/tinkerglass/config/analog.conf", "bandwidth=1\n");
  await N3.uninstall(p.dev, true, { log: () => {}, service: p.service });
  assert.deepEqual([...p.dev.files.keys()].filter((f) => f.startsWith("/data/")), []);
});

test("an install is refused before it changes anything: RAM, the kill switch, no service channel", async () => {
  const g = goggles(), before = g.changes();
  await assert.rejects(install(g, "0.1.0", [], false, { target: "ram" }), /RAM install is not supported/);
  await assert.rejects(install(g, "0.1.0", [], false, { service: undefined }), /installing needs the goggles' dji_services channel/);
  assert.equal(g.changes(), before);
  g.put(`${STATE}/DISABLED`, "");
  await assert.rejects(install(g, "0.1.0", []), /the kill switch is on/);
  assert.equal(g.changes(), before);
});

test("an update refuses a previous vendor mode it cannot restore before stopping the UI", async () => {
  const g = goggles({ starts: (version) => version !== "0.2.0" });
  assert.ok((await install(g, "0.1.0", ["analog"])).ok);
  const index = `${CURRENT}/flat.index`, path = "/vendor/tg_analog.so";
  const saved = new TextDecoder().decode(g.dev.files.get(index)!.data);
  assert.ok(saved.includes(`file vendor ${path} 0644 `));
  g.put(index, saved.replace(`file vendor ${path} 0644 `, `file vendor ${path} 0750 `));
  g.dev.files.get(path)!.mode = "0750";
  const before = g.programs(), changes = g.changes();
  await assert.rejects(install(g, "0.2.0", ["analog"]), /cannot restore.*tg_analog\.so.*0750/);
  assert.equal(g.changes(), changes);
  assert.deepEqual(g.programs(), before);
  assert.ok(g.dev.files.has(`${STATE}/ui.pid`));
});
