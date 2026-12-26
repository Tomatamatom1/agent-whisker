// Check identity separately from version; newer stores need a restart, not repair of healthy data, and an older
// derived file is rebuilt rather than reported as corrupt. A derived file refused as newer names its own value and
// this code's in details { file, found, supported }; authoritative files and store.lock keep the version fields.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  checkIdentity,
  openIndexDb,
  openKeptSessionsDb,
  openSessionsDb,
  openStateDb,
  peekIndexDb,
  peekKeptSessionsDb,
  peekSessionsDb,
} from "../../packages/core/src/db.ts";
import { StoreError } from "../../packages/core/src/errors.ts";
import { reducersVersion } from "../../packages/core/src/replay.ts";
import {
  INDEX_SCHEMA,
  JOURNAL_SCHEMA,
  KEPT_SESSIONS_SCHEMA,
  LOCK_SCHEMA,
  SESSIONS_SCHEMA,
  STATE_SCHEMA,
} from "../../packages/core/src/schema.ts";
import { REDUCERS } from "../../packages/core/src/state.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { exclusiveAvailable, newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

for (const [schema, open, peek] of [
  [STATE_SCHEMA, openStateDb, openStateDb],
  [INDEX_SCHEMA, openIndexDb, peekIndexDb],
  [SESSIONS_SCHEMA, openSessionsDb, peekSessionsDb],
  [
    KEPT_SESSIONS_SCHEMA,
    (path: string) => openKeptSessionsDb(path, { check: true }),
    (path: string) => peekKeptSessionsDb(path, { check: true }),
  ],
] as const) {
  test(`${schema.file} distinguishes newer schemas from wrong identities on open and peek`, (t) => {
    const path = join(tempDir(t), schema.file);
    open(path).close();
    peek(path)?.close();
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${schema.userVersion + 1}`);
    db.close();
    for (const read of [open, peek]) {
      assert.throws(
        () => read(path),
        (error) => newer(error, schema.userVersion, schema !== KEPT_SESSIONS_SCHEMA),
      );
    }
    const wrong = new DatabaseSync(path);
    wrong.exec("PRAGMA application_id = 42");
    wrong.close();
    for (const read of [open, peek]) {
      assert.throws(() => read(path), { code: "Corrupt" });
    }
  });
}

/** Assert a StoreTooNew for a file one version above supported; derived files carry { file, found, supported }. */
function newer(error: unknown, supported: number, derived: boolean): boolean {
  assert.ok(error instanceof StoreError);
  assert.equal(error.code, "StoreTooNew");
  assert.match(error.message, /written by a newer agent-whisker version/);
  assert.ok(error.message.includes(`on-disk v${supported + 1}, this process supports v${supported}`));
  assert.match(error.message, /restart.*process.*MCP server.*client/i);
  const file = error.details?.file;
  assert.deepEqual(
    error.details,
    derived
      ? { file, found: supported + 1, supported }
      : {
          file,
          applicationId: error.details?.applicationId,
          userVersion: supported + 1,
          supportedUserVersion: supported,
        },
  );
  return true;
}

test("truth and lock identity checks explain newer schemas without hiding wrong applications", () => {
  for (const schema of [JOURNAL_SCHEMA, LOCK_SCHEMA]) {
    const identity = { applicationId: schema.applicationId, userVersion: schema.userVersion + 1 };
    assert.throws(
      () => checkIdentity(identity, schema),
      (error) => newer(error, schema.userVersion, false),
    );
    assert.throws(() => checkIdentity({ ...identity, applicationId: 42 }, schema), { code: "NotAStore" });
  }
});

test("openStore preserves newer state.db and releases its lock", (t) => {
  const home = newStore(tempDir(t));
  const db = new DatabaseSync(join(home, "derived", "state.db"));
  db.exec(`PRAGMA user_version = ${STATE_SCHEMA.userVersion + 1}`);
  db.close();
  assert.throws(
    () => openStore({ home }),
    (error) => newer(error, STATE_SCHEMA.userVersion, true),
  );
  assert.equal(exclusiveAvailable(home), true);
});

/** The table names of the SQLite database at path, sorted, without SQLite's own and FTS5's shadow tables. */
function tableNames(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => String(row.name))
      .filter((name) => !name.startsWith("chunk_fts_"))
      .sort();
  } finally {
    db.close();
  }
}

/**
 * Set an existing database's user_version to version and add a table that no current schema has, as state.db 2's
 * memory_items is for state.db 3.
 */
function makeOlder(path: string, version: number): void {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE memory_items(x INTEGER) STRICT; PRAGMA user_version = ${version};`);
  db.close();
}

// state.db and index.db of an older version, with their application ids, are rebuilt at open: in the creation
// transaction every table and index is dropped and the current schema applied, and the projection or index is built
// again from truth/. A read-only peek treats the older index as absent and leaves it alone. Version 0 with the right
// application id was never written by agent-whisker and stays Corrupt.
test("an older state.db or index.db is rebuilt, not reported as corrupt", (t) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  const note = join(dir, "note.md");
  writeFileSync(note, "# Lantern\n\nSynthetic text.\n");
  let store = openStore({ home, yieldCheck: false });
  store.ingestFile({ path: note, scope: "user", tier: "open", actor: "human", entry: "test" }, { homeDir: dir });
  store.syncIndex();
  const documents = store.state.documents({ scope: "user", maxTier: "open" });
  store.close();

  const state = join(home, "derived", "state.db");
  for (const older of [1, STATE_SCHEMA.userVersion - 1]) {
    makeOlder(state, older);
    store = openStore({ home, yieldCheck: false });
    assert.deepEqual(tableNames(state), [...STATE_SCHEMA.tables].sort(), `state.db ${older}: current tables only`);
    assert.deepEqual(store.state.documents({ scope: "user", maxTier: "open" }), documents, `state.db ${older}`);
    store.close();
    const db = new DatabaseSync(state, { readOnly: true });
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, STATE_SCHEMA.userVersion);
    db.close();
  }

  const index = join(home, "derived", "index.db");
  makeOlder(index, INDEX_SCHEMA.userVersion - 1);
  store = openStore({ home, yieldCheck: false });
  assert.deepEqual(store.indexStatus(), { present: false }, "a peek treats an older index as absent");
  assert.ok(tableNames(index).includes("memory_items"), "the peek changed nothing");
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.deepEqual(tableNames(index), [...INDEX_SCHEMA.tables].sort());
  store.close();

  makeOlder(state, 0);
  assert.throws(() => openStore({ home, yieldCheck: false }), { code: "Corrupt" });
});

