/// <reference types="w3c-web-usb" />
// The control link: tinkerglass' control protocol (contract/tinkerglass-control.proto), served on
// the goggles by core.link: on the two control interfaces of the tinkerglass USB mode, or by the
// host's own `tinkerglass_link --socket` over ADB (adblink.ts). One client for any byte pipe;
// `openInterface` gives one over the WebUSB API (navigator.usb in the browser), which also opens
// the video interface for PC Display.
//
// The messages, their types and the enums are ts-proto's code (./gen, `./tg dev proto`), exported
// from here; the host tests run them against core.link's nanopb code (device/core/link/test).
import { device as contract } from "./contract.ts";
import {
  BootMode, ClientMessage, Code, PowerAction, Protocol, ServerMessage, UsbAction,
  type Committed, type Config, type ConfigSet, type Event, type FileData, type Launch, type Launched,
  type ModSchema, type Mount, type Progress, type Request, type Response, type Role, type Rolled, type Setting, type ShellData, type Status, type Topic,
  type Uninstalled, type UsbState, type Welcome,
} from "./gen/tinkerglass-control.ts";

export * from "./gen/tinkerglass-control.ts";

export const FRAME_MAGIC = 0x54;          // 'T'
export const FRAME_VERSION = 1;
export const FRAME_HEADER = 8;
export const PAYLOAD_MAX = contract.limits.link_payload_max;
/** The protocol this client speaks: the schema's highest. It talks only to a server of the same
 *  one; goggles that answer with an older one need an update first (OutdatedGoggles). */
export const PROTOCOL = Math.max(...Object.values(Protocol)) as Protocol;
/** bytes per ReadFile/WriteFile piece (the server's limit) */
export const FILE_CHUNK = 12 * 1024;
/** WriteFile pieces in flight at once: the server takes them in order on its one stream, so a
 *  window only saves the round trips (measured: see docs/architecture.md, "Uploads"). */
export const WRITE_WINDOW = 8;

/** How long each request may take on the goggles (its name is in the error when it does not
 *  answer in time). The changes run tgd; a commit copies the whole bundle and syncs /vendor. */
export const TIMEOUTS = {
  read: 8_000, write: 10_000, start: 30_000, stop: 40_000, boot: 20_000, commit: 180_000,
  settle: 60_000, revert: 90_000, uninstall: 120_000, usb: 20_000,
} as const;

/** USB interface protocols of the tinkerglass interfaces (class ff, subclass 54). */
export const USB_CLASS = 0xff;
export const USB_SUBCLASS = 0x54;
export const USB_PROTOCOL = contract.usb.protocols;

/** An event of a subscribed topic; `closing` also when the link is lost. */
export type LinkEvent = NonNullable<Event["body"]>;

/** Settings as a record (key → value), the way hosts use them. */
export const settings = (values: Setting[]): Record<string, string> =>
  Object.fromEntries(values.filter((v) => v.key).map((v) => [v.key, v.value]));

type Replies = { [R in NonNullable<Response["body"]> as R["$case"]]: R["value"] };

/** The body of a response, if it is the expected one. */
function reply<C extends keyof Replies>(r: Response, c: C): Replies[C] | undefined {
  const b = r.body;
  return b?.$case === c ? (b.value as Replies[C]) : undefined;
}

// ---- framing -------------------------------------------------------------------------------

export function frame(payload: Uint8Array): Uint8Array {
  if (payload.length > PAYLOAD_MAX) throw new Error(`control message of ${payload.length} bytes is too large`);
  const out = new Uint8Array(FRAME_HEADER + payload.length);
  const dv = new DataView(out.buffer);
  out[0] = FRAME_MAGIC; out[1] = FRAME_VERSION;
  dv.setUint16(2, 0, true);
  dv.setUint32(4, payload.length, true);
  out.set(payload, FRAME_HEADER);
  return out;
}

