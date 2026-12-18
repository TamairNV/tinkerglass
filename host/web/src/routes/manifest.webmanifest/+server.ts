// The web app manifest (lib/pwa.ts), prerendered to <base>/manifest.webmanifest.
import { webManifest } from "#web/pwa.ts";
import { IS_DEV, PREVIEW_PR, SOURCE, UNOFFICIAL_BETA } from "#web/site.ts";

export const prerender = true;

export const GET = () =>
  new Response(JSON.stringify(webManifest({ preview: SOURCE === "preview", pr: PREVIEW_PR, dev: IS_DEV, beta: UNOFFICIAL_BETA }), null, 2), {
    headers: { "content-type": "application/manifest+json" },
  });
