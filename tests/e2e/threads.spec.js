// Threads: selecting text in a reply offers question buttons; a question forks
// the session into a thread that opens in place of the transcript, stays out
// of the session list, and is reachable from the reply, the thread header and
// the tree behind the composer's tree button.

import { test, expect } from "@playwright/test";
import { api, login, sendPrompt } from "./lib/harness.js";
import { ensureContainer, teardownContainer } from "./lib/reset.js";

test.beforeEach(async () => { await ensureContainer(); });
test.afterEach(() => { teardownContainer(); });

const REPLY_TEXT = '.assistant-entry[data-role="assistant"] [data-assistant-part="text"] .md';

/**
 * The transcript is re-rendered from the saved session shortly after a turn
 * ends, which drops any selection. Wait until the newest reply's element has
 * survived a few checks, as a reader who finished reading before selecting.
 */
async function transcriptSettled(page) {
  await expect.poll(() => page.evaluate((selector) => {
    const newest = [...document.querySelectorAll(selector)].at(-1) ?? null;
    const state = window.__threadsSpecSettle ??= { node: null, stable: 0 };
    state.stable = newest && newest === state.node ? state.stable + 1 : 0;
    state.node = newest;
    return state.stable;
  }, REPLY_TEXT), { intervals: [400], timeout: 20000 }).toBeGreaterThanOrEqual(4);
}

/** Select `text` inside the newest reply that contains it, as a user dragging over it would. */
async function selectReplyText(page, text) {
  await transcriptSettled(page);
  await page.evaluate(([selector, needle]) => {
    const part = [...document.querySelectorAll(selector)].findLast((element) => element.textContent.includes(needle));
    if (!part) throw new Error(`no reply contains: ${needle}`);
    const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.textContent.indexOf(needle);
      if (index === -1) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + needle.length);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    throw new Error(`reply text is split across nodes: ${needle}`);
  }, [REPLY_TEXT, text]);
  await expect(page.getByRole("toolbar", { name: "Ask about the selected text" })).toBeVisible();
}

/** Where `text` is on screen inside the newest reply that contains it. */
async function pointOnReplyText(page, text) {
  return page.evaluate(([selector, needle]) => {
    const part = [...document.querySelectorAll(selector)].findLast((element) => element.textContent.includes(needle));
    if (!part) throw new Error(`no reply contains: ${needle}`);
    const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.textContent.indexOf(needle);
      if (index === -1) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + needle.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    throw new Error(`reply text is split across nodes: ${needle}`);
  }, [REPLY_TEXT, text]);
}

const ask = (page, question) => page.getByRole("toolbar", { name: "Ask about the selected text" }).getByRole("button", { name: question, exact: true }).click();
const header = (page) => page.locator(".thread-header");
const crumbs = (page) => header(page).locator(".thread-crumb");
const sessionPath = (page) => new URL(page.url()).pathname;

async function agentIdle(page) {
  await expect(page.locator("#connDot")).toHaveClass(/\bok\b/);
  await expect(page.locator("#connDot")).not.toHaveClass(/\bbusy\b/);
}

/** The thread's own transcript: its question, then at least one reply. */
async function expectThreadAnswered(page, question) {
  await expect(page.locator('#messages [data-role="user"]').last()).toContainText(question);
  await expect.poll(() => page.locator("#messages .msg.assistant").count()).toBeGreaterThan(0);
  await agentIdle(page);
}

/**
 * Record the most user messages the transcript ever shows at once from now on.
 * A message drawn twice is corrected by the next transcript reload, so only a
 * running maximum catches it.
 */
async function watchUserMessages(page) {
  await page.evaluate(() => {
    const transcript = document.querySelector("#messages");
    const count = () => transcript.querySelectorAll('[data-role="user"]').length;
    window.__threadsSpecMostUserMessages = count();
    new MutationObserver(() => {
      window.__threadsSpecMostUserMessages = Math.max(window.__threadsSpecMostUserMessages, count());
    }).observe(transcript, { childList: true, subtree: true });
  });
}
const mostUserMessages = (page) => page.evaluate(() => window.__threadsSpecMostUserMessages);

const threadSessions = async () => (await api("GET", "/sessions?all=1")).json.sessions.filter((session) => session.thread);

