// DUML framing and the ADB-enable packets (pure, no I/O). Ported from toolya's
// Rust core; the CRC tables are generated (CRC-8/MAXIM, CRC-16/KERMIT shape
// with DJI's seeds) and checked against the original test vectors.
import { detectPlatform, firmware, type AdbBlackboxConfig } from "./contract.ts";

const T8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8c : c >>> 1;
    t[i] = c;
  }
  return t;
})();

const T16 = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x8408 : c >>> 1;
    t[i] = c;
  }
  return t;
})();

export const HOST = 0x2a;
export const WMS = 0x1b;
export const CMDSET_WMS = 0x07;

export function crc8(data: Uint8Array): number {
  let c = 0x77;
  for (const b of data) c = T8[(c ^ b) & 0xff];
  return c;
}

export function crc16(data: Uint8Array): number {
  let c = 0x3692;
  for (const b of data) c = (T16[(c ^ b) & 0xff] ^ (c >>> 8)) & 0xffff;
  return c;
}

/** Wrap a body: 0x55, len, ver/flags, crc8(header), body, crc16 (LE). */
export function frame(body: Uint8Array | number[]): Uint8Array {
  const n = body.length + 6;
  const out = new Uint8Array(n);
  out[0] = 0x55;
  out[1] = n & 0xff;
  out[2] = ((n >> 8) & 3) | 4;
  out[3] = crc8(out.subarray(0, 3));
  out.set(body, 4);
  const c = crc16(out.subarray(0, n - 2));
  out[n - 2] = c & 0xff;
  out[n - 1] = c >> 8;
  return out;
}

export function makePkt(dst: number, cmdSet: number, cmdId: number, payload: number[], ack: number, seq: number): Uint8Array {
  return frame([HOST, dst, seq & 0xff, (seq >> 8) & 0xff, ack, cmdSet, cmdId, ...payload]);
}

const defaultBlackbox: AdbBlackboxConfig = firmware.platforms.zv300.adb_blackbox;

/** True when the DUML handshake <device id="…"> names a Goggles N3 (zv300). */
export function isN3Device(device?: string): boolean {
  return detectPlatform(device) === "zv300";
}

/** Encode the N3 dji_blackbox 19/31 payload: 01 02 00 <len> "foo;<cmd>" 00.
 *  Rejects NUL, UTF-8 byte lengths over the 1-byte cap (254), and commands outside the allowlist. */
export function blackboxCommandPayload(cmd: string, cfg: AdbBlackboxConfig = defaultBlackbox): Uint8Array {
  if (cmd.includes("\0")) throw new RangeError("blackbox command must not contain NUL");
  const client = new TextEncoder().encode(cfg.command_prefix + cmd);
  if (client.length > cfg.max_client_bytes)
    throw new RangeError(`blackbox client string exceeds ${cfg.max_client_bytes} bytes (${client.length})`);
  if (!cfg.allowed_commands.includes(cmd))
    throw new Error(`blackbox command not allowed: ${cmd}`);
  const out = new Uint8Array(cfg.payload_prefix.length + 1 + client.length + 1);
  out.set(cfg.payload_prefix, 0);
  out[cfg.payload_prefix.length] = client.length;
  out.set(client, cfg.payload_prefix.length + 1);
  out[out.length - 1] = 0x00;
  return out;
}

/** Build the N3 dji_blackbox 19/31 DUML frame (sender 0x0a -> 0x5d, type 0x40; 0x2a times out). */
export function blackboxCommandFrame(
  cmd?: string,
  seq?: number,
  cfg: AdbBlackboxConfig = defaultBlackbox,
): Uint8Array {
  const command = cmd ?? cfg.adb_command;
  const sequence = seq ?? cfg.seq;
  const payload = blackboxCommandPayload(command, cfg);
  return frame([cfg.sender, cfg.target, sequence & 0xff, (sequence >> 8) & 0xff, cfg.cmd_type, cfg.cmd_set, cfg.cmd_id, ...payload]);
}

export interface DumlPort { iface: number; epOut: number; epIn: number }

// iface 4 (endpoints 0x04/0x85) answers DUML on real units; iface 1 is a fallback
export const DUML_PORTS: DumlPort[] = [{ iface: 4, epOut: 4, epIn: 5 }, { iface: 1, epOut: 1, epIn: 1 }];

export interface EnablePlan {
  handshake: Uint8Array[];
  initCount: number;
  enable: Uint8Array;
  candidates: Uint8Array[];      // only sent when scanning is allowed
  expect: string;
  ports: DumlPort[];
}

