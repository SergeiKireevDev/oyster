<script>
  import {
    bookmarkCountLabel, layoutThreadTimeline, TIMELINE_BOOKMARK_GAP, TIMELINE_BOOKMARK_WIDTH, TIMELINE_CONTENT_OFFSET, TIMELINE_HEAD_HEIGHT, TIMELINE_HEAD_WIDTH, unreadAnswers,
  } from "../../features/threads/threadModel.js";
  import { scrollIntoViewWhen } from "../../lib/modalDomAdapters.js";
  import { formatRelativeTime } from "../../lib/relativeTime.js";
  import { getUiActionRegistry } from "../../runtime/uiActionContext.js";
  import { THREAD_NAVIGATE_ACTION } from "../../runtime/uiActionNames.js";
  import { closeModalState } from "../../stores/modal.js";
  import { threadView } from "../../stores/threads.js";

  /**
   * The family of the open session drawn as a timeline, the way a commit graph
   * is: the main conversation runs straight down as a line with one dot per
   * reply, and every thread branches off to the right at the reply it quotes,
   * with a line and dots of its own. A dot opens its session at that reply; the
   * bookmarks of a reply sit beside its dot and do the same. Lines and dots
   * are one heatmap of recency: a reply written just now is red, one from the
   * last hour yellow, and they cool to grey over a week; a line shades from
   * one reply's colour to the next, and a branch has the colour of the moment
   * its thread was opened. Each line starts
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
  const HEAT_GLOW = 0.75;
  let zoom = $state(1);

  const layout = $derived(layoutThreadTimeline($threadView, { currentSessionKey: $threadView.sessionKey, now: Date.now() }));
  const canvasWidth = $derived(layout.width + PADDING_PX * 2);
  const canvasHeight = $derived(layout.height + PADDING_PX * 2);
  const unread = $derived(unreadAnswers($threadView));
  const zoomLabel = $derived(`${Math.round(zoom * 100)}%`);
  const nodes = $derived(new Map(layout.nodes.map((node) => [node.id, { ...node, title: nodeTitle(node), meta: nodeMeta(node) }])));
  const heads = $derived(layout.rows.filter((row) => row.type === "head").map((row) => ({ ...row, node: nodes.get(row.nodeId), color: heatColor(row.heat) })));
  const lanes = $derived(layout.lanes.map((lane) => ({ ...lane, shade: `linear-gradient(to bottom, ${heatColor(lane.from)}, ${heatColor(lane.to)})` })));
  const edges = $derived(layout.edges.map((edge) => ({ ...edge, color: heatColor(edge.heat) })));
  const replies = $derived(layout.rows.filter((row) => row.type === "reply").map((row) => ({ ...row, title: replyTitle(row, nodes.get(row.nodeId)), color: heatColor(row.heat) })));
  const heated = $derived(layout.rows.some((row) => row.heat !== null));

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
    const age = row.timestamp === null ? "" : ` · ${formatRelativeTime(row.timestamp)}`;
    return `Go to reply ${row.ordinal} of ${row.of} in ${where}${age}${threads}`;
  }

  /** Cold grey up to yellow at the middle of the scale, then on to red; a neutral grey when the time is unknown. */
  function heatColor(heat) {
    if (heat === null) return "var(--heat-none)";
    const percent = (share) => `${Math.round(share * 100)}%`;
    return heat < 0.5
      ? `color-mix(in srgb, var(--yellow) ${percent(heat * 2)}, var(--heat-cold))`
      : `color-mix(in srgb, var(--red) ${percent(heat * 2 - 1)}, var(--yellow))`;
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
    {#if heated}
      <span class="thread-heat-legend" title="Colour tells how recently a reply was written: red within the last minute, yellow within the hour, grey after a week">
        older <span class="thread-heat-scale" aria-hidden="true"></span> recent
      </span>
    {/if}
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
              {#each edges as edge (edge.id)}
                <path style:stroke={edge.color} d={edge.path} />
              {/each}
            </g>
          </svg>
          {#each lanes as lane (lane.id)}
            <span
              class="thread-lane"
              class:current={lane.current}
              style:left={`${lane.x + PADDING_PX}px`}
              style:top={`${lane.y1 + PADDING_PX}px`}
              style:height={`${lane.y2 - lane.y1}px`}
              style:background={lane.shade}
              aria-hidden="true"
            ></span>
          {/each}
          {#each heads as head (head.id)}
            <span class="thread-head-mark" class:current={head.node.current} style:--lane={head.color} style:left={`${head.x + PADDING_PX}px`} style:top={`${head.y + PADDING_PX}px`} aria-hidden="true"></span>
            <button
              type="button"
              class={`thread-node ${head.node.kind} status-${head.node.status}`}
              style:--lane={head.color}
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
              class="thread-reply-dot"
              class:branching={reply.threads > 0}
              class:bookmarked={reply.bookmarks.length > 0}
              class:hot={reply.heat !== null && reply.heat >= HEAT_GLOW}
              style:--lane={reply.color}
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
    --heat-cold: color-mix(in srgb, var(--muted) 55%, var(--border));
    --heat-none: color-mix(in srgb, var(--text) 62%, var(--border));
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

  .thread-heat-legend {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-inline-end: auto;
    color: var(--muted);
    font-size: 11px;
  }

  .thread-heat-scale {
    width: 72px;
    height: 8px;
    border-radius: 999px;
    background: linear-gradient(to right, var(--heat-cold), var(--yellow), var(--red));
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

  .thread-tree-edges { position: absolute; inset: 0; }

  .thread-tree-edges path {
    fill: none;
    stroke-linecap: round;
    stroke-width: 2;
  }

  /* A stretch of a session's line, shaded from the colour of the mark above to the one below. */
  .thread-lane {
    position: absolute;
    width: 2px;
    border-radius: 1px;
    transform: translateX(-50%);
    pointer-events: none;
  }

  .thread-lane.current { width: 3px; }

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
  .thread-reply-dot.hot::before { box-shadow: 0 0 0 2px color-mix(in srgb, var(--bg) 55%, var(--panel)), 0 0 9px 2px var(--lane); }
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
