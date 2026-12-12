// Fake goggles for host tests: shell commands run locally with device paths mapped into a temp
// root, and the host's server (core.link --socket, the host build) runs from where the host pushed
// it, so the real install flow runs as over ADB: the server runs the host tgd for every change.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import type { Device, ShellResult } from "../src/device.ts";
import type { Pipe } from "../src/link.ts";
import { readyLine, socketPipe } from "../../cli/src/adb.ts";
import { fakeEnv } from "../../../device/runtime/tgd/test/hostbuild.ts";

export class FakeGoggles implements Device {
  readonly label = "fake";
  readonly commands: string[] = [];
  /** the servers this host started (one per connection) */
  readonly servers: ChildProcess[] = [];
  /** extra environment for the server and the tgd it runs (TG_TEST_* faults) */
  env: NodeJS.ProcessEnv = {};
  constructor(readonly root: string) {}

  /** /vendor/x, /data/x, /system/x → <root>/vendor/x … (not /proc, /sys, /dev). */
  map(cmd: string): string {
    return cmd.replace(/(^|[\s'"=(;])\/(vendor|data|system)(?=[/\s'";)]|$)/g, `$1${this.root}/$2`);
  }

  async sh(cmd: string): Promise<ShellResult> {
    this.commands.push(cmd);
    if (/^getprop ro\.dji\.build\.version/.test(cmd)) return { out: "10.00.67.17\n", code: 0 };
    const r = spawnSync("sh", ["-c", this.map(cmd)], { env: fakeEnv(this.root), encoding: "utf8", timeout: 30000 });
    return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? -1 };
  }

  async push(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    const p = this.root + path;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
    chmodSync(p, mode);
  }

  async pull(path: string): Promise<Uint8Array> {
    return new Uint8Array(readFileSync(this.root + path));
  }

  /** As over ADB: the pushed server in a shell kept open, its abstract socket. */
  async connectServer(cmd: string, ready: string, socket: string, timeoutMs: number): Promise<Pipe> {
    this.commands.push(cmd);
    const p = spawn("sh", ["-c", `exec ${this.map(cmd)}`], { env: { ...fakeEnv(this.root), ...this.env }, stdio: ["pipe", "pipe", "pipe"] });
    this.servers.push(p);
    try {
      await readyLine(p, ready, timeoutMs, "the goggles' server");
    } catch (e) { p.kill(); throw e; }
    const sock = connect({ path: `\0${socket}` });
    await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
    return socketPipe(sock, p, "the goggles' server");
  }
}
