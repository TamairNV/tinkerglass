// Session progress and boot start, as the CLI and the web app show them (pure parts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { bootStartNote, bootStartPause, bootStartState, bootStartText, failedStarts, lastBoot } from "../src/bootstart.ts";
import { device } from "../src/contract.ts";
import { SessionMode } from "../src/gen/tinkerglass-control.ts";
import type { TgdStatus } from "../src/tgd.ts";
import { isRunning, sessionPhase, sessionView, settleLeft } from "../src/session.ts";

/** "a=1 b=2" → { a: 1, b: 2 } */
const kv = (line: string | null | undefined) =>
  Object.fromEntries([...(line ?? "").matchAll(/([a-z_]+)=(-?\d+)/g)].map((m) => [m[1], Number(m[2])])) as Record<string, number>;

// run/session and run/health as tgd's files have them, in the hosts' shape
const st = (p: Partial<TgdStatus> & { info?: string | null; health?: string | null; running?: boolean }): TgdStatus => {
  const { info = null, health = null, running = true, ...rest } = p;
  const i = kv(info), h = kv(health), mode = /mode=(\w+)/.exec(info ?? "")?.[1];
  return {
    ok: true, tgd: "x", installed: true, other_versions: [], boot_start_installed: true, boot_trigger: true,
    armed: false, disabled: false, attempts: 0, attempts_max: 2, build: { current: "b1", installed: "b1" },
    last_boot: null, last_crash: null, stock_ui: "stopped", vendor_ro: true, ram: false, tree: null,
    usb: { enabled: true, active: false }, battery: null,
    ...rest,
    session: {
      running,
      info: info ? {
        mode: mode === "boot" ? SessionMode.BOOT : mode === "start" ? SessionMode.START : SessionMode.UNSPECIFIED,
        tgdPid: i.tgd ?? 0, uiPid: i.ui ?? 0, startedMs: i.started ?? 0, healthy: i.healthy === 1,
        dir: /dir=(\S+)/.exec(info)?.[1] ?? "", tgdVersion: "",
      } : null,
      health: health ? { pid: h.pid ?? 0, loaded: h.loaded ?? 0, expected: h.expected ?? -1, frames: h.frames ?? -1, seconds: h.t ?? 0 } : null,
    },
  };
};

test("early running: every module loaded, frames drawn, and the report is this UI's", () => {
  const info = "mode=start tgd=1 ui=50 started=1000 healthy=0";
  assert.equal(isRunning(st({ info, health: "pid=50 loaded=3 expected=3 frames=40 t=10" })), true);
  assert.equal(isRunning(st({ info, health: "pid=50 loaded=2 expected=3 frames=40 t=10" })), false, "a module missing");
  assert.equal(isRunning(st({ info, health: "pid=50 loaded=3 expected=3 frames=0 t=10" })), false, "nothing drawn yet (screens off)");
  assert.equal(isRunning(st({ info, health: "pid=49 loaded=3 expected=3 frames=40 t=30" })), false, "the crashed UI's report");
  assert.equal(isRunning(st({ info, health: "pid=50 loaded=3 expected=3 frames=40 t=10", running: false })), false, "session gone");
  assert.equal(isRunning(st({ info: "mode=start tgd=1 ui=50 started=1000 healthy=1", health: "pid=50 loaded=3 expected=3 frames=0 t=30" })), true, "healthy counts, frames or not");
});

test("phases of a start", () => {
  assert.equal(sessionPhase(null), "ended");
  assert.equal(sessionPhase(st({})), "stopping");
  assert.equal(sessionPhase(st({ info: "ui=5 started=1 healthy=0" })), "starting");
  assert.equal(sessionPhase(st({ info: "ui=5 started=1 healthy=0", health: "pid=5 loaded=1 expected=1 frames=3 t=10" })), "running");
  assert.equal(sessionPhase(st({ info: "ui=5 started=1 healthy=1" })), "healthy");
  assert.equal(sessionView(st({ info: "ui=5 started=77 healthy=0" })).started, 77);
});

