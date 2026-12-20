// Flat session control + blackbox service runner tests (fake device/link, no hardware).
import assert from "node:assert/strict";
import { test } from "node:test";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { blackboxServiceFrame, frame } from "../src/duml.ts";
import { flatTiming, bootTriggerPayload, flatSessionStatus, setFlatBootStart, setFlatKillSwitch, startFlatSession, stopFlatSession } from "../src/flatsession.ts";

flatTiming.healthMs = 0;   // the health check's interval: covered by its own test
import { blackboxReplyPayload, makeBlackboxServiceRunner, makeUsbBlackboxLink, parseDumlFrames } from "../src/n3service.ts";
import { backendOf } from "../src/backend.ts";

function fakeDevice(fw = firmwareInfo("01.00.0900", "zv300")) {
  const files = new Map<string, string>();
  let procPids = new Set<number>();
  const commands: string[] = [];
  const dev: Device & { files: Map<string, string>; pids: Set<number>; commands: string[] } = {
    label: "fake-n3", files, pids: procPids, commands,
    async sh(cmd: string): Promise<ShellResult> {
      commands.push(cmd);
      const cat = /^cat '([^']+)' 2>(?:\/dev\/null|&1)$/.exec(cmd);
      if (cat) {
        if (files.has(cat[1])) return { out: files.get(cat[1])!, code: 0 };
        return { out: cmd.endsWith("2>&1") ? "cat: No such file or directory\n" : "", code: 1 };
      }
      const alive = /^test -d \/proc\/(\d+)$/.exec(cmd);
      if (alive) return { out: "", code: procPids.has(Number(alive[1])) ? 0 : 1 };
      const exists = /^test -e '([^']+)'$/.exec(cmd);
      if (exists) return { out: "", code: files.has(exists[1]) ? 0 : 1 };
      const touch = /^umask 022; mkdir -p '([^']+)' && touch '([^']+)' && sync$/.exec(cmd);
      if (touch) { files.set(touch[2], ""); return { out: "", code: 0 }; }
      const rm = /^rm -f '([^']+)'(?: && sync)?$/.exec(cmd);
      if (rm) { files.delete(rm[1]); return { out: "", code: 0 }; }
      if (/^touch '([^']+)'$/.test(cmd)) { files.set("/data/local/tmp/tg/stop", ""); if (procPids.has(42)) procPids.delete(42); files.delete("/data/local/tmp/tg/ui.pid"); files.delete("/data/local/tmp/tg/launch.lock"); return { out: "", code: 0 }; }
      return { out: "", code: 0 };
    },
    async push() {},
    async pull() { return new Uint8Array(); },
  };
  const runService = async (cmd: string) => {
    commands.push(`SVC ${cmd}`);
    if (/tg_boot\.sh arm/.test(cmd)) {
      const payload = bootTriggerPayload(fw.flat!);
      files.set("/data/local/tmp/tg/trigger.result", "ok\n");
      files.set(`${device.paths.cache_dir}/${device.files.cache_tag}`, `upgrade_tag:${device.init.cache_tag_key}\nvalue:0x${payload.length.toString(16)}\n`);
      files.set(`${device.paths.cache_dir}/${device.files.cache_block}`, payload);
      return;
    }
    if (/tg_boot\.sh disarm/.test(cmd)) {
      files.set("/data/local/tmp/tg/trigger.result", "ok\n");
      files.delete(`${device.paths.cache_dir}/${device.files.cache_tag}`);
      files.delete(`${device.paths.cache_dir}/${device.files.cache_block}`);
      return;
    }
    if (cmd.includes("tg_boot.sh")) {
      procPids.add(42);
      files.set("/data/local/tmp/tg/launch.lock", "");
      files.set("/data/local/tmp/tg/ui.pid", "42\n");
      files.set("/data/tinkerglass/run/health", "pid=42 loaded=3 expected=3 frames=12 t=2\n");
    }
  };
  return { dev, runService };
}

