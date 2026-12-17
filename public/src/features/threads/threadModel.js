/**
 * Pure view-model helpers for threads: a thread is a forked session anchored
 * to a passage quoted from a reply. The server returns one flat family (the
 * root session plus every thread under it); everything here derives rows,
 * breadcrumbs and the graph from that list without touching the DOM.
 */

/** The buttons offered on a selection. `other` asks the user to type the question. */
export const THREAD_QUESTIONS = Object.freeze([
  Object.freeze({ id: "why", label: "Why?" }),
  Object.freeze({ id: "what", label: "What?" }),
  Object.freeze({ id: "how", label: "How?" }),
  Object.freeze({ id: "other", label: "Other…" }),
]);

/** The server rejects longer quotes; a selection past this is trimmed with an ellipsis. */
export const THREAD_QUOTE_MAX_CHARS = 4000;
const SNIPPET_MAX_CHARS = 72;
// The timeline: one column per nesting level, one row per session head or reply.
const TIMELINE_LANE_WIDTH = 30;
const TIMELINE_DOT_RADIUS = 9;
// From a dot's centre to what is drawn beside it.
export const TIMELINE_CONTENT_OFFSET = 18;
// A head shows up to two lines of the quoted passage, then the question and activity.
export const TIMELINE_HEAD_HEIGHT = 64;
export const TIMELINE_HEAD_WIDTH = 320;
const TIMELINE_HEADING_MAX_CHARS = 160;
const TIMELINE_REPLY_HEIGHT = 26;
export const TIMELINE_BOOKMARK_WIDTH = 150;
export const TIMELINE_BOOKMARK_GAP = 6;

export const EMPTY_THREAD_FAMILY = Object.freeze({
  sessionKey: null,
  rootSessionKey: null,
  currentThreadId: null,
  root: null,
  threads: Object.freeze([]),
  bookmarks: Object.freeze([]),
});