/** Joins transfers into frames; drops what is not a frame (another version, unknown flags). */
export class FrameReader {
  private buf = new Uint8Array(0);
  push(chunk: Uint8Array): Uint8Array[] {
    const joined = new Uint8Array(this.buf.length + chunk.length);
    joined.set(this.buf); joined.set(chunk, this.buf.length);
    this.buf = joined;
    const out: Uint8Array[] = [];
    for (;;) {
      if (this.buf.length >= 1 && this.buf[0] !== FRAME_MAGIC) { this.buf = new Uint8Array(0); break; }
      if (this.buf.length < FRAME_HEADER) break;
      const dv = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
      const n = dv.getUint32(4, true);
      if (this.buf[1] !== FRAME_VERSION || dv.getUint16(2, true) !== 0 || n > PAYLOAD_MAX) { this.buf = new Uint8Array(0); break; }
      if (this.buf.length < FRAME_HEADER + n) break;
      out.push(this.buf.slice(FRAME_HEADER, FRAME_HEADER + n));
      this.buf = this.buf.slice(FRAME_HEADER + n);
    }
    return out;
  }
}

// ---- client --------------------------------------------------------------------------------

/** One transfer out, one transfer in (`recv` resolves with whatever the next transfer brought). */
export interface Pipe {
  send(data: Uint8Array): Promise<void>;
  recv(): Promise<Uint8Array>;
  close(): Promise<void>;
}

export class LinkError extends Error {
  readonly code?: Code;
  constructor(message: string, code?: Code) { super(message); this.code = code; }
}