test("startFlatSession launches through dji_services, polls pid and stops via stop file", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev, runService } = fakeDevice();
  assert.equal((await flatSessionStatus(dev)).running, false);
  const st = await startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 200 });
  assert.deepEqual(st, { running: true, pid: 42, loaded: 3, expected: 3, frames: 12, healthy: true });
  assert.ok(dev.commands.some((c) => c.includes("SVC /system/bin/sh /vendor/tg_boot.sh start ")));
  // already running: does not launch twice
  const before = dev.commands.filter((c) => c.startsWith("SVC ")).length;
  await startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 200 });
  assert.equal(dev.commands.filter((c) => c.startsWith("SVC ")).length, before);
  // stop through the stop file
  assert.equal(await stopFlatSession(dev, { pollMs: 1, timeoutMs: 200 }), true);
  assert.equal((await flatSessionStatus(dev)).running, false);
  assert.ok(dev.commands.some((c) => c.startsWith("touch '/data/local/tmp/tg/stop'")));
  assert.equal(await stopFlatSession(dev, { pollMs: 1, timeoutMs: 50 }), false);
  await setFlatKillSwitch(dev, true);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), true);
  await assert.rejects(startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 50 }), /the kill switch is on/);
  await setFlatKillSwitch(dev, false);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), false);
  dev.files.set("/data/local/tmp/tg/attempts", "2\n");
  await setFlatBootStart(dev, fw, true, runService);
  assert.deepEqual([dev.files.has("/data/local/tmp/tg/BOOT"), dev.files.has("/data/local/tmp/tg/attempts")], [true, false], "turning it on ends a pause");
  assert.equal(dev.files.get(`${device.paths.cache_dir}/${device.files.cache_block}`), bootTriggerPayload(fw.flat!));
  await setFlatBootStart(dev, fw, false, runService);
  assert.equal(dev.files.has("/data/local/tmp/tg/BOOT"), false);
  assert.equal(dev.files.has(`${device.paths.cache_dir}/${device.files.cache_block}`), false);
});

test("a start waits for the last launcher to end; one that ended with the power is not waited for", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300"), LOCK = "/data/local/tmp/tg/launch.lock", BOOT_ID = "/proc/sys/kernel/random/boot_id";
  const { dev, runService } = fakeDevice();
  dev.files.set(LOCK, "");
  let launched = 0;
  const launcher = async (cmd: string) => { launched++; if (!dev.files.has(LOCK)) await runService(cmd); };   // as tg_boot.sh does
  setTimeout(() => dev.files.delete(LOCK), 40);
  assert.equal((await startFlatSession(dev, fw, launcher, { pollMs: 1, timeoutMs: 100 })).healthy, true);
  assert.equal(launched, 1);
  // a power cut: lock, pid and health report are still there
  dev.files.set(LOCK, ""); dev.files.set(`${LOCK}/boot`, "boot-1\n"); dev.files.set(BOOT_ID, "boot-1\n");
  assert.equal((await flatSessionStatus(dev)).running, true);
  dev.files.set(BOOT_ID, "boot-2\n");
  assert.equal((await flatSessionStatus(dev)).running, false, "not running after a power-on");
  // an orderly restart: the launcher removed its lock, ui.pid and the health report are left
  const left = new Map(dev.files);
  dev.files.delete(LOCK); dev.files.delete(`${LOCK}/boot`);
  assert.equal((await flatSessionStatus(dev)).running, false, "not running after a restart");
  for (const [f, t] of left) dev.files.set(f, t);
  const began = Date.now();
  await startFlatSession(dev, fw, async (cmd) => { dev.files.set(`${LOCK}/boot`, "boot-2\n"); await runService(cmd); }, { pollMs: 1, timeoutMs: 100 });
  assert.ok(Date.now() - began < 2000);
});

