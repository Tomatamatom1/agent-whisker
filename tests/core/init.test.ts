// Tests store initialization and opening, including the directories/databases each operation owns and its crash points.
// Explicit stateOpen observers interleave concurrent opens to check both revalidation under the write lock
// and a consistent snapshot for initial identity/emptiness reads; pre-creation identity must not be
// combined with post-creation table presence.
// The only child is fixtures/init-store.ts, run synchronously with a 10-second SIGKILL deadline;
// it has exited when spawnSync returns.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CRASH_ENV } from "../../packages/core/src/crashpoints.ts";
import { applySchema, JOURNAL_SCHEMA, LOCK_SCHEMA, STATE_SCHEMA } from "../../packages/core/src/schema.ts";
import { HARNESSES, type SessionRoots } from "../../packages/core/src/session-files.ts";
import { initCreatesStore, initStore, openStore, type Store } from "../../packages/core/src/store.ts";
import { ingestText } from "./index-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import {
  exclusiveAvailable,
  fixtures,
  newStore,
  tempDir,
  throwsStoreError,
  writeFormatV1Store,
} from "./store-helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const windows = process.platform === "win32";

/** Sorted paths relative to home; directory paths end in /. */
function tree(home: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    assert.ok(depth < 10, "the tree is deeper than expected");
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = relative(home, path).replaceAll(sep, "/");
      if (entry.isDirectory()) {
        out.push(`${name}/`);
        walk(path, depth + 1);
      } else {
        out.push(name);
      }
    }
  };
  walk(home, 0);
  return out.sort();
}

/** Opens a database read-only, runs fn, and closes it. */
function inspect<T>(path: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Opens a database read-write, runs fn, and closes it; tests deliberately corrupt identity through this helper. */
function tamper(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function pragma(db: DatabaseSync, name: string): unknown {
  return db.prepare(`PRAGMA ${name}`).get()?.[name];
}

/** Overwrites table's entire root page with garbage, leaving its page-one definition intact so header-only checks miss it. */
function corruptTablePage(path: string, table: string): void {
  const { root, size } = inspect(path, (db) => ({
    root: Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = ?").get(table)?.rootpage),
    size: Number(pragma(db, "page_size")),
  }));
  assert.ok(root > 1);
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, Buffer.alloc(size, 0xa5), 0, size, (root - 1) * size);
  } finally {
    closeSync(fd);
  }
}

/** Creates truth/sessions.db and derived/sessions.db in home by a session sync over roots that do not exist. */
function syncNoSessions(home: string, parent: string): void {
  const roots = Object.fromEntries(HARNESSES.map((harness) => [harness, join(parent, "no-sessions", harness)]));
  const store = openStore({ home, yieldCheck: false });
  try {
    store.syncSessions(roots as SessionRoots);
  } finally {
    store.close();
  }
}

/** Splits SQL into statements with whitespace collapsed. Comments stay: SQLite stores those inside a statement. */
function statements(sql: string): string[] {
  return sql
    .split(";")
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .filter((statement) => statement !== "");
}

