// DUML framing and the ADB-enable packets (pure, no I/O). Ported from toolya's
// Rust core; the CRC tables are generated (CRC-8/MAXIM, CRC-16/KERMIT shape
// with DJI's seeds) and checked against the original test vectors.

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
