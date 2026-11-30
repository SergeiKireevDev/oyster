import test from "node:test";
import assert from "node:assert/strict";
import { annotateTranscriptEntries, createAgentCompletionController, createAgentStartController, createAssistantStream, createCanonicalTranscriptController, createPermalinkController, createReplayBufferFlusher, createReplayUiState, createDebouncedTranscriptSyncController, createRenderJobs, createTailFirstTranscriptRenderer, createTranscriptAfterRenderController, createTranscriptEntryFocusController, createTranscriptPermalinkRuntime, createTranscriptStreamEventHandler, createTranscriptSyncScheduler, createToolCardRegistry, createTranscriptScrollAdapter, dropLoadedUserMessages, fetchDurableTranscript, findTranscriptEntryForElement, flashTranscriptElement, focusTranscriptSnippet, filterReplayEvents, isComposerReadyForSend, resolveTranscriptEntryId, loadDurableCanonicalTranscript, mergeClaudeTranscriptMessages, REPLAY_GATED_EVENT_TYPES, reconcileTranscriptReload } from "../public/src/runtime/transcriptRuntime.js";
import { backfillTranscriptTurns } from "../public/src/lib/transcriptBackfill.js";
import { splitTurns, takeTailChunk } from "../public/src/lib/transcriptUtils.js";

test("debounced transcript sync controller replaces its pending timer", () => {
  const cleared = []; const scheduled = [];
  const controller = createDebouncedTranscriptSyncController({ schedule: (...args) => { scheduled.push(args); return scheduled.length; }, clearTimeoutImpl: (timer) => cleared.push(timer) });
  controller.schedule(); controller.schedule("again", 50);
  assert.deepEqual(cleared, [1]);
  assert.deepEqual(scheduled, [["post-agent", 250], ["again", 50]]);
});

test("transcript sync scheduler retries during replay before reloading", async () => {
  const timers = []; let replaying = true; let reloads = 0;
  const scheduler = createTranscriptSyncScheduler({ isReplaying: () => replaying, hasRunner: () => true, reload: async () => reloads++, setTimeoutImpl: (fn, delay) => { timers.push([fn, delay]); return timers.length; } });
  scheduler.schedule("sync");
  assert.equal(timers[0][1], 250);
  timers.shift()[0]();
  assert.equal(timers[0][1], 500);
  replaying = false;
  timers.shift()[0]();
  await Promise.resolve();
  assert.equal(reloads, 1);
});

test("composer readiness blocks event replay but not background canonical loading", () => {
  assert.equal(isComposerReadyForSend({ connected: true, replaying: true, transcriptGateRequired: true, transcriptLoadPhase: "replay" }), false);
  assert.equal(isComposerReadyForSend({ connected: true, replaying: true, transcriptGateRequired: true, transcriptLoadPhase: "canonical" }), true);
  assert.equal(isComposerReadyForSend({ connected: true, replaying: true, transcriptGateRequired: false }), true);
  assert.equal(isComposerReadyForSend({ connected: false, replaying: true, transcriptGateRequired: true, transcriptLoadPhase: "canonical" }), false);
});

test("transcript snippet focus reveals matching nested details", () => {
  let flashed; const details = { textContent: "needle", open: false };
  const element = { textContent: "a needle b", querySelectorAll: () => [details] };
  assert.equal(focusTranscriptSnippet([element], { before: "", match: "needle", after: "" }, { flash: (target) => { flashed = target; } }), true);
  assert.equal(details.open, true);
  assert.equal(flashed, element);
});

test("transcript entry focus uses direct annotations before fetching durable entries", async () => {
  const calls = []; const direct = { dataset: {} };
  const focus = createTranscriptEntryFocusController({
    annotate: async () => calls.push("annotate"), findDirect: () => direct,
    fetchEntries: async () => { throw new Error("should not fetch"); }, elements: () => [], matches: () => false,
    normalize: (text) => text, alignedIndex: () => 0, flash: (element) => calls.push(element), toast: (...args) => calls.push(args),
  });
  await focus("entry");
  assert.deepEqual(calls, ["annotate", direct]);
});