/** Runs initStore(home) in a child that crashes at crashAt; returns its exit code. */
function initInChild(home: string, crashAt: string): number | null {
  const env: NodeJS.ProcessEnv = { ...process.env, [CRASH_ENV]: crashAt };
  const result = spawnSync(process.execPath, [join(fixtures, "init-store.ts"), home], {
    env,
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, result.stderr);
  return result.status;
}

/** Temporary initialization directories belonging to home under parent. */
function buildingDirs(parent: string): string[] {
  return readdirSync(parent)
    .filter((name) => /^home\.building-[0-9a-f]{16}$/.test(name))
    .sort();
}

function setMtime(path: string, msAgo: number): void {
  const at = (Date.now() - msAgo) / 1000;
  utimesSync(path, at, at);
}

// Check initStore's layout, permissions, database identities, tables, and initial rows.
// openStore must open it, keep WAL files at 0600, and release every connection on close.
test("initStore builds the layout, permissions, identities and first rows", (t) => {
  const parent = tempDir(t);
  const home = join(parent, "home");
  const before = Date.now();
  initStore({ home, deviceId: "macbook" });
  const after = Date.now();

  // The layout includes truth/journal.db and derived/state.db, without BUILDING, -wal, or -shm files, and without
  // the recovery/ and quarantine/ directories that stores before v1 carried.
  assert.deepEqual(tree(home), [
    "derived/",
    "derived/state.db",
    "maintenance/",
    "store.lock",
    "truth/",
    "truth/blobs/",
    "truth/blobs/tmp/",
    "truth/journal.db",
  ]);
  // Renaming the temporary directory into place must leave nothing else in the parent.
  assert.deepEqual(readdirSync(parent), ["home"]);

  // home and subdirectories are 0700; files are 0600. Skip permission checks on Windows.
  if (!windows) {
    assert.equal(statSync(home).mode & 0o777, 0o700, "home");
    for (const path of tree(home)) {
      const mode = statSync(join(home, path)).mode & 0o777;
      assert.equal(mode, path.endsWith("/") ? 0o700 : 0o600, path);
    }
  }

  // Check all three application_id/user_version pairs (store.lock 1, journal.db 3, state.db 4); store.lock uses
  // DELETE journaling, the others WAL.
  for (const [file, schema, mode] of [
    ["store.lock", LOCK_SCHEMA, "delete"],
    ["truth/journal.db", JOURNAL_SCHEMA, "wal"],
    ["derived/state.db", STATE_SCHEMA, "wal"],
  ] as const) {
    inspect(join(home, file), (db) => {
      assert.equal(pragma(db, "application_id"), schema.applicationId, file);
      assert.equal(
        pragma(db, "user_version"),
        { "store.lock": 1, "truth/journal.db": 3, "derived/state.db": 4 }[file],
        file,
      );
      assert.equal(pragma(db, "journal_mode"), mode, file);
      // Every table must be STRICT, and table names must exactly match the schema.
      const tables = db
        .prepare("SELECT name, strict FROM pragma_table_list WHERE schema = 'main' AND name NOT LIKE 'sqlite_%'")
        .all();
      assert.deepEqual(tables.map((row) => row.name).sort(), [...schema.tables].sort(), file);
      for (const row of tables) assert.equal(row.strict, 1, `${file} ${String(row.name)}`);
    });
  }
  assert.equal(JOURNAL_SCHEMA.applicationId, 1095586644);
  assert.equal(STATE_SCHEMA.applicationId, 1095586645);
  assert.equal(LOCK_SCHEMA.applicationId, 1095586646);

  // The stored DDL, comments included, equals the fixture. index.db is created by the first index call, not by initStore.
  // FTS5 creates and owns chunk_fts's shadow tables, so they are left out.
  const indexing = openStore({ observers: observersFor(t), home, yieldCheck: false });
  indexing.syncIndex();
  indexing.close();
  const expected = statements(readFileSync(join(fixtures, "initial-schema.sql"), "utf8"));
  const stored = ["truth/journal.db", "derived/state.db", "derived/index.db"].flatMap((file) =>
    inspect(join(home, file), (db) =>
      db
        .prepare(
          `SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL
             AND name NOT IN (SELECT name FROM pragma_table_list WHERE type = 'shadow')`,
        )
        .all()
        .flatMap((row) => statements(String(row.sql))),
    ),
  );
  assert.deepEqual(stored.sort(), [...expected].sort());
  // journal.db has three tables and one index; state.db has two management, two registry and three library tables and
  // three indexes; index.db has four tables and chunk_fts. The events and locations tables count twice: a comment in
  // each holds a semicolon, where statements() splits.
  assert.equal(expected.length, 21);

  // Check initial rows.
  inspect(join(home, "truth/journal.db"), (db) => {
    const meta = Object.fromEntries(
      db
        .prepare("SELECT key, value FROM meta")
        .all()
        .map((row) => [row.key, row.value]),
    );
    assert.deepEqual(Object.keys(meta).sort(), ["created_ms", "device_id", "journal_id"]);
    assert.equal(meta.device_id, "macbook");
    assert.match(String(meta.journal_id), /^[A-Za-z0-9_-]{22}$/, "16 random bytes in base64url");
    const createdMs = Number(meta.created_ms);
    assert.equal(String(createdMs), meta.created_ms);
    assert.ok(createdMs >= before && createdMs <= after);
    for (const table of ["events", "requires"]) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n, 0, table);
    }
  });
  inspect(join(home, "store.lock"), (db) => assert.equal(db.prepare("SELECT count(*) AS n FROM lock").get()?.n, 0));

  // WAL/SHM files are also 0600 while open: SQLite inherits the database file's permissions.
  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  assert.equal(exclusiveAvailable(home), false);
  if (!windows) {
    for (const file of ["truth/journal.db-wal", "truth/journal.db-shm", "derived/state.db-wal"]) {
      assert.equal(statSync(join(home, file)).mode & 0o777, 0o600, file);
    }
  }
  store.close();
  assert.equal(exclusiveAvailable(home), true);
});

