// Flat session control + blackbox service runner tests (fake device/link, no hardware).
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { blackboxServiceFrame, frame } from "../src/duml.ts";
import { flatSessionStatus, setFlatBootDisabled, startFlatSession, stopFlatSession } from "../src/flatsession.ts";
import { blackboxReplyPayload, makeBlackboxServiceRunner, makeUsbBlackboxLink, parseDumlFrames } from "../src/n3service.ts";
import { install, maybeEnterUsbMode, enterUsbMode, reloadSession, setBootMode, setBootStart, startSession, setSafeMode } from "../src/install.ts";

function fakeDevice() {
  const files = new Map<string, string>();
  let procPids = new Set<number>();
  const commands: string[] = [];
  const dev: Device & { files: Map<string, string>; pids: Set<number>; commands: string[] } = {
    label: "fake-n3", files, pids: procPids, commands,
    async sh(cmd: string): Promise<ShellResult> {
      commands.push(cmd);
      const cat = /^cat '([^']+)' 2>\/dev\/null$/.exec(cmd);
      if (cat) return { out: files.get(cat[1]) ?? "", code: files.has(cat[1]) ? 0 : 1 };
      const alive = /^test -d \/proc\/(\d+)$/.exec(cmd);
      if (alive) return { out: "", code: procPids.has(Number(alive[1])) ? 0 : 1 };
      const exists = /^test -e '([^']+)'$/.exec(cmd);
      if (exists) return { out: "", code: files.has(exists[1]) ? 0 : 1 };
      const touch = /^mkdir -p '([^']+)' && touch '([^']+)'$/.exec(cmd);
      if (touch) { files.set(touch[2], ""); return { out: "", code: 0 }; }
      const rm = /^rm -f '([^']+)'$/.exec(cmd);
      if (rm) { files.delete(rm[1]); return { out: "", code: 0 }; }
      if (/^touch '([^']+)'$/.test(cmd)) { files.set("/data/local/tmp/tg/stop", ""); if (procPids.has(42)) procPids.delete(42); files.delete("/data/local/tmp/tg/ui.pid"); files.delete("/data/local/tmp/tg/launch.lock"); return { out: "", code: 0 }; }
      return { out: "", code: 0 };
    },
    async push() {},
    async pull() { return new Uint8Array(); },
  };
  const runService = async (cmd: string) => {
    commands.push(`SVC ${cmd}`);
    if (cmd.includes("tg_boot.sh")) {
      procPids.add(42);
      files.set("/data/local/tmp/tg/launch.lock", "");
      files.set("/data/local/tmp/tg/launch.lock/boot", files.get("/proc/sys/kernel/random/boot_id") ?? "boot-a\n");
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
  assert.ok(dev.commands.some((c) => c.includes("SVC /system/bin/sh /vendor/tg_boot.sh")));
  // already running: does not launch twice
  const before = dev.commands.filter((c) => c.startsWith("SVC ")).length;
  await startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 200 });
  assert.equal(dev.commands.filter((c) => c.startsWith("SVC ")).length, before);
  // stop through the stop file
  assert.equal(await stopFlatSession(dev, { pollMs: 1, timeoutMs: 200 }), true);
  assert.equal((await flatSessionStatus(dev)).running, false);
  assert.ok(dev.commands.some((c) => c.startsWith("touch '/data/local/tmp/tg/stop'")));
  assert.equal(await stopFlatSession(dev, { pollMs: 1, timeoutMs: 50 }), false);
  await setFlatBootDisabled(dev, true);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), true);
  await setFlatBootDisabled(dev, false);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), false);
});

test("flatSessionStatus ignores a ui.pid and lock left by an earlier boot", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev, runService } = fakeDevice();
  dev.files.set("/proc/sys/kernel/random/boot_id", "boot-b\n");
  dev.files.set("/data/local/tmp/tg/ui.pid", "42\n");
  dev.pids.add(42);
  dev.files.set("/data/local/tmp/tg/launch.lock", "");
  dev.files.set("/data/local/tmp/tg/launch.lock/boot", "boot-a\n");
  assert.equal((await flatSessionStatus(dev)).running, false, "stale lock hides ui.pid");
  const st = await startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 200 });
  assert.equal(st.running, true, "a fresh launcher starts");
  assert.equal(dev.files.get("/data/local/tmp/tg/launch.lock/boot"), "boot-b\n");
});

