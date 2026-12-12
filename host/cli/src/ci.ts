// The bundle CI built for a commit (gh), for whatever needs the goggles' code without an NDK:
// tg web, --pr, and the server of tg's reads.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Download the "bundle" artifact of the successful CI run for a commit (into a temp dir). */
export function ciBundle(sha: string, repo: string[] = []): string {
  const runs = JSON.parse(execFileSync("gh", ["run", "list", ...repo, "--commit", sha, "--workflow", "ci.yml",
    "--json", "databaseId,conclusion"]).toString()) as { databaseId: number; conclusion: string }[];
  const run = runs.find((r) => r.conclusion === "success");
  if (!run) throw new Error(`no successful CI run for ${sha.slice(0, 8)} (pushed? CI done?)`);
  const dir = mkdtempSync(join(tmpdir(), "tg-ci-"));
  execFileSync("gh", ["run", "download", String(run.databaseId), ...repo, "-n", "bundle", "-D", dir]);
  const zip = readdirSync(dir).find((f) => f.endsWith(".zip"));
  if (!zip) throw new Error("the CI run has no bundle artifact");
  return join(dir, zip);
}

/** The CI bundle of the tree's HEAD, downloaded once per commit into `<out>/cache/ci` (only the
 *  latest commit's is kept). */
export function headCiBundle(root: string, out = join(root, "out")): { zip: string; sha: string } {
  const sha = execFileSync("git", ["-C", root, "rev-parse", "HEAD"]).toString().trim();
  const dir = join(out, "cache/ci"), zip = join(dir, `${sha}.zip`);
  if (existsSync(zip)) return { zip, sha };
  const got = ciBundle(sha);
  try {
    mkdirSync(dir, { recursive: true });
    for (const f of readdirSync(dir)) rmSync(join(dir, f), { force: true });
    copyFileSync(got, `${zip}.${process.pid}.tmp`);
    renameSync(`${zip}.${process.pid}.tmp`, zip);
  } finally {
    rmSync(join(got, ".."), { recursive: true, force: true });
  }
  return { zip, sha };
}
