// Test full-text index catch-up, revisions, snapshot publication, and crash recovery. The index must be reproducible from the authoritative store.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { CHUNKER_REV } from "../../packages/core/src/chunk.ts";
import { StoreError } from "../../packages/core/src/errors.ts";
import { parseOutline, serializeOutline } from "../../packages/core/src/extract.ts";
import { TIERS, type Tier, tierAtMost, tierOfId } from "../../packages/core/src/ids.ts";
import type { SyncIndexResult } from "../../packages/core/src/index-db.ts";
import { INDEX_VIEW_REV } from "../../packages/core/src/index-view.ts";
import type { IndexRevs, IndexSnapshot } from "../../packages/core/src/observers.ts";
import { rebuildDerived } from "../../packages/core/src/recovery.ts";
import { reducersVersion } from "../../packages/core/src/replay.ts";
import { REDUCERS } from "../../packages/core/src/state.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { TOKENIZER_REV } from "../../packages/core/src/tokenize.ts";
import {
  assertDocumentsComplete,
  assertIndexMatchesState,
  blobFile,
  comparable,
  contentOf,
  craftVersion,
  dataVersionProbe,
  desiredDocs,
  dies,
  type IndexDump,
  indexPath,
  ingestText,
  libraryInput,
  matchDocs,
  nextRev,
  putDoc,
  readIndex,
  SCOPE,
  SimulatedDeath,
  setHook,
  sha256Hex,
  stateCursor,
  syncSnapshot,
} from "./index-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import { catchUp, dumpState, open, type Row } from "./state-helpers.ts";
import {
  exclusiveAvailable,
  newStore,
  SELF_KILLED,
  startChild,
  tempDir,
  throwsStoreError,
  writeRequest,
} from "./store-helpers.ts";

/**
 * syncIndex options giving every document a transaction of its own (batchDocuments 1), for the tests that interleave
 * another sync at afterDocument between two documents. A variable, not a literal: Store.syncIndex's type names only
 * rebuild, and storeSyncIndex checks batchDocuments.
 */
const PER_DOCUMENT = { rebuild: false, batchDocuments: 1 };

/** Why the tests named with it are skipped on Windows. */
const NO_MODES =
  process.platform === "win32" &&
  "Windows has no POSIX file modes, so chmod cannot make a file or folder unreadable there";

/** Derive the expected index_meta independently: the five revision values from their source modules, and the journal row. */
function codeRevs(home: string): Record<string, string> {
  return {
    chunker_rev: CHUNKER_REV,
    journal: journalIdOf(home),
    reducers: reducersVersion(REDUCERS),
    tokenizer_rev: TOKENIZER_REV,
    unicode: String(process.versions.unicode),
    view_rev: INDEX_VIEW_REV,
  };
}

/** The meta.journal_id of home's journal, which index_meta records as journal. */
function journalIdOf(home: string): string {
  const db = new DatabaseSync(join(home, "truth", "journal.db"), { readOnly: true });
  try {
    return String(db.prepare("SELECT value FROM meta WHERE key = 'journal_id'").get()?.value);
  } finally {
    db.close();
  }
}

/** Create a temporary store and open handle. dir holds files to ingest. */
function setup(t: TestContext): { dir: string; home: string; store: Store } {
  const dir = tempDir(t);
  const home = newStore(dir);
  return { dir, home, store: open(t, home) };
}

const ZERO = { added: 0, replaced: 0, removed: 0, failed: 0 };

/** Report whether snapshot a is newer than b. */
function newer(a: IndexSnapshot, b: IndexSnapshot): boolean {
  return a.seq > b.seq;
}

// Expected document set

// After sync, docs must exactly match non-deleted documents with current versions in the sensitive view, and chunks must match those versions.
// Count each changed document once, excluding kind-only changes. A caught-up sync writes nothing. A missing index rebuilds to the same content.
test("the index holds exactly the current version of every live document", (t) => {
  const { dir, home, store } = setup(t);
  const a = ingestText(store, dir, "a", "# Alpha\n\nkumquat grows here\n\n## Notes\n\nloquat too\n");
  const b = ingestText(store, dir, "b", "# Beta\n\nmango grows there\n");
  const c = ingestText(store, dir, "c", "# Gamma\n\nnectarine shelf\n");

  // Ingest new documents.
  assert.deepEqual(store.syncIndex(), { added: 3, replaced: 0, removed: 0, failed: 0 });
  const first = assertIndexMatchesState(home, "three new documents");
  assert.deepEqual(first.meta, codeRevs(home));
  assert.deepEqual(matchDocs(home, "kumquat"), [a.docId]);
  assert.deepEqual(matchDocs(home, "loquat"), [a.docId]);
  assert.deepEqual(matchDocs(home, "mango"), [b.docId]);
  assert.deepEqual(syncSnapshot(first, "done"), stateCursor(home));
  assert.deepEqual(syncSnapshot(first, "high"), stateCursor(home));

  // A caught-up sync returns upToDate. An unchanged PRAGMA data_version on another connection proves nothing was committed.
  const indexProbe = dataVersionProbe(indexPath(home));
  const stateProbe = dataVersionProbe(join(home, "derived", "state.db"));
  try {
    const before = [indexProbe.read(), stateProbe.read()];
    assert.deepEqual(store.syncIndex(), { upToDate: true });
    assert.deepEqual([indexProbe.read(), stateProbe.read()], before, "an up-to-date sync commits nothing");
  } finally {
    indexProbe.close();
    stateProbe.close();
  }
  assert.deepEqual(readIndex(home), first);

  // Replacing a version removes terms unique to the old text and makes new terms searchable.
  ingestText(store, dir, "a", "# Alpha\n\npersimmon grows here now\n");
  assert.deepEqual(store.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
  assertIndexMatchesState(home, "a new version");
  assert.deepEqual(matchDocs(home, "kumquat"), []);
  assert.deepEqual(matchDocs(home, "loquat"), []);
  assert.deepEqual(matchDocs(home, "persimmon"), [a.docId]);

  // Remove deleted documents.
  store.append(libraryInput(b.docId, "doc.delete", {}));
  assert.deepEqual(store.syncIndex(), { added: 0, replaced: 0, removed: 1, failed: 0 });
  assertIndexMatchesState(home, "a deleted document");
  assert.deepEqual(matchDocs(home, "mango"), []);

  // Bring restored documents back.
  store.append(libraryInput(b.docId, "doc.restore", {}));
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
  assertIndexMatchesState(home, "a restored document");
  assert.deepEqual(matchDocs(home, "mango"), [b.docId]);

  // Exercise all four counts in one sync: a new document, a new version, a deletion, and a new document with a bad outline.
  const d = ingestText(store, dir, "d", "# Delta\n\nquandong orchard\n");
  ingestText(store, dir, "a", "# Alpha\n\nrambutan grows here now\n");
  store.append(libraryInput(c.docId, "doc.delete", {}));
  const f = putDoc(store, "f");
  craftVersion(store, f, "tamarillo\n", { outlineText: "not an outline" });
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 1, removed: 1, failed: 1 });
  const full = assertIndexMatchesState(home, "all four kinds of change");
  assert.deepEqual(matchDocs(home, "quandong"), [d.docId]);
  assert.deepEqual(matchDocs(home, "rambutan"), [a.docId]);
  assert.deepEqual(matchDocs(home, "persimmon"), []);
  assert.deepEqual(matchDocs(home, "nectarine"), []);

  // Delete index.db and its sidecars while closed. The next sync rebuilds identical content.
  store.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${indexPath(home)}${suffix}`, { force: true });
  const again = open(t, home);
  assert.deepEqual(again.syncIndex(), { added: 3, replaced: 0, removed: 0, failed: 1 });
  const rebuilt = assertIndexMatchesState(home, "rebuilt after index.db was deleted");
  assert.deepEqual(comparable(rebuilt), comparable(full));
  assert.notEqual(rebuilt.sync?.build_id, full.sync?.build_id, "a new index gets a new build_id");
  assert.deepEqual(matchDocs(home, "rambutan"), [a.docId]);
});

// Indexing from the sensitive view

/**
 * Independently read state.db and compare each document and version across views.
 * Rows must match except for max_tier wherever visible and be absent below their tier. Return the number of documents checked.
 */
function assertSameRowInEveryView(home: string, label: string): number {
  const dump = dumpState(home);
  let checked = 0;
  for (const table of ["documents", "versions"] as const) {
    const rows = dump[table] ?? [];
    const key = (r: Row) => `${r.scope} ${r.doc_id} ${table === "versions" ? r.version : ""}`;
    const strip = ({ max_tier: _view, ...rest }: Row) => rest;
    const keys = new Set(rows.map(key));
    for (const k of keys) {
      const same = rows.filter((r) => key(r) === k);
      const tier = tierOfId(String(same[0]?.doc_id));
      const views = same.map((r) => String(r.max_tier)).sort();
      const expectedViews = TIERS.filter((view) => tierAtMost(tier, view)).sort();
      assert.deepEqual(views, [...expectedViews], `${label}: ${table} ${k} is in exactly the views that can see it`);
      const sensitive = same.find((r) => r.max_tier === "sensitive");
      assert.ok(sensitive !== undefined, `${label}: ${table} ${k} is in the sensitive view`);
      for (const row of same) {
        assert.deepEqual(strip(row), strip(sensitive), `${label}: ${table} ${k} is the same row in ${row.max_tier}`);
      }
      if (table === "documents") checked++;
    }
  }
  return checked;
}

// Exercise view equality with handcrafted events across all tiers: versions, retagging and metadata changes.
// Then verify that the index built from the sensitive view has the expected document set.
test("a document is the same row in every view that can see it", (t) => {
  const { dir, home, store } = setup(t);
  const docs: Record<Tier, string> = { open: "", personal: "", sensitive: "" };
  for (const tier of TIERS) {
    const first = ingestText(store, dir, `doc-${tier}`, `# ${tier}\n\nfirst body of ${tier}\n`, { tier });
    docs[tier] = first.docId;
    ingestText(store, dir, `doc-${tier}`, `# ${tier}\n\nsecond body of ${tier}\n`, { tier, docKind: "paper" });
    store.append(libraryInput(first.docId, "doc.meta", { meta: { note: tier } }));
  }
  catchUp(store);
  assert.equal(assertSameRowInEveryView(home, "hand-made events"), 3);
  store.syncIndex();
  assert.equal(assertIndexMatchesState(home, "hand-made events").docs.length, 3);
});

