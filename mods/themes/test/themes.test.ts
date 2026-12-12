import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { hostC, ccSanitized } from "../../../host/testing.ts";
import { tmpDir } from "../../../host/leftovers.ts";
import { compile } from "svelte/compiler";
import { render } from "svelte/server";
import { needsReload, parseConfig, settingShown, validateManifest } from "../../../host/core/src/mod/manifest.ts";
import { defaultSelection, settingsText } from "../../../host/core/src/plan.ts";
import { device, palette } from "../../../host/core/src/contract.ts";

const argb = (name: string) => (palette.palettes as Record<string, string[]>)[name].map(Number);
const rgb = (color: number) => `#${(color & 0xffffff).toString(16).padStart(6, "0")}`;
const selections = [palette.select.none, ...Object.keys(palette.palettes), palette.select.custom];

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const manifest = validateManifest(JSON.parse(readFileSync(join(HERE, "../mod.json"), "utf8")));

hostC.test("stock hooks preserve alpha, protected colors, external images and failed loads", () => {
  const tmp = tmpDir("theme-");
  try {
    const bin = join(tmp, "driver");
    ccSanitized(bin, join(HERE, "driver.c"), [
      "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-I", join(ROOT, "device/sdk"),
      ...(process.platform === "linux" ? ["-ldl"] : []),
    ]);
    assert.equal(execFileSync(bin, { encoding: "utf8" }).trim(), "theme hooks passed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("normal installations leave both UIs as they are until a palette is chosen", () => {
  const mod = { manifest, files: [] };
  assert.deepEqual(defaultSelection({
    source: "local", files: new Map(),
    meta: { schema: 2, name: "tinkerglass", version: "0.3.0", sdk: device.sdk,
      runtime: { files: [] }, mods: [mod] },
  }), ["themes"]);
  assert.equal(parseConfig(manifest, "").palette, palette.select.none);
  assert.equal(needsReload(manifest, ["palette"]), false);
  assert.deepEqual(manifest.config!.palette.options, selections);
  assert.match(settingsText([mod]),
    /^enum\tthemes\tpalette\tOriginal\tTheme\tOriginal\|Tinkerglass\|Ember\|Ocean\|Violet\|Joshua\|Neon\|Custom$/m);
  assert.match(settingsText([mod]), /^mod\tthemes\tThemes$/m);
  assert.match(settingsText([mod]), /^live\tthemes\tpalette$/m);
  assert.equal(palette.select.mod, manifest.id);
  assert.equal(palette.select.key, "palette");
  const config = manifest.config!;
  assert.deepEqual(Object.keys(config), ["palette", ...palette.roles]);
  for (const [i, role] of palette.roles.entries()) {
    assert.equal(config[role].default, rgb(argb(palette.builtin)[i]), `${role}: the Custom colors start as the built-in palette`);
    assert.equal(config[role].type, "color");
    assert.match(settingsText([mod]), new RegExp(`^color\\tthemes\\t${role}\\t${config[role].default}\\t`, "m"));
    assert.equal(needsReload(manifest, [role]), false);
    for (const name of selections)
      assert.equal(settingShown(config, config[role], { palette: name }), name === palette.select.custom, `${role}: ${name}`);
  }
});

const luminance = (argb: number) => [16, 8, 0].map((s) => {
  const v = ((argb >>> s) & 255) / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: number, b: number) =>
  (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);

test("each named palette keeps body text and selected controls readable", () => {
  for (const name of Object.keys(palette.palettes)) {
    const colors = argb(name);
    assert.equal(colors.length, palette.roles.length, name);
    const at = (role: string) => colors[palette.roles.indexOf(role)];
    for (const fg of ["text", "muted"])
      for (const bg of ["card", "rail", "tile", "selection", "chip"])
        assert.ok(contrast(at(fg), at(bg)) >= 4.5, `${name}: ${fg} on ${bg}`);
    assert.ok(contrast(at("accent"), at("accent_ink")) >= 4.5, name);
  }
});

test("web preview shows only the active theme with its real panel, border and accent colors", async () => {
  const source = join(HERE, "../web/Panel.svelte");
  const tmp = mkdtempSync(join(HERE, "../.panel-test-"));
  try {
    const compiled = join(tmp, "Panel.js");
    writeFileSync(compiled, compile(readFileSync(source, "utf8"), { filename: source, generate: "server" }).js.code);
    const { default: Panel } = await import(pathToFileURL(compiled).href);
    const preview = (values?: Record<string, string>) => {
      const html = render(Panel, { props: { manifest, values } }).body;
      const cards = [...html.matchAll(/<article\b[^>]*data-theme="([^"]+)"[\s\S]*?<\/article>/g)];
      assert.equal(cards.length, 1);
      return { html, card: cards[0][0], name: cards[0][1] };
    };
    const shows = (card: string, colors: number[]) => {
      for (const [css, role] of [["card", "card"], ["edge", "card_edge"], ["accent", "accent"], ["ink", "accent_ink"]])
        assert.match(card, new RegExp(`--${css}:\\s*${rgb(colors[palette.roles.indexOf(role)])}`));
    };
    assert.equal(preview().name, "Original");
    assert.match(preview().card, /Default/);
    assert.match(preview().html, /Settings auto-save/);
    assert.doesNotMatch(preview().html, /type="color"/, "the settings form below renders the pickers");
    for (const name of selections) {
      const { card, name: shown } = preview({ palette: name });
      assert.equal(shown, name);
      shows(card, argb(["Original", "Custom"].includes(name) ? palette.builtin : name));
    }
    const custom = preview({ ...parseConfig(manifest, ""), palette: "Custom", card: "#123456", accent: "#abcdef" });
    assert.match(custom.card, /data-theme="Custom"[^>]*--card:\s*#123456[^>]*--accent:\s*#abcdef/);
    const invalid = preview({ ...parseConfig(manifest, ""), palette: "Custom", card: "#123456789" });
    assert.match(invalid.card, /--card:\s*#0b1315/, "a value that is not #RRGGBB keeps the built-in color");
    shows(preview({ palette: "Gone" }).card, argb(palette.builtin));   // an unknown name does not throw
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
