// Pages this far outside the viewport are drawn ahead of the reader reaching them.
const DRAW_AHEAD = "800px";
const REDRAW_DELAY_MS = 120;
const SCROLLER_SELECTOR = ".pinned-pdf-stage";

/**
 * Svelte action for one page's canvas: draws the page once it nears the
 * viewport, and again when its width changes (a resize or a zoom). A page far
 * from the viewport is never drawn, so a long document costs only what is read.
 *
 * `options` is `{ pdf, number, width }`: the opened file (see
 * lib/pdfDocument.js), the 1-based page number and the width in CSS pixels.
 */
export function pdfPage(canvas, options) {
  const view = canvas.ownerDocument.defaultView;
  let current = options;
  let near = false;
  let drawnWidth = 0;
  let drawing = null;
  let timer = null;

  function draw() {
    timer = null;
    if (!near || !current.pdf || !(current.width > 0) || Math.round(current.width) === drawnWidth) return;
    drawing?.abandon();
    const width = Math.round(current.width);
    const task = current.pdf.drawPage(canvas, current.number, width, view.devicePixelRatio || 1);
    drawing = task;
    task.done.then((finished) => {
      if (drawing !== task) return;
      drawing = null;
      if (finished) drawnWidth = width;
    }).catch(() => {
      if (drawing === task) drawing = null;
      canvas.dataset.failed = "true";
    });
  }

  function schedule(delay) {
    if (timer !== null) view.clearTimeout(timer);
    timer = view.setTimeout(draw, delay);
  }

  const observer = new view.IntersectionObserver((entries) => {
    near = entries.some((entry) => entry.isIntersecting);
    if (near) schedule(0);
    // Measured against the scrolling viewer: the margin of a page-wide observer stops at the viewer's edge.
  }, { root: canvas.closest?.(SCROLLER_SELECTOR) ?? null, rootMargin: DRAW_AHEAD });
  observer.observe(canvas);

  return {
    update(next) {
      const replaced = next.pdf !== current.pdf || next.number !== current.number;
      current = next;
      if (replaced) drawnWidth = 0;
      // Dragging a window edge or pinching fires many widths: draw the one it settles on.
      schedule(replaced ? 0 : REDRAW_DELAY_MS);
    },
    destroy() {
      observer.disconnect();
      if (timer !== null) view.clearTimeout(timer);
      drawing?.abandon();
    },
  };
}