// Snapshot registration with sync.high

/** Index x, y, and z, then open two handles, a and b, on the same store. */
function threeDocs(t: TestContext) {
  const dir = tempDir(t);
  const home = newStore(dir);
  const a = open(t, home);
  const b = open(t, home);
  const x = ingestText(a, dir, "x", "# X\n\napricot\n").docId;
  const y = ingestText(a, dir, "y", "# Y\n\ndamson\n").docId;
  const z = ingestText(a, dir, "z", "# Z\n\nfig\n").docId;
  assert.deepEqual(a.syncIndex(), { added: 3, replaced: 0, removed: 0, failed: 0 });
  return { dir, home, a, b, x, y, z, c0: stateCursor(home) };
}

// Once the newer snapshot registers, every transaction from the older one stops when high no longer matches.
// The newer sync reconciles anything the older one already committed. An old version cannot return, a deleted document stays out, and done never moves back.
// Two syncs at the same snapshot can coexist because processing each document is idempotent.
test("a syncer holding an older snapshot stops and never moves the index back", async (t) => {
  await t.test("the newer sync finishes after the older one registered", (t) => {
    const s = threeDocs(t);
    ingestText(s.a, s.dir, "x", "# X\n\nblueberry\n");
    ingestText(s.a, s.dir, "y", "# Y\n\nelderberry\n");
    let c1: IndexSnapshot | undefined;
    let inner = false;
    setHook(t, "afterRegister", (registration) => {
      if (inner) return;
      inner = true;
      c1 = registration.high;
      ingestText(s.b, s.dir, "x", "# X\n\ncranberry\n");
      s.b.append(libraryInput(s.y, "doc.delete", {}));
      assert.deepEqual(s.b.syncIndex(), { added: 0, replaced: 1, removed: 1, failed: 0 });
    });
    assert.deepEqual(s.a.syncIndex(), { superseded: true });
    const dump = assertIndexMatchesState(s.home, "the older sync stopped");
    assert.deepEqual(matchDocs(s.home, "cranberry"), [s.x]);
    assert.deepEqual(matchDocs(s.home, "blueberry"), []);
    assert.deepEqual(matchDocs(s.home, "elderberry"), []);
    assert.deepEqual(matchDocs(s.home, "damson"), []);
    assert.ok(c1 !== undefined && newer(syncSnapshot(dump, "done"), c1), "done is the newer snapshot");
    assert.deepEqual(syncSnapshot(dump, "done"), stateCursor(s.home));
  });

  await t.test("the newer sync runs between two documents of the older one", (t) => {
    const s = threeDocs(t);
    ingestText(s.a, s.dir, "x", "# X\n\nblueberry\n");
    ingestText(s.a, s.dir, "y", "# Y\n\nelderberry\n");
    let olderDocs = 0;
    let inner = false;
    setHook(t, "afterDocument", () => {
      if (inner) return;
      olderDocs++;
      inner = true;
      // After a finishes whichever of x and y sorts first by document ID, b writes x's third version and deletes y.
      ingestText(s.b, s.dir, "x", "# X\n\ncranberry\n");
      s.b.append(libraryInput(s.y, "doc.delete", {}));
      assert.deepEqual(s.b.syncIndex(), { added: 0, replaced: 1, removed: 1, failed: 0 });
    });
    assert.deepEqual(s.a.syncIndex(PER_DOCUMENT), { superseded: true });
    assert.equal(olderDocs, 1, "the older sync committed one document and stopped before the other");
    const dump = assertIndexMatchesState(s.home, "the older sync stopped after one document");
    assert.deepEqual(matchDocs(s.home, "cranberry"), [s.x]);
    assert.deepEqual(matchDocs(s.home, "blueberry"), []);
    assert.deepEqual(matchDocs(s.home, "elderberry"), [], "the deleted y is not added back");
    assert.deepEqual(syncSnapshot(dump, "done"), stateCursor(s.home));
  });

  await t.test("a sync that finds a newer registration changes nothing", (t) => {
    const s = threeDocs(t);
    ingestText(s.a, s.dir, "x", "# X\n\nblueberry\n");
    let dying = false;
    let inner = false;
    let afterDeath: IndexDump | undefined;
    setHook(t, "afterRegister", () => {
      if (dying) throw new SimulatedDeath("the newer sync dies right after registering");
    });
    setHook(t, "afterStateRead", () => {
      if (inner) return;
      inner = true;
      // a has read C1 but not registered. b registers a newer snapshot and dies, leaving high ahead of C1 and done unchanged.
      ingestText(s.b, s.dir, "x", "# X\n\ncranberry\n");
      dying = true;
      assert.equal(
        dies(() => s.b.syncIndex()),
        true,
      );
      dying = false;
      afterDeath = readIndex(s.home);
    });
    assert.deepEqual(s.a.syncIndex(), { superseded: true });
    assert.ok(afterDeath !== undefined);
    assert.deepEqual(readIndex(s.home), afterDeath, "the older sync changed nothing");
    assert.deepEqual(syncSnapshot(afterDeath, "done"), s.c0, "done is still the first snapshot");
    assert.deepEqual(syncSnapshot(afterDeath, "high"), stateCursor(s.home));
    // A subsequent sync completes the pending work.
    assert.deepEqual(s.a.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
    assertIndexMatchesState(s.home, "after the next sync");
    assert.deepEqual(matchDocs(s.home, "cranberry"), [s.x]);
  });

  await t.test("a sync that finds a newer completed sync is up to date", (t) => {
    const s = threeDocs(t);
    ingestText(s.a, s.dir, "x", "# X\n\nblueberry\n");
    let inner = false;
    let afterNewer: IndexDump | undefined;
    setHook(t, "afterStateRead", () => {
      if (inner) return;
      inner = true;
      // b finishes at a newer snapshot before a registers C1. When a tries, the index is already caught up.
      ingestText(s.b, s.dir, "x", "# X\n\ncranberry\n");
      assert.deepEqual(s.b.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
      afterNewer = readIndex(s.home);
    });
    assert.deepEqual(s.a.syncIndex(), { upToDate: true });
    assert.deepEqual(readIndex(s.home), afterNewer, "the older sync wrote nothing");
    assertIndexMatchesState(s.home, "after the newer sync");
    assert.deepEqual(matchDocs(s.home, "cranberry"), [s.x]);
    assert.deepEqual(matchDocs(s.home, "blueberry"), []);
  });

  await t.test("two syncs holding the same snapshot work together", (t) => {
    const s = threeDocs(t);
    ingestText(s.a, s.dir, "x", "# X\n\nblueberry\n");
    ingestText(s.a, s.dir, "y", "# Y\n\nelderberry\n");
    s.a.append(libraryInput(s.z, "doc.delete", {}));
    let inner = false;
    let other: Record<string, number> = {};
    setHook(t, "afterDocument", () => {
      if (inner) return;
      inner = true;
      // After a completes the first document, b finishes the same snapshot. a finds every remaining document already correct.
      other = s.b.syncIndex() as Record<string, number>;
    });
    const mine = s.a.syncIndex(PER_DOCUMENT) as Record<string, number>;
    const sum = Object.fromEntries(Object.keys(ZERO).map((k) => [k, (mine[k] ?? NaN) + (other[k] ?? NaN)]));
    assert.deepEqual(sum, { added: 0, replaced: 2, removed: 1, failed: 0 }, "each document is counted by one of them");
    const dump = assertIndexMatchesState(s.home, "two syncs on one snapshot");
    assert.deepEqual(syncSnapshot(dump, "done"), stateCursor(s.home));
    assert.deepEqual(matchDocs(s.home, "blueberry"), [s.x]);
    assert.deepEqual(matchDocs(s.home, "elderberry"), [s.y]);
    assert.deepEqual(matchDocs(s.home, "fig"), []);
  });

  await t.test("a sync that cannot get the index.db write lock reports Busy", (t) => {
    // Holding the index write lock past its five-second busy timeout makes syncIndex report Busy.
    const s = threeDocs(t);
    ingestText(s.a, s.dir, "x", "# X\n\nblueberry\n");
    const holder = new DatabaseSync(indexPath(s.home), { timeout: 0 });
    holder.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    try {
      throwsStoreError(() => s.a.syncIndex(), "Busy", { file: "index.db" });
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    assert.ok(Date.now() - started >= 4500, `it waited for the busy timeout (${Date.now() - started} ms)`);
    assert.deepEqual(s.a.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
  });

  await t.test("an up-to-date sync does not need the index.db write lock", (t) => {
    // When done covers the cursor and revisions match, a read transaction is sufficient even under a concurrent write lock.
    // Both a handle with an open index and a fresh handle can return upToDate this way.
    const s = threeDocs(t);
    const fresh = open(t, s.home);
    const holder = new DatabaseSync(indexPath(s.home), { timeout: 0 });
    holder.exec("BEGIN IMMEDIATE");
    try {
      assert.deepEqual(s.a.syncIndex(), { upToDate: true });
      assert.deepEqual(fresh.syncIndex(), { upToDate: true });
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    // An advanced state cursor bypasses the fast path and requires catch-up.
    ingestText(s.a, s.dir, "x", "# X\n\nblueberry\n");
    assert.deepEqual(fresh.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
    assert.deepEqual(syncSnapshot(assertIndexMatchesState(s.home, "after the fast path"), "done"), stateCursor(s.home));
  });
});

// Crash recovery

// Each document commits atomically. Kill the child after its second document commit using a test hook rather than crashPoint.
// high should show the pending snapshot, done should stay old, and every document should still be complete. A retry must match a fresh build.
// The four changes form one batch (INDEX_BATCH_DOCUMENTS), so the child is killed after the batch's commit, between
// the hooks of its documents and before the finish: the batch stays whole and the next sync only finishes. A crash
// between two batches is in index-batches.test.ts.
test("a sync killed after its batch committed is finished by the next one", async (t) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  const store = open(t, home);
  for (const name of ["d1", "d2", "d3", "d4"]) ingestText(store, dir, name, `# ${name}\n\nfirst ${name}word\n`);
  assert.deepEqual(store.syncIndex(), { added: 4, replaced: 0, removed: 0, failed: 0 });
  const c0 = stateCursor(home);
  const beforeKill = readIndex(home);
  // The second sync has two new documents and two replacement versions.
  ingestText(store, dir, "d5", "# d5\n\nfresh d5word\n");
  ingestText(store, dir, "d6", "# d6\n\nfresh d6word\n");
  ingestText(store, dir, "d1", "# d1\n\nsecond d1word\n");
  ingestText(store, dir, "d2", "# d2\n\nsecond d2word\n");
  catchUp(store);
  const c1 = stateCursor(home);

  const child = startChild(t, "index-sync.ts", [home, JSON.stringify({ dieAfterDocs: 2 })], { lifetimeMs: 30_000 });
  const exit = await child.exited;
  assert.deepEqual(exit, SELF_KILLED, `the child was killed (stderr: ${child.stderr()})`);
  assert.deepEqual(child.lines, ["committed 2"]);

  const left = readIndex(home);
  assert.deepEqual(syncSnapshot(left, "high"), c1, "high is the snapshot of the killed sync");
  assert.deepEqual(syncSnapshot(left, "done"), c0, "done is still the old snapshot");
  assertDocumentsComplete(home, left, "after the kill");
  // Every surviving row is either the desired row or the previous sync's row. No partial third state is allowed.
  const key = (row: Row) => JSON.stringify(contentOf(row));
  const desired = new Set(desiredDocs(home).map((d) => key(d as unknown as Row)));
  const old = new Set(beforeKill.docs.map(key));
  const finishedByKilled = left.docs.filter((row) => desired.has(key(row)) && !old.has(key(row)));
  assert.equal(finishedByKilled.length, 4, "the killed sync committed its one batch of four documents");
  for (const row of left.docs) {
    assert.ok(desired.has(key(row)) || old.has(key(row)), `${row.doc_id} is either new or as before`);
  }

  const next = store.syncIndex() as Record<string, number>;
  assert.equal(
    (next.added ?? 0) + (next.replaced ?? 0),
    0,
    `the next sync finds every document done: ${JSON.stringify(next)}`,
  );
  assert.equal(next.removed, 0);
  assert.equal(next.failed, 0);
  const finished = assertIndexMatchesState(home, "after the next sync");
  assert.deepEqual(syncSnapshot(finished, "done"), c1);

  // Rebuild from a deleted index and compare content with the recovered result.
  store.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${indexPath(home)}${suffix}`, { force: true });
  const fresh = open(t, home);
  assert.deepEqual(fresh.syncIndex(), { added: 6, replaced: 0, removed: 0, failed: 0 });
  assert.deepEqual(comparable(readIndex(home)), comparable(finished));
});

// Revision changes

// Four revisions are compared value by value (the recorded Unicode version is not, as a test below shows). An index
// older in any of them (tokenizer, chunker, reducer or view) is cleared: all document, chunk, and FTS rows go, build_id changes,
// sync cursors reset to -1, the current revisions are recorded, and it resyncs. An orphan FTS row distinguishes clearing from normal sync, which leaves it
// alone. An index newer in any of them is refused with StoreTooNew, even for a manual rebuild, and left as it is.
test("an index older in any revision is rebuilt and one newer in any is refused", (t) => {
  const { dir, home, store } = setup(t);
  ingestText(store, dir, "p", "# P\n\npomelo\n");
  ingestText(store, dir, "q", "# Q\n\nquince\n");
  assert.deepEqual(store.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 });
  const orphan = () => {
    const db = new DatabaseSync(indexPath(home), { timeout: 5000 });
    try {
      // Use exec because run() converts last_insert_rowid to a JavaScript number, and FTS5 shadow-table writes can exceed 2^53.
      db.exec(
        "INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (1000000, 'orphanterm', '', '', '')",
      );
    } finally {
      db.close();
    }
  };
  const orphanPresent = () => readIndex(home).ftsRowids.includes(1000000);

  // With unchanged revisions, a normal sync leaves the orphan row alone.
  let previous = readIndex(home);
  orphan();
  ingestText(store, dir, "r", "# R\n\nraisin\n");
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.equal(orphanPresent(), true, "an ordinary sync leaves the orphan alone");
  assert.equal(readIndex(home).sync?.build_id, previous.sync?.build_id);
  previous = readIndex(home);

  const changes: [keyof IndexRevs, string][] = [
    ["tokenizerRev", "tokenizer_rev"],
    ["chunkerRev", "chunker_rev"],
    ["reducers", "reducers"],
    ["viewRev", "view_rev"],
  ];
  const original = observersFor(t).index.revs;
  t.after(() => {
    observersFor(t).index.revs = original;
  });
  const bumped: (keyof IndexRevs)[] = [];
  let expectedMeta = codeRevs(home);
  for (const [field, column] of changes) {
    // Report one more revision as newer than the index's; the ones bumped before stay bumped, so this is the only
    // value in which the index is older.
    bumped.push(field);
    const fields = [...bumped];
    observersFor(t).index.revs = (revs) => {
      const next = { ...revs };
      for (const name of fields) next[name] = nextRev(name, revs[name]);
      return next;
    };
    expectedMeta = { ...expectedMeta, [column]: nextRev(field, String(codeRevs(home)[column])) };
    assert.equal(orphanPresent(), true, `${field}: the orphan is there before`);
    assert.deepEqual(store.syncIndex(), { added: 3, replaced: 0, removed: 0, failed: 0 }, `${field}: rebuilt`);
    const rebuilt = readIndex(home);
    assert.deepEqual(rebuilt.meta, expectedMeta, `${field}: index_meta holds the new values`);
    assert.notEqual(rebuilt.sync?.build_id, previous.sync?.build_id, `${field}: a new build_id`);
    assert.match(String(rebuilt.sync?.build_id), /^[0-9a-f]{16}$/);
    assert.equal(orphanPresent(), false, `${field}: the wipe removed the orphan`);
    assertIndexMatchesState(home, `${field}: rebuilt`);
    assert.deepEqual(comparable(rebuilt).docs, comparable(previous).docs, `${field}: the same documents again`);
    assert.deepEqual(store.syncIndex(), { upToDate: true }, `${field}: the new values stick`);
    previous = rebuilt;
    orphan();
  }
  // Back at the real revisions the code is older than the index in all four: nothing rebuilds downward.
  observersFor(t).index.revs = original;
  const refused = { file: "index.db", found: nextRev("tokenizerRev", TOKENIZER_REV), supported: TOKENIZER_REV };
  assert.deepEqual(throwsStoreError(() => store.syncIndex(), "StoreTooNew").details, refused);
  assert.deepEqual(throwsStoreError(() => store.syncIndex({ rebuild: true }), "StoreTooNew").details, refused);
  assert.deepEqual(readIndex(home).meta, expectedMeta);
  assert.equal(orphanPresent(), true, "a newer index is not wiped");
});

// An index written by code that predates the index view has the other four rows but no view_rev. readIndexMeta then
// reports incomplete metadata, so the first sync rebuilds through the ordinary revision path; with the row present,
// the same sync is up to date and commits nothing.
test("an index without the view_rev row is rebuilt and one with it is not", (t) => {
  const { dir, home, store } = setup(t);
  ingestText(store, dir, "p", "# P\n\npomelo\n");
  ingestText(store, dir, "q", "# Q\n\nquince\n");
  assert.deepEqual(store.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 });
  const built = readIndex(home);
  assert.deepEqual(built.meta, codeRevs(home));

  const probe = dataVersionProbe(indexPath(home));
  try {
    const before = probe.read();
    assert.deepEqual(store.syncIndex(), { upToDate: true });
    assert.equal(probe.read(), before, "an index with view_rev is kept as it is");
  } finally {
    probe.close();
  }
  assert.deepEqual(readIndex(home), built);

  const db = new DatabaseSync(indexPath(home), { timeout: 5000 });
  try {
    db.exec("DELETE FROM index_meta WHERE key = 'view_rev'");
  } finally {
    db.close();
  }
  const { view_rev: _view, ...olderMeta } = codeRevs(home);
  assert.deepEqual(readIndex(home).meta, olderMeta);
  assert.deepEqual(store.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 });
  const rebuilt = readIndex(home);
  assert.deepEqual(rebuilt.meta, codeRevs(home));
  assert.notEqual(rebuilt.sync?.build_id, built.sync?.build_id, "the rebuild has a new build_id");
  assert.deepEqual(comparable(rebuilt).docs, comparable(built).docs);
  assertIndexMatchesState(home, "rebuilt without view_rev");
  assert.deepEqual(store.syncIndex(), { upToDate: true });
});

// The Unicode version of the Node that built the index is recorded, not compared: a process on a Node with another
// Unicode version, higher or lower, neither refuses the index nor rebuilds it, searches it as it is and reports both
// values in indexStatus. A rebuild for another reason records the running Node's value.
test("an index built on a Node with another Unicode version is used as it is", (t) => {
  const { dir, home, store } = setup(t);
  const doc = ingestText(store, dir, "u", "# U\n\nunicodeword\n").docId;
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
  const built = readIndex(home);
  const recorded = String(process.versions.unicode);
  assert.equal(built.meta.unicode, recorded);

  const original = observersFor(t).index.revs;
  t.after(() => {
    observersFor(t).index.revs = original;
  });
  for (const running of [nextRev("unicode", recorded), "1.0"]) {
    observersFor(t).index.revs = (revs) => ({ ...revs, unicode: running });
    assert.deepEqual(store.syncIndex(), { upToDate: true }, `${running}: not rebuilt`);
    const found = store.search({ scopes: [SCOPE], maxTier: "open", queries: ["unicodeword"] });
    assert.deepEqual(
      found.hits.map((hit) => hit.docId),
      [doc],
      `${running}: searched`,
    );
    assert.equal(found.stale, false, `${running}: not stale`);
    assert.deepEqual(readIndex(home), built, `${running}: the index is untouched`);
    const status = store.indexStatus();
    assert.equal(status.present && status.revs.unicode, recorded, `${running}: the recorded value`);
    assert.equal(status.present && status.nodeUnicode, running, `${running}: the running value`);
  }

  observersFor(t).index.revs = (revs) => ({
    ...revs,
    unicode: "1.0",
    tokenizerRev: nextRev("tokenizerRev", revs.tokenizerRev),
  });
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 }, "a newer tokenizer rebuilds");
  assert.equal(readIndex(home).meta.unicode, "1.0", "the rebuild records the running value");
});

// ---------------------------------------------------------------------------
// 6. failed
// ---------------------------------------------------------------------------

// Missing or corrupt text blobs and invalid outlines give failed rows with no chunks and an error code. Other documents still sync.
// indexStatus lists failures. Identical content is not retried, even if a blob is repaired; a new version is processed.
test("a document whose blob cannot be read is marked failed and does not stop the others", (t) => {
  const { dir, home, store } = setup(t);
  const good = ingestText(store, dir, "good", "# Good\n\ngoodword here\n").docId;
  const missing = putDoc(store, "missing");
  const missingVersion = craftVersion(store, missing, "missingword body\n");
  const corrupt = putDoc(store, "corrupt");
  const corruptVersion = craftVersion(store, corrupt, "corruptword body\n");
  const badOutline = putDoc(store, "outline");
  craftVersion(store, badOutline, "outlineword body\n", { outlineText: "not an outline" });
  // Delete one blob and corrupt another after granting write permission.
  const missingFile = blobFile(home, missingVersion.textHash);
  rmSync(missingFile);
  const corruptFile = blobFile(home, corruptVersion.textHash);
  chmodSync(corruptFile, 0o600);
  writeFileSync(corruptFile, "tampered bytes\n");

  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 3 });
  const dump = assertIndexMatchesState(home, "three failed documents");
  const notes = Object.fromEntries(dump.docs.map((d) => [String(d.doc_id), [d.status, d.note, d.chunks]]));
  assert.equal(notes[good]?.[0], "indexed");
  assert.deepEqual(notes[missing], ["failed", "MissingBlob", 0]);
  assert.deepEqual(notes[corrupt], ["failed", "CorruptBlob", 0]);
  assert.deepEqual(notes[badOutline], ["failed", "InvalidEvent", 0]);
  assert.deepEqual(matchDocs(home, "goodword"), [good]);

  const status = store.indexStatus();
  assert.ok(status.present);
  assert.equal(status.failedTotal, 3);
  assert.deepEqual(
    status.failed,
    dump.docs
      .filter((d) => d.status === "failed")
      .map((d) => ({ scope: String(d.scope), docId: String(d.doc_id), note: String(d.note) })),
  );

  // Repair both blobs and add an unrelated document. Only the new document is processed because the failed content values are unchanged.
  store.blobs.put(new TextEncoder().encode("missingword body\n"));
  chmodSync(corruptFile, 0o600);
  rmSync(corruptFile);
  store.blobs.put(new TextEncoder().encode("corruptword body\n"));
  const touched: string[] = [];
  setHook(t, "afterDocument", (key) => {
    touched.push(key.docId);
  });
  const extra = ingestText(store, dir, "extra", "# Extra\n\nextraword\n").docId;
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.deepEqual(touched, [extra], "only the new document got a transaction");
  const after = readIndex(home);
  for (const doc of [missing, corrupt, badOutline]) {
    assert.equal(after.docs.find((d) => d.doc_id === doc)?.status, "failed", `${doc} was not retried`);
  }

  // A replacement version triggers processing.
  craftVersion(store, missing, "missingword second body\n");
  assert.deepEqual(store.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
  const fixed = assertIndexMatchesState(home, "a new version of a failed document");
  assert.equal(fixed.docs.find((d) => d.doc_id === missing)?.status, "indexed");
  assert.deepEqual(matchDocs(home, "second"), [missing]);
});

// ---------------------------------------------------------------------------
// 7. rebuildDerived
// ---------------------------------------------------------------------------

// removeDerived and rebuildDerived move index.db and state.db together. Invalid SQLite bytes or identity give Corrupt with details.file=index.db.
// Rebuild repairs it. Closing or yielding closes the index connection too, so no database remains open after the shared lock is released.
test("rebuildDerived removes the index together with the state", (t) => {
  const { dir, home, store } = setup(t);
  ingestText(store, dir, "a", "# A\n\napplewood\n");
  ingestText(store, dir, "b", "# B\n\nbirchwood\n");
  store.syncIndex();
  const built = assertIndexMatchesState(home, "before");
  assert.ok(existsSync(`${indexPath(home)}-wal`), "the handle holds index.db open");

  // The request check closes all connections, including index.db, before yielding the shared lock.
  const request = writeRequest(home);
  throwsStoreError(() => store.indexStatus(), "MaintenanceInProgress");
  assert.equal(existsSync(`${indexPath(home)}-wal`), false, "the index connection was closed on yield");
  assert.equal(exclusiveAvailable(home), true);
  rmSync(request);

  rebuildDerived({ home });
  assert.deepEqual(readdirSync(join(home, "derived")), [], "derived/ is empty: state.db and index.db are gone");
  const reopened = open(t, home);
  assert.deepEqual(reopened.indexStatus(), { present: false });
  assert.deepEqual(reopened.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 });
  assert.deepEqual(comparable(assertIndexMatchesState(home, "after rebuildDerived")), comparable(built));
  reopened.close();

  // Invalid database bytes and mismatched identity both report Corrupt for index.db; rebuildDerived repairs either.
  for (const [label, damage] of [
    [
      "not a database",
      () => {
        for (const suffix of ["-wal", "-shm"]) rmSync(`${indexPath(home)}${suffix}`, { force: true });
        writeFileSync(indexPath(home), "this is not an sqlite database, just text that is long enough".repeat(80));
      },
    ],
    [
      "wrong identity",
      () => {
        for (const suffix of ["", "-wal", "-shm"]) rmSync(`${indexPath(home)}${suffix}`, { force: true });
        const db = new DatabaseSync(indexPath(home));
        db.exec("CREATE TABLE other(x INTEGER) STRICT; PRAGMA application_id = 42; PRAGMA user_version = 1;");
        db.close();
      },
    ],
  ] as const) {
    damage();
    const broken = open(t, home);
    throwsStoreError(() => broken.syncIndex(), "Corrupt", { file: "index.db" });
    throwsStoreError(() => broken.indexStatus(), "Corrupt", { file: "index.db" });
    broken.close();
    rebuildDerived({ home });
    const repaired = open(t, home);
    assert.deepEqual(repaired.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 }, label);
    assertIndexMatchesState(home, `repaired after ${label}`);
    repaired.close();
  }
});

// Rebuild identity (build_id)

// Do not mix work across builds. If b clears the index and registers the same cursor under a new build_id, a must stop without writing B or advancing done.
// Checking only high would allow old tokenization into a new build and falsely mark it complete.
// Cover revision changes, manual rebuilds with unchanged revisions, and a rebuild before the old sync's final publication.
test("a syncer that registered before the index was wiped stops, at the same cursor too", async (t) => {
  /** Record registrations in order: a first, then b after clearing. Reset before each subtest. */
  const registrations: { buildId: string; high: IndexSnapshot }[] = [];
  /** Ingest three documents without indexing and open handles a and b. */
  const fresh = (t: TestContext) => {
    const dir = tempDir(t);
    const home = newStore(dir);
    const a = open(t, home);
    const b = open(t, home);
    for (const name of ["m1", "m2", "m3"]) ingestText(a, dir, name, `# ${name}\n\nbody ${name}word\n`);
    catchUp(a);
    return { home, a, b };
  };
  /** Simulate b dying just after registration by throwing in afterRegister when dying is set. */
  const dyingAfterRegister = (t: TestContext) => {
    const flag = { dying: false };
    setHook(t, "afterRegister", (registration) => {
      registrations.push(registration);
      if (flag.dying) throw new SimulatedDeath("the rebuilding sync dies after registering");
    });
    return flag;
  };
  const nextRevs = (revs: IndexRevs): IndexRevs => ({
    ...revs,
    tokenizerRev: nextRev("tokenizerRev", revs.tokenizerRev),
  });

  await t.test("a sync under new revisions wipes and dies at the same cursor", (t) => {
    registrations.length = 0;
    const s = fresh(t);
    const flag = dyingAfterRegister(t);
    const original = observersFor(t).index.revs;
    t.after(() => {
      observersFor(t).index.revs = original;
    });
    let inner = false;
    let olderDocs = 0;
    let afterWipe: IndexDump | undefined;
    setHook(t, "afterDocument", () => {
      if (inner) return;
      olderDocs++;
      inner = true;
      observersFor(t).index.revs = nextRevs;
      flag.dying = true;
      assert.equal(
        dies(() => s.b.syncIndex()),
        true,
      );
      flag.dying = false;
      afterWipe = readIndex(s.home);
    });
    assert.deepEqual(s.a.syncIndex(PER_DOCUMENT), { superseded: true });
    assert.equal(olderDocs, 1, "the older sync finished one document, then stopped");
    const [older, wiper] = registrations;
    assert.ok(older !== undefined && wiper !== undefined && afterWipe !== undefined);
    assert.deepEqual(wiper.high, older.high, "both registered the same cursor");
    assert.notEqual(wiper.buildId, older.buildId, "the wipe changed build_id");
    const left = readIndex(s.home);
    assert.deepEqual(left, afterWipe, "the older sync wrote nothing after the wipe");
    assert.deepEqual(left.docs, [], "neither document A nor B is in the wiped index");
    assert.deepEqual(syncSnapshot(left, "done"), { seq: -1 }, "done was not set");
    assert.deepEqual(syncSnapshot(left, "high"), older.high);
    assert.equal(left.meta.tokenizer_rev, nextRev("tokenizerRev", TOKENIZER_REV));
    // A subsequent sync under the new revision completes the index.
    assert.deepEqual(s.a.syncIndex(), { added: 3, replaced: 0, removed: 0, failed: 0 });
    const done = assertIndexMatchesState(s.home, "after the next sync");
    assert.equal(done.meta.tokenizer_rev, nextRev("tokenizerRev", TOKENIZER_REV));
    assert.deepEqual(syncSnapshot(done, "done"), stateCursor(s.home));
  });

  await t.test("a manual rebuild wipes the index under a running sync", (t) => {
    registrations.length = 0;
    const s = fresh(t);
    const flag = dyingAfterRegister(t);
    let inner = false;
    setHook(t, "afterDocument", () => {
      if (inner) return;
      inner = true;
      // Explicit rebuild clears and changes build_id even with the same cursor and revisions. Simulate death in afterRegister.
      flag.dying = true;
      assert.equal(
        dies(() => s.b.syncIndex({ rebuild: true })),
        true,
      );
      flag.dying = false;
    });
    assert.deepEqual(s.a.syncIndex(PER_DOCUMENT), { superseded: true });
    const left = readIndex(s.home);
    assert.deepEqual(left.docs, []);
    assert.deepEqual(syncSnapshot(left, "done"), { seq: -1 });
    assert.deepEqual(left.meta, codeRevs(s.home));
    assert.deepEqual(s.a.syncIndex(), { added: 3, replaced: 0, removed: 0, failed: 0 });
    assertIndexMatchesState(s.home, "after the next sync");
  });

  await t.test("a wipe between the last document and the finish stops the finish", (t) => {
    registrations.length = 0;
    const s = fresh(t);
    const flag = dyingAfterRegister(t);
    const original = observersFor(t).index.revs;
    t.after(() => {
      observersFor(t).index.revs = original;
    });
    let inner = false;
    let olderDocs = 0;
    setHook(t, "afterDocument", () => {
      if (!inner) olderDocs++;
    });
    setHook(t, "beforeFinish", () => {
      if (inner) return;
      inner = true;
      observersFor(t).index.revs = nextRevs;
      flag.dying = true;
      assert.equal(
        dies(() => s.b.syncIndex()),
        true,
      );
      flag.dying = false;
    });
    assert.deepEqual(s.a.syncIndex(), { superseded: true });
    assert.equal(olderDocs, 3, "the older sync wrote all three documents before the wipe");
    const left = readIndex(s.home);
    assert.deepEqual(left.docs, []);
    assert.deepEqual(syncSnapshot(left, "done"), { seq: -1 }, "the finish did not set done");
    assert.deepEqual(s.a.syncIndex(), { added: 3, replaced: 0, removed: 0, failed: 0 });
    assertIndexMatchesState(s.home, "after the next sync");
  });
});

// Same version ID with different blobs

// Content identity includes both blob hashes. A second doc.version with the version ID of the first and other blobs
// leaves the first in the state and the index.
test("a second version with the same number and other blobs leaves the first indexed", (t) => {
  const { home, store } = setup(t);
  const doc = putDoc(store, "twin", "open", "Twin");
  const first = craftVersion(store, doc, "oldword alpha body\n");
  const second = craftVersion(store, doc, "newword beta body text\n", { version: first.version });
  assert.equal(second.version, first.version);
  assert.notEqual(second.textHash, first.textHash);
  assert.notEqual(second.outlineHash, first.outlineHash);
  catchUp(store);
  assert.deepEqual(
    desiredDocs(home).map((d) => d.text_hash),
    [first.textHash],
    "the state holds the version applied first",
  );
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.deepEqual(matchDocs(home, "oldword"), [doc]);
});

// Outline and text mismatch

// Valid blob hashes and a parseable outline do not guarantee that the outline fits the text.
// A start or end inside a UTF-8 character, or a mismatched byte count, fails chunkDocument with InvalidEvent.
// Only that document gets a failed row with no chunks.
test("an outline that does not fit its text marks the document failed", (t) => {
  const { dir, home, store } = setup(t);
  const good = ingestText(store, dir, "good", "# Good\n\nfitword\n").docId;
  const text = "éclair middle of a character\n";
  const bytes = new TextEncoder().encode(text).byteLength;
  const outlineOf = (sections: { start: number; end: number }[], total = bytes) =>
    serializeOutline({ format: 1, bytes: total, sections: sections.map((s) => ({ level: 1, title: "x", ...s })) });
  const cases: [string, string][] = [
    ["start", outlineOf([{ start: 1, end: bytes }])],
    ["end", outlineOf([{ start: 0, end: 1 }])],
    ["bytes", outlineOf([], bytes + 5)],
  ];
  const failed: string[] = [];
  for (const [name, outlineText] of cases) {
    const doc = putDoc(store, `misfit-${name}`);
    const version = craftVersion(store, doc, text, { outlineText });
    // The blob files contain the exact bytes written, so both hashes are correct.
    assert.ok(existsSync(blobFile(home, version.textHash)) && existsSync(blobFile(home, version.outlineHash)));
    failed.push(doc);
  }
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 3 });
  const dump = assertIndexMatchesState(home, "misfit outlines");
  for (const doc of failed) {
    const row = dump.docs.find((d) => d.doc_id === doc);
    assert.deepEqual([row?.status, row?.note, row?.chunks], ["failed", "InvalidEvent", 0], doc);
  }
  assert.deepEqual(matchDocs(home, "fitword"), [good]);
  assert.deepEqual(matchDocs(home, "middle"), [], "no misfit document has chunks");
});

// Kind-only updates

// Changing only doc_kind updates docs without rechunking or affecting any of the four counts.
// Use an impossible chunk section as a sentinel because deleting and reinserting chunks can reuse a chunk_id.
test("a change of document kind alone updates the row without re-chunking", (t) => {
  const { dir, home, store } = setup(t);
  const body = "# Kind\n\nquince marmalade\n\n## Part\n\nmore text\n";
  const doc = ingestText(store, dir, "k", body, { docKind: "note" }).docId;
  ingestText(store, dir, "other", "# Other\n\nunrelated\n");
  store.syncIndex();
  const tamper = new DatabaseSync(indexPath(home), { timeout: 5000 });
  tamper.prepare("UPDATE chunks SET section = 4242 WHERE doc_id = ? AND ordinal = 0").run(doc);
  tamper.close();
  const before = readIndex(home);

  assert.equal(ingestText(store, dir, "k", body, { docKind: "paper" }).status, "updated");
  assert.deepEqual(store.syncIndex(), ZERO, "a kind change is not counted");
  const after = readIndex(home);
  const rowBefore = before.docs.find((d) => d.doc_id === doc);
  const rowAfter = after.docs.find((d) => d.doc_id === doc);
  assert.equal(rowBefore?.doc_kind, "note");
  assert.deepEqual(rowAfter, { ...rowBefore, doc_kind: "paper" });
  assert.deepEqual(after.chunks, before.chunks, "the chunks (and the tampered section) are untouched");
  assert.deepEqual(after.ftsRowids, before.ftsRowids);
  assert.deepEqual(desiredDocs(home).find((d) => d.doc_id === doc)?.doc_kind, "paper");

  // A true content change rechunks and overwrites the sentinel.
  ingestText(store, dir, "k", `${body}\nappendix\n`, { docKind: "paper" });
  assert.deepEqual(store.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
  assertIndexMatchesState(home, "after a content change");
});

// index.db orders documents by (scope, label, id) and keeps each document's label: two stores that ingest the same
// files in different orders, with different random ids, give every chunk the same id; a move changes the label and
// with it the file name in every chunk's heading text, so that document's chunks are built again.
test("documents are indexed in label order, and a new label rebuilds their chunks", (t) => {
  const build = (names: string[]) => {
    const { dir, home, store } = setup(t);
    for (const name of names) ingestText(store, dir, name, `# Title ${name}\n\nshared words\n`);
    store.syncIndex();
    const dump = assertIndexMatchesState(home);
    const labels = new Map(dump.docs.map((d) => [d.doc_id, d.source]));
    const chunks = dump.chunks
      .map((c) => [labels.get(c.doc_id), c.ordinal, Number(c.chunk_id)] as const)
      .sort((x, y) => x[2] - y[2]);
    return { dir, home, store, chunks };
  };
  const names = ["delta", "alpha", "echo", "charlie", "bravo"];
  const first = build(names);
  assert.deepEqual(build([...names].reverse()).chunks, first.chunks);
  assert.deepEqual(
    first.chunks.map(([label]) => label),
    names.map((name) => `notes/${name}.md`).sort(),
  );

  const { dir, home, store } = first;
  const moved = join(dir, "notes", "omega.md");
  renameSync(join(dir, "notes", "alpha.md"), moved);
  const doc = store.ingestFile({ scope: SCOPE, tier: "open", path: moved }, { homeDir: dir });
  assert.equal(doc.status, "moved");
  assert.deepEqual(matchDocs(home, "omega"), []);
  assert.deepEqual(store.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
  assert.equal(
    assertIndexMatchesState(home, "after the move").docs.find((d) => d.doc_id === doc.docId)?.source,
    "notes/omega.md",
  );
  assert.deepEqual(matchDocs(home, "omega"), [doc.docId]);
});

// Read-only index status

// indexStatus returns present: false for missing or empty index.db without creating or initializing it.
// Handles that never search do not touch the file. Once built, compare all status fields with an independent read, including ordered failures capped at 100.
test("indexStatus reports an absent index and creates nothing", (t) => {
  const { dir, home, store } = setup(t);
  const derived = join(home, "derived");
  ingestText(store, dir, "s", "# S\n\nsapodilla\n");
  catchUp(store);
  const listing = readdirSync(derived).sort();
  assert.equal(listing.includes("index.db"), false, "a handle that never searches never opens index.db");

  assert.deepEqual(store.indexStatus(), { present: false });
  assert.deepEqual(readdirSync(derived).sort(), listing, "indexStatus created nothing");

  // An existing empty database also reports present: false and remains empty.
  writeFileSync(indexPath(home), "", { mode: 0o600 });
  assert.deepEqual(store.indexStatus(), { present: false });
  assert.equal(statSync(indexPath(home)).size, 0);
  assert.deepEqual(readdirSync(derived).sort(), [...listing, "index.db"].sort());

  // syncIndex initializes the empty database.
  const failedDocs: string[] = [];
  for (let i = 0; i < 101; i++) {
    const doc = putDoc(store, `broken-${String(i).padStart(3, "0")}`);
    craftVersion(store, doc, `broken ${i}\n`, { outlineText: "{}" });
    failedDocs.push(doc);
  }
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 101 });
  const dump = assertIndexMatchesState(home, "built");
  const status = store.indexStatus();
  const failedRows = dump.docs.filter((d) => d.status === "failed");
  assert.equal(failedRows.length, 101);
  const expected = {
    present: true,
    docs: dump.docs.length,
    chunks: dump.chunks.length,
    failed: failedRows
      .slice(0, 100)
      .map((d) => ({ scope: String(d.scope), docId: String(d.doc_id), note: "InvalidEvent" })),
    failedTotal: 101,
    buildId: String(dump.sync?.build_id),
    high: stateCursor(home),
    done: stateCursor(home),
    revs: {
      tokenizerRev: TOKENIZER_REV,
      chunkerRev: CHUNKER_REV,
      unicode: String(process.versions.unicode),
      reducers: reducersVersion(REDUCERS),
      viewRev: INDEX_VIEW_REV,
    },
    nodeUnicode: String(process.versions.unicode),
  };
  assert.deepEqual(status, expected);
  assert.ok(dump.chunks.length > 0);
  // A fresh handle reports the same status through its read-only path without changing anything.
  const other = open(t, home);
  const before = readIndex(home);
  assert.deepEqual(other.indexStatus(), expected);
  assert.deepEqual(readIndex(home), before);
});

// Search rebuilds a missing index

// Remove index.db and sidecars while closed. The next search catches up and rebuilds without a background service.
// The original documents are searchable with stale=false. Index content is identical; only its new build_id differs.
test("a deleted index is rebuilt by the next search", (t) => {
  const { dir, home, store } = setup(t);
  const doc = ingestText(store, dir, "rebuild-search", "# Rebuild\n\nrebuildword\n");
  store.syncIndex();
  const before = assertIndexMatchesState(home, "before the deletion");
  store.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${indexPath(home)}${suffix}`, { force: true });
  assert.equal(existsSync(indexPath(home)), false);

  const reopened = open(t, home);
  const result = reopened.search({ scopes: [SCOPE], maxTier: "open", queries: ["rebuildword"] });
  assert.deepEqual(
    result.hits.map((h) => [h.docId, h.version]),
    [[doc.docId, doc.version]],
  );
  assert.equal(result.stale, false);
  assert.equal(result.dropped, 0);
  const after = assertIndexMatchesState(home, "rebuilt by search");
  assert.deepEqual(comparable(after), comparable(before));
  assert.notEqual(after.sync?.build_id, before.sync?.build_id);
  assert.deepEqual(syncSnapshot(after, "done"), stateCursor(home));
});

// ---------------------------------------------------------------------------
// 14. syncIndex({ rebuild: true })
// ---------------------------------------------------------------------------

// Validate syncIndex options before any reads or writes. Omitted options, an omitted rebuild field, or undefined rebuild are allowed.
// A supplied rebuild must be boolean and is the only accepted field; invalid input reports InvalidEvent with no effects.
// Explicit rebuild clears even a caught-up index, changes build_id, and re-adds every document with identical content.
// An earlier sync that resumes after another handle rebuilds sees the changed build_id, returns superseded, and leaves the new index untouched.
test("syncIndex with rebuild wipes the index even when its revisions match", (t) => {
  const { dir, home, store } = setup(t);
  const bad: unknown[] = [
    null,
    false,
    0,
    "rebuild",
    [],
    [true],
    { rebuild: 1 },
    { rebuild: null },
    { rebuild: "true" },
    { extra: true },
    { rebuild: true, scope: SCOPE },
  ];
  const refuseAll = () => {
    for (const options of bad) {
      throwsStoreError(() => store.syncIndex(options as { rebuild?: boolean }), "InvalidEvent");
    }
  };
  refuseAll();
  assert.equal(existsSync(indexPath(home)), false, "a refused call creates no index.db");

  ingestText(store, dir, "same-a", "# Same A\n\nunchangedword alpha\n");
  ingestText(store, dir, "same-b", "# Same B\n\nunchangedword beta\n");
  ingestText(store, dir, "same-c", "# Same C\n\nunchangedword gamma\n");
  assert.deepEqual(store.syncIndex(), { added: 3, replaced: 0, removed: 0, failed: 0 });
  const before = assertIndexMatchesState(home, "first build");
  assert.deepEqual(store.syncIndex({}), { upToDate: true });
  assert.deepEqual(store.syncIndex({ rebuild: false }), { upToDate: true });
  // Treat rebuild: undefined as omitted at runtime even though exactOptionalPropertyTypes disallows it.
  assert.deepEqual(store.syncIndex({ rebuild: undefined } as unknown as { rebuild?: boolean }), { upToDate: true });
  assert.deepEqual(readIndex(home), before, "rebuild: false changes nothing");
  refuseAll();
  assert.deepEqual(readIndex(home), before, "a refused call changes nothing");

  assert.deepEqual(store.syncIndex({ rebuild: true }), { added: 3, replaced: 0, removed: 0, failed: 0 });
  const rebuilt = assertIndexMatchesState(home, "rebuilt");
  assert.notEqual(rebuilt.sync?.build_id, before.sync?.build_id);
  assert.deepEqual(comparable(rebuilt), comparable(before));
  assert.deepEqual(syncSnapshot(rebuilt, "done"), syncSnapshot(before, "done"), "the same cursor, rebuilt anyway");

  // The running sync stops after the other handle rebuilds the index.
  ingestText(store, dir, "same-d", "# Same D\n\nunchangedword delta\n");
  const other = open(t, home);
  let inner = false;
  let olderDocs = 0;
  let wiped: unknown;
  setHook(t, "afterDocument", () => {
    if (inner) return;
    inner = true;
    olderDocs++;
    wiped = other.syncIndex({ rebuild: true });
  });
  assert.deepEqual(store.syncIndex(PER_DOCUMENT), { superseded: true });
  assert.equal(olderDocs, 1, "the running sync did one document before the rebuild");
  assert.deepEqual(wiped, { added: 4, replaced: 0, removed: 0, failed: 0 });
  const left = assertIndexMatchesState(home, "after the rebuild under a running sync");
  assert.notEqual(left.sync?.build_id, rebuilt.sync?.build_id);
  assert.deepEqual(syncSnapshot(left, "done"), stateCursor(home));
  assert.deepEqual(store.syncIndex(), { upToDate: true });
});

// Index only the first 200 bytes of each heading. Without a cap, a long ancestor heading is tokenized and stored for every descendant chunk,
// which can exhaust memory. Use a roughly 75 KB heading with 13,000 distinct words and 300 subheadings.
// Count heading tokens with fts5vocab to distinguish tens of words per chunk from thousands.
test("a heading is indexed up to a fixed length however many sections sit under it", (t) => {
  const { dir, home, store } = setup(t);
  const title = Array.from({ length: 13_000 }, (_, i) => `h${i}`).join(" ");
  const sections = 300;
  const body = Array.from({ length: sections }, (_, i) => `## s${i}\n\nbody${i}\n\n`).join("");
  ingestText(store, dir, "big-heading", `# ${title}\n\n${body}`, { title: "Big" });
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });

  const db = new DatabaseSync(indexPath(home), { readOnly: true });
  try {
    // The temporary fts5vocab table reads chunk_fts without writing to index.db.
    db.exec("CREATE VIRTUAL TABLE temp.heading_vocab USING fts5vocab(main, chunk_fts, col)");
    const count = (sql: string, ...params: string[]): number => Number(db.prepare(sql).get(...params)?.n ?? 0);
    const chunks = count("SELECT count(*) AS n FROM chunks");
    assert.ok(chunks >= sections, `expected at least one chunk per section, got ${chunks}`);
    const headingTokens = count("SELECT sum(cnt) AS n FROM temp.heading_vocab WHERE col = 'h_terms'");
    // Each indexed heading contains the document title, the capped ancestor, and any subheading, together under 60 words.
    assert.ok(
      headingTokens <= chunks * 60,
      `${headingTokens} heading tokens over ${chunks} chunks: the long heading was stored in full with every chunk`,
    );
    const inHeading = (word: string): number =>
      count("SELECT count(*) AS n FROM chunk_fts WHERE chunk_fts MATCH ?", `{h_terms} : "${word}"`);
    // Early ancestor terms appear in each chunk's heading column. Terms after the cap appear only in the body, which still includes the heading line.
    assert.equal(inHeading("h3"), chunks);
    assert.equal(inHeading("h12999"), 0);
    assert.equal(count("SELECT count(*) AS n FROM chunk_fts WHERE chunk_fts MATCH ?", '{terms} : "h12999"'), 1);
  } finally {
    db.close();
  }

  // Cap returned heading paths too, so one search hit cannot carry tens of kilobytes of headings.
  const found = store.search({ scopes: [SCOPE], maxTier: "open", queries: ["body7"] });
  const hit = found.hits.find((h) => h.text.includes("body7"));
  assert.ok(hit !== undefined, "body7 was not found");
  assert.deepEqual(hit.headings, [title.slice(0, 200), "s7"]);
});

