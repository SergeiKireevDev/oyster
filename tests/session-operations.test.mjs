import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSessionOperations } from "../server/session-operations.mjs";
import { createSessionReferenceCodec } from "../server/session-references.mjs";
import { createSqliteSessionCatalog } from "../server/sessions/sqliteCatalog.mjs";

const LOCAL_PI = process.env.PI_SQLITE_TEST_BIN ?? fileURLToPath(new URL("../pi/packages/coding-agent/dist/cli.js", import.meta.url));
const SKIP_SQLITE_CONTRACT = process.env.PI_SQLITE_CONTRACT_TEST === "skip";
const SQLITE_REPOSITORY_MODULE = SKIP_SQLITE_CONTRACT
  ? null
  : pathToFileURL(join(dirname(realpathSync(LOCAL_PI)), "core", "sqlite-session-repository.js")).href;

test("SQLite deletion delegates to the configured pi repository operation", {
  skip: SKIP_SQLITE_CONTRACT ? "PI_SQLITE_CONTRACT_TEST=skip" : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-operation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, "sessions.sqlite");
  const module = await import(SQLITE_REPOSITORY_MODULE);
  const repository = new module.CodingAgentSqliteSessionRepository(databasePath);
  const created = await repository.create({ id: "delete-me", cwd: root });
  await created.close();
  const codec = createSessionReferenceCodec({ agentDir: root, sqlitePath: databasePath });
  const operations = createSessionOperations({
    config: { PI_BIN: LOCAL_PI },
    sessionReferences: codec,
  });
  assert.equal(operations.capabilities.delete.sqlite, true);
  await operations.deleteSession({ backend: "sqlite", id: "delete-me", storagePath: databasePath });
  assert.equal(await createSqliteSessionCatalog({ databasePath }).findById("delete-me"), null);
});

test("SQLite exact-entry fork delegates to pi and preserves parent identity", {
  skip: SKIP_SQLITE_CONTRACT ? "PI_SQLITE_CONTRACT_TEST=skip" : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-fork-operation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, "sessions.sqlite");
  const module = await import(SQLITE_REPOSITORY_MODULE);
  const repository = new module.CodingAgentSqliteSessionRepository(databasePath);
  const source = await repository.create({ id: "source", cwd: root });
  await source.appendMessage({ role: "user", content: "fork here", timestamp: Date.now() });
  const entryId = await source.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  await source.close();
  const codec = createSessionReferenceCodec({ agentDir: root, sqlitePath: databasePath });
  const operations = createSessionOperations({ config: { PI_BIN: LOCAL_PI }, sessionReferences: codec });
  const fork = await operations.forkSession({ backend: "sqlite", id: "source", storagePath: databasePath }, {
    entryId, cwd: root, id: "forked",
  });
  assert.deepEqual(fork.sessionRef, { backend: "sqlite", id: "forked", storagePath: databasePath });
  assert.equal((await createSqliteSessionCatalog({ databasePath }).findById("forked")).parentSessionId, "source");
});

test("SQLite exact-entry fork behind a compaction keeps the ancestry and leaves nothing behind on failure", {
  skip: SKIP_SQLITE_CONTRACT ? "PI_SQLITE_CONTRACT_TEST=skip" : false,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-session-fork-compaction-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, "sessions.sqlite");
  const module = await import(SQLITE_REPOSITORY_MODULE);
  const repository = new module.CodingAgentSqliteSessionRepository(databasePath);
  const source = await repository.create({ id: "source", cwd: root });
  const append = (role, text) => source.appendMessage({ role, content: [{ type: "text", text }], timestamp: Date.now() });
  await append("user", "earlier");
  const kept = await append("assistant", "first kept");
  await source.appendCompaction("summary", kept, 500);
  const quoted = await append("assistant", "quote here");
  const tip = await append("user", "later");
  await source.close();
  const codec = createSessionReferenceCodec({ agentDir: root, sqlitePath: databasePath });
  const operations = createSessionOperations({ config: { PI_BIN: LOCAL_PI }, sessionReferences: codec });
  const reference = { backend: "sqlite", id: "source", storagePath: databasePath };
  const catalog = createSqliteSessionCatalog({ databasePath });

  await operations.forkSession(reference, { entryId: quoted, cwd: root, id: "mid" });
  await operations.forkSession(reference, { entryId: tip, cwd: root, id: "tip" });
  assert.equal((await catalog.entries("mid")).leafId, quoted);
  assert.equal((await catalog.entries("tip")).leafId, tip);
  assert.equal((await catalog.findById("mid")).messageCount, 3);
  assert.equal((await catalog.findById("tip")).messageCount, 4);

  await assert.rejects(operations.forkSession(reference, { entryId: "missing", cwd: root, id: "broken" }), /Entry missing not found/);
  assert.equal(await catalog.findById("broken"), null);
  assert.deepEqual((await catalog.list()).map((session) => session.id).sort(), ["mid", "source", "tip"]);
});

test("session operations validate their required dependencies", () => {
  const codec = createSessionReferenceCodec({ agentDir: "/agent" });
  assert.throws(() => createSessionOperations(), /config\.PI_BIN is required/);
  assert.throws(
    () => createSessionOperations({ config: { PI_BIN: "/pi" }, sessionReferences: {} }),
    /sessionReferences must provide validate and serialize/,
  );
  assert.throws(
    () => createSessionOperations({ config: { PI_BIN: "/pi" }, sessionReferences: codec, unlinkFile: null }),
    /unlinkFile must be a function/,
  );
  assert.throws(
    () => createSessionOperations({ config: { PI_BIN: "/pi" }, sessionReferences: codec, loadSqliteRepository: true }),
    /loadSqliteRepository must be a function/,
  );
});