export function quoteSnippet(quote, maxChars = SNIPPET_MAX_CHARS) {
  const compact = String(quote ?? "").replace(/\s+/g, " ").trim();
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1).trimEnd()}…` : compact;
}

/** Normalize a raw selection into the quote sent to the server. */
export function normalizeQuote(text, maxChars = THREAD_QUOTE_MAX_CHARS) {
  const quote = String(text ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return quote.length > maxChars ? `${quote.slice(0, maxChars - 1).trimEnd()}…` : quote;
}

/** Threads opened directly on `sessionKey`, grouped by the reply they are anchored to. */
export function threadsByAnchor(threads, sessionKey) {
  const groups = new Map();
  if (!sessionKey) return groups;
  for (const thread of threads ?? []) {
    if (thread.parentSessionKey !== sessionKey || !thread.anchorEntryId) continue;
    if (!groups.has(thread.anchorEntryId)) groups.set(thread.anchorEntryId, []);
    groups.get(thread.anchorEntryId).push(thread);
  }
  return groups;
}

/** Bookmarks made in `sessionKey`, grouped by the reply they quote. */
export function bookmarksByAnchor(bookmarks, sessionKey) {
  const groups = new Map();
  if (!sessionKey) return groups;
  for (const bookmark of bookmarks ?? []) {
    if (bookmark.sessionKey !== sessionKey || !bookmark.anchorEntryId) continue;
    if (!groups.has(bookmark.anchorEntryId)) groups.set(bookmark.anchorEntryId, []);
    groups.get(bookmark.anchorEntryId).push(bookmark);
  }
  return groups;
}

/**
 * The bookmark of `quote` in `sessionKey`, if there is one. Until a reply's
 * entry id is known (`anchorEntryId` null) the quote alone identifies it.
 */
export function findBookmark(bookmarks, { sessionKey, anchorEntryId = null, quote }) {
  return (bookmarks ?? []).find((bookmark) => bookmark.sessionKey === sessionKey && bookmark.quote === quote
    && (!anchorEntryId || bookmark.anchorEntryId === anchorEntryId)) ?? null;
}

/** "2 bookmarks", or an empty string when there are none. */
export function bookmarkCountLabel(count) {
  return count > 0 ? `${count} bookmark${count === 1 ? "" : "s"}` : "";
}

/** Ancestors of a thread from the outermost down to the thread itself. */
export function threadPath(threads, threadId) {
  const bySessionKey = new Map((threads ?? []).map((thread) => [thread.sessionKey, thread]));
  const path = [];
  const seen = new Set();
  let current = (threads ?? []).find((thread) => thread.id === threadId) ?? null;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.unshift(current);
    current = bySessionKey.get(current.parentSessionKey) ?? null;
  }
  return path;
}

/** A thread and everything nested beneath it. */
export function threadSubtreeIds(threads, threadId) {
  const start = (threads ?? []).find((thread) => thread.id === threadId);
  if (!start) return new Set();
  const ids = new Set([start.id]);
  const pending = [start.sessionKey];
  while (pending.length) {
    const parentKey = pending.pop();
    for (const thread of threads) {
      if (thread.parentSessionKey !== parentKey || ids.has(thread.id)) continue;
      ids.add(thread.id);
      pending.push(thread.sessionKey);
    }
  }
  return ids;
}

/** Whether any thread of a root session is working or holds an unopened result. */
export function threadFamilyActivity(runners, rootSessionKey) {
  let busy = false;
  let unread = false;
  if (!rootSessionKey) return { busy, unread };
  for (const runner of runners ?? []) {
    if (runner.thread?.rootSessionKey !== rootSessionKey) continue;
    busy ||= Boolean(runner.alive && runner.busy);
    unread ||= Boolean(runner.attentionUnread);
  }
  return { busy, unread };
}

/** The session key of the root a runner belongs to: its own, or its thread's root. */
export function runnerRootSessionKey(runner) {
  return runner?.thread?.rootSessionKey ?? runner?.sessionKey ?? null;
}

/**
 * The sessions of a family holding an answer nobody has opened yet, the main
 * conversation first: what the tree lists next to the graph. A session that is
 * working again is not listed until that answer arrives.
 */
export function unreadAnswers(family) {
  const root = family?.root ? [{ ...family.root, id: "root", kind: "root", label: family.root.name || "Session", quote: "" }] : [];
  return [...root, ...(family?.threads ?? []).map((thread) => ({ ...thread, kind: "thread" }))]
    .filter((node) => nodeStatus(node) === "unread")
    .map((node) => ({ id: node.id, kind: node.kind, sessionKey: node.sessionKey, label: node.label, snippet: quoteSnippet(node.quote, 54) }));
}

function nodeStatus(node) {
  if (node.alive && node.busy) return "busy";
  if (node.attentionUnread) return "unread";
  return node.alive ? "idle" : "dormant";
}

// Ages are compared in minutes, on a logarithmic scale.
const HEAT_UNIT_MS = 60_000;
// How much of a moment's heat is its rank among the family's moments; the rest is its age.
const HEAT_RANK_SHARE = 0.5;

/**
 * Where a moment sits between the oldest and the newest moment of a family,
 * from 0 (the oldest) to 1 (the newest), or null when its time is unknown.
 * Heat is relative to the family, not to the clock: the newest reply is the
 * hottest however long ago it was written.
 *
 * Two readings are blended. By age, on a logarithmic scale of the time since
 * the newest moment, so what happened shortly before it is told apart. And by
 * rank among the family's moments (`times`, sorted), which spreads the
 * colours over the replies evenly: a burst of replies after a long silence
 * does not turn everything either red or grey.
 */
export function replyHeat(timestamp, { oldest, newest, times = [] }) {
  if (!Number.isFinite(timestamp) || !Number.isFinite(newest)) return null;
  const span = Math.max(0, newest - oldest);
  if (!span) return 1;
  const age = Math.min(span, Math.max(0, newest - timestamp));
  const byAge = 1 - Math.log1p(age / HEAT_UNIT_MS) / Math.log1p(span / HEAT_UNIT_MS);
  if (times.length < 2) return byAge;
  // The moments at or before this one, as a share of the others.
  let earlier = 0;
  while (earlier < times.length && times[earlier] <= timestamp) earlier++;
  const byRank = Math.max(0, earlier - 1) / (times.length - 1);
  return HEAT_RANK_SHARE * byRank + (1 - HEAT_RANK_SHARE) * byAge;
}

/** The moments of a family, sorted, with the oldest and newest: every listed reply and every thread's creation. */
export function familyTimeRange(family) {
  const moments = [family?.root, ...(family?.threads ?? [])].flatMap((session) => [
    Date.parse(session?.createdAt ?? ""),
    ...(Array.isArray(session?.replies) ? session.replies.map((reply) => reply?.timestamp) : []),
  ]).filter(Number.isFinite);
  const times = [...new Set(moments)].sort((left, right) => left - right);
  return { oldest: times[0] ?? null, newest: times.at(-1) ?? null, times };
}

/**
 * The family as a timeline, drawn like a commit graph: every session is a
 * vertical lane, the root in the first column and each thread one column to
 * the right of the session it was opened from. A lane starts with the
 * session's head (its label) and continues with one dot per reply; a thread
 * branches off right below the reply it quotes. Every row holds exactly one
 * head or dot, so whatever is drawn to the right of it (a head's label, a
 * reply's bookmarks) never meets another lane.
 *
 * A reply the family does not list (the replies were not fetched, or the
 * anchor is no longer in the transcript) still gets a dot, after the listed
 * ones, so a thread or bookmark is never dropped. Coordinates are the centres
 * of the heads and dots, in pixels.
 *
 * Everything carries a heat (see `replyHeat`; null when the time is unknown)
 * relative to the newest moment of the family, so lines and dots can be
 * coloured as one heatmap of recency: a
 * dot has its reply's, a head the time its session started (a thread's
 * creation, the main conversation's first reply), a lane is cut into segments
 * that run from the heat of one mark to the heat of the next, and a branch
 * has its thread's.
 */
export function layoutThreadTimeline(family, { currentSessionKey = null } = {}) {
  if (!family?.root) return { nodes: [], rows: [], lanes: [], edges: [], width: 0, height: 0 };
  const range = familyTimeRange(family);
  const root = { ...family.root, id: "root", kind: "root", label: family.root.name || "Session", quote: "" };
  const childrenByParent = new Map();
  for (const thread of family.threads ?? []) {
    if (!childrenByParent.has(thread.parentSessionKey)) childrenByParent.set(thread.parentSessionKey, []);
    childrenByParent.get(thread.parentSessionKey).push({ ...thread, kind: "thread" });
  }
  const bookmarksBySession = new Map();
  for (const bookmark of family.bookmarks ?? []) {
    if (!bookmarksBySession.has(bookmark.sessionKey)) bookmarksBySession.set(bookmark.sessionKey, []);
    bookmarksBySession.get(bookmark.sessionKey).push({ id: bookmark.id, anchorEntryId: bookmark.anchorEntryId, quote: bookmark.quote, snippet: quoteSnippet(bookmark.quote, 40) });
  }

  const nodes = [];
  const rows = [];
  const lanes = [];
  const edges = [];
  const visited = new Set();
  let height = 0;
  let width = 0;
  const addRow = (row, rowHeight, contentWidth) => {
    row.y = height + rowHeight / 2;
    height += rowHeight;
    width = Math.max(width, row.x + (contentWidth ? TIMELINE_CONTENT_OFFSET + contentWidth : TIMELINE_DOT_RADIUS));
    rows.push(row);
    return row;
  };
  // A branch is only the turn out of the parent's lane; the lane itself is drawn down to it. Returns where it leaves.
  const branch = (from, child, depth) => {
    const head = place(child, depth + 1);
    const bend = Math.min(TIMELINE_LANE_WIDTH / 2, head.y - from.y);
    edges.push({
      id: `${from.nodeId}:${child.id}`,
      heat: head.heat,
      path: `M${from.x},${head.y - bend} Q${from.x},${head.y} ${from.x + bend},${head.y} H${head.x}`,
    });
    return head.y - bend;
  };
  const place = (node, depth) => {
    visited.add(node.sessionKey);
    const children = (childrenByParent.get(node.sessionKey) ?? []).filter((child) => !visited.has(child.sessionKey));
    for (const child of children) visited.add(child.sessionKey);
    const bookmarks = bookmarksBySession.get(node.sessionKey) ?? [];
    const timeByEntry = new Map((Array.isArray(node.replies) ? node.replies : []).filter((reply) => reply?.entryId).map((reply) => [reply.entryId, reply.timestamp ?? null]));
    const anchors = [...children, ...bookmarks].map((item) => item.anchorEntryId).filter(Boolean);
    const replyIds = [...new Set([...timeByEntry.keys(), ...anchors])];
    const x = depth * TIMELINE_LANE_WIDTH + TIMELINE_DOT_RADIUS;
    const started = node.kind === "root" ? timeByEntry.values().next().value ?? null : Date.parse(node.createdAt ?? "");
    const heat = replyHeat(started, range);
    const placed = {
      id: node.id,
      kind: node.kind,
      sessionKey: node.sessionKey,
      anchorEntryId: node.anchorEntryId ?? null,
      label: node.label,
      snippet: quoteSnippet(node.quote, 54),
      // What a head is titled with: the passage a thread is about, the name of the main conversation.
      heading: node.kind === "root" ? node.label : quoteSnippet(node.quote, TIMELINE_HEADING_MAX_CHARS) || node.label,
      messages: node.messages ?? null,
      replies: replyIds.length,
      bookmarks: bookmarks.length,
      depth,
      heat,
      status: nodeStatus(node),
      current: node.sessionKey === currentSessionKey,
    };
    nodes.push(placed);
    const head = addRow({ id: `${node.id}:head`, type: "head", nodeId: node.id, sessionKey: node.sessionKey, heat, x, y: 0 }, TIMELINE_HEAD_HEIGHT, TIMELINE_HEAD_WIDTH);
    let last = head;
    // How far down the lane must reach for its last branch to leave it.
    let tail = 0;
    const segment = (from, to) => lanes.push({ id: `${from.id}>${to.id}`, nodeId: node.id, current: placed.current, x, y1: from.y, y2: to.y, from: from.heat, to: to.heat });
    // A thread without a known reply to hang from leaves from the head of its parent.
    for (const child of children.filter((candidate) => !candidate.anchorEntryId)) tail = Math.max(tail, branch(head, child, depth));
    replyIds.forEach((entryId, index) => {
      const marks = bookmarks.filter((bookmark) => bookmark.anchorEntryId === entryId);
      const branches = children.filter((child) => child.anchorEntryId === entryId);
      const row = addRow({
        id: `${node.id}:${entryId}`,
        type: "reply",
        nodeId: node.id,
        sessionKey: node.sessionKey,
        entryId,
        ordinal: index + 1,
        of: replyIds.length,
        threads: branches.length,
        bookmarks: marks,
        timestamp: timeByEntry.get(entryId) ?? null,
        heat: replyHeat(timeByEntry.get(entryId) ?? null, range),
        x,
        y: 0,
      }, TIMELINE_REPLY_HEIGHT, marks.length * (TIMELINE_BOOKMARK_WIDTH + TIMELINE_BOOKMARK_GAP));
      segment(last, row);
      last = row;
      for (const child of branches) tail = Math.max(tail, branch(row, child, depth));
    });
    if (tail > last.y) lanes.push({ id: `${last.id}>`, nodeId: node.id, current: placed.current, x, y1: last.y, y2: tail, from: last.heat, to: last.heat });
    return head;
  };
  place(root, 0);
  return { nodes, rows, lanes, edges, width, height };
}

/**
 * Read a text selection as a thread anchor. The selection must lie inside the
 * rendered text of a single reply; `entryOf` maps a node to that reply's
 * element (or null) so the DOM lookup stays with the caller.
 */
export function readThreadSelection(selection, entryOf) {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const quote = normalizeQuote(selection.toString());
  if (!quote) return null;
  const range = selection.getRangeAt(0);
  const entry = entryOf(range.startContainer);
  if (!entry || entry !== entryOf(range.endContainer)) return null;
  return { entry, quote, rect: range.getBoundingClientRect() };
}

const SENTENCE_BREAK = /[.!?…。！？]+["'”’)\]]*(?:\s+|$)|\n+/g;

function sentenceBreaks(text, Segmenter) {
  if (typeof Segmenter === "function") {
    let end = 0;
    return Array.from(new Segmenter(undefined, { granularity: "sentence" }).segment(text), (part) => (end += part.segment.length));
  }
  // Browsers without Intl.Segmenter: break after closing punctuation and at line breaks.
  return [...Array.from(text.matchAll(SENTENCE_BREAK), (match) => match.index + match[0].length), text.length];
}

/**
 * The sentences of `text` as `{ start, end }` offsets without the whitespace
 * around them. A line break always ends a sentence.
 */
export function splitSentences(text, Segmenter = globalThis.Intl?.Segmenter) {
  const source = String(text ?? "");
  const sentences = [];
  let from = 0;
  for (const to of sentenceBreaks(source, Segmenter)) {
    const piece = source.slice(from, to);
    const body = piece.trim();
    if (body) {
      const start = from + piece.indexOf(body);
      sentences.push({ start, end: start + body.length });
    }
    from = Math.max(from, to);
  }
  return sentences;
}

/** The sentence a caret at `offset` belongs to: the one it is in, else the next one, else the last. */
export function sentenceAt(sentences, offset) {
  return sentences.find((sentence) => offset <= sentence.end) ?? sentences.at(-1) ?? null;
}

/**
 * One tap selects a block of a reply. `tapped` is the tapped point's chain of
 * blocks from the smallest (a sentence) to the largest (a whole list or
 * table). A tap outside the selected block selects the smallest block there;
 * a tap on the selected block widens it one level, and past the widest level
 * clears it. `sameBlock` tells whether two levels cover the same passage.
 */
export function nextBlockSelection(current, tapped, sameBlock) {
  if (!tapped?.levels?.length) return null;
  const selected = current?.levels?.[current.index] ?? null;
  const at = selected ? tapped.levels.findIndex((level) => sameBlock(level, selected)) : -1;
  if (at === -1) return { entry: tapped.entry, levels: tapped.levels, index: 0 };
  return at + 1 < tapped.levels.length ? { entry: tapped.entry, levels: tapped.levels, index: at + 1 } : null;
}
