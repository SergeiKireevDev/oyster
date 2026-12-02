import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const image = readFileSync(new URL("../public/src/components/ImageArtifact.svelte", import.meta.url), "utf8");
const svg = readFileSync(new URL("../public/src/components/SvgArtifact.svelte", import.meta.url), "utf8");
const styles = readFileSync(new URL("../public/src/style.css", import.meta.url), "utf8");

test("image artifact uses the shared media toolbar and secondary action", () => {
  assert.match(image, /class="pinned-media-toolbar"[\s\S]*class="chip"/);
  assert.match(image, /Image · raster/);
  assert.match(svg, /class="pinned-media-toolbar"/);
  assert.match(styles, /\.pinned-media-toolbar\s*\{[^}]*color: var\(--muted\);[^}]*font: 10px\/1\.2 var\(--mono\)/);
  assert.doesNotMatch(styles, /\.pinned-svg-toolbar/);
});

test("image artifact owns its responsive, theme-tokenized stage presentation", () => {
  // The viewer fills the stage it is given instead of reserving a share of the window.
  assert.match(image, /<style>[\s\S]*\.pinned-image-viewer\s*\{[^}]*height: 100%;[^}]*min-width: 0;[^}]*min-height: 0;/);
  assert.match(image, /\.pinned-image-frame\s*\{[^}]*--stage-padding: clamp\([^;]+;[^}]*border-radius: 10px;[^}]*var\(--panel\)[^}]*var\(--bg\)/);
  assert.match(image, /class:ready=\{status === "ready"\}/);
  assert.match(image, /@media \(max-width: 760px\)[\s\S]*--stage-padding: 6px/);
  assert.doesNotMatch(image, /\d+d?vh/);
});

test("SVG artifact owns its responsive, low-glare vector canvas", () => {
  assert.match(svg, /<style>[\s\S]*\.pinned-svg-viewer\s*\{[^}]*height: 100%;[^}]*min-width: 0;[^}]*min-height: 0;/);
  assert.match(svg, /\.pinned-svg-stage\s*\{[^}]*--stage-padding: clamp\([^;]+;[^}]*border-radius: 10px;[^}]*var\(--panel\)[^}]*var\(--bg\)/);
  assert.match(svg, /background-image:[\s\S]*var\(--border\)[\s\S]*background-size: 16px 16px/);
  assert.match(svg, /class:ready=\{status === "ready"\}/);
  assert.match(svg, /@media \(max-width: 760px\)[\s\S]*--stage-padding: 6px/);
  assert.doesNotMatch(svg, /\d+d?vh/);
  assert.doesNotMatch(styles, /\.pinned-svg-viewer\s*\{/);
  assert.doesNotMatch(styles, /background-color: #f8f9fb/);
});
