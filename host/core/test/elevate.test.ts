/// <reference types="w3c-web-usb" />
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { blackboxCommandPayload, blackboxReplyStatus, frame, takeFrames } from "../src/duml.ts";
import {
  BLACKBOX_BUSY, BLACKBOX_NO_HANDLER, BLACKBOX_OK, elevateConfig, elevatedSh, elevateScript, parseElevated, RC_MARK,
  sessionSh, type BlackboxSend,
} from "../src/elevate.ts";
import { blackboxSender } from "../src/usb.ts";

const n3 = firmwareInfo("01.00.0900", "zv300");
const g3 = firmwareInfo("01.00.1600", "zv902");
const cfg = n3.adbBlackbox!;
const el = cfg.elevate!;

/** Goggles with an in-memory /data/dji: root ADB pushes, cats and removes; the blackbox runs the
 *  pushed script in a real shell and writes the output file the way the contract command does. */
class FakeN3 implements Device {
  readonly label = "fake n3";
  firmware = n3;
  permissive = false;
  files = new Map<string, string>();
  shCmds: string[] = [];
  /** what the next sends answer (then BLACKBOX_OK); "skip": answer OK but run nothing */
  replies: (number | null | "skip")[] = [];
  sends = 0;
  blackbox?: BlackboxSend = async (cmd) => {
    this.sends++;
    assert.equal(cmd, el.command);
    const r = this.replies.shift() ?? BLACKBOX_OK;
    if (r === BLACKBOX_BUSY || r === BLACKBOX_NO_HANDLER || r === "skip") return r === "skip" ? BLACKBOX_OK : r;
    const script = this.files.get(el.script) ?? "";
    // the real command runs in the background: the answer comes before the output
    setTimeout(() => {
      const p = spawnSync("sh", ["-c", script], { encoding: "utf8" });
      this.files.set(el.out, `s\n${p.stdout}${p.stderr}${RC_MARK}${p.status}\n`);
    }, 20);
    return r;
  };

  async sh(cmd: string): Promise<ShellResult> {
    this.shCmds.push(cmd);
    const cat = /^cat '([^']+)' 2>\/dev\/null$/.exec(cmd);
    if (cat) return this.files.has(cat[1]) ? { out: this.files.get(cat[1])!, code: 0 } : { out: "", code: 1 };
    if (cmd.startsWith("rm -f ")) {
      for (const m of cmd.matchAll(/'([^']+)'/g)) this.files.delete(m[1]);
      return { out: "", code: 0 };
    }
    return { out: "", code: 0 };
  }
  async push(path: string, data: Uint8Array) { this.files.set(path, new TextDecoder().decode(data)); }
  async pull(): Promise<Uint8Array> { throw new Error("not used"); }
}

const fast = { pollMs: 5, timeoutMs: 2000 };

test("the elevate command is allow-listed and fits dji_blackbox's 254-byte string", () => {
  assert.ok(cfg.allowed_commands.includes(el.command));
  assert.doesNotThrow(() => blackboxCommandPayload(el.command, cfg));
});

test("only goggles that stay enforcing elevate", () => {
  assert.ok(elevateConfig(n3));
  assert.equal(elevateConfig(g3), null);
  assert.equal(elevateConfig(undefined), null);
});

test("parseElevated takes only a finished output file of the same run", () => {
  const raw = `s\n${elevateScript("ab", "x").split("\n")[0]}\nhello\n${RC_MARK}3\n`;
  assert.deepEqual(parseElevated(raw, "ab"), { out: "hello\n", code: 3 });
  assert.equal(parseElevated(raw, "cd"), null, "a stale file from another run");
  assert.equal(parseElevated(raw.slice(0, raw.indexOf(RC_MARK)), "ab"), null, "not finished");
});

test("elevatedSh returns the output and exit code and removes the script", async () => {
  const dev = new FakeN3();
  const r = await elevatedSh(dev, dev.blackbox!, "echo one; echo two >&2; exit 7", fast);
  assert.equal(r.code, 7);
  assert.equal(r.out, "one\ntwo\n");
  assert.equal(dev.files.size, 0, "script and output removed");
});

test("elevatedSh retries while dji_blackbox is busy and refuses without a handler", async () => {
  const dev = new FakeN3();
  dev.replies = [BLACKBOX_BUSY, BLACKBOX_BUSY];
  assert.equal((await elevatedSh(dev, dev.blackbox!, "true", fast)).code, 0);
  assert.equal(dev.sends, 3);
  dev.replies = [BLACKBOX_NO_HANDLER];
  await assert.rejects(elevatedSh(dev, dev.blackbox!, "true", fast), /no log export handler/);
});