test("permalink controller copies an entry URL", async () => {
  const calls = [];
  const copy = createPermalinkController({ getSessionId: () => "session", getEntryId: async () => "entry", getOrigin: () => "https://host", copy: async (url) => { calls.push(url); return true; }, prompt: () => {}, toast: (...args) => calls.push(args) });
  await copy({});
  assert.deepEqual(calls, ["https://host/s/session/m/entry", ["permalink copied"]]);
});

test("transcript permalink runtime composes durable entry adapters", async () => {
  const element = { dataset: { role: "assistant" }, textContent: "saved response" };
  const calls = [];
  const runtime = createTranscriptPermalinkRuntime({
    fetchEntries: async () => [{ id: "entry", role: "assistant", text: "saved response" }], elements: () => [element],
    matches: () => true, findDirect: () => null, alignedIndex: () => 0, flash: (target) => calls.push(["flash", target]), toast: (...args) => calls.push(["toast", args]),
    getSessionId: () => "session", getOrigin: () => "https://host", copy: async (url) => { calls.push(["copy", url]); return true; }, prompt: () => {},
  });
  await runtime.copyPermalink(element);
  await runtime.focusEntryById("entry");
  assert.equal(element.dataset.entryId, "entry");
  assert.deepEqual(calls, [["copy", "https://host/s/session/m/entry"], ["toast", ["permalink copied"]], ["flash", element]]);
});

test("transcript flash scrolls and schedules highlight cleanup", () => {
  const calls = []; const timers = [];
  const element = { scrollIntoView: (options) => calls.push(["scroll", options]), classList: { add: (name) => calls.push(["add", name]), remove: (...names) => calls.push(["remove", names]) } };
  flashTranscriptElement(element, { setTimeoutImpl: (fn, delay) => timers.push([fn, delay]) });
  timers.forEach(([fn]) => fn());
  assert.deepEqual(calls.map(([name]) => name), ["scroll", "add", "add", "remove"]);
});

test("transcript entry ID resolver caches a matched entry", async () => {
  const element = { dataset: {} };
  assert.equal(await resolveTranscriptEntryId({ element, fetchEntries: async () => [{ id: "entry" }], elements: () => [element], findEntry: (entries) => entries[0] }), "entry");
  assert.equal(element.dataset.entryId, "entry");
});

test("transcript annotation attaches persisted entry IDs", async () => {
  const element = { dataset: {} };
  const entries = await annotateTranscriptEntries({ fetchEntries: async () => [{ id: "saved" }], elements: () => [element], findEntry: (items) => items[0] });
  assert.equal(element.dataset.entryId, "saved");
  assert.deepEqual(entries, [{ id: "saved" }]);
});

test("transcript entry matcher aligns persisted entries from the tail", () => {
  const element = { dataset: { role: "assistant" }, textContent: "saved response" };
  const result = findTranscriptEntryForElement({ entries: [{ role: "user", text: "old" }, { role: "assistant", text: "saved response" }], elements: [element], element, matches: (entry, el) => entry.text === el.textContent, normalize: (text) => text });
  assert.equal(result.text, "saved response");
});

test("replay gate identifies transcript event types", () => {
  assert.equal(REPLAY_GATED_EVENT_TYPES.has("message_update"), true);
  assert.equal(REPLAY_GATED_EVENT_TYPES.has("compaction_start"), true);
  assert.equal(REPLAY_GATED_EVENT_TYPES.has("compaction_end"), true);
  assert.equal(REPLAY_GATED_EVENT_TYPES.has("agent_settled"), true);
  assert.equal(REPLAY_GATED_EVENT_TYPES.has("response"), false);
});

test("replay UI state publishes gate and replay status", () => {
  const updates = []; const state = createReplayUiState({ updateAppSession: (patch) => updates.push(patch) });
  state.setTranscriptGateRequired(false); state.setReplaying(false);
  assert.equal(state.replaying, false); assert.equal(state.transcriptGateRequired, false);
  assert.deepEqual(updates, [{ transcriptGateRequired: false }, { replayingTranscript: false, transcriptLoadPhase: null }]);
});

