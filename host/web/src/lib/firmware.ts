// The firmware warning: shown on every page while connected goggles run a firmware other than
// the tested one (untested, or not known at all), however the connection came about, or one
// whose kernel tinkerglass can't make permissive.
import type { FirmwareInfo } from "#core/contract.ts";

export interface FirmwareWarning {
  title: string;
  body: string;
}

export function firmwareWarning(fw: FirmwareInfo | null, connected: boolean, enforcing: string | null = null): FirmwareWarning | null {
  if (connected && enforcing) return { title: "SELinux stays enforcing", body: `${enforcing}.` };
  if (!connected || !fw || fw.status === "supported") return null;
  return {
    title: fw.version ? `Untested firmware ${fw.version}` : "Unknown firmware",
    body: fw.latest
      ? `tinkerglass is tested on firmware ${fw.latest} only. Mods may crash the goggles' menu (it comes back by itself) ` +
        `or not work at all. Updating the goggles to ${fw.latest} with DJI Fly is the safe choice.`
      : `tinkerglass has no tested firmware on ${fw.platform} yet. Mods may crash the goggles' menu (it comes back by itself) ` +
        `or not work at all.`,
  };
}
