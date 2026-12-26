// Tests store.compactDerived (core/src/compact.ts) on copies of one temporary store with synthetic documents and
// sessions: what it reclaims and leaves alone, its limits, and what a second connection sees or causes meanwhile.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { type CompactLimits, storeCompactDerived } from "../../packages/core/src/compact.ts";
import { type CompactResult, openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { INDEX_SCHEMA } from "../../packages/core/src/schema.ts";
import { asHandle } from "../../packages/core/src/store.ts";
import { setHook } from "./index-helpers.ts";
import { open } from "./state-helpers.ts";
import { fixtures, newStore, padFreePages, startChild, tempDir, throwsStoreError } from "./store-helpers.ts";

const MiB = 1024 * 1024;
const QUERIES = [["bicycle"], ["compost soil"], ["notes"], ["absent-word"]];
const SESSION_QUERIES = [["chain"], ["compost"], ["bicycle", "rain"]];

/** A closed store, built once: four indexed documents and the synthetic sessions of all three harnesses. */
let template = "";

before(() => {
  template = mkdtempSync(join(tmpdir(), "agent-whisker-compact-"));
  cpSync(join(fixtures, "sessions"), join(template, "agents"), { recursive: true });
  const roots: SessionRoots = {
    claude: join(template, "agents", "claude", "projects"),
    codex: join(template, "agents", "codex", "sessions"),
    pi: join(template, "agents", "pi", "agent", "sessions"),
    // An existing directory without an Antigravity install: present, holding no session.
    antigravity: template,
    // An existing directory without dsh sessions: present, holding none.
    dsh: template,
  };
  const home = newStore(template);
  const store = openStore({ home, now: () => Date.UTC(2026, 4, 1), yieldCheck: false });
  try {
    const topics = ["bicycle chain care", "compost soil notes", "garden notes", "bicycle rain notes"];
    for (const [i, topic] of topics.entries()) {
      const path = join(template, `doc-${i}.md`);
      writeFileSync(path, `# ${topic}\n\n${`${topic} `.repeat(200)}\n`);
      store.ingestFile({ path, scope: "user", tier: "open", entry: "test" }, { homeDir: template });
    }
    store.syncIndex();
    store.syncSessions(roots);
  } finally {
    store.close();
  }
});

after(() => rmSync(template, { recursive: true, force: true }));

/** A fresh copy of the template store, opened with this test's observers (closed after the test). */
function fresh(t: TestContext): { dir: string; home: string; store: Store } {
  const dir = tempDir(t);
  const home = join(dir, "home");
  cpSync(join(template, "home"), home, { recursive: true });
  return { dir, home, store: open(t, home) };
}

function derived(home: string, file: string): string {
  return join(home, "derived", file);
}

function searches(store: Store): unknown[] {
  return QUERIES.map((queries) => store.search({ scopes: ["user"], maxTier: "open", queries, limit: 20 }));
}

/** page_count and freelist_count through a fresh read-only connection. */
function pages(path: string): { pages: number; free: number } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      pages: Number(db.prepare("PRAGMA page_count").get()?.page_count),
      free: Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count),
    };
  } finally {
    db.close();
  }
}

/** SHA-256 of a file and of its write-ahead log, when there is one: what must stay byte-identical. */
function digest(path: string): string {
  const hash = createHash("sha256").update(readFileSync(path));
  if (existsSync(`${path}-wal`)) hash.update(readFileSync(`${path}-wal`));
  return hash.digest("hex");
}

function compacted(result: CompactResult): Extract<CompactResult, { status: "compacted" }> {
  assert.equal(result.status, "compacted", JSON.stringify(result));
  return result as Extract<CompactResult, { status: "compacted" }>;
}