test("replay buffer flusher dispatches only filtered live events", () => {
  const calls = [];
  createReplayBufferFlusher({ log: (name, detail) => calls.push([name, detail.events]), assistantAlreadyRendered: () => true, dispatch: (event) => calls.push(event.type) })([
    { type: "message_end", message: { role: "assistant" } }, { type: "response" },
  ]);
  assert.deepEqual(calls, [["replayBuffer:flush", 2], "response"]);
});

test("replay filtering drops completed assistant and tool duplicates", () => {
  const events = [{ type: "message_start", message: { role: "assistant" } }, { type: "message_end", message: { role: "assistant" } }, { type: "tool_execution_end" }, { type: "response" }];
  assert.deepEqual(filterReplayEvents(events, () => true), [{ type: "response" }]);
});

test("reload reconciliation releases buffered events only after rendering begins", async () => {
  const calls = [];
  const complete = await reconcileTranscriptReload({
    messages: [1], render: (messages) => { calls.push(["render", messages]); return Promise.resolve(true); },
    setReplaying: (value) => calls.push(["replay", value]), takeBufferedEvents: () => ["event"],
    flushBufferedEvents: (events) => calls.push(["flush", events]), afterRender: () => calls.push(["after"]),
  });
  assert.equal(complete, true);
  assert.deepEqual(calls, [["render", [1]], ["replay", false], ["flush", ["event"]], ["after"]]);
});

test("a prompt buffered while its session loads is not drawn again when the loaded transcript holds it", async () => {
  const start = (content, timestamp) => ({ type: "message_start", message: { role: "user", content, ...(timestamp === undefined ? {} : { timestamp }) } });
  const loaded = [
    { role: "user", content: "continue", timestamp: 1_000 },
    { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2_000 },
    { role: "user", content: [{ type: "text", text: "Why?" }], entryTimestamp: "1970-01-01T00:01:00.000Z" },
  ];
  const reply = { type: "message_start", message: { role: "assistant", content: [] } };
  const ended = { type: "message_end", message: { role: "user", content: "Why?", timestamp: 60_400 } };

  // The thread's first question: queued by the server, buffered as an event, and already in the loaded page.
  assert.deepEqual(dropLoadedUserMessages([start("Why?", 60_400), ended, reply], loaded), [ended, reply]);
  // One loaded message accounts for one event; a prompt sent after the transcript was read is kept.
  assert.deepEqual(dropLoadedUserMessages([start("Why?", 60_400), start("Why?", 61_000)], loaded), [start("Why?", 61_000)]);
  assert.deepEqual(dropLoadedUserMessages([start("continue", 90_000), start("Something new", 60_400)], loaded), [start("continue", 90_000), start("Something new", 60_400)]);
  // Without a time to compare, only the newest loaded user message can be the buffered one.
  assert.deepEqual(dropLoadedUserMessages([start("Why?")], loaded), []);
  assert.deepEqual(dropLoadedUserMessages([start("continue")], loaded), [start("continue")]);
  assert.deepEqual(dropLoadedUserMessages(["event", { type: "response" }], null), ["event", { type: "response" }]);

  const flushed = [];
  await reconcileTranscriptReload({
    messages: loaded, render: () => Promise.resolve(true), setReplaying: () => {}, afterRender: () => {},
    takeBufferedEvents: () => [start("Why?", 60_400), reply], flushBufferedEvents: (events) => flushed.push(...events),
  });
  assert.deepEqual(flushed, [reply]);
});

test("agent start controller marks the transcript busy", () => {
  const calls = []; createAgentStartController({ setBusy: (value) => calls.push(value) })();
  assert.deepEqual(calls, [true]);
});

test("agent completion controller restores transcript consistency", () => {
  const calls = [];
  createAgentCompletionController({ setBusy: (value) => calls.push(["busy", value]), setCompacting: (value) => calls.push(["compacting", value]), clearAssistant: () => calls.push("clear"), refreshState: () => calls.push("state"), scheduleSync: () => calls.push("sync") })();
  assert.deepEqual(calls, [["busy", false], ["compacting", false], "clear", "state", "sync"]);
});

