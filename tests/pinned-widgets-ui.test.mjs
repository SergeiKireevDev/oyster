import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPinnedWidgetRuntime } from "../public/src/features/pinned-widgets/createPinnedWidgetRuntime.js";
import { buildPinnedWidgetViewerNavigation } from "../public/src/features/pinned-widgets/pinnedWidgetViewModel.js";

const component = (name) => readFileSync(new URL(`../public/src/components/${name}`, import.meta.url), "utf8");

test("right rail is a compact grouped Pinned Widgets launcher", () => {
  const sidebar = component("HublotSidebar.svelte");
  const grid = component("PinnedWidgetGrid.svelte");
  const styles = grid;
  assert.match(sidebar, />Pinned Widgets</);
  assert.match(sidebar, /<PinnedWidgetGrid/);
  assert.match(grid, /pinnedWidgetActiveGroup/);
  assert.match(grid, /PINNED_WIDGET_MOVE_ACTION/);
  assert.match(grid, /pinned-widget-group-icon/);
  assert.match(grid, /draggable=\{widget\.kind !== "builtin"\}/);
  assert.match(grid, /title: "Across sessions"/);
  assert.match(grid, /description: "Available to all sessions in this workspace"/);
  assert.match(grid, /title: "Session only"/);
  assert.match(grid, /description: "Available in this session · default"/);
  assert.ok(grid.indexOf('scope: "workspace"') < grid.indexOf('scope: "session"'));
  assert.match(grid, /application\/x-oyster-widget-group/);
  assert.match(grid, /PINNED_WIDGET_MOVE_GROUP_ACTION/);
  assert.match(grid, /dragStartGroup\(event, group\)/);
  assert.ok(grid.indexOf("{#each section.builtinWidgets") < grid.indexOf("{#each section.groups"));
  assert.ok(grid.indexOf("{#each section.groups") < grid.indexOf("{#each section.movableWidgets"));
  assert.doesNotMatch(grid, /!children\.length[^\n]*<FolderIcon/);
  assert.match(grid, /onpointerdown=\{\(event\) => touchPointerDown\(event, widget\)\}/);
  assert.match(grid, /touchMoveFrame\.schedule\(event\.pointerId, event\.currentTarget\.ownerDocument, event\.clientX, event\.clientY\)/);
  assert.match(grid, /documentTarget\.elementFromPoint\(x, y\)/);
  assert.match(grid, /setPointerCapture\?\.\(drag\.pointerId\)/);
  assert.match(grid, /releasePointerCapture\?\.\(drag\.pointerId\)/);
  assert.match(grid, /touchDrag\?\.token !== drag\.token/);
  assert.doesNotMatch(grid, /touchDrag !== drag/);
  assert.match(grid, /TOUCH_DRAG_MOVE_TOLERANCE_PX/);
  assert.match(grid, /groupId: section\.dataset\.groupId \|\| null/);
  assert.match(grid, /data-group-id=\{activeGroup\.id\}/);
  assert.match(grid, /touchDestination/);
  assert.match(grid, /data-scope=\{section\.scope\}/);
  assert.match(grid, /PINNED_WIDGET_MOVE_ACTION, \{ id, scope, groupId, beforeId \}/);
  assert.match(styles, /\.pinned-widget-grid\s*\{[\s\S]*grid-template-columns: repeat\(3/);
  assert.match(styles, /\.pinned-widget-cell\[draggable="true"\] \.pinned-widget-icon \{[\s\S]*touch-action: none;/);
  assert.match(styles, /\.pinned-widget-group-cell\.touch-drop-target/);
  assert.match(styles, /\.pinned-widget-section\.touch-drop-target/);
  assert.match(styles, /\.pinned-widget-icon\s*\{[\s\S]*width: 50px;[\s\S]*height: 50px;/);
});

test("right rail groups its controls under semantic section headings", () => {
  const sidebar = component("HublotSidebar.svelte");

  assert.match(sidebar, /<section class="sidebar-section" aria-labelledby="pinned-widgets-heading">/);
  assert.match(sidebar, /<h2 id="pinned-widgets-heading" class="side-head">Pinned Widgets<\/h2>/);
  assert.match(sidebar, /<section class="sidebar-section" aria-labelledby="routines-heading">/);
  assert.match(sidebar, /<h2 id="routines-heading" class="side-head">Routines<\/h2>/);
  assert.match(sidebar, /id="routineAdd"[\s\S]*?aria-label="Build a new routine"[\s\S]*?<span class="sidebar-create-icon" aria-hidden="true">\+<\/span>/);
  assert.match(sidebar, /<style>[\s\S]*?\.sidebar-section\s*\{[\s\S]*?flex-direction: column;/);
});

test("pinned widget rail keeps creation compact and nests group destinations under Move to", async () => {
  const sidebar = component("HublotSidebar.svelte");
  assert.doesNotMatch(sidebar, />Group<|>Link</);
  assert.match(sidebar, /id="hublotAdd"[^>]*class="chip sidebar-create-action"[^>]*>[\s\S]*?Create public live interface…[\s\S]*?<\/button>/);

  const prompts = [];
  const requests = [];
  const choices = [1, 1];
  const runtime = createPinnedWidgetRuntime({
    getSessionId: () => "session-1",
    getGroups: () => [
      { id: "group-a", name: "Alpha", scope: "session" },
      { id: "group-b", name: "Beta", scope: "session" },
    ],
    dialogs: {
      openOption: async (title, options) => {
        prompts.push({ title, options });
        return choices.shift();
      },
    },
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({}) };
    },
    load: async () => {},
  });

  await runtime.actions.manage({ id: "widget-1", label: "Report", kind: "markdown", scope: "session", groupId: "group-a" });
  assert.deepEqual(prompts, [
    { title: "Manage Report", options: ["Rename", "Move to", "Unpin"] },
    { title: "Move Report to", options: ["Top level", "Beta"] },
  ]);
  assert.equal(requests.length, 1);
  assert.equal(JSON.parse(requests[0].options.body).groupId, "group-b");
});

test("dragging a widget between visibility sections updates its scope", async () => {
  const requests = [];
  const runtime = createPinnedWidgetRuntime({
    getSessionId: () => "session-1",
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({}) };
    },
    load: async () => {},
  });

  await runtime.actions.move({ id: "widget-1", scope: "workspace", groupId: null, beforeId: null });
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    id: "widget-1", scope: "workspace", groupId: null, beforeId: null, sessionId: "session-1",
  });
});

