<script>
  import ImageArtifact from "./ImageArtifact.svelte";
  import SvgArtifact from "./SvgArtifact.svelte";
  import AudioArtifact from "./AudioArtifact.svelte";
  import VideoArtifact from "./VideoArtifact.svelte";

  let { widget, source } = $props();
</script>

{#if widget.kind === "image" && widget.mimeType === "image/svg+xml"}
  <SvgArtifact src={source} alt={widget.label} />
{:else if widget.kind === "image"}
  <ImageArtifact src={source} alt={widget.label} />
{:else if widget.kind === "audio"}
  <AudioArtifact src={source} label={widget.label} />
{:else if widget.kind === "video"}
  <VideoArtifact src={source} label={widget.label} autoplay={true} />
{/if}
