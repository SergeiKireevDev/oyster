<script>
  import {
    bookmarkCountLabel, layoutThreadTimeline, TIMELINE_BOOKMARK_GAP, TIMELINE_BOOKMARK_WIDTH, TIMELINE_CONTENT_OFFSET, TIMELINE_HEAD_HEIGHT, TIMELINE_HEAD_WIDTH, unreadAnswers,
  } from "../../features/threads/threadModel.js";
  import { scrollIntoViewWhen } from "../../lib/modalDomAdapters.js";
  import { getUiActionRegistry } from "../../runtime/uiActionContext.js";
  import { THREAD_NAVIGATE_ACTION } from "../../runtime/uiActionNames.js";
  import { closeModalState } from "../../stores/modal.js";
  import { threadView } from "../../stores/threads.js";

  /**
   * The family of the open session drawn as a timeline, the way a commit graph
   * is: the main conversation runs straight down as a line with one dot per
   * reply, and every thread branches off to the right at the reply it quotes,
   * with a line and dots of its own. A dot opens its session at that reply; the
   * bookmarks of a reply sit beside its dot and do the same. Each line starts
   * with the session's label, which opens the session: a thread is titled with
   * the passage it quotes, its question beside it as a pill. The canvas scrolls
   * natively (so touch panning works) and scales with the zoom controls; the
   * open session's label is scrolled into view when the timeline appears.
   *
   * The dialog takes the whole screen it is given (see `#modal:has(.thread-tree)`
   * in style.css). Answers nobody has opened yet are listed beside the timeline,
   * or above it on a narrow screen; a row opens its session like a label does.
   */
  const ZOOM_STEP = 0.2;
  const ZOOM_MIN = 0.4;
  const ZOOM_MAX = 1.6;
  const PADDING_PX = 24;
  const STATUS_LABELS = Object.freeze({ busy: "working", unread: "new reply", idle: "running", dormant: "" });

  const uiActions = getUiActionRegistry();
  let zoom = $state(1);

  const layout = $derived(layoutThreadTimeline($threadView, { currentSessionKey: $threadView.sessionKey }));
  const canvasWidth = $derived(layout.width + PADDING_PX * 2);
  const canvasHeight = $derived(layout.height + PADDING_PX * 2);
  const unread = $derived(unreadAnswers($threadView));
  const zoomLabel = $derived(`${Math.round(zoom * 100)}%`);
  const nodes = $derived(new Map(layout.nodes.map((node) => [node.id, { ...node, title: nodeTitle(node), meta: nodeMeta(node) }])));
  const heads = $derived(layout.rows.filter((row) => row.type === "head").map((row) => ({ ...row, node: nodes.get(row.nodeId) })));
  const replies = $derived(layout.rows.filter((row) => row.type === "reply").map((row) => ({ ...row, title: replyTitle(row, nodes.get(row.nodeId)) })));

  function nodeMeta(node) {
    const bookmarks = bookmarkCountLabel(node.bookmarks);
    const size = node.replies ? `${node.replies} repl${node.replies === 1 ? "y" : "ies"}` : "";
    if (node.kind === "root") return ["Main conversation", size, bookmarks].filter(Boolean).join(" · ");
    return [size || "no reply yet", bookmarks, STATUS_LABELS[node.status]].filter(Boolean).join(" · ");
  }

  function nodeTitle(node) {
    const place = node.current ? " (open now)" : "";
    return node.kind === "root" ? `Main conversation: ${node.label}${place}` : `Thread: ${node.label} — “${node.snippet}”${place}`;
  }

  function replyTitle(row, node) {
    const where = node.kind === "root" ? "the main conversation" : `“${node.label}”`;
    const threads = row.threads ? ` · ${row.threads} thread${row.threads === 1 ? "" : "s"}` : "";
    return `Go to reply ${row.ordinal} of ${row.of} in ${where}${threads}`;
  }

  const open = (node) => uiActions.invoke(THREAD_NAVIGATE_ACTION, { sessionKey: node.sessionKey });
  const openReply = (row) => uiActions.invoke(THREAD_NAVIGATE_ACTION, { sessionKey: row.sessionKey, entryId: row.entryId });
  const zoomBy = (delta) => { zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round((zoom + delta) * 10) / 10)); };
  const zoomOut = () => zoomBy(-ZOOM_STEP);
  const zoomIn = () => zoomBy(ZOOM_STEP);
  const resetZoom = () => { zoom = 1; };
</script>

