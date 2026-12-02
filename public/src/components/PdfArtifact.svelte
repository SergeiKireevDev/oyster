<script>
  import ArtifactLoadState from "./ArtifactLoadState.svelte";
  import { createPdfStore } from "../lib/pdfDocument.js";
  import { pdfPage } from "../lib/pdfPageAction.js";

  const ZOOM_STEP = 1.25;
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 4;

  /** @type {{ src?: string; label?: string }} */
  let { src = "", label = "PDF file" } = $props();

  let attempt = $state(0);
  // Zoom 1 fits a page to the width of the viewer.
  let zoom = $state(1);
  let stageWidth = $state(0);

  // Subscribing opens the file and unsubscribing closes it; each attempt is a store of its own.
  let pdfStores = $derived(new Map([[attempt, createPdfStore(src)]]));
  let pdfStore = $derived(pdfStores.get(attempt));
  let status = $derived($pdfStore.status);
  let pdf = $derived($pdfStore.pdf);

  let accessibleLabel = $derived(String(label || "").trim() || "PDF file");
  let pageNumbers = $derived(pdf ? Array.from({ length: pdf.pageCount }, (_, index) => index + 1) : []);
  let pageWidth = $derived(Math.max(0, stageWidth) * zoom);
  let summary = $derived(pdf ? `PDF · ${pdf.pageCount} page${pdf.pageCount === 1 ? "" : "s"}` : "PDF");
  let zoomPercent = $derived(Math.round(zoom * 100));

  function retry() {
    attempt += 1;
  }

  const zoomBy = (factor) => { zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom * factor)); };
  const zoomIn = () => zoomBy(ZOOM_STEP);
  const zoomOut = () => zoomBy(1 / ZOOM_STEP);
  const fitWidth = () => { zoom = 1; };
</script>

<section class="pinned-pdf-viewer" aria-label={`PDF viewer: ${accessibleLabel}`} aria-busy={Boolean(src) && status === "loading"}>
  <div class="pinned-media-toolbar">
    <span>{summary}</span>
    <div class="pinned-media-zoom" role="group" aria-label="Zoom">
      <button type="button" class="chip" aria-label="Zoom out" disabled={!pdf || zoom <= ZOOM_MIN} onclick={zoomOut}>−</button>
      <span class="pinned-media-zoom-level">{zoomPercent}%</span>
      <button type="button" class="chip" aria-label="Zoom in" disabled={!pdf || zoom >= ZOOM_MAX} onclick={zoomIn}>+</button>
      <button type="button" class="chip" disabled={!pdf || zoom === 1} onclick={fitWidth}>Fit width</button>
    </div>
  </div>

  <ArtifactLoadState kind="pdf" available={Boolean(src)} {status} onRetry={retry} />
  <div class="pinned-pdf-stage" bind:clientWidth={stageWidth}>
    {#if pdf}
      <div class="pinned-pdf-pages" style:width={`${pageWidth}px`}>
        {#each pageNumbers as number (number)}
          <canvas
            class="pinned-pdf-page"
            aria-label={`Page ${number} of ${pdf.pageCount}`}
            style:aspect-ratio={pdf.pageAspect}
            use:pdfPage={{ pdf, number, width: pageWidth }}
          ></canvas>
        {/each}
      </div>
    {/if}
  </div>
</section>

<style>
  .pinned-pdf-viewer {
    position: relative;
    display: flex;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
  }

  .pinned-pdf-stage {
    box-sizing: border-box;
    min-width: 0;
    min-height: 0;
    flex: 1;
    overflow: auto;
    border-radius: 10px;
    background: color-mix(in srgb, var(--panel) 72%, var(--bg));
    overscroll-behavior: contain;
  }

  /* As wide as the zoomed page: at 100% it fills the stage, beyond that the stage scrolls sideways. */
  .pinned-pdf-pages {
    display: flex;
    box-sizing: border-box;
    min-width: 100%;
    flex-direction: column;
    gap: 10px;
    padding: 10px;
  }

  .pinned-pdf-page {
    display: block;
    width: 100%;
    height: auto;
    border-radius: 3px;
    background: #fff;
    box-shadow: 0 1px 4px color-mix(in srgb, var(--bg) 70%, transparent);
  }

  @media (max-width: 760px) {
    .pinned-pdf-pages {
      gap: 6px;
      padding: 6px;
    }
  }
</style>