// The journal's stored stream check lists the three streams core knows. A row of the retired memory stream fails it.
test("the journal's stored check accepts library, registry and trace rows and refuses memory", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applySchema(db, JOURNAL_SCHEMA);
    const insert = db.prepare(
      `INSERT INTO events(seq, at_ms, scope, tier, stream, actor, entry, kind, subject, payload)
       VALUES (?, 0, 'user', 'open', ?, 'human', 'test', 'x.y', 's', '{}')`,
    );
    for (const [i, stream] of ["library", "registry", "trace"].entries()) insert.run(i + 1, stream);
    assert.throws(() => insert.run(4, "memory"), /CHECK constraint failed/);
  } finally {
    db.close();
  }
});

// Initialization accepts a missing home or an empty directory; otherwise AlreadyInitialized leaves everything unchanged,
// with no temporary directory. Invalid arguments throw InvalidEvent without creating anything.
test("initStore builds into a missing or empty home and refuses anything else", (t) => {
  const parent = tempDir(t);

  // An empty home is replaced by the renamed temporary directory with mode 0700.
  const empty = join(parent, "home");
  mkdirSync(empty, { mode: 0o755 });
  initStore({ home: empty, deviceId: "d1" });
  assert.ok(existsSync(join(empty, "truth", "journal.db")));
  if (!windows) assert.equal(statSync(empty).mode & 0o777, 0o700);
  openStore({ home: empty, yieldCheck: false }).close();

  // An initialized store, nonempty directory, or regular file all produce AlreadyInitialized.
  const full = join(parent, "full");
  mkdirSync(full);
  writeFileSync(join(full, "note.txt"), "keep me");
  const file = join(parent, "file");
  writeFileSync(file, "keep me too");
  for (const home of [empty, full, file]) {
    const snapshot = existsSync(home) && lstatSync(home).isDirectory() ? tree(home) : readFileSync(home, "utf8");
    throwsStoreError(() => initStore({ home, deviceId: "d2" }), "AlreadyInitialized");
    assert.deepEqual(lstatSync(home).isDirectory() ? tree(home) : readFileSync(home, "utf8"), snapshot, home);
  }
  assert.deepEqual(readdirSync(parent).sort(), ["file", "full", "home"]);

  // Invalid input: a malformed device ID.
  const fresh = join(parent, "fresh");
  throwsStoreError(() => initStore({ home: fresh, deviceId: "Not_A_Device" }), "InvalidEvent");
  assert.equal(existsSync(fresh), false);
  assert.deepEqual(readdirSync(parent).sort(), ["file", "full", "home"]);
});

// initCreatesStore says, reading only, whether initStore would create a store at home: exactly where it does (a
// missing path, an empty directory), and false everywhere it refuses or fails (a store, a directory with a file in it,
// a file, a symbolic link, a path below a file, a store of an earlier format, an invalid path). It creates nothing.
test("initCreatesStore is true exactly where initStore creates a store, and creates nothing", (t) => {
  const parent = tempDir(t);
  const missing = join(parent, "missing", "deeper");
  const empty = join(parent, "empty");
  mkdirSync(empty);
  const full = join(parent, "full");
  mkdirSync(full);
  writeFileSync(join(full, "note.txt"), "keep me");
  const noMaintenance = join(parent, "no-maintenance");
  mkdirSync(join(noMaintenance, "truth"), { recursive: true });
  const file = join(parent, "file");
  writeFileSync(file, "keep me too");
  const store = newStore(parent, "store");
  const v1 = writeFormatV1Store(join(parent, "v1"));
  const cases: [string, boolean][] = [
    [missing, true],
    [empty, true],
    [full, false],
    [noMaintenance, false],
    [file, false],
    [join(file, "below"), false],
    [store, false],
    [v1, false],
    ["", false],
    ["a\u0000b", false],
  ];
  if (!windows) {
    const link = join(parent, "link");
    mkdirSync(join(parent, "target"));
    symlinkSync(join(parent, "target"), link);
    cases.push([link, false]);
  }
  const before = tree(parent);
  for (const [home, expected] of cases) {
    assert.equal(initCreatesStore(home), expected, JSON.stringify(home));
  }
  assert.deepEqual(tree(parent), before, "nothing was created or changed");
  // The predicate and initStore agree: where it is true, initStore creates the store; where false, it refuses.
  for (const [home, expected] of cases.slice(0, 5)) {
    if (expected) initStore({ home, deviceId: "d1" });
    else assert.throws(() => initStore({ home, deviceId: "d1" }));
  }
});

