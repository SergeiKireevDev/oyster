import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { createSessionRoutes } from "../server/http/routes/sessionRoutes.mjs";
import { createSessionReferenceCodec } from "../server/session-references.mjs";

function response() { return {}; }

function setup({ sessionOperations = null } = {}) {
  const storagePath = "/agent/sessions.sqlite";
  const codec = createSessionReferenceCodec({ agentDir: "/agent", sqlitePath: storagePath });
  const sessions = [
    { id: "root", cwd: "/work", storagePath, parentSessionId: null, preview: "root", messageCount: 2 },
    { id: "fork", cwd: "/work", storagePath, parentSessionId: "root", preview: "fork", messageCount: 2 },
  ];
  const catalog = {
    backend: "sqlite",
    storagePath,
    root: "/agent",
    list: ({ cwd }) => sessions.filter((session) => !cwd || session.cwd === cwd),
    findById: (id) => sessions.find((session) => session.id === id) ?? null,
    entries: (id) => ({ sessionId: id, leafId: "a", entries: [{ id: "a", role: "assistant" }] }),
    messages: (id) => ({ sessionId: id, messages: [{ role: "assistant", content: id }] }),
    folders: () => [{ dir: "/work", label: "/work", count: 2 }],
    locationForCwd: (cwd) => cwd,
    search: (options) => ({ results: [{ sessionId: options.path ?? "root", sessionCwd: "/work", snippet: {} }], filesSearched: 1, truncated: false }),
    usageAnalytics: (options) => ({ bucket: options.bucket, total: { requests: 3, cost: 1.25 }, models: [], series: [] }),
  };
  const runnerRef = { backend: "sqlite", id: "root", storagePath };
  const recover = { handler: () => false };
  const lifecycle = [];
  const owners = new Map();
  let nextOwnerId = 1;
  const sessionRepository = {
    async upsert({ backend, sessionId, storagePath: path = null, createdAt }) {
      const key = `${backend}:${sessionId}:${path ?? ""}`;
      if (!owners.has(key)) owners.set(key, { id: nextOwnerId++, backend, session_id: sessionId, storage_path: path, status: "active", archived: 0, created_at: createdAt });
      return { ...owners.get(key) };
    },
    async find({ backend, sessionId, storagePath: path = null }) { return owners.get(`${backend}:${sessionId}:${path ?? ""}`) ?? null; },
    async setArchived(id, archived) {
      const owner = [...owners.values()].find((candidate) => candidate.id === id);
      if (!owner) return 0;
      owner.archived = archived ? 1 : 0;
      return 1;
    },
  };
  const state = {
    currentDir: "/work",
    runners: new Map([["r1", { id: "r1", sessionRef: runnerRef, proc: {}, busy: true }]]),
    tunnels: new Map(),
    sessionReferences: codec,
    appStore: { repositories: { sessions: sessionRepository } },
  };
  const routes = createSessionRoutes({
    state,
    requestContext: {
      json(res, status, body) { res.status = status; res.body = body; },
      async readJsonBody(req) { return req.body; },
    },
    sessions: { catalog, readSessionHeaderInfo() {}, sessionReferenceFor() {}, sessionTargetFromSearch() {} },
    runners: { stopRunner: (runner) => lifecycle.push(["stop", runner.id]), runnersChanged: () => lifecycle.push(["changed"]) },
    resources: { closeTunnel() {}, releaseSessionRoutines: (_state, id) => { lifecycle.push(["release", id]); return ["routine"]; } },
    sessionOperations,
    recoverMissingSession: (reference) => recover.handler(reference),
    resolvePath: (path) => path,
    now: () => Date.parse("2026-01-08T00:00:00Z"),
  });
  return { routes, codec, sessions, state, lifecycle, owners, catalog, recover };
}

