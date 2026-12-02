<script>
  import { onDestroy } from "svelte";
  import { createFrameScheduler } from "../../lib/frameScheduler.js";
  import { reportNode } from "../../lib/nodeReporter.js";
  import { blockIsCurrent, paintSelectedBlock, replyBlocksAt, sameBlock } from "../../lib/threadBlockSelectionDom.js";
  import { clearTextSelection, placeReplyToolbar, readReplySelection } from "../../lib/threadSelectionDom.js";
  import { findBookmark, nextBlockSelection, THREAD_QUESTIONS } from "../../features/threads/threadModel.js";
  import { getUiActionRegistry } from "../../runtime/uiActionContext.js";
  import { THREAD_BOOKMARK_ACTION, THREAD_START_ACTION } from "../../runtime/uiActionNames.js";
  import { threadBlockSelected, threadDraft, threadPending, threadView } from "../../stores/threads.js";
  import { transcriptItems } from "../../stores/transcriptItems.js";

  /**
   * The row of question buttons shown next to a passage selected inside a reply.
   * It floats over the transcript, positioned within the scroller's parent.
   *
   * A passage is selected by dragging over text, or on a touch screen by one
   * tap: the tap selects the sentence under the finger, and tapping the
   * selected block again (or the widen button) grows it to the paragraph, list
   * item or table cell around it, then to the whole list, row or table.
   *
   * @typedef {object} Props
   * @property {HTMLElement | null} [scroller] the scrolling transcript viewport
   */

  /** @type {Props} */
  let { scroller = null } = $props();

  const uiActions = getUiActionRegistry();
  const harnesses = Array.isArray(globalThis.__OYSTER_RUNTIME_CONFIG__?.harnesses) ? globalThis.__OYSTER_RUNTIME_CONFIG__.harnesses : [];

  /** @type {{ entry: Element, quote: string, top: number, left: number, last: boolean, wider: string | null } | null} */
  let selected = $state(null);
  // Plain bindings: none of these drives rendering.
  let toolbar = null;
  let pressing = false;
  // The tapped block: its reply, the chain of blocks around the tap, and which of them is selected.
  let block = null;
  // What the pointer that is down started as; a click does not report these everywhere.
  let press = { touch: false, hadSelection: false };

  // "entry" harnesses fork at any finished reply; "tip" harnesses copy the whole session and need it idle.
  const forkMode = $derived(harnesses.find((harness) => harness.id === ($threadView.harness ?? "pi"))?.threadFork ?? null);
  const blocked = $derived(Boolean(selected) && $threadView.busy && (forkMode === "tip" || selected.last));
  const hint = $derived(blocked ? "Available once the reply has finished" : "Open a thread about the selected text");
  // The selected passage is already bookmarked: the button lets go of the bookmark instead.
  const bookmarked = $derived(Boolean(selected) && Boolean(findBookmark($threadView.bookmarks, {
    sessionKey: $threadView.sessionKey, anchorEntryId: selected.entry.dataset?.entryId ?? null, quote: selected.quote,
  })));
  const bookmarkLabel = $derived(bookmarked ? "Remove the bookmark" : "Bookmark the selected text");
  const visible = $derived(Boolean(selected) && Boolean(forkMode) && !$threadDraft);

  // A press on the toolbar may collapse the selection before the click lands
  // (touch browsers); the captured selection stays put until the press ends.
  function measure() {
    if (pressing) return;
    const selection = scroller?.ownerDocument.getSelection();
    // Dragging over text takes over from a tapped block, and a re-rendered reply drops it.
    if (block && ((selection && !selection.isCollapsed) || !blockIsCurrent(scroller, block))) selectBlock(null);
    if (!block) {
      const found = placeReplyToolbar(scroller, toolbar, readReplySelection(scroller));
      selected = found && { ...found, wider: null };
      return;
    }
    const level = block.levels[block.index];
    const found = placeReplyToolbar(scroller, toolbar, { entry: block.entry, quote: level.quote, rect: level.range.getBoundingClientRect() });
    const wider = block.levels[block.index + 1]?.kind ?? null;
    // The widen button comes and goes with the levels left: place the resized toolbar again.
    if (found && Boolean(wider) !== Boolean(selected?.wider)) measurement.schedule();
    selected = found && { ...found, wider };
  }

  function selectBlock(next) {
    block = next;
    threadBlockSelected.set(Boolean(next));
    paintSelectedBlock(scroller?.ownerDocument, next?.levels[next.index].range ?? null);
  }

  const measurement = createFrameScheduler(measure);
  // Re-rendering the transcript drops a selection without any selection event: look again.
  const stopWatchingTranscript = transcriptItems.subscribe(() => measurement.schedule());
  onDestroy(() => {
    stopWatchingTranscript();
    measurement.cancel();
    selectBlock(null);
  });

  // The toolbar's size is only known once it has rendered: place it again then.
  function toolbarMounted(node) {
    toolbar = node;
    measurement.schedule();
  }

  // Keep the text selected while a button is pressed; a default mousedown would collapse it.
  function keepSelection(event) {
    event.preventDefault();
    pressing = true;
  }

  function releasePress() {
    if (!pressing) return;
    pressing = false;
    measurement.schedule();
  }

  function pointerPressed(event) {
    const selection = scroller?.ownerDocument.getSelection();
    press = { touch: event.pointerType === "touch" || event.pointerType === "pen", hadSelection: Boolean(selection && !selection.isCollapsed) };
  }

  // One tap on a reply selects the block under it; a tap anywhere else lets go of it.
  function tapped(event) {
    if (toolbar?.contains(event.target)) return;
    const { touch, hadSelection } = press;
    press = { touch: false, hadSelection: false };
    const selection = scroller?.ownerDocument.getSelection();
    // A mouse selects by dragging. A tap that dismisses a text selection, or lands in one, is not a new choice.
    const blocks = touch && !hadSelection && selection?.isCollapsed && forkMode && !$threadDraft
      ? replyBlocksAt(scroller, event.target, { x: event.clientX, y: event.clientY })
      : null;
    if (!blocks && !block) return;
    selectBlock(nextBlockSelection(block, blocks, sameBlock));
    measurement.schedule();
  }

  function widen() {
    if (!block || block.index + 1 >= block.levels.length) return;
    selectBlock({ ...block, index: block.index + 1 });
    measurement.schedule();
  }

  // A bookmark is only a note on a saved reply: unlike a question it needs no idle agent.
  function bookmark() {
    if (!selected) return;
    const { entry, quote } = selected;
    clearTextSelection(scroller);
    selectBlock(null);
    selected = null;
    uiActions.invoke(THREAD_BOOKMARK_ACTION, { element: entry, quote });
  }

  function ask(question) {
    if (!selected || blocked || $threadPending) return;
    const { entry, quote } = selected;
    clearTextSelection(scroller);
    selectBlock(null);
    selected = null;
    uiActions.invoke(THREAD_START_ACTION, { element: entry, quote, question });
  }
