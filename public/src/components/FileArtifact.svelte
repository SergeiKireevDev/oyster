<script>
  import HtmlArtifact from "./HtmlArtifact.svelte";
  import PdfArtifact from "./PdfArtifact.svelte";

  /**
   * The preview of a pinned file that is neither a picture, a video nor
   * Markdown: an HTML page in its sandbox, a PDF drawn page by page, or a
   * note that this kind of file has no preview.
   *
   * @type {{ kind?: "html" | "pdf" | ""; htmlSource?: string; mediaSource?: string; label?: string }}
   */
  let { kind = "", htmlSource = "", mediaSource = "", label = "" } = $props();
</script>

{#if kind === "html"}
  <HtmlArtifact src={htmlSource} {label} />
{:else if kind === "pdf"}
  <PdfArtifact src={mediaSource} {label} />
{:else}
  <p class="pinned-widget-unavailable" role="status">A preview is not available for this artifact.</p>
{/if}

<style>
  .pinned-widget-unavailable {
    max-width: min(34ch, calc(100% - 32px));
    margin: 16px;
    padding: 12px 14px;
    border: 1px dashed var(--border);
    border-radius: 10px;
    background: color-mix(in srgb, var(--panel) 88%, transparent);
    color: var(--muted);
    line-height: 1.45;
    text-align: center;
  }
</style>
