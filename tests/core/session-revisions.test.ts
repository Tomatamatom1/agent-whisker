// The retained-session file's version gate and the sources' ordered parser revisions,
// on made-up sessions only: a version-1 truth/sessions.db is upgraded in
// place at the first write-open and read as it is before; rows a newer agent-whisker wrote are left alone and still
// answered from the retained copy; a full parse never replaces a retained copy that holds more entries; a source that
// is gone loses nothing; collected_ms survives an unchanged source; a newer file met in a write transaction is refused.
import assert from "node:assert/strict";
import { appendFileSync, cpSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { sessionSource } from "../../packages/core/src/session-files.ts";
import { fixtures, newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

const NOW = Date.UTC(2026, 4, 1);
const CLAUDE_MAIN = "-Users-me-bikes/1f0e2d3c-0000-4000-8000-000000000001.jsonl";
const CLAUDE_CHILD = "-Users-me-bikes/1f0e2d3c-0000-4000-8000-000000000001/subagents/agent-a1b2c3.jsonl";
const CODEX_FILE = "2026/03/14/rollout-2026-03-14T12-00-00-2c0e2d3c-0000-4000-8000-000000000002.jsonl";
const PI_FILE = "--Users-me-garden-compost--/2026-04-02T12-00-00-000Z_3c0e2d3c-0000-4000-8000-000000000003.jsonl";
const CLAUDE_NATIVE = "1f0e2d3c-0000-4000-8000-000000000001";

/** The stored parser revision of a source now, and one a newer agent-whisker would store for any of them. */
const currentOf = (harness: "claude" | "codex" | "pi") => `s${sessionSource(harness).rev}`;
const CURRENT = currentOf("claude");
const NEWER = `s${Math.max(...(["claude", "codex", "pi"] as const).map((harness) => sessionSource(harness).rev)) + 1}`;

/** A session id no source row has, as a newer agent-whisker with another source would store it. */
const LATER_ID = "later-0123456789abcdef";

type Env = { root: string; roots: SessionRoots; home: string; truth: string; clock: { now: number }; store: Store };

/** The repository's session fixtures and the Codex child in a new store; the handle is closed after the test. */
function setup(t: TestContext, observers?: Parameters<typeof openStore>[0]["observers"]): Env {
  const root = tempDir(t);
  cpSync(join(fixtures, "sessions"), join(root, "agents"), { recursive: true });
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude", "projects"),
    codex: join(root, "agents", "codex", "sessions"),
    pi: join(root, "agents", "pi", "agent", "sessions"),
    // An existing directory without an Antigravity install: present, holding no session.
    antigravity: root,
    // An existing directory without dsh sessions: present, holding none.
    dsh: root,
  };
  cpSync(join(fixtures, "codex-child.jsonl"), join(roots.codex, "rollout-child.jsonl"));
  const home = newStore(root);
  const clock = { now: NOW };
  const env: Env = {
    root,
    roots,
    home,
    truth: join(home, "truth", "sessions.db"),
    clock,
    store: openStore({ home, now: () => clock.now, yieldCheck: false, ...(observers ? { observers } : {}) }),
  };
  t.after(() => env.store.close());
  return env;
}

/** Closes env's handle and opens a new one, as a process started later does. */
function reopen(env: Env, observers?: Parameters<typeof openStore>[0]["observers"]): Store {
  env.store.close();
  env.store = openStore({
    home: env.home,
    now: () => env.clock.now,
    yieldCheck: false,
    ...(observers ? { observers } : {}),
  });
  return env.store;
}

/** Runs fn on a connection of its own to the retained database. */
function onTruth<T>(env: Env, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(env.truth, { timeout: 5_000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** The retained session id of a source file, by its path relative to the root. */
function idOf(env: Env, rel: string): string {
  return onTruth(env, (db) => String(db.prepare("SELECT id FROM files WHERE rel = ?").get(rel)?.id));
}

/**
 * Every row of every table of truth/sessions.db, and the schema text of every object but entries, without
 * entries.origin: what an upgrade from version 1 must leave as it was.
 */
function truthRows(path: string): unknown {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables: Record<string, unknown> = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all()) {
      const columns = db
        .prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid")
        .all(String(name))
        .map((row) => String(row.name))
        .filter((column) => !(name === "entries" && column === "origin"));
      const list = columns.map((column) => `"${column}"`).join(", ");
      tables[String(name)] = db.prepare(`SELECT ${list} FROM "${String(name)}" ORDER BY 1, 2`).all();
    }
    const schema = db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE name != 'entries' ORDER BY name").all();
    return JSON.parse(JSON.stringify({ tables, schema }));
  } finally {
    db.close();
  }
}

/** user_version and the entries.origin column (null when absent) of the retained database. */
function shape(path: string): { userVersion: number; origin: unknown } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const origin = db
      .prepare("SELECT cid, type, \"notnull\" FROM pragma_table_info('entries') WHERE name = 'origin'")
      .all();
    return {
      userVersion: Number(db.prepare("PRAGMA user_version").get()?.user_version),
      origin: origin.length === 0 ? null : JSON.parse(JSON.stringify(origin)),
    };
  } finally {
    db.close();
  }
}