test("SQLite usage analytics validates and forwards range aggregation", async () => {
  const { routes } = setup();
  const res = response();
  await routes["GET /analytics/usage"]({}, res, new URL("http://localhost/analytics/usage?range=7d&bucket=hour"));
  assert.equal(res.status, 200);
  assert.equal(res.body.bucket, "hour");
  assert.equal(res.body.since, "2026-01-01T00:00:00.000Z");
  assert.equal(res.body.total.cost, 1.25);
  const invalid = response();
  await routes["GET /analytics/usage"]({}, invalid, new URL("http://localhost/analytics/usage?bucket=minute"));
  assert.equal(invalid.status, 400);
});

test("SQLite routes can list every known session without a cwd filter", async () => {
  const { routes, sessions } = setup();
  sessions.push({ id: "other", cwd: "/other", storagePath: "/agent/sessions.sqlite", parentSessionId: null, preview: "other", messageCount: 1 });

  const scoped = response();
  await routes["GET /sessions"]({}, scoped, new URL("http://localhost/sessions"));
  assert.equal(scoped.body.sessions.length, 2);

  const all = response();
  await routes["GET /sessions"]({}, all, new URL("http://localhost/sessions?all=1"));
  assert.equal(all.body.sessions.length, 3);
});

test("SQLite routes list distinct shared-database identities and parent keys", async () => {
  const { routes, codec } = setup();
  const res = response();
  await routes["GET /sessions"]({}, res, new URL("http://localhost/sessions?dir=/work"));
  assert.equal(res.status, 200);
  assert.equal(res.body.sessions.length, 2);
  assert.notEqual(res.body.sessions[0].sessionKey, res.body.sessions[1].sessionKey);
  assert.equal(res.body.sessions[0].path, null);
  assert.deepEqual(res.body.sessions[0].sessionRef, { backend: "sqlite", id: "root", storagePath: "/agent/sessions.sqlite" });
  assert.equal(res.body.sessions[0].alive, true);
  assert.equal(res.body.sessions[1].parentSessionKey, codec.serialize({ backend: "sqlite", id: "root", storagePath: "/agent/sessions.sqlite" }));
});

test("SQLite session archive route cascades archive and unarchive through descendants", async () => {
  const { routes, codec, sessions, state, lifecycle } = setup();
  sessions.push(
    { id: "nested", cwd: "/work", storagePath: "/agent/sessions.sqlite", parentSessionId: "fork", preview: "nested", messageCount: 1 },
    { id: "independent", cwd: "/work", storagePath: "/agent/sessions.sqlite", parentSessionId: null, preview: "independent", messageCount: 1 },
  );
  state.runners.set("r-fork", { id: "r-fork", sessionRef: { backend: "sqlite", id: "fork", storagePath: "/agent/sessions.sqlite" }, proc: {} });
  state.runners.set("r-nested", { id: "r-nested", sessionRef: { backend: "sqlite", id: "nested", storagePath: "/agent/sessions.sqlite" }, proc: {} });
  state.runners.set("r-independent", { id: "r-independent", sessionRef: { backend: "sqlite", id: "independent", storagePath: "/agent/sessions.sqlite" }, proc: {} });
  const listed = response();
  await routes["GET /sessions"]({}, listed, new URL("http://localhost/sessions?dir=/work"));
  const key = codec.serialize({ backend: "sqlite", id: "root", storagePath: "/agent/sessions.sqlite" });

  const archived = response();
  await routes["POST /session/archive"]({ body: { sessionKey: key, archived: true } }, archived);
  assert.deepEqual(archived.body, { sessionKey: key, archived: true });

  const afterArchive = response();
  await routes["GET /sessions"]({}, afterArchive, new URL("http://localhost/sessions?dir=/work"));
  assert.equal(afterArchive.body.sessions.find((session) => session.id === "root").archived, true);
  assert.equal(afterArchive.body.sessions.find((session) => session.id === "fork").archived, true);
  assert.equal(afterArchive.body.sessions.find((session) => session.id === "nested").archived, true);
  assert.equal(afterArchive.body.sessions.find((session) => session.id === "independent").archived, false);
  assert.deepEqual(lifecycle.filter(([event]) => event === "stop").map(([, id]) => id).sort(), ["r-fork", "r-nested", "r1"]);

  const nestedKey = codec.serialize({ backend: "sqlite", id: "nested", storagePath: "/agent/sessions.sqlite" });
  const unarchived = response();
  await routes["POST /session/archive"]({ body: { sessionKey: nestedKey, archived: false } }, unarchived);
  assert.deepEqual(unarchived.body, { sessionKey: nestedKey, archived: false });

  const afterUnarchive = response();
  await routes["GET /sessions"]({}, afterUnarchive, new URL("http://localhost/sessions?dir=/work"));
  for (const id of ["root", "fork", "nested"]) {
    assert.equal(afterUnarchive.body.sessions.find((session) => session.id === id).archived, false);
  }
});