test("parseDumlFrames and blackboxReplyPayload match the service reply", () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").n3Adb!;
  const req = blackboxServiceFrame("echo hi", 0x1234, n3);
  const reqFrames = parseDumlFrames(req);
  assert.equal(reqFrames.length, 1);
  assert.equal(reqFrames[0].seq, 0x1234);
  assert.equal(reqFrames[0].cmdSet, n3.cmd_set);
  assert.equal(reqFrames[0].cmdId, n3.cmd_id);
  // reply: sender=n3.target, receiver=n3.sender, same seq/set/id, payload [0x00]
  const reply = frame([n3.target, n3.sender, 0x34, 0x12, 0xc0, n3.cmd_set, n3.cmd_id, 0x00]);
  const noise = new Uint8Array([1, 2, 3]);
  const blob = new Uint8Array(noise.length + reply.length);
  blob.set(noise); blob.set(reply, noise.length);
  const payload = blackboxReplyPayload(blob, 0x1234, n3);
  assert.deepEqual(Array.from(payload!), [0x00]);
  assert.equal(blackboxReplyPayload(reply, 0x1235, n3), null);
});

test("makeBlackboxServiceRunner matches seq, retries busy and rejects no-handler", async () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").n3Adb!;
  const sent: number[] = [];
  let replyStatus = 0xd7;
  const link = {
    async exchange(f: Uint8Array): Promise<Uint8Array | null> {
      const p = parseDumlFrames(f)[0];
      sent.push(p.seq);
      if (replyStatus === 0xff) return null;
      if (replyStatus === 0xfe) return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0xd7]);
      if (replyStatus < 0) return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0xe8]);
      return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, replyStatus]);
    },
  };
  const sleeps: number[] = [];
  const run = makeBlackboxServiceRunner(n3, link, { retries: 2, busyDelayMs: 7, sleep: async (ms) => { sleeps.push(ms); } });
  // busy -> busy -> ok
  replyStatus = 0xd7;
  let calls = 0;
  const link2 = { async exchange(f: Uint8Array) { const p = parseDumlFrames(f)[0]; calls++; const st = calls < 3 ? 0xd7 : 0x00; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, st]); } };
  await makeBlackboxServiceRunner(n3, link2, { retries: 3, busyDelayMs: 7, sleep: async (ms) => { sleeps.push(ms); } })("cp a b");
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [7, 7, 1100], "busy delays, then the pause after an accepted command");
  // e8 accepted (command ran)
  await makeBlackboxServiceRunner(n3, { async exchange(f) { const p = parseDumlFrames(f)[0]; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0xe8]); } }, { sleep: async () => {} })("cp a b");
  // e0 throws immediately
  await assert.rejects(() => makeBlackboxServiceRunner(n3, { async exchange(f) { const p = parseDumlFrames(f)[0]; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0xe0]); } }, { sleep: async () => {} })("cp a b"), /no handler/);
  // busy always: retries then throws
  replyStatus = 0xd7;
  await assert.rejects(() => run("cp a b"), /status 0xd7/);
  assert.equal(sent.length, 3);
  // timeout -> null: retries then throws
  replyStatus = 0xff;
  await assert.rejects(() => run("cp a b"), /no reply/);
});

test("makeUsbBlackboxLink sends the frame and returns reply bytes", async () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").n3Adb!;
  const sent: Uint8Array[] = [];
  let seqSeen = 0;
  const usb = {
    async transferOut(ep: number, data: Uint8Array) {
      assert.equal(ep, 4);
      sent.push(new Uint8Array(data));
      seqSeen = parseDumlFrames(data)[0].seq;
      return {};
    },
    async transferIn(ep: number) {
      assert.equal(ep, 5);
      const f = frame([n3.target, n3.sender, seqSeen & 0xff, seqSeen >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0x00]);
      return { data: { buffer: f.buffer as ArrayBuffer, byteOffset: 0, byteLength: f.byteLength } };
    },
  };
  const link = makeUsbBlackboxLink(usb, 4, 5, 5);
  const run = makeBlackboxServiceRunner(n3, link, { sleep: async () => {} });
  await run("echo hi");
  assert.equal(sent.length, 1);
  assert.equal(parseDumlFrames(sent[0])[0].cmdSet, n3.cmd_set);
});