test("transcript post-render controller refreshes markers and deferred focus", async () => {
  const calls = []; const after = createTranscriptAfterRenderController({ annotate: async () => calls.push("annotate"), refreshCheckpointMarkers: async () => calls.push("markers"), refreshTree: () => calls.push("tree"), takeAfterTranscript: () => () => calls.push("focus") });
  await after();
  assert.deepEqual(calls, ["annotate", "markers", "tree", "focus"]);
});

test("Claude transcript reconciliation merges a post-restart live tail without duplicating its durable prompt", () => {
  const old = { role: "assistant", content: [{ type: "text", text: "Earlier history" }], timestamp: 1_000 };
  const durablePrompt = { role: "user", content: [{ type: "text", text: "resume" }], timestamp: 20_000 };
  const livePrompt = { role: "user", content: "resume", timestamp: 20_250 };
  const partial = { role: "assistant", content: [{ type: "text", text: "Working" }], timestamp: 21_000 };
  assert.deepEqual(
    mergeClaudeTranscriptMessages([old, durablePrompt], [livePrompt, partial]),
    [old, durablePrompt, partial],
  );
  assert.deepEqual(
    mergeClaudeTranscriptMessages([old], [livePrompt, partial]),
    [old, livePrompt, partial],
  );
});

test("Claude transcript reconciliation does not collapse a repeated prompt from an older turn", () => {
  const oldPrompt = { role: "user", content: [{ type: "text", text: "resume" }], timestamp: 1_000 };
  const oldAnswer = { role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: 2_000 };
  const newPrompt = { role: "user", content: "resume", timestamp: 30_000 };
  assert.deepEqual(
    mergeClaudeTranscriptMessages([oldPrompt, oldAnswer], [newPrompt]),
    [oldPrompt, oldAnswer, newPrompt],
  );
});

for (const harness of ["claude-code", "codex", "gemini", "amp"]) test(`canonical transcript controller merges durable and live ${harness} history`, async () => {
  const rendered = [];
  const controller = createCanonicalTranscriptController({
    rpc: async ({ type }) => type === "get_state"
      ? { sessionId: "cc", isStreaming: true }
      : { messages: [{ role: "user", content: "resume", timestamp: 10_100 }, { role: "assistant", content: "partial", timestamp: 11_000 }] },
    applyState: () => {},
    fetchImpl: async () => ({ ok: true, json: async () => ({ messages: [
      { role: "user", content: [{ type: "text", text: "older" }], timestamp: 1_000 },
      { role: "user", content: [{ type: "text", text: "resume" }], timestamp: 10_000 },
    ] }) }),
    sessionFileQuery: (identity) => `key=${identity}`,
    getSessionIdentity: () => "cc-key",
    getRunnerInfo: () => ({ harness }),
    clearPreview: () => {},
    render: async (messages) => { rendered.push(messages); return true; },
    setReplaying: () => {}, takeBufferedEvents: () => [], flushBufferedEvents: () => {}, afterRender: () => {},
  });
  assert.equal(await controller(), true);
  assert.deepEqual(rendered[0].map((message) => typeof message.content === "string" ? message.content : message.content[0].text), [
    "older", "resume", "partial",
  ]);
});

test("canonical transcript controller clears previews after durable reload", async () => {
  const calls = [];
  const controller = createCanonicalTranscriptController({
    rpc: async (request) => request.type === "get_state" ? { sessionFile: "/a" } : { messages: [{ role: "user" }] },
    applyState: () => {}, fetchImpl: async () => ({ ok: true, json: async () => ({ messages: [{ role: "user" }] }) }), sessionFileQuery: () => "path=a",
    clearPreview: () => calls.push("clear"), render: async () => true, setReplaying: () => {}, takeBufferedEvents: () => [], flushBufferedEvents: () => {}, afterRender: () => calls.push("after"),
  });
  await controller();
  assert.deepEqual(calls, ["clear", "after"]);
});