</script>

<svelte:document onselectionchange={measurement.schedule} onscrollcapture={measurement.schedule} onpointerdowncapture={pointerPressed} onpointerup={releasePress} onpointercancel={releasePress} onclick={tapped} />

{#if visible}
  <div
    class="thread-toolbar"
    role="toolbar"
    tabindex="-1"
    aria-label="Ask about the selected text"
    title={hint}
    style:top={`${selected.top}px`}
    style:left={`${selected.left}px`}
    use:reportNode={toolbarMounted}
    onpointerdown={keepSelection}
  >
    {#if selected.wider}
      <button type="button" class="thread-widen" aria-label={`Widen the selection to the ${selected.wider}`} title={`Widen to the ${selected.wider}`} onclick={widen}>
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M6 2H2v4M10 14h4v-4M2 2l4.5 4.5M14 14L9.5 9.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" /></svg>
      </button>
    {/if}
    {#each THREAD_QUESTIONS as question (question.id)}
      <button type="button" class="thread-question" disabled={blocked || $threadPending} onclick={() => ask(question.id)}>{question.label}</button>
    {/each}
    <button type="button" class="thread-bookmark" class:bookmarked aria-pressed={bookmarked} aria-label={bookmarkLabel} title={bookmarkLabel} onclick={bookmark}>
      <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M4 2.5h8v11.2L8 10.8l-4 2.9z" fill={bookmarked ? "currentColor" : "none"} stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" /></svg>
    </button>
  </div>
{/if}

<style>
  .thread-toolbar {
    position: absolute;
    z-index: 14;
    display: flex;
    gap: 2px;
    padding: 4px;
    border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border));
    border-radius: 11px;
    background: var(--panel-2);
    box-shadow: 0 10px 28px color-mix(in srgb, var(--bg) 62%, transparent);
    user-select: none;
    -webkit-user-select: none;
  }

  .thread-question {
    min-height: 30px;
    padding: 4px 11px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font: 600 12.5px/1.3 inherit;
    white-space: nowrap;
    cursor: pointer;
  }

  .thread-widen {
    display: grid;
    min-width: 30px;
    min-height: 30px;
    place-items: center;
    margin-inline-end: 2px;
    padding: 0;
    border: 0;
    border-inline-end: 1px solid var(--border);
    border-radius: 8px 0 0 8px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }

  .thread-bookmark {
    display: grid;
    min-width: 30px;
    min-height: 30px;
    place-items: center;
    margin-inline-start: 2px;
    padding: 0;
    border: 0;
    border-inline-start: 1px solid var(--border);
    border-radius: 0 8px 8px 0;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }

  .thread-bookmark.bookmarked { color: var(--yellow); }
  .thread-question:hover:not(:disabled), .thread-widen:hover, .thread-bookmark:hover { background: var(--accent-dim); }
  .thread-widen:hover, .thread-bookmark:hover:not(.bookmarked) { color: var(--text); }
  .thread-question:disabled { color: var(--muted); cursor: not-allowed; }
  .thread-question:focus-visible, .thread-widen:focus-visible, .thread-bookmark:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

  @media (max-width: 760px) {
    .thread-question { min-height: 38px; padding-inline: 13px; }
    .thread-widen, .thread-bookmark { min-width: 38px; min-height: 38px; }
  }
</style>