test("makeUsbBlackboxLink gives up on a write the goggles never take", async () => {
  const link = makeUsbBlackboxLink({ transferOut: () => new Promise(() => {}), transferIn: async () => null }, 4, 5, 5);
  await assert.rejects(link.exchange(new Uint8Array(12), 30), /do not take data over USB/);
});

test("makeUsbBlackboxLink keeps a slow reply (later than readMs) and does not lose it", async () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").n3Adb!;
  let seqSeen = 0;
  const usb = {
    async transferOut(_ep: number, data: Uint8Array) { seqSeen = parseDumlFrames(data)[0].seq; return {}; },
    async transferIn(_ep: number) {
      await new Promise((r) => setTimeout(r, 60));    // slower than readMs (5): the old race dropped it
      const f = frame([n3.target, n3.sender, seqSeen & 0xff, seqSeen >> 8, 0xc0, n3.cmd_set, n3.cmd_id, 0x00]);
      return { data: { buffer: f.buffer as ArrayBuffer, byteOffset: 0, byteLength: f.byteLength } };
    },
  };
  const link = makeUsbBlackboxLink(usb, 4, 5, 5);
  const run = makeBlackboxServiceRunner(n3, link, { sleep: async () => {} , timeoutMs: 1000 });
  await run("cp a b");
});

test("flat boot/session control functions use the flat backend", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300"), backend = backendOf(fw);
  const { dev, runService } = fakeDevice();
  let opened = 0, closed = 0;
  const service = async () => { opened++; return { run: runService, close: async () => { closed++; } }; };
  dev.firmware = fw;
  dev.permissive = false;
  const r = await backend.start(dev, { log: () => {}, service, healthTimeoutMs: 200 });
  assert.equal(r.ok, true);
  const o = { log: () => {}, service }, has = (n: string) => dev.files.has(`/data/local/tmp/tg/${n}`);
  await assert.rejects(backend.setBootStart(dev, true, o), /not installed/);
  // installed: start at power-on arms the /cache trigger through the service channel
  dev.pull = async (path) => new TextEncoder().encode(path.endsWith("flat.index") ? "tinkerglass-flat 1\nversion 1\nid 1\n" : "payload");
  assert.deepEqual(await backend.setBootStart(dev, true, o), { ok: true, boot: "armed" });
  assert.deepEqual([has("BOOT"), has("DISABLED")], [true, false]);
  assert.ok(dev.files.has(`${device.paths.cache_dir}/${device.files.cache_block}`));
  assert.deepEqual(await backend.setBootMode(dev, "off", o), { ok: true, boot: "off" });
  assert.deepEqual([has("BOOT"), has("DISABLED")], [false, false], "off is not the kill switch: a host can still start the mods");
  assert.ok(!dev.files.has(`${device.paths.cache_dir}/${device.files.cache_block}`));
  await backend.setBootMode(dev, "never", o);
  assert.equal(has("DISABLED"), true);
  assert.deepEqual(await backend.setBootMode(dev, "on", o), { ok: true, boot: "armed" });
  assert.deepEqual([has("BOOT"), has("DISABLED")], [true, false]);
  const safe = await backend.setSafeMode(dev, true);
  assert.equal(safe.ok, true);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), true);
  assert.deepEqual([opened, closed], [4, 4], "the service channel is opened for each start/arm/disarm");
  await setFlatKillSwitch(dev, false);
  await assert.rejects(backend.start(dev, { log: () => {} }), /needs the goggles' dji_services channel/);
});

