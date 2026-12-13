// Host tests for the link (core.link): the host build (-DTG_HOST: paths under $TG_ROOT) with
// fifos as its endpoint files, or with --socket on an abstract socket (as a host runs it over ADB), the
// TypeScript client of host/core/src/link.ts as the host (so they also check ts-proto's code
// against the nanopb code), and the test playing core.menu (it takes the launch requests in
// run/menu/ and starts the app).
// Run: pnpm test (or tsx --test device/core/link/test/link.test.ts); Linux and a C compiler (mkfifo, /proc; skipped elsewhere).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, type ReadStream, type WriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { fileURLToPath } from "node:url";
import { buildHostLink, buildHostTgd, fakeMem, MEM_B } from "../../../runtime/tgd/test/hostbuild.ts";
import { BootMode, ClientMessage, Code, ControlLink, FILE_CHUNK, FRAME_HEADER, FrameReader, LinkError, PROTOCOL, PowerAction, SessionMode, Role, ServerMessage, Topic, frame, settings, type LinkEvent, type Pipe } from "../../../../host/core/src/link.ts";
import { LinkGoggles } from "../../../../host/core/src/goggles.ts";
import { readyLine, socketPipe } from "../../../../host/cli/src/adb.ts";
import { connect as netConnect } from "node:net";
import { randomBytes } from "node:crypto";
import { killAll, tmpDir } from "../../../../host/leftovers.ts";
import { fromLink, isHealthy } from "../../../../host/core/src/tgd.ts";
import { device, firmware } from "../../../../host/core/src/contract.ts";

const { after, before, describe, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BIN = tmpDir("link-bin-");
const LINK = join(BIN, "tinkerglass_link");
const TGD = join(BIN, "tgd");
// the apps: our own programs, compiled here. Not copies of sleep/true: where coreutils is one
// multi-call binary (uutils, Ubuntu 26.04) a copy named "app" is neither.
const APPS = { demo: join(BIN, "sleeper"), quick: join(BIN, "exiter") };
const APP_SRC = {
  // a second argument "worker": also a child running this same program, as a network Screen Cast session is
  demo: "#include <stdlib.h>\n#include <unistd.h>\nint main(int c, char **v) { if (c > 2 && fork() == 0) { sleep(30); _exit(0); } sleep(c > 1 ? (unsigned)atoi(v[1]) : 30); return 0; }\n",
  quick: "int main(void) { return 0; }\n",
};
const procs: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 5000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(20); }
  throw new Error(`timed out waiting for ${what}`);
}

before(() => {
  buildHostLink(REPO, LINK);
  buildHostTgd(REPO, TGD);
  for (const [m, out] of Object.entries(APPS)) {
    writeFileSync(`${out}.c`, APP_SRC[m as keyof typeof APPS]);
    execFileSync("cc", ["-O1", "-o", out, `${out}.c`], { stdio: "inherit" });
  }
});
after(async () => {
  await killAll(procs);
  rmSync(BIN, { recursive: true, force: true });
});

interface Root { dir: string; version: string; run: string; env: NodeJS.ProcessEnv; menu?: NodeJS.Timeout }

const MENU = [
  // <id> <priority> <label> <subtitle> <icon> <run> <args>
  "demo.app\t100\tDemo\tA demo\t\tmods/demo/bin/app\t-b",
  "quick.app\t90\tQuick\t\t\tmods/quick/bin/app\t",
  "core.settings.app\t80\tSettings\t\t\tcore/bin/settings\t",
];

const SETTINGS = [
  "tinkerglass-settings\t1",
  "mod\tdemo\tDemo",
  "enum\tdemo\tcolour\tteal\tColour\tteal|amber|ink",
  "live\tdemo\tcolour",
  "int\tdemo\tvolume\t100\tVolume\t10|200|10|%",
  "live\tdemo\tvolume",
  "bool\tdemo\tfast\t0\tFast",
  "string\tdemo\tname\tgoggles\tName",
  "mod\tquick\tQuick",
  "bool\tquick\ton\t1\tOn",
];

function makeRoot(): Root {
  const dir = realpathSync(tmpDir("link-"));
  const version = join(dir, "vendor/tinkerglass/v1-test");
  const run = join(dir, "data/tinkerglass/run");
  for (const d of ["menu", "link", "demo", "quick"]) mkdirSync(join(run, d), { recursive: true });
  mkdirSync(join(dir, "data/tinkerglass/log"), { recursive: true });
  fakeMem(dir, { [MEM_B]: 0x01000000 });   // a permissive kernel: the mode reads 0
  for (const f of ["tgc0", "tgc1"]) {
    mkdirSync(join(dir, "dev/usb-ffs", f), { recursive: true });
    for (const ep of ["ep1", "ep2"]) execFileSync("mkfifo", [join(dir, "dev/usb-ffs", f, ep)]);
  }
  // the apps, copied per root (their /proc/<pid>/exe is the copy): demo sleeps, quick exits at once
  for (const [m, bin] of Object.entries(APPS)) {
    mkdirSync(join(version, "mods", m, "bin"), { recursive: true });
    copyFileSync(bin, join(version, "mods", m, "bin/app"));
    execFileSync("chmod", ["755", join(version, "mods", m, "bin/app")]);
  }
  writeFileSync(join(version, "menu"), MENU.join("\n") + "\n");
  writeFileSync(join(version, "settings"), SETTINGS.join("\n") + "\n");
  symlinkSync("v1-test", join(dir, "vendor/tinkerglass/current"));   // a bare dir name, as tgd writes it
  mkdirSync(join(dir, "data/tinkerglass/config"), { recursive: true });
  mkdirSync(join(dir, "data/tinkerglass/state"), { recursive: true });
  writeFileSync(join(run, "session"), "mode=boot tgd=1 ui=2 started=3 healthy=1 dir=v1-test\n");
  return { dir, version, run, env: { ...process.env, TG_ROOT: dir } };
}

/** The session's lock, held as tgd start holds it; one process (flock's command would be a
 *  child that killing flock leaves running). */
async function holdSession(r: Root) {
  const lock = join(r.run, "session.lock");
  procs.push(spawn("sh", ["-c", 'exec 9>"$1" && flock -x 9 && exec sleep 30', "sh", lock], { stdio: "ignore" }));
  const held = () => { try { execFileSync("flock", ["-xn", lock, "true"]); return false; } catch { return true; } };
  await until(held, 2000, "the session lock");
}

function startLink(r: Root): ChildProcess {
  const p = spawn(LINK, [r.version], { env: r.env, stdio: "ignore" });
  procs.push(p);
  return p;
}

/** core.menu's part: take each request (claimed by renaming it, tg_request.h), start the app;
 *  `ready` after readyMs (demo writes it). */