test("canonical transcript controller reads dormant sessions without calling pi", async () => {
  const calls = [];
  const controller = createCanonicalTranscriptController({
    rpc: async () => { throw new Error("dormant runner must not receive RPC"); },
    applyState: (state) => { assert.deepEqual(state.model, { provider: "openai", id: "saved-codex-model" }); calls.push("state"); },
    fetchImpl: async (url) => {
      calls.push(["fetch", url]);
      return { ok: true, json: async () => ({ state: { model: { provider: "openai", id: "saved-codex-model" } }, messages: [{ role: "user", content: "saved" }] }) };
    },
    sessionFileQuery: (identity) => `key=${identity}`,
    getSessionIdentity: () => "ps1_saved",
    getRunnerInfo: () => ({ sessionId: "saved", sessionName: "Saved", sessionFile: null }),
    isRunnerAlive: () => false,
    clearPreview: () => calls.push("clear"),
    render: async (messages) => { calls.push(["render", messages]); return true; },
    setReplaying: () => {}, takeBufferedEvents: () => [], flushBufferedEvents: () => {}, afterRender: () => calls.push("after"),
  });

  assert.equal(await controller(), true);
  assert.deepEqual(calls, [
    ["fetch", "/session-messages?key=ps1_saved&limit=80"],
    "state",
    "clear",
    ["render", [{ role: "user", content: "saved" }]],
    "after",
  ]);
});

test("canonical transcript controller discards a reload superseded by a runner switch", async () => {
  let generation = 1;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const controller = createCanonicalTranscriptController({
    rpc: async ({ type }) => { await gate; return type === "get_state" ? { sessionFile: "/old" } : { messages: [{ role: "user" }] }; },
    applyState: () => calls.push("state"),
    fetchImpl: async () => ({ ok: true, json: async () => ({ messages: [{ role: "user" }] }) }),
    sessionFileQuery: () => "path=old",
    getGeneration: () => generation,
    clearPreview: () => calls.push("clear"),
    render: async () => { calls.push("render"); return true; },
    setReplaying: () => calls.push("replay"),
    takeBufferedEvents: () => [],
    flushBufferedEvents: () => calls.push("flush"),
    afterRender: () => calls.push("after"),
  });
  const stale = controller();
  generation += 1;
  release();
  assert.equal(await stale, false);
  assert.deepEqual(calls, []);
});

test("canonical transcript controller lets only the newest reload render", async () => {
  const releases = [];
  const calls = [];
  const controller = createCanonicalTranscriptController({
    rpc: ({ type }) => {
      assert.equal(type, "get_state");
      return new Promise((resolve) => releases.push(() => resolve({ sessionFile: "/session.jsonl" })));
    },
    applyState: () => calls.push("state"), fetchImpl: async () => ({ ok: true, json: async () => ({ messages: [] }) }), sessionFileQuery: () => "path=session",
    clearPreview: () => calls.push("clear"), render: async () => { calls.push("render"); return true; }, setReplaying: () => {},
    takeBufferedEvents: () => [], flushBufferedEvents: () => {}, afterRender: () => {},
  });
  const first = controller();
  const second = controller();
  releases[1]();
  assert.equal(await second, true);
  releases[0]();
  assert.equal(await first, false);
  assert.deepEqual(calls, ["state", "clear", "render"]);
});

test("canonical reload delegates state and backend-neutral durable transcript identity", async () => {
  const applied = [];
  let requestedUrl;
  const result = await loadDurableCanonicalTranscript({
    rpc: async ({ type }) => type === "get_state" ? { sessionFile: null, sessionId: "sqlite-session" } : { messages: [{ role: "user", content: "fallback" }] },
    applyState: (state) => applied.push(state),
    fetchImpl: async (url) => { requestedUrl = url; return { ok: true, json: async () => ({ messages: [{ role: "user", content: "durable" }] }) }; },
    sessionFileQuery: (identity) => `key=${identity}`,
    getSessionIdentity: () => "ps1_sqlite",
  });
  assert.deepEqual(applied, [{ sessionFile: null, sessionId: "sqlite-session" }]);
  assert.equal(requestedUrl, "/session-messages?key=ps1_sqlite&limit=80");
  assert.deepEqual(result.messages, [{ role: "user", content: "durable" }]);
});