// The folders initStore makes above a data directory are private to the user even under umask 000, since another
// user who could write one of them could swap the data directory; an existing parent keeps its mode.
test("initStore makes the missing parents of the data directory 0700, whatever the umask", (t) => {
  if (windows) {
    t.skip("Windows has no permission bits");
    return;
  }
  const parent = tempDir(t);
  const mode = statSync(parent).mode & 0o777;
  const home = join(parent, "a", "b", "store");
  const saved = process.umask(0);
  try {
    initStore({ home, deviceId: "d1" });
  } finally {
    process.umask(saved);
  }
  const modes = [join(parent, "a"), join(parent, "a", "b"), home].map((path) => statSync(path).mode & 0o777);
  assert.deepEqual(modes, [0o700, 0o700, 0o700]);
  assert.equal(statSync(parent).mode & 0o777, mode, "the existing parent is left as it was");
  openStore({ home, yieldCheck: false }).close();
});

// At startup, remove initialization temporaries matching <home basename>.building-<16 lowercase hex digits>
// only when older than a day. Use BUILDING's mtime if present, otherwise the directory mtime
// for crashes between deleting BUILDING and renaming. Leave younger or differently named entries alone.
test("initStore removes building directories older than a day and leaves the rest alone", (t) => {
  const parent = tempDir(t);
  const make = (name: string, buildingAgeMs: number | null, dirAgeMs = 2 * DAY_MS): string => {
    const dir = join(parent, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "payload"), "x");
    if (buildingAgeMs !== null) {
      writeFileSync(join(dir, "BUILDING"), "");
      setMtime(join(dir, "BUILDING"), buildingAgeMs);
    }
    setMtime(dir, dirAgeMs);
    return dir;
  };
  const old = [
    make("home.building-0123456789abcdef", 2 * DAY_MS),
    make("home.building-aaaaaaaaaaaaaaaa", null), // No BUILDING, over a day old: completed but never renamed into place.
  ];
  const kept = [
    make("home.building-fedcba9876543210", DAY_MS - 60_000), // Less than a day old: another process may still be initializing.
    make("home.building-0123456789abcde", 2 * DAY_MS), // Only 15 hex digits.
    make("home.building-0123456789abcdeg", 2 * DAY_MS), // Not hexadecimal.
    // Uppercase is not generated here. Also vary more than case because default macOS filesystems
    // treat names differing only in case as the same directory.
    make("home.building-ABCDEF0123456789", 2 * DAY_MS),
    make("other.building-0123456789abcdef", 2 * DAY_MS), // Belongs to another home.
    make("home.building-bbbbbbbbbbbbbbbb", null, DAY_MS - 60_000), // No BUILDING, under a day old: may be about to rename.
  ];
  initStore({ home: join(parent, "home"), deviceId: "d1" });
  for (const dir of old) assert.equal(existsSync(dir), false, dir);
  for (const dir of kept) assert.ok(existsSync(join(dir, "payload")), dir);
});

