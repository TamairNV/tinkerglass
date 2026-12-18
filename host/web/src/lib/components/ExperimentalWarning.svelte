<script lang="ts">
  import Icon from "./Icon.svelte";
  import { UNOFFICIAL_BETA } from "#web/site.ts";
</script>

<div class="note warn" data-testid="experimental-warning">
  <Icon name="alert" />
  {#if UNOFFICIAL_BETA}
    <strong>Unofficial heavy beta.</strong>
    <span>
      This is <b>not an official tinkerglass release</b> and is not endorsed by the tinkerglass project. It is a test
      build of the Goggles N3 port (firmware 01.00.0900 only) with the Analog FPV mod. Expect breakage; use
      <a href="https://tinkerglass.org">tinkerglass.org</a> for stable Goggles 3. Installing changes files on your
      goggles; you use it at your own risk.
    </span>
  {:else}
    <strong>Experimental software.</strong>
    <span>
      tinkerglass is early and not made or supported by DJI. It has been tested with firmware 01.00.1600
      only. Installing it can have unexpected effects on your goggles, and you use it at your own risk. Repeated crashes
      or an unhealthy start fall back to the stock menu, and stock system files are never changed.
    </span>
  {/if}
</div>