/** Run sql on the derived database file of home, through a connection of its own. */
function tamper(home: string, file: string, sql: string, ...values: string[]): void {
  const db = new DatabaseSync(join(home, "derived", file), { timeout: 5_000 });
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
}

/** A store with one ingested and indexed note, and a handle on it that the test closes. */
function indexedStore(t: TestContext): { home: string; store: Store } {
  const dir = tempDir(t);
  const home = newStore(dir);
  const note = join(dir, "note.md");
  writeFileSync(note, "# Lantern\n\nSynthetic text.\n");
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  store.ingestFile({ path: note, scope: "user", tier: "open", actor: "human", entry: "test" }, { homeDir: dir });
  store.syncIndex();
  return { home, store };
}

// cursor.reducers is compared as a set of name@n. It is older when every stored name is in the code's roster with
// an equal or lower number: the next read rebuilds. Anything else (a higher number, an unknown name) is newer: the
// read is refused with both rosters, and state.db is left as the newer code wrote it. One handle meets each value, so
// the roster is read again in every state transaction.
test("an older reducer roster rebuilds state.db and a newer one is refused", (t) => {
  const { home, store } = indexedStore(t);
  const code = reducersVersion(REDUCERS);
  const documents = store.state.documents({ scope: "user", maxTier: "open" });
  const bump = (by: number) => code.replace(/registry@(\d+)/, (_, n) => `registry@${Number(n) + by}`);
  for (const older of [
    bump(-1),
    code
      .split(" ")
      .filter((entry) => !entry.startsWith("library@"))
      .join(" "),
  ]) {
    tamper(home, "state.db", "UPDATE cursor SET reducers = ?", older);
    assert.deepEqual(store.state.documents({ scope: "user", maxTier: "open" }), documents, older);
    assert.equal(cursorReducers(home), code, `${older}: rebuilt under the code's roster`);
  }
  for (const newer of [bump(1), `${code} folders@1`]) {
    tamper(home, "state.db", "UPDATE cursor SET reducers = ?", newer);
    const error = throwsStoreError(() => store.state.documents({ scope: "user", maxTier: "open" }), "StoreTooNew");
    assert.deepEqual(error.details, { file: "state.db", found: newer, supported: code });
    assert.match(error.message, /restart/);
    assert.equal(cursorReducers(home), newer, "a newer state.db is not rebuilt downward");
  }
});