// Crashes leave home either absent or complete and openable.
// init.building and init.filled leave an absent home and a temporary directory with BUILDING.
// A subsequent init leaves that recent temporary alone and succeeds.
// init.renamed leaves a complete, openable home; another init reports AlreadyInitialized.
test("a crash at any init crash point leaves no home or a complete store, and init runs again", (t) => {
  for (const point of ["init.building", "init.filled"]) {
    const parent = tempDir(t);
    const home = join(parent, "home");
    assert.equal(initInChild(home, point), 137, point);
    assert.equal(existsSync(home), false, point);
    const left = buildingDirs(parent);
    assert.equal(left.length, 1, point);
    assert.ok(existsSync(join(parent, left[0] ?? "", "BUILDING")), point);

    initStore({ home, deviceId: "after-crash" });
    openStore({ observers: observersFor(t), home, yieldCheck: false }).close();
    assert.deepEqual(buildingDirs(parent), left, point);
  }

  const parent = tempDir(t);
  const home = join(parent, "home");
  assert.equal(initInChild(home, "init.renamed"), 137);
  assert.deepEqual(buildingDirs(parent), []);
  assert.equal(existsSync(join(home, "BUILDING")), false);
  inspect(join(home, "truth", "journal.db"), (db) => {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'device_id'").get()?.value, "crash-test");
  });
  openStore({ observers: observersFor(t), home, yieldCheck: false }).close();
  throwsStoreError(() => initStore({ home, deviceId: "again" }), "AlreadyInitialized");

  // Control: without a crash point, the child completes initialization.
  const clean = join(tempDir(t), "home");
  assert.equal(initInChild(clean, "not.a-point-of-init"), 0);
  openStore({ home: clean, yieldCheck: false }).close();
});

// Invalid application identity/layout produces NotAStore; a newer user_version produces StoreTooNew.
// Failed opens must leave no locks and write nothing to the directory.
test("openStore refuses a directory that is not a store, a foreign file and a newer version", (t) => {
  const parent = tempDir(t);

  // Missing path, empty directory, and arbitrary directory.
  const missing = join(parent, "missing");
  throwsStoreError(() => openStore({ home: missing }), "NotAStore");
  assert.equal(existsSync(missing), false);
  const empty = join(parent, "empty");
  mkdirSync(empty);
  throwsStoreError(() => openStore({ home: empty }), "NotAStore");
  assert.deepEqual(readdirSync(empty), []);
  const random = join(parent, "random");
  mkdirSync(join(random, "maintenance"), { recursive: true });
  writeFileSync(join(random, "store.lock"), "not a database at all, just some bytes".repeat(200));
  throwsStoreError(() => openStore({ home: random }), "NotAStore", { file: "store.lock" });

  // Missing required layout entry: truth/journal.db.
  const noJournal = newStore(parent, "no-journal");
  rmSync(join(noJournal, "truth", "journal.db"));
  throwsStoreError(() => openStore({ home: noJournal }), "NotAStore");
  assert.equal(existsSync(join(noJournal, "truth", "journal.db")), false);
  assert.equal(exclusiveAvailable(noJournal), true);

  // Check both store.lock and journal.db: wrong application_id gives NotAStore; newer user_version gives StoreTooNew.
  const cases: [string, string, string, "NotAStore" | "StoreTooNew"][] = [
    ["truth/journal.db", "journal.db", "PRAGMA application_id = 12345", "NotAStore"],
    ["truth/journal.db", "journal.db", "PRAGMA user_version = 4", "StoreTooNew"],
    ["truth/journal.db", "journal.db", "PRAGMA user_version = 2", "NotAStore"],
    ["truth/journal.db", "journal.db", "PRAGMA user_version = 1", "NotAStore"],
    ["truth/journal.db", "journal.db", "PRAGMA user_version = 0", "NotAStore"],
    ["store.lock", "store.lock", "PRAGMA application_id = 1095586644", "NotAStore"],
    ["store.lock", "store.lock", "PRAGMA user_version = 2", "StoreTooNew"],
  ];
  for (const [index, [path, file, sql, code]] of cases.entries()) {
    const home = newStore(parent, `case-${index}`);
    tamper(join(home, path), sql);
    throwsStoreError(() => openStore({ observers: observersFor(t), home }), code, { file });
    assert.equal(exclusiveAvailable(home), true, `${file}: ${sql}`);
  }
});

