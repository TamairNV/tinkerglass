<script lang="ts">
  import { palette as contract } from "#core/contract.ts";
  import type { ConfigValue, Manifest } from "#core/mod/manifest.ts";

  let { manifest, values = {} }: {
    manifest: Manifest;
    values?: Record<string, ConfigValue>;
  } = $props();
  const { roles, palettes, builtin, select } = contract;
  const colorsOf = (name: string): number[] => (palettes as Record<string, string[]>)[name]?.map(Number) ?? colorsOf(builtin);
  const swatches = ["accent", "card", "card_edge", "selection", "text"];
  const hex = (colors: number[], role: string) =>
    `#${(colors[roles.indexOf(role)] & 0xffffff).toString(16).padStart(6, "0")}`;
  const rgbPattern = /^#[\da-f]{6}$/i;
  // roles keep the built-in palette's opacity; a value that is not #RRGGBB (an older schema) keeps its color
  const custom = $derived(colorsOf(builtin).map((argb, i) => {
    const value = String(values[roles[i]] ?? manifest.config?.[roles[i]]?.default);
    return rgbPattern.test(value) ? (argb & 0xff000000) | Number.parseInt(value.slice(1), 16) : argb;
  }));
  const name = $derived(String(values[select.key] ?? manifest.config?.[select.key]?.default));
  const colors = $derived(name === select.custom ? custom : colorsOf(name === select.none ? builtin : name));
</script>

<section class="stack" aria-label="Theme preview">
  <article class="scheme" data-theme={name}
    style:--card={hex(colors, "card")} style:--edge={hex(colors, "card_edge")}
    style:--rail={hex(colors, "rail")} style:--selection={hex(colors, "selection")}
    style:--text={hex(colors, "text")} style:--muted={hex(colors, "muted")}
    style:--accent={hex(colors, "accent")} style:--ink={hex(colors, "accent_ink")}>
    <div class="mini" aria-hidden="true">
      <div class="rail"><span class="active">Home</span><span>Settings</span></div>
      <div class="pane"><strong>tinkerglass</strong><span class="selected">Theme</span><span>Menu preview</span></div>
    </div>
    <div class="name"><strong>{name}</strong>
      {#if name === manifest.config?.[select.key]?.default}<span class="small muted">Default</span>{/if}
    </div>
    <div class="swatches">
      {#each swatches as role (role)}
        <span class="swatch" style:background={hex(colors, role)}
          title="{role.replaceAll("_", " ")}: {hex(colors, role)}"></span>
      {/each}
    </div>
    {#if name === select.none}<span class="small muted">Original console; DJI unchanged.</span>{/if}
  </article>
  <p class="small muted">Choose Theme below. Settings auto-save and are shared with the goggles' Settings / Themes page. Choose Custom to edit individual colors here. Changes apply live, without restarting the UI.</p>
</section>

<style>
  .scheme { display: grid; align-content: start; gap: 8px; min-width: 0; }
  .mini { display: grid; grid-template-columns: 35% 1fr; min-height: 120px; overflow: hidden; border: 1px solid var(--edge); border-radius: 12px; background: var(--card); color: var(--text); font-size: 12px; }
  .rail, .pane { display: flex; flex-direction: column; gap: 8px; padding: 10px 8px; min-width: 0; }
  .rail { background: var(--rail); color: var(--muted); }
  .rail span, .selected { padding: 5px; border-radius: 5px; }
  .active { background: var(--accent); color: var(--ink); }
  .selected { background: var(--selection); border: 1px solid var(--accent); }
  .name { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .swatches { display: flex; gap: 5px; }
  .swatch { width: 22px; height: 22px; border: 1px solid var(--line); border-radius: 50%; }
</style>