export function enablePlan(cmdId: number, scanIds: number[]): EnablePlan {
  const init = [
    [0x2a, 0x1f, 0x10, 0x27, 0x40, 0x00, 0x01],
    [0x2a, 0x5c, 0x11, 0x27, 0x40, 0x00, 0x51, 0x04],
    [0x2a, 0x9c, 0x12, 0x27, 0x42, 0x00, 0x32, 0x00],
    [0x2a, 0x9c, 0x13, 0x27, 0x42, 0x00, 0x32, 0x31, 0x31, 0x00, 0x00, 0x00],
  ];
  const handshake = init.map((b) => frame(b));
  for (let i = 0; i < 24; i++)
    handshake.push(frame([0x2a, 0xbc, 0x14 + i, 0x27, 0x40, 0x00, 0x4f, 0x01, 0x00, i, 0x00, 0x00, 0xe8, 0x03, 0x00, 0x00]));
  return {
    handshake,
    initCount: init.length,
    enable: makePkt(WMS, CMDSET_WMS, cmdId, [0x01], 0x40, 0x2711),
    candidates: scanIds.filter((c) => c !== cmdId).map((c, i) => makePkt(WMS, CMDSET_WMS, c, [0x01], 0x40, 0x2712 + i)),
    expect: "</dji>",
    ports: DUML_PORTS,
  };
}

/** Concatenate DUML payloads of a raw byte stream (frames may split the XML).
 *  A frame is 4 header bytes, 7 routing bytes (sender, receiver, seq, ack,
 *  cmd_set, cmd_id), the payload and a CRC16; only payloads are kept. */
export function reassemble(blob: Uint8Array): string {
  let out = "";
  let i = 0;
  while (i + 4 <= blob.length) {
    if (blob[i] !== 0x55) { i++; continue; }
    const len = blob[i + 1] | ((blob[i + 2] & 0x03) << 8);
    if (len < 6 || i + len > blob.length) { i++; continue; }
    if (len < 13) { i += len; continue; }
    for (let j = i + 11; j < i + len - 2; j++) out += blob[j] >= 0x20 && blob[j] < 0x7f ? String.fromCharCode(blob[j]) : " ";
    i += len;
  }
  return out;
}

function attr(s: string, key: string): string | undefined {
  const i = s.indexOf(key);
  if (i < 0) return undefined;
  const rest = s.slice(i + key.length);
  const end = rest.indexOf('"');
  return end < 0 ? undefined : rest.slice(0, end).trim() || undefined;
}

/** Device id and formal firmware version from the handshake answer. */
export function parseHandshake(blob: Uint8Array): { device?: string; firmware?: string; ok: boolean } {
  const latin = Array.from(blob, (b) => String.fromCharCode(b)).join("");
  for (const src of [reassemble(blob), latin]) {
    const device = attr(src, 'id="');
    const firmware = attr(src, 'formal="') ?? attr(src, 'version="');
    if (device || firmware) return { device, firmware, ok: latin.includes("</dji>") || src.includes("</dji>") };
  }
  return { ok: latin.includes("</dji>") };
}

/** A DUML frame cut from a byte stream: the routing fields and the payload. */
export interface DumlFrame { sender: number; target: number; seq: number; type: number; cmdSet: number; cmdId: number; payload: Uint8Array }

/**
 * Cut the whole, CRC-checked frames off the front of `buf`. Bytes before a frame start and frames
 * with a bad CRC are dropped; `rest` is an incomplete frame at the end, to prepend to the next read.
 */
export function takeFrames(buf: Uint8Array): { frames: DumlFrame[]; rest: Uint8Array } {
  const frames: DumlFrame[] = [];
  let i = 0;
  while (i < buf.length) {
    if (buf[i] !== 0x55) { i++; continue; }
    if (i + 4 > buf.length) break;
    const len = buf[i + 1] | ((buf[i + 2] & 0x03) << 8);
    if (len < 13 || crc8(buf.subarray(i, i + 3)) !== buf[i + 3]) { i++; continue; }
    if (i + len > buf.length) break;
    const f = buf.subarray(i, i + len);
    if (crc16(f.subarray(0, len - 2)) !== (f[len - 2] | (f[len - 1] << 8))) { i++; continue; }
    frames.push({
      sender: f[4], target: f[5], seq: f[6] | (f[7] << 8), type: f[8], cmdSet: f[9], cmdId: f[10],
      payload: f.slice(11, len - 2),
    });
    i += len;
  }
  return { frames, rest: buf.slice(i) };
}

/** The status byte of dji_blackbox's answer to our 19/31 frame `seq`, or null when `f` is not it.
 *  0x00 ok, 0xe8 grep found nothing (the shell still ran), 0xd7 busy, 0xe0 no handler. */
export function blackboxReplyStatus(f: DumlFrame, seq: number, cfg: AdbBlackboxConfig = defaultBlackbox): number | null {
  if (f.sender !== cfg.target || f.target !== cfg.sender || f.cmdSet !== cfg.cmd_set || f.cmdId !== cfg.cmd_id) return null;
  if (f.seq !== (seq & 0xffff) || !f.payload.length) return null;
  return f.payload[0];
}
