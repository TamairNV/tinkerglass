<script lang="ts">
  // The goggles run a tinkerglass whose control protocol is older than this app's: nothing else
  // is offered until it is updated (over ADB, which every version keeps on).
  import { app } from "#web/app.svelte.ts";
  import Icon from "./Icon.svelte";

  const update = () => app.install(app.update?.selection ?? app.selection(), { ram: false });
</script>

<div class="note warn">
  <Icon name="alert" />
  <strong>Update the goggles first</strong>
  <span>They run tinkerglass {app.outdated?.version || app.status?.version || ""}, which this app can't manage any more. The update
    installs {app.bundle?.meta.version ?? "the current version"} with the same mods; your settings{app.bootState === "on" ? " and start at power-on" : ""} stay as they are.</span>
  <div><button class="primary" onclick={update} disabled={!!app.busy || !app.bundle}><Icon name="download" size={18} /> Update</button></div>
</div>
