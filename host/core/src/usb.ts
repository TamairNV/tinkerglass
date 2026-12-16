/// <reference types="w3c-web-usb" />
// Enable root ADB over USB with DJI's own DUML command (ported from toolya's
// WebUSB client). Works with navigator.usb in the browser and with the `usb`
// package's WebUSB implementation in Node. Sends the firmware's known cmd_id
// only; the 0x60–0x6F scan of unknown commands needs allowScan (Developer mode).
import { detectPlatform, device as contract, firmwareInfo, type AdbBlackboxConfig, type FirmwareInfo } from "./contract.ts";
import { blackboxCommandFrame, blackboxReplyStatus, DUML_PORTS, enablePlan, parseHandshake, takeFrames, type DumlPort } from "./duml.ts";
import type { BlackboxSend } from "./elevate.ts";
import { sleep } from "./device.ts";

export interface EnableResult {
  alreadyEnabled: boolean;
  firmware: FirmwareInfo;
  deviceName?: string | null;
  cmdId?: number;
}

export interface EnableOpts {
  log: (s: string) => void;
  /** Pick the device (default: requestDevice with DJI's vendor id). */
  pick?: () => Promise<USBDevice>;
  /** Called after the handshake; return false to stop before enabling. */
  confirmFirmware: (fw: FirmwareInfo) => Promise<boolean>;
  allowScan?: boolean;
  /** Override platform detection (default: detectPlatform(hs.device) ?? contract.platform). */
  platform?: string | ((hs: { device?: string; firmware?: string }) => string | null | undefined);
}

export class UsbClaimError extends Error {
  readonly reason?: string;
  constructor(reason?: string) {
    super(`could not claim the goggles' DUML USB interface${reason ? ` (${reason})` : ""} — on Windows Interface 4 needs WinUSB (Zadig), on Linux check the udev rule for 2ca3, or close other programs using the goggles`);
    this.name = "UsbClaimError";
    this.reason = reason;
  }
}

type Pipe = { iface: number; epOut: number; epIn: number };

export function adbInterfacePresent(d: USBDevice): boolean {
  for (const intf of d.configuration?.interfaces ?? [])
    for (const alt of intf.alternates)
      if (alt.interfaceClass === 0xff && alt.interfaceSubclass === 0x42 && alt.interfaceProtocol === 0x01) return true;
  return false;
}

/** The DUML pipes to try. A port's interface number comes first, with the endpoints that interface
 * actually has: the endpoint numbers depend on the USB mode (stock: 0x04/0x85 on interface 4;
 * tinkerglass mode: 0x05/0x85). Then the port's endpoint numbers wherever they are. */
export function resolvePipes(d: USBDevice, ports: DumlPort[]): Pipe[] {
  const pipes: Pipe[] = [];
  const add = (p: Pipe) => { if (!pipes.some((q) => q.iface === p.iface)) pipes.push(p); };
  const bulk = (alt: USBAlternateInterface, dir: USBDirection) => alt.endpoints.find((e) => e.direction === dir && e.type === "bulk")?.endpointNumber;
  for (const p of ports) {
    const intf = d.configuration?.interfaces.find((i) => i.interfaceNumber === p.iface);
    const alt = intf?.alternates[0];
    const o = alt && bulk(alt, "out"), i = alt && bulk(alt, "in");
    if (alt?.interfaceClass === 0xff && o !== undefined && i !== undefined) { add({ iface: p.iface, epOut: o, epIn: i }); continue; }
    let found: Pipe | undefined;
    outer: for (const x of d.configuration?.interfaces ?? [])
      for (const a of x.alternates) {
        const outs = a.endpoints.filter((e) => e.direction === "out").map((e) => e.endpointNumber);
        const ins = a.endpoints.filter((e) => e.direction === "in").map((e) => e.endpointNumber);
        if (outs.includes(p.epOut) && ins.includes(p.epIn)) { found = { iface: x.interfaceNumber, epOut: p.epOut, epIn: p.epIn }; break outer; }
      }
    add(found ?? { iface: p.iface, epOut: p.epOut, epIn: p.epIn });
  }
  return pipes;
}