<div class="thread-tree">
  <!-- Always reachable: on a phone the tree fills the screen, leaving no backdrop to tap and no Escape key. -->
  <div class="thread-tree-bar">
    {#if nodes.size > 1}
      <div class="thread-tree-controls" role="group" aria-label="Zoom">
        <button type="button" aria-label="Zoom out" disabled={zoom <= ZOOM_MIN} onclick={zoomOut}>−</button>
        <button type="button" class="thread-tree-zoom" title="Reset zoom" onclick={resetZoom}>{zoomLabel}</button>
        <button type="button" aria-label="Zoom in" disabled={zoom >= ZOOM_MAX} onclick={zoomIn}>+</button>
      </div>
    {/if}
    <button type="button" class="thread-tree-close" data-modal-cancel aria-label="Close thread tree" title="Close" onclick={closeModalState}>✕</button>
  </div>
  {#if nodes.size <= 1}
    <p class="thread-tree-empty">No threads yet. Select text in a reply and pick a question to open one.</p>
  {:else}
    <div class="thread-tree-body">
    {#if unread.length}
      <section class="thread-unread" aria-labelledby="threadUnreadTitle">
        <h3 id="threadUnreadTitle">Unread answers <span class="thread-unread-count">{unread.length}</span></h3>
        <ul>
          {#each unread as answer (answer.id)}
            <li>
              <button type="button" class="thread-unread-row" title={`Open: ${answer.label}`} onclick={() => open(answer)}>
                <span class="thread-unread-label"><span class="thread-unread-dot" aria-hidden="true"></span>{answer.label}</span>
                <span class="thread-unread-quote">{answer.kind === "root" ? "Main conversation" : `“${answer.snippet}”`}</span>
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    <div class="thread-tree-viewport">
      <div class="thread-tree-sizer">
        <div class="thread-tree-scaled" style:width={`${canvasWidth * zoom}px`} style:height={`${canvasHeight * zoom}px`}>
        <div class="thread-tree-canvas" style:width={`${canvasWidth}px`} style:height={`${canvasHeight}px`} style:transform={`scale(${zoom})`}>
          <svg class="thread-tree-edges" width={canvasWidth} height={canvasHeight} aria-hidden="true">
            <g transform={`translate(${PADDING_PX} ${PADDING_PX})`}>
              {#each layout.lanes as lane (lane.id)}
                <line class={`tone-${lane.tone}`} class:current={lane.current} x1={lane.x} y1={lane.y1} x2={lane.x} y2={lane.y2} />
              {/each}
              {#each layout.edges as edge (edge.id)}
                <path class={`tone-${edge.tone}`} d={edge.path} />
              {/each}
            </g>
          </svg>
          {#each heads as head (head.id)}
            <span class={`thread-head-mark tone-${head.tone}`} class:current={head.node.current} style:left={`${head.x + PADDING_PX}px`} style:top={`${head.y + PADDING_PX}px`} aria-hidden="true"></span>
            <button
              type="button"
              class={`thread-node ${head.node.kind} status-${head.node.status} tone-${head.tone}`}
              class:current={head.node.current}
              aria-current={head.node.current ? "page" : undefined}
              title={head.node.title}
              style:left={`${head.x + TIMELINE_CONTENT_OFFSET + PADDING_PX}px`}
              style:top={`${head.y - TIMELINE_HEAD_HEIGHT / 2 + PADDING_PX}px`}
              style:width={`${TIMELINE_HEAD_WIDTH}px`}
              style:height={`${TIMELINE_HEAD_HEIGHT}px`}
              use:scrollIntoViewWhen={head.node.current}
              onclick={() => open(head.node)}
            >
              <span class="thread-node-label">{head.node.kind === "root" ? head.node.heading : `“${head.node.heading}”`}</span>
              <span class="thread-node-heading">
                <span class="thread-node-dot" aria-hidden="true"></span>
                {#if head.node.kind === "thread"}<span class="thread-node-pill">{head.node.label}</span>{/if}
                <span class="thread-node-meta">{head.node.meta}</span>
              </span>
            </button>
          {/each}
          {#each replies as reply (reply.id)}
            <button
              type="button"
              class={`thread-reply-dot tone-${reply.tone}`}
              class:branching={reply.threads > 0}
              class:bookmarked={reply.bookmarks.length > 0}
              aria-label={reply.title}
              title={reply.title}
              style:left={`${reply.x + PADDING_PX}px`}
              style:top={`${reply.y + PADDING_PX}px`}
              onclick={() => openReply(reply)}
            ></button>
            {#each reply.bookmarks as bookmark, index (bookmark.id)}
              <button
                type="button"
                class="thread-node-bookmark"
                title={`Go to the bookmark: “${bookmark.quote}”`}
                style:left={`${reply.x + TIMELINE_CONTENT_OFFSET + index * (TIMELINE_BOOKMARK_WIDTH + TIMELINE_BOOKMARK_GAP) + PADDING_PX}px`}
                style:top={`${reply.y + PADDING_PX}px`}
                style:width={`${TIMELINE_BOOKMARK_WIDTH}px`}
                onclick={() => openReply(reply)}
              >
                <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 2.5h8v11.2L8 10.8l-4 2.9z" fill="currentColor" /></svg>
                <span>{bookmark.snippet}</span>
              </button>
            {/each}
          {/each}
        </div>
        </div>
      </div>
    </div>
    </div>
  {/if}
</div>

<style>
  .thread-tree {
    display: flex;
    min-height: 0;
    flex: 1;
    flex-direction: column;
    gap: 10px;
  }

  .thread-tree-body {
    display: flex;
    min-height: 0;
    flex: 1;
    gap: 10px;
  }

  .thread-unread {
    display: flex;
    width: 240px;
    min-height: 0;
    flex: none;
    flex-direction: column;
    gap: 6px;
    order: 1;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: 12px;
  }

  .thread-unread h3 {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0;
    color: var(--text-secondary);
    font-size: 12px;
    font-weight: 650;
  }

  .thread-unread-count {
    padding: 0 6px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--bg);
    font-size: 10.5px;
    line-height: 1.6;
  }

  .thread-unread ul {
    display: flex;
    min-height: 0;
    margin: 0;
    padding: 0;
    flex-direction: column;
    gap: 2px;
    overflow-y: auto;
    list-style: none;
    overscroll-behavior: contain;
  }

  .thread-unread-row {
    display: flex;
    width: 100%;
    min-width: 0;
    flex-direction: column;
    gap: 1px;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: start;
    cursor: pointer;
  }

  .thread-unread-row:hover { border-color: var(--border); background: var(--surface-hover); }
  .thread-unread-row:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

  .thread-unread-label {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    font-weight: 650;
  }

  .thread-unread-dot { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--accent); }

  .thread-unread-quote {
    overflow: hidden;
    color: var(--text-secondary);
    font-size: 11.5px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .thread-tree-bar {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 12px;
  }

  .thread-tree-close {
    display: grid;
    width: 32px;
    height: 30px;
    flex: none;
    place-items: center;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
  }

  .thread-tree-close:hover { border-color: var(--accent); background: var(--surface-hover); }
  .thread-tree-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  .thread-tree-empty { margin: 8px 0; color: var(--muted); font-size: 13.5px; }

  .thread-tree-controls {
    display: flex;
    gap: 4px;
  }

  .thread-tree-controls button {
    min-width: 32px;
    height: 30px;
    padding: 0 8px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: transparent;
    color: var(--text);
    font: 600 13px/1 inherit;
    cursor: pointer;
  }

  .thread-tree-controls button:hover:not(:disabled) { border-color: var(--accent); }
  .thread-tree-controls button:disabled { color: var(--muted); cursor: not-allowed; }
  .thread-tree-zoom { min-width: 54px; font-variant-numeric: tabular-nums; }

  .thread-tree-viewport {
    min-width: 0;
    min-height: 0;
    flex: 1;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: color-mix(in srgb, var(--bg) 55%, var(--panel));
    overscroll-behavior: contain;
  }

  /* The timeline starts in the corner, where its first line does. */
  .thread-tree-sizer {
    display: flex;
    width: max-content;
    min-width: 100%;
    min-height: 100%;
  }

  /* Reserves the scaled size so native scrolling covers the whole zoomed tree. */
  .thread-tree-scaled { flex: none; }

  .thread-tree-canvas {
    position: relative;
    transform-origin: 0 0;
  }

  /* One colour per line: the main conversation's, then five that threads take in turn. */
  .tone-0 { --lane: color-mix(in srgb, var(--text) 62%, var(--border)); }
  .tone-1 { --lane: var(--accent); }
  .tone-2 { --lane: var(--green); }
  .tone-3 { --lane: var(--yellow); }
  .tone-4 { --lane: var(--red); }
  .tone-5 { --lane: color-mix(in srgb, var(--accent) 50%, var(--green)); }

  .thread-tree-edges { position: absolute; inset: 0; }

  .thread-tree-edges line,
  .thread-tree-edges path {
    fill: none;
    stroke: var(--lane);
    stroke-linecap: round;
    stroke-width: 2;
  }

  .thread-tree-edges line.current { stroke-width: 3; }

  /* Where a line starts: a ring beside the session's label. */
  .thread-head-mark {
    position: absolute;
    width: 14px;
    height: 14px;
    box-sizing: border-box;
    border: 3px solid var(--lane);
    border-radius: 50%;
    background: var(--panel);
    transform: translate(-50%, -50%);
    pointer-events: none;
  }

  .thread-head-mark.current { background: var(--lane); box-shadow: 0 0 0 3px color-mix(in srgb, var(--lane) 28%, transparent); }

  /* A reply: the dot is small, the button around it is big enough to press. */
  .thread-reply-dot {
    position: absolute;
    display: grid;
    width: 22px;
    height: 22px;
    padding: 0;
    place-items: center;
    border: 0;
    border-radius: 50%;
    background: transparent;
    transform: translate(-50%, -50%);
    cursor: pointer;
  }

  .thread-reply-dot::before {
    width: 12px;
    height: 12px;
    box-sizing: border-box;
    border-radius: 50%;
    background: var(--lane);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--bg) 55%, var(--panel));
    content: "";
    transition: transform .12s ease;
  }

  .thread-reply-dot.branching::before { width: 14px; height: 14px; }
  .thread-reply-dot.bookmarked::before { border: 2px solid var(--yellow); }
  .thread-reply-dot:hover::before { transform: scale(1.5); }
  .thread-reply-dot:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

  .thread-node-bookmark {
    position: absolute;
    display: flex;
    height: 20px;
    min-width: 0;
    align-items: center;
    gap: 5px;
    padding: 0 7px;
    border: 1px solid color-mix(in srgb, var(--yellow) 30%, var(--border));
    border-radius: 7px;
    background: color-mix(in srgb, var(--yellow) 7%, var(--panel-2));
    color: var(--text-secondary);
    font: inherit;
    font-size: 11px;
    text-align: start;
    transform: translateY(-50%);
    cursor: pointer;
  }

  .thread-node-bookmark svg { flex: none; color: var(--yellow); }
  .thread-node-bookmark span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .thread-node-bookmark:hover { border-color: var(--yellow); color: var(--text); }
  .thread-node-bookmark:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  /* A session's label, beside the start of its line. */
  .thread-node {
    position: absolute;
    display: flex;
    box-sizing: border-box;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
    padding: 4px 9px;
    overflow: hidden;
    border: 1px solid transparent;
    border-radius: 9px;
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: start;
    cursor: pointer;
    transition: border-color .14s ease, background .14s ease;
  }

  .thread-node:hover { border-color: var(--lane); background: var(--surface-hover); }
  .thread-node:focus-visible, .thread-tree-controls button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  .thread-node.current {
    border-color: var(--lane);
    background: color-mix(in srgb, var(--lane) 12%, var(--panel-2));
  }

  .thread-node-heading { display: flex; min-width: 0; align-items: center; gap: 6px; }

  .thread-node-dot {
    width: 7px;
    height: 7px;
    flex: none;
    border-radius: 50%;
    background: var(--stopped, var(--muted));
  }

  .status-idle .thread-node-dot { background: var(--green); }
  .status-busy .thread-node-dot { background: var(--yellow); }
  .status-unread .thread-node-dot { background: var(--accent); }

  /* As much of the title as two lines hold. */
  .thread-node-label {
    display: -webkit-box;
    overflow: hidden;
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.3;
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }

  .thread-node-pill,
  .thread-node-meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* The question asked about the passage. */
  .thread-node-pill {
    max-width: 55%;
    flex: 0 1 auto;
    padding: 0 7px;
    border: 1px solid color-mix(in srgb, var(--lane) 45%, var(--border));
    border-radius: 999px;
    background: color-mix(in srgb, var(--lane) 14%, transparent);
    font-size: 10.5px;
    font-weight: 650;
    line-height: 1.55;
  }

  .thread-node-meta { min-width: 0; flex: 1 1 0; color: var(--muted); font-size: 10.5px; }

  @media (max-width: 760px) {
    .thread-tree-body { flex-direction: column; }
    .thread-unread { width: auto; max-height: 30%; order: 0; padding: 8px; }
    .thread-unread-row { min-height: 40px; justify-content: center; }
    .thread-tree-controls button { min-width: 38px; height: 36px; }
    .thread-tree-close { width: 44px; height: 36px; font-size: 16px; }
  }

  @media (prefers-reduced-motion: reduce) {
    .thread-node, .thread-reply-dot::before { transition: none; }
  }
</style>