function playMenu(r: Root, opts: { readyMs?: number; startMs?: number; onRequest?: () => void } = {}): string[] {
  const lines: string[] = [];
  const dir = join(r.run, "menu");
  r.menu = setInterval(() => {
    for (const name of readdirSync(dir).filter((f) => f.startsWith("launch-"))) {
      const taken = join(dir, `.taken-${name}`);
      renameSync(join(dir, name), taken);
      const line = readFileSync(taken, "utf8").trim();
      unlinkSync(taken);
      lines.push(line);
      opts.onRequest?.();
      const mod = line.split(" ")[0].split(".")[0];
      setTimeout(() => {
        const app = spawn(join(r.version, "mods", mod, "bin/app"), ["30"], { stdio: "ignore", detached: true });
        procs.push(app);
        if (mod === "demo" && opts.readyMs !== undefined)
          setTimeout(() => writeFileSync(join(r.run, "demo/ready"), `${app.pid}
`), opts.readyMs);
      }, opts.startMs ?? 0);
    }
  }, 20);
  return lines;
}

function cleanup(r: Root) {
  if (r.menu) clearInterval(r.menu);
}

/** The host end of one control interface: write frames into ep1, read ep2. */
function fifoPipe(r: Root, n: 0 | 1): Pipe & { raw(b: Uint8Array): void } {
  const dir = join(r.dir, "dev/usb-ffs", `tgc${n}`);
  const w: WriteStream = createWriteStream(join(dir, "ep1"));
  const rd: ReadStream = createReadStream(join(dir, "ep2"));
  const chunks: Buffer[] = [];
  let wake: (() => void) | null = null;
  rd.on("data", (c) => { chunks.push(c as Buffer); wake?.(); });
  return {
    raw: (b) => { w.write(b); },
    send: async (b) => { await new Promise<void>((ok, fail) => w.write(b, (e) => (e ? fail(e) : ok()))); },
    recv: async () => {
      while (!chunks.length) await new Promise<void>((ok) => { wake = ok; });
      wake = null;
      return new Uint8Array(chunks.shift()!);
    },
    close: async () => { w.end(); rd.destroy(); },
  };
}

async function connect(r: Root, n: 0 | 1 = 1): Promise<ControlLink & { fifo: ReturnType<typeof fifoPipe> }> {
  const pipe = fifoPipe(r, n);
  const link = new ControlLink(pipe) as ControlLink & { fifo: ReturnType<typeof fifoPipe> };
  link.fifo = pipe;
  return link;
}

