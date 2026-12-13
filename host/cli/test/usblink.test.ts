import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { device } from "../../core/src/contract.ts";
import { LinkGoggles } from "../../core/src/goggles.ts";
import { USB_CLASS, USB_PROTOCOL, USB_SUBCLASS, type ControlLink } from "../../core/src/link.ts";
import { openCliGoggles } from "../src/usblink.ts";
import { matchesVidPid, openWinUsbInterface, parseGuid, type WinUsbBackend, type WinUsbHandle } from "../src/winusb-pipe.ts";

describe("winusb-pipe", () => {
  test("parseGuid encodes Windows GUID struct layout (LE Data1/2/3, BE Data4)", () => {
    const b = parseGuid("{FB3E79DB-1002-4C4B-8308-ED6AE1D27E4A}");
    assert.deepEqual([...b], [
      0xdb, 0x79, 0x3e, 0xfb,
      0x02, 0x10,
      0x4b, 0x4c,
      0x83, 0x08, 0xed, 0x6a, 0xe1, 0xd2, 0x7e, 0x4a,
    ]);
    assert.throws(() => parseGuid("not-a-guid"));
  });

  test("matchesVidPid matches case-insensitively", () => {
    assert.equal(matchesVidPid("\\\\?\\USB#VID_2CA3&PID_0020&MI_00#6&1234", device.usb.vid, device.usb.pid), true);
    assert.equal(matchesVidPid("\\\\?\\usb#vid_2ca3&pid_0020&mi_01#6&1234", device.usb.vid, device.usb.pid), true);
    assert.equal(matchesVidPid("\\\\?\\usb#vid_1234&pid_0020&mi_00#6&1234", device.usb.vid, device.usb.pid), false);
  });

  test("openWinUsbInterface skips non-control0 interfaces and sends ZLP on exact packet multiples", async () => {
    const closed: string[] = [];
    const writes: Uint8Array[] = [];
    const aborted: number[] = [];
    const mkHandle = (name: string, proto: number): WinUsbHandle => ({
      descriptor: () => ({ bInterfaceClass: USB_CLASS, bInterfaceSubClass: USB_SUBCLASS, bInterfaceProtocol: proto, bNumEndpoints: 2 }),
      pipes: () => [
        { type: 2, id: 0x81, maxPacketSize: 512 },
        { type: 2, id: 0x01, maxPacketSize: 512 },
      ],
      async write(_id, data) { writes.push(new Uint8Array(data)); return data.length; },
      async read() { return new Uint8Array([1, 2, 3]); },
      abort(id) { aborted.push(id); },
      close() { closed.push(name); },
    });

    const backend: WinUsbBackend = {
      enumerate: () => [
        "\\\\?\\usb#vid_0000&pid_0000&mi_00#other",
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_01#ctrl1",
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_09#video",
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_00#ctrl0",
      ],
      open(path) {
        if (path.includes("ctrl1")) return mkHandle("ctrl1", USB_PROTOCOL.control1);
        if (path.includes("video")) return mkHandle("video", USB_PROTOCOL.video);
        if (path.includes("ctrl0")) return mkHandle("ctrl0", USB_PROTOCOL.control0);
        return null;
      },
    };

    const pipe = openWinUsbInterface(backend, {
      guid: device.usb.mode_guid,
      vid: device.usb.vid,
      pid: device.usb.pid,
      protocol: USB_PROTOCOL.control0,
    });
    assert.ok(pipe);
    assert.deepEqual(closed, ["ctrl1", "video"]);

    // non-multiple of 512: single write
    await pipe.send(new Uint8Array(10));
    assert.equal(writes.length, 1);
    // exact multiple of 512: followed by ZLP
    await pipe.send(new Uint8Array(512));
    assert.equal(writes.length, 3);
    assert.equal(writes[2].length, 0);

    assert.deepEqual([...await pipe.recv()], [1, 2, 3]);
    await pipe.close();
    assert.deepEqual(aborted, [0x81, 0x01]);
    assert.deepEqual(closed, ["ctrl1", "video", "ctrl0"]);
  });

  test("openWinUsbInterface returns null when control 0 is busy (open returns null)", () => {
    const closed: string[] = [];
    const backend: WinUsbBackend = {
      enumerate: () => [
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_00#ctrl0",
        "\\\\?\\usb#vid_2ca3&pid_0020&mi_01#ctrl1",
      ],
      open(path) {
        if (path.includes("ctrl0")) return null; // held by browser
        return {
          descriptor: () => ({ bInterfaceClass: USB_CLASS, bInterfaceSubClass: USB_SUBCLASS, bInterfaceProtocol: USB_PROTOCOL.control1, bNumEndpoints: 2 }),
          pipes: () => [],
          write: async () => 0,
          read: async () => new Uint8Array(),
          abort: () => {},
          close: () => { closed.push("ctrl1"); },
        };
      },
    };
    const pipe = openWinUsbInterface(backend, {
      guid: device.usb.mode_guid,
      vid: device.usb.vid,
      pid: device.usb.pid,
      protocol: USB_PROTOCOL.control0,
    });
    assert.equal(pipe, null);
    assert.deepEqual(closed, ["ctrl1"]);
  });
});

describe("CLI USB-first fallback", () => {
  const fakeGoggles = (via: "usb" | "adb") => new LinkGoggles({} as ControlLink, via);

  test("uses USB control 0 when available without touching ADB", async () => {
    let adbCalls = 0;
    const { g } = await openCliGoggles({
      tryUsb: async () => fakeGoggles("usb"),
      connectAdb: async () => { adbCalls++; return fakeGoggles("adb"); },
      sleep: async () => {},
    });
    assert.equal(g.via, "usb");
    assert.equal(adbCalls, 0);
  });

  test("falls back to ADB when USB control 0 is unavailable", async () => {
    const { g } = await openCliGoggles({
      tryUsb: async () => null,
      connectAdb: async () => fakeGoggles("adb"),
      sleep: async () => {},
    });
    assert.equal(g.via, "adb");
  });

  test("--adb forces ADB without probing USB", async () => {
    let usbCalls = 0;
    const { g } = await openCliGoggles({
      forceAdb: true,
      tryUsb: async () => { usbCalls++; return fakeGoggles("usb"); },
      connectAdb: async () => fakeGoggles("adb"),
      sleep: async () => {},
    });
    assert.equal(g.via, "adb");
    assert.equal(usbCalls, 0);
  });

  test("reconnect retries USB briefly when originally on USB, then falls back to ADB", async () => {
    let usbCalls = 0;
    const { g, reconnect } = await openCliGoggles({
      usbRetries: 2,
      tryUsb: async () => (++usbCalls === 1 ? fakeGoggles("usb") : null),
      connectAdb: async () => fakeGoggles("adb"),
      sleep: async () => {},
    });
    assert.equal(g.via, "usb");
    const next = await reconnect();
    assert.equal(next.via, "adb");
    assert.equal(usbCalls, 4); // 1 initial + 3 attempts (0, 1, 2)
  });
});