/** Turns truth/sessions.db into the version-1 file agent-whisker wrote before the gate: no entries.origin, version 1. */
function asVersionOne(env: Env): void {
  onTruth(env, (db) => {
    if (db.prepare("SELECT 1 FROM pragma_table_info('entries') WHERE name = 'origin'").get() !== undefined)
      db.exec("ALTER TABLE entries DROP COLUMN origin");
    db.exec("PRAGMA user_version = 1");
  });
}

/** The retained rows of the sessions ids: their file, session, entries, link and checkpoint. */
function rowsOf(env: Env, ids: readonly string[]): unknown {
  return onTruth(env, (db) =>
    JSON.parse(
      JSON.stringify(
        ids.map((id) => ({
          file: db.prepare("SELECT * FROM files WHERE id = ?").get(id),
          session: db.prepare("SELECT * FROM sessions WHERE id = ?").get(id),
          entries: db
            .prepare(
              "SELECT e.entry_id, e.ordinal, e.role, e.text FROM entries e JOIN sessions s USING(session_key) WHERE s.id = ? ORDER BY e.ordinal",
            )
            .all(id),
          link: db.prepare("SELECT * FROM session_links WHERE id = ?").get(id) ?? null,
          prefix: db.prepare("SELECT * FROM session_prefixes WHERE id = ?").get(id) ?? null,
        })),
      ),
    ),
  );
}

/** The count of shorter versions rejected, from sessionStatus. */
function rejected(store: Store): number | null {
  const status = store.sessionStatus();
  return status.present ? status.rejected : null;
}

/** A retained session of a source id no row has, whose source path does not exist, as a newer agent-whisker leaves it. */
function insertLaterSession(env: Env): void {
  onTruth(env, (db) => {
    db.prepare(`INSERT INTO files(id, path, rel, harness, size, mtime_us, parsed, unknown, bad, huge, parser_rev, collected_ms)
      VALUES (?, ?, 'gone/later.db', 'later', 10, 1, 10, 0, 0, 0, 's1', ?)`).run(
      LATER_ID,
      join(env.root, "later", "gone", "later.db"),
      NOW,
    );
    const key = db
      .prepare(`INSERT INTO sessions(id, harness, native_id, cwd, first_ms, last_ms, title, subagent, entries)
        VALUES (?, 'later', 'later-native', '/synthetic/later', ?, ?, 'Ask about the zanzibarword', 0, 2)`)
      .run(LATER_ID, NOW - 2000, NOW - 1000).lastInsertRowid;
    const entry =
      db.prepare(`INSERT INTO entries(session_key, ordinal, role, ts_ms, line_start, line_bytes, part, text, cut)
      VALUES (?, ?, ?, ?, 0, 0, ?, ?, 0)`);
    entry.run(key, 0, "user", NOW - 2000, 0, "Ask about the zanzibarword");
    entry.run(key, 1, "assistant", NOW - 1000, 1, "The zanzibarword answer");
  });
}