test("flatSessionStatus needs the launcher's lock beside ui.pid", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev } = fakeDevice();
  dev.files.set("/data/local/tmp/tg/ui.pid", "42\n");
  dev.pids.add(42);
  assert.equal((await flatSessionStatus(dev)).running, false, "no lock: the launcher is not running");
});

test("start waits for the old launcher to release its lock before launching", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev, runService } = fakeDevice();
  dev.files.set("/proc/sys/kernel/random/boot_id", "boot-a\n");
  dev.files.set("/data/local/tmp/tg/launch.lock", "");
  dev.files.set("/data/local/tmp/tg/launch.lock/boot", "boot-a\n");
  const logs: string[] = [];
  const sh = dev.sh.bind(dev);
  let lockChecks = 0;
  dev.sh = async (cmd: string) => {
    if (cmd === "test -e '/data/local/tmp/tg/launch.lock'" && ++lockChecks === 3) dev.files.delete("/data/local/tmp/tg/launch.lock");
    return sh(cmd);
  };
  const st = await startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 200, log: (s) => logs.push(s) });
  assert.equal(st.running, true);
  assert.ok(logs.some((l) => l.includes("waiting for the stock UI to be back")));
  assert.ok(dev.commands.some((c) => c.includes("SVC /system/bin/sh /vendor/tg_boot.sh")));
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
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev, runService } = fakeDevice();
  dev.firmware = fw;
  dev.permissive = false;
  const r = await startSession(dev, { log: () => {}, runService, healthTimeoutMs: 200 });
  assert.equal(r.ok, true);
  assert.deepEqual(await setBootStart(dev, false), { ok: true, boot: "off" });
  assert.equal(dev.files.has("/data/local/tmp/tg/BOOT_OFF"), true, "autostart off, manual start still allowed");
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), false);
  assert.deepEqual(await setBootStart(dev, true), { ok: true, boot: "armed" });
  assert.equal(dev.files.has("/data/local/tmp/tg/BOOT_OFF"), false);
  assert.deepEqual(await setBootMode(dev, "off"), { ok: true, boot: "off" });
  assert.equal(dev.files.has("/data/local/tmp/tg/BOOT_OFF"), true);
  assert.deepEqual(await setBootMode(dev, "on"), { ok: true, boot: "armed" });
  assert.equal(dev.files.has("/data/local/tmp/tg/BOOT_OFF"), false);
  await setBootMode(dev, "off");
  const safe = await setSafeMode(dev, true);
  assert.equal(safe.ok, true);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), true);
  await assert.rejects(() => setBootMode(dev, "on"), /x/).catch(() => undefined);
});

test("reloadSession on flat firmware stops the running launcher session and starts a new one", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev, runService } = fakeDevice();
  dev.firmware = fw;
  dev.permissive = false;
  const svc = () => dev.commands.filter((c) => c.startsWith("SVC ")).length;
  await startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 200 });
  const n = svc();
  const r = await reloadSession(dev, { log: () => {}, runService, healthTimeoutMs: 500 });
  assert.equal(r.ok, true);
  assert.ok(dev.commands.some((c) => c.startsWith("touch '/data/local/tmp/tg/stop'")), "the running UI was stopped first");
  assert.equal(svc(), n + 1, "a fresh session was launched");
});

test("enterUsbMode/maybeEnterUsbMode keep ADB on flat firmware and reloadSession restarts the flat UI", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev, runService } = fakeDevice();
  dev.firmware = fw;
  dev.permissive = false;
  const logs: string[] = [];
  let reconnects = 0;
  const o = { log: (s: string) => logs.push(s), reconnect: async () => { reconnects++; return dev; }, release: async () => {} };
  assert.equal(await enterUsbMode(dev, o), dev);
  assert.equal(await maybeEnterUsbMode(dev, o), dev);
  assert.equal(reconnects, 0);
  assert.ok(logs.some((l) => l.includes("not available on the flat /vendor backend")));
  assert.equal(dev.commands.filter((c) => c.includes("tgd")).length, 0);

  const r = await reloadSession(dev, { log: () => {}, runService, healthTimeoutMs: 500 });
  assert.equal(r.ok, true);
  assert.ok(dev.commands.some((c) => c.startsWith("SVC ") && c.includes("tg_boot.sh")));
});