test("a question about selected text opens a thread that lives inside its session", async ({ page }) => {
  await login(page);
  await sendPrompt(page, "Reply with exactly the word Supercalifragilistic");
  const rootPath = sessionPath(page);

  // Selecting text in a reply offers the three presets and a free-form question.
  await selectReplyText(page, "Supercalifragilistic");
  await expect(page.locator(".thread-question")).toHaveText(["Why?", "What?", "How?", "Other…"]);
  await watchUserMessages(page);
  await ask(page, "Why?");

  // The thread replaces the transcript: where it hangs, what it is about, and only its own messages.
  await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Why?"]);
  await expect(header(page).locator(".thread-quote")).toHaveText("Supercalifragilistic");
  await expectThreadAnswered(page, "Why? Explain the reasoning behind the quoted passage.");
  await expect(page.locator('#messages [data-role="user"]')).toHaveCount(1);
  // The question was never drawn twice while the thread opened.
  expect(await mostUserMessages(page)).toBe(1);
  expect(sessionPath(page)).not.toBe(rootPath);

  // It never becomes a session of its own in the list; its session's row stays the current one.
  await expect(page.locator("#sessions .session-sidebar-entry")).toHaveCount(1);
  await expect(page.locator("#sessions .session-sidebar-entry.current")).toHaveCount(1);
  await expect(page.locator("#sessions .session-sidebar-child-sessions")).toHaveCount(0);
  await expect(page.locator("#threadTreeBtn .thread-tree-count")).toHaveText("1");
  expect(await threadSessions()).toHaveLength(1);

  // The conversation it inherited is one click away, above the thread.
  await header(page).getByRole("button", { name: "Show earlier context (2 messages)" }).click();
  await expect(page.locator('#messages [data-role="user"]')).toHaveCount(2);
  await expect(page.locator('#messages [data-role="user"]').first()).toContainText("Reply with exactly the word Supercalifragilistic");

  // Browser Back returns to the reply the thread hangs from.
  await page.goBack();
  await expect(header(page)).toHaveCount(0);
  await expect.poll(() => sessionPath(page)).toBe(rootPath);
  const pill = page.locator(".thread-pill");
  await expect(pill).toContainText("1 thread");
  await expect(page.locator(".msg-flash")).toContainText("Supercalifragilistic");
  // The quoted passage is tinted in place in the reply.
  await expect.poll(() => page.evaluate(() => [...(CSS.highlights.get("thread-quote") ?? [])].map((range) => range.toString()))).toEqual(["Supercalifragilistic"]);

  // With a mouse the tinted passage is a link to its thread.
  // The reply is still scrolling into view after Back: aim again until the click lands on the passage.
  await expect(async () => {
    const quoted = await pointOnReplyText(page, "Supercalifragilistic");
    await page.mouse.move(quoted.x, quoted.y);
    await expect(page.locator('.assistant-entry[data-role="assistant"]').last()).toHaveAttribute("title", "Open thread: Why?", { timeout: 1000 });
    await page.mouse.click(quoted.x, quoted.y);
    await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Why?"], { timeout: 2000 });
  }).toPass({ timeout: 30000 });
  await page.goBack();
  await expect(header(page)).toHaveCount(0);

  // The reply lists its threads; a row opens the thread again.
  await pill.click();
  const row = page.locator(".thread-row-open");
  await expect(row.locator(".thread-row-label")).toHaveText("Why?");
  await expect(row.locator(".thread-row-quote")).toHaveText("“Supercalifragilistic”");
  await row.click();
  await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Why?"]);
  await expectThreadAnswered(page, "Why? Explain the reasoning");

  // Threads nest: a question inside the thread hangs from the thread.
  await selectReplyText(page, "Supercalifragilistic");
  await ask(page, "How?");
  await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Why?", "How?"]);
  await expectThreadAnswered(page, "How does this work?");
  await expect(page.locator("#sessions .session-sidebar-entry")).toHaveCount(1);

  // The tree shows the whole family and opens any node.
  await page.locator("#threadTreeBtn").click();
  const nodes = page.locator(".thread-node");
  // The tree takes the whole window, and everything here has been read.
  const dialog = await page.locator("#modal").boundingBox();
  const viewport = page.viewportSize();
  expect(dialog.width).toBeGreaterThan(viewport.width - 40);
  expect(dialog.height).toBeGreaterThan(viewport.height - 40);
  await expect(page.locator(".thread-unread")).toHaveCount(0);
  await expect(nodes).toHaveCount(3);
  // A timeline: each session is a line with a dot per reply, and a thread's line starts right of the one it left.
  const dots = page.locator(".thread-reply-dot");
  await expect(dots).toHaveCount(3);
  await expect(dots.first()).toHaveAttribute("title", /^Go to reply 1 of 1 in the main conversation · (just now|\dm ago) · 1 thread$/);
  // Lines and dots are a heatmap of recency within the family: its newest reply is the hottest.
  await expect(page.locator(".thread-reply-dot.hot").last()).toBeVisible();
  await expect(page.locator(".thread-heat-legend")).toBeVisible();
  const lanes = await page.locator(".thread-head-mark").evaluateAll((marks) => marks.map((mark) => mark.getBoundingClientRect()).map((box) => [box.x, box.y]));
  expect(lanes[1][0]).toBeGreaterThan(lanes[0][0]);
  expect(lanes[2][0]).toBeGreaterThan(lanes[1][0]);
  expect(lanes[2][1]).toBeGreaterThan(lanes[1][1]);
  // A thread is titled with the passage it quotes; its question is a pill beside it.
  await expect(page.locator(".thread-node.current .thread-node-label")).toHaveText("“Supercalifragilistic”");
  await expect(page.locator(".thread-node-pill")).toHaveText(["Why?", "How?"]);
  await expect(page.locator(".thread-node.root .thread-node-label")).toHaveText("Supercalifragilistic");
  await page.locator(".thread-node.root").click();
  await expect(page.locator("#overlay")).not.toHaveClass(/\bopen\b/);
  await expect(header(page)).toHaveCount(0);
  await expect.poll(() => sessionPath(page)).toBe(rootPath);
  await expect(page.locator(".thread-pill")).toContainText("1 thread");

  // The tree closes from its own button, without navigating.
  await page.locator("#threadTreeBtn").click();
  await page.getByRole("button", { name: "Close thread tree" }).click();
  await expect(page.locator("#overlay")).not.toHaveClass(/\bopen\b/);
  await expect.poll(() => sessionPath(page)).toBe(rootPath);

  // A breadcrumb leads back up from inside a thread.
  await page.locator("#threadTreeBtn").click();
  await page.locator(".thread-node", { hasText: "How?" }).click();
  await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Why?", "How?"]);
  await crumbs(page).filter({ hasText: "Why?" }).click();
  await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Why?"]);
  await expect(page.locator(".thread-pill")).toContainText("1 thread");

  // A dot opens its session at that reply.
  await page.locator("#threadTreeBtn").click();
  await page.locator(".thread-reply-dot").first().click();
  await expect(page.locator("#overlay")).not.toHaveClass(/\bopen\b/);
  await expect(header(page)).toHaveCount(0);
  await expect(page.locator(".msg-flash")).toContainText("Supercalifragilistic");
});

