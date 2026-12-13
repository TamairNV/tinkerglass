// Which way to the goggles after the control link dropped or stopped answering (no operation
// running: an operation reconnects itself). The rule: ADB with the page's own server, as after a
// failed connect, when the goggles have a granted ADB interface; else wait for the link (the
// mods restarting). Back on the link once the mods run again (app.svelte.ts, backToLink).
export type AfterLoss = "adb" | "link" | "none";

export function transportAfterLoss(o: { adbGranted: boolean; disconnected: boolean }): AfterLoss {
  if (o.disconnected) return "none";
  return o.adbGranted ? "adb" : "link";
}

/** Back from ADB to the link: the tinkerglass USB mode with the mods running, and nothing that
 *  keeps ADB (goggles that speak an older protocol). */
export const linkCanTakeOver = (o: { running: boolean; usbActive: boolean; outdated: boolean }) =>
  o.running && o.usbActive && !o.outdated;