test("SQLite transcript reads mirror a session a live runner holds but the store lacks", async () => {
  const { routes, codec, catalog, recover } = setup();
  const key = codec.serialize({ backend: "sqlite", id: "fresh-thread", storagePath: "/agent/sessions.sqlite" });
  const stored = new Set();
  const read = (kind) => (id) => {
    if (id === "fresh-thread" && !stored.has(id)) throw new Error(`SQLite session not found: ${id}`);
    return kind === "entries" ? { sessionId: id, leafId: "a", entries: [] } : { sessionId: id, messages: [{ role: "assistant", content: id }] };
  };
  catalog.entries = read("entries");
  catalog.messages = read("messages");

  // No runner holds it: the miss is reported as before.
  const missing = response();
  await routes["GET /session-entries"]({}, missing, new URL(`http://localhost/session-entries?key=${key}`));
  assert.equal(missing.status, 500);
  assert.match(missing.body.error, /SQLite session not found: fresh-thread/);

  const recovered = [];
  recover.handler = async (reference) => { recovered.push(reference.id); stored.add(reference.id); return true; };
  const entries = response();
  await routes["GET /session-entries"]({}, entries, new URL(`http://localhost/session-entries?key=${key}`));
  assert.equal(entries.status, 200);
  assert.equal(entries.body.sessionId, "fresh-thread");

  stored.clear();
  const messages = response();
  await routes["GET /session-messages"]({}, messages, new URL(`http://localhost/session-messages?key=${key}`));
  assert.equal(messages.status, 200);
  assert.equal(messages.body.messages[0].content, "fresh-thread");
  assert.deepEqual(recovered, ["fresh-thread", "fresh-thread"]);

  // Other failures are not retried.
  catalog.entries = () => { throw new Error("database is locked"); };
  const locked = response();
  await routes["GET /session-entries"]({}, locked, new URL(`http://localhost/session-entries?key=${key}`));
  assert.equal(locked.status, 500);
  assert.deepEqual(recovered, ["fresh-thread", "fresh-thread"]);
});

test("SQLite routes resolve lookup, entries, messages, folders, and search by key", async () => {
  const { routes, codec } = setup();
  const key = codec.serialize({ backend: "sqlite", id: "fork", storagePath: "/agent/sessions.sqlite" });

  const lookup = response();
  await routes["GET /session-by-id"]({}, lookup, new URL("http://localhost/session-by-id?id=fork"));
  assert.equal(lookup.body.session.sessionKey, key);

  const entries = response();
  await routes["GET /session-entries"]({}, entries, new URL(`http://localhost/session-entries?key=${key}`));
  assert.equal(entries.body.sessionId, "fork");

  const messages = response();
  await routes["GET /session-messages"]({}, messages, new URL(`http://localhost/session-messages?key=${key}`));
  assert.equal(messages.body.messages[0].content, "fork");

  const folders = response();
  await routes["GET /session-folders"]({}, folders, new URL("http://localhost/session-folders?dir=/work"));
  assert.deepEqual(folders.body.current, "/work");

  const search = response();
  await routes["GET /search"]({}, search, new URL(`http://localhost/search?q=phrase&scope=session&key=${key}`));
  assert.equal(search.status, 200);
  assert.equal(search.body.results[0].sessionKey, key);
});

