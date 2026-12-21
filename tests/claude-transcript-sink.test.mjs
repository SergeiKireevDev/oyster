import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeRunnerSessions, createClaudeTranscriptSink } from "../server/persistence/claudeTranscriptSink.mjs";
import { createSqliteSessionCatalog } from "../server/sessions/sqliteCatalog.mjs";

const PI_BIN = process.env.PI_BIN ?? new URL("../pi/packages/coding-agent/dist/cli.js", import.meta.url).pathname;

function record(type, uuid, content, timestamp) {
  return { type, uuid, timestamp, message: type === "assistant"
    ? { id: `msg-${uuid}`, model: "claude-sonnet", content, usage: { input_tokens: 2, output_tokens: 1 }, stop_reason: "end_turn" }
    : { role: "user", content } };
}

const line = (value) => `${JSON.stringify(value)}\n`;

// This integration test deliberately uses pi's repository package: the sink
// must update all coding-agent materializations rather than writing raw SQL.
test("Claude JSONL sink creates, incrementally updates, and rebuilds a pi SQLite session", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oyster-claude-sink-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectsDir = join(root, "projects");
  const nested = join(projectsDir, "-workspace");
  const sqlitePath = join(root, "sessions.sqlite");
  const sessionId = "12345678-1234-4234-8234-123456789abc";
  const sourcePath = join(nested, `${sessionId}.jsonl`);
  await mkdir(nested, { recursive: true });
  const user = record("user", "user-1", "hello", "2026-01-01T00:00:00.000Z");
  const assistant = record("assistant", "assistant-1", [{ type: "text", text: "hi" }], "2026-01-01T00:00:01.000Z");
  await writeFile(sourcePath, line(user) + line(assistant));

  const sink = createClaudeTranscriptSink({ projectsDir, sqlitePath, piBin: PI_BIN });
  const first = await sink.sync({ sessionId, cwd: join(root, "workspace") });
  assert.equal(first.found, true);
  assert.equal(first.changed, true);
  assert.equal(first.appended, 2);
  assert.deepEqual(first.reference, { backend: "sqlite", id: sessionId, storagePath: sqlitePath });

  const unchanged = await sink.sync({ sessionId, cwd: join(root, "workspace") });
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.appended, 0);

  const next = record("user", "user-2", "continue", "2026-01-01T00:00:02.000Z");
  await appendFile(sourcePath, line(next));
  const appended = await sink.sync({ sessionId, cwd: join(root, "workspace") });
  assert.equal(appended.changed, true);
  assert.equal(appended.appended, 1);

  const catalog = createSqliteSessionCatalog({ databasePath: sqlitePath });
  t.after(() => catalog.close());
  let transcript = await catalog.messages(sessionId);
  assert.deepEqual(transcript.messages.map((message) => message.role), ["user", "assistant", "user"]);
  assert.equal(transcript.messages[0].content[0].text, "hello");

  const corrected = { ...user, message: { role: "user", content: "corrected" } };
  await writeFile(sourcePath, line(corrected) + line(assistant) + line(next));
  const rebuilt = await sink.sync({ sessionId, cwd: join(root, "workspace") });
  assert.equal(rebuilt.changed, true);
  assert.equal(rebuilt.rebuilt, true);
  transcript = await catalog.messages(sessionId);
  assert.equal(transcript.messages[0].content[0].text, "corrected");

  // Cost snapshots arrive after the messages and lack UUIDs. Reconciliation
  // must update existing materialized usage, not just append new messages.
  const cost = { type: "cost-state", sessionId, totalCostUSD: 0.75 };
  await appendFile(sourcePath, line(cost));
  const costUpdate = await sink.sync({ sessionId, cwd: join(root, "workspace") });
  assert.equal(costUpdate.changed, true);
  transcript = await catalog.messages(sessionId);
  assert.equal(transcript.messages.length, 3);
  assert.equal(transcript.messages[1].usage.cost.total, 0.75);
  assert.equal((await catalog.usageAnalytics()).total.cost, 0.75);

  await appendFile(sourcePath, line(cost));
  assert.equal((await sink.sync({ sessionId, cwd: join(root, "workspace") })).changed, false);
  assert.equal((await catalog.usageAnalytics()).total.cost, 0.75);
});

test("Claude JSONL sink tolerates missing transcripts and incomplete appended lines", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oyster-claude-sink-partial-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectsDir = join(root, "projects");
  const sessionId = "87654321-4321-4321-8321-cba987654321";
  await mkdir(projectsDir, { recursive: true });
  const sink = createClaudeTranscriptSink({ projectsDir, sqlitePath: join(root, "sessions.sqlite"), piBin: PI_BIN });
  assert.deepEqual(await sink.sync({ sessionId, cwd: root }), {
    found: false, changed: false, sessionId, sourcePath: null, reference: null,
  });
  await writeFile(join(projectsDir, `${sessionId}.jsonl`), `${line(record("user", "user-1", "complete", "2026-01-01T00:00:00Z"))}{"type":"user"`);
  const result = await sink.sync({ sessionId, cwd: root });
  assert.equal(result.messageCount, 1);
  assert.equal(result.appended, 1);
});

test("live Claude Code runners' sessions are mirrored on request, others are left alone", async () => {
  const synced = [];
  const found = new Set(["written"]);
  const sink = { sync: async (options) => { synced.push(options); return { found: found.has(options.sessionId) }; } };
  const reference = (id) => ({ backend: "sqlite", id, storagePath: "/agent/sessions.sqlite" });
  const runner = (id, harness = "claude-code") => ({ id: `r-${id}`, harness, dir: `/work/${id}`, sessionId: id, sessionRef: reference(id) });
  const state = {
    runners: new Map([runner("written"), runner("pending"), runner("other", "pi")].map((entry) => [entry.id, entry])),
    sessionReferences: { equals: (left, right) => left.id === right.id && left.storagePath === right.storagePath },
  };
  const sessions = createClaudeRunnerSessions({ sink, state });

  assert.equal(await sessions.recover(reference("written")), true);
  assert.equal(await sessions.recover(reference("pending")), false, "the harness has not written it yet");
  assert.equal(await sessions.recover(reference("other")), false, "only Claude Code keeps its own transcript");
  assert.equal(await sessions.recover(reference("unheld")), false);
  assert.deepEqual(synced, [{ sessionId: "written", cwd: "/work/written" }, { sessionId: "pending", cwd: "/work/pending" }]);
  assert.equal(await sessions.save(state.runners.get("r-written")), true);

  // Without a sink (no Claude Code, or no SQLite store) there is nothing to mirror into.
  assert.equal(await createClaudeRunnerSessions({ sink: null, state }).recover(reference("written")), false);
  assert.throws(() => createClaudeRunnerSessions({ sink, state: null }), TypeError);
});
