import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import test from "node:test";

const root = new URL("../public/src/", import.meta.url);

function sourceFiles(dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const url = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
    return entry.isDirectory() ? sourceFiles(url) : /\.(?:js|svelte)$/.test(entry.name) ? [url] : [];
  });
}

test("every imperative browser or element listener module includes a cleanup path", () => {
  const listenerOwners = sourceFiles().flatMap((file) => {
    const source = readFileSync(file, "utf8");
    return /\.addEventListener(?:\?\.)?\(/.test(source)
      ? [{ path: relative(root.pathname, file.pathname), source }]
      : [];
  });

  assert.deepEqual(listenerOwners.map(({ path }) => path), [
    "features/cloud/cloudBrowser.js",
    "features/threads/createThreadsAssembly.js",
    "lib/blockingSurface.js",
    "lib/commandController.js",
    "lib/fileExplorerController.js",
    "lib/harnessChooser.js",
    "lib/modalDomAdapters.js",
    "lib/modalHistoryController.js",
    "lib/threadQuoteHighlights.js",
    "lib/tutorialDomAdapters.js",
    "runtime/carouselController.js",
    "runtime/eventControllers.js",
    "runtime/registerServiceWorker.js",
    "runtime/transcriptRuntime.js",
  ]);
  for (const { path, source } of listenerOwners) {
    assert.match(source, /\.removeEventListener(?:\?\.)?\(/, `${path} must remove its imperative listeners`);
  }
});

test("observers and media-query listeners cannot bypass the owned listener inventory", () => {
  const unmanaged = sourceFiles().flatMap((file) => {
    const source = readFileSync(file, "utf8");
    return /\b(?:MutationObserver|ResizeObserver|IntersectionObserver)\b|\.matchMedia\([^\n]+\)\.addEventListener/.test(source)
      ? [relative(root.pathname, file.pathname)]
      : [];
  });
  assert.deepEqual(unmanaged, ["lib/blockingSurface.js", "lib/pdfPageAction.js"]);
  // A PDF page watches for nearing the viewport; its action stops watching when the page goes away.
  const pdfPage = readFileSync(new URL("lib/pdfPageAction.js", root), "utf8");
  assert.match(pdfPage, /destroy\(\) \{\s*observer\.disconnect\(\);/);
  assert.match(readFileSync(new URL("../tests/pdf-viewer.test.mjs", import.meta.url), "utf8"), /a page is drawn only once it nears the viewport/);
  const boundary = readFileSync(new URL("lib/blockingSurface.js", root), "utf8");
  assert.match(boundary, /observer\.disconnect\(\)/);
  assert.match(boundary, /media\?\.removeEventListener\("change", sync\)/);
  const regressions = readFileSync(new URL("../tests/focus-boundaries.test.mjs", import.meta.url), "utf8");
  assert.match(regressions, /blocking surfaces disconnect observers and media listeners/);
});
