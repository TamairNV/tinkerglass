// Old natartos installs (upstream or the zuim fork): found and removed through core.link, so
// tinkerglass can take over (device/runtime/tgd/legacy.c does both). natartos has no init script,
// so it only runs when a tool started it from a shell; its files alone are inactive. A real
// install removes them (the stage's tgd, under /vendor's lock); a RAM try leaves them alone.
//
// Only natartos' own files are removed; the precompiled_sepolicy backup is NOT copied back
// (natartos never changed that file, and rewriting a boot-critical file is the risky part).
// Leftovers in /data (its state files, and the temp files and pushed bridge of natartos-era PC
// streaming in /data/local/tmp) go with every real install, also when /vendor/natartos is gone.
import type { LinkGoggles } from "./goggles.ts";

export interface LegacyInstall {
  present: boolean;
  running: boolean;
  version: string | null;
  /** natartos-era files in /data (state, temp files, a pushed bridge) */
  leftovers: boolean;
}

export async function detectLegacy(g: LinkGoggles): Promise<LegacyInstall> {
  const l = await g.link.legacy();
  return { present: l.present, running: l.running, version: l.version || null, leftovers: l.leftovers };
}