/** A request did not get its answer in time; `request` names it. */
export class RequestTimeout extends LinkError {
  readonly request: string;
  constructor(request: string, ms: number) {
    super(`${request}: the goggles did not answer the request in time (${ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`})`);
    this.request = request;
  }
}

/** What a request that runs tgd reports while it runs: a line of tgd's log, and whether /vendor
 *  or the boot trigger is being written now (no power-off then). */
export type OnProgress = (step: string, writing: boolean) => void;

/** A control interface is claimed by another program (another tab, DJI Assistant, eyepiece-pc):
 *  a retry cannot help until it lets go, so hosts say so instead of falling back and forth. */
export class InterfaceBusy extends LinkError {}

/** The answer to a request that ends the session the USB link belongs to (Code.ENDING): tgd runs
 *  after it, the link closes on the way. */
export interface Done { message: string; ending: boolean }

/** The goggles run a tinkerglass whose control protocol is older than this client's: update
 *  them first (over ADB), the link is not used until then. */
export class OutdatedGoggles extends LinkError {
  readonly version: string;
  readonly protocol: number;
  constructor(w: Welcome) {
    super(`the goggles run tinkerglass ${w.version || "?"} (control protocol ${w.protocol}); this app needs protocol ${PROTOCOL}: update the goggles first`);
    this.version = w.version;
    this.protocol = w.protocol;
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  new Promise<T>((ok, fail) => {
    const t = setTimeout(() => fail(new RequestTimeout(what, ms)), ms);
    p.then((v) => { clearTimeout(t); ok(v); }, (e) => { clearTimeout(t); fail(e); });
  });

const send = (m: ClientMessage) => frame(ClientMessage.encode(m).finish());

export interface WriteRequest { path: string; offset?: number; data?: Uint8Array; last?: boolean; remove?: boolean }

export interface ShellSession {
  readonly session: number;
  write(data: Uint8Array | string): Promise<void>;
  resize(rows: number, cols: number): Promise<void>;
  close(): Promise<void>;
  readonly exited: Promise<number>;
}

const SHELL_INPUT_MAX = 4096;

export class ControlLink {
  private reader = new FrameReader();
  private queue: Uint8Array[] = [];
  private nextId = 1;
  private pending = new Map<number, { ok: (r: Response) => void; fail: (e: Error) => void }>();
  private listeners = new Set<(e: LinkEvent) => void>();
  private progress = new Map<number, OnProgress>();
  private shellExecOut = new Map<number, (data: Uint8Array) => void>();
  private shellPty = new Map<number, { data: (b: Uint8Array) => void; exit: (code: number) => void; fail: (e: Error) => void }>();
  private earlyShell = new Map<number, ShellData[]>();
  private pumping = false;
  private closed = false;
  /** set once the link failed (the goggles went away, or the session ended) */
  lost: Error | null = null;
  welcome?: Welcome;

  readonly pipe: Pipe;
  constructor(pipe: Pipe) { this.pipe = pipe; }

  /** Events of the subscribed topics, and a closing/lost notice; returns the unsubscribe. */
  onEvent(fn: (e: LinkEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** After Hello: one reader hands answers to their requests and events to the listeners. */
  private pump() {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        for (;;) {
          const m = (await this.next()).body;
          if (m?.$case === "response") {
            const done = this.pending.get(m.value.id);
            if (done) { this.pending.delete(m.value.id); done.ok(m.value); }
          } else if (m?.$case === "event" && m.value.body?.$case === "progress") {
            const p: Progress = m.value.body.value;
            this.progress.get(p.request)?.(p.step, p.writing);
          } else if (m?.$case === "event" && m.value.body?.$case === "shell") {
            const sh: ShellData = m.value.body.value;
            const execFn = this.shellExecOut.get(sh.id);
            const pty = this.shellPty.get(sh.id);
            if (execFn) {
              if (sh.data.length) execFn(sh.data);
            } else if (pty) {
              if (sh.data.length) pty.data(sh.data);
              if (sh.exited) { this.shellPty.delete(sh.id); pty.exit(sh.exitCode); }
            } else {
              // PTY output can arrive before ShellOpened is decoded: buffer briefly for openShell
              const buf = this.earlyShell.get(sh.id) ?? [];
              if (buf.length < 64) { buf.push(sh); this.earlyShell.set(sh.id, buf); }
            }
          } else if (m?.$case === "event" && m.value.body?.$case === "closing") {
            // the server ends (the session stops or restarts): the interface stays, but the next
            // server knows nothing of this client; reconnect
            throw new LinkError(m.value.body.value.reason || "the goggles closed the link");
          } else if (m?.$case === "event" && m.value.body) {
            for (const l of this.listeners) l(m.value.body);
          }
        }
      } catch (e) {
        this.lost = e instanceof Error ? e : new Error(String(e));
        // requests in flight can't be answered any more: fail them now, not at their timeout
        const gone = new LinkError(`the control link is gone: ${this.lost.message}`);
        for (const p of this.pending.values()) p.fail(gone);
        this.pending.clear();
        for (const s of this.shellPty.values()) s.fail(gone);
        this.shellPty.clear();
        this.earlyShell.clear();
        if (!this.closed) for (const l of this.listeners) l({ $case: "closing", value: { reason: this.lost.message } });
      }
    })();
  }

  private async next(): Promise<ServerMessage> {
    while (!this.queue.length) this.queue.push(...this.reader.push(await this.pipe.recv()));
    return ServerMessage.decode(this.queue.shift()!);
  }

  /** Hello → Welcome; afterwards a reader runs for answers and events. A goggle without a
   *  session does not answer: then this times out. The write is inside the timeout too: with the
   *  USB mode on but nothing serving the interface (mods stopped or uninstalled) the bulk write
   *  itself never completes. */
  async hello(role: Role, client: string, timeoutMs = 2000): Promise<Welcome> {
    let step = "write";
    const exchange = (async () => {
      await this.pipe.send(send({ body: { $case: "hello", value: { role, protocol: PROTOCOL, client } } }));
      step = "reply";
      for (;;) {                              // skip a reply that was queued for an earlier client
        const m = (await this.next()).body;
        if (m?.$case === "welcome") return m.value;
      }
    })();
    // say which step stalled: a write that never completes (the PC side: the driver, another
    // program touching the device) is not the same as a goggles side that does not reply
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cut = new Promise<never>((_, no) => { timer = setTimeout(() => no(new LinkError(step === "write"
      ? "the USB write to the control interface never completed: the mods are not running, or the USB connection is stuck (replug the goggles)"
      : "the goggles took the hello but did not answer on the control interface: are the tinkerglass mods running?")), timeoutMs); });
    try {
      this.welcome = await Promise.race([exchange, cut]);
    } finally {
      clearTimeout(timer);
    }
    if (this.welcome.protocol < PROTOCOL) throw new OutdatedGoggles(this.welcome);
    // a newer protocol's messages decode without error but may mean something else
    if (this.welcome.protocol > PROTOCOL)
      throw new LinkError(`the goggles run tinkerglass ${this.welcome.version || "?"} with control protocol ${this.welcome.protocol}; this app speaks ${PROTOCOL}: update the app`);
    this.pump();
    return this.welcome;
  }

  private async request(
    body: Request["body"],
    timeoutMs: number,
    what = body?.$case ?? "request",
    onProgress?: OnProgress,
    onShell?: (data: Uint8Array) => void,
  ): Promise<Response> {
    if (this.lost) throw new LinkError(`${what}: the control link is gone: ${this.lost.message}`);
    const id = this.nextId++;
    const wait = new Promise<Response>((ok, fail) => this.pending.set(id, { ok, fail }));
    wait.catch(() => {});
    if (onProgress) this.progress.set(id, onProgress);
    if (onShell) this.shellExecOut.set(id, onShell);
    const exchange = Promise.all([
      this.pipe.send(send({ body: { $case: "request", value: { id, body } } })),
      wait,
    ]).then(([, response]) => response);
    try {
      return await withTimeout(exchange, timeoutMs, what);
    } catch (e) {
      if (e instanceof LinkError && !(e instanceof RequestTimeout) && !e.message.startsWith(what)) throw new LinkError(`${what}: ${e.message}`, e.code);
      throw e;
    } finally {
      this.pending.delete(id);
      this.progress.delete(id);
      this.shellExecOut.delete(id);
    }
  }

  /** A request that must succeed. */
  private async ok(body: Request["body"], what: string, timeoutMs: number = TIMEOUTS.read, onProgress?: OnProgress): Promise<Response> {
    const r = await this.request(body, timeoutMs, what, onProgress);
    if (r.code !== Code.OK) throw new LinkError(r.message || `${what} failed (code ${r.code})`, r.code);
    return r;
  }

  /** A change that may end this link's session (Code.ENDING: answered, then done). */
  private async ending(body: Request["body"], what: string, timeoutMs: number, onProgress?: OnProgress): Promise<Done> {
    const r = await this.request(body, timeoutMs, what, onProgress);
    if (r.code !== Code.OK && r.code !== Code.ENDING) throw new LinkError(r.message || `${what} failed (code ${r.code})`, r.code);
    return { message: r.message, ending: r.code === Code.ENDING };
  }

  async subscribe(topics: Topic[]) {
    await this.pipe.send(send({ body: { $case: "subscribe", value: { topics } } }));
  }

  /** Every setting of a mod (or of every mod with settings), defaults filled in. */
  async getConfig(mod = ""): Promise<Config> {
    return reply(await this.ok({ $case: "getConfig", value: { mod } }, "reading the settings"), "config") ?? { mods: [] };
  }

  /** Change some settings of a mod (checked on the goggles); `apply` reloads the UI when one
   *  that is not live changed. */
  async setConfig(mod: string, values: Record<string, string>, apply: boolean): Promise<ConfigSet> {
    const list = Object.entries(values).map(([key, value]) => ({ key, value }));
    return reply(await this.ok({ $case: "setConfig", value: { mod, values: list, apply } }, "saving the settings"), "configSet")
      ?? { values: [], reloadNeeded: false, reloading: false };
  }

  /** One piece of a file (offset < 0: from the end). */
  async readFile(path: string, offset = 0, length = FILE_CHUNK): Promise<FileData> {
    return reply(await this.ok({ $case: "readFile", value: { path, offset, length } }, `reading ${path}`), "file")
      ?? { exists: false, size: 0, offset: 0, data: new Uint8Array() };
  }

  /** A whole file, piece by piece (null: there is none). /proc files report no size: read until
   *  a short piece. */
  async readWhole(path: string, max = 32 * 1024 * 1024): Promise<Uint8Array | null> {
    const parts: Uint8Array[] = [];
    let off = 0;
    for (;;) {
      const d = await this.readFile(path, off);
      if (!d.exists) return null;
      parts.push(d.data);
      off += d.data.length;
      if (!d.data.length || d.data.length < FILE_CHUNK || off >= d.size && d.size > 0 || off >= max) break;
    }
    const out = new Uint8Array(off);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  /** Write a whole file (next to it, renamed at the end: never half a file). Up to WRITE_WINDOW
   *  pieces are on their way at once; the first failure ends it. */
  async writeFile(path: string, data: Uint8Array, progress?: (done: number, total: number) => void) {
    const inFlight: Promise<unknown>[] = [];
    let off = 0, failed: unknown = null;
    do {
      const piece = data.subarray(off, off + FILE_CHUNK);
      const last = off + piece.length >= data.length;
      const end = off + piece.length;
      const p = this.ok({ $case: "writeFile", value: { path, offset: off, data: piece, last, remove: false } }, `writing ${path}`, TIMEOUTS.write)
        .then(() => progress?.(end, data.length), (e) => { failed ??= e; });
      inFlight.push(p);
      if (inFlight.length >= WRITE_WINDOW) await inFlight.shift();
      if (failed) break;
      off = end;
    } while (off < data.length);
    await Promise.all(inFlight);
    if (failed) throw failed;
  }

  async removeFile(path: string) {
    await this.ok({ $case: "writeFile", value: { path, offset: 0, data: new Uint8Array(), last: false, remove: true } }, `deleting ${path}`);
  }

  /** The goggles' mounted block devices and their space */
  async diskUsage(): Promise<Mount[]> {
    return reply(await this.ok({ $case: "diskUsage", value: {} }, "reading the disk usage"), "diskUsage")?.mounts ?? [];
  }

  /** What a mod's settings are (types, labels, choices, ranges, defaults), from the installed schema. */
  async getSchema(mod: string): Promise<ModSchema> {
    return reply(await this.ok({ $case: "getSchema", value: { mod } }, `reading the settings of ${mod}`), "schema") ?? { mod, name: mod, fields: [] };
  }

  /** Reload the goggles' UI with the mods (as a changed setting that is not live needs). */
  async reload() {
    await this.ok({ $case: "reload", value: {} }, "reload");
  }

  /** Reboot the goggles, or switch them off as the power button does. The session does it after
   *  this answer; the link closes on the way. */
  async power(off: boolean) {
    await this.ok({ $case: "power", value: { action: off ? PowerAction.OFF : PowerAction.REBOOT } }, off ? "the power-off" : "the reboot");
  }

  /** Start an app as a menu tap does; resolves with its pid once it reported ready. */
  async launch(l: Pick<Launch, "entry"> & Partial<Launch>): Promise<Launched & { code: Code }> {
    const value: Launch = { args: [], replace: false, readyTimeoutMs: 0, ...l };
    const r = await this.request({ $case: "launch", value }, value.readyTimeoutMs + 6000, `launch ${value.entry}`);
    if (r.code !== Code.OK && r.code !== Code.ALREADY_RUNNING) throw new LinkError(r.message || `launch failed (code ${r.code})`, r.code);
    return { pid: 0, ready: false, ...reply(r, "launch"), code: r.code };
  }

  // ---- changes: the server runs tgd for them ----

  /** Start the mods now, as at boot (the session's domain). */
  async start(onProgress?: OnProgress): Promise<string> {
    return (await this.ok({ $case: "start", value: {} }, "start", TIMEOUTS.start, onProgress)).message;
  }

  /** Stop the mods; the stock UI comes back. Over the USB link the link ends with it (ending). */
  stop(onProgress?: OnProgress): Promise<Done> {
    return this.ending({ $case: "stop", value: {} }, "stop", TIMEOUTS.stop, onProgress);
  }

  /** Start at power-on: on, off, never (never stops a running session). */
  setBoot(mode: BootMode, onProgress?: OnProgress): Promise<Done> {
    return this.ending({ $case: "boot", value: { mode } }, "boot start", TIMEOUTS.boot, onProgress);
  }

  /** A new, empty stage in the goggles' temp folder for an upload; its device path. */
  async newStage(): Promise<string> {
    const s = reply(await this.ok({ $case: "stage", value: {} }, "new stage"), "stage");
    if (!s?.path) throw new LinkError("new stage: no path in the answer");
    return s.path;
  }

  /** The stage's own tgd installs it (/vendor, or RAM). Code.FAILED with `committed` set: the
   *  version is published but a later step failed (settle or revert it with the receipt). */
  async commit(stage: string, ram: boolean, onProgress?: OnProgress): Promise<{ committed?: Committed; message: string; code: Code }> {
    const r = await this.request({ $case: "commit", value: { stage, ram } }, TIMEOUTS.commit, "commit", onProgress);
    return { committed: reply(r, "committed"), message: r.message, code: r.code };
  }

  async settle(dir: string, installId: string, arm: boolean, onProgress?: OnProgress): Promise<string> {
    return (await this.ok({ $case: "settle", value: { dir, installId, arm } }, "settle", TIMEOUTS.settle, onProgress)).message;
  }

  /** Back to `previous` after a failed update; `rolled` also when it failed half way. */
  async revert(dir: string, installId: string, previous: string, onProgress?: OnProgress): Promise<{ rolled?: Rolled; message: string; code: Code }> {
    const r = await this.request({ $case: "revert", value: { dir, installId, previous } }, TIMEOUTS.revert, "revert", onProgress);
    return { rolled: reply(r, "rolled"), message: r.message, code: r.code };
  }

  async rollback(onProgress?: OnProgress): Promise<{ rolled?: Rolled; message: string; code: Code }> {
    const r = await this.request({ $case: "rollback", value: {} }, TIMEOUTS.revert, "rollback", onProgress);
    return { rolled: reply(r, "rolled"), message: r.message, code: r.code };
  }

  /** Over the USB link with the mods running: answered with Code.ENDING, done after it. */
  async uninstall(purge: boolean, onProgress?: OnProgress): Promise<Done & { uninstalled?: Uninstalled }> {
    const r = await this.request({ $case: "uninstall", value: { purge } }, TIMEOUTS.uninstall, "uninstall", onProgress);
    if (r.code !== Code.OK && r.code !== Code.ENDING) throw new LinkError(r.message || `uninstall failed (code ${r.code})`, r.code);
    return { message: r.message, ending: r.code === Code.ENDING, uninstalled: reply(r, "uninstalled") };
  }

  leaveRam(onProgress?: OnProgress): Promise<Done> {
    return this.ending({ $case: "leaveRam", value: {} }, "leave the RAM try", TIMEOUTS.stop, onProgress);
  }

  /** The running session switches to the installed version (its tgd hands over when tgd changed). */
  async switchVersion(): Promise<void> {
    await this.ok({ $case: "switchVersion", value: {} }, "switch", TIMEOUTS.read);
  }

  /** The USB mode: read it, set it for boot start, or switch now (ADB drops ~3 s later). */
  async usb(action: UsbAction = UsbAction.UNSPECIFIED, onProgress?: OnProgress): Promise<UsbState & { message: string }> {
    const r = await this.ok({ $case: "usb", value: { action } }, "USB mode", TIMEOUTS.usb, onProgress);
    return { enabled: false, active: false, config: "", switching: false, ...reply(r, "usb"), message: r.message };
  }

  /** A line in the goggles' log from this host (installs, who did what). */
  async journal(text: string): Promise<void> {
    await this.ok({ $case: "journal", value: { text: text.replace(/[\r\n]/g, " ").slice(0, 299) } }, "journal");
  }

  /** Run a one-shot shell command (`sh -c`, stdout and stderr merged). Never throws on non-zero exit. */
  async shellExec(command: string, timeoutMs = 60_000): Promise<{ out: string; code: number }> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const r = await this.request(
      { $case: "shellExec", value: { command } },
      timeoutMs,
      "running a shell command",
      undefined,
      (d) => { chunks.push(d); total += d.length; },
    );
    if (r.code !== Code.OK) throw new LinkError(r.message || `running a shell command: code ${r.code}`, r.code);
    const all = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { all.set(c, at); at += c.length; }
    const exitCode = reply(r, "shellExit")?.exitCode ?? 0;
    return { out: new TextDecoder().decode(all), code: exitCode };
  }

  /** Open an interactive PTY shell on this link (at most one per interface). */
  async openShell(opts: {
    command?: string;
    rows?: number;
    cols?: number;
    term?: string;
    onData: (data: Uint8Array) => void;
  }): Promise<ShellSession> {
    const r = await this.ok(
      { $case: "shellOpen", value: { command: opts.command ?? "", rows: opts.rows ?? 24, cols: opts.cols ?? 80, term: opts.term ?? "xterm-256color" } },
      "opening a shell",
    );
    const session = reply(r, "shellOpened")?.session;
    if (!session) throw new LinkError("opening a shell: no session id");
    let resolveExit!: (code: number) => void;
    let rejectExit!: (e: Error) => void;
    const exited = new Promise<number>((ok, fail) => { resolveExit = ok; rejectExit = fail; });
    exited.catch(() => {});
    let done = false;
    const onExit = (code: number) => { if (!done) { done = true; resolveExit(code); } };
    const onFail = (e: Error) => { if (!done) { done = true; rejectExit(e); } };
    this.shellPty.set(session, { data: opts.onData, exit: onExit, fail: onFail });
    const early = this.earlyShell.get(session);
    if (early) {
      this.earlyShell.delete(session);
      for (const sh of early) {
        if (sh.data.length) opts.onData(sh.data);
        if (sh.exited) { this.shellPty.delete(session); onExit(sh.exitCode); }
      }
    }
    const enc = new TextEncoder();
    const link = this;
    return {
      session,
      exited,
      async write(data: Uint8Array | string) {
        const bytes = typeof data === "string" ? enc.encode(data) : data;
        for (let off = 0; off < bytes.length; off += SHELL_INPUT_MAX) {
          await link.ok({ $case: "shellInput", value: { session, data: bytes.subarray(off, off + SHELL_INPUT_MAX) } }, "writing to the shell");
        }
      },
      resize: async (rows: number, cols: number) => {
        await link.ok({ $case: "shellResize", value: { session, rows, cols } }, "resizing the shell");
      },
      close: async () => {
        link.shellPty.delete(session);
        onExit(0);
        if (!link.lost && !link.closed) {
          await link.ok({ $case: "shellClose", value: { session } }, "closing the shell").catch(() => {});
        }
      },
    };
  }

  async status(timeoutMs: number = TIMEOUTS.read): Promise<Status> {
    const r = await this.request({ $case: "status", value: {} }, timeoutMs, "status");
    const s = reply(r, "status");
    if (r.code !== Code.OK || !s) throw new LinkError(r.message || `status failed (code ${r.code})`, r.code);
    return s;
  }

  /** Let go of the interface; the reader's pending read ends without a "closing" event. */
  close() {
    this.closed = true;
    return this.pipe.close();
  }
}

// ---- WebUSB --------------------------------------------------------------------------------

export interface UsbInterface extends Pipe {
  readonly interfaceNumber: number;
  readonly packetSize: number;
}

/** Devices whose video interface a pipe of this page holds. A second claimInterface() of the
 *  same USBDevice succeeds without a claim of its own, so one mod's failed start would release
 *  another's interface (PC Display and Screen Cast share it). */
const videoHeld = new WeakSet<USBDevice>();

/** Chrome's refusal of any interface or device state change while another one is in flight — after
 *  this page's own release or close (the link and its ADB share one USBDevice), or another tab's —
 *  and a transfer its own close cancelled. Both clear within a moment and are not a program
 *  holding the interface. */
export const usbStateBusy = (e: unknown) => e instanceof Error &&
  (e.name === "InvalidStateError" || e.name === "AbortError" ||
    /operation that changes (the )?(interface|device) state|must be opened first|transfer was cancelled/i.test(e.message));

/** The wait for such a state change to settle, before a claim failure is taken as a refusal. */
const CLAIM_TRIES = 10;
const CLAIM_MS = 150;

/** Runs an interface state change, retrying while the refusal is another state change in flight. */
async function retried<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= CLAIM_TRIES || !usbStateBusy(e)) throw e;
      await new Promise((r) => setTimeout(r, CLAIM_MS));
    }
  }
}

/** Claim one tinkerglass interface (by class/subclass/protocol, never by number) of an open or
 *  closed device and make a pipe of its bulk pair. Other interfaces stay untouched (Chrome
 *  claims per interface, so the web app's ADB and another program's interfaces keep working). */
export async function openInterface(dev: USBDevice, protocol: number, what = "interface"): Promise<UsbInterface> {
  const video = protocol === USB_PROTOCOL.video;
  if (video && videoHeld.has(dev)) throw new LinkError(`The goggles' ${what} is in use in this page (PC Display or Screen Cast): stop that first`);
  if (video) videoHeld.add(dev);           // before the first await: two starts at once must not both pass
  try {
    return await claim(dev, protocol, what, () => { if (video) videoHeld.delete(dev); });
  } catch (e) {
    if (video) videoHeld.delete(dev);
    throw e;
  }
}

