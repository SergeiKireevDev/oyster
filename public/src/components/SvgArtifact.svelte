<script>
  import { onDestroy } from "svelte";
  import ArtifactLoadState from "./ArtifactLoadState.svelte";
  import { createImageZoomController } from "../lib/imageZoomController.js";

  /** @typedef {"loading" | "ready" | "error"} ArtifactStatus */

  /** @type {{ src?: string; alt?: string }} */
  let { src = "", alt = "Pinned SVG" } = $props();

  // Scale 1 is the picture fitted to the stage; the stage's centre is the origin of the pan.
  let view = $state({ scale: 1, x: 0, y: 0 });
  // The loaded picture, kept to compare its own size with the size it is fitted to.
  /** @type {HTMLImageElement | null} */
  let picture = null;
  const zoom = createImageZoomController({
    onTransform(next) { view = next; },
    // The scale at which one pixel of the picture covers one pixel of the screen.
    getOriginalScale() {
      // The fitted width, exact to the sub-pixel: the drawn width with the current zoom taken out.
      const fitted = picture ? picture.getBoundingClientRect().width / view.scale : 0;
      return fitted > 0 ? picture.naturalWidth / fitted : 1;
    },
  });
  onDestroy(zoom.destroy);
  /** @type {ArtifactStatus} */
  let status = $state("loading");
  let attempt = $state(0);
  let activeSource = $state("");

  let accessibleLabel = $derived(String(alt || "").trim() || "Pinned SVG");
  let loading = $derived(Boolean(src) && status === "loading");
  let zoomed = $derived(view.scale > 1.001);
  let zoomPercent = $derived(Math.round(view.scale * 100));

  $effect.pre(() => {
    resetResourceState(src);
  });

  /** @param {string} nextSource */
  function resetResourceState(nextSource) {
    if (nextSource === activeSource) return;

    activeSource = nextSource;
    zoom.reset();
    status = "loading";
    attempt = 0;
  }

  function retry() {
    status = "loading";
    attempt += 1;
  }

  /** @param {Event} event */
  function handleLoad(event) {
    picture = /** @type {HTMLImageElement} */ (event.currentTarget);
    status = "ready";
  }

  function handleError() {
    status = "error";
  }
</script>

<section
  class="pinned-svg-viewer"
  class:zoomed
  aria-label={`SVG viewer: ${accessibleLabel}`}
  aria-busy={loading}
>
  <div class="pinned-media-toolbar">
    <span>SVG · vector</span>
    <div class="pinned-media-zoom" role="group" aria-label="Zoom">
      <button type="button" class="chip" aria-label="Zoom out" disabled={!src || !zoomed} onclick={zoom.zoomOut}>−</button>
      <span class="pinned-media-zoom-level">{zoomPercent}%</span>
      <button type="button" class="chip" aria-label="Zoom in" disabled={!src} onclick={zoom.zoomIn}>+</button>
      <button type="button" class="chip" aria-pressed={zoomed} disabled={!src} onclick={zoom.toggle}>
        {zoomed ? "Fit" : "Original size"}
      </button>
    </div>
  </div>

  <ArtifactLoadState kind="svg" available={Boolean(src)} {status} onRetry={retry} />
  {#if src}
    <!-- Zooming keeps the point under the pointer in place: wheel, click or tap, pinch; a drag pans. -->
    <div
      class="pinned-svg-stage"
      class:zoomed
      role="region"
      aria-label={`${accessibleLabel}: scroll or click to zoom, drag to pan`}
      onpointerdown={zoom.pointerDown}
      onpointermove={zoom.pointerMove}
      onpointerup={zoom.pointerUp}
      onpointercancel={zoom.pointerCancel}
      onwheel={zoom.wheel}
    >
      <!-- SVG remains in the browser's inert image context; it is never injected as markup. -->
      {#key `${src}:${attempt}`}
        <img
          {src}
          alt={accessibleLabel}
          class:ready={status === "ready"}
          loading="eager"
          draggable="false"
          style:transform={`translate(${view.x}px, ${view.y}px) scale(${view.scale})`}
          onload={handleLoad}
          onerror={handleError}
        />
      {/key}
    </div>
  {/if}
</section>

<style>
  .pinned-svg-viewer {
    position: relative;
    display: flex;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
  }

  .pinned-svg-stage {
    --stage-padding: clamp(8px, 2vw, 20px);
    box-sizing: border-box;
    min-width: 0;
    min-height: 0;
    flex: 1;
    border-radius: 10px;
    background-color: color-mix(in srgb, var(--panel) 72%, var(--bg));
    background-image:
      linear-gradient(45deg, color-mix(in srgb, var(--border) 42%, transparent) 25%, transparent 25%),
      linear-gradient(-45deg, color-mix(in srgb, var(--border) 42%, transparent) 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, color-mix(in srgb, var(--border) 42%, transparent) 75%),
      linear-gradient(-45deg, transparent 75%, color-mix(in srgb, var(--border) 42%, transparent) 75%);
    background-position: 0 0, 0 8px, 8px -8px, -8px 0;
    background-size: 16px 16px;
  }

  .pinned-svg-stage img {
    opacity: 0;
    transition: opacity 140ms ease;
  }

  .pinned-svg-stage img.ready {
    opacity: 1;
  }

  @media (max-width: 760px) {
    .pinned-svg-stage {
      --stage-padding: 6px;
    }
  }
</style>