// Invalid UTF-8 in extracted text

/** Concatenate UTF-8 strings and raw bytes to embed invalid bytes in otherwise valid text. */
function bytesOf(...parts: (string | readonly number[])[]): Uint8Array {
  const out: number[] = [];
  for (const part of parts) out.push(...(typeof part === "string" ? new TextEncoder().encode(part) : part));
  return new Uint8Array(out);
}

// Store each invalid text directly as a blob so its hash is correct, with a valid outline whose byte count matches.
// Exercise an isolated 0xFF, a truncated three-byte sequence, and an encoded surrogate. Confirm strict decoding rejects all three.
// Only UTF-8 validation should fail: chunkDocument must give InvalidEvent before chunk decoding, not a later NotUtf8.
// Sync adds the two normal documents and marks the three invalid ones failed without chunks. Identical failures are not retried.
// A valid new version replaces an existing failed row and becomes searchable.
test("a text that is not valid UTF-8 marks the document failed", (t) => {
  const { dir, home, store } = setup(t);
  const goodA = ingestText(store, dir, "utf8-good-a", "# Good A\n\ncloudberry jam\n").docId;
  const goodB = ingestText(store, dir, "utf8-good-b", "# Good B\n\nbilberry pie\n").docId;
  const cases: [string, string, Uint8Array][] = [
    ["lone 0xFF", "loneword", bytesOf("loneword ", [0xff], " tail\n")],
    ["truncated E4 B8", "truncword", bytesOf("truncword tail ", [0xe4, 0xb8])],
    ["surrogate ED A0 80", "surrogateword", bytesOf("surrogateword ", [0xed, 0xa0, 0x80], " tail\n")],
  ];
  /** Map each invalid document ID to its case label and unique term. */
  const bad = new Map<string, [string, string]>();
  for (const [name, word, bytes] of cases) {
    assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes), TypeError, `${name} is not UTF-8`);
    const doc = putDoc(store, `not-utf8-${word}`);
    const version = craftVersion(store, doc, bytes);
    // Each blob contains the exact bytes and is named by their SHA-256.
    assert.deepEqual(new Uint8Array(readFileSync(blobFile(home, version.textHash))), bytes, name);
    assert.equal(sha256Hex(bytes), version.textHash, name);
    // The outline is valid and matches the text byte count, with no sections.
    const outline = parseOutline(readFileSync(blobFile(home, version.outlineHash), "utf8"));
    assert.deepEqual([outline.bytes, outline.sections], [bytes.byteLength, []], name);
    bad.set(doc, [name, word]);
  }

  assert.deepEqual(store.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 3 });
  const dump = assertIndexMatchesState(home, "texts that are not valid UTF-8");
  for (const [doc, [name]] of bad) {
    const row = dump.docs.find((d) => d.doc_id === doc);
    assert.deepEqual([row?.status, row?.note, row?.chunks], ["failed", "InvalidEvent", 0], name);
  }
  assert.deepEqual(
    dump.chunks.filter((c) => bad.has(String(c.doc_id))),
    [],
    "no chunk of a text that is not UTF-8",
  );
  for (const doc of [goodA, goodB]) assert.equal(dump.docs.find((d) => d.doc_id === doc)?.status, "indexed");
  assert.deepEqual(matchDocs(home, "cloudberry"), [goodA]);
  assert.deepEqual(matchDocs(home, "bilberry"), [goodB]);

  // indexStatus lists failures by scope and document ID; all share the same scope.
  const status = store.indexStatus();
  assert.ok(status.present);
  assert.equal(status.failedTotal, 3);
  assert.deepEqual(
    status.failed,
    [...bad.keys()].sort().map((docId) => ({ scope: SCOPE, docId, note: "InvalidEvent" })),
  );

  // A repeat is upToDate without document transactions. Adding unrelated content processes only that content, not the unchanged failures.
  const touched: string[] = [];
  setHook(t, "afterDocument", (key) => {
    touched.push(key.docId);
  });
  assert.deepEqual(store.syncIndex(), { upToDate: true });
  assert.deepEqual(touched, [], "an up-to-date sync retries nothing");
  const extra = ingestText(store, dir, "utf8-extra", "# Extra\n\nhuckleberry\n").docId;
  assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.deepEqual(touched, [extra], "only the new document got a transaction");
  assert.deepEqual(readIndex(home).docs.filter((d) => d.status === "failed").length, 3);

  // Failed documents never match their unique terms or shared tail and do not make search throw. Searching all terms finds only valid documents.
  for (const word of [...[...bad.values()].map(([, w]) => w), "tail"]) {
    const result = store.search({ scopes: [SCOPE], maxTier: "sensitive", queries: [word] });
    assert.deepEqual(
      result,
      {
        hits: [],
        stale: false,
        dropped: 0,
        confident: false,
        evidence: {
          intent: "lookup",
          status: "incomplete",
          topic: word,
          chain: [],
          facets: { literal: [], concept: [], decisions: [] },
        },
      },
      `search ${word}`,
    );
  }
  const everything = store.search({
    scopes: [SCOPE],
    maxTier: "sensitive",
    queries: ["loneword", "truncword", "surrogateword", "tail", "cloudberry", "bilberry", "huckleberry"],
    limit: 50,
  });
  assert.deepEqual([...new Set(everything.hits.map((h) => h.docId))].sort(), [goodA, goodB, extra].sort());
  assert.equal(everything.stale, false);

  // A valid replacement for the isolated 0xFF case becomes searchable; the other two remain failed.
  const [fixed] = [...bad].find(([, [, word]]) => word === "loneword") ?? [];
  assert.ok(fixed !== undefined);
  craftVersion(store, fixed, "loneword mended body\n");
  assert.deepEqual(store.syncIndex(), { added: 0, replaced: 1, removed: 0, failed: 0 });
  const after = assertIndexMatchesState(home, "a valid version of a document that was not UTF-8");
  const row = after.docs.find((d) => d.doc_id === fixed);
  assert.deepEqual([row?.status, row?.note, row?.chunks], ["indexed", null, 1]);
  assert.equal(after.docs.filter((d) => d.status === "failed").length, 2);
  const found = store.search({ scopes: [SCOPE], maxTier: "sensitive", queries: ["loneword"] });
  assert.deepEqual(
    found.hits.map((h) => [h.docId, h.text]),
    [[fixed, "loneword mended body\n"]],
  );
  assert.equal(found.stale, false);
});