// A newer process can rebuild state.db or index.db in place while this handle is open. The handle reads user_version
// again in each state and index transaction, so it stops with StoreTooNew instead of using tables it does not know.
test("a handle stops with StoreTooNew once a newer version has rebuilt a derived file", (t) => {
  const { home, store } = indexedStore(t);
  tamper(home, "state.db", `PRAGMA user_version = ${STATE_SCHEMA.userVersion + 1}`);
  const tooNew = { file: "state.db", found: STATE_SCHEMA.userVersion + 1, supported: STATE_SCHEMA.userVersion };
  assert.deepEqual(throwsStoreError(() => store.state.projects({ maxTier: "open" }), "StoreTooNew").details, tooNew);
  assert.deepEqual(throwsStoreError(() => store.libraryOverview(), "StoreTooNew").details, tooNew);
  tamper(home, "state.db", `PRAGMA user_version = ${STATE_SCHEMA.userVersion}`);

  tamper(home, "index.db", `PRAGMA user_version = ${INDEX_SCHEMA.userVersion + 1}`);
  const indexTooNew = { file: "index.db", found: INDEX_SCHEMA.userVersion + 1, supported: INDEX_SCHEMA.userVersion };
  assert.deepEqual(throwsStoreError(() => store.syncIndex(), "StoreTooNew").details, indexTooNew);
  assert.deepEqual(throwsStoreError(() => store.indexStatus(), "StoreTooNew").details, indexTooNew);
  const search = { scopes: ["user"], maxTier: "open", queries: ["lantern"] } as const;
  assert.deepEqual(throwsStoreError(() => store.search(search), "StoreTooNew").details, indexTooNew);
});

// truth/sessions.db is authoritative: a file there that carries the derived session index's identity (application
// id and version 1, which the derived index would drop and rebuild) is Corrupt, and no byte of it changes.
test("a truth/sessions.db with the derived session index's identity is Corrupt and left alone", (t) => {
  const path = join(tempDir(t), "sessions.db");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE sessions(session_key INTEGER PRIMARY KEY) STRICT;
    PRAGMA application_id = ${SESSIONS_SCHEMA.applicationId}; PRAGMA user_version = 1;`);
  db.close();
  const bytes = readFileSync(path);
  for (const read of [openKeptSessionsDb, peekKeptSessionsDb]) {
    assert.throws(() => read(path, { check: true }), { code: "Corrupt" });
    assert.deepEqual(readFileSync(path), bytes, read.name);
  }
});

/** state.db's cursor.reducers, read directly. */
function cursorReducers(home: string): string {
  const db = new DatabaseSync(join(home, "derived", "state.db"), { readOnly: true });
  try {
    return String(db.prepare("SELECT reducers FROM cursor").get()?.reducers);
  } finally {
    db.close();
  }
}