// a timeout for the suite (~10 s): a read on a fifo waits for ever, so a broken link would hang the run
describe("core.link", { timeout: 60_000 }, () => {
  test("hello on either interface: the same server, the interface's number", async () => {
    const r = makeRoot();
    startLink(r);
    for (const n of [0, 1] as const) {
      const l = await connect(r, n);
      const w = await l.hello(Role.PC_APP, "test 1.0", 4000);
      assert.deepEqual(w, { protocol: PROTOCOL, version: "test", interface: n });
      await l.close();
    }
    assert.match(readFileSync(join(r.dir, "data/tinkerglass/log/tinkerglass.log"), "utf8"), /control 1: hello from "test 1.0" \(role 2, protocol 2\)/);
  });

  test("status: version, session, the installed apps and which of them run", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.CLI, "test", 4000);
    const app = spawn(join(r.version, "mods/demo/bin/app"), ["30"], { stdio: "ignore" });
    procs.push(app);
    writeFileSync(join(r.run, "demo/ready"), `${app.pid}\n`);
    await holdSession(r);
    await sleep(100);
    const s = await l.status();
    assert.equal(s.version, "test");
    const t = fromLink(s.tgdStatus!);
    assert.ok(t.ok && t.session.info?.mode === SessionMode.BOOT && isHealthy(t), JSON.stringify(t));
    assert.deepEqual(s.apps.map((a) => a.entry), ["demo.app", "quick.app", "core.settings.app"]);
    assert.deepEqual(s.apps[0], { entry: "demo.app", label: "Demo", pid: app.pid, ready: true });
    assert.equal(s.apps[1].pid, 0);
    app.kill("SIGKILL");
    await l.close();
  });

  test("launch: through the menu's request, waits for ready, answers with the pid", async () => {
    const r = makeRoot();
    startLink(r);
    const lines = playMenu(r, { readyMs: 300 });
    try {
      const l = await connect(r);
      await l.hello(Role.PC_APP, "test", 4000);
      const t0 = performance.now();            // monotonic: the wall clock may be adjusted meanwhile
      const res = await l.launch({ entry: "demo", args: ["-1", "-x"], replace: true, readyTimeoutMs: 5000 });
      assert.equal(res.code, Code.OK);
      assert.equal(res.ready, true);
      assert.ok(performance.now() - t0 >= 250, "answered after ready, not at the start");
      assert.deepEqual(lines, ["demo.app -1 -x"], "the mod id resolves to its entry; args after it");
      assert.equal(readFileSync(join(r.run, "demo/ready"), "utf8").trim(), String(res.pid));

      // running: without replace the answer says so; with replace it starts again (the app takes over)
      const again = await l.launch({ entry: "demo.app", readyTimeoutMs: 1000 });
      assert.equal(again.code, Code.ALREADY_RUNNING);
      assert.equal(again.pid, res.pid);
      assert.equal(again.ready, true);
      const replaced = await l.launch({ entry: "demo.app", replace: true, readyTimeoutMs: 5000 });
      assert.equal(replaced.code, Code.OK);
      assert.notEqual(replaced.pid, res.pid, "a new process, not the old one's ready marker");
      await l.close();
    } finally { cleanup(r); }
  });

  test("launch over a running app: its workers are not the app (the old one leaving, the new one not yet there)", async () => {
    const r = makeRoot();
    startLink(r);
    const old = spawn(join(r.version, "mods/demo/bin/app"), ["30", "worker"], { stdio: "ignore", detached: true });
    procs.push(old);
    const children = `/proc/${old.pid}/task/${old.pid}/children`;
    await until(() => existsSync(children) && readFileSync(children, "utf8").trim() !== "", 5000, "the old app's worker");
    const worker = Number(readFileSync(children, "utf8").trim().split(" ")[0]);
    writeFileSync(join(r.run, "demo/ready"), `${old.pid}\n`);
    // the menu takes the request: the old app stops its worker at 100 ms and leaves at 200 ms, the new app comes at 500 ms
    playMenu(r, { readyMs: 100, startMs: 500, onRequest: () => {
      setTimeout(() => process.kill(worker, "SIGKILL"), 100);
      setTimeout(() => process.kill(old.pid!, "SIGKILL"), 200);
    } });
    try {
      const l = await connect(r);
      await l.hello(Role.PC_APP, "test", 4000);
      const res = await l.launch({ entry: "demo.app", replace: true, readyTimeoutMs: 5000 });
      assert.equal(res.code, Code.OK, "a worker that left is not a start that failed");
      assert.equal(res.ready, true);
      assert.notEqual(res.pid, old.pid);
      assert.notEqual(res.pid, worker);
      assert.equal(readFileSync(join(r.run, "demo/ready"), "utf8").trim(), String(res.pid));
      await l.close();
    } finally { cleanup(r); }
  });

  test("launch errors: unknown entry, bad argument, no menu, exits at start, never ready", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.PC_APP, "test", 4000);
    const code = async (p: Promise<unknown>) => { try { await p; return -1; } catch (e) { return (e as LinkError).code; } };
    assert.equal(await code(l.launch({ entry: "nope" })), Code.NOT_INSTALLED);
    assert.equal(await code(l.launch({ entry: "demo", args: ["a b"] })), Code.INVALID);
    assert.equal(await code(l.launch({ entry: "" })), Code.INVALID);
    assert.equal(await code(l.launch({ entry: "demo", readyTimeoutMs: 1000 })), Code.NO_UI, "nobody takes the request");
    assert.deepEqual(readdirSync(join(r.run, "menu")), [], "an untaken request is withdrawn, nothing else left");
    playMenu(r);                                   // demo never writes ready
    try {
      assert.equal(await code(l.launch({ entry: "quick", readyTimeoutMs: 2000 })), Code.FAILED);
      assert.equal(await code(l.launch({ entry: "demo", replace: true, readyTimeoutMs: 400 })), Code.TIMEOUT);
      const started = await l.launch({ entry: "quick" });   // no wait: answered once it started
      assert.equal(started.code, Code.OK);
    } catch (e) {
      // `true` may be gone before the link sees it: then it is FAILED, which is right too
      assert.equal((e as LinkError).code, Code.FAILED);
    } finally { cleanup(r); }
    await l.close();
  });

  test("unknown requests, broken frames and a client that went away", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    l.fifo.raw(Uint8Array.from([0x58, 1, 0, 0, 0, 0, 0, 0]));         // not 'T'
    await sleep(100);
    l.fifo.raw(frame(Uint8Array.from([0x12, 0x05, 0x08, 0x07, 0xf2, 0x01, 0x00])));   // Request{id 7, field 30: unknown}
    // the unknown request is answered; read it raw
    const got = await l.fifo.recv();
    assert.equal(got[0], 0x54);
    const body = got.subarray(FRAME_HEADER);
    assert.deepEqual([...body.subarray(0, 2)], [0x12, body.length - 2], "a Response");
    assert.ok(Buffer.from(body).includes(Buffer.from([0x08, 0x07, 0x10, 0x01])), "id 7, CODE_UNKNOWN_REQUEST");
    await l.close();
    // the next client gets a fresh start
    await sleep(700);
    const l2 = await connect(r);
    assert.equal((await l2.hello(Role.WEB_APP, "again", 4000)).interface, 1);
    await l2.close();
  });

  test("settings: defaults from the schema, values checked, merged key by key, other lines kept", async () => {
    const r = makeRoot();
    await holdSession(r);                          // a reload needs a session to do it
    startLink(r);
    const conf = join(r.dir, "data/tinkerglass/config/demo.conf");
    writeFileSync(conf, "colour=amber\nlegacy=1\n");
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const config = async (mod?: string) => Object.fromEntries((await l.getConfig(mod)).mods.map((m) => [m.mod, settings(m.values)]));
    assert.deepEqual(await config("demo"), { demo: { colour: "amber", volume: "100", fast: "0", name: "goggles" } });
    assert.deepEqual(Object.keys(await config()), ["demo", "quick"], "every mod with settings");
    // live keys: no reload; a bad choice and an out-of-range number are corrected
    let set = await l.setConfig("demo", { colour: "purple", volume: "500" }, true);
    assert.deepEqual({ ...set, values: settings(set.values) }, { values: { colour: "teal", volume: "200" }, reloadNeeded: false, reloading: false });
    assert.equal(readFileSync(conf, "utf8"), "colour=teal\nlegacy=1\nvolume=200\n", "merged, the unknown line kept");
    // a key that is not live: a reload, requested with apply
    set = await l.setConfig("demo", { fast: "true" }, true);
    assert.deepEqual({ ...set, values: settings(set.values) }, { values: { fast: "1" }, reloadNeeded: true, reloading: true });
    assert.ok(existsSync(join(r.run, "reload.req")), "tgd's reload request");
    unlinkSync(join(r.run, "reload.req"));
    set = await l.setConfig("demo", { fast: "1" }, true);
    assert.equal(set.reloadNeeded, false, "the same value again changes nothing");
    await assert.rejects(l.setConfig("demo", { nope: "1" }, false), (e: LinkError) => e.code === Code.NOT_FOUND && /no setting "nope"/.test(e.message));
    await assert.rejects(l.getConfig("ghost"), (e: LinkError) => e.code === Code.NOT_FOUND);
    await l.reload();
    assert.ok(existsSync(join(r.run, "reload.req")));
    const schema = await l.getSchema("demo");
    assert.equal(schema.name, "Demo");
    assert.deepEqual(schema.fields.map((f) => [f.key, f.type, f.defaultValue, f.live]),
      [["colour", "enum", "teal", true], ["volume", "int", "100", true], ["fast", "bool", "0", false], ["name", "string", "goggles", false]]);
    assert.deepEqual(schema.fields[0].options, ["teal", "amber", "ink"]);
    assert.deepEqual([schema.fields[1].min, schema.fields[1].max, schema.fields[1].step, schema.fields[1].unit], [10, 200, 10, "%"]);
    await assert.rejects(l.getSchema("ghost"), (e: LinkError) => e.code === Code.NOT_FOUND);
    await l.close();
  });

  test("power: tgd's power request for the session; an action and a session are needed", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    const req = join(r.run, "power.req");
    l.fifo.raw(frame(ClientMessage.encode({ body: { $case: "request", value: { id: 9, body: { $case: "power", value: { action: PowerAction.UNSPECIFIED } } } } }).finish()));
    const bad = ServerMessage.decode((await l.fifo.recv()).subarray(FRAME_HEADER)).body;
    assert.ok(bad?.$case === "response" && bad.value.id === 9 && bad.value.code === Code.INVALID, "no action");
    assert.ok(!existsSync(req));
    await l.hello(Role.WEB_APP, "test", 4000);
    await assert.rejects(l.power(false), (e: LinkError) => e.code === Code.NO_UI && /no session runs/.test(e.message));
    assert.ok(!existsSync(req), "nobody would take it");
    await holdSession(r);
    await l.power(false);
    assert.equal(readFileSync(req, "utf8"), "reboot\n");
    await l.power(true);
    assert.equal(readFileSync(req, "utf8"), "off\n", "as `tgd power off` writes it");
    await l.close();
  });

  test("files: read pieces (from the end too), write whole files in pieces, delete; /system and /vendor refused", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const big = Uint8Array.from({ length: FILE_CHUNK * 2 + 100 }, (_, i) => i % 251);
    const path = "/data/tinkerglass/data/demo/pic.jpg";
    await l.writeFile(path, big);
    const real = join(r.dir, path);
    assert.deepEqual(new Uint8Array(readFileSync(real)), big);
    assert.ok(!existsSync(`${real}.part`), "renamed into place");
    assert.deepEqual(await l.readWhole(path), big);
    const end = await l.readFile(path, -10);
    assert.deepEqual([end.size, end.offset, end.data.length], [big.length, big.length - 10, 10]);
    assert.equal((await l.readFile("/data/nothing/here")).exists, false);
    await l.writeFile("/data/tinkerglass/data/demo/empty", new Uint8Array());
    assert.equal(readFileSync(join(r.dir, "data/tinkerglass/data/demo/empty")).length, 0);
    await l.removeFile(path);
    assert.ok(!existsSync(real));
    await assert.rejects(l.writeFile("/vendor/tinkerglass/x", new Uint8Array([1])), (e: LinkError) => e.code === Code.DENIED);
    await assert.rejects(l.writeFile("/system/etc/x", new Uint8Array([1])), (e: LinkError) => e.code === Code.DENIED);
    await assert.rejects(l.readFile("relative/path"), (e: LinkError) => e.code === Code.INVALID);
    await assert.rejects(l.writeFile("/data/../vendor/x", new Uint8Array([1])), (e: LinkError) => e.code === Code.INVALID);
    for (const sneaky of ["//system/etc/x", "/data//x", "//vendor/tinkerglass/x", "/data/x/"])
      await assert.rejects(l.writeFile(sneaky, new Uint8Array([1])), (e: LinkError) => e.code === Code.INVALID, sneaky);
    assert.ok(!existsSync(join(r.dir, "system/etc/x")) && !existsSync(join(r.dir, "vendor/tinkerglass/x")));
    const mounts = await l.diskUsage();
    assert.ok(mounts.every((m) => m.device.startsWith("/dev/") && m.path.startsWith("/") && m.usedKb <= m.totalKb), JSON.stringify(mounts));
    await l.close();
  });

  test("the web app's view: tgd's status, the log's last lines across its rotation, memory", async () => {
    const r = makeRoot();
    startLink(r);
    const log = join(r.dir, "data/tinkerglass/log/tinkerglass.log");
    await until(() => existsSync(log), 3000, "the link's first log line");
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const g = new LinkGoggles(l, "usb");
    assert.equal((await g.status())?.index_error, "cannot open index", "a version without an index: tgd's status says so");
    const lines = (n: number, from: number) => Array.from({ length: n }, (_, i) => `line ${from + i} ${"x".repeat(80)}`).join("\n") + "\n";
    writeFileSync(`${log}.1`, lines(300, 0));
    writeFileSync(log, lines(200, 300));
    const tail = (await g.log(250)).split("\n");
    assert.equal(tail.length, 250);
    assert.match(tail[0], /^line 250 /);
    assert.match(tail.at(-1)!, /^line 499 /);
    assert.equal(await g.tail("/data/none.log", 5), "");
    assert.ok((await g.systemInfo()).memory, "/proc/meminfo over the link");
    await l.close();
  });

  test("tgd's status arrives typed, the same as `tgd status` says in its text", async () => {
    const EMPTY_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const r = makeRoot();
    // `tgd status`: one "name: value" line per field, for people
    const text = () => Object.fromEntries(execFileSync(TGD, ["status"], { env: r.env, encoding: "utf8" }).trim().split("\n")
      .map((l) => /^([a-z_]+): (.*)$/.exec(l)).filter((m) => !!m).map((m) => [m[1], m[2]]));
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const current = join(r.dir, "vendor/tinkerglass/current");
    unlinkSync(current);
    const none = fromLink((await l.status()).tgdStatus!);
    assert.ok(!none.installed && !("index_error" in none), JSON.stringify(none));
    assert.equal(text().installed, "no", "nothing installed");
    symlinkSync("v1-test", current);
    const broken = fromLink((await l.status()).tgdStatus!);
    assert.ok(broken.index_error && text().index_error === broken.index_error, "an index that does not load");
    // installed, a previous version, a crash, a battery below 0 °C (a negative int32)
    writeFileSync(join(r.version, "index"), ["tinkerglass-index 1", "version 1.0", "id 0badc0de", `sdk ${device.sdk}`,
      ...["bin/tgd 0755 exec", "lib/loader.so 0644 lib"].map((f) => `file ${f} ${EMPTY_SHA} 0`), "preload lib/loader.so",
      "mod core.link 1.1.0 core", "mod demo 2.0.0 mod", "dir demo", ""].join("\n"));
    mkdirSync(join(r.dir, "vendor/tinkerglass/v0-old"));
    writeFileSync(join(r.dir, "data/tinkerglass/state/last_crash"), "then; suspect=demo\n");
    mkdirSync(join(r.dir, "blackbox/system"), { recursive: true });
    writeFileSync(join(r.dir, "blackbox/system/system.log"), "I DUSS7F  : 1,10,real_soc:42,bat_on_charge:0,temperature:-15,len:43\n");
    // a running session: run/session (makeRoot's, with the supervisor's version) and the loader's report
    writeFileSync(join(r.run, "session"), "mode=boot tgd=1 ui=2 started=3 healthy=1 dir=v1-test version=0.9.0\n");
    writeFileSync(join(r.run, "health"), "pid=2 loaded=2 expected=2 frames=-1 t=10\n");
    await holdSession(r);
    const s = fromLink((await l.status()).tgdStatus!), t = text();
    assert.ok(s.installed && s.other_versions.length === 1 && s.battery?.temp_c10 === -15 &&
      s.session.info?.mode === SessionMode.BOOT && s.session.info.tgdVersion === "0.9.0" && s.session.health?.frames === -1, JSON.stringify(s));
    assert.deepEqual([t.installed, t.version, t.other_versions, t.battery, t.last_crash],
      ["yes", s.version, s.other_versions.join(" "), "42%, -1.5 C", s.last_crash]);
    assert.equal(t.session, "boot, tgd 1 (0.9.0), ui 2, healthy, dir v1-test");
    assert.equal(t.health, "ui 2, 2 of 2 modules, -1 frames, 10 s");
    await l.close();
  });

  test("changes run the installed tgd: its log lines as progress, its line as the answer; a stop over the interface answers first", async () => {
    const r = makeRoot();
    const calls = join(r.dir, "tgd.calls");
    mkdirSync(join(r.version, "bin"), { recursive: true });
    writeFileSync(join(r.version, "bin/tgd"), `#!/bin/sh\necho "$*" >> "${calls}"\necho "working on $1" >&2\n` +
      `case "$1" in rollback) echo "half way" >&2; echo "rolled back, but /vendor is NOT read-only"; exit 3;; esac\necho "done $1"\n`);
    execFileSync("chmod", ["755", join(r.version, "bin/tgd")]);
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.CLI, "test", 4000);
    const seen: [string, boolean][] = [];
    const rb = await l.rollback((step, writing) => seen.push([step, writing]));
    assert.equal(rb.code, Code.FAILED, "exit 3: partly done is not done");
    assert.equal(rb.message, "rolled back, but /vendor is NOT read-only");
    assert.deepEqual(seen, [["tgd rollback", true], ["working on rollback", true], ["half way", true]]);
    assert.deepEqual([rb.rolled?.swapped, rb.rolled?.current], [false, "v1-test"]);
    // the session this interface belongs to: the answer first, then tgd
    await holdSession(r);
    const stop = await l.stop();
    assert.equal(stop.ending, true);
    assert.match(stop.message, /this link closes with the session/);
    await until(() => existsSync(calls) && readFileSync(calls, "utf8").includes("stop\n"), 3000, "tgd stop after the answer");
    // never: the kill switch over tgd, then the stop (still answered first)
    const never = await l.setBoot(BootMode.NEVER);
    assert.equal(never.ending, true);
    await until(() => readFileSync(calls, "utf8").endsWith("safe on\nstop\n"), 3000, "safe on, then stop");
    const usb = await l.usb();
    assert.deepEqual([usb.enabled, usb.active], [true, false]);
    await l.journal("from the test\nsecond line");
    assert.match(readFileSync(join(r.dir, "data/tinkerglass/log/tinkerglass.log"), "utf8"), /I journal\[\d+\] from the test second line\n/);
    const stage = await l.newStage();
    assert.match(stage, /^\/data\/tinkerglass\/tmp\/stage-[0-9a-f]{16}$/);
    assert.ok(existsSync(join(r.dir, stage)));
    await l.close();
  });

  test("events: a subscriber hears of settings and status changes, between its answers", async () => {
    const r = makeRoot();
    startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const seen: LinkEvent[] = [];
    l.onEvent((e) => seen.push(e));
    await l.subscribe([Topic.STATUS, Topic.CONFIG]);
    await sleep(700);
    writeFileSync(join(r.dir, "data/tinkerglass/config/quick.conf"), "on=0\n");
    await until(() => seen.some((e) => e.$case === "config" && e.value.mod === "quick"), 3000, "the config event");
    writeFileSync(join(r.run, "session"), "mode=boot tgd=1 ui=5 started=4 healthy=0 dir=v1-test\n");
    await until(() => seen.some((e) => e.$case === "status"), 3000, "the status event");
    // answers still find their requests between events
    assert.equal(settings((await l.getConfig("quick")).mods[0].values).on, "0");
    await l.close();
  });

  test("SIGTERM stops it while it waits in its endpoints", async () => {
    const r = makeRoot();
    const p = startLink(r);
    const log = join(r.dir, "data/tinkerglass/log/tinkerglass.log");
    await until(() => existsSync(log) && readFileSync(log, "utf8").includes("started"), 3000, "start");
    await sleep(200);
    const t0 = Date.now();
    p.kill("SIGTERM");
    await new Promise((ok) => p.on("exit", ok));
    assert.ok(Date.now() - t0 < 2500, "bounded");
    assert.equal(p.exitCode, 0);
  });

  test("stopping, it tells a greeted client to reconnect (Closing): requests fail at once, not at their timeout", async () => {
    const r = makeRoot();
    const p = startLink(r);
    const l = await connect(r);
    await l.hello(Role.WEB_APP, "test", 4000);
    const events: string[] = [];
    l.onEvent((e) => events.push(e.$case));
    p.kill("SIGTERM");
    await new Promise((ok) => p.on("exit", ok));
    await until(() => !!l.lost, 2000, "the link marked lost");
    assert.match(l.lost!.message, /the server stops/);
    assert.deepEqual(events, ["closing"]);
    const t0 = Date.now();
    await assert.rejects(l.status(5000), /control link is gone/);
    assert.ok(Date.now() - t0 < 500);
    await l.close();
  });

  test("one link at a time", async () => {
    const r = makeRoot();
    startLink(r);
    await sleep(200);
    const p2 = startLink(r);
    await new Promise((ok) => p2.on("exit", ok));
    assert.equal(p2.exitCode, 1);
  });
});