// A truth database that is not a database or fails PRAGMA quick_check is refused as Corrupt naming it: journal.db by
// openStore, which releases the shared lock, truth/sessions.db by the first call that opens it. check:false skips it.
test("a truth database that fails quick_check is refused as Corrupt naming it", (t) => {
  const parent = tempDir(t);

  const garbage = newStore(parent, "garbage");
  writeFileSync(join(garbage, "truth", "journal.db"), Buffer.alloc(8192, 0x41));
  throwsStoreError(() => openStore({ home: garbage }), "Corrupt", { file: "journal.db" });
  assert.equal(exclusiveAvailable(garbage), true);

  // An intact header with a corrupt data page is detectable only by quick_check.
  const page = newStore(parent, "page");
  corruptTablePage(join(page, "truth", "journal.db"), "requires");
  throwsStoreError(() => openStore({ home: page }), "Corrupt", { file: "journal.db" });
  assert.equal(exclusiveAvailable(page), true);
  // check:false opens successfully, proving quick_check caused the preceding failure.
  openStore({ home: page, check: false, yieldCheck: false }).close();
  assert.equal(exclusiveAvailable(page), true);

  const sessions = newStore(parent, "sessions");
  syncNoSessions(sessions, parent);
  corruptTablePage(join(sessions, "truth", "sessions.db"), "entries");
  const store = openStore({ home: sessions, yieldCheck: false });
  try {
    const refused = throwsStoreError(() => store.sessionStatus(), "Corrupt", { file: "sessions.db" });
    assert.doesNotMatch(refused.message, /index repair/, "no rebuild repairs truth/");
  } finally {
    store.close();
  }
  const unchecked = openStore({ home: sessions, check: false, yieldCheck: false });
  try {
    assert.equal(unchecked.sessionStatus().present, true);
  } finally {
    unchecked.close();
  }
});

// An unopenable or invalid-identity state.db also produces Corrupt naming state.db and releases the shared lock.
// openStore must not delete or alter it; rebuildDerived owns repair under maintenance.
// A step of openStore on the store's directories that the file system refuses is StorageFailed, naming the directory
// relative to the data directory and the errno code, and the shared lock is released: here derived/ cannot be made
// again in a read-only data directory, and maintenance/ cannot be listed. Modes are restored before cleanup.
test("openStore reports a directory it cannot read or write as StorageFailed and releases the shared lock", {
  skip: windows
    ? "file modes are not enforced on Windows"
    : process.getuid?.() === 0
      ? "root ignores file modes"
      : false,
}, (t) => {
  const parent = tempDir(t);
  const cases = [
    { name: "home", file: "derived", prepare: (home: string) => rmSync(join(home, "derived"), { recursive: true }) },
    { name: "maintenance", file: "maintenance", prepare: () => {} },
  ];
  for (const { name, file, prepare } of cases) {
    const home = newStore(parent, `case-${file}`);
    prepare(home);
    const target = name === "home" ? home : join(home, name);
    chmodSync(target, name === "home" ? 0o555 : 0o000);
    try {
      const failed = throwsStoreError(() => openStore({ home, yieldCheck: false }), "StorageFailed", {
        file,
        sqlite: "EACCES",
      });
      assert.match(failed.message, new RegExp(`^${file} cannot be read or written: EACCES`));
      assert.doesNotMatch(failed.message, /index repair/);
    } finally {
      chmodSync(target, 0o700);
    }
    assert.equal(exclusiveAvailable(home), true);
  }
});

test("openStore reports a corrupt state.db as Corrupt and releases the shared lock", (t) => {
  const parent = tempDir(t);
  const cases: [string, (path: string) => void][] = [
    ["garbage", (path) => writeFileSync(path, Buffer.alloc(8192, 0x42))],
    ["application_id", (path) => tamper(path, "PRAGMA application_id = 1095586644")],
    ["user_version", (path) => tamper(path, "PRAGMA user_version = 0")],
    ["wrong_app_new_version", (path) => tamper(path, "PRAGMA application_id = 42; PRAGMA user_version = 7")],
  ];
  for (const [name, damage] of cases) {
    const home = newStore(parent, name);
    const path = join(home, "derived", "state.db");
    damage(path);
    const bytes = readFileSync(path);
    throwsStoreError(() => openStore({ observers: observersFor(t), home }), "Corrupt", { file: "state.db" });
    assert.equal(exclusiveAvailable(home), true, name);
    assert.deepEqual(readFileSync(path), bytes, name);
    assert.deepEqual(
      readdirSync(join(home, "derived")).filter((file) => !file.startsWith("state.db")),
      [],
    );
  }
});

