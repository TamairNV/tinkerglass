// Device over the system `adb` binary (platform-tools). Works next to a
// running adb server and `adb shell` in another terminal.
import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FirmwareInfo } from "../../core/src/contract.ts";
import { parseRc, shq, sleep, wrapRc, type Device, type ShellResult } from "../../core/src/device.ts";
import type { Pipe } from "../../core/src/link.ts";
import { connected, stayedEnforcing } from "../../core/src/selinux.ts";

const ADB = process.env.ADB ?? "adb";

function adb(args: string[], opts: { input?: Uint8Array; binary?: boolean; timeoutMs?: number } = {}): Promise<{ out: Buffer; err: string; code: number }> {
  return new Promise((resolve) => {
    const p = execFile(ADB, args, { encoding: "buffer", maxBuffer: 64 << 20, timeout: opts.timeoutMs ?? 120_000 }, (e, out, err) => {
      const code = e ? (typeof (e as { code?: unknown }).code === "number" ? (e as { code: number }).code : -1) : 0;
      resolve({ out: out as Buffer, err: (err as Buffer).toString(), code });
    });
    if (opts.input) p.stdin?.end(Buffer.from(opts.input));
  });
}

/** A control protocol pipe over a child's stdin and stdout, bytes as they are. Fails (with the
 *  end of its stderr) once the child is gone; closing it closes stdin, which ends the server. */
export function processPipe(p: ChildProcessWithoutNullStreams, what: string): Pipe {
  const chunks: Uint8Array[] = [];
  let ended: Error | null = null, wake: (() => void) | null = null, err = "";
  const end = (why: string) => { ended ??= new Error(why); wake?.(); };
  p.stdout.on("data", (c: Buffer) => { chunks.push(new Uint8Array(c)); wake?.(); });
  p.stderr.on("data", (c: Buffer) => { err = (err + c.toString()).slice(-400); });
  // "close" comes after the last stdout data: what the child said before it ended is read first
  p.on("close", (code, sig) => end(`${what} ended (${sig ?? `exit ${code}`})${err.trim() ? `: ${err.trim()}` : ""}`));
  p.on("error", (e) => end(`${what}: ${e.message}`));
  p.stdin.on("error", () => {});   // EPIPE once the child is gone: recv says why
  return {
    send: (d) => new Promise<void>((ok, fail) => {
      if (ended) { fail(ended); return; }
      p.stdin.write(d, (e) => (e ? fail(ended ?? e) : ok()));
    }),
    async recv() {
      while (!chunks.length) {
        if (ended) throw ended;
        await new Promise<void>((ok) => { wake = ok; });
        wake = null;
      }
      return chunks.shift()!;
    },
    async close() {
      p.stdin.end();
      if (p.exitCode === null && p.signalCode === null) setTimeout(() => p.kill(), 1000).unref();
    },
  };
}

export function adbAvailable(): boolean {
  return spawnSync(ADB, ["version"], { encoding: "utf8" }).status === 0;
}

export async function adbDevices(): Promise<{ serial: string; state: string }[]> {
  const r = await adb(["devices"]);
  return r.out.toString().split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2)
    .map(([serial, state]) => ({ serial, state }));
}

export class AdbDevice implements Device {
  readonly label: string;
  readonly serial: string | undefined;
  /** set by selinux.ts `connected` */
  firmware!: FirmwareInfo;
  permissive = true;
  private readonly sel: string[];

  constructor(serial?: string) {
    this.serial = serial;
    this.sel = serial ? ["-s", serial] : [];
    this.label = serial ? `adb ${serial}` : "adb";
  }

  async sh(cmd: string): Promise<ShellResult> {
    const r = await adb([...this.sel, "shell", wrapRc(cmd)]);
    if (r.code !== 0 && !r.out.length) throw new Error(`adb: ${r.err.trim() || "failed"}`);
    return parseRc(r.out.toString("utf8"));
  }

  async push(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "tg-push-"));
    try {
      const f = join(dir, "f");
      writeFileSync(f, data);
      const r = await adb([...this.sel, "push", f, path]);
      if (r.code !== 0) throw new Error(`adb push ${path}: ${r.err.trim() || r.out.toString().trim()}`);
      await this.sh(`chmod ${mode.toString(8)} ${shq(path)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async pull(path: string): Promise<Uint8Array> {
    const dir = mkdtempSync(join(tmpdir(), "tg-pull-"));
    try {
      const f = join(dir, "f");
      const r = await adb([...this.sel, "pull", path, f]);
      if (r.code !== 0) throw new Error(`adb pull ${path}: ${r.err.trim() || r.out.toString().trim()}`);
      return new Uint8Array(readFileSync(f));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** `adb shell -T`: the shell protocol without a terminal, so stdin and stdout carry bytes as they
   *  are (no CR/LF translation) and closing stdin reaches the program. */
  async exec(cmd: string): Promise<Pipe> {
    return processPipe(spawn(ADB, [...this.sel, "shell", "-T", cmd], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }), "the goggles' server");
  }

  async reconnect(): Promise<void> {
    await adb([...this.sel, "wait-for-device"], { timeoutMs: 20_000 });
    await sleep(500);
  }
}

/** The one connected goggle (or the one named by --serial / $ANDROID_SERIAL), made permissive
 *  where the firmware allows it (selinux.ts). */
export async function connectDevice(serial?: string): Promise<AdbDevice> {
  if (!adbAvailable()) throw new Error("adb not found: install Android platform-tools (or set $ADB)");
  const want = serial ?? process.env.ANDROID_SERIAL;
  const devs = (await adbDevices()).filter((d) => d.state === "device");
  if (want && !devs.some((d) => d.serial === want)) throw new Error(`device ${want} not connected (adb devices)`);
  if (!want && !devs.length) throw new Error("no ADB device: connect the goggles and run ./tg adb to enable ADB");
  if (!want && devs.length > 1) throw new Error(`several ADB devices (${devs.map((d) => d.serial).join(", ")}): use --serial`);
  const dev = new AdbDevice(want ?? devs[0].serial);
  await connected(dev);
  if (!dev.permissive) process.stderr.write(`warning: ${stayedEnforcing(dev.firmware)}\n`);
  return dev;
}