test("the bookmark button keeps a selected passage, and its session and tree count it", async ({ page }) => {
  await login(page);
  await sendPrompt(page, "Reply with exactly the word Supercalifragilistic");
  const toolbar = page.getByRole("toolbar", { name: "Ask about the selected text" });
  const tinted = () => page.evaluate(() => [...(CSS.highlights.get("thread-bookmark") ?? [])].map((range) => range.toString()));

  // The bookmark sits with the questions; it marks the passage in place and lists it under the reply.
  await selectReplyText(page, "Supercalifragilistic");
  await toolbar.getByRole("button", { name: "Bookmark the selected text" }).click();
  const pill = page.locator(".thread-pill");
  await expect(pill).toHaveText("1 bookmark");
  await expect.poll(tinted).toEqual(["Supercalifragilistic"]);
  expect(await threadSessions()).toHaveLength(0);
  await pill.click();
  await expect(page.locator(".bookmark-row .thread-row-quote")).toHaveText("“Supercalifragilistic”");

  // The session list counts the bookmarks of a session.
  expect((await api("GET", "/sessions?all=1")).json.sessions.map((session) => session.bookmarks)).toEqual([1]);
  await expect(page.locator("#sessions .session-sidebar-meta")).toContainText("1 bookmark");

  // A thread's own bookmarks count on its node of the tree, the session's on the root.
  await selectReplyText(page, "Supercalifragilistic");
  await ask(page, "Why?");
  await expectThreadAnswered(page, "Why? Explain the reasoning");
  await selectReplyText(page, "Supercalifragilistic");
  await toolbar.getByRole("button", { name: "Bookmark the selected text" }).click();
  await expect(page.locator(".thread-pill")).toHaveText("1 bookmark");
  await page.locator("#threadTreeBtn").click();
  await expect(page.locator(".thread-node.root .thread-node-meta")).toHaveText("Main conversation · 1 reply · 1 bookmark");
  await expect(page.locator(".thread-node.thread .thread-node-meta")).toContainText("1 bookmark");
  expect((await api("GET", "/sessions?all=1")).json.sessions.filter((session) => !session.thread).map((session) => session.bookmarks)).toEqual([2]);
  // A bookmark sits beside the dot of its reply, and jumps to that reply.
  const rootBookmark = page.locator(".thread-node-bookmark").first();
  await expect(page.locator(".thread-reply-dot.bookmarked")).toHaveCount(2);
  await expect(page.locator(".thread-node-bookmark")).toHaveText(["Supercalifragilistic", "Supercalifragilistic"]);
  await expect(rootBookmark).toHaveAttribute("title", "Go to the bookmark: “Supercalifragilistic”");
  await rootBookmark.click();
  await expect(header(page)).toHaveCount(0);
  await expect(page.locator(".msg-flash")).toContainText("Supercalifragilistic");
  await page.locator("#threadTreeBtn").click();
  await page.locator(".thread-node.thread").click();
  await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Why?"]);
  await expect(page.locator("#sessions .session-sidebar-meta")).toContainText("2 bookmarks");

  // Selecting a bookmarked passage offers to let go of it.
  await selectReplyText(page, "Supercalifragilistic");
  await toolbar.getByRole("button", { name: "Remove the bookmark" }).click();
  await expect(page.locator(".thread-pill")).toHaveCount(0);
  await expect.poll(tinted).toEqual([]);
});

