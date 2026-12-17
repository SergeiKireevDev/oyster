import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

const root = new URL("../public/src/", import.meta.url);

function svelteFiles(dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const url = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, dir);
    return entry.isDirectory() ? svelteFiles(url) : entry.name.endsWith(".svelte") ? [url] : [];
  });
}

function source(file) {
  return readFileSync(file, "utf8");
}

function locations(pattern) {
  return svelteFiles().flatMap((file) => source(file).split("\n").flatMap((line, index) =>
    pattern.test(line) ? [`${relative(root.pathname, file.pathname)}:${index + 1}:${line.trim()}`] : []));
}

test("component browser and imperative listener inventory is explicit", () => {
  assert.deepEqual(locations(/\b(?:document|window)\b|\.(?:add|remove)EventListener\(/), [
    "components/Menu.svelte:100:<svelte:document onclick={close} />",
    "components/OptionPickerModal.svelte:89:<svelte:document onkeydowncapture={handleKeydown} />",
    "components/threads/ThreadSelectionToolbar.svelte:152:<svelte:document onselectionchange={measurement.schedule} onscrollcapture={measurement.schedule} onpointerdowncapture={pointerPressed} onpointerup={releasePress} onpointercancel={releasePress} onclick={tapped} />",
  ]);

  const transcript = source(new URL("components/Transcript.svelte", root));
  assert.match(transcript, /onMount\(\(\) => \{/);
  assert.match(transcript, /return \(\) => \{[\s\S]*?unsubscribe\(\);[\s\S]*?stopWorkClock\(\);/);
  assert.doesNotMatch(source(new URL("components/OptionPickerModal.svelte", root)), /document\.(?:add|remove)EventListener/);
});

test("Svelte-managed document and element integrations stay on the approved list", () => {
  const integrations = locations(/<svelte:(?:document|window)\b|\buse:[\w]+/)
    .map((location) => location.replace(/:\d+:/, ":"));

  assert.deepEqual(integrations, [
    "components/AuthGate.svelte:use:blockingSurface={{ priority: 1000 }}",
    "components/CommandPalette.svelte:use:keepActiveVisible={cmd.active}",
    "components/CredentialsModal.svelte:use:trackOAuthInput",
    "components/FileExplorerModal.svelte:use:focusOnMount",
    "components/FolderBrowserModal.svelte:use:focusOnMount",
    "components/HublotManagerModal.svelte:use:commandPalette",
    'components/HublotSidebar.svelte:<aside id="hublots" class="workspace-aux-sidebar" aria-label="Pinned widgets and routines" use:blockingSurface={{ drawer: true, media: "(max-width: 1200px)", onClose: closeDrawer }}>',
    // The MCP browser regression verifies that failed saves focus the visible error.
    "components/McpSettings.svelte:use:focusError",
    "components/Menu.svelte:<svelte:document onclick={close} />",
    "components/Menu.svelte:<button type=\"button\" role=\"menuitem\" tabindex=\"-1\" data-action=\"analytics\" use:focusWhenOpened={$menuOpen} onclick={openAnalytics}>",
    "components/OptionPickerItem.svelte:use:scrollIntoViewWhen={active}",
    "components/OptionPickerItem.svelte:use:scrollIntoViewWhen={active}",
    "components/OptionPickerModal.svelte:<svelte:document onkeydowncapture={handleKeydown} />",
    "components/Overlays.svelte:use:modalKeyboardNavigation={{ isOpen: () => $modalState.open, content: () => $modalState.content }}",
    "components/Overlays.svelte:use:modalFocusManagement={{ open: $modalState.open, identity: $modalState.content }}",
    // Draws a PDF page when it nears the viewport; covered by pdf-viewer.test.mjs.
    "components/PdfArtifact.svelte:use:pdfPage={{ pdf, number, width: pageWidth }}",
    "components/PinnedWidgetGrid.svelte:<span class={`pinned-widget-icon kind-${widget.kind}`} aria-hidden=\"true\" use:monitorPreview={widget}>",
    "components/SessionPickerModal.svelte:use:focusOnMount",
    'components/SessionSidebar.svelte:<aside id="sessions" aria-label="Sessions" use:blockingSurface={{ drawer: true, media: "(max-width: 960px)", onClose: closeDrawer }}>',
    // Native popover positioning/focus is covered by harness-chooser and sessions E2E tests.
    'components/SessionSidebar.svelte:<div use:attachHarnessChooser class="session-harness-popover" popover="auto" role="dialog" aria-label="Choose session harness">',
    "components/Tutorial.svelte:use:tutorialPresentation={{",
    // Quote highlighting is a best-effort decoration; its matching and its links are unit-tested in threads-client.
    'components/threads/ThreadMarkers.svelte:<div class="thread-markers" class:expanded use:highlightThreadQuotes={quoteLinks} use:highlightThreadQuotes={bookmarkMarks}>',
    // The selection toolbar follows the text selection; its placement is covered by the threads E2E test.
    "components/threads/ThreadSelectionToolbar.svelte:<svelte:document onselectionchange={measurement.schedule} onscrollcapture={measurement.schedule} onpointerdowncapture={pointerPressed} onpointerup={releasePress} onpointercancel={releasePress} onclick={tapped} />",
    "components/threads/ThreadSelectionToolbar.svelte:use:reportNode={toolbarMounted}",
    "components/threads/ThreadTreeModal.svelte:use:scrollIntoViewWhen={head.node.current}",
    "components/transcript/AssistantMessage.svelte:<div class=\"assistant-entry\" class:empty={empty} data-role={role} bind:this={root} use:reportNode={onRoot}>",
    "components/transcript/UserMessage.svelte:<details class=\"block tool interface-message\" class:ckpt-frozen={restore !== null} data-role=\"user\" bind:this={root} use:reportNode={onRoot}>",
    "components/transcript/UserMessage.svelte:<div class=\"message-row user-message-row\" data-role=\"user\" bind:this={root} use:reportNode={onRoot}>",
  ]);
});