// No derived database is quick-checked on open: a damaged page shows when a read meets it, as Corrupt naming the file
// and the command that rebuilds it.
test("a derived database with a damaged page opens, and the read that meets it names the file and index repair", (t) => {
  const parent = tempDir(t);
  const home = newStore(parent);
  const writer = openStore({ home, yieldCheck: false });
  try {
    ingestText(writer, join(parent, "files"), "alpha", "# Alpha\n\nquokka\n");
    writer.syncIndex();
  } finally {
    writer.close();
  }
  syncNoSessions(home, parent);
  corruptTablePage(join(home, "derived", "state.db"), "documents");
  corruptTablePage(join(home, "derived", "index.db"), "chunks");
  corruptTablePage(join(home, "derived", "sessions.db"), "session_meta");
  const store = openStore({ home, yieldCheck: false });
  try {
    const reads: [string, () => unknown][] = [
      ["state.db", () => store.catalog({ scopes: ["user"], maxTier: "personal" })],
      ["index.db", () => store.search({ scopes: ["user"], maxTier: "personal", queries: ["quokka"] })],
      ["sessions.db", () => store.countSessions({})],
    ];
    for (const [file, read] of reads) {
      const error = throwsStoreError(read, "Corrupt", { file, sqlite: 11 });
      assert.ok(error.message.endsWith("agent-whisker index repair"), file);
    }
  } finally {
    store.close();
  }
});

// Remove leftover derived.removing-* directories; create missing derived/ and state.db.
// An empty state.db left by an uncommitted creation transaction is treated as missing and initialized.
test("openStore clears derived.removing- directories and recreates derived/ and state.db", (t) => {
  const parent = tempDir(t);
  const home = newStore(parent);
  rmSync(join(home, "derived"), { recursive: true });
  mkdirSync(join(home, "derived.removing-0123456789abcdef", "nested"), { recursive: true });
  writeFileSync(join(home, "derived.removing-0123456789abcdef", "state.db"), "old");
  mkdirSync(join(home, "derived.removing-x"));
  writeFileSync(join(home, "derived.removing-file"), "a file, not a directory: left alone");

  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  store.close();
  assert.equal(existsSync(join(home, "derived.removing-0123456789abcdef")), false);
  assert.equal(existsSync(join(home, "derived.removing-x")), false);
  assert.equal(existsSync(join(home, "derived.removing-file")), true);
  if (!windows) {
    assert.equal(statSync(join(home, "derived")).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, "derived", "state.db")).mode & 0o777, 0o600);
  }
  inspect(join(home, "derived", "state.db"), (db) => {
    assert.equal(pragma(db, "application_id"), STATE_SCHEMA.applicationId);
    assert.equal(pragma(db, "journal_mode"), "wal");
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'").get()?.n, 7);
  });

  // Empty state.db file.
  writeFileSync(join(home, "derived", "state.db"), "");
  openStore({ observers: observersFor(t), home, yieldCheck: false }).close();
  inspect(join(home, "derived", "state.db"), (db) => {
    assert.equal(pragma(db, "application_id"), STATE_SCHEMA.applicationId);
    assert.equal(pragma(db, "user_version"), STATE_SCHEMA.userVersion);
  });
});

// Two first-time openers must both succeed. Pause A after reading initial empty identity (0,0),
// let B complete openStore and create state.db, then resume A. B uses an independent handle and lock;
// SQLite file locks still apply between connections in the same process.
// Combining A's old identity with new table presence would skip write-lock revalidation and falsely report Corrupt.
// Test both missing and empty-file state.db. Both handles must read state, schema/identity must be correct,
// and closing both must immediately allow the exclusive lock.
test("two openers creating state.db for the first time at once both succeed", (t) => {
  const parent = tempDir(t);
  for (const start of ["missing", "empty"] as const) {
    const home = newStore(parent, start);
    const statePath = join(home, "derived", "state.db");
    if (start === "missing") rmSync(statePath);
    else writeFileSync(statePath, "");
    const handles: Store[] = [];
    // Always close these handles after the test; close is safe to repeat.
    t.after(() => {
      for (const handle of handles) handle.close();
    });
    let calls = 0;
    observersFor(t).host.storeIO.stateOpen.afterIdentityRead = (path) => {
      calls++;
      // A's first visit opens B fully; B's second visit does nothing.
      if (calls !== 1) return;
      assert.equal(path, statePath);
      handles.push(openStore({ observers: observersFor(t), home, yieldCheck: false }));
    };
    try {
      handles.push(openStore({ observers: observersFor(t), home, yieldCheck: false }));
    } finally {
      observersFor(t).host.storeIO.stateOpen.afterIdentityRead = () => {};
    }
    assert.equal(calls, 2, `${start}: both openers passed the hook`);
    assert.equal(handles.length, 2, start);
    inspect(statePath, (db) => {
      assert.equal(pragma(db, "application_id"), STATE_SCHEMA.applicationId, start);
      assert.equal(pragma(db, "user_version"), STATE_SCHEMA.userVersion, start);
      assert.equal(pragma(db, "journal_mode"), "wal", start);
      assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'").get()?.n, 7, start);
    });
    // Both handles must read state, which catches up projection in a state.db write transaction.
    for (const handle of handles) assert.deepEqual(handle.state.projects({ maxTier: "sensitive" }), [], start);
    for (const handle of handles) handle.close();
    assert.equal(exclusiveAvailable(home), true, start);
  }
});