test("SQLite deletion stops its runner, delegates mutation, then releases resources", async () => {
  const calls = [];
  const { routes, codec, state, lifecycle } = setup({ sessionOperations: {
    capabilities: { delete: { sqlite: true } },
    async deleteSession(reference) { calls.push(reference.id); return { deleted: codec.serialize(reference) }; },
  } });
  const key = codec.serialize({ backend: "sqlite", id: "root", storagePath: "/agent/sessions.sqlite" });
  const responseValue = response();
  await routes["DELETE /session"]({}, responseValue, new URL(`http://localhost/session?key=${key}`));
  assert.equal(responseValue.status, 200);
  assert.deepEqual(calls, ["root"]);
  assert.deepEqual(lifecycle, [["stop", "r1"], ["changed"], ["release", "root"]]);
  assert.equal(state.runners.size, 0);
});

test("SQLite deletion failure preserves session resources and runner identity", async () => {
  const { routes, codec, state, lifecycle } = setup({ sessionOperations: {
    capabilities: { delete: { sqlite: true } },
    async deleteSession() { throw new Error("database busy"); },
  } });
  const key = codec.serialize({ backend: "sqlite", id: "root", storagePath: "/agent/sessions.sqlite" });
  const responseValue = response();
  await routes["DELETE /session"]({}, responseValue, new URL(`http://localhost/session?key=${key}`));
  assert.equal(responseValue.status, 500);
  assert.deepEqual(lifecycle, [["stop", "r1"]]);
  assert.equal(state.runners.size, 1);
});

test("SQLite routes reject file identities and unsupported mutation before side effects", async () => {
  const { routes, codec } = setup();
  const entries = response();
  await routes["GET /session-entries"]({}, entries, new URL("http://localhost/session-entries?path=/agent/sessions.sqlite"));
  assert.equal(entries.status, 404);
  const bareDatabase = response();
  await routes["DELETE /session"]({}, bareDatabase, new URL("http://localhost/session?path=/agent/sessions.sqlite"));
  assert.equal(bareDatabase.status, 400);
  const key = codec.serialize({ backend: "sqlite", id: "root", storagePath: "/agent/sessions.sqlite" });
  const deletion = response();
  await routes["DELETE /session"]({}, deletion, new URL(`http://localhost/session?key=${key}`));
  assert.equal(deletion.status, 409);
});


test("opening a saved Codex transcript includes native model state without starting a runner", async (t) => {
  const { routes, codec, sessions, state, lifecycle } = setup();
  const home = mkdtempSync(join(tmpdir(), "codex-open-state-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  state.config = { CODEX_HOME: home };
  sessions[0].harness = "codex";
  state.runners.get("r1").proc = null;
  mkdirSync(join(home, "sessions"));
  writeFileSync(join(home, "sessions", "rollout-date-root.jsonl"), [
    { type: "session_meta", payload: { model_provider: "openrouter" } },
    { type: "turn_context", payload: { model: "old-model" } },
    { type: "turn_context", payload: { model: "actual-model" } },
  ].map((record) => JSON.stringify(record) + "\n").join(""));
  const key = codec.serialize({ backend: "sqlite", id: "root", storagePath: "/agent/sessions.sqlite" });
  for (const pagination of ["", "&limit=1"]) {
    const res = response();
    await routes["GET /session-messages"]({}, res, new URL(`http://localhost/session-messages?key=${encodeURIComponent(key)}${pagination}`));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.state.model, { provider: "openrouter", id: "actual-model" });
    assert.equal(state.runners.get("r1").proc, null);
    assert.deepEqual(lifecycle, []);
  }
});