test("a v2 session index is recovered from retained entries even when the program's files have gone", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const before = env.store.searchSessions({ queries: ["degreaser"] });
  assert.ok(before.mode === "hits" && before.hits.length);
  env.store.close();
  const truth = truthRows(env.truth);
  rmSync(join(env.root, "agents"), { recursive: true });
  {
    using db = new DatabaseSync(join(env.home, "derived", "sessions.db"));
    db.exec("DROP TABLE entry_units; DROP TABLE entry_noise; PRAGMA user_version=2;");
  }
  const store = reopen(env);
  assert.deepEqual(store.searchSessions({ queries: ["degreaser"] }), before);
  assert.deepEqual(truthRows(env.truth), truth);
});

// The gate: the first write-open of a version-1 file adds entries.origin and sets version 2 in one write transaction,
// and nothing else changes: the same file, every row and every other table's schema text as they were. The derived
// index of an older layout is rebuilt meanwhile; truth/sessions.db never is.
test("a version-1 truth/sessions.db is upgraded in place at the first write-open, once, keeping every row", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  env.store.close();
  asVersionOne(env);
  const before = truthRows(env.truth);
  const inode = statSync(env.truth).ino;
  {
    using old = new DatabaseSync(join(env.home, "derived", "sessions.db"));
    old.exec(`DROP TABLE entry_fts; DROP TABLE indexed_sessions; DROP TABLE session_meta;
      CREATE TABLE session_meta(k TEXT) STRICT; CREATE TABLE harnesses(k TEXT) STRICT;
      CREATE TABLE files(k TEXT) STRICT; CREATE TABLE sessions(k TEXT) STRICT;
      CREATE TABLE entries(k TEXT) STRICT; CREATE VIRTUAL TABLE entry_fts USING fts5(terms);
      PRAGMA user_version = 1;`);
  }
  const store = reopen(env);
  assert.deepEqual(store.syncSessions(env.roots), { files: 5, parsed: 0, removed: 0, unchanged: 5, missing: [] });
  assert.deepEqual(shape(env.truth), { userVersion: 2, origin: [{ cid: 10, type: "TEXT", notnull: 0 }] });
  assert.deepEqual(truthRows(env.truth), before, "every row and every other table's schema as they were");
  assert.equal(statSync(env.truth).ino, inode, "the same file, not a recreated one");
  assert.equal(
    onTruth(env, (db) => db.prepare("SELECT count(*) AS n FROM entries WHERE origin IS NOT NULL").get()?.n),
    0,
  );
  assert.equal(store.searchSessions({ queries: ["degreaser"] }).mode, "hits");
  // A second write-open finds version 2 and changes nothing.
  reopen(env).syncSessions(env.roots);
  assert.deepEqual(shape(env.truth), { userVersion: 2, origin: [{ cid: 10, type: "TEXT", notnull: 0 }] });
  assert.deepEqual(truthRows(env.truth), before);
});

// A client may only ever read: listing, search, a read and the status open a version-1 file read-only and answer, and
// the file stays at version 1 without the column until a write-open upgrades it.
test("a read-only open of a version-1 file answers before any write-open and leaves the file as it is", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  env.store.close();
  asVersionOne(env);
  const bytes = readFileSync(env.truth);
  const store = reopen(env);
  const listed = store.searchSessions({ limit: 50 });
  assert.equal(listed.mode === "sessions" ? listed.sessions.length : 0, 5);
  const found = store.searchSessions({ queries: ["degreaser"] });
  assert.equal(found.mode === "hits" ? found.hits.length : 0, 1);
  assert.ok(store.readSession({ session: CLAUDE_NATIVE, results: true }).items.length > 0);
  assert.equal(store.sessionStatus().present, true);
  store.close();
  assert.deepEqual(shape(env.truth), { userVersion: 1, origin: null });
  assert.deepEqual(readFileSync(env.truth), bytes, "nothing was written");
});

