/**
 * A reply's rendered Markdown read as nested blocks, so that one tap can select
 * a passage to open a thread about: the tapped sentence first, then the
 * paragraph, list item or table cell around it, then the list, row or table
 * around that. A code block is one block.
 *
 * Blocks are plain DOM ranges: nothing is added to the rendered Markdown, and
 * the selected one is tinted through the CSS Custom Highlight API.
 */
import { normalizeQuote, sentenceAt, splitSentences } from "../features/threads/threadModel.js";
import { REPLY_SELECTOR, REPLY_TEXT_SELECTOR } from "./threadSelectionDom.js";

const HIGHLIGHT_NAME = "thread-block";
const MARKDOWN_SELECTOR = `${REPLY_TEXT_SELECTOR} .sanitized-markdown`;
// A tap on these does its own thing (a link, a diagram's gestures) or holds nothing quotable.
const INERT_SELECTOR = "a, button, summary, input, textarea, select, label, img, video, audio, .mermaid-diagram, .math-block";
const BLOCK_KINDS = Object.freeze({
  P: "paragraph", LI: "list item", UL: "list", OL: "list", TD: "cell", TH: "cell", TR: "row", TABLE: "table",
  PRE: "code block", BLOCKQUOTE: "quote", H1: "heading", H2: "heading", H3: "heading", H4: "heading", H5: "heading", H6: "heading",
});
// Blocks whose content is running text, which splits into sentences.
const PROSE_TAGS = new Set(["P", "LI", "TD", "TH", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6"]);
const BLOCK_SELECTOR = Object.keys(BLOCK_KINDS).join(",");
const TEXT_AND_ELEMENT_FILTER = 5; // NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT
const TEXT_NODE = 3;

/** A code block's language label sits beside its `pre`: a tap on either means the code. */
function blockElementOf(element) {
  if (element.classList.contains("codeblock")) return element.querySelector("pre");
  return BLOCK_KINDS[element.tagName] ? element : null;
}

function elementLevel(element) {
  const range = element.ownerDocument.createRange();
  range.selectNodeContents(element);
  // innerText keeps the line breaks between items, rows and cells that the text nodes lack.
  return { kind: BLOCK_KINDS[element.tagName], range, quote: normalizeQuote(element.innerText ?? element.textContent) };
}

function caretAt(doc, point) {
  if (!point) return null;
  const position = doc.caretPositionFromPoint?.(point.x, point.y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = doc.caretRangeFromPoint?.(point.x, point.y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

/** The text of a prose block with `<br>` read as a line break, and where each text node starts in it. */
function proseText(block) {
  const walker = block.ownerDocument.createTreeWalker(block, TEXT_AND_ELEMENT_FILTER);
  const spans = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === TEXT_NODE) {
      spans.push({ node, start: text.length });
      text += node.data;
    } else if (node.tagName === "BR") {
      text += "\n";
    }
  }
  return { text, spans };
}

/** The sentence of `block` under the tapped point, when the block has more than one. */
function sentenceLevel(block, point) {
  if (!PROSE_TAGS.has(block.tagName) || block.querySelector(BLOCK_SELECTOR)) return null;
  const caret = caretAt(block.ownerDocument, point);
  const { text, spans } = proseText(block);
  const tapped = caret && spans.find((span) => span.node === caret.node);
  if (!tapped) return null;
  const sentences = splitSentences(text);
  if (sentences.length < 2) return null;
  const sentence = sentenceAt(sentences, tapped.start + caret.offset);
  // A sentence starts and ends on a character, and every character but a line break has a text node.
  const spanOf = (index) => spans.findLast((span) => span.start <= index);
  const first = spanOf(sentence.start);
  const last = spanOf(sentence.end - 1);
  const range = block.ownerDocument.createRange();
  range.setStart(first.node, sentence.start - first.start);
  range.setEnd(last.node, sentence.end - last.start);
  return { kind: "sentence", range, quote: normalizeQuote(text.slice(sentence.start, sentence.end)) };
}

/**
 * The blocks around a tap on `target` at viewport `point`, smallest first,
 * with the reply (`entry`) they belong to. Returns null when the tap is not on
 * the quotable text of a reply inside `scroller`.
 */
export function replyBlocksAt(scroller, target, point = null) {
  const element = target?.nodeType === TEXT_NODE ? target.parentElement : target;
  const markdown = element?.closest?.(MARKDOWN_SELECTOR);
  const entry = markdown?.closest(REPLY_SELECTOR);
  if (!entry || !scroller?.contains(entry) || element.closest(INERT_SELECTOR)) return null;
  const blocks = [];
  for (let current = element; current && current !== markdown; current = current.parentElement) {
    const block = blockElementOf(current);
    if (block && !blocks.includes(block)) blocks.push(block);
  }
  if (!blocks.length) return null;
  const levels = [];
  for (const level of [sentenceLevel(blocks[0], point), ...blocks.map(elementLevel)]) {
    // A list of one item or a row of one cell adds nothing to the block inside it.
    if (level?.quote && level.quote !== levels.at(-1)?.quote) levels.push(level);
  }
  return levels.length ? { entry, levels } : null;
}

export function sameBlock(a, b) {
  return a.range.startContainer === b.range.startContainer && a.range.startOffset === b.range.startOffset
    && a.range.endContainer === b.range.endContainer && a.range.endOffset === b.range.endOffset;
}

/** Whether a selected block still stands: re-rendering a reply removes its nodes and collapses the range. */
export function blockIsCurrent(scroller, selection) {
  const level = selection?.levels[selection.index];
  return Boolean(level) && !level.range.collapsed && selection.entry.isConnected && Boolean(scroller?.contains(selection.entry));
}

/** Tint the selected block's `range`, or remove the tint when there is none. Best effort: older browsers show no tint. */
export function paintSelectedBlock(doc, range) {
  const view = doc?.defaultView;
  const registry = view?.CSS?.highlights;
  if (!registry || typeof view.Highlight !== "function") return;
  if (range) registry.set(HIGHLIGHT_NAME, new view.Highlight(range));
  else registry.delete(HIGHLIGHT_NAME);
}
