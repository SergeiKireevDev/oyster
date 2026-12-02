/**
 * PDF documents are drawn by pdf.js rather than the browser's own viewer:
 * phones have no embeddable viewer, and a canvas per page behaves the same
 * everywhere. The library and its worker are large, so they load on first use.
 */

// Copied beside the bundle by the build (see vite.config.js): character maps and
// fonts for documents that do not embed their own, and decoders for scanned pages.
const PDFJS_ASSETS = "/pdfjs";
// A canvas much larger than this is refused or silently blanked by mobile browsers.
const MAX_CANVAS_EDGE_PX = 4096;

// The library and its worker, loaded once for every viewer of the page.
let library = null;

function loadLibrary() {
  library ??= Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]).then(([pdfjs, worker]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    return pdfjs;
  }).catch((error) => {
    // A failed download (offline, a new deploy) must not poison every later attempt.
    library = null;
    throw error;
  });
  return library;
}

/**
 * How large to draw a page: `scale` maps the page's own units to canvas pixels
 * so that it is `cssWidth` wide on a screen of the given pixel ratio, without
 * exceeding what a canvas can hold.
 */
export function pageRenderSize({ pageWidth, pageHeight, cssWidth, pixelRatio = 1, maxEdge = MAX_CANVAS_EDGE_PX }) {
  const wanted = (cssWidth / pageWidth) * Math.max(1, pixelRatio);
  const scale = Math.min(wanted, maxEdge / pageWidth, maxEdge / pageHeight);
  return { scale, width: Math.max(1, Math.floor(pageWidth * scale)), height: Math.max(1, Math.floor(pageHeight * scale)) };
}

/**
 * A store of the PDF at `url`: `{ status: "loading" | "ready" | "error", pdf }`.
 * The file is opened when the store gains its first subscriber and closed when
 * it loses its last, so a viewer that goes away frees the worker's copy of it.
 * A store opens its file once: a retry is a new store.
 */
export function createPdfStore(url, { open = openPdfDocument } = {}) {
  return {
    subscribe(publish) {
      let active = true;
      let opened = null;
      publish({ status: "loading", pdf: null });
      if (url) {
        void open(url).then((pdf) => {
          if (!active) return void pdf.close();
          opened = pdf;
          publish({ status: "ready", pdf });
        }).catch(() => {
          if (active) publish({ status: "error", pdf: null });
        });
      }
      return () => {
        active = false;
        opened?.close();
      };
    },
  };
}

/** Open the PDF at `url` (same-origin, authenticated by cookie). */
export async function openPdfDocument(url) {
  const pdfjs = await loadLibrary();
  const task = pdfjs.getDocument({
    url,
    withCredentials: true,
    cMapUrl: `${PDFJS_ASSETS}/cmaps/`,
    standardFontDataUrl: `${PDFJS_ASSETS}/standard_fonts/`,
    wasmUrl: `${PDFJS_ASSETS}/wasm/`,
    iccUrl: `${PDFJS_ASSETS}/iccs/`,
  });
  let file;
  try {
    file = await task.promise;
  } catch (error) {
    await task.destroy().catch(() => {});
    throw error;
  }
  const first = (await file.getPage(1)).getViewport({ scale: 1 });
  return {
    pageCount: file.numPages,
    // Most documents use one page size; it reserves the space of pages not drawn yet.
    pageAspect: first.width / first.height,
    /** Draw page `number` into `canvas` at `cssWidth`; returns a function that abandons the drawing. */
    drawPage(canvas, number, cssWidth, pixelRatio) {
      let renderTask = null;
      let abandoned = false;
      const done = file.getPage(number).then((page) => {
        if (abandoned) return false;
        const natural = page.getViewport({ scale: 1 });
        const size = pageRenderSize({ pageWidth: natural.width, pageHeight: natural.height, cssWidth, pixelRatio });
        canvas.width = size.width;
        canvas.height = size.height;
        canvas.style.aspectRatio = `${natural.width} / ${natural.height}`;
        renderTask = page.render({ canvas, viewport: page.getViewport({ scale: size.scale }) });
        return renderTask.promise.then(() => true);
      }).catch((error) => {
        // Abandoning a drawing rejects it; that is not a failure to report.
        if (abandoned || error?.name === "RenderingCancelledException") return false;
        throw error;
      });
      return {
        done,
        abandon() {
          abandoned = true;
          renderTask?.cancel();
        },
      };
    },
    close: () => task.destroy().catch(() => {}),
  };
}
