/**
 * Tint the passages a reply's threads quote, in place, without touching the
 * rendered Markdown: the CSS Custom Highlight API paints ranges that live
 * outside the DOM tree. It is a best-effort decoration. A quote that cannot be
 * found exactly once in the reply (reflowed, ambiguous, or truncated) is simply
 * left unmarked, and browsers without the API show no highlight at all.
 *
 * With a mouse, a tinted passage is also a link to its thread: a highlight is
 * not an element, so clicks on the reply are tested against the marked ranges.
 */

const THREAD_HIGHLIGHT = "thread-quote";
const MIN_QUOTE_CHARS = 3;
const REPLY_TEXT_SELECTOR = '[data-assistant-part="text"]';
const TEXT_NODE_FILTER = 4; // NodeFilter.SHOW_TEXT
// Controls inside a reply keep their own clicks.
const OWN_CLICK_SELECTOR = "a, button, summary, input, textarea, select";
const MOUSE_MEDIA = "(hover: hover) and (pointer: fine)";

/**
 * Find `quote` in the concatenated text of `textNodes`, ignoring whitespace: a
 * selection reads block boundaries as line breaks that no text node contains.
 * Returns the range boundaries, or null when the quote is absent or occurs
 * more than once.
 */
export function locateQuote(textNodes, quote) {
  const needle = String(quote ?? "").replace(/\s+/g, "");
  if (needle.length < MIN_QUOTE_CHARS) return null;
  let haystack = "";
  const positions = [];
  textNodes.forEach((node, nodeIndex) => {
    const text = node.textContent ?? "";
    for (let offset = 0; offset < text.length; offset++) {
      if (/\s/.test(text[offset])) continue;
      haystack += text[offset];
      positions.push([nodeIndex, offset]);
    }
  });
  const start = haystack.indexOf(needle);
  if (start === -1 || haystack.indexOf(needle, start + 1) !== -1) return null;
  const [startNode, startOffset] = positions[start];
  const [endNode, endOffset] = positions[start + needle.length - 1];
  return { startNode: textNodes[startNode], startOffset, endNode: textNodes[endNode], endOffset: endOffset + 1 };
}

function replyTextNodes(reply) {
  const nodes = [];
  for (const part of reply.querySelectorAll(REPLY_TEXT_SELECTOR)) {
    const walker = reply.ownerDocument.createTreeWalker(part, TEXT_NODE_FILTER);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
  }
  return nodes;
}

/**
 * Svelte action for the thread list rendered directly after a reply: marks
 * the passages in that reply which `quotes` were taken from, and removes its
 * marks again when the list goes away. A mouse click on a marked passage calls
 * `onOpen` with the position of its quote in `quotes`; `titles` holds the
 * tooltip shown over each. `name` picks the highlight the marks are painted
 * with (see `::highlight()` in style.css), the thread tint by default.
 */
export function highlightThreadQuotes(node, options) {
  const view = node.ownerDocument.defaultView;
  const registry = view?.CSS?.highlights;
  if (!registry || typeof view.Highlight !== "function") return {};
  let current = options ?? {};
  const name = current.name ?? THREAD_HIGHLIGHT;
  let marks = [];
  let linked = null;
  let frame = null;

  /** Which marked passage a mouse event is over, as a position in `quotes`, or -1. */
  function markAt(event) {
    // A touch selects a block instead (see threadBlockSelectionDom.js).
    const mouse = event.pointerType ? event.pointerType === "mouse" : Boolean(view.matchMedia?.(MOUSE_MEDIA).matches);
    if (!mouse || event.target?.closest?.(OWN_CLICK_SELECTOR)) return -1;
    const over = (rect) => event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
    return marks.find((mark) => Array.from(mark.range.getClientRects(), over).includes(true))?.index ?? -1;
  }

  function point(event) {
    const index = markAt(event);
    linked.style.cursor = index === -1 ? "" : "pointer";
    if (index === -1) linked.removeAttribute("title");
    else if (current.titles?.[index]) linked.setAttribute("title", current.titles[index]);
  }

  function follow(event) {
    // Dragging over a marked passage selects its text; only a plain click follows the link.
    if (event.defaultPrevented || !node.ownerDocument.getSelection?.()?.isCollapsed) return;
    const index = markAt(event);
    if (index !== -1) current.onOpen?.(index);
  }

  function clear() {
    const highlight = registry.get(name);
    for (const mark of marks) highlight?.delete(mark.range);
    marks = [];
    if (!linked) return;
    linked.removeEventListener("click", follow);
    linked.removeEventListener("mousemove", point);
    linked.style.cursor = "";
    linked.removeAttribute("title");
    linked = null;
  }

  function apply() {
    clear();
    const reply = node.previousElementSibling;
    const list = current.quotes;
    if (!reply || !list?.length) return;
    const textNodes = replyTextNodes(reply);
    let highlight = registry.get(name);
    if (!highlight) {
      highlight = new view.Highlight();
      registry.set(name, highlight);
    }
    list.forEach((quote, index) => {
      const found = locateQuote(textNodes, quote);
      if (!found) return;
      const range = node.ownerDocument.createRange();
      range.setStart(found.startNode, found.startOffset);
      range.setEnd(found.endNode, found.endOffset);
      highlight.add(range);
      marks.push({ range, index });
    });
    if (!marks.length || (!current.onOpen && !current.titles)) return;
    linked = reply;
    linked.addEventListener("click", follow);
    linked.addEventListener("mousemove", point);
  }

  function schedule() {
    if (frame !== null) view.cancelAnimationFrame(frame);
    // The reply's Markdown is in place one frame after the list mounts or changes.
    frame = view.requestAnimationFrame(() => {
      frame = null;
      apply();
    });
  }

  schedule();
  return {
    update(next) {
      current = next ?? {};
      schedule();
    },
    destroy() {
      if (frame !== null) view.cancelAnimationFrame(frame);
      clear();
    },
  };
}
