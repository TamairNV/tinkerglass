// The firmware warning: shown on every page while connected goggles run a firmware other than
// the tested one (untested, or not known at all), however the connection came about.
import type { FirmwareInfo } from "#core/contract.ts";

export interface FirmwareWarning {
  title: string;
  body: string;
}

export function firmwareWarning(fw: FirmwareInfo | null, connected: boolean): FirmwareWarning | null {
  if (!connected || !fw || fw.status === "supported") return null;
  return {
    title: fw.version ? `Untested firmware ${fw.version}` : "Unknown firmware",
    body: `tinkerglass is tested on firmware ${fw.latest} only. Mods may crash the goggles' menu (it comes back by itself) ` +
      `or not work at all. Updating the goggles to ${fw.latest} with DJI Fly is the safe choice.`,
  };
}