test("the tree lists answers nobody has opened yet, and a row opens its thread", async ({ page }) => {
  await login(page);
  await sendPrompt(page, "Reply with exactly the word Supercalifragilistic");
  await selectReplyText(page, "Supercalifragilistic");
  await ask(page, "Why?");
  await expectThreadAnswered(page, "Why? Explain the reasoning");
  await page.goBack();
  await expect(header(page)).toHaveCount(0);

  // The thread answers a second question while the main conversation is open.
  const threadRunner = (await api("GET", "/runners")).json.runners.find((candidate) => candidate.thread);
  await api("POST", `/rpc?runner=${encodeURIComponent(threadRunner.id)}`, { type: "prompt", message: "Reply with exactly the word Later" });
  await expect(page.locator(".thread-pill .thread-status.unread")).toBeVisible();

  await page.locator("#threadTreeBtn").click();
  const unread = page.getByRole("region", { name: "Unread answers 1" });
  await expect(unread.locator(".thread-unread-row")).toHaveCount(1);
  await expect(unread.locator(".thread-unread-label")).toHaveText("Why?");
  await expect(unread.locator(".thread-unread-quote")).toHaveText("“Supercalifragilistic”");
  // On a phone the tree fills the screen too, with the list above it.
  await page.setViewportSize({ width: 390, height: 760 });
  const dialog = await page.locator("#modal").boundingBox();
  expect(dialog.width).toBeGreaterThan(390 - 20);
  expect(dialog.height).toBeGreaterThan(760 - 20);

  // Opening the answer reads it.
  await unread.locator(".thread-unread-row").click();
  await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Why?"]);
  await expect(page.locator('#messages [data-role="user"]')).toHaveCount(2);
  await expect(page.locator('#messages [data-role="user"]').last()).toContainText("Reply with exactly the word Later");
  await page.locator("#threadTreeBtn").click();
  await expect(page.locator(".thread-node")).toHaveCount(2);
  await expect(page.locator(".thread-unread")).toHaveCount(0);
});