test("durable transcript fetch uses the session-file query", async () => {
  let url;
  const messages = await fetchDurableTranscript(async (value) => { url = value; return { ok: true, json: async () => ({ messages: [] }) }; }, "/a.jsonl", (file) => `path=${file}`);
  assert.equal(url, "/session-messages?path=/a.jsonl");
  assert.deepEqual(messages, { messages: [] });
});

test("assistant stream mounts, updates, and finishes a streamed assistant", () => {
  const calls = [];
  const stream = createAssistantStream({
    mount: (message) => { calls.push(["mount", message]); return { id: message.id }; },
    update: (live, message) => calls.push(["update", live, message]),
    finish: (message) => calls.push(["finish", message]),
  });
  stream.start({ id: "a", text: "first" });
  stream.update({ id: "a", text: "partial" });
  stream.end({ id: "a", text: "complete" });
  stream.end({ id: "b", text: "replayed" });
  assert.equal(stream.live, null);
  assert.deepEqual(calls.map(([name]) => name), ["mount", "update", "update", "finish"]);
});

test("transcript stream handler assembles assistants, tools, and local user echoes", () => {
  const calls = []; let local = true;
  const handler = createTranscriptStreamEventHandler({
    assistantStream: { start: (message) => calls.push(["start", message]), update: (message) => calls.push(["update", message]), end: (message) => calls.push(["end", message]) },
    userMessageText: (message) => message.text,
    consumeLocalEcho: () => { const matched = local; local = false; return matched; },
    addUserMessage: (...args) => calls.push(["user", ...args]), updateUsage: (message) => calls.push(["usage", message]),
    finishToolCard: (...args) => calls.push(["finish", ...args]), startToolCard: (id) => calls.push(["tool-start", id]), updateToolCard: (...args) => calls.push(["tool-update", ...args]),
    toolResultText: (result) => result?.text, notifyNewContent: () => calls.push(["notice"]),
  });
  handler({ type: "message_start", message: { role: "user", text: "echo" } });
  handler({ type: "message_start", message: { role: "user", text: "remote" } });
  handler({ type: "message_update", message: { role: "assistant", text: "partial" } });
  handler({ type: "message_end", message: { role: "assistant", text: "done" } });
  handler({ type: "tool_execution_end", toolCallId: "tool", result: { text: "result" }, isError: false });
  assert.deepEqual(calls.map(([name]) => name), ["user", "notice", "update", "notice", "end", "usage", "notice", "finish", "notice"]);
  assert.deepEqual(calls[0][2], { preserveScroll: true });
  assert.equal(calls[7][2], "result");
});

test("transcript stream captures bottom proximity before content changes", () => {
  let near = true;
  const notices = [];
  const handler = createTranscriptStreamEventHandler({
    assistantStream: { start() { near = false; }, update() {}, end() {} },
    userMessageText: () => "", consumeLocalEcho: () => false, addUserMessage() {}, updateUsage() {},
    finishToolCard() {}, startToolCard() {}, updateToolCard() {}, toolResultText: () => "",
    nearBottom: () => near,
    notifyNewContent: (wasNearBottom) => notices.push(wasNearBottom),
  });
  handler({ type: "message_start", message: { role: "assistant" } });
  assert.deepEqual(notices, [true]);
});

test("scroll adapter lets upward scrolling override transcript head follow", () => {
  const listeners = new Map();
  const scroller = {
    scrollHeight: 1000,
    scrollTop: 350,
    clientHeight: 600,
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type); },
  };
  const dispatch = (type) => listeners.get(type)?.();
  const scroll = createTranscriptScrollAdapter({ scroller });

  assert.equal(scroll.nearBottom(), true);
  assert.equal(scroll.isFollowingHead(), true);
  scroller.scrollTop = 340;
  dispatch("scroll");
  assert.equal(scroll.nearBottom(), true);
  assert.equal(scroll.isFollowingHead(), false);
  assert.equal(scroll.followHead(), false);
  assert.equal(scroll.scrollToBottom(), false);
  assert.equal(scroller.scrollTop, 340);

  scroller.scrollTop = 400;
  dispatch("scroll");
  assert.equal(scroll.isFollowingHead(), true);
  scroller.scrollHeight = 1100;
  dispatch("load");
  assert.equal(scroller.scrollTop, 1100);

  scroller.scrollTop = 100;
  dispatch("scroll");
  assert.equal(scroll.nearBottom(), false);
  assert.equal(scroll.scrollToBottom(), false);
  assert.equal(scroller.scrollTop, 100);
  assert.equal(scroll.scrollToBottom(true), true);
  assert.equal(scroller.scrollTop, 1100);

  scroll.teardown();
  assert.deepEqual([...listeners.keys()], []);
});