// The ordinary case under the production limits: 20 MiB of free pages. VACUUM gives them back, the same searches
// give the same hits (chunk rowids survive), nothing outside the index changes, and the log is emptied.
test("compaction gives back the index's free pages and changes nothing a search or the truth can see", (t) => {
  const { home, store } = fresh(t);
  const index = derived(home, "index.db");
  padFreePages(index, 20);
  const found = searches(store);
  const untouched = [join(home, "truth", "journal.db"), join(home, "truth", "sessions.db"), derived(home, "state.db")];
  const digests = untouched.map(digest);
  const { pages: pageCount, free } = pages(index);

  const result = compacted(store.compactDerived("index.db"));
  assert.deepEqual(untouched.map(digest), digests, "journal.db, truth/sessions.db and state.db are byte-identical");
  assert.equal(result.bytes, pageCount * 4096);
  assert.equal(result.freeBytes, free * 4096);
  assert.ok(result.afterBytes <= result.bytes - result.freeBytes, "the file shrinks by at least its free pages");
  assert.equal(statSync(index).size, result.afterBytes);
  assert.equal(statSync(`${index}-wal`).size, 0, "with no reader on the old snapshot the write-ahead log is emptied");
  assert.equal(pages(index).free, 0);
  assert.deepEqual(searches(store), found, "every search returns the same hits");
  const db = new DatabaseSync(index, { readOnly: true });
  assert.equal(db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
  assert.equal(db.prepare("PRAGMA page_size").get()?.page_size, 4096, "page size is kept");
  db.close();
  assert.deepEqual(store.compactDerived("index.db"), {
    file: "index.db",
    status: "not-needed",
    bytes: result.afterBytes,
    freeBytes: 0,
  });
});

// Both parts of the threshold hold under the production limits: 12 MiB free is too little however large a share
// it is, and 17 MiB is too little a share of a 53 MiB file. Only the two derived indexes can be named, and a
// missing one is reported without being created.
test("compaction keeps to its thresholds and its two files", (t) => {
  const { home, store } = fresh(t);
  const index = derived(home, "index.db");
  padFreePages(index, 12);
  const small = pages(index);
  assert.deepEqual(store.compactDerived("index.db"), {
    file: "index.db",
    status: "not-needed",
    bytes: small.pages * 4096,
    freeBytes: small.free * 4096,
  });
  const db = new DatabaseSync(index);
  db.exec(`CREATE TABLE kept(v BLOB);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${36 * 256})
    INSERT INTO kept SELECT zeroblob(3900) FROM n;`);
  db.close();
  padFreePages(index, 17);
  const share = pages(index);
  assert.ok(share.free * 4096 >= 16 * MiB && share.free < share.pages / 3);
  assert.equal(store.compactDerived("index.db").status, "not-needed");
  assert.deepEqual(pages(index), share, "a not-needed check rewrites nothing");

  for (const file of ["state.db", "journal.db", "../truth/journal.db", "other.db"]) {
    throwsStoreError(() => store.compactDerived(file as "index.db"), "InvalidArgument");
  }
  store.close();
  rmSync(derived(home, "sessions.db"));
  const reopened = open(t, home);
  assert.deepEqual(reopened.compactDerived("sessions.db"), { file: "sessions.db", status: "absent" });
  assert.equal(existsSync(derived(home, "sessions.db")), false, "an absent session index is not created");
});

// A database written by a newer version is refused by the same open every index call uses, before any rewrite.
test("an index from a newer version is not compacted", (t) => {
  const { home, store } = fresh(t);
  const index = derived(home, "index.db");
  padFreePages(index, 20);
  const db = new DatabaseSync(index);
  db.exec(`PRAGMA user_version = ${INDEX_SCHEMA.userVersion + 1}`);
  db.close();
  const before = digest(index);
  throwsStoreError(() => store.compactDerived("index.db"), "StoreTooNew");
  assert.equal(digest(index), before);
});

// A reader in another connection holds a read transaction across the compaction, as a search in another process
// would. VACUUM does not wait for it: the reader keeps its snapshot, the new file waits in the write-ahead log (the
// checkpoint copies back only what no reader needs and does not wait), and the file shrinks once connections close.
test("a reader in a second connection keeps its snapshot while the index is compacted", (t) => {
  const { home, store } = fresh(t);
  const index = derived(home, "index.db");
  padFreePages(index, 20);
  const reader = new DatabaseSync(index, { readOnly: true });
  t.after(() => {
    if (reader.isOpen) reader.close();
  });
  const match = reader.prepare("SELECT group_concat(rowid) AS ids FROM chunk_fts WHERE chunk_fts MATCH ?");
  reader.exec("BEGIN");
  const seen = match.get("bicycle OR compost")?.ids;
  const old = Number(reader.prepare("PRAGMA page_count").get()?.page_count);
  const found = searches(store);

  const result = compacted(store.compactDerived("index.db"));
  assert.ok(statSync(`${index}-wal`).size > 0, "the new file stays in the write-ahead log while the reader holds it");
  assert.equal(result.afterBytes, old * 4096, "nothing the reader needs was copied back");
  assert.equal(match.get("bicycle OR compost")?.ids, seen, "the reader's query answers as before");
  assert.equal(
    Number(reader.prepare("PRAGMA page_count").get()?.page_count),
    old,
    "the reader still sees the old file",
  );
  assert.deepEqual(searches(store), found, "a new search reads the compacted index and finds the same hits");
  reader.exec("COMMIT");
  assert.equal(match.get("bicycle OR compost")?.ids, seen);
  const now = Number(reader.prepare("PRAGMA page_count").get()?.page_count);
  assert.ok(now * 4096 <= result.bytes - result.freeBytes);
  // A read-only connection cannot checkpoint, so close it before the store's read-write one, which closes last.
  reader.close();
  store.close();
  assert.equal(statSync(index).size, now * 4096, "the last close leaves the compacted file");
  assert.equal(existsSync(`${index}-wal`), false);
});

// A writer in another process holds the write lock for three seconds. Compaction does not wait for it: it reports
// busy at once (were it to wait, it would compact once the writer commits) and restores the connection's usual busy
// timeout. A later attempt succeeds.
test("a writer in another process makes compaction give up at once without harm", async (t) => {
  const { home, store } = fresh(t);
  const index = derived(home, "index.db");
  padFreePages(index, 20);
  searches(store);
  const before = pages(index);
  const writer = startChild(t, "hold-write-lock.ts", [index, "3000"]);
  await writer.waitForLine((line) => line === "holding", 10_000);
  assert.deepEqual(store.compactDerived("index.db"), { file: "index.db", status: "busy" });
  const timeout = asHandle(store).run((ctx) => ctx.openedIndex()?.prepare("PRAGMA busy_timeout").get()?.timeout);
  assert.equal(timeout, 5000, "the handle's connection waits as usual again");
  writer.proc.kill("SIGKILL");
  await writer.exited;
  assert.deepEqual(pages(index), before, "a busy attempt rewrites nothing");
  compacted(store.compactDerived("index.db"));
});

// Another handle's sync has registered (sync.high) but not finished (sync.done): its later document transactions
// would wait behind a VACUUM and refill the pages, so compaction leaves the index alone until it finishes.
test("the index is not compacted while another handle's sync is between registration and finish", (t) => {
  const { dir, home, store } = fresh(t);
  padFreePages(derived(home, "index.db"), 20);
  const other = openStore({ home, yieldCheck: false });
  t.after(() => other.close());
  const path = join(dir, "late.md");
  writeFileSync(path, "# late\n\nlate arrival\n");
  store.ingestFile({ path, scope: "user", tier: "open", entry: "test" }, { homeDir: dir });
  let during: CompactResult | undefined;
  setHook(t, "afterRegister", () => {
    during = other.compactDerived("index.db");
  });
  store.syncIndex();
  assert.deepEqual(during, { file: "index.db", status: "busy" });
  compacted(other.compactDerived("index.db"));
});

test("the production live-data ceiling only applies to the session index", (t) => {
  const { store } = fresh(t);
  asHandle(store).run((ctx) => {
    for (const file of ["index.db", "sessions.db"] as const) {
      const db = file === "index.db" ? ctx.index() : ctx.sessions();
      const prepare = db.prepare.bind(db);
      const sizes = new Map([
        ["PRAGMA page_count", "SELECT 70000 AS page_count"],
        ["PRAGMA freelist_count", "SELECT 35000 AS freelist_count"],
      ]);
      t.mock.method(db, "prepare", (sql: string) => prepare(sizes.get(sql) ?? sql));
      const result = storeCompactDerived(ctx, file);
      if (file === "index.db") compacted(result);
      else assert.equal(result.status, "too-large");
    }
  });
});

test("only authoritative databases request macOS fullfsync", (t) => {
  const { store } = fresh(t);
  asHandle(store).run((ctx) => {
    for (const db of [ctx.journal, ctx.state, ctx.index(), ctx.sessions()]) {
      const expected = db === ctx.journal && process.platform === "darwin" ? 1 : 0;
      for (const pragma of ["fullfsync", "checkpoint_fullfsync"]) {
        assert.equal(db.prepare(`PRAGMA ${pragma}`).get()?.[pragma], expected, pragma);
      }
    }
  });
});

// Too much live data to copy within other connections' lock wait, or too little disk for VACUUM's two copies plus
// the reserve: nothing starts. VACUUM's temporary copy is made in derived/, so both copies count on its volume.
test("a database that is too large or a disk that is too full starts nothing", (t) => {
  const { home, store } = fresh(t);
  const index = derived(home, "index.db");
  padFreePages(index, 20);
  searches(store);
  const before = pages(index);
  const limits: CompactLimits = { minFreeBytes: 16 * MiB, minFreeRatio: 1 / 3, maxLiveBytes: 0, reserveBytes: 0 };
  const attempt = (overrides: Partial<CompactLimits>) =>
    asHandle(store).run((ctx) => storeCompactDerived(ctx, "index.db", { ...limits, ...overrides }));
  const large = attempt({});
  assert.equal(large.status, "too-large");
  const reserveBytes = 2 ** 50;
  const full = attempt({ maxLiveBytes: 128 * MiB, reserveBytes });
  assert.equal(full.status, "low-disk", JSON.stringify(full));
  if (full.status !== "low-disk") return;
  assert.equal(full.directory, join(home, "derived"));
  assert.equal(full.neededBytes, reserveBytes + 2 * (full.bytes - full.freeBytes), "two copies of the live data");
  assert.ok(full.availableBytes < full.neededBytes);
  assert.deepEqual(pages(index), before);
});

// The ceiling counts live data, not the file: a file larger than the ceiling whose live data is below it is compacted,
// as a database that has just lost most of its documents would be.
test("a large file with little live data is within the ceiling", (t) => {
  const { home, store } = fresh(t);
  const index = derived(home, "index.db");
  padFreePages(index, 20);
  const before = pages(index);
  const liveBytes = (before.pages - before.free) * 4096;
  const fileBytes = before.pages * 4096;
  assert.ok(liveBytes < fileBytes / 4, `${liveBytes} bytes of live data in a ${fileBytes}-byte file`);
  const limits: CompactLimits = {
    minFreeBytes: 16 * MiB,
    minFreeRatio: 1 / 3,
    maxLiveBytes: Math.round((liveBytes + fileBytes) / 2),
    reserveBytes: 0,
  };
  const result = compacted(asHandle(store).run((ctx) => storeCompactDerived(ctx, "index.db", limits)));
  assert.equal(result.bytes, fileBytes);
  assert.equal(pages(index).free, 0);
});

// The session index compacts the same way; entry_fts rowids are retained entry ids, so hits are unchanged.
test("the session index compacts without changing session search results", (t) => {
  const { home, store } = fresh(t);
  padFreePages(derived(home, "sessions.db"), 20);
  const kept = join(home, "truth", "sessions.db");
  const keptDigest = digest(kept);
  const found = SESSION_QUERIES.map((queries) => store.searchSessions({ queries }));
  assert.equal(compacted(store.compactDerived("sessions.db")).file, "sessions.db");
  assert.deepEqual(
    SESSION_QUERIES.map((queries) => store.searchSessions({ queries })),
    found,
  );
  assert.equal(digest(kept), keptDigest, "truth/sessions.db is byte-identical");
});

// VACUUM's temporary copy holds the index's text, so it goes into derived/ beside the database, never into the folder
// SQLite would pick (SQLITE_TMPDIR, else TMPDIR, else /var/tmp, which every local user may write in). SQLite reads
// those variables once per process, so a child compacts, with both set to a folder this test watches. The child gives
// the index's connection a page cache of ten pages, which VACUUM's copy takes over, so the copy of this index of about
// 1 MiB spills to a file, as a real index's does beyond the default cache of about 2 MiB; limits of zero let it
// compact an index without free pages.
test("VACUUM's temporary copy is made in derived/, not in SQLite's temporary directory", (t) => {
  const { dir, home, store } = fresh(t);
  let seed = 1;
  const word = (): string => {
    seed = (seed * 48271) % 2147483647;
    return `w${seed % 60000}`;
  };
  const path = join(dir, "long.md");
  writeFileSync(path, `# long\n\n${Array.from({ length: 150_000 }, word).join(" ")}\n`);
  store.ingestFile({ path, scope: "user", tier: "open", entry: "test" }, { homeDir: dir });
  store.syncIndex();
  const index = derived(home, "index.db");
  const before = pages(index);
  assert.ok(before.pages - before.free > 100, "ten times more live pages than the cache holds");
  const watched = join(dir, "sqlite-tmp");
  mkdirSync(watched, { mode: 0o700 });
  utimesSync(watched, 0, 0);
  const src = (file: string): string =>
    JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "..", "packages", "core", "src", file)).href);
  const script = `import { storeCompactDerived } from ${src("compact.ts")};
import { asHandle, openStore } from ${src("store.ts")};
const store = openStore({ home: ${JSON.stringify(home)}, yieldCheck: false });
try {
  const result = asHandle(store).run((ctx) => {
    ctx.index().exec("PRAGMA cache_size = 10");
    return storeCompactDerived(ctx, "index.db", { minFreeBytes: 0, minFreeRatio: 0, maxLiveBytes: 2 ** 30, reserveBytes: 0 });
  });
  process.stdout.write(JSON.stringify(result));
} finally {
  store.close();
}`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, SQLITE_TMPDIR: watched, TMPDIR: watched, AGENT_WHISKER_RERANK: "off" },
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  assert.equal(child.status, 0, child.stderr);
  compacted(JSON.parse(child.stdout) as CompactResult);
  assert.equal(statSync(watched).mtimeMs, 0, "no file was made in SQLite's temporary directory");
  assert.deepEqual(readdirSync(watched), []);
  assert.deepEqual(
    readdirSync(derived(home, "")).filter((name) => name.startsWith("etilqs_")),
    [],
    "the copy is gone from derived/",
  );
});
