<script lang="ts">
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { app } from "#web/app.svelte.ts";
  import ErrorNote from "#web/components/ErrorNote.svelte";
  import FirmwareDialog from "#web/components/FirmwareDialog.svelte";
  import Install from "#web/components/Install.svelte";
  import MarketplaceInstall from "#web/components/MarketplaceInstall.svelte";
  import { UNOFFICIAL_BETA } from "#web/site.ts";

  const blockedPress = (e: PointerEvent) => {
    if (app.busy && e.target instanceof Element && e.target.closest("button:disabled, input:disabled")) app.nudges++;
  };

  $effect(() => {
    if (app.screen !== "install" && app.screen !== "marketplace") {
      void goto(resolve("/app"), { replaceState: true });
    }
  });
</script>

<svelte:head><title>{UNOFFICIAL_BETA ? "tinkerglass N3 beta (unofficial) — install mods" : "tinkerglass — install mods"}</title></svelte:head>

<svelte:document onpointerdowncapture={blockedPress} />

<section class="wrap stack page">
  {#if app.error && app.screen !== "marketplace"}
    <ErrorNote text={app.error} ondismiss={() => { app.error = null; }} />
  {/if}

  {#if app.screen === "marketplace"}
    <MarketplaceInstall />
  {:else if app.screen === "install"}
    <Install />
  {/if}
</section>

{#if app.fwQuestion}<FirmwareDialog />{/if}

<style>
  .page { padding-block: 28px 40px; }
</style>