test("scroll adapter coalesces scroll bursts and cancels pending layout reads", () => {
  const listeners = new Map();
  const frames = new Map();
  let nextFrame = 0;
  const scroller = {
    scrollHeight: 1000,
    scrollTop: 350,
    clientHeight: 600,
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type); },
  };
  const scroll = createTranscriptScrollAdapter({
    scroller,
    requestFrame(callback) { const id = ++nextFrame; frames.set(id, callback); return id; },
    cancelFrame(id) { frames.delete(id); },
  });

  scroller.scrollTop = 345;
  listeners.get("scroll")();
  scroller.scrollTop = 340;
  listeners.get("scroll")();
  assert.equal(frames.size, 1, "a scroll burst schedules one layout read");
  const [frameId, frame] = frames.entries().next().value;
  frames.delete(frameId);
  frame();
  assert.equal(scroll.isFollowingHead(), false);

  scroller.scrollTop = 350;
  listeners.get("scroll")();
  scroll.teardown();
  assert.equal(frames.size, 0, "teardown cancels a pending scroll frame");
  assert.deepEqual([...listeners.keys()], []);
});

test("tool card registry assembles and completes streamed tool cards", () => {
  let state;
  const registry = createToolCardRegistry({
    createStore(initial) {
      state = initial;
      return { update(fn) { state = fn(state); } };
    },
    resultText: (result) => result.text,
  });
  const store = registry.ensure({ id: "tool-1", name: "read" });
  registry.ensure({ id: "tool-1", name: "read-again" });
  assert.equal(registry.get("tool-1").store, store);
  assert.equal(registry.has("tool-1"), true);
  assert.equal(registry.updateResult("tool-1", { text: "partial" }), true);
  assert.equal(registry.start("tool-1"), true);
  assert.equal(registry.finish("tool-1", { text: "done" }, false), true);
  assert.deepEqual(state, { toolCall: { id: "tool-1", name: "read-again" }, status: "ok", resultText: "done" });
  assert.equal(registry.finish("unknown", "ignored", false), false);
  registry.clear();
  assert.equal(registry.has("tool-1"), false);
  assert.ok(store);
});

test("tool card registry reconciles durable results rendered before their calls", () => {
  let state;
  const registry = createToolCardRegistry({
    createStore(initial) {
      state = initial;
      return { update(fn) { state = fn(state); } };
    },
    resultText: (result) => result.text,
  });

  assert.equal(registry.finish("historical-tool", { text: "saved result" }, false), false);
  registry.ensure({ id: "historical-tool", name: "read" });
  assert.deepEqual(state, {
    toolCall: { id: "historical-tool", name: "read" },
    status: "ok",
    resultText: "saved result",
  });
});

test("tail-first transcript refresh preserves a reader's scroll position during backfill", async () => {
  const rendered = []; const remembered = []; const scrolls = []; let cleared = 0; let complete = 0;
  const scroller = { scrollHeight: 100, scrollTop: 20 };
  const renderer = createTailFirstTranscriptRenderer({
    messagesElement: { children: [1, 2] }, scroller,
    splitTurns: (messages) => messages, takeTailChunk: (turns) => turns.slice(-1),
    backfillTurns: async ({ renderPrepend, beforePrepend, afterPrepend }) => {
      const position = beforePrepend(); scroller.scrollHeight = 160;
      await renderPrepend([{ role: "user", content: "older" }]); afterPrepend(position); return true;
    },
    renderMessage: (message, options) => rendered.push([message.content, options.prepend]), clear: () => cleared++,
    rememberPrompt: (text) => remembered.push(text), userMessageText: (message) => message.content,
    scrollToBottom: (force) => scrolls.push(force), nearBottom: () => false, tick: async () => {}, afterRender: () => complete++,
  });
  await renderer.render([{ role: "user", content: "older" }, { role: "user", content: "newer" }]);
  assert.equal(cleared, 1);
  assert.deepEqual(remembered, ["older", "newer"]);
  assert.deepEqual(rendered, [["newer", false], ["older", true]]);
  assert.equal(scroller.scrollTop, 20);
  assert.deepEqual(scrolls, []);
  assert.equal(complete, 1);
});