// A row whose revision is newer than its source's, and one of a source id no row has, were written by a newer
// agent-whisker: sync, a read's refresh, resume and link backfill leave them alone, and they are still listed, searched
// and read from the retained copy. A read with results says why it has none.
test("rows a newer agent-whisker wrote are left alone and still listed, searched and read", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const main = idOf(env, CLAUDE_MAIN);
  const claudeChild = idOf(env, CLAUDE_CHILD);
  const codexChild = idOf(env, "rollout-child.jsonl");
  onTruth(env, (db) => {
    db.prepare("UPDATE files SET parser_rev = ? WHERE id IN (?, ?, ?)").run(NEWER, main, claudeChild, codexChild);
    db.prepare("DELETE FROM session_links WHERE id IN (?, ?)").run(claudeChild, codexChild);
  });
  insertLaterSession(env);
  const ids = [main, claudeChild, codexChild, LATER_ID];
  const before = rowsOf(env, ids);
  // The source grows: a sync or a read at this revision would resume or parse it again.
  appendFileSync(
    join(env.roots.claude, CLAUDE_MAIN),
    `${JSON.stringify({ type: "user", sessionId: CLAUDE_NATIVE, timestamp: "2026-03-01T15:00:00.000Z", message: { role: "user", content: "a later question" } })}\n`,
  );
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 5, parsed: 0, removed: 0, unchanged: 5, missing: [] });
  assert.deepEqual(rowsOf(env, ids), before, "sync and backfill left them alone");

  const read = env.store.readSession({ session: main, results: true });
  assert.match(read.resultsUnavailable ?? "", /newer agent-whisker/);
  assert.ok(read.items.every((item) => item.role !== "result"));
  const later = env.store.readSession({ session: LATER_ID, results: true });
  assert.equal(later.harness, "later");
  assert.deepEqual(
    later.items.map((item) => item.text),
    ["Ask about the zanzibarword", "The zanzibarword answer"],
  );
  assert.match(later.resultsUnavailable ?? "", /newer agent-whisker/);
  assert.equal(env.store.readSession({ session: codexChild }).parent, undefined, "not backfilled on read either");
  assert.deepEqual(rowsOf(env, ids), before, "reads refreshed nothing");

  const listed = env.store.searchSessions({ limit: 50 });
  assert.ok(listed.mode === "sessions");
  assert.deepEqual(
    listed.sessions.filter((s) => s.session === LATER_ID).map((s) => [s.harness, s.title]),
    [["later", "Ask about the zanzibarword"]],
  );
  const found = env.store.searchSessions({ queries: ["zanzibarword"] });
  assert.ok(found.mode === "hits");
  assert.deepEqual(
    found.hits.map((hit) => [hit.session, hit.harness]),
    [
      [LATER_ID, "later"],
      [LATER_ID, "later"],
    ],
  );
  assert.ok(listed.sessions.some((s) => s.session === main && s.harness === "claude"));
  const newer = env.store.searchSessions({ queries: ["degreaser"] });
  assert.ok(newer.mode === "hits");
  assert.deepEqual(
    newer.hits.map((hit) => hit.session),
    [main],
  );
  assert.deepEqual(rowsOf(env, ids), before);
});

