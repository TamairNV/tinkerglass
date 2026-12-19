/// <reference types="w3c-web-usb" />
// The DUML pipe follows interface 4's own endpoints in every USB mode.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blackboxCommandFrame, DUML_PORTS, frame, makePkt } from "../src/duml.ts";
import { firmware } from "../src/contract.ts";
import { enableAdb, resolvePipes } from "../src/usb.ts";

type If = { n: number; cls: [number, number, number]; eps: [number, "in" | "out"][] };
function fakeDevice(ifs: If[]): USBDevice {
  const interfaces = ifs.map((i) => ({
    interfaceNumber: i.n,
    alternates: [{
      interfaceClass: i.cls[0], interfaceSubclass: i.cls[1], interfaceProtocol: i.cls[2],
      endpoints: i.eps.map(([endpointNumber, direction]) => ({ endpointNumber, direction, type: "bulk" })),
    }],
  }));
  return { configuration: { interfaces } } as unknown as USBDevice;
}
const bulkIf = (n: number, out: number, inp: number, cls: [number, number, number] = [0xff, 0x43, 1]): If =>
  ({ n, cls, eps: [[out, "out"], [inp, "in"]] });
const ports = DUML_PORTS;

test("stock mode: interface 4 with endpoints 4 OUT / 5 IN", () => {
  // rndis 0-1, mass storage 2, DJI bulk 3-7 (as read from the goggles)
  const d = fakeDevice([
    { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
    bulkIf(3, 3, 4), bulkIf(4, 4, 5), bulkIf(5, 5, 6), bulkIf(6, 6, 7), bulkIf(7, 7, 8),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 4, epIn: 5 });
});

test("tinkerglass mode: interface 4 with endpoints 4 OUT / 5 IN, as in stock", () => {
  // rndis 0-1, mass storage 2, DJI bulk 3, DUML 4, placeholders 5-7 without endpoints, ADB 8,
  // control 0 at 9, control 1 at 10, video at 11 (endpoints as read from the goggles)
  const none = (n: number): If => ({ n, cls: [0xff, 0x43, 1], eps: [] });
  const d = fakeDevice([
    { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
    bulkIf(3, 3, 4), bulkIf(4, 4, 5), none(5), none(6), none(7),
    bulkIf(8, 5, 6, [0xff, 0x42, 1]), bulkIf(9, 6, 7, [0xff, 0x54, 1]), bulkIf(10, 7, 8, [0xff, 0x54, 2]),
    bulkIf(11, 8, 9, [0xff, 0x54, 3]),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 4, epIn: 5 });
});

test("an older tinkerglass layout: interface 4 keeps DUML but its endpoints move to 5 / 5", () => {
  // control 0, control 1, mass storage, DJI bulk 3-7, ADB 8, video 9 (as enumerated on Windows)
  const d = fakeDevice([
    bulkIf(0, 1, 1, [0xff, 0x54, 1]), bulkIf(1, 2, 2, [0xff, 0x54, 2]),
    { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [3, "out"]] },
    bulkIf(3, 4, 4), bulkIf(4, 5, 5), bulkIf(5, 6, 6), bulkIf(6, 7, 7), bulkIf(7, 8, 8),
    bulkIf(8, 9, 9, [0xff, 0x42, 1]), bulkIf(9, 10, 10, [0xff, 0x54, 3]),
  ]);
  assert.deepEqual(resolvePipes(d, ports)[0], { iface: 4, epOut: 5, epIn: 5 });
});

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function fakeUsbSession(handshakeXml: string, n3Answer = 0x00) {
  const sent: Uint8Array[] = [];
  const listeners = new Set<(e: USBConnectionEvent) => void>();
  const replies = [frame([0xbc, 0x2a, 0x14, 0x27, 0xc0, 0x00, 0x4f, ...new TextEncoder().encode(handshakeXml)])];
  let closed = 0;
  const dev = {
    productName: "DJI Goggles",
    configuration: fakeDevice([
      { n: 0, cls: [0xe0, 1, 3], eps: [[2, "in"]] }, { n: 1, cls: [0x0a, 0, 0], eps: [[1, "in"], [1, "out"]] },
      { n: 2, cls: [8, 6, 0x50], eps: [[3, "in"], [2, "out"]] },
      bulkIf(3, 3, 4), bulkIf(4, 4, 5),
    ]).configuration,
    async open() {},
    async close() { closed++; },
    async selectConfiguration() {},
    async claimInterface() {},
    async releaseInterface() {},
    async transferIn() {
      if (!replies.length) throw new Error("eof");
      const reply = replies.shift()!;
      return { status: "ok", data: new DataView(reply.buffer, reply.byteOffset, reply.byteLength) };
    },
    async transferOut(_ep: number, data: BufferSource) {
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      const copy = new Uint8Array(view);
      sent.push(copy);
      if (copy[9] === 0x07) {
        for (const fn of listeners) fn({ device: dev } as unknown as USBConnectionEvent);
      }
      if (copy[9] === 0x19 && n3Answer >= 0) {
        const cmd = new TextDecoder().decode(copy.subarray(15, copy.length - 3)).replace(/^foo;/, "");
        const st = cmd.startsWith("test -f ") ? 0x00 : n3Answer;
        replies.push(frame([copy[5], copy[4], copy[6], copy[7], 0xc0, copy[9], copy[10], st]));
      }
      return { status: "ok", bytesWritten: copy.length };
    },
  } as unknown as USBDevice;
  const usb = {
    async getDevices() { return [dev]; },
    addEventListener(type: string, fn: (e: USBConnectionEvent) => void) { if (type === "disconnect") listeners.add(fn); },
    removeEventListener(type: string, fn: (e: USBConnectionEvent) => void) { if (type === "disconnect") listeners.delete(fn); },
  } as unknown as USB;
  return { usb, dev, sent, closed: () => closed };
}

test("enableAdb dispatches N3 blackbox 19/31 frame when handshake reports zv300", async () => {
  const { usb, dev, sent } = fakeUsbSession('<dji><device id="zv300"><firmware formal="01.00.0900"/></device></dji>');
  const r = await enableAdb(usb, {
    log: () => {},
    pick: async () => dev,
    confirmFirmware: async () => true,
    allowScan: true,
  });
  assert.equal(r.alreadyEnabled, false);
  assert.equal(r.firmware.version, "01.00.0900");
  assert.equal(r.cmdId, firmware.platforms.zv300.n3_adb.cmd_id);
  const n3 = firmware.platforms.zv300.n3_adb;
  const cmds = sent.filter((p) => p[9] === 0x19).map((p) => new TextDecoder().decode(p.subarray(15, p.length - 3)).replace(/^foo;/, ""));
  assert.deepEqual(cmds, ["test -f /data/dji/boot-adb.sh", n3.adb_command], "probe, then the command once");
  const adbPkt = sent.filter((p) => p[9] === 0x19).find((p) => new TextDecoder().decode(p.subarray(15, p.length - 3)).endsWith(n3.adb_command))!;
  const seq = adbPkt[6] | (adbPkt[7] << 8);
  assert.equal(hex(adbPkt), hex(blackboxCommandFrame(n3.adb_command, seq, n3)));
});

test("enableAdb keeps the G3 WMS 07/64 path unchanged for non-N3 handshakes", async () => {
  const { usb, dev, sent } = fakeUsbSession('<dji><device id="wm170" formal="01.00.1600"/></dji>');
  const r = await enableAdb(usb, {
    log: () => {},
    pick: async () => dev,
    confirmFirmware: async () => true,
  });
  assert.equal(r.alreadyEnabled, false);
  assert.equal(r.firmware.version, "01.00.1600");
  assert.equal(r.cmdId, firmware.platforms.zv902.adb_cmd_id);
  const enablePkts = sent.filter((p) => p[9] !== 0x00);
  assert.equal(enablePkts.length, 1);
  assert.equal(hex(enablePkts[0]), hex(makePkt(0x1b, 0x07, firmware.platforms.zv902.adb_cmd_id, [0x01], 0x40, 0x2711)));
});

test("enableAdb honors the injectable isN3 override", async () => {
  const { usb, dev, sent } = fakeUsbSession('<dji><device id="unknown" formal="01.00.0900"/></dji>');
  const seen: { device?: string; firmware?: string }[] = [];
  const r = await enableAdb(usb, {
    log: () => {},
    pick: async () => dev,
    confirmFirmware: async () => true,
    isN3: (hs) => { seen.push(hs); return true; },
  });
  assert.deepEqual(seen, [{ device: "unknown", firmware: "01.00.0900" }]);
  assert.equal(r.cmdId, firmware.platforms.zv300.n3_adb.cmd_id);
  const n3 = firmware.platforms.zv300.n3_adb;
  const cmds = sent.filter((p) => p[9] === 0x19).map((p) => new TextDecoder().decode(p.subarray(15, p.length - 3)).replace(/^foo;/, ""));
  assert.deepEqual(cmds, ["test -f /data/dji/boot-adb.sh", n3.adb_command], "probe, then the command once");
  const adbPkt = sent.filter((p) => p[9] === 0x19).find((p) => new TextDecoder().decode(p.subarray(15, p.length - 3)).endsWith(n3.adb_command))!;
  const seq = adbPkt[6] | (adbPkt[7] << 8);
  assert.equal(hex(adbPkt), hex(blackboxCommandFrame(n3.adb_command, seq, n3)));
});