test("Other… drafts a thread that is created on send, and deleting a thread removes what hangs from it", async ({ page }) => {
  await login(page);
  await sendPrompt(page, "Reply with exactly the word Supercalifragilistic");
  const rootPath = sessionPath(page);

  // A draft exists only in the browser until its question is sent.
  await selectReplyText(page, "Supercalifragilistic");
  await ask(page, "Other…");
  await expect(header(page)).toHaveClass(/\bdraft\b/);
  await expect(header(page).locator(".thread-quote")).toHaveText("Supercalifragilistic");
  await expect(page.locator("#input")).toHaveAttribute("placeholder", "Ask about the quoted passage…");
  await expect(page.locator("#input")).toBeFocused();
  expect(await threadSessions()).toHaveLength(0);
  await header(page).getByRole("button", { name: "Cancel" }).click();
  await expect(header(page)).toHaveCount(0);
  await expect(page.locator('#messages [data-role="user"]')).toHaveCount(1);
  expect(await threadSessions()).toHaveLength(0);
  expect(sessionPath(page)).toBe(rootPath);

  await selectReplyText(page, "Supercalifragilistic");
  await ask(page, "Other…");
  await page.fill("#input", "Is this word spelled correctly?");
  await page.click("#sendBtn");
  await expect(crumbs(page)).toHaveText(["Supercalifragilistic", "Is this word spelled correctly?"]);
  await expect(header(page)).not.toHaveClass(/\bdraft\b/);
  await expectThreadAnswered(page, "Is this word spelled correctly?");
  await expect(page.locator("#input")).toHaveValue("");

  // Hang a second thread from the first, then delete the first from the reply's row.
  await selectReplyText(page, "Supercalifragilistic");
  await ask(page, "What?");
  await expect(crumbs(page)).toHaveCount(3);
  await expectThreadAnswered(page, "What does the quoted passage mean?");
  expect(await threadSessions()).toHaveLength(2);

  await crumbs(page).first().click();
  await expect(header(page)).toHaveCount(0);
  await page.locator(".thread-pill").click();
  await page.locator(".thread-row").hover();
  await page.getByRole("button", { name: "Delete thread: Is this word spelled correctly?" }).click();
  await expect(page.locator("#mTitle")).toContainText("Delete thread “Is this word spelled correctly?");
  await expect(page.locator("#mBody")).toContainText("1 nested thread will be deleted with it");
  await page.locator("#overlay.open").getByRole("button", { name: "Yes", exact: true }).click();

  await expect(page.locator(".thread-pill")).toHaveCount(0);
  await expect(page.locator("#threadTreeBtn")).toHaveCount(0);
  await expect.poll(async () => (await threadSessions()).length).toBe(0);
  const remaining = (await api("GET", "/sessions?all=1")).json.sessions;
  expect(remaining).toHaveLength(1);
  await expect(page.locator("#sessions .session-sidebar-entry")).toHaveCount(1);
});