// A revision older than the source's is collected again, but a full parse replaces the retained copy only when it has
// at least as many entries of the kinds the copy's revision knows; the shorter version is recorded and not parsed
// again. A stored value that does not parse is revision 0, older than every source's: collected again, never left
// alone. A source that is gone is never parsed and loses nothing.
test("an older revision is collected again but never replaced by a shorter parse, and an unparseable one is 0", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const main = idOf(env, CLAUDE_MAIN);
  const source = join(env.roots.claude, CLAUDE_MAIN);
  const original = readFileSync(source, "utf8");
  const entries = (id: string) =>
    onTruth(env, (db) =>
      db
        .prepare("SELECT e.ordinal, e.text FROM entries e JOIN sessions s USING(session_key) WHERE s.id = ? ORDER BY 1")
        .all(id)
        .map((row) => String(row.text)),
    );
  const kept = entries(main);
  const revisionOf = (id: string) =>
    onTruth(env, (db) => db.prepare("SELECT parser_rev FROM files WHERE id = ?").get(id)?.parser_rev);

  onTruth(env, (db) => db.prepare("UPDATE files SET parser_rev = 'x' WHERE id = ?").run(main));
  writeFileSync(source, `${original.split("\n").slice(0, 4).join("\n")}\n`);
  assert.equal(env.store.syncSessions(env.roots).parsed, 1, "collected again");
  assert.deepEqual(entries(main), kept, "not replaced by the shorter parse");
  assert.equal(revisionOf(main), "x");
  assert.equal(rejected(env.store), 1);
  assert.equal(env.store.syncSessions(env.roots).parsed, 0, "the rejected version is not parsed again");
  assert.equal(rejected(env.store), 1);

  writeFileSync(
    source,
    `${original}${JSON.stringify({ type: "user", sessionId: CLAUDE_NATIVE, timestamp: "2026-03-01T15:00:00.000Z", message: { role: "user", content: "one more question" } })}\n`,
  );
  assert.equal(env.store.syncSessions(env.roots).parsed, 1);
  assert.deepEqual(entries(main), [...kept, "one more question"], "a parse with more entries replaces it");
  assert.equal(revisionOf(main), CURRENT);

  const codex = idOf(env, CODEX_FILE);
  for (const stored of ["s0", "s01", "1", "S1", "s1 ", "", "s-1"]) {
    onTruth(env, (db) => db.prepare("UPDATE files SET parser_rev = ? WHERE id = ?").run(stored, codex));
    assert.equal(env.store.syncSessions(env.roots).parsed, 1, JSON.stringify(stored));
    assert.equal(revisionOf(codex), currentOf("codex"), `${JSON.stringify(stored)} counts as 0 and is collected again`);
  }

  const pi = idOf(env, PI_FILE);
  onTruth(env, (db) => db.prepare("UPDATE files SET parser_rev = 'x' WHERE id = ?").run(pi));
  const piEntries = entries(pi);
  rmSync(join(env.roots.pi, PI_FILE));
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 4, parsed: 0, removed: 1, unchanged: 4, missing: [] });
  assert.deepEqual(entries(pi), piEntries, "a gone source loses nothing");
  assert.equal(revisionOf(pi), "x");
  assert.equal(env.store.readSession({ session: pi }).sourceGone, true);
  assert.deepEqual(entries(pi), piEntries);
});

// "Collected since" must not report every session after a revision bump: a re-collection that finds the source's size
// and modification time unchanged keeps collected_ms, while the session still gets a new key.
test("a re-collection of an unchanged source keeps collected_ms", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const main = idOf(env, CLAUDE_MAIN);
  const codex = idOf(env, CODEX_FILE);
  const read = (id: string) =>
    onTruth(env, (db) => {
      const row = db
        .prepare(
          "SELECT f.collected_ms, f.parser_rev, s.session_key FROM files f JOIN sessions s USING(id) WHERE id = ?",
        )
        .get(id);
      return { collected: row?.collected_ms, rev: row?.parser_rev, key: row?.session_key };
    });
  const first = read(main);
  assert.equal(first.collected, NOW);
  onTruth(env, (db) => db.prepare("UPDATE files SET parser_rev = 'x' WHERE id = ?").run(main));
  appendFileSync(
    join(env.roots.codex, CODEX_FILE),
    `${JSON.stringify({ timestamp: "2026-03-14T15:00:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "pick the medlar" }] } })}\n`,
  );
  env.clock.now = NOW + 60_000;
  assert.equal(env.store.syncSessions(env.roots).parsed, 2);
  const again = read(main);
  assert.equal(again.rev, CURRENT);
  assert.notEqual(again.key, first.key, "replaced, with a new session key");
  assert.equal(again.collected, NOW, "the unchanged source keeps its collection time");
  assert.equal(read(codex).collected, NOW + 60_000, "a changed source is collected now");
});

// A newer agent-whisker may upgrade the file while this process holds it open: each write transaction reads
// user_version again and refuses a newer one before it writes.
test("a write transaction that meets a newer truth/sessions.db refuses it and writes nothing", (t) => {
  let raise = false;
  const observers = {
    host: {
      storeIO: {
        sessions: {
          beforeFile: () => {
            if (!raise) return;
            raise = false;
            onTruth(env, (db) => db.exec("PRAGMA user_version = 3"));
          },
        },
      },
    },
  };
  const env = setup(t, observers);
  env.store.syncSessions(env.roots);
  const ids = [idOf(env, CODEX_FILE)];
  const before = rowsOf(env, ids);
  appendFileSync(
    join(env.roots.codex, CODEX_FILE),
    `${JSON.stringify({ timestamp: "2026-03-14T15:00:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "pick the medlar" }] } })}\n`,
  );
  raise = true;
  const error = throwsStoreError(() => env.store.syncSessions(env.roots), "StoreTooNew");
  assert.deepEqual(error.details, {
    file: "sessions.db",
    applicationId: 1095586649,
    userVersion: 3,
    supportedUserVersion: 2,
  });
  assert.match(error.message, /restart/);
  assert.deepEqual(rowsOf(env, ids), before);
});