async function claim(dev: USBDevice, protocol: number, what: string, released: () => void): Promise<UsbInterface> {
  await retried(async () => {
    if (!dev.opened) await dev.open();
    if (!dev.configuration) await dev.selectConfiguration(1);
  });
  const iface = dev.configuration!.interfaces.find((i) => {
    const a = i.alternates[0];
    return a && a.interfaceClass === USB_CLASS && a.interfaceSubclass === USB_SUBCLASS && a.interfaceProtocol === protocol;
  });
  if (!iface) throw new LinkError(`the goggles have no tinkerglass ${what}: they are not in the tinkerglass USB mode (start the mods at power-on)`);
  const alt = iface.alternates[0];
  const epIn = alt.endpoints.find((e) => e.direction === "in" && e.type === "bulk");
  const epOut = alt.endpoints.find((e) => e.direction === "out" && e.type === "bulk");
  if (!epIn || !epOut) throw new LinkError(`the tinkerglass ${what} has no bulk endpoint pair`);
  try {
    // open/select again as well: another path of this page (its ADB) may have closed the device
    // between the lookup above and now
    await retried(async () => {
      if (!dev.opened) await dev.open();
      if (!dev.configuration) await dev.selectConfiguration(1);
      await dev.claimInterface(iface.interfaceNumber);
    });
  } catch (e) {
    // Chrome claims per interface: only a program that claims this very interface is meant.
    // Control 1 is eyepiece-pc's, the video interface the streamers'; DJI Assistant never
    // claims ours (it takes the device for its own interfaces).
    if (usbStateBusy(e)) throw new LinkError(`The goggles' ${what} could not be claimed: ${(e as Error).message}`);
    const holder = protocol === USB_PROTOCOL.control1 ? "eyepiece-pc streaming to the goggles"
      : protocol === USB_PROTOCOL.video ? "PC Display or Screen Cast streaming (this page or eyepiece-pc)"
      : "another tab or window with this app, or a tinkerglass command in a terminal";
    throw new InterfaceBusy(`The goggles' ${what} is in use by another program; stop it, then try again:\n` +
      `- ${holder}\n` +
      "- none of these: replug the goggles");
  }
  const packetSize = epOut.packetSize || 512;
  let closing: Promise<void> | undefined;
  return {
    interfaceNumber: iface.interfaceNumber,
    packetSize,
    async send(data: Uint8Array) {
      const r = await dev.transferOut(epOut.endpointNumber, data as Uint8Array<ArrayBuffer>);
      if (r.status !== "ok") throw new LinkError(`USB write: ${r.status}`);
      if (data.length % packetSize === 0) await dev.transferOut(epOut.endpointNumber, new Uint8Array(0));
    },
    async recv() {
      const r = await dev.transferIn(epIn.endpointNumber, 64 * 1024);
      if (r.status !== "ok") throw new LinkError(`USB read: ${r.status}`);
      return r.data ? new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength) : new Uint8Array(0);
    },
    close() {
      // one promise: a caller that closed the device first waits for this very release to settle
      return closing ??= (async () => {
        try { await dev.releaseInterface(iface.interfaceNumber); } catch { /* already gone */ }
        released();
      })();
    },
  };
}