async function handshake(d: USBDevice, pipe: Pipe, packets: Uint8Array[], initCount: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let done = false;
  let reading = true;
  const seen = () => new TextDecoder("latin1").decode(concat(chunks)).includes("</dji>");
  const reader = (async () => {
    while (reading) {
      try {
        const r = await d.transferIn(pipe.epIn, 1024);
        if (r.data?.byteLength) {
          chunks.push(new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength)));
          if (seen()) { done = true; reading = false; }
        }
      } catch { break; }
    }
  })();
  for (let i = 0; i < packets.length && !done; i++) {
    try { await d.transferOut(pipe.epOut, packets[i] as BufferSource); } catch { break; }
    await sleep(i < initCount ? 50 : 60);
  }
  for (let i = 0; i < 20 && !done; i++) await sleep(50);
  reading = false;
  void reader;
  return concat(chunks);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Send packets until the device disconnects (= switched to ADB). */
async function sendUntilGone(usb: USB, d: USBDevice, pipe: Pipe, pkts: Uint8Array[], waitMs: number): Promise<number | null> {
  let gone = false;
  const onDisc = (e: USBConnectionEvent) => { if (e.device === d) gone = true; };
  usb.addEventListener("disconnect", onDisc);
  try {
    await sleep(200);
    for (const pkt of pkts) {
      try { await d.transferOut(pipe.epOut, pkt as BufferSource); } catch { return pkt[10]; }
      const end = Date.now() + (pkts.length === 1 ? waitMs : 200);
      while (!gone && Date.now() < end) await sleep(100);
      if (gone) return pkt[10];
    }
    return null;
  } finally {
    usb.removeEventListener("disconnect", onDisc);
  }
}

export async function enableAdb(usb: USB, opts: EnableOpts): Promise<EnableResult> {
  const { log } = opts;
  const d = opts.pick ? await opts.pick() : await usb.requestDevice({ filters: [{ vendorId: contract.usb.vid }] });
  log(`opening ${d.productName || "goggles"}…`);
  await d.open();
  if (d.configuration === null) await d.selectConfiguration(1);
  if (adbInterfacePresent(d)) {
    try { await d.close(); } catch { /* ignore */ }
    log("ADB is already enabled");
    return { alreadyEnabled: true, firmware: firmwareInfo(null), deviceName: d.productName };
  }

  const probe = enablePlan(0, []);
  let live: Pipe | undefined;
  let fwVersion: string | undefined;
  let hsDevice: string | undefined;
  let claimed = 0;
  let claimErr: string | undefined;
  for (const pipe of resolvePipes(d, probe.ports)) {
    try { await d.claimInterface(pipe.iface); } catch (e) {
      claimErr ??= e instanceof Error ? e.message : String(e);
      continue;
    }
    claimed++;
    log("handshake…");
    const hs = parseHandshake(await handshake(d, pipe, probe.handshake, probe.initCount));
    fwVersion ??= hs.firmware;
    hsDevice ??= hs.device;
    if (hs.ok) { live = pipe; break; }
    try { await d.releaseInterface(pipe.iface); } catch { /* ignore */ }
  }
  if (!live) {
    try { await d.close(); } catch { /* ignore */ }
    if (claimed === 0) throw new UsbClaimError(claimErr);
    throw new Error("the goggles did not answer on any DUML interface — check the cable and that they are switched on");
  }
  const override = typeof opts.platform === "function"
    ? opts.platform({ device: hsDevice, firmware: fwVersion })
    : opts.platform;
  const platform = override ?? detectPlatform(hsDevice) ?? contract.platform;
  const fw = firmwareInfo(fwVersion ?? null, platform);
  log(`firmware ${fw.version ?? "unknown"} on ${fw.platform} (${fw.status})`);
  if (!(await opts.confirmFirmware(fw))) {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error("stopped before enabling ADB");
  }

  let cmdId: number | null;
  if (fw.adbBlackbox) {
    const bb = fw.adbBlackbox;
    const pkt = blackboxCommandFrame(bb.adb_command, bb.seq, bb);
    log(`enabling ADB (blackbox 0x${bb.cmd_set.toString(16)}/0x${bb.cmd_id.toString(16)})…`);
    cmdId = await sendUntilGone(usb, d, live, [pkt], 5000);
  } else if (fw.adbCmdId !== null) {
    const plan = enablePlan(fw.adbCmdId, opts.allowScan ? fw.scanCmdIds : []);
    log(`enabling ADB (cmd_id 0x${fw.adbCmdId.toString(16)})…`);
    cmdId = await sendUntilGone(usb, d, live, [plan.enable], 5000);
    if (cmdId === null && opts.allowScan && plan.candidates.length) {
      log("no switch; scanning other cmd_ids (Developer mode)…");
      cmdId = await sendUntilGone(usb, d, live, plan.candidates, 0);
    }
  } else {
    try { await d.close(); } catch { /* ignore */ }
    throw new Error(`enabling ADB over DUML is not supported on ${fw.platform}`);
  }
  try { await d.close(); } catch { /* re-enumerating */ }
  if (cmdId === null) throw new Error("the goggles did not switch to ADB");
  log(`ADB enabled (cmd_id 0x${cmdId.toString(16)}); the goggles reconnect in about 5 s`);
  return { alreadyEnabled: false, firmware: fw, deviceName: d.productName, cmdId };
}

