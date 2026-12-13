// The fallback rule after the control link went (lib/transport.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { linkCanTakeOver, transportAfterLoss } from "../src/lib/transport.ts";

test("a lost link goes to ADB when it is granted, else waits for the link; back once the mods run", () => {
  assert.equal(transportAfterLoss({ adbGranted: true, disconnected: false }), "adb");
  assert.equal(transportAfterLoss({ adbGranted: false, disconnected: false }), "link");
  assert.equal(transportAfterLoss({ adbGranted: true, disconnected: true }), "none");
  const s = { running: true, usbActive: true, outdated: false };
  assert.equal(linkCanTakeOver(s), true);
  for (const k of ["running", "usbActive"] as const) assert.equal(linkCanTakeOver({ ...s, [k]: false }), false);
  assert.equal(linkCanTakeOver({ ...s, outdated: true }), false);
});
