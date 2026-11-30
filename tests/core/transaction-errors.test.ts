// Injected rollback failures, on synthetic connections and on a store's own, check that cleanup never masks the
// original error.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { StoreObservers } from "../../packages/core/src/context.ts";
import { createDatabaseFile, derivedDbError, openIndexDb } from "../../packages/core/src/db.ts";
import { projectAndQuery } from "../../packages/core/src/replay.ts";
import { INDEX_SCHEMA, LOCK_SCHEMA, STATE_SCHEMA } from "../../packages/core/src/schema.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

test("database creation keeps the original error when rollback also fails", (t) => {
  const path = join(tempDir(t), "new.db");
  const original = new Error("fill failed");
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql === "ROLLBACK") throw new Error("rollback failed");
  });
  assert.throws(
    () =>
      createDatabaseFile(path, LOCK_SCHEMA, () => {
        throw original;
      }),
    (e) => e === original,
  );
});

test("projection keeps the original error when its read snapshot cleanup fails", (t) => {
  const journal = new DatabaseSync(":memory:");
  const state = new DatabaseSync(":memory:");
  t.after(() => {
    journal.close();
    state.close();
  });
  journal.exec(`CREATE TABLE events(seq INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT; INSERT INTO meta VALUES ('journal_id', 'synthetic');`);
  const original = new Error("observer failed");
  const exec = journal.exec;
  t.mock.method(journal, "exec", (sql: string) => {
    exec.call(journal, sql);
    if (sql === "ROLLBACK") throw new Error("rollback failed");
  });
  assert.throws(
    () =>
      projectAndQuery(journal, state, [], () => undefined, {
        afterSnapshot: () => {
          throw original;
        },
      }),
    (e) => e === original,
  );
  assert.equal(journal.isTransaction, false);
});

test("opening a new derived database keeps the original error when its rollback also fails", (t) => {
  const path = join(tempDir(t), "index.db");
  const original = new Error("schema failed");
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    // The schema is applied inside the creation transaction, after BEGIN IMMEDIATE.
    if (sql === INDEX_SCHEMA.ddl) throw original;
    exec.call(this, sql);
    if (sql === "ROLLBACK") throw new Error("rollback failed");
  });
  assert.throws(
    () => openIndexDb(path, { check: false }),
    (e) => e === original,
  );
});

test("opening or creating an FTS index on an incompatible SQLite reports a requirement, not corruption", (t) => {
  const path = join(tempDir(t), "index.db");
  const exec = DatabaseSync.prototype.exec;
  const messages = ['unrecognized option: "contentless_delete"', "no such module: fts5"];
  let cause = messages[0];
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === INDEX_SCHEMA.ddl) throw Object.assign(new Error(cause), { code: "ERR_SQLITE_ERROR", errcode: 1 });
    return exec.call(this, sql);
  });
  for (cause of messages) {
    const error = throwsStoreError(() => openIndexDb(path, { check: false }), "NotAvailable");
    assert.match(error.message, /SQLite 3\.43 or newer with FTS5/);
    throwsStoreError(() => createDatabaseFile(join(tempDir(t), "index.db"), INDEX_SCHEMA), "NotAvailable");
    const malformed = Object.assign(new Error(`malformed database schema: ${cause}`), {
      code: "ERR_SQLITE_ERROR",
      errcode: 11,
    });
    throwsStoreError(() => {
      throw derivedDbError(malformed, "index.db");
    }, "NotAvailable");
  }
});

test("library search keeps the body's error when its index read snapshot cleanup fails", (t) => {
  const rollback = failNextRollback(t);
  // Armed just before the candidate read, so the store's own earlier transactions end as usual.
  const { home, store } = indexedStore(t, { search: { afterSync: rollback.arm } });
  // A newer process rebuilt index.db while the handle has it open: the candidate read stops inside its snapshot.
  setUserVersion(home, "index.db", INDEX_SCHEMA.userVersion + 1);
  const error = throwsStoreError(
    () => store.search({ scopes: ["user"], maxTier: "open", queries: ["lantern"], syncIndex: false }),
    "StoreTooNew",
  );
  assert.deepEqual(error.details, {
    file: "index.db",
    found: INDEX_SCHEMA.userVersion + 1,
    supported: INDEX_SCHEMA.userVersion,
  });
  assert.equal(rollback.failed(), 1);
});