test("elevatedSh takes a lost answer as sent and still reads the output", async () => {
  const dev = new FakeN3();
  dev.replies = [null];
  assert.equal((await elevatedSh(dev, dev.blackbox!, "echo hi", fast)).out, "hi\n");
});

test("elevatedSh times out when nothing ran, and leaves nothing behind", async () => {
  const dev = new FakeN3();
  dev.replies = ["skip"];
  await assert.rejects(elevatedSh(dev, dev.blackbox!, "true", { pollMs: 5, timeoutMs: 50 }), /no answer/);
  assert.equal(dev.files.size, 0);
});

test("concurrent elevated commands run one at a time", async () => {
  const dev = new FakeN3();
  const rs = await Promise.all([1, 2, 3].map((n) => elevatedSh(dev, dev.blackbox!, `echo ${n}`, fast)));
  assert.deepEqual(rs.map((r) => r.out), ["1\n", "2\n", "3\n"]);
});

test("sessionSh: the root shell on Goggles 3, the blackbox on the N3", async () => {
  const dev = new FakeN3();
  dev.firmware = g3;
  await sessionSh(dev, "echo direct");
  assert.equal(dev.sends, 0);
  assert.ok(dev.shCmds.includes("echo direct"));
  dev.firmware = n3;
  assert.equal((await sessionSh(dev, "echo up", fast)).out, "up\n");
  assert.equal(dev.sends, 1);
  dev.blackbox = undefined;
  await assert.rejects(sessionSh(dev, "true"), /DUML USB interface/);
});

/** dji_blackbox's answer to our frame `seq` */
const reply = (seq: number, status: number) =>
  frame([cfg.target, cfg.sender, seq & 0xff, seq >> 8, 0xc0, cfg.cmd_set, cfg.cmd_id, status]);

test("takeFrames cuts frames across reads and drops noise and bad CRCs", () => {
  const a = reply(0x1234, 0xe8), b = reply(0x1235, 0x00);
  const bad = reply(0x1236, 0x00); bad[bad.length - 1] ^= 0xff;
  const stream = new Uint8Array([0x00, 0x13, ...a, ...bad, ...b]);
  const first = takeFrames(stream.slice(0, 10));
  assert.equal(first.frames.length, 0);
  const all = takeFrames(new Uint8Array([...first.rest, ...stream.slice(10)]));
  assert.deepEqual(all.frames.map((f) => blackboxReplyStatus(f, f.seq, cfg)), [0xe8, 0x00]);
  assert.equal(all.rest.length, 0);
  assert.equal(blackboxReplyStatus(all.frames[0], 0x9999, cfg), null, "another sequence number");
});

test("blackboxSender claims the DUML interface and matches answers by sequence number", async () => {
  const outs: Uint8Array[] = [];
  const pending: ((r: USBInTransferResult) => void)[] = [];
  const queued: Uint8Array[] = [];
  const give = (b: Uint8Array) => {
    const p = pending.shift();
    if (p) p({ data: new DataView(b.buffer, b.byteOffset, b.byteLength), status: "ok" } as USBInTransferResult);
    else queued.push(b);
  };
  const claimed: number[] = [];
  const d = {
    opened: true,
    configuration: {
      interfaces: [{
        interfaceNumber: 4,
        alternates: [{ interfaceClass: 0xff, endpoints: [{ direction: "out", type: "bulk", endpointNumber: 4 }, { direction: "in", type: "bulk", endpointNumber: 5 }] }],
      }],
    },
    claimInterface: async (n: number) => { claimed.push(n); },
    transferOut: async (_ep: number, data: Uint8Array) => {
      outs.push(data);
      const seq = data[6] | (data[7] << 8);
      // a foreign frame first, then the answer split in two reads
      setTimeout(() => { give(reply(seq + 7, 0x11)); const r = reply(seq, 0xe8); give(r.slice(0, 5)); give(r.slice(5)); }, 5);
      return { status: "ok", bytesWritten: data.length };
    },
    transferIn: () => new Promise<USBInTransferResult>((res) => {
      const q = queued.shift();
      if (q) res({ data: new DataView(q.buffer, q.byteOffset, q.byteLength), status: "ok" } as USBInTransferResult);
      else pending.push(res);
    }),
  } as unknown as USBDevice;
  const send = blackboxSender(d, cfg, 500);
  assert.equal(await send(el.command), 0xe8);
  assert.equal(await send(el.command), 0xe8);
  assert.deepEqual(claimed, [4], "claimed once");
  assert.equal(outs.length, 2);
  assert.notEqual(outs[0][6] | (outs[0][7] << 8), outs[1][6] | (outs[1][7] << 8));
  assert.throws(() => blackboxCommandPayload("reboot", cfg), /not allowed/);
});