// Filesystem errors reading blobs

/**
 * Run fn and assert it throws StorageFailed for reading blob hash: the store's storage failure, details { file, sqlite }
 * naming the blob and EACCES, with the filesystem error as its cause. Return the error.
 */
function throwsAccessError(fn: () => unknown, hash: string, label: string): StoreError {
  let caught: unknown;
  assert.throws(fn, (error: unknown) => {
    caught = error;
    return true;
  });
  assert.ok(caught instanceof StoreError, `${label}: a blob that cannot be read is a StoreError: ${caught}`);
  assert.equal(caught.code, "StorageFailed", `${label}: ${caught.message}`);
  assert.equal(caught.details?.sqlite, "EACCES", `${label}: ${JSON.stringify(caught.details)}`);
  assert.ok(String(caught.details?.file).endsWith(hash), `${label}: the error is about the blob ${hash}`);
  assert.equal((caught.cause as NodeJS.ErrnoException | undefined)?.code, "EACCES", `${label}: the cause is kept`);
  return caught;
}

// Invalid content can be marked failed. A blob the file system refuses (StorageFailed) must propagate instead, or unchanged content would never be retried after repair.
// Search suppresses only Busy from syncIndex. Remove all permissions from the middle document's text blob in sync order, skipping as root.
// lstat still finds a regular file, but opening it fails with EACCES. The first document is complete, the second is not written, and the third is unprocessed.
// high is registered and done stays unset. Restoring permissions resumes the same build and adds the two remaining documents.
test("a file-system error while reading a blob is thrown, not recorded as failed", { skip: NO_MODES }, (t) => {
  if (process.getuid?.() === 0) {
    t.skip("running as root: chmod 0o000 does not stop root from reading the blob, so no EACCES can be produced");
    return;
  }
  // Register cleanup before setting up tempDir so permissions are restored before directory removal, even if assertions fail.
  let restore = (): void => {};
  t.after(() => restore());
  const { dir, home, store } = setup(t);
  const words = new Map<string, string>();
  for (const word of ["gooseberry", "mulberry", "boysenberry"]) {
    words.set(ingestText(store, dir, word, `# ${word}\n\n${word} body\n`).docId, word);
  }
  catchUp(store);
  const cursor = stateCursor(home);
  // Sync order is (scope, label, doc_id); all three are in one scope with distinct labels.
  const ordered = desiredDocs(home).sort((a, b) => (a.source < b.source ? -1 : 1));
  assert.equal(ordered.length, 3);
  const [first, middle, last] = ordered;
  assert.ok(first !== undefined && middle !== undefined && last !== undefined);
  // The middle document's text blob is not shared, so the permission change affects only that document.
  const others = [first, last].flatMap((d) => [d.text_hash, d.outline_hash]);
  assert.equal(others.includes(middle.text_hash), false);
  const file = blobFile(home, middle.text_hash);
  const mode = statSync(file).mode & 0o777;
  restore = () => {
    if (existsSync(file)) chmodSync(file, mode);
  };
  chmodSync(file, 0o000);

  throwsAccessError(() => store.syncIndex(), middle.text_hash, "syncIndex");
  const left = readIndex(home);
  assert.deepEqual(
    left.docs.map((d) => [d.doc_id, d.status]),
    [[first.doc_id, "indexed"]],
    "the document before it is in, it has no row at all (not a failed one), the one after it is not reached",
  );
  assert.deepEqual(contentOf(left.docs[0] as Row), contentOf(first));
  assertDocumentsComplete(home, left, "after the EACCES");
  assert.ok(left.chunks.length > 0);
  assert.deepEqual(syncSnapshot(left, "high"), cursor, "high is the snapshot of this sync");
  assert.deepEqual(syncSnapshot(left, "done"), { seq: -1 }, "done did not move");
  const status = store.indexStatus();
  assert.ok(status.present);
  assert.deepEqual([status.failedTotal, status.failed], [0, []]);

  // Search's initial sync propagates the same error without changing index content. Only Busy is suppressed.
  const firstWord = words.get(first.doc_id) ?? "";
  throwsAccessError(
    () => store.search({ scopes: [SCOPE], maxTier: "open", queries: [firstWord] }),
    middle.text_hash,
    "search",
  );
  assert.deepEqual(readIndex(home), left, "the search's sync stopped at the same document");

  // Restore permissions so the next sync processes the remaining two documents.
  restore();
  assert.deepEqual(store.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 });
  const finished = assertIndexMatchesState(home, "after the permission was restored");
  assert.deepEqual(
    finished.docs.map((d) => [d.doc_id, d.status]),
    desiredDocs(home).map((d) => [d.doc_id, "indexed"]),
  );
  assert.deepEqual(syncSnapshot(finished, "done"), cursor);
  assert.equal(finished.sync?.build_id, left.sync?.build_id, "the next sync continued the same build");
  for (const doc of ordered) {
    const found = store.search({ scopes: [SCOPE], maxTier: "open", queries: [words.get(doc.doc_id) ?? ""] });
    assert.deepEqual([...new Set(found.hits.map((h) => h.docId))], [doc.doc_id]);
  }
  assert.deepEqual(store.syncIndex(), { upToDate: true });
});