test("enterUsbMode/maybeEnterUsbMode keep ADB on flat firmware and reloadSession restarts the flat UI", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300"), backend = backendOf(fw);
  const { dev, runService } = fakeDevice();
  const service = async () => ({ run: runService, close: async () => {} });
  dev.firmware = fw;
  dev.permissive = false;
  const logs: string[] = [];
  let reconnects = 0;
  const o = { log: (s: string) => logs.push(s), reconnect: async () => { reconnects++; return dev; }, release: async () => {} };
  assert.equal(await backend.enterUsbMode(dev, o), dev);
  assert.equal(await backend.maybeEnterUsbMode(dev, o), dev);
  assert.equal(reconnects, 0);
  assert.ok(logs.some((l) => l.includes("not available on the flat /vendor backend")));
  assert.equal(dev.commands.filter((c) => c.includes("tgd")).length, 0);

  const r = await backend.reload(dev, { log: () => {}, service, healthTimeoutMs: 500 });
  assert.equal(r.ok, true);
  const launches = () => dev.commands.filter((c) => c.startsWith("SVC ") && c.includes("tg_boot.sh start")).length;
  assert.equal(launches(), 1);
  // settings are read at the UI's start: a healthy session is stopped and started again
  for (const again of [backend.reload, backend.start]) {
    dev.commands.length = 0;
    assert.equal((await again(dev, { log: () => {}, service, healthTimeoutMs: 500 })).ok, true);
    const stop = dev.commands.indexOf("touch '/data/local/tmp/tg/stop'"), start = dev.commands.findIndex((c) => c.includes("tg_boot.sh start"));
    assert.ok(stop >= 0 && stop < start, dev.commands.join("\n"));
    assert.equal(launches(), 1);
  }
  // with the kill switch on nothing would come back: the running mods are left alone
  dev.files.set("/data/local/tmp/tg/DISABLED", "");
  await assert.rejects(backend.reload(dev, { log: () => {}, service }), /the kill switch is on/);
  assert.equal((await flatSessionStatus(dev)).running, true);
});

test("a start counts only once the same UI ran healthy through the health check", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300"), was = flatTiming.healthMs;
  flatTiming.healthMs = 60;
  try {
    const healthy = fakeDevice(), began = Date.now();
    assert.equal((await startFlatSession(healthy.dev, fw, healthy.runService, { pollMs: 1, timeoutMs: 1000 })).healthy, true);
    assert.ok(Date.now() - began >= 60, "returned on the loader's first report");
    // the UI reports healthy, then ends before the check
    const dies = fakeDevice();
    const run = async (cmd: string) => {
      await dies.runService(cmd);
      setTimeout(() => { dies.dev.pids.delete(42); dies.dev.files.delete("/data/local/tmp/tg/ui.pid"); dies.dev.files.delete("/data/local/tmp/tg/launch.lock"); }, 20);
    };
    await assert.rejects(startFlatSession(dies.dev, fw, run, { pollMs: 1, timeoutMs: 1000 }), /ended before its 0\.06 s health check/);
  } finally { flatTiming.healthMs = was; }
});

test("disarm without the launcher's answer counts only when /cache shows the trigger gone", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev, runService } = fakeDevice();
  await setFlatBootStart(dev, fw, true, runService);
  const silent = async (cmd: string) => { if (!/tg_boot\.sh disarm/.test(cmd)) await runService(cmd); };
  await assert.rejects(setFlatBootStart(dev, fw, false, silent), /did not remove the boot trigger/);
  // gone without an answer (the launcher removed it, then failed): fine
  dev.files.delete(`${device.paths.cache_dir}/${device.files.cache_tag}`);
  dev.files.delete(`${device.paths.cache_dir}/${device.files.cache_block}`);
  await setFlatBootStart(dev, fw, false, silent);
  assert.equal(dev.files.has("/data/local/tmp/tg/BOOT"), false);
});