// Identity and emptiness reads must share one snapshot. The previous test pauses after both reads,
// so it protects write-lock revalidation but can pass without the short read transaction.
// Here betweenSnapshotReads pauses A inside its read transaction. Start with an empty WAL database
// so B can acquire the write lock and commit while A reads. A reads identity (0,0), B creates state.db,
// then A checks emptiness. With a transaction A sees its old empty snapshot and revalidates under the write lock.
// Without one A sees new tables with old identity and reports Corrupt. Removing readStateSnapshot's
// BEGIN/COMMIT makes this test fail while the previous test still passes.
// Both handles must read state; schema/identity stay valid, and closing both immediately releases the exclusive lock.
test("the two first reads of state.db come from one snapshot while another opener builds it", (t) => {
  const home = newStore(tempDir(t));
  const statePath = join(home, "derived", "state.db");
  rmSync(statePath);
  tamper(statePath, "PRAGMA journal_mode = WAL");
  inspect(statePath, (db) => {
    assert.equal(pragma(db, "journal_mode"), "wal", "the blank state.db is already in WAL mode");
    assert.equal(pragma(db, "application_id"), 0);
    assert.equal(pragma(db, "user_version"), 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n, 0);
  });
  const handles: Store[] = [];
  // Always close these handles after the test; close is safe to repeat.
  t.after(() => {
    for (const handle of handles) handle.close();
  });
  let calls = 0;
  observersFor(t).host.storeIO.stateOpen.betweenSnapshotReads = (path) => {
    calls++;
    // On A's first visit, open B fully inside A's read transaction; B's own visit does nothing.
    if (calls !== 1) return;
    assert.equal(path, statePath);
    handles.push(openStore({ observers: observersFor(t), home, yieldCheck: false }));
    inspect(statePath, (db) => {
      assert.equal(
        pragma(db, "application_id"),
        STATE_SCHEMA.applicationId,
        "B built state.db while A was between its reads",
      );
    });
  };
  try {
    handles.push(openStore({ observers: observersFor(t), home, yieldCheck: false }));
  } finally {
    observersFor(t).host.storeIO.stateOpen.betweenSnapshotReads = () => {};
  }
  assert.equal(calls, 2, "both openers passed the hook");
  assert.equal(handles.length, 2);
  inspect(statePath, (db) => {
    assert.equal(pragma(db, "application_id"), STATE_SCHEMA.applicationId);
    assert.equal(pragma(db, "user_version"), STATE_SCHEMA.userVersion);
    assert.equal(pragma(db, "journal_mode"), "wal");
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table'").get()?.n, 7);
  });
  for (const handle of handles) assert.deepEqual(handle.state.projects({ maxTier: "sensitive" }), []);
  for (const handle of handles) handle.close();
  assert.equal(exclusiveAvailable(home), true);
});

// Remove blob temporaries older than a day, but retain younger files because another process
// may still be writing them.
test("openStore deletes blob temp files older than a day and keeps newer ones", (t) => {
  const home = newStore(tempDir(t));
  const tmp = join(home, "truth", "blobs", "tmp");
  const old = join(tmp, "0123456789abcdef0123456789abcdef");
  const recent = join(tmp, "fedcba9876543210fedcba9876543210");
  writeFileSync(old, "half-written");
  writeFileSync(recent, "being written");
  setMtime(old, DAY_MS + 60_000);
  setMtime(recent, DAY_MS - 60_000);
  openStore({ observers: observersFor(t), home, yieldCheck: false }).close();
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(recent), true);
});