// Child process crashes around registration and publication

/** Five distinct search terms for the five test documents. */
const KILLED_WORDS = ["jackfruit", "lychee", "mangosteen", "pitaya", "soursop"] as const;

/**
 * Ingest five documents, catch up projection, record the cursor, and close the handle before the child starts.
 * The parent opens a new handle only after the crash, so it cannot be relying on a lock it already held.
 */
function killedSyncSetup(t: TestContext): {
  home: string;
  cursor: IndexSnapshot;
  docs: { docId: string; word: string }[];
} {
  const dir = tempDir(t);
  const home = newStore(dir);
  const store = open(t, home);
  const docs = KILLED_WORDS.map((word) => ({
    docId: ingestText(store, dir, `killed-${word}`, `# ${word}\n\n${word} orchard\n`).docId,
    word,
  }));
  catchUp(store);
  const cursor = stateCursor(home);
  store.close();
  return { home, cursor, docs };
}

/**
 * Run syncIndex in the parent. A Busy error means the dead child left a lock held; report that explicitly and rethrow other errors unchanged.
 */
function syncWithoutBusy(store: Store, label: string): SyncIndexResult {
  try {
    return store.syncIndex();
  } catch (error) {
    if (error instanceof StoreError && error.code === "Busy") {
      assert.fail(`${label}: Busy, so a lock of the killed child was not released: ${error.message}`);
    }
    throw error;
  }
}