test("JSONL deletion waits for asynchronous file removal", async () => {
  const codec = createSessionReferenceCodec({ agentDir: "/agent" });
  const calls = [];
  const operations = createSessionOperations({
    config: { PI_BIN: "/missing/dist/cli.js" },
    sessionReferences: codec,
    unlinkFile: async (path) => { await Promise.resolve(); calls.push(path); },
  });
  const reference = { backend: "jsonl", id: "session", storagePath: "/agent/sessions/session.jsonl" };
  assert.deepEqual(await operations.deleteSession(reference), {
    backend: "jsonl", id: "session", deleted: "/agent/sessions/session.jsonl",
  });
  assert.deepEqual(calls, ["/agent/sessions/session.jsonl"]);
});

test("session operations expose capability failures without loading a repository", async () => {
  const codec = createSessionReferenceCodec({ agentDir: "/agent", sqlitePath: "/agent/sessions.sqlite" });
  const operations = createSessionOperations({
    config: { PI_BIN: "/missing/dist/cli.js" },
    sessionReferences: codec,
  });
  assert.equal(operations.capabilities.delete.sqlite, false);
  await assert.rejects(
    () => operations.deleteSession({ backend: "sqlite", id: "session", storagePath: "/agent/sessions.sqlite" }),
    (error) => error.code === "capability_unavailable",
  );
});

test("SQLite repository loading is cached and retried after transient failures", async () => {
  const codec = createSessionReferenceCodec({ agentDir: "/agent", sqlitePath: "/agent/sessions.sqlite" });
  const reference = { backend: "sqlite", id: "session", storagePath: "/agent/sessions.sqlite" };
  let loads = 0;
  class Repository {
    async deleteById() {}
  }
  const operations = createSessionOperations({
    config: { PI_BIN: "/virtual/dist/cli.js" },
    sessionReferences: codec,
    loadSqliteRepository: async () => {
      loads += 1;
      if (loads === 1) throw new Error("temporary loader failure");
      return Repository;
    },
  });

  await assert.rejects(() => operations.deleteSession(reference), (error) => {
    assert.equal(error.code, "capability_unavailable");
    assert.match(error.message, /cannot load SQLite session operations/);
    assert.equal(error.cause?.message, "temporary loader failure");
    return true;
  });
  await operations.deleteSession(reference);
  await operations.deleteSession(reference);
  assert.equal(loads, 2);
});

test("SQLite fork closes invalid sessions and preserves operation and cleanup failures", async () => {
  const codec = createSessionReferenceCodec({ agentDir: "/agent", sqlitePath: "/agent/sessions.sqlite" });
  const reference = { backend: "sqlite", id: "session", storagePath: "/agent/sessions.sqlite" };
  const metadataError = new Error("metadata failed");
  const closeError = new Error("close failed");
  let closes = 0;
  class Repository {
    async fork() {
      return {
        async getMetadata() { throw metadataError; },
        async close() { closes += 1; throw closeError; },
      };
    }
  }
  const operations = createSessionOperations({
    config: { PI_BIN: "/virtual/dist/cli.js" },
    sessionReferences: codec,
    loadSqliteRepository: async () => Repository,
  });

  await assert.rejects(() => operations.forkSession(reference), (error) => {
    assert(error instanceof AggregateError);
    assert.deepEqual(error.errors, [metadataError, closeError]);
    assert.equal(error.cause, metadataError);
    return true;
  });
  assert.equal(closes, 1);
});

test("SQLite fork closes a malformed session when cleanup is available", async () => {
  const codec = createSessionReferenceCodec({ agentDir: "/agent", sqlitePath: "/agent/sessions.sqlite" });
  const reference = { backend: "sqlite", id: "session", storagePath: "/agent/sessions.sqlite" };
  let closed = false;
  class Repository {
    async fork() { return { async close() { closed = true; } }; }
  }
  const operations = createSessionOperations({
    config: { PI_BIN: "/virtual/dist/cli.js" },
    sessionReferences: codec,
    loadSqliteRepository: async () => Repository,
  });

  await assert.rejects(
    () => operations.forkSession(reference),
    (error) => error.code === "capability_unavailable" && /invalid SQLite fork session/.test(error.message),
  );
  assert.equal(closed, true);
});

test("session route deletion releases resources only after repository success", async () => {
  const codec = createSessionReferenceCodec({ agentDir: "/agent", sqlitePath: "/agent/sessions.sqlite" });
  const reference = { backend: "sqlite", id: "session", storagePath: "/agent/sessions.sqlite" };
  const calls = [];
  class Repository {
    constructor(path) { calls.push(["construct", path]); }
    async deleteById(id) { calls.push(["delete", id]); }
  }
  const operations = createSessionOperations({
    config: { PI_BIN: "/virtual/dist/cli.js" },
    sessionReferences: codec,
    loadSqliteRepository: async () => Repository,
  });
  assert.deepEqual(await operations.deleteSession(reference), {
    backend: "sqlite", id: "session", deleted: codec.serialize(reference),
  });
  assert.deepEqual(calls, [["construct", "/agent/sessions.sqlite"], ["delete", "session"]]);
});
