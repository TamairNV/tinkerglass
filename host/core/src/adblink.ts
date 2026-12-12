// The control protocol over ADB: the host runs its own bundle's core.link on the goggles
// (`tinkerglass_link --stdio`, in the temp folder) and speaks the same frames on its stdin and
// stdout as on the USB mode's control interfaces. The server is always the host's version, so
// there is no protocol to match; it works with nothing installed, a broken install or an older one.
import type { Bundle } from "./bundle.ts";
import { device } from "./contract.ts";
import { shOk, shq, type Device } from "./device.ts";
import { ControlLink, type Role } from "./link.ts";

/** The server program of a bundle and its sha256 (from the bundle's file list). */
export interface Server { data: Uint8Array; sha256: string }

export function serverOf(bundle: Bundle): Server {
  const path = device.files.link;
  const entry = [...bundle.meta.runtime.files, ...bundle.meta.mods.flatMap((m) => m.files)].find((f) => f.path === path);
  const data = bundle.files.get(path);
  if (!entry || !data) throw new Error(`the bundle ${bundle.meta.version} has no ${path}`);
  return { data, sha256: entry.sha256 };
}

/** Where a server lives on the goggles: one folder per build, so hosts of other versions keep theirs. */
export const serverPath = (sha256: string) => `${device.paths.tmp}/host-${sha256.slice(0, 16)}/tinkerglass_link`;

/** Push the server unless this build is there intact (under another name first, so an upload that
 *  was cut off is never run), start it and say hello. The server empties the temp folder of an
 *  earlier boot when it starts (tgc_tmp_dir), keeping itself: so nothing else of ours is written
 *  there before it runs. */
export async function connectAdb(dev: Device, server: Server, role: Role, client: string): Promise<ControlLink> {
  if (!dev.exec) throw new Error(`${dev.label}: cannot run a program with pipes`);
  const bin = serverPath(server.sha256);
  // checked, not just found: a damaged copy (a full disk, someone's test) would fail every read
  // until the next boot empties the folder
  const have = (await dev.sh(`[ -x ${shq(bin)} ] && sha256sum ${shq(bin)}`)).out.trim().split(/\s+/)[0];
  if (have !== server.sha256) {
    const part = `${bin}.${[...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    await dev.push(part, server.data, 0o755);
    await shOk(dev, `mv -f ${shq(part)} ${shq(bin)}`);
  }
  const pipe = await dev.exec(`${shq(bin)} --stdio`);
  const link = new ControlLink(pipe);
  try {
    await link.hello(role, client, 10_000);
  } catch (e) {
    await pipe.close().catch(() => {});
    throw e;
  }
  return link;
}