test("a Claude Code session forks from its end into a thread", async ({ page }) => {
  await login(page);
  const opened = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/open-session");
  await page.locator("#newSessionHere").click();
  await page.locator('.session-harness-popover button:has([data-harness="claude-code"])').click();
  const { runner } = await (await opened).json();
  expect(runner.harness).toBe("claude-code");
  // The mock CLI needs no login; dismiss the credential prompt a new Claude Code session raises.
  await expect(page.locator("#mTitle")).toHaveText("Credentials");
  await page.locator("#mActions").getByRole("button", { name: "Close", exact: true }).click();

  await sendPrompt(page, "CLAUDE-THREAD-ROOT explain the cache");
  await expect(page.locator(REPLY_TEXT).last()).toContainText("Mock Claude persisted: CLAUDE-THREAD-ROOT explain the cache");
  // The reply becomes quotable once Claude's own transcript has been mirrored into the session store.
  await expect.poll(async () => {
    const current = (await api("GET", "/runners")).json.runners.find((candidate) => candidate.id === runner.id);
    if (!current?.sessionKey) return 0;
    return (await api("GET", `/session-entries?key=${encodeURIComponent(current.sessionKey)}`)).json.entries?.length ?? 0;
  }, { timeout: 30000 }).toBe(2);

  await selectReplyText(page, "explain the cache");
  await watchUserMessages(page);
  await ask(page, "What?");
  await expect(header(page).locator(".thread-quote")).toHaveText("explain the cache");
  await expect(crumbs(page).last()).toHaveText("What?");
  // The fork carries the conversation: the mock echoes the thread's question back.
  await expect(page.locator(REPLY_TEXT).last()).toContainText("What does the quoted passage mean?");
  await agentIdle(page);
  expect(await mostUserMessages(page)).toBe(1);

  // The thread's own session is listed once Claude's transcript for it has been mirrored.
  await expect.poll(async () => (await threadSessions()).length, { timeout: 30000 }).toBe(1);
  const threads = await threadSessions();
  const threadRunner = (await api("GET", "/runners")).json.runners.find((candidate) => candidate.thread?.id === threads[0].thread.id);
  expect(threadRunner.harness).toBe("claude-code");
  expect(threadRunner.thread.rootSessionKey).toBe(threads[0].thread.rootSessionKey);

  // Its own transcript starts at the fork; the copied conversation is the earlier context.
  await expect(page.locator('#messages [data-role="user"]')).toHaveCount(1);
  await header(page).getByRole("button", { name: "Show earlier context (2 messages)" }).click();
  await expect(page.locator('#messages [data-role="user"]').first()).toContainText("CLAUDE-THREAD-ROOT explain the cache");
  await expect(page.locator("#sessions .session-sidebar-entry.current .harness-pill")).toHaveText("Claude Code");
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 760 } });

  const toolbar = (page) => page.getByRole("toolbar", { name: "Ask about the selected text" });
  const widen = (page, block) => toolbar(page).getByRole("button", { name: `Widen the selection to the ${block}` });
  /** The text of the block a tap selected, read from its tint. */
  const selectedBlock = (page) => page.evaluate(() => [...(CSS.highlights.get("thread-block") ?? [])][0]?.toString() ?? null);

  async function tapReplyText(page, text) {
    const point = await pointOnReplyText(page, text);
    // Two quick taps on one spot are a double tap, which selects a word: tap as a reader does, unhurried.
    await page.waitForTimeout(600);
    await page.touchscreen.tap(point.x, point.y);
  }

  test("one tap selects a block of a reply, tapping it again widens it, and its question opens a thread", async ({ page }) => {
    await login(page);
    await sendPrompt(page, "E2E_THREAD_BLOCKS");
    await transcriptSettled(page);

    // A sentence first, then the paragraph around it, then nothing.
    await tapReplyText(page, "filter");
    await expect.poll(() => selectedBlock(page)).toBe("Oysters filter the bay.");
    await expect(page.locator(".thread-question")).toHaveText(["Why?", "What?", "How?", "Other…"]);
    await expect(widen(page, "paragraph")).toBeVisible();
    await tapReplyText(page, "filter");
    await expect.poll(() => selectedBlock(page)).toBe("Tides follow the moon. Oysters filter the bay.");
    await expect(toolbar(page).getByRole("button", { name: /^Widen/ })).toHaveCount(0);
    await tapReplyText(page, "filter");
    await expect(toolbar(page)).toBeHidden();
    expect(await selectedBlock(page)).toBe(null);

    // A table cell widens to its row and to the table through the toolbar.
    await tapReplyText(page, "Otter");
    await expect.poll(() => selectedBlock(page)).toBe("Otter");
    await widen(page, "row").tap();
    await expect.poll(() => selectedBlock(page)).toBe("OtterRiver");
    await widen(page, "table").tap();
    await expect.poll(() => selectedBlock(page)).toBe("AnimalHabitatOtterRiver");

    // A list item, then a code block as one block; a tap elsewhere moves the selection.
    await tapReplyText(page, "Crabs");
    await expect.poll(() => selectedBlock(page)).toBe("Crabs walk sideways");
    await expect(widen(page, "list")).toBeVisible();
    await tapReplyText(page, "pearls");
    await expect.poll(() => selectedBlock(page)).toBe("const pearls = 3;");
    await expect(toolbar(page)).toBeVisible();

    // A tap outside the replies lets go; a mouse selects by dragging, never by clicking.
    await page.locator('#messages [data-role="user"]').first().tap();
    await expect(toolbar(page)).toBeHidden();
    const point = await pointOnReplyText(page, "Tides");
    await page.mouse.click(point.x, point.y);
    await expect(toolbar(page)).toBeHidden();
    expect(await selectedBlock(page)).toBe(null);

    // The selected block is the passage a question quotes.
    await tapReplyText(page, "Tides");
    await expect.poll(() => selectedBlock(page)).toBe("Tides follow the moon.");
    await toolbar(page).getByRole("button", { name: "Why?", exact: true }).tap();
    await expect(header(page).locator(".thread-quote")).toHaveText("Tides follow the moon.");
    await expectThreadAnswered(page, "Why? Explain the reasoning behind the quoted passage.");
    expect(await selectedBlock(page)).toBe(null);
  });
});