// A read with results says why it has none with the reason that holds: a kept copy of an older revision whose source
// matches it (a parse of that source was rejected as shorter) has a matching source, so the reason is its revision.
test("a read with results of an older kept copy gives that reason, not a missing or changed source", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const main = idOf(env, CLAUDE_MAIN);
  onTruth(env, (db) =>
    db
      .prepare("UPDATE files SET parser_rev = 'x', rejected_size = size, rejected_mtime_us = mtime_us WHERE id = ?")
      .run(main),
  );
  const read = env.store.readSession({ session: main, results: true });
  assert.ok(read.items.length > 0);
  assert.match(read.resultsUnavailable ?? "", /older agent-whisker version/);
  assert.doesNotMatch(read.resultsUnavailable ?? "", /missing|does not match/);
});

// The harness rows are written under the same guard as every other write: a newer agent-whisker that upgrades the file
// while a sync runs (here between the sync's last write and its harness row, while the only file it parses vanishes)
// stops that row from being written.
test("a sync writes no harness row into a truth/sessions.db a newer version upgraded meanwhile", (t) => {
  const source = () => join(env.roots.claude, CLAUDE_MAIN);
  let raise = false;
  const observers = {
    host: {
      storeIO: {
        sessions: {
          beforeFile: () => {
            if (!raise) return;
            raise = false;
            rmSync(source());
            onTruth(env, (db) => db.exec("PRAGMA user_version = 3"));
          },
        },
      },
    },
  };
  const env = setup(t, observers);
  env.store.syncSessions(env.roots);
  const harnesses = () => onTruth(env, (db) => JSON.parse(JSON.stringify(db.prepare("SELECT * FROM harnesses").all())));
  const before = harnesses();
  appendFileSync(
    source(),
    `${JSON.stringify({ type: "user", sessionId: CLAUDE_NATIVE, timestamp: "2026-03-01T15:00:00.000Z", message: { role: "user", content: "a later question" } })}\n`,
  );
  env.clock.now = NOW + 60_000;
  raise = true;
  throwsStoreError(() => env.store.syncSessions(env.roots), "StoreTooNew");
  assert.deepEqual(harnesses(), before);
});

// Marking a file gone checks its revision's standing again under the write lock: a row a newer agent-whisker collected
// after the sync listed the retained files is left alone. A trigger stands in for that process: when the sync marks one
// of two vanished files gone, it raises the other's revision.
test("a file a newer agent-whisker collected meanwhile is not marked gone", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const ids = [idOf(env, CODEX_FILE), idOf(env, PI_FILE)];
  rmSync(join(env.roots.codex, CODEX_FILE));
  rmSync(join(env.roots.pi, PI_FILE));
  onTruth(env, (db) =>
    db.exec(`CREATE TRIGGER newer_meanwhile AFTER UPDATE OF gone_ms ON files
      WHEN NEW.gone_ms IS NOT NULL AND NEW.id IN ('${ids[0]}', '${ids[1]}')
      BEGIN UPDATE files SET parser_rev = '${NEWER}' WHERE id IN ('${ids[0]}', '${ids[1]}') AND id != NEW.id
        AND gone_ms IS NULL; END`),
  );
  assert.equal(env.store.syncSessions(env.roots).removed, 1);
  const rows = onTruth(env, (db) =>
    ids.map((id) => db.prepare("SELECT parser_rev, gone_ms FROM files WHERE id = ?").get(id)),
  );
  assert.deepEqual(rows.map((row) => [row?.parser_rev, row?.gone_ms === null]).sort(), [
    [currentOf("codex"), false],
    [NEWER, true],
  ]);
});