/** How to connect: the control link on control 0 (the web app's) or 1, after Hello. */
export interface ConnectOpts {
  /** How long the Hello may take (the default 2 s; tests use less). */
  helloMs?: number;
  /** How long the interface close may take before the device is closed instead (1.5 s). */
  closeMs?: number;
}

export async function connectControl(dev: USBDevice, which: 0 | 1, role: Role, client: string, opts: ConnectOpts = {}): Promise<ControlLink> {
  const pipe = await openInterface(dev, which === 0 ? USB_PROTOCOL.control0 : USB_PROTOCOL.control1, `control ${which} interface`);
  const link = new ControlLink(pipe);
  try {
    await link.hello(role, client, opts.helloMs);
  } catch (e) {
    // A transfer that never completes (the server is gone) holds the close as well: do not wait
    // for it. Closing the device aborts the transfer and gives the interface back, or the next
    // attempt (the mods may start again in a moment) finds it claimed by this page. The release
    // that waited then settles before this returns, so nothing races the page's ADB reopen.
    const closed = await Promise.race([
      pipe.close().then(() => true, () => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), opts.closeMs ?? 1500)),
    ]);
    if (!closed) {
      await dev.close().catch(() => {});
      // the release that waited on the transfer settles now; give it that moment, but no longer
      await Promise.race([pipe.close().catch(() => {}), new Promise((r) => setTimeout(r, opts.closeMs ?? 1500))]);
    }
    throw e;
  }
  return link;
}
