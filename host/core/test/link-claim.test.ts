// A claim can be refused for a moment with no other program involved: Chrome refuses every
// interface state change while another one is in flight (this page's own release after a lost
// link, or the close of one of its ADB devices). That must not be reported as "in use by another
// program", and a link whose Hello fails must give its interface back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InterfaceBusy, Role, USB_CLASS, USB_PROTOCOL, USB_SUBCLASS, connectControl, openInterface } from "../src/link.ts";

const stateChange = () => Object.assign(
  new Error("Failed to execute 'claimInterface' on 'USBDevice': An operation that changes interface state is in progress."),
  { name: "InvalidStateError" });

function fakeDevice(claimInterface: () => Promise<void>, releaseHangs = false) {
  const state = { closed: false, released: 0 };
  const iface = {
    interfaceNumber: 0,
    alternates: [{
      interfaceClass: USB_CLASS, interfaceSubclass: USB_SUBCLASS, interfaceProtocol: USB_PROTOCOL.control0,
      endpoints: [
        { direction: "in", type: "bulk", endpointNumber: 1, packetSize: 512 },
        { direction: "out", type: "bulk", endpointNumber: 2, packetSize: 512 },
      ],
    }],
  };
  const dev = {
    opened: true,
    configuration: { interfaces: [iface] },
    claimInterface,
    releaseInterface: async () => { state.released++; if (releaseHangs) await new Promise(() => {}); },
    transferOut: async () => ({ status: "ok" }),
    transferIn: () => new Promise(() => {}),      // a goggles side that does not answer
    close: async () => { state.closed = true; },
  } as unknown as USBDevice;
  return { dev, state };
}

test("a claim refused while a state change is in flight is retried, not called busy", async () => {
  let calls = 0;
  const { dev } = fakeDevice(async () => { if (calls++ < 2) throw stateChange(); });
  const pipe = await openInterface(dev, USB_PROTOCOL.control0, "control 0 interface");
  assert.equal(calls, 3);
  await pipe.close();
});

test("a claim another program holds is InterfaceBusy", async () => {
  const { dev } = fakeDevice(async () => { throw Object.assign(new Error("Unable to claim interface."), { name: "NetworkError" }); });
  await assert.rejects(openInterface(dev, USB_PROTOCOL.control0, "control 0 interface"),
    (e: unknown) => e instanceof InterfaceBusy && /in use by another program/.test(e.message));
});

test("a claim that never gets past the state change says so, and is not InterfaceBusy", async () => {
  const { dev } = fakeDevice(async () => { throw stateChange(); });
  await assert.rejects(openInterface(dev, USB_PROTOCOL.control0, "control 0 interface"),
    (e: unknown) => e instanceof Error && !(e instanceof InterfaceBusy) && /stayed busy with a USB state change/.test(e.message));
});

test("a dead link closes the device, so its interface is free for the next attempt", async () => {
  const { dev, state } = fakeDevice(async () => {}, true);
  await assert.rejects(connectControl(dev, 0, Role.WEB_APP, "test", { helloMs: 30, closeMs: 30 }),
    /the goggles did not answer|took the hello/);
  assert.equal(state.closed, true);
});