test("the settle wait tgd logs, as time left", () => {
  const log = [
    "2026-11-23T10:00:00.000Z I tgd[9] start: starting dji_glasses with 3 module(s)",
    "2026-11-23T10:00:00.100Z I tgd[9] the stock UI started 2000 ms ago; waiting 13000 ms before stopping it",
  ].join("\n");
  const t = Date.parse("2026-11-23T10:00:05.100Z");
  assert.equal(settleLeft(log, t), 8000);
  assert.equal(settleLeft(log, t + 60_000), 0);
  assert.equal(settleLeft(log.split("\n")[0], t), null, "no wait logged");
  // a wait from an earlier start doesn't count
  assert.equal(settleLeft(`${log}\n2026-11-23T10:01:00.000Z I tgd[10] start: starting dji_glasses with 3 module(s)`, t), null);
});

test("boot start note: one text for tg and the app, numbers from the contract", () => {
  const n = bootStartNote();
  assert.match(n.untilOn.items[0], new RegExp(`run ${device.limits.health_check_s} s without`));
  assert.match(n.untilOn.items[0], /^two starts/);
  assert.match(n.untilOn.title, /here$/);
  const text = bootStartText("with ./tg boot on");
  for (const s of [...n.oneBoot.items, n.untilOn.items[1], n.untilOn.items[2]]) assert.ok(text.includes(s), s);
  assert.match(text, /with \.\/tg boot on/);
});

test("boot start state: off, on, paused (ladder, firmware update, wiped hook), unavailable", () => {
  assert.equal(bootStartState(st({}), true), "off");
  assert.equal(bootStartState(st({ armed: true }), true), "on");
  assert.equal(bootStartState(st({ armed: true }), false), "unavailable");
  assert.equal(bootStartState(st({ armed: true, attempts: 2 }), true), "paused");
  assert.match(bootStartPause(st({ armed: true, attempts: 2 }))!, /two starts/);
  assert.equal(bootStartState(st({ armed: true, build: { current: "b2", installed: "b1" } }), true), "paused");
  assert.equal(bootStartState(st({ armed: true, boot_trigger: false }), true), "paused");
  assert.equal(bootStartState(st({ armed: true, tree: "/data/tinkerglass/run has mode 755, not 775" }), true), "on");
});

test("the boot start in flight has not failed yet", () => {
  const boot = "mode=boot tgd=1 ui=50 started=1000 healthy=0";
  // tgd counts the boot start when it starts and gives it back at the health check
  assert.equal(failedStarts(st({ armed: true, attempts: 1, info: boot })), 0);
  assert.equal(bootStartState(st({ armed: true, attempts: 1, info: boot }), true), "on");
  // even the last attempt before the ladder pauses may still pass
  assert.equal(failedStarts(st({ armed: true, attempts: 2, info: boot })), 1);
  assert.equal(bootStartPause(st({ armed: true, attempts: 2, info: boot })), null);
  // a manual start counts no attempt: the raised counter is real
  const start = "mode=start tgd=1 ui=50 started=1000 healthy=0";
  assert.equal(failedStarts(st({ armed: true, attempts: 1, info: start })), 1);
  assert.equal(bootStartState(st({ armed: true, attempts: 2, info: start }), true), "paused");
  // no session at all: what is counted failed, failed
  assert.equal(failedStarts(st({ armed: true, attempts: 1, running: false })), 1);
  // a healthy boot session has given its attempt back; never below zero
  assert.equal(failedStarts(st({ armed: true, attempts: 0, info: "mode=boot tgd=1 ui=50 started=1000 healthy=1" })), 0);
});

test("last boot, readable", () => {
  const lb = lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z ok" }))!;
  assert.equal(lb.tone, "ok");
  assert.equal(lb.at?.toISOString(), "2026-11-23T08:00:00.000Z");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z bypassed: BACK at power-on" }))!.tone, "idle");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z failed: crash loop, retrying on the next boot" }))!.tone, "bad");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z skipped: SELinux switch failed" }))!.text, "Skipped: SELinux switch failed");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z failed: crash loop" }))!.text, "Failed: crash loop");
  assert.equal(lastBoot(st({ last_boot: "failed without a colon" }))!.text, "Failed without a colon");
  assert.equal(lastBoot(st({ last_boot: "skipped: firmware build changed" }))!.text, "Skipped: the firmware changed");
  assert.equal(lastBoot(st({ last_boot: "failed: boot start paused" }))!.text, "Failed, boot start paused");
  assert.equal(lastBoot(st({ last_boot: "2026-11-23T08:00:00.000Z paused: earlier starts never became healthy" }))!.tone, "bad");
  assert.equal(lastBoot(st({})), null);
});