test("dragging a group between visibility sections moves the group scope", async () => {
  const requests = [];
  const runtime = createPinnedWidgetRuntime({
    getSessionId: () => "session-1",
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({}) };
    },
    load: async () => {},
  });

  await runtime.actions.moveGroup({ id: "group-1", scope: "session" });
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    id: "group-1", scope: "session", sessionId: "session-1",
  });
});

test("monitoring widgets poll visible previews and fetch fresh content when opened", async () => {
  const requests = [];
  const modals = [];
  const runtime = createPinnedWidgetRuntime({
    getSessionId: () => "session-1",
    fetchImpl: async (url) => {
      requests.push(url);
      return { ok: true, json: async () => ({ content: "diff --git a/a b/a\n+new", format: "diff" }) };
    },
    openModal: (modal) => modals.push(modal),
  });

  await runtime.actions.open({ id: "monitor-1", label: "Git diff", kind: "monitoring", availability: "ready" });
  assert.deepEqual(requests, ["/pinned-widget-monitor-content?id=monitor-1"]);
  assert.equal(modals[0].context.widget.format, "diff");
  assert.match(modals[0].context.widget.content, /\+new/);

  const grid = component("PinnedWidgetGrid.svelte");
  assert.match(grid, /setInterval\(refresh, MONITOR_REFRESH_INTERVAL_MS\)/);
  assert.match(grid, /getBoundingClientRect\(\)/);
  assert.match(grid, /visibilityState === "hidden"/);
  assert.match(grid, /readPinnedWidgetMonitorPreview\(widgetId\)/);
  assert.match(grid, /update\(nextWidget\)/);
  assert.match(grid, /requestGeneration === generation/);
  assert.match(grid, /destroy\(\) \{\s*stop\(\);/);
});

test("standalone HTML opens its streaming viewer without buffering the artifact as JSON", async () => {
  const modals = [];
  let fetched = false;
  const runtime = createPinnedWidgetRuntime({
    getSessionId: () => "session-1",
    fetchImpl: async () => { fetched = true; throw new Error("HTML must not be fetched as text"); },
    openModal: (modal) => modals.push(modal),
  });

  const widget = {
    id: "widget-html", label: "Large report", kind: "file", availability: "ready",
    mimeType: "text/html; charset=utf-8",
  };
  await runtime.actions.open(widget);
  assert.equal(fetched, false);
  assert.equal(modals.length, 1);
  assert.equal(modals[0].context.widget, widget);
});

test("group management can delete the group together with all of its widgets", async () => {
  const requests = [];
  const runtime = createPinnedWidgetRuntime({
    getSessionId: () => "session-1",
    dialogs: { openOption: async (title, options) => {
      assert.equal(title, "Manage Results");
      assert.deepEqual(options, ["Rename", "Delete and ungroup widgets", "Delete group and all widgets"]);
      return 2;
    } },
    fetchImpl: async (url, options = {}) => {
      requests.push({ url, options });
      return { ok: true, json: async () => ({}) };
    },
    load: async () => {},
  });

  await runtime.actions.renameGroup({ id: "group-1", name: "Results" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.method, "DELETE");
  assert.match(requests[0].url, /deleteWidgets=1/);
});

test("Markdown raster images SVG vectors and video use native Svelte artifact displays", () => {
  const viewer = component("PinnedWidgetViewerModal.svelte");
  const markdown = component("MarkdownArtifact.svelte");
  const sanitizedMarkdown = component("SanitizedMarkdown.svelte");
  const html = component("HtmlArtifact.svelte");
  const image = component("ImageArtifact.svelte");
  const svg = component("SvgArtifact.svelte");
  const video = component("VideoArtifact.svelte");
  assert.match(viewer, /<MarkdownArtifact/);
  // Files that are not media are dispatched by FileArtifact: an HTML page, a PDF, or no preview.
  assert.match(viewer, /<FileArtifact kind=\{fileKind\}/);
  assert.match(component("FileArtifact.svelte"), /<HtmlArtifact src=\{htmlSource\}[\s\S]*<PdfArtifact src=\{mediaSource\}/);
  assert.match(viewer, /<PinnedMediaArtifact/);
  const media = component("PinnedMediaArtifact.svelte");
  assert.match(media, /<ImageArtifact/);
  assert.match(media, /widget\.mimeType === "image\/svg\+xml"/);
  assert.match(media, /<SvgArtifact/);
  assert.match(media, /<VideoArtifact/);
  assert.match(media, /<AudioArtifact/);
  assert.match(viewer, /<MonitoringArtifact/);
  assert.match(markdown, /<SanitizedMarkdown/);
  assert.match(sanitizedMarkdown, /renderSanitizedMarkdown/);
  assert.match(html, /<iframe/);
  assert.match(html, /\{src\}/);
  assert.match(html, /sandbox=""/);
  assert.match(html, /referrerpolicy="no-referrer"/);
  assert.match(html, /aria-busy=\{loading\}/);
  assert.match(html, /onload=\{handleLoad\}/);
  assert.match(html, /onerror=\{handleError\}/);
  assert.doesNotMatch(html, /srcdoc/);
  assert.match(viewer, /browserActions\.pinnedWidgetHtmlSource\(widget\.id\)/);
  assert.match(markdown, /element="article"[\s\S]*className="pinned-markdown-viewer"/);
  assert.match(viewer, /class:markdown-stage=\{widget\.kind === "markdown"\}/);
  assert.match(viewer, /copyTextToClipboard\(String\(widget\.content \?\? ""\)\)/);
  assert.match(viewer, /"Copy raw"/);
  assert.match(viewer, /copyFeedback = \$state\(\{ widgetId: null, status: "idle" \}\)/);
  assert.match(viewer, /copyFeedback\.widgetId === widget\.id \? copyFeedback\.status : "idle"/);
  assert.match(viewer, /const copyRawDisabled = \$derived\(copyRawState === "copying"\)/);
  assert.match(viewer, /disabled=\{copyRawDisabled\}/);
  assert.match(viewer, /pinned-markdown-toolbar/);
  const overlays = component("Overlays.svelte");
  const styles = readFileSync(new URL("../public/src/style.css", import.meta.url), "utf8");
  assert.match(overlays, /class:markdown-reader-modal=/);
  // Every widget preview takes the whole window; the Markdown page keeps its own reading width.
  assert.match(overlays, /class:widget-viewer-modal=\{isWidgetViewerModal\}/);
  assert.match(styles, /#modal\.widget-viewer-modal \{ width: 100%; max-width: none; height: 100%; max-height: none; \}/);
  assert.match(styles, /\.pinned-markdown-viewer\s*\{[\s\S]*width: min\(100%, 78ch\)/);
  assert.match(styles, /@media \(max-width: 760px\)[\s\S]*#modal\.widget-viewer-modal[^}]*100dvh/);
  assert.match(image, /<img\s+[\s\S]*?\{src\}[\s\S]*?alt=\{accessibleLabel\}/);
  assert.match(svg, /SVG remains in the browser's inert image context/);
  assert.match(svg, /<img\s+[\s\S]*?\{src\}[\s\S]*?alt=\{accessibleLabel\}/);
  assert.match(video, /<video/);
  assert.match(video, /controls=\{!thumbnail\}/);
  for (const source of [viewer, markdown, image, svg, video]) assert.doesNotMatch(source, /<iframe/);
});

test("viewer arrows follow top-level order and stay within the current group", () => {
  const widgets = [
    { id: "session-top", label: "Session", kind: "image", scope: "session", groupId: null, position: 0 },
    { id: "workspace-top", label: "Workspace", kind: "markdown", scope: "workspace", groupId: null, position: 0 },
    { id: "plain-file", label: "Plain", kind: "file", scope: "workspace", groupId: null, position: 1 },
    { id: "group-first", label: "First", kind: "video", scope: "session", groupId: "group-a", position: 0 },
    { id: "group-link", label: "Link", kind: "link", scope: "session", groupId: "group-a", position: 1 },
    { id: "group-last", label: "Last", kind: "file", mimeType: "text/html", scope: "session", groupId: "group-a", position: 2 },
    { id: "other-group", label: "Other", kind: "image", scope: "session", groupId: "group-b", position: 0 },
  ];

  assert.deepEqual(buildPinnedWidgetViewerNavigation(widgets, "workspace-top"), {
    previous: null,
    next: widgets[0],
    index: 0,
    total: 2,
  });
  assert.deepEqual(buildPinnedWidgetViewerNavigation(widgets, "group-last"), {
    previous: widgets[3],
    next: null,
    index: 1,
    total: 2,
  });

  const viewer = component("PinnedWidgetViewerModal.svelte");
  assert.match(viewer, /role="group" aria-label="Pinned widget navigation"/);
  assert.match(viewer, /aria-label="Previous pinned widget"/);
  assert.match(viewer, /aria-label="Next pinned widget"/);
  assert.match(viewer, /PINNED_WIDGET_OPEN_ACTION, target/);
  assert.match(viewer, /navigation\.index \+ 1.*navigation\.total/);
  assert.match(viewer, /\{#key widget\.id\}[\s\S]*pinned-widget-viewer-stage/, "switching widgets must recreate the scroll viewport at its left edge");
});

test("file explorer pins entries without current-folder or widgets footer actions", () => {
  const explorer = component("FileExplorerModal.svelte");
  const directories = component("BrowserDirectoryList.svelte");
  assert.match(explorer, /FILE_EXPLORER_PIN_ACTION/);
  assert.match(explorer, /pinExploredPath\(fullPath\)/);
  assert.match(explorer, /<AppIcon name="download" size=\{15\} \/>/);
  assert.match(explorer, /\.file-explorer-row > \.chip \{[\s\S]*display: inline-flex;[\s\S]*align-items: center;[\s\S]*justify-content: center;/);
  assert.doesNotMatch(explorer, /Pin folder|← Widgets|FILE_EXPLORER_RETURN_TO_HUBLOTS_ACTION/);
  assert.match(directories, /onPin\?: \(\(path: string\) => void\) \| null/);
  assert.match(directories, /onPin = null/);
  assert.match(directories, /onPin\(fullPath\)/);
});

test("live interface tiles never execute eager iframe previews", () => {
  assert.doesNotMatch(component("PinnedWidgetGrid.svelte"), /<iframe/);
  assert.doesNotMatch(component("HublotManagerModal.svelte"), /<iframe/);
  assert.match(component("PinnedWidgetGrid.svelte"), /status-\$\{widget\.availability\}/);
});
