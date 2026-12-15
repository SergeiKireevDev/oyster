<script>
  import ArtifactLoadState from "./ArtifactLoadState.svelte";

  let { src, label } = $props();
  /** @type {"loading" | "ready" | "error"} */
  let status = $state("loading");
  let attempt = $state(0);

  function retry() {
    status = "loading";
    attempt += 1;
  }
</script>

<ArtifactLoadState kind="audio" available={Boolean(src)} {status} onRetry={retry} />
{#if src}
  {#key attempt}
    <audio
      {src}
      controls
      preload="metadata"
      aria-label={label || "Pinned audio"}
      onloadedmetadata={() => status = "ready"}
      onerror={() => status = "error"}
    ></audio>
  {/key}
{/if}

<style>
  audio {
    width: min(32rem, 90%);
  }
</style>