test("tail-first initial session render still starts at the latest message", async () => {
  const scrolls = [];
  const renderer = createTailFirstTranscriptRenderer({
    messagesElement: { children: [] }, scroller: { scrollHeight: 100, scrollTop: 0 },
    splitTurns: (messages) => [messages], takeTailChunk: (turns) => turns.flat(),
    backfillTurns: async () => true, renderMessage() {}, clear() {}, rememberPrompt() {},
    userMessageText: () => "", scrollToBottom: (force) => scrolls.push(force), nearBottom: () => false,
    tick: async () => {}, afterRender() {},
  });
  await renderer.render([{ role: "assistant", content: "latest" }]);
  assert.deepEqual(scrolls, [true]);
});

test("tail-first backfill releases the bottom when the reader scrolls up within the proximity threshold", async () => {
  const scroller = { scrollHeight: 1000, scrollTop: 400 };
  const scrolls = [];
  const renderer = createTailFirstTranscriptRenderer({
    messagesElement: { children: [] }, scroller,
    splitTurns: (messages) => messages, takeTailChunk: (turns) => turns.slice(-1),
    backfillTurns: async ({ beforePrepend, afterPrepend }) => {
      scroller.scrollTop = 390;
      const position = beforePrepend();
      scroller.scrollHeight = 1060;
      afterPrepend(position);
      return true;
    },
    renderMessage() {}, clear() {}, rememberPrompt() {}, userMessageText: () => "",
    scrollToBottom: (force) => scrolls.push(force), nearBottom: () => true,
    isFollowingHead: () => false, tick: async () => {}, afterRender() {},
  });

  await renderer.render([{ role: "assistant", content: "older" }, { role: "assistant", content: "latest" }]);

  assert.deepEqual(scrolls, [true], "only the initial tail render should force the bottom");
  assert.equal(scroller.scrollTop, 450, "older content should be anchored above the reader");
});

test("earlier transcript pages prepend in bounded yielding chunks", async () => {
  const rendered = [];
  const batches = [];
  const scroller = { scrollHeight: 100, scrollTop: 10 };
  let completed = 0;
  const renderer = createTailFirstTranscriptRenderer({
    messagesElement: { children: [] }, scroller, splitTurns, takeTailChunk,
    backfillTurns: (options) => backfillTranscriptTurns({ ...options, yieldToBrowser: async () => {} }),
    renderMessage(message) { rendered.push(message.id); scroller.scrollHeight++; },
    renderBatch(work) { const before = rendered.length; work(); batches.push(rendered.length - before); },
    clear() {}, rememberPrompt() {}, userMessageText: () => "", scrollToBottom() {}, nearBottom: () => false,
    tick: async () => {}, afterRender: () => completed++, chunkMessages: 60,
  });
  const messages = Array.from({ length: 125 }, (_, index) => ({
    id: index + 1,
    role: index === 0 ? "user" : "assistant",
  }));

  assert.equal(await renderer.prepend(messages), true);
  assert.deepEqual(batches, [60, 60, 5]);
  assert.deepEqual(rendered, messages.map(({ id }) => id).reverse());
  assert.equal(scroller.scrollTop, 135);
  assert.equal(completed, 1);
});

test("render jobs cancel stale backfills", () => {
  const jobs = createRenderJobs();
  const first = jobs.begin();
  assert.equal(jobs.isCurrent(first), true);
  const second = jobs.begin();
  assert.equal(jobs.isCurrent(first), false);
  assert.equal(jobs.isCurrent(second), true);
  jobs.cancel();
  assert.equal(jobs.isCurrent(second), false);
});