/**
 * A sender for dji_blackbox commands on goggles that are already in ADB mode (elevate.ts). It claims
 * the DUML interface beside the ADB one on the same USBDevice (ya-webadb claims only its own), keeps
 * one reader on it and matches each answer by sequence number. `replyMs` is how long to wait for an
 * answer before the send resolves with null.
 */
export function blackboxSender(d: USBDevice, cfg: AdbBlackboxConfig, replyMs = 2000): BlackboxSend {
  let pipe: Pipe | null = null;
  let seq = cfg.seq;
  let buf: Uint8Array = new Uint8Array(0);
  const waiting = new Map<number, (status: number) => void>();

  const read = async (p: Pipe) => {
    for (;;) {
      let r: USBInTransferResult;
      try { r = await d.transferIn(p.epIn, 1024); } catch { pipe = null; return; }
      if (!r.data?.byteLength) continue;
      const chunk = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      const { frames, rest } = takeFrames(concat([buf, chunk]));
      buf = rest;
      for (const f of frames)
        for (const [s, done] of waiting) {
          const st = blackboxReplyStatus(f, s, cfg);
          if (st !== null) { waiting.delete(s); done(st); }
        }
    }
  };

  const claim = async (): Promise<Pipe> => {
    if (!d.opened) await d.open();
    let why: string | undefined;
    for (const p of resolvePipes(d, DUML_PORTS)) {
      try { await d.claimInterface(p.iface); } catch (e) { why ??= e instanceof Error ? e.message : String(e); continue; }
      void read(p);
      return p;
    }
    throw new UsbClaimError(why);
  };

  return async (cmd: string) => {
    pipe ??= await claim();
    seq = (seq + 1) & 0xffff;
    const mine = seq;
    const answered = new Promise<number | null>((resolve) => {
      waiting.set(mine, resolve);
      setTimeout(() => { if (waiting.delete(mine)) resolve(null); }, replyMs);
    });
    try {
      await d.transferOut(pipe.epOut, blackboxCommandFrame(cmd, mine, cfg) as BufferSource);
    } catch (e) {
      waiting.delete(mine);
      pipe = null;
      throw e;
    }
    return answered;
  };
}
