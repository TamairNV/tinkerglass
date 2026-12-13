// CLI control link over USB (control 0 only, leaving control 1 for PC apps like eyepiece-pc).
// Uses koffi + WinUSB on Windows (per-interface, avoiding libusb's whole-device open) and
// node-usb's WebUSB layer on Linux/macOS. Any failure returns null so the caller falls back to ADB.
import { device } from "../../core/src/contract.ts";
import { ControlLink, Role, USB_PROTOCOL, connectControl } from "../../core/src/link.ts";
import { LinkGoggles } from "../../core/src/goggles.ts";
import { openWindowsControlPipe } from "./winusb-pipe.ts";

const HELLO_CLOSE_MS = 1500;

/** Open the goggles' control 0 interface over USB and complete Hello. Returns null when the goggles
 *  are absent, not in tinkerglass USB mode, control 0 is held by another program, or the protocol
 *  version does not match (caller falls back to ADB with its own server). */
export async function connectCliUsb(client: string): Promise<ControlLink | null> {
  if (process.platform === "win32") {
    const pipe = await openWindowsControlPipe(USB_PROTOCOL.control0).catch(() => null);
    if (!pipe) return null;
    const link = new ControlLink(pipe);
    try {
      await link.hello(Role.CLI, client);
      return link;
    } catch {
      await Promise.race([pipe.close().catch(() => {}), new Promise((r) => setTimeout(r, HELLO_CLOSE_MS))]);
      return null;
    }
  }

  let WebUSB: new (opts: { allowAllDevices: boolean }) => { getDevices(): Promise<USBDevice[]> };
  try {
    ({ WebUSB } = await import("usb") as typeof import("usb"));
  } catch {
    return null;
  }
  const webusb = new WebUSB({ allowAllDevices: true });
  let dev: USBDevice | undefined;
  try {
    dev = (await webusb.getDevices()).find((d) => d.vendorId === device.usb.vid && d.productId === device.usb.pid);
  } catch {
    return null;
  }
  if (!dev) return null;
  try {
    return await connectControl(dev, 0, Role.CLI, client);
  } catch {
    try { if (dev.opened) await dev.close(); } catch { /* ignore */ }
    return null;
  }
}

export interface FallbackDeps {
  tryUsb: () => Promise<LinkGoggles | null>;
  connectAdb: () => Promise<LinkGoggles>;
  forceAdb?: boolean;
  /** Brief retries for USB after a session switch / handover on the same USB interface. */
  usbRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Connect via USB control 0 when allowed, falling back to ADB (same rule as the web app).
 *  Returns the link and a `reconnect` function that follows the same rule. */
export async function openCliGoggles(deps: FallbackDeps): Promise<{ g: LinkGoggles; reconnect: () => Promise<LinkGoggles> }> {
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const openOnce = async (retries: number): Promise<LinkGoggles> => {
    if (!deps.forceAdb) {
      for (let i = 0; i <= retries; i++) {
        const usb = await deps.tryUsb();
        if (usb) return usb;
        if (i < retries) await sleep(1000);
      }
    }
    return deps.connectAdb();
  };
  const g = await openOnce(0);
  const reconnect = () => openOnce(g.via === "usb" ? (deps.usbRetries ?? 3) : 0);
  return { g, reconnect };
}
