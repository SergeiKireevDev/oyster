import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openAppStore } from "../server/persistence/appStore.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "oyster-app-persistence-"));
  const path = join(root, "oyster.sqlite");
  const databases = [];
  class CapturingDatabase {
    constructor(databasePath) {
      const database = new DatabaseSync(databasePath);
      databases.push(database);
      return database;
    }
  }
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { path, databases, Database: CapturingDatabase };
}

test("foundation constraints and explicit rollback preserve consistent rows", async (t) => {
  const { path, databases, Database } = fixture(t);
  const store = await openAppStore({ databasePath: path, Database });
  t.after(async () => await store.close());
  const database = databases[0];

  database.prepare("INSERT INTO app_settings(key, value, updated_at) VALUES (?, ?, ?)")
    .run("workdir", '"/workspace"', "2026-07-16T00:00:00.000Z");
  assert.throws(() => database.prepare("INSERT INTO app_settings(key, value, updated_at) VALUES (?, ?, ?)")
    .run("workdir", '"/other"', "2026-07-16T00:00:01.000Z"), /constraint/i);
  assert.throws(() => database.prepare("INSERT INTO operations(id, kind, status, stage, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("invalid", null, "pending", "start", "now", "now"), /constraint/i);

  database.exec("BEGIN IMMEDIATE");
  database.prepare("INSERT INTO operations(id, kind, status, stage, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("rolled-back", "test", "pending", "start", "now", "now");
  database.exec("ROLLBACK");
  assert.equal(database.prepare("SELECT count(*) AS count FROM operations").get().count, 0);
});

test("session owners are unique and durable operations retain their journal after owner deletion", async (t) => {
  const { path, Database } = fixture(t);
  const store = await openAppStore({ databasePath: path, Database });
  t.after(async () => await store.close());

  const owner = await store.repositories.sessions.upsert({ backend: "sqlite", sessionId: "session-1", storagePath: null, createdAt: "created" });
  const duplicate = await store.repositories.sessions.upsert({ backend: "sqlite", sessionId: "session-1", storagePath: null, createdAt: "later" });
  assert.equal(duplicate.id, owner.id);
  assert.equal(duplicate.created_at, "created");
  assert.equal(duplicate.status, "active");
  assert.equal(duplicate.archived, 0);
  assert.equal(await store.repositories.sessions.setArchived(owner.id, true), 1);
  assert.equal((await store.repositories.sessions.find({ backend: "sqlite", sessionId: "session-1" })).archived, 1);

  await store.transaction(async (repositories) => await repositories.operations.create({
    id: "delete-1", ownerId: owner.id, kind: "delete_session", status: "pending",
    stage: "persisted", payload: '{"sessionId":"session-1"}', createdAt: "created",
  }));
  assert.equal((await store.repositories.operations.find("delete-1")).owner_id, owner.id);
  assert.equal(await store.repositories.sessions.delete(owner.id), 1);
  assert.equal((await store.repositories.operations.find("delete-1")).owner_id, null);
  assert.equal(await store.repositories.operations.update("delete-1", { status: "completed", stage: "done", updatedAt: "finished" }), 1);
  assert.equal((await store.repositories.operations.find("delete-1")).status, "completed");
});

test("checkpoint repository atomically replaces and reloads backend-neutral records", async (t) => {
  const { path, Database } = fixture(t);
  const first = await openAppStore({ databasePath: path, Database });
  const checkpoint = {
    hash: "abc123", anchorId: "entry-1", leafId: "entry-2", dir: "/work",
    sessionRef: { backend: "sqlite", id: "session-1", storagePath: "/agent/sessions.sqlite" },
    message: "saved", timestamp: "2026-07-16T00:00:00.000Z",
  };
  await first.repositories.checkpoints.save({ "session-1": [checkpoint] });
  assert.deepEqual(await first.repositories.checkpoints.load(), { "session-1": [checkpoint] });
  await first.close();

  const second = await openAppStore({ databasePath: path, Database });
  t.after(async () => await second.close());
  assert.deepEqual(await second.repositories.checkpoints.load(), { "session-1": [checkpoint] });
  await second.repositories.checkpoints.save({});
  assert.deepEqual(await second.repositories.checkpoints.load(), {});
});

test("checkpoint row operations isolate identities and replace fork inheritance", async (t) => {
  const { path, Database } = fixture(t);
  const store = await openAppStore({ databasePath: path, Database });
  t.after(async () => await store.close());
  const sqliteRef = { backend: "sqlite", id: "shared", storagePath: "/agent/sessions.sqlite" };
  const jsonlRef = { backend: "jsonl", id: "shared", storagePath: "/agent/sessions/shared.jsonl" };
  const sqliteCheckpoint = { hash: "same", anchorId: "sqlite-entry", sessionRef: sqliteRef, timestamp: "sqlite-time" };
  const jsonlCheckpoint = { hash: "same", anchorId: "jsonl-entry", sessionRef: jsonlRef, sessionPath: jsonlRef.storagePath, timestamp: "jsonl-time" };

  assert.deepEqual(await store.repositories.checkpoints.record(sqliteRef, sqliteCheckpoint), sqliteCheckpoint);
  assert.deepEqual(await store.repositories.checkpoints.record(jsonlRef, jsonlCheckpoint), jsonlCheckpoint);
  assert.deepEqual(await store.repositories.checkpoints.listForSession(sqliteRef), [sqliteCheckpoint]);
  assert.deepEqual(await store.repositories.checkpoints.listBySessionId("shared", "jsonl"), [jsonlCheckpoint]);
  assert.deepEqual(await store.repositories.checkpoints.findBySessionId("shared", "sqlite", "same"), sqliteCheckpoint);

  const forkRef = { backend: "sqlite", id: "fork", storagePath: sqliteRef.storagePath };
  const inherited = [{ ...sqliteCheckpoint, sessionRef: forkRef }];
  await store.repositories.checkpoints.replaceForSession(forkRef, inherited);
  assert.deepEqual(await store.repositories.checkpoints.listForSession(forkRef), inherited);
  await store.repositories.checkpoints.replaceForSession(forkRef, []);
  assert.deepEqual(await store.repositories.checkpoints.listForSession(forkRef), []);
});

test("deleting one app-session owner cascades only its checkpoint rows", async (t) => {
  const { path, Database } = fixture(t);
  const store = await openAppStore({ databasePath: path, Database });
  t.after(async () => await store.close());
  const rootRef = { backend: "sqlite", id: "root", storagePath: "/agent/sessions.sqlite" };
  const forkRef = { backend: "sqlite", id: "fork", storagePath: "/agent/sessions.sqlite" };
  const rootCheckpoint = { hash: "root-hash", anchorId: "root-entry", sessionRef: rootRef, timestamp: "root-time" };
  const forkCheckpoint = { hash: "fork-hash", anchorId: "fork-entry", sessionRef: forkRef, timestamp: "fork-time" };
  await store.repositories.checkpoints.record(rootRef, rootCheckpoint);
  await store.repositories.checkpoints.record(forkRef, forkCheckpoint);
  const rootOwner = await store.repositories.sessions.find({ backend: rootRef.backend, sessionId: rootRef.id, storagePath: rootRef.storagePath });

  await store.transaction(async (repositories) => await repositories.sessions.delete(rootOwner.id));

  assert.deepEqual(await store.repositories.checkpoints.listForSession(rootRef), []);
  assert.deepEqual(await store.repositories.checkpoints.listForSession(forkRef), [forkCheckpoint]);
  assert.equal((await store.repositories.sessions.find({ backend: forkRef.backend, sessionId: forkRef.id, storagePath: forkRef.storagePath })).status, "active");
});

test("startup hydration rebuilds durable snapshots without starting resources", async (t) => {
  const { path, databases, Database } = fixture(t);
  const store = await openAppStore({ databasePath: path, Database });
  t.after(async () => await store.close());
  const database = databases[0];
  database.prepare("INSERT INTO app_settings(key, value, updated_at) VALUES (?, ?, ?)")
    .run("workdir", '"/workspace"', "2026-07-16T00:00:00.000Z");
  const insertOperation = database.prepare("INSERT INTO operations(id, kind, status, stage, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
  insertOperation.run("pending", "delete_session", "running", "agent_delete", "2026-07-16T00:00:00.000Z", "2026-07-16T00:00:01.000Z");
  insertOperation.run("done", "delete_session", "completed", "done", "2026-07-15T00:00:00.000Z", "2026-07-15T00:00:01.000Z");

  assert.deepEqual(await store.hydrate(), {
    settings: [{ key: "workdir", value: '"/workspace"', updated_at: "2026-07-16T00:00:00.000Z" }],
    hublots: [],
    incompleteOperations: [{
      id: "pending", owner_id: null, kind: "delete_session", status: "running", stage: "agent_delete",
      payload: null, error: null, created_at: "2026-07-16T00:00:00.000Z", updated_at: "2026-07-16T00:00:01.000Z",
    }],
  });
});

test("startup reconciliation marks operations interrupted before hydration", async (t) => {
  const { path, databases, Database } = fixture(t);
  const store = await openAppStore({ databasePath: path, Database });
  t.after(async () => await store.close());
  databases[0].prepare("INSERT INTO operations(id, kind, status, stage, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("running", "delete_session", "running", "agent_delete", "created", "started");

  assert.equal(await store.reconcileInterruptedOperations("restarted"), 1);
  assert.equal(await store.reconcileInterruptedOperations("again"), 0);
  assert.deepEqual((await store.hydrate()).incompleteOperations, [{
    id: "running", owner_id: null, kind: "delete_session", status: "interrupted", stage: "agent_delete",
    payload: null, error: "server restarted during operation", created_at: "created", updated_at: "restarted",
  }]);
});

test("repository atomic writes compose with store transactions and roll back together", async (t) => {
  const { path, Database } = fixture(t);
  const store = await openAppStore({ databasePath: path, Database });
  t.after(async () => await store.close());
  const reference = { backend: "sqlite", id: "atomic", storagePath: "/agent/sessions.sqlite" };
  const checkpoint = { hash: "hash", anchorId: "anchor", sessionRef: reference, timestamp: "created" };

  await assert.rejects(() => store.transaction(async (repositories) => {
    await repositories.checkpoints.record(reference, checkpoint);
    const owner = await repositories.sessions.find({ backend: reference.backend, sessionId: reference.id, storagePath: reference.storagePath });
    await repositories.routines.upsert({ id: "routine", ownerId: owner.id, name: "atomic.sh", script: "echo test", now: "created" });
    await repositories.routines.createRun({ id: "run", routineId: "routine", mode: "run", startedAt: "started" });
    await repositories.routines.appendLog("run", "stdout", "not committed", "logged");
    throw new Error("roll everything back");
  }), /roll everything back/);

  assert.deepEqual(await store.repositories.checkpoints.listForSession(reference), []);
  assert.equal(await store.repositories.sessions.find({ backend: reference.backend, sessionId: reference.id, storagePath: reference.storagePath }), null);
  assert.equal(await store.repositories.routines.findByName("atomic.sh"), null);
});

test("closing and reopening the app store preserves data without rerunning migrations", async (t) => {
  const { path, databases, Database } = fixture(t);
  const first = await openAppStore({ databasePath: path, Database });
  databases[0].prepare("INSERT INTO app_settings(key, value, updated_at) VALUES (?, ?, ?)")
    .run("workdir", '"/workspace"', "2026-07-16T00:00:00.000Z");
  await first.close();

  const second = await openAppStore({ databasePath: path, Database });
  t.after(async () => await second.close());
  assert.deepEqual(second.migrationStatus, { currentVersion: 22, appliedVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22] });
  assert.equal(databases[1].prepare("SELECT value FROM app_settings WHERE key = ?").get("workdir").value, '"/workspace"');
  assert.equal(databases[1].prepare("SELECT count(*) AS count FROM schema_migrations").get().count, 22);
});

test("WAL permits concurrent readers and committed cross-connection writes", async (t) => {
  const { path, databases, Database } = fixture(t);
  const first = await openAppStore({ databasePath: path, Database });
  const second = await openAppStore({ databasePath: path, Database });
  t.after(async () => { await second.close(); await first.close(); });
  const [writer, reader] = databases;

  assert.equal(writer.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(writer.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(writer.prepare("PRAGMA busy_timeout").get().timeout, 5000);
  assert.equal(writer.prepare("PRAGMA synchronous").get().synchronous, 1);

  writer.exec("BEGIN IMMEDIATE");
  writer.prepare("INSERT INTO app_settings(key, value, updated_at) VALUES (?, ?, ?)")
    .run("selected", '"r1"', "2026-07-16T00:00:00.000Z");
  assert.equal(reader.prepare("SELECT count(*) AS count FROM app_settings").get().count, 0);
  writer.exec("COMMIT");
  assert.equal(reader.prepare("SELECT value FROM app_settings WHERE key = ?").get("selected").value, '"r1"');
});
