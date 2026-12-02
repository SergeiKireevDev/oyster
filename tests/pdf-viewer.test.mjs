import assert from "node:assert/strict";
import test from "node:test";
import { classifyPinnedPath } from "../server/pinned-widgets.mjs";
import { createPdfStore, pageRenderSize } from "../public/src/lib/pdfDocument.js";
import { pdfPage } from "../public/src/lib/pdfPageAction.js";

test("a page is drawn sharp for the screen without exceeding what a canvas can hold", () => {
  // A US Letter page, 600 CSS pixels wide on a 2× screen.
  assert.deepEqual(pageRenderSize({ pageWidth: 612, pageHeight: 792, cssWidth: 600, pixelRatio: 2 }), { scale: 1200 / 612, width: 1200, height: 1552 });
  // Zoomed far in on a 3× phone: the longer edge stops at the canvas limit.
  const capped = pageRenderSize({ pageWidth: 612, pageHeight: 792, cssWidth: 1600, pixelRatio: 3 });
  assert.equal(capped.height, 4096);
  assert.ok(capped.width < 4096);
  // A screen that reports less than one device pixel per CSS pixel is still drawn at full size.
  assert.equal(pageRenderSize({ pageWidth: 100, pageHeight: 100, cssWidth: 50, pixelRatio: 0.5 }).width, 50);
});

test("a PDF store opens its file for its subscriber and closes it when the subscriber leaves", async () => {
  const closed = [];
  const file = (name) => ({ name, close: () => closed.push(name) });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const states = [];
  const stop = createPdfStore("/a.pdf", { open: async (url) => file(url) }).subscribe((state) => states.push(state));
  await settle();
  assert.deepEqual(states.map((state) => [state.status, state.pdf?.name ?? null]), [["loading", null], ["ready", "/a.pdf"]]);
  stop();
  assert.deepEqual(closed, ["/a.pdf"]);

  // A viewer that left before its file arrived closes it on arrival and hears nothing more.
  const late = [];
  createPdfStore("/b.pdf", { open: async (url) => file(url) }).subscribe((state) => late.push(state.status))();
  await settle();
  assert.deepEqual([late, closed], [["loading"], ["/a.pdf", "/b.pdf"]]);

  const failed = [];
  createPdfStore("/c.pdf", { open: async () => { throw new Error("not a PDF"); } }).subscribe((state) => failed.push(state.status));
  await settle();
  assert.deepEqual(failed, ["loading", "error"]);

  // Nothing to open: the viewer shows its empty state.
  const empty = [];
  createPdfStore("", { open: async () => assert.fail("opened nothing") }).subscribe((state) => empty.push(state.status));
  await settle();
  assert.deepEqual(empty, ["loading"]);
});

test("a page is drawn only once it nears the viewport, and again when its width settles", async () => {
  const timers = [];
  let observed = null;
  let disconnected = false;
  const view = {
    devicePixelRatio: 2,
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].callback = null; },
    IntersectionObserver: class {
      constructor(callback, options) { observed = { callback, options }; }
      observe() {}
      disconnect() { disconnected = true; }
    },
  };
  const run = () => { for (const timer of timers.splice(0)) timer.callback?.(); };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const drawn = [];
  const abandoned = [];
  const pdf = {
    drawPage(canvas, number, width, pixelRatio) {
      drawn.push([number, width, pixelRatio]);
      return { done: Promise.resolve(true), abandon: () => abandoned.push([number, width]) };
    },
  };
  const scroller = { name: "viewer" };
  const canvas = { ownerDocument: { defaultView: view }, dataset: {}, closest: (selector) => (selector === ".pinned-pdf-stage" ? scroller : null) };

  const action = pdfPage(canvas, { pdf, number: 3, width: 600.4 });
  // Pages are watched against the scrolling viewer, with room to draw ahead of the reader.
  assert.equal(observed.options.root, scroller);
  assert.match(observed.options.rootMargin, /^\d+px$/);
  run();
  assert.deepEqual(drawn, []);

  observed.callback([{ isIntersecting: true }]);
  run();
  await settle();
  assert.deepEqual(drawn, [[3, 600, 2]]);

  // The same width again draws nothing; a new one waits for the resize to settle.
  action.update({ pdf, number: 3, width: 600 });
  run();
  action.update({ pdf, number: 3, width: 700 });
  action.update({ pdf, number: 3, width: 750 });
  assert.ok(timers.at(-1).delay > 0);
  run();
  await settle();
  assert.deepEqual(drawn, [[3, 600, 2], [3, 750, 2]]);

  // A drawing still in progress is abandoned when the page goes away.
  pdf.drawPage = (target, number, width) => ({ done: new Promise(() => {}), abandon: () => abandoned.push([number, width]) });
  action.update({ pdf, number: 3, width: 900 });
  run();
  action.destroy();
  assert.deepEqual([abandoned, disconnected], [[[3, 900]], true]);
});

test("a pinned PDF is a file with a type the viewer can draw", () => {
  const file = { isDirectory: () => false };
  assert.deepEqual(classifyPinnedPath("/work/Report.PDF", file), { kind: "file", mimeType: "application/pdf" });
  assert.deepEqual(classifyPinnedPath("/work/archive.zip", file), { kind: "file", mimeType: "application/octet-stream" });
});
