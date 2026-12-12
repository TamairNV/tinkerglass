// tg web — the one command to try a branch: bundle the working tree (or this
// commit's CI bundle when there is no NDK) into the site and start it.
// --build writes the static site instead (what CI deploys).
// --pr=<n> serves the site CI built for a pull request, unchanged, on a
// localhost port of its own (WebUSB grants and the stored ADB key are per
// origin, so a PR never shares them with your own dev server).
// The app talks to the public mod proxy unless --local-proxy starts one with
// the dev server (host/cli/src/proxy-dev.ts).
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import proxyContract from "../../../contract/mod-proxy.json" with { type: "json" };
import { build, findNdk } from "./build.ts";
import { headCiBundle } from "./ci.ts";
import { proxyOptions } from "./proxy-options.ts";
import { ROOT, register, type Args } from "./registry.ts";

const WEB = join(ROOT, "host/web");

/** Download an artifact of the newest successful CI run of a PR into a temp dir. */
function prArtifact(pr: string, name: string, repo: string[]): { dir: string; sha: string } {
  const sha = execFileSync("gh", ["pr", "view", pr, ...repo, "--json", "headRefOid", "-q", ".headRefOid"]).toString().trim();
  const runs = JSON.parse(execFileSync("gh", ["run", "list", ...repo, "--commit", sha, "--workflow", "ci.yml",
    "--json", "databaseId,conclusion,event"]).toString()) as { databaseId: number; conclusion: string; event: string }[];
  // the pull_request run labels its site as a preview ("Try" first, journal says which PR)
  const ok = runs.filter((r) => r.conclusion === "success");
  const run = ok.find((r) => r.event === "pull_request") ?? ok[0];
  if (!run) throw new Error(`no successful CI run for PR #${pr} (${sha.slice(0, 8)}) yet`);
  const dir = mkdtempSync(join(tmpdir(), `tg-pr${pr}-`));
  execFileSync("gh", ["run", "download", String(run.databaseId), ...repo, "-n", name, "-D", dir]);
  return { dir, sha };
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".zip": "application/zip", ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

/** Minimal static server for a prerendered SvelteKit site (dir/index.html, dir/app/index.html, …). */
function serveStatic(dir: string, port: number): Promise<number> {
  const root = normalize(dir + sep);
  const server = createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? "/").split("?")[0]);
    let p = normalize(join(root, url));
    if (!p.startsWith(root)) { res.writeHead(403).end(); return; }
    if (existsSync(p) && statSync(p).isDirectory()) p = join(p, "index.html");
    if (!existsSync(p) && existsSync(`${p}.html`)) p = `${p}.html`;
    if (!existsSync(p)) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "content-type": TYPES[extname(p)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(p));
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1");
    process.on("SIGINT", () => { server.close(); resolve(0); });
  });
}

/** Point the app at the public mod proxy (or VITE_TG_MOD_PROXY), or with --local-proxy at one the dev server starts. */
export function setProxyEnv(a: Args, env: NodeJS.ProcessEnv) {
  const given = ["proxy-port", "proxy-dir", "proxy-config"].find((k) => a.flags.has(k));
  if (!a.flags.has("local-proxy")) {
    if (given) throw new Error(`--${given} needs --local-proxy`);
    delete env.TG_MOD_PROXY_LOCAL;
    env.VITE_TG_MOD_PROXY ||= proxyContract.public_url;
    return;
  }
  if (a.flags.has("build") || a.flags.has("pr")) throw new Error("--local-proxy runs with the dev server, not with --build or --pr");
  const o = proxyOptions(a);
  env.TG_MOD_PROXY_LOCAL = "1";
  env.TG_MOD_PROXY_PORT = String(o.port);
  if (o.dir) env.TG_MOD_PROXY_DIR = o.dir;
  if (o.configFile) env.TG_MOD_PROXY_CONFIG = o.configFile;
}

register("web", {
  summary: "start the web app with this tree's mods (--build: static site; --pr=<n>: a pull request's CI site, local); the app uses the public mod proxy, or with --local-proxy one the dev server runs",
  usage: "tg web [--bundle=zip] [--build] [--base=/path] [--experimental] [--pr=<n> [--repo=owner/name]] [--local-proxy [--proxy-port=8787] [--proxy-dir=<dir>] [--proxy-config=<file>]]",
  run: async (a, out) => {
    const env = { ...process.env };
    setProxyEnv(a, env);
    const pr = typeof a.flags.get("pr") === "string" ? String(a.flags.get("pr")) : "";
    if (pr) {
      if (!/^\d+$/.test(pr)) throw new Error("usage: tg web --pr=<number>");
      const repo = typeof a.flags.get("repo") === "string" ? ["-R", String(a.flags.get("repo"))] : [];
      out(`downloading the site CI built for PR #${pr}…`);
      const { dir, sha } = prArtifact(pr, "site", repo);
      const port = 20000 + (Number(pr) % 10000);
      out(`PR #${pr} (${sha.slice(0, 8)}) at http://localhost:${port}/app/ — its own origin; Ctrl-C to stop`,
        { ok: true, url: `http://localhost:${port}/app/`, sha });
      try { return await serveStatic(dir, port); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    let zip = typeof a.flags.get("bundle") === "string" ? String(a.flags.get("bundle")) : "";
    if (!zip) {
      if (findNdk()) {
        out("building the mods…");
        const experimental = a.flags.has("experimental");
        zip = join(ROOT, (await build(ROOT, { experimental, log: a.json ? undefined : (s) => out(`  ${s}`) })).zip);
      } else {
        out("no Android NDK: using the CI bundle of this commit…");
        zip = headCiBundle(ROOT).zip;
      }
    }
    mkdirSync(join(WEB, "static/bundle"), { recursive: true });
    copyFileSync(zip, join(WEB, "static/bundle/tinkerglass.zip"));

    if (typeof a.flags.get("base") === "string") env.TG_BASE = String(a.flags.get("base"));
    if (typeof a.flags.get("source-pr") === "string") { env.VITE_TG_SOURCE = "preview"; env.VITE_TG_PR = String(a.flags.get("source-pr")); }
    // vite's own entry through this Node (node_modules/.bin/vite is a shell script, vite.cmd on Windows)
    const vite = [join(ROOT, "node_modules/vite/bin/vite.js")];
    if (a.flags.has("build")) {
      rmSync(join(WEB, "build"), { recursive: true, force: true });
      execFileSync(process.execPath, [...vite, "build"], { cwd: WEB, env, stdio: a.json ? "ignore" : "inherit" });
      out("static site in host/web/build", { ok: true, dir: "host/web/build" });
      return 0;
    }
    out("starting http://localhost:5173/app/ (WebUSB works on localhost); Ctrl-C to stop");
    const p = spawn(process.execPath, [...vite, "dev", "--open", "/app/"], { cwd: WEB, env, stdio: "inherit" });
    return await new Promise<number>((res) => p.on("exit", (code) => res(code ?? 0)));
  },
});
