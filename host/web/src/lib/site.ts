// What this build of the site is, fixed at build time: where it comes from (CI sets the VITE_TG_*
// variables) and which mod bundle belongs to it (vite.config.ts hashes static/bundle/).
import type { Source } from "#core/bundle.ts";

/** package.json's version plus the build's suffix, as the mod bundle gets it (vite.config.ts) */
export const VERSION: string = import.meta.env.VITE_TG_VERSION;

/** "official" on the production site, "preview" on PR and main development builds. */
export const SOURCE: Source = import.meta.env.VITE_TG_SOURCE === "preview" ? "preview" : "official";
export const IS_DEV = SOURCE === "preview" && import.meta.env.VITE_TG_DEV === "1";
export const PREVIEW_PR: string | undefined = import.meta.env.VITE_TG_PR || undefined;
/** the pull request's title when the preview was built (shown in the preview banner) */
export const PREVIEW_TITLE: string | undefined = import.meta.env.VITE_TG_PR_TITLE?.trim() || undefined;
/** this site's source repository (CI sets it) */
export const SOURCE_URL: string | undefined = import.meta.env.VITE_TG_REPO || undefined;
/** the pull request a preview was built from */
export const PREVIEW_URL: string | undefined = PREVIEW_PR && SOURCE_URL ? `${SOURCE_URL}/pull/${PREVIEW_PR}` : undefined;

/** sha256 of the bundle this build was made with; null when it was built without one */
export const BUNDLE_SHA256: string | null = import.meta.env.VITE_TG_BUNDLE_SHA256 || null;
/** the mod bundle, relative to the base path (copied into static/ by `tg web` and CI); the hash
 *  in the query makes CDNs (Cloudflare) fetch the new bundle right after an update instead of
 *  serving the old cached zip, which then fails the sha256 check above. */
export const BUNDLE_PATH = `bundle/tinkerglass.zip${BUNDLE_SHA256 ? `?v=${BUNDLE_SHA256.slice(0, 16)}` : ""}`;

/** Tamair's unofficial N3 beta deployment (VITE_TG_UNOFFICIAL_BETA=1): never an official tinkerglass build. */
export const UNOFFICIAL_BETA = import.meta.env.VITE_TG_UNOFFICIAL_BETA === "1";
/** Mods preselected on the beta install screen (comma-separated ids, e.g. "analog"). */
export const BETA_MODS: string[] = String(import.meta.env.VITE_TG_BETA_MODS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
export const BETA_CORE_PR = "https://github.com/tinkerglass-org/tinkerglass/pull/228";
export const BETA_ANALOG_PR = "https://github.com/tinkerglass-org/tinkerglass-mod-analog/pull/28";

/** the project's main site, GitHub home and community chat (linked, never embedded: no third-party requests) */
export const SITE_URL = "https://tinkerglass.org";
export const REPO_URL = "https://github.com/tinkerglass-org/tinkerglass";
export const DISCORD_URL = "https://discord.gg/VDQUHDF6An";
