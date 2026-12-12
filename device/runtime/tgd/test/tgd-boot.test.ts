// Host tests for tgd: config and boot start. Fixtures in tgd.fixture.ts.
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-boot.test.ts)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeMem, MEM_A, MEM_B } from "./hostbuild.ts";
import { leftovers } from "../../../../host/leftovers.ts";
import { TGD, makeRoot, type Root, type StageFile, stage, tgd, read, ctl, until, session, killUi, exited, installArmed, CACHE, triggerFiles, triggerPresent, memWord, describe, test } from "./tgd.fixture.ts";

// ---- boot and sessions ---------------------------------------------------------

describe("config", () => {
  const SETTINGS = ["tinkerglass-settings\t1", "mod\tdemo\tDemo", "enum\tdemo\tcolour\tteal\tColour\tteal|amber", "live\tdemo\tcolour",
    "int\tdemo\tlevel\t5\tLevel\t0|9|1", "bool\tdemo\ton\t1\tOn", "color\tdemo\tcard\t#123456\tCard"].join("\n") + "\n";
  const withSettings = (r: Root) => {
    const files: StageFile[] = [
      { path: "bin/tgd", data: "tgd-binary", mode: "0755", label: "exec" },
      { path: "lib/loader.so", data: "loader", label: "lib" },
      { path: "core/display.so", data: "display", label: "lib" },
      { path: "mods/demo/demo.so", data: "demo", label: "lib" },
      { path: "boot.rc", data: "service tinkerglass_boot /x\n", label: "file" },
      { path: "menu", data: "", label: "file" },
      { path: "settings", data: SETTINGS, label: "file" },
    ];
    assert.equal(tgd(r, "commit", stage(r, { files })).ok, true);
  };

  test("get: the schema's defaults; set: checked, merged, atomic; says when a reload is needed", () => {
    const r = makeRoot();
    withSettings(r);
    assert.deepEqual(tgd(r, "config", "get", "demo").config, { colour: "teal", level: "5", on: "1", card: "#123456" });
    const conf = join(r.dir, "data/tinkerglass/config/demo.conf");
    writeFileSync(conf, "kept=yes\n");
    let res = tgd(r, "config", "set", "demo", "colour=amber");
    assert.deepEqual([res.ok, res.reload], [true, false], "a live setting");
    res = tgd(r, "config", "set", "demo", "level=42", "on=off");
    assert.deepEqual([res.ok, res.reload], [true, true]);
    assert.deepEqual(res.config, { colour: "amber", level: "9", on: "0", card: "#123456" }, "clamped, bool words understood");
    assert.equal(readFileSync(conf, "utf8"), "kept=yes\ncolour=amber\nlevel=9\non=0\n");
    const beforeInvalidColor = readFileSync(conf, "utf8");
    res = tgd(r, "config", "set", "demo", "card=#123456789");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /Invalid argument/);
    assert.equal(readFileSync(conf, "utf8"), beforeInvalidColor, "malformed colors are rejected before the atomic write");
    res = tgd(r, "config", "set", "demo", "card=#ABCDEF");
    assert.equal((res.config as { card: string }).card, "#abcdef", "a color is stored in lower case");
    writeFileSync(conf, "colour=purple\nlevel=x\ncard=#12345\n");
    assert.deepEqual(tgd(r, "config", "get", "demo").config, { colour: "teal", level: "5", on: "1", card: "#123456" }, "bad stored values read as the defaults");
    res = tgd(r, "config", "set", "demo", "ghost=1");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /no setting "ghost"/);
    assert.equal(tgd(r, "config", "set", "demo", "novalue").ok, false);
  });
});