test("the library overview keeps the body's error when its read snapshot cleanup fails", (t) => {
  const rollback = failNextRollback(t);
  const { home, store } = indexedStore(t);
  setUserVersion(home, "state.db", STATE_SCHEMA.userVersion + 1);
  rollback.arm();
  const error = throwsStoreError(() => store.libraryOverview(), "StoreTooNew");
  assert.deepEqual(error.details, {
    file: "state.db",
    found: STATE_SCHEMA.userVersion + 1,
    supported: STATE_SCHEMA.userVersion,
  });
  assert.equal(rollback.failed(), 1);
});

// A failure to read or write a file inside a transaction (here a made-up node:sqlite error of a full disk, a
// read-only file or I/O, thrown by an observer at the step it observes) is StorageFailed naming the transaction's
// file, with SQLite's extended code and its message, and no repair command; a SQL or constraint error stays as it is.
test("a storage failure inside a transaction is StorageFailed naming its file; other SQLite errors stay as they are", (t) => {
  const sqliteError = (errcode: number, message: string) =>
    Object.assign(new Error(message), { code: "ERR_SQLITE_ERROR", errcode });
  let fail: { at: "commit" | "projected" | "snapshot"; error: Error } | null = null;
  const thrower = (at: "commit" | "projected" | "snapshot") => () => {
    if (fail?.at !== at) return;
    const { error } = fail;
    fail = null;
    throw error;
  };
  const { home, store } = indexedStore(t, {
    ingestFile: { beforeCommit: thrower("commit") },
    projection: { onProjected: thrower("projected"), afterSnapshot: thrower("snapshot") },
  });
  const note = join(dirname(home), "note.md");
  writeFileSync(note, "# Lantern\n\nSynthetic text, changed.\n");
  const ingest = () =>
    store.ingestFile(
      { path: note, scope: "user", tier: "open", actor: "human", entry: "test" },
      { homeDir: dirname(home) },
    );
  const cases = [
    { at: "commit", errcode: 13, message: "database or disk is full", file: "journal.db", run: ingest },
    {
      at: "projected",
      errcode: 8 | (3 << 8),
      message: "attempt to write a readonly database",
      file: "state.db",
      run: () => store.state.projects({ maxTier: "open" }),
    },
    {
      at: "snapshot",
      errcode: 10 | (1 << 8),
      message: "disk I/O error",
      file: "state.db",
      run: () => store.state.projects({ maxTier: "open" }),
    },
  ] as const;
  for (const { at, errcode, message, file, run } of cases) {
    fail = { at, error: sqliteError(errcode, message) };
    const failed = throwsStoreError(run, "StorageFailed", { file, sqlite: errcode });
    assert.equal(failed.message, `${file} cannot be read or written: ${message}`);
  }
  for (const errcode of [19 | (7 << 8), 1]) {
    const error = sqliteError(errcode, "made-up SQL error");
    fail = { at: "commit", error };
    assert.throws(ingest, (caught) => caught === error, `errcode ${errcode} is not a storage failure`);
  }
  assert.equal(ingest().status, "updated", "nothing was written by the failed attempts");
});

/**
 * Mock DatabaseSync.prototype.exec for the rest of t: every statement runs as usual, and once arm() has been called
 * the next ROLLBACK, on any connection, runs and then throws "rollback failed". failed() counts the ROLLBACKs made to
 * fail.
 */
function failNextRollback(t: TestContext): { arm: () => void; failed: () => number } {
  let armed = false;
  let failed = 0;
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (armed && sql === "ROLLBACK") {
      armed = false;
      failed++;
      throw new Error("rollback failed");
    }
  });
  return {
    arm: () => {
      armed = true;
    },
    failed: () => failed,
  };
}

/** A store with one ingested and indexed note, and a handle on it (with observers) that the test closes. */
function indexedStore(t: TestContext, observers?: StoreObservers): { home: string; store: Store } {
  const dir = tempDir(t);
  const home = newStore(dir);
  const note = join(dir, "note.md");
  writeFileSync(note, "# Lantern\n\nSynthetic text.\n");
  const store = openStore({ home, yieldCheck: false, observers });
  t.after(() => store.close());
  store.ingestFile({ path: note, scope: "user", tier: "open", actor: "human", entry: "test" }, { homeDir: dir });
  store.syncIndex();
  return { home, store };
}

/** Set the user_version of home's derived database file, through a connection of its own. */
function setUserVersion(home: string, file: string, version: number): void {
  const db = new DatabaseSync(join(home, "derived", file), { timeout: 5_000 });
  try {
    db.exec(`PRAGMA user_version = ${version}`);
  } finally {
    db.close();
  }
}