/**
 * After recovery, check that the index matches state, high and done match the cursor, and another sync is upToDate.
 * Search each unique term to verify exactly its own document is returned with stale=false.
 */
function assertCompletedAfterKill(
  store: Store,
  s: { home: string; cursor: IndexSnapshot; docs: { docId: string; word: string }[] },
  label: string,
): IndexDump {
  const finished = assertIndexMatchesState(s.home, label);
  assert.equal(finished.docs.length, KILLED_WORDS.length, label);
  assert.deepEqual(syncSnapshot(finished, "done"), s.cursor, `${label}: done is the cursor`);
  assert.deepEqual(syncSnapshot(finished, "high"), s.cursor, `${label}: high is the cursor`);
  assert.deepEqual(stateCursor(s.home), s.cursor, `${label}: nothing new reached the state`);
  assert.deepEqual(store.syncIndex(), { upToDate: true }, `${label}: up to date`);
  for (const { docId, word } of s.docs) {
    const found = store.search({ scopes: [SCOPE], maxTier: "open", queries: [word] });
    assert.deepEqual([...new Set(found.hits.map((h) => h.docId))], [docId], `${label}: search ${word}`);
    assert.equal(found.stale, false, `${label}: search ${word} is not stale`);
  }
  return finished;
}

// SIGKILL a child before registration, after registration, and before final publication. The fixture writes a marker before killing itself at a hook outside transactions.
// The OS must release its database and store locks; check that recovery does not report Busy rather than pinning wall-clock time.
//
// Before registration, index.db was never opened. The next sync creates it and adds all five documents.
// After registration, high is set, done is unset, and content is empty. Retrying the same snapshot keeps the build and adds all five.
// Before publication, all documents are complete but done is unset. Retrying publishes without writing documents or changing chunk IDs or build_id.
// It returns zero changes rather than upToDate because publication was pending. Also have a second child resume the post-registration crash and exit normally.
test("a sync killed before it registers, after it registers, or before it finishes is completed by the next one", async (t) => {
  const all = { added: KILLED_WORDS.length, replaced: 0, removed: 0, failed: 0 };
  for (const point of ["afterStateRead", "afterRegister", "beforeFinish"] as const) {
    await t.test(`killed at ${point}, completed by this process`, async (t) => {
      const s = killedSyncSetup(t);
      const child = startChild(t, "index-sync.ts", [s.home, JSON.stringify({ dieAt: point })], { lifetimeMs: 30_000 });
      const exit = await child.exited;
      assert.deepEqual(exit, SELF_KILLED, `${point}: the child was killed (stderr: ${child.stderr()})`);
      assert.deepEqual(child.lines, [`dying ${point}`], `${point}: the child died at its hook`);

      // Inspect the surviving index through an independent test connection.
      let left: IndexDump | null = null;
      if (point === "afterStateRead") {
        assert.deepEqual(
          readdirSync(join(s.home, "derived")).filter((name) => name.startsWith("index.db")),
          [],
          "afterStateRead: index.db was not even opened",
        );
      } else {
        left = readIndex(s.home);
        assert.match(String(left.sync?.build_id), /^[0-9a-f]{16}$/, `${point}: build_id`);
        assert.deepEqual(left.meta, codeRevs(s.home), `${point}: index_meta`);
        assert.deepEqual(syncSnapshot(left, "high"), s.cursor, `${point}: high is the cursor`);
        assert.deepEqual(syncSnapshot(left, "done"), { seq: -1 }, `${point}: done is not set`);
        if (point === "afterRegister") {
          assert.deepEqual(
            [left.docs, left.chunks, left.ftsRowids],
            [[], [], []],
            "afterRegister: nothing indexed yet",
          );
        } else {
          assertDocumentsComplete(s.home, left, "beforeFinish");
          assert.deepEqual(
            left.docs.map(contentOf),
            desiredDocs(s.home).map(contentOf),
            "beforeFinish: every document",
          );
          assert.ok(left.docs.every((d) => d.status === "indexed"));
        }
      }

      // Resume from a fresh parent handle without Busy.
      const store = open(t, s.home);
      const result = syncWithoutBusy(store, point);
      assert.deepEqual(result, point === "beforeFinish" ? ZERO : all, `${point}: the next sync`);
      const finished = assertCompletedAfterKill(store, s, point);
      if (left !== null) {
        assert.equal(finished.sync?.build_id, left.sync?.build_id, `${point}: the next sync continued the same build`);
      }
      if (point === "beforeFinish" && left !== null) {
        assert.deepEqual(finished.chunks, left.chunks, "beforeFinish: the next sync rewrote no chunk");
        assert.deepEqual(finished.ftsRowids, left.ftsRowids);
      }
    });
  }

  await t.test("killed at afterRegister, completed by another child process", async (t) => {
    const s = killedSyncSetup(t);
    const killed = startChild(
      t,
      "index-sync.ts",
      [s.home, JSON.stringify({ dieAt: "afterRegister", registered: true })],
      {
        lifetimeMs: 30_000,
      },
    );
    const exit = await killed.exited;
    assert.deepEqual(exit, SELF_KILLED, `the first child was killed (stderr: ${killed.stderr()})`);
    const left = readIndex(s.home);
    // With registered and dieAt both set, the registration line must precede the dying marker.
    assert.deepEqual(killed.lines, [`registered ${left.sync?.build_id} ${s.cursor.seq}`, "dying afterRegister"]);
    assert.deepEqual(syncSnapshot(left, "done"), { seq: -1 });
    assert.deepEqual(left.docs, []);

    const next = startChild(t, "index-sync.ts", [s.home], { lifetimeMs: 30_000 });
    const nextExit = await next.exited;
    assert.deepEqual(nextExit, { code: 0, signal: null }, `the second child finished (stderr: ${next.stderr()})`);
    assert.deepEqual(next.lines, [`result ${JSON.stringify(all)}`], "the second child did not report Busy");
    const store = open(t, s.home);
    const finished = assertCompletedAfterKill(store, s, "completed by another child");
    assert.equal(finished.sync?.build_id, left.sync?.build_id, "the second child continued the same build");
  });
});
