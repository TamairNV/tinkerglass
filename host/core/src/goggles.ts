// What the web app asks of the goggles in normal use (status, settings, files, logs, memory and
// storage), over either way there: the control link (control 0 of the tinkerglass USB mode; no
// ADB) or ADB (before an install, while the mods are stopped, and for `tg`). Installs, starting
// and stopping, start at power-on and the developer tools need ADB and do not go through here.
import { device as contract, devPath } from "./contract.ts";
import { shq, type Device } from "./device.ts";
import { getConfig, setConfig } from "./install.ts";
import { Capability, FILE_CHUNK, settings, type ControlLink } from "./link.ts";
import { parseMeminfo, readSystemInfo, storageDisks, type SystemInfo } from "./sysinfo.ts";
import { fromLink, log as tgdLog, status as tgdStatus, type TgdStatus } from "./tgd.ts";

export interface SetResult {
  /** every setting of the mod, as stored (checked against the schema, defaults filled in) */
  config: Record<string, string>;
  /** a changed setting is not live: the UI shows it after a reload */
  reload: boolean;
}

export interface Goggles {
  readonly via: "link" | "adb";
  /** tgd's status; null when tinkerglass is not installed */
  status(): Promise<TgdStatus | null>;
  /** every setting of a mod, defaults filled in */
  getConfig(mod: string): Promise<Record<string, string>>;
  /** change some settings; the goggles check them against the installed schema */
  setConfig(mod: string, values: Record<string, string>): Promise<SetResult>;
  /** a whole file, null when there is none */
  readFile(path: string): Promise<Uint8Array | null>;
  /** a whole file, replaced at once (never half written); not below /system or /vendor */
  writeFile(path: string, data: Uint8Array): Promise<void>;
  removeFile(path: string): Promise<void>;
  /** the last `lines` lines of a text file ("" when there is none) */
  tail(path: string, lines: number): Promise<string>;
  /** the last `lines` lines of tinkerglass' log */
  log(lines: number): Promise<string>;
  systemInfo(): Promise<SystemInfo>;
}

const LOG = `${contract.paths.log}/${contract.files.log}`;

/** The last `lines` lines of text (a power cut can leave NUL bytes in a log: dropped). */
function lastLines(text: string, lines: number): string {
  const all = text.replace(/\0/g, "").split("\n");
  if (all.at(-1) === "") all.pop();
  return all.slice(-lines).join("\n");
}

/** Over the control link: core.link answers, no ADB involved. */
export class LinkGoggles implements Goggles {
  readonly via = "link";
  readonly link: ControlLink;
  constructor(link: ControlLink) { this.link = link; }

  async status(): Promise<TgdStatus | null> {
    const s = await this.link.status();
    if (!s.tgdStatus) throw new Error("tgd did not report its status");
    const j = fromLink(s.tgdStatus);
    return j.installed ? j : null;
  }

  async getConfig(mod: string) {
    return settings((await this.link.getConfig(mod)).mods.find((m) => m.mod === mod)?.values ?? []);
  }

  async setConfig(mod: string, values: Record<string, string>): Promise<SetResult> {
    // apply: a setting that is not live reloads the UI right away, on the goggles' side
    const r = await this.link.setConfig(mod, values, true);
    return { config: { ...(await this.getConfig(mod)), ...settings(r.values) }, reload: r.reloadNeeded };
  }

  readFile(path: string) { return this.link.readWhole(path); }
  writeFile(path: string, data: Uint8Array) { return this.link.writeFile(path, data); }
  removeFile(path: string) { return this.link.removeFile(path); }

  /** reads backwards from the end, piece by piece, until there are enough lines */
  async tail(path: string, lines: number): Promise<string> {
    const last = await this.link.readFile(path, -FILE_CHUNK);
    if (!last.exists) return "";
    const parts = [last.data];
    let start = last.offset;
    const newlines = () => parts.reduce((n, p) => n + p.filter((b) => b === 10).length, 0);
    while (start > 0 && newlines() <= lines) {
      const off = Math.max(0, start - FILE_CHUNK);
      parts.unshift((await this.link.readFile(path, off, start - off)).data);
      start = off;
    }
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    return lastLines(new TextDecoder().decode(all), lines);
  }

  async log(lines: number): Promise<string> {
    // the log rotates into <log>.1: the older part first
    const cur = await this.tail(LOG, lines);
    const have = cur ? cur.split("\n").length : 0;
    const old = have < lines ? await this.tail(`${LOG}.1`, lines - have) : "";
    return [old, cur].filter(Boolean).join("\n");
  }

  async systemInfo(): Promise<SystemInfo> {
    const mem = await this.link.readWhole("/proc/meminfo", 64 * 1024);
    const mounts = this.link.can(Capability.FILES) ? await this.link.diskUsage() : [];
    const disks = mounts.map((m) => ({ device: m.device, mount: m.path, totalKb: m.totalKb, usedKb: m.usedKb, freeKb: m.availKb }));
    return { memory: parseMeminfo(mem ? new TextDecoder().decode(mem) : ""), disks: storageDisks(disks) };
  }
}

/** Over ADB: a root shell and adb sync. */
export class AdbGoggles implements Goggles {
  readonly via = "adb";
  readonly dev: Device;
  constructor(dev: Device) { this.dev = dev; }

  status() { return tgdStatus(this.dev); }
  getConfig(mod: string) { return getConfig(this.dev, mod); }
  setConfig(mod: string, values: Record<string, string>) { return setConfig(this.dev, mod, values); }

  async readFile(path: string): Promise<Uint8Array | null> {
    if ((await this.dev.sh(`[ -e ${shq(path)} ]`)).code !== 0) return null;
    return this.dev.pull(path);
  }

  async writeFile(path: string, data: Uint8Array) {
    if (/^\/(system|vendor)(\/|$)/.test(path)) throw new Error(`${path}: /system and /vendor change only through an install`);
    await this.dev.sh(`mkdir -p ${shq(path.replace(/\/[^/]*$/, "") || "/")}`);
    await this.dev.push(`${path}.part`, data, 0o644);
    const r = await this.dev.sh(`mv -f ${shq(`${path}.part`)} ${shq(path)}`);
    if (r.code !== 0) throw new Error(`cannot write ${path}: ${r.out.trim()}`);
  }

  async removeFile(path: string) {
    await this.dev.sh(`rm -f ${shq(path)}`);
  }

  async tail(path: string, lines: number) {
    return lastLines((await this.dev.sh(`tail -n ${lines} ${shq(path)} 2>/dev/null`)).out, lines);
  }

  log(lines: number) { return tgdLog(this.dev, lines); }
  systemInfo() { return readSystemInfo(this.dev); }
}

/** A mod's data file on the goggles (data/<mod>/<file>). */
export const dataPath = (mod: string, file: string) => devPath("data", `${mod.replace(/^core\./, "")}/${file}`);