describe("boot", () => {
  test("does nothing unless armed", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const code = await exited(session(r, "boot"));
    assert.equal(code, 0);
    assert.equal(ctl(r), "");
    assert.equal(read(r, "ui.log"), "");
  });

  test("a trigger left over from a previous arm is removed when not armed", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    assert.equal(tgd(r, "arm").ok, true);
    rmSync(join(r.dir, "data/tinkerglass/state/armed"));   // state lost, trigger still there
    assert.equal(triggerPresent(r), true);
    await exited(session(r, "boot"));
    assert.equal(triggerFiles(r).tag, "");
    assert.equal(triggerFiles(r).block, "");
    assert.equal(ctl(r), "", "stock UI untouched");
  });

  test("the next boot's trigger is back right away, not after the bypass window", async () => {
    const r = makeRoot();
    installArmed(r);
    rmSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD"));   // the stock reader consumed it
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), "");
    r.env.TG_TEST_BYPASS_MS = "3000";
    const t0 = Date.now();
    const c = session(r, "boot");
    try {
      await until(() => triggerPresent(r), 2500);
      assert.ok(Date.now() - t0 < 2500, "planted before the 3 s bypass window ended");
    } finally {
      c.kill("SIGTERM");
      await exited(c);
    }
  });

  test("a saved command of DJI's is never overwritten or removed", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const tag = "upgrade_tag:client_saved_cmd_size\nvalue:0x1e\n", block = "upgrade_test -t loop --count 3\n";
    mkdirSync(join(r.dir, CACHE), { recursive: true });
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), tag);
    writeFileSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD"), block);
    const arm = tgd(r, "arm");
    assert.equal(arm.ok, false);
    assert.match(String(arm.error), /DJI has a saved command pending/);
    assert.equal(tgd(r, "status").armed, false);
    assert.equal(tgd(r, "disarm").ok, true);
    assert.deepEqual(triggerFiles(r), { tag, block }, "arm and disarm left it byte for byte");
    // armed earlier, DJI's command appears later: the boot yields, nothing is planted over it
    writeFileSync(join(r.dir, "data/tinkerglass/state/armed"), "armed\n");
    writeFileSync(join(r.dir, "data/tinkerglass/state/attempts"), "0\n");
    writeFileSync(join(r.dir, "ui.mode"), "crash");          // the session ends by itself
    await exited(session(r, "boot"));
    assert.deepEqual(triggerFiles(r), { tag, block });
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /not ours is pending/);
  });

  test("our trigger from an older version is replaced, not taken for DJI's", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const old = "/system/bin/setprop ctl.loadrc /vendor/tinkerglass/boot.rc; /system/bin/sleep 2; /system/bin/setprop dji.tinkerglass.boot 1; : upgrade_test";
    mkdirSync(join(r.dir, CACHE), { recursive: true });
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), `upgrade_tag:client_saved_cmd_size\nvalue:0x${old.length.toString(16)}\n`);
    writeFileSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD"), old);
    assert.equal(tgd(r, "arm").ok, true);
    assert.ok(!triggerFiles(r).block.includes("sleep"), "the current payload replaced it");
    assert.equal(triggerPresent(r), true);
  });

  test("a tag line cut off at the end of the file is replaced, not duplicated", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    mkdirSync(join(r.dir, CACHE), { recursive: true });
    writeFileSync(join(r.dir, CACHE, "upgrade_info"), "upgrade_tag:someone_else\nvalue:1\nupgrade_tag:client_saved_cmd_size");
    assert.equal(tgd(r, "arm").ok, true);
    const t = triggerFiles(r).tag;
    assert.equal(t.match(/upgrade_tag:client_saved_cmd_size/g)?.length, 1);
    assert.match(t, /^upgrade_tag:someone_else\nvalue:1\nupgrade_tag:client_saved_cmd_size\nvalue:0x[0-9a-f]+\n$/);
    assert.equal(triggerPresent(r), true);
  });

  test("a charger boot leaves the stock UI alone and keeps the trigger", async () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, "sys/devices/platform/soc/soc:bootmode/bootmode"), "1\n");
    await exited(session(r, "boot"));
    assert.equal(ctl(r), "");
    assert.equal(read(r, "ui.log"), "");
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "0", "a charger boot is not an attempt");
    assert.equal(triggerPresent(r), true, "the next normal boot still starts us");
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /not a normal boot/);
  });

  test("the kill switch keeps the trigger: the next boot proves the handoff and cleans it", async () => {
    const r = makeRoot();
    installArmed(r);
    assert.equal(tgd(r, "safe", "on").ok, true);
    assert.equal(triggerPresent(r), true, "still planted, so the next boot can prove the chain");
    await exited(session(r, "boot"));
    assert.equal(ctl(r), "", "no UI work at all");
    assert.equal(read(r, "ui.log"), "");
    assert.equal(triggerPresent(r), false, "tgd boot removed it on the way out");
    assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /boot: started in host/);
    assert.equal(tgd(r, "safe", "off").ok, true);
    assert.equal(triggerPresent(r), true, "safe off re-plants for the next boot");
  });

  test("an aging boot is skipped the same way", async () => {
    const r = makeRoot();
    installArmed(r);
    mkdirSync(join(r.dir, "data/dji/amt"), { recursive: true });
    writeFileSync(join(r.dir, "data/dji/amt/state"), "aging_test\n");
    await exited(session(r, "boot"));
    assert.equal(ctl(r), "");
    assert.equal(triggerPresent(r), true);
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /aging mode/);
  });

  test("an unreadable bootmode keeps the platform out and retries next boot", async () => {
    const r = makeRoot();
    installArmed(r);
    rmSync(join(r.dir, "sys/devices/platform/soc/soc:bootmode/bootmode"));
    await exited(session(r, "boot"));
    assert.equal(ctl(r), "");
    assert.equal(triggerPresent(r), true);
  });

  test("the trigger is planted before the UI starts and survives a crash", async () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, "ui.mode"), "crash");
    await exited(session(r, "boot"));
    assert.equal(triggerPresent(r), true);
  });

  test("a damaged block is repaired before the UI starts", async () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, CACHE, "UP_INFO_BLK_UP_TEST_SAVED_CMD"), "short");
    assert.equal(triggerPresent(r), false);
    r.env.TG_TEST_HEALTH_MS = "300";
    const c = session(r, "boot");
    try {
      await until(() => triggerPresent(r));
      assert.equal(tgd(r, "stop").ok, true);
    } finally {
      c.kill("SIGTERM");
      await exited(c);
    }
  });

  test("healthy boot: stock stopped, loader first in LD_PRELOAD, attempts reset, stop restores stock", async () => {
    const r = makeRoot();
    installArmed(r);
    const c = session(r, "boot");
    await until(() => read(r, "data/tinkerglass/state/last_boot").includes("ok"));
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "0");
    assert.match(ctl(r), /^ctl\.stop dji_glasses/);
    const start = read(r, "ui.log").split("\n")[0];
    assert.match(start, /preload=[^:]*\/lib\/loader\.so:[^:]*\/core\/display\.so:[^:]*\/mods\/demo\/demo\.so expect=2/);
    const s = tgd(r, "status") as unknown as { session: { running: boolean } };
    assert.equal(s.session.running, true);
    assert.equal(tgd(r, "stop").ok, true);
    assert.equal(await exited(c), 0);
    assert.match(read(r, "ui.log"), /stop pid=/);
    assert.match(ctl(r), /ctl\.start dji_glasses\n$/);
  });

  test("a host's stop before the boot is healthy resolves the attempt too", async () => {
    const r = makeRoot();
    installArmed(r);
    r.env.TG_TEST_HEALTH_MS = "60000";
    const c = session(r, "boot");
    await until(() => read(r, "ui.log").includes("start"));
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "1");
    tgd(r, "stop");
    await exited(c);
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "0");
  });

  test("the USB switch runs detached and holds no session lock", async () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, "data/tinkerglass/state/usb_mode"), "on\n");   // anything but off; session() writes off
    const c = session(r, "boot");
    // no init answers the boot.rc ping on the host: the switch waits ~3.5 s, then gives up
    await until(() => read(r, "props/dji.tinkerglass.ping") !== "");
    assert.equal(tgd(r, "stop").ok, true);
    assert.equal(await exited(c), 0);
    const lock = spawnSync("flock", ["-n", join(r.dir, "data/tinkerglass/run/session.lock"), "true"]);
    assert.equal(lock.status, 0, "the session's lock is free while the switch runs");
    // the switch outlives the session by design and is the only process left
    const left = leftovers(r.dir);
    assert.deepEqual(left.map((p) => p.cmd), [`${TGD} boot`]);
    process.kill(left[0].pid, "SIGKILL");   // rather than wait for it to give up
  });

  test("a shutdown (SIGTERM) before the boot is healthy stays counted", async () => {
    const r = makeRoot();
    installArmed(r);
    r.env.TG_TEST_HEALTH_MS = "60000";
    const c = session(r, "boot");
    await until(() => read(r, "ui.log").includes("start"));
    c.kill("SIGTERM");
    await exited(c);
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "1");
  });

  test("a boot past every gate makes SELinux permissive: one byte, at the address with the signature", async () => {
    const r = makeRoot();
    installArmed(r);
    fakeMem(r.dir, { [MEM_A]: 0x12345678, [MEM_B]: 0x01000100 });
    const c = session(r, "boot");
    try {
      await until(() => read(r, "ui.log").includes("start"));
    } finally {
      tgd(r, "stop");
      await exited(c);
    }
    assert.equal(memWord(r, MEM_B), 0x01000000, "the enforce byte (offset 1) cleared");
    assert.equal(memWord(r, MEM_A), 0x12345678, "no signature: never written");
    const log = read(r, "data/tinkerglass/log/tinkerglass.log");
    assert.match(log, /boot: SELinux permissive \(selinux_state at 0x17e6888\)/);
    assert.ok(log.indexOf("SELinux permissive") < log.indexOf("starting dji_glasses"), "before the modded session");
  });

  test("a failed switch (no address with the signature, no /dev/mem): no session, stock UI, a failed start", async () => {
    for (const [mem, why] of [[true, /no known selinux_state address matched/], [false, /cannot open \/dev\/mem/]] as const) {
      const r = makeRoot();
      installArmed(r);
      if (mem) fakeMem(r.dir, { [MEM_A]: 0x01000101, [MEM_B]: 0 });
      else rmSync(join(r.dir, "dev/mem"));
      assert.equal(await exited(session(r, "boot")), 0);
      if (mem) assert.deepEqual([memWord(r, MEM_A), memWord(r, MEM_B)], [0x01000101, 0], "nothing written");
      assert.equal(read(r, "ui.log"), "", "no modded UI");
      assert.doesNotMatch(ctl(r), /ctl\.stop dji_glasses/, "the stock UI was never stopped");
      assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "1", "counted like any failed start");
      assert.match(read(r, "data/tinkerglass/state/last_boot"), /skipped: SELinux switch failed/);
      assert.equal(triggerPresent(r), true, "the next boot tries again");
      const log = read(r, "data/tinkerglass/log/tinkerglass.log");
      assert.match(log, why);
      assert.match(log, /boot: SELinux switch failed, stock UI/);
    }
  });

  test("a bypassed, skipped or manual start never writes kernel memory", async () => {
    const r = makeRoot();
    installArmed(r);
    fakeMem(r.dir, { [MEM_B]: 0x01000100 });
    r.env.TG_TEST_KEY_HELD = "158";
    await exited(session(r, "boot"));
    delete r.env.TG_TEST_KEY_HELD;
    writeFileSync(join(r.dir, "sys/devices/platform/soc/soc:bootmode/bootmode"), "1\n");   // a charger boot
    await exited(session(r, "boot"));
    writeFileSync(join(r.dir, "sys/devices/platform/soc/soc:bootmode/bootmode"), "0\n");
    const c = session(r, "start");
    try {
      await until(() => read(r, "ui.log").includes("start"));
    } finally {
      tgd(r, "stop");
      await exited(c);
    }
    assert.equal(memWord(r, MEM_B), 0x01000100, "still enforcing");
    assert.doesNotMatch(read(r, "data/tinkerglass/log/tinkerglass.log"), /SELinux/);
  });

  test("bypass key held: stock UI untouched", async () => {
    const r = makeRoot();
    installArmed(r);
    r.env.TG_TEST_KEY_HELD = "158";
    await exited(session(r, "boot"));
    assert.equal(ctl(r), "");
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /bypassed/);
    assert.equal(triggerPresent(r), true, "one boot only: the next one starts us");
  });

  test("firmware build changed since install: skipped", async () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, "props/ro.build.display.id"), "new-build");
    await exited(session(r, "boot"));
    assert.equal(ctl(r), "");
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /build changed/);
    assert.equal(triggerPresent(r), false, "a firmware update invalidates the arm");
  });

  test("two starts that never got healthy pause boot start; missing counter means paused", async () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, "ui.mode"), "silent");
    for (let i = 0; i < 2; i++) await exited(session(r, "boot"));
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "2");
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /paused until/);
    assert.equal(triggerPresent(r), false, "the ladder removes the trigger");
    const uiStarts = read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length;
    await exited(session(r, "boot"));
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /paused/);
    assert.equal(read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length, uiStarts);
    rmSync(join(r.dir, "data/tinkerglass/state/attempts"));
    await exited(session(r, "boot"));
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /paused/);
  });

  test("power cut before health keeps the attempt counted", async () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, "ui.mode"), "silent");
    r.env.TG_TEST_HEALTH_MS = "60000";
    const c = session(r, "boot");
    await until(() => read(r, "ui.log").includes("start"));
    c.kill("SIGKILL");   // like losing power: no cleanup at all
    await exited(c);
    killUi(r, "the UI outlives its killed tgd");
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "1");
  });

  test("crash loop falls back to stock and names the suspect", async () => {
    const r = makeRoot();
    installArmed(r);
    writeFileSync(join(r.dir, "ui.mode"), "crash-in-init");
    const code = await exited(session(r, "boot"));
    assert.equal(code, 1);
    const starts = read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length;
    assert.equal(starts, 3);
    assert.match(ctl(r), /ctl\.start dji_glasses\n$/);
    const crash = read(r, "data/tinkerglass/state/last_crash");
    assert.match(crash, /signal 11; suspect=bad; died during init/);
    assert.match(read(r, "data/tinkerglass/state/last_boot"), /crash loop/);
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "1");
  });

  test("a crash loop after the boot was healthy falls back to stock but is not counted", async () => {
    const r = makeRoot();
    installArmed(r);
    r.env.TG_TEST_HEALTH_MS = "300";
    writeFileSync(join(r.dir, "ui.mode"), "late-crash");   // healthy, then dies, three times
    const c = session(r, "boot");
    assert.equal(await exited(c), 1);
    assert.match(ctl(r), /ctl\.start dji_glasses\n$/);
    assert.match(read(r, "data/tinkerglass/state/last_boot"), / ok\n$/);
    assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "0");
  });
});