/** `tinkerglass_link --socket <name>` as a host runs it over ADB: started with a stdin kept open
 *  (the ADB shell), connected once it printed its line (socketPipe is tg's). */
async function startServer(r: Root, bin = LINK, env: NodeJS.ProcessEnv = {}) {
  const name = `tg-test-${randomBytes(8).toString("hex")}`;
  const p = spawn(bin, ["--socket", name], { env: { ...r.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  procs.push(p);
  await readyLine(p, `listening ${name}`, 5000, "the server");
  const sock = netConnect({ path: `\0${name}` });
  await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
  return { p, name, sock, pipe: socketPipe(sock, p, "the server") };
}
const serverLink = async (r: Root, bin = LINK, env: NodeJS.ProcessEnv = {}) => {
  const s = await startServer(r, bin, env);
  return { p: s.p, link: new ControlLink(s.pipe) };
};
const exited = (p: ChildProcess) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise((ok) => p.on("exit", ok)));

/** The server's messages one by one, read raw (for what ControlLink would not hand on). */
function messages(pipe: Pipe) {
  const reader = new FrameReader(), queue: Uint8Array[] = [];
  return async () => {
    while (!queue.length) queue.push(...reader.push(await pipe.recv()));
    return ServerMessage.decode(queue.shift()!).body;
  };
}
const hello = (protocol: number, client: string) =>
  frame(ClientMessage.encode({ body: { $case: "hello", value: { role: Role.PC_APP, protocol, client } } }).finish());

const SHA0 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** An install as 0.1.1 or 0.3.0 left it: its data in /data/vendor/tinkerglass, SDK "1" in its index,
 *  run/session without dir=; a host's upload area already in the new data root (made before a commit). */
function oldRoot(version: "0.1.1" | "0.3.0"): Root {
  const dir = realpathSync(tmpDir("link-old-"));
  const name = `v${version}-0badc0de`, ver = join(dir, "vendor/tinkerglass", name), old = join(dir, "data/vendor/tinkerglass");
  mkdirSync(ver, { recursive: true });
  writeFileSync(join(ver, "index"), ["tinkerglass-index 1", `version ${version}`, "id 0badc0de", "sdk 1",
    ...["bin/tgd 0755 exec", "lib/loader.so 0644 lib", "boot.rc 0644 file"].map((f) => `file ${f} ${SHA0} 0`),
    "preload lib/loader.so", "mod core.menu 1.0.0 core", "mod background 1.0.0 mod", "dir background", "boot_rc boot.rc", ""].join("\n"));
  writeFileSync(join(ver, "settings"), "tinkerglass-settings 1\nmod\tbackground\tBackground\nstring\tbackground\timage\tnone\tImage\n");
  symlinkSync(name, join(dir, "vendor/tinkerglass/current"));
  fakeMem(dir, { [MEM_B]: 0x01000000 });   // permissive, as a host session left it
  for (const d of ["state", "run", "config", "log"]) mkdirSync(join(old, d), { recursive: true });
  writeFileSync(join(old, "state/armed"), "armed\n");
  writeFileSync(join(old, "state/attempts"), "1\n");
  writeFileSync(join(old, "run/session"), "mode=boot tgd=1 ui=2 started=3 healthy=1\n");
  writeFileSync(join(old, "config/background.conf"), "image=sky\n");
  writeFileSync(join(old, "log/tinkerglass.log"), `2026-01-01T00:00:00.000Z I tgd[1] boot: ${version}\n`);
  return { dir, version: ver, run: join(old, "run"), env: { ...process.env, TG_ROOT: dir } };
}

const linkLines = (r: Root) => readFileSync(join(r.dir, "data/tinkerglass/log/tinkerglass.log"), "utf8").split("\n").filter((l) => / link\[/.test(l));
const refused = (name: string) => new Promise<string>((ok) => {
  const c = netConnect({ path: `\0${name}` });
  c.once("connect", () => { c.destroy(); ok("connected"); });
  c.once("error", (e: NodeJS.ErrnoException) => ok(e.code ?? e.message));
});

describe("core.link --socket (the host's server over ADB)", { timeout: 60_000 }, () => {
  test("the same requests and events on its socket, with nothing installed or a broken install; one log line; ends with the client", async () => {
    const r = makeRoot();
    const current = join(r.dir, "vendor/tinkerglass/current");
    unlinkSync(current);
    const { p, link: l } = await serverLink(r);
    assert.deepEqual(await l.hello(Role.CLI, "tg test", 4000), { protocol: PROTOCOL, version: "test", interface: 0 });
    const g = new LinkGoggles(l, "adb");
    assert.equal(await g.status(), null, "nothing installed");
    for (const req of [l.getConfig("demo"), l.getSchema("demo"), l.launch({ entry: "demo" })])
      await assert.rejects(req, (e: LinkError) => e.code === Code.NOT_INSTALLED && /tinkerglass is not installed/.test(e.message));
    await assert.rejects(l.reload(), (e: LinkError) => e.code === Code.NO_UI, "no session: nobody would reload");
    assert.ok(!existsSync(join(r.run, "reload.req")));
    // `current` is read at each request: an install made while the host is connected counts
    symlinkSync("v1-test", current);
    const broken = await g.status();
    assert.ok(broken && !broken.installed && broken.index_error, "a broken install is not \"nothing installed\"");
    assert.deepEqual(settings((await l.getConfig("demo")).mods[0].values), { colour: "teal", volume: "100", fast: "0", name: "goggles" });
    assert.deepEqual((await l.status()).apps.map((a) => a.entry), ["demo.app", "quick.app", "core.settings.app"]);
    // bytes as they are both ways (CR, LF, NUL, 0x1a): a socket carries frames, not text
    const bin = Uint8Array.from({ length: FILE_CHUNK + 333 }, (_, i) => [0x0d, 0x0a, 0x00, 0x1a, 0xff][i % 5] ^ (i >> 8 & 0xff));
    await l.writeFile("/data/tinkerglass/data/demo/raw.bin", bin);
    assert.deepEqual(await l.readWhole("/data/tinkerglass/data/demo/raw.bin"), bin);
    const seen: LinkEvent[] = [];
    l.onEvent((e) => seen.push(e));
    await l.subscribe([Topic.CONFIG]);
    await sleep(700);
    writeFileSync(join(r.dir, "data/tinkerglass/config/quick.conf"), "on=0\n");
    await until(() => seen.some((e) => e.$case === "config" && e.value.mod === "quick"), 3000, "the config event");
    assert.ok(existsSync(join(r.dir, "data/tinkerglass/tmp/.boot")), "the temp folder, through tgc_tmp_dir");
    const t0 = Date.now();
    await l.close();
    await exited(p);
    assert.equal(p.exitCode, 0);
    assert.ok(Date.now() - t0 < 3000, "ends when the client leaves");
    const lines = linkLines(r).filter((l) => !/ wrote \//.test(l));   // the write request's own line
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0], /adb: hello from "tg test" \(role 3, protocol \d+\)$/);
  });

  test("a stock boot whose mode cannot be read is switched before it serves", async () => {
    const r = makeRoot();
    fakeMem(r.dir, { [MEM_B]: 0x01000100 });   // a stock boot: enforcing
    const enforce = () => readFileSync(join(r.dir, "dev/mem"))[MEM_B + firmware.selinux_enforce_offset];
    assert.equal(enforce(), 1);
    const { link: l } = await serverLink(r, LINK, { TG_TEST_SELINUX_DENIED: "1" });
    await l.hello(Role.CLI, "tg test", 4000);
    assert.equal(enforce(), 0, "permissive before it served");
    assert.match(linkLines(r).join("\n"), /adb: SELinux permissive \(selinux_state at /);
    await l.close();
  });

  test("one client: a second is refused; the server ends when its client leaves, with the shell still open", async () => {
    const s = await startServer(makeRoot());
    const l = new ControlLink(s.pipe);
    await l.hello(Role.CLI, "tg test", 4000);
    assert.equal(await refused(s.name), "ECONNREFUSED");
    await l.diskUsage();   // the first client is still served
    s.sock.destroy();   // only the socket: stdin stays open
    const t0 = Date.now();
    await exited(s.p);
    assert.equal(s.p.exitCode, 0);
    assert.ok(Date.now() - t0 < 2000, `after ${Date.now() - t0} ms`);
  });

  test("the shell going away ends the server, connected or not, and fails what waits for it", async () => {
    const r = makeRoot();
    const s = await startServer(r);
    const l = new ControlLink(s.pipe);
    await l.hello(Role.CLI, "tg test", 4000);
    const pending = l.launch({ entry: "demo", readyTimeoutMs: 5000 });   // nobody takes it
    await sleep(200);
    const t0 = Date.now();
    s.p.stdin.end();
    await assert.rejects(pending, /control link is gone/);
    await exited(s.p);
    assert.ok(Date.now() - t0 < 2000, `after ${Date.now() - t0} ms`);
    // before a client connected: ends too, and says so
    const name = `tg-test-${randomBytes(8).toString("hex")}`;
    const p = spawn(LINK, ["--socket", name], { env: r.env, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(p);
    await readyLine(p, `listening ${name}`, 5000, "the server");
    p.stdin.end();
    await exited(p);
    assert.equal(p.exitCode, 1);
    assert.equal(await refused(name), "ECONNREFUSED", "nothing listens any more");
    assert.match(linkLines(r).at(-1)!, /adb: the host's shell closed before it connected$/);
    // adbd hangs up when the host's adb went away
    const name2 = `tg-test-${randomBytes(8).toString("hex")}`;
    const q = spawn(LINK, ["--socket", name2], { env: r.env, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(q);
    await readyLine(q, `listening ${name2}`, 5000, "the server");
    q.kill("SIGHUP");
    await exited(q);
    assert.equal(q.exitCode, 1);
    assert.equal(linkLines(r).filter((l) => /before it connected$/.test(l)).length, 2);
  });

  test("nobody connecting in time ends the server; a bad socket name is refused", async () => {
    const r = makeRoot();
    const name = `tg-test-${randomBytes(8).toString("hex")}`;
    const p = spawn(LINK, ["--socket", name], { env: r.env, stdio: ["pipe", "pipe", "pipe"] });
    procs.push(p);
    await readyLine(p, `listening ${name}`, 5000, "the server");
    const t0 = Date.now();
    await exited(p);
    const took = Date.now() - t0;
    assert.equal(p.exitCode, 1);
    assert.ok(took > device.limits.link_accept_ms - 1000 && took < device.limits.link_accept_ms + 2000, `after ${took} ms`);
    assert.match(linkLines(r).at(-1)!, /adb: nobody connected in time$/);
    for (const bad of ["", "a b", "x/../y", "x".repeat(65)]) {
      const q = spawnSync(LINK, ["--socket", bad], { env: r.env, encoding: "utf8", input: "" });
      assert.equal(q.status, 2, bad);
      assert.match(q.stderr, /usage:/);
    }
  });

  test("a server that dies fails the requests waiting for it at once, not at their timeout", async () => {
    const r = makeRoot();
    const { p, link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const pending = l.launch({ entry: "demo", readyTimeoutMs: 5000 });   // nobody takes it: 2 s of waiting
    await sleep(200);
    const t0 = Date.now();
    p.kill("SIGKILL");
    await assert.rejects(pending, /control link is gone: the server (ended \(SIGKILL\)|closed the connection)/);
    assert.ok(Date.now() - t0 < 1000, `after ${Date.now() - t0} ms`);
    await assert.rejects(l.status(), /control link is gone/);
  });

  test("a Hello of another protocol gets the Welcome, then Closing with what to update, then nothing", async () => {
    const r = makeRoot();
    // on an interface: the client is told and ignored until its next Hello
    startLink(r);
    const usb = await connect(r, 1);
    const next = messages(usb.fifo);
    usb.fifo.raw(hello(PROTOCOL + 1, "eyepiece-pc 9.0"));
    assert.deepEqual(await next(), { $case: "welcome", value: { protocol: PROTOCOL, version: "test", interface: 1 } });
    const closing = await next();
    assert.ok(closing?.$case === "event" && closing.value.body?.$case === "closing", JSON.stringify(closing));
    assert.match(closing.value.body.value.reason, new RegExp(`speaks control protocol ${PROTOCOL}, "eyepiece-pc 9\\.0" speaks ${PROTOCOL + 1}: update tinkerglass on the goggles`));
    usb.fifo.raw(frame(ClientMessage.encode({ body: { $case: "request", value: { id: 5, body: { $case: "status", value: {} } } } }).finish()));
    const nothing = await Promise.race([next().then(() => "answered"), sleep(600).then(() => "nothing")]);
    assert.equal(nothing, "nothing", "no request is served after the refusal");
    // a subsequent client with the right protocol still gets answered on the same interface
    usb.fifo.raw(hello(PROTOCOL, "tg"));
    assert.deepEqual(await next(), { $case: "welcome", value: { protocol: PROTOCOL, version: "test", interface: 1 } });
    await usb.fifo.close();
    // --socket: the same, then the server ends
    const s = await startServer(r);
    const read = messages(s.pipe);
    await s.pipe.send(hello(PROTOCOL - 1, "tg 0.3.0"));
    assert.equal((await read())?.$case, "welcome");
    const ev = await read();
    assert.ok(ev?.$case === "event" && ev.value.body?.$case === "closing" && /update tg 0\.3\.0$/.test(ev.value.body.value.reason), JSON.stringify(ev));
    await exited(s.p);
    assert.equal(s.p.exitCode, 0);
  });

  test("a socket has no transfers: several messages in one write are each answered", async () => {
    const s = await startServer(makeRoot());
    const read = messages(s.pipe);
    const req = (id: number) => frame(ClientMessage.encode({ body: { $case: "request", value: { id, body: { $case: "diskUsage", value: {} } } } }).finish());
    const all = [hello(PROTOCOL, "tg test"), req(1), req(2)];
    const one = new Uint8Array(all.reduce((n, f) => n + f.length, 0));
    all.reduce((at, f) => (one.set(f, at), at + f.length), 0);
    await s.pipe.send(one);
    assert.equal((await read())?.$case, "welcome");
    const ids = [await read(), await read()].map((m) => (m?.$case === "response" ? m.value.id : -1));
    assert.deepEqual(ids, [1, 2]);
    await s.pipe.close();
    await exited(s.p);
  });

  test("the temp folder is emptied once per boot by the first of our programs, which keeps itself; other builds' servers go at every start", async () => {
    const r = makeRoot();
    const tmp = join(r.dir, "data/tinkerglass/tmp"), own = join(tmp, "host-0123456789abcdef");
    mkdirSync(own, { recursive: true });
    copyFileSync(LINK, join(own, "tinkerglass_link"));
    execFileSync("chmod", ["755", join(own, "tinkerglass_link")]);
    writeFileSync(join(own, "tinkerglass_link.1a2b3c4d"), "an upload that was cut off");
    mkdirSync(join(tmp, "host-fedcba9876543210"));
    writeFileSync(join(tmp, "host-fedcba9876543210/tinkerglass_link"), "another host's server");
    writeFileSync(join(tmp, "tgd.123"), "tgd's copy");
    writeFileSync(join(tmp, ".boot"), "boot-A\n");
    const run = async (boot: string) => {
      const { p, link } = await serverLink(r, join(own, "tinkerglass_link"), { TG_TEST_BOOT_ID: boot });
      await link.hello(Role.CLI, "tg test", 4000);
      await link.close();
      await exited(p);
    };
    await run("boot-A");
    assert.deepEqual(readdirSync(tmp).sort(), [".boot", ".lock", "host-0123456789abcdef", "tgd.123"], "the same boot: only the other build's server goes");
    assert.deepEqual(readdirSync(own).sort(), ["tinkerglass_link", "tinkerglass_link.1a2b3c4d"], "its own folder untouched");
    // a running server whose files go keeps serving
    mkdirSync(join(tmp, "host-fedcba9876543210"));
    copyFileSync(LINK, join(tmp, "host-fedcba9876543210/tinkerglass_link"));
    execFileSync("chmod", ["755", join(tmp, "host-fedcba9876543210/tinkerglass_link")]);
    const other = await serverLink(r, join(tmp, "host-fedcba9876543210/tinkerglass_link"), { TG_TEST_BOOT_ID: "boot-A" });
    await other.link.hello(Role.CLI, "tg other", 4000);
    assert.ok(!existsSync(own), "it removed ours");
    mkdirSync(own);
    copyFileSync(LINK, join(own, "tinkerglass_link"));
    execFileSync("chmod", ["755", join(own, "tinkerglass_link")]);
    await run("boot-A");
    assert.ok(!existsSync(join(tmp, "host-fedcba9876543210")));
    await other.link.diskUsage();   // still served
    await other.link.close();
    await exited(other.p);
    await run("boot-B");
    assert.deepEqual(readdirSync(tmp).sort(), [".boot", ".lock", "host-0123456789abcdef"], "a new boot: emptied");
    assert.deepEqual(readdirSync(own), ["tinkerglass_link"], "the running program kept, nothing else");
    assert.equal(readFileSync(join(tmp, ".boot"), "utf8"), "boot-B\n");
    writeFileSync(join(tmp, "later"), "written after the server started");
    await run("boot-B");
    assert.ok(existsSync(join(tmp, "later")), "once per boot");
  });

  for (const version of ["0.1.1", "0.3.0"] as const) {
    test(`reads an install as ${version} left it: installed, its version and mods, boot start, the session, settings, log`, async () => {
      const r = oldRoot(version);
      await holdSession(r);
      const { link: l } = await serverLink(r);
      await l.hello(Role.WEB_APP, "web test", 4000);
      const g = new LinkGoggles(l, "adb");
      const s = await g.status();
      assert.ok(s, "installed");
      assert.equal(s.installed, true, JSON.stringify(s));
      assert.equal(s.version, version);
      assert.equal(s.tgd, version, "tgd's build is the installed one, not this server's");
      assert.deepEqual(s.mods, [{ id: "core.menu", version: "1.0.0", kind: "core" }, { id: "background", version: "1.0.0", kind: "mod" }]);
      assert.deepEqual([s.armed, s.attempts], [true, 1], "its boot start, from its own state folder");
      assert.ok(s.session.running && s.session.info?.mode === SessionMode.BOOT && isHealthy(s), JSON.stringify(s.session));
      assert.deepEqual(await g.getConfig("background"), { image: "sky" });
      await g.setConfig("background", { image: "sea" }, false);
      assert.equal(readFileSync(join(r.dir, "data/vendor/tinkerglass/config/background.conf"), "utf8"), "image=sea\n", "where that version reads it");
      assert.match(await g.log(5), new RegExp(`boot: ${version.replace(/\./g, "\\.")}`));
      assert.ok(!existsSync(join(r.dir, "data/tinkerglass/state")) && !existsSync(join(r.dir, "data/tinkerglass/config")), "nothing made in the new tree");
      await l.close();
    });
  }

  test("both data trees (a downgrade or a rollback to 0.3.0): the one of the installed version", async () => {
    const r = oldRoot("0.3.0");
    const fresh = join(r.dir, "data/tinkerglass");
    for (const d of ["state", "config"]) mkdirSync(join(fresh, d), { recursive: true });
    writeFileSync(join(fresh, "config/background.conf"), "image=sea\n");
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const g = new LinkGoggles(l, "adb");
    assert.deepEqual(await g.getConfig("background"), { image: "sky" }, "0.3.0 installed: its tree");
    const index = join(r.version, "index");
    writeFileSync(index, readFileSync(index, "utf8").replace("\nsdk 1\n", "\nsdk 1.1.0\n"));
    assert.deepEqual(await g.getConfig("background"), { image: "sea" }, "a later version installed: the new tree");
    await l.close();
  });

  test("shellExec runs one-shot commands with multi-chunk output, stderr and exit codes; LinkDevice wraps it", async () => {
    const r = makeRoot();
    const { link: l } = await serverLink(r);
    await l.hello(Role.CLI, "tg test", 4000);
    const dev = new LinkGoggles(l, "adb").device();
    const ok = await dev.sh("echo out; echo err >&2");
    assert.equal(ok.code, 0);
    assert.match(ok.out, /out/);
    assert.match(ok.out, /err/);
    const fail = await dev.sh("echo nope; exit 7");
    assert.equal(fail.code, 7);
    assert.equal(fail.out.trim(), "nope");
    // output larger than one 8 KB ShellData chunk and larger than PAYLOAD_MAX (16 KB)
    const big = await dev.sh("head -c 25000 /dev/zero | tr '\\0' 'x'");
    assert.equal(big.code, 0);
    assert.equal(big.out.length, 25000);
    // push + pull through LinkDevice
    const p = "/data/tinkerglass/tmp/hello.bin";
    await dev.push(p, new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual([...await dev.pull(p)], [1, 2, 3, 4]);
    await l.close();
  });

  test("openShell runs an interactive PTY: input, output, resize, exit code and close", async () => {
    const r = makeRoot();
    const { link: l } = await serverLink(r);
    await l.hello(Role.WEB_APP, "web test", 4000);
    let out = "";
    const dec = new TextDecoder();
    const sh = await l.openShell({
      rows: 24, cols: 80, term: "xterm-256color",
      onData: (b) => { out += dec.decode(b, { stream: true }); },
    });
    await sh.resize(30, 100);
    await sh.write("stty size; echo TERM=$TERM; exit 42\n");
    const code = await sh.exited;
    assert.equal(code, 42);
    assert.match(out, /30 100/);
    assert.match(out, /TERM=xterm-256color/);
    // open a second shell and force-close it cleanly
    const sh2 = await l.openShell({ command: "sleep 30", onData: () => {} });
    await sh2.close();
    await l.close();
  });
});

