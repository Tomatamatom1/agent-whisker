// Tests that index catch-up step 3 commits the documents it changes in batches (storeSyncIndex's batchDocuments, and
// INDEX_BATCH_DOCUMENTS by default), and keeps each guarantee of one transaction per document: a batch is seen whole
// or not at all, a superseded batch rolls back alone, a failed preparation first commits what was prepared before
// it, a crash between batches leaves an index the next sync completes, and the rows equal a per-document build.
// Synthetic documents in temporary stores.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { StoreError } from "../../packages/core/src/errors.ts";
import type { Store } from "../../packages/core/src/store.ts";
import {
  assertIndexMatchesState,
  comparable,
  craftVersion,
  dies,
  indexPath,
  libraryInput,
  putDoc,
  readIndex,
  SimulatedDeath,
  setHook,
  stateCursor,
  syncSnapshot,
} from "./index-helpers.ts";
import { open } from "./state-helpers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

/** A store with count synthetic documents, each one version holding a word of its own. */
function storeWith(t: TestContext, count: number): { home: string; store: Store; docs: string[] } {
  const dir = tempDir(t);
  const home = newStore(dir);
  const store = open(t, home);
  const docs: string[] = [];
  for (let i = 0; i < count; i++) {
    const doc = putDoc(store, `note ${String(i).padStart(2, "0")}`);
    craftVersion(store, doc, `# Note ${i}\n\nbatchword${i} body\n`);
    docs.push(doc);
  }
  return { home, store, docs };
}

/** The docs rows of index.db as a second connection sees them now. */
function committedDocs(home: string): number {
  const db = new DatabaseSync(indexPath(home), { readOnly: true, timeout: 5_000 });
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM docs").get()?.n ?? 0);
  } finally {
    db.close();
  }
}

test("ten documents in batches of three commit in four transactions, each seen whole by another connection", (t) => {
  const { home, store } = storeWith(t, 10);
  const seen: number[] = [];
  setHook(t, "afterDocument", () => {
    seen.push(committedDocs(home));
  });
  const options = { rebuild: false, batchDocuments: 3 };
  assert.deepEqual(store.syncIndex(options), { added: 10, replaced: 0, removed: 0, failed: 0 });
  // afterDocument runs after its batch's commit, for each document of the batch: the second connection sees the
  // whole batch at the first document's hook already, and nothing between two batches.
  assert.deepEqual(seen, [3, 3, 3, 6, 6, 6, 9, 9, 9, 10]);
  assert.equal(new Set(seen).size, Math.ceil(10 / 3));
  assertIndexMatchesState(home, "after the batched sync");
});

test("by default a sync of a few documents commits them in one batch", (t) => {
  const { home, store } = storeWith(t, 6);
  const seen: number[] = [];
  setHook(t, "afterDocument", () => {
    seen.push(committedDocs(home));
  });
  assert.deepEqual(store.syncIndex(), { added: 6, replaced: 0, removed: 0, failed: 0 });
  assert.deepEqual(seen, [6, 6, 6, 6, 6, 6]);
});

test("batched and per-document builds of the same store have the same rows", (t) => {
  const { home, store, docs } = storeWith(t, 9);
  // Some replacements, a deletion and a document that fails, so every outcome is in the build.
  craftVersion(store, docs[2] ?? "", "# Note 2\n\nsecond batchword2 body\n");
  store.append(libraryInput(docs[5] ?? "", "doc.delete", {}));
  craftVersion(store, docs[7] ?? "", "# Bad\n", { outlineText: "not an outline" });
  assert.deepEqual(store.syncIndex({ rebuild: false, batchDocuments: 1 } as { rebuild: boolean }), {
    added: 7,
    replaced: 0,
    removed: 0,
    failed: 1,
  });
  const perDocument = comparable(readIndex(home));
  for (const batchDocuments of [2, 4, 200]) {
    const options = { rebuild: true, batchDocuments };
    assert.deepEqual(store.syncIndex(options), { added: 7, replaced: 0, removed: 0, failed: 1 });
    assert.deepEqual(comparable(readIndex(home)), perDocument, `batches of ${batchDocuments}`);
  }
});

test("a document of 4 Mi prepared units or more is applied alone, after the small batch before it commits", (t) => {
  const { home, store } = storeWith(t, 3);
  // Sorted after the three notes by its title; about 4.5 Mi units of prepared text, over INDEX_BATCH_PREPARED_BYTES.
  craftVersion(store, putDoc(store, "note 99 huge"), `# Huge\n\n${"hugeword ".repeat(500_000)}\n`);
  // A small note sorted after it, which must not share its transaction either.
  craftVersion(store, putDoc(store, "note zz"), "# Note zz\n\nbatchwordzz body\n");
  const seen: number[] = [];
  setHook(t, "afterDocument", () => {
    seen.push(committedDocs(home));
  });
  assert.deepEqual(store.syncIndex(), { added: 5, replaced: 0, removed: 0, failed: 0 });
  // The three small notes commit first, then the long document in a transaction of its own, then the last note.
  assert.deepEqual(seen, [3, 3, 3, 4, 5]);
  assertIndexMatchesState(home, "after the oversized document");
});

test("a newer sync between two batches rolls back only the batch it superseded", (t) => {
  const { home, store, docs } = storeWith(t, 5);
  const other = open(t, home);
  let dying = false;
  setHook(t, "afterRegister", () => {
    if (dying) throw new SimulatedDeath("the newer sync dies right after registering");
  });
  let hooks = 0;
  let firstBatch = -1;
  setHook(t, "afterDocument", () => {
    hooks++;
    if (hooks !== 2) return;
    firstBatch = committedDocs(home);
    // After the first batch of two committed, another handle registers a newer cursor and dies there.
    craftVersion(other, putDoc(other, "late"), "# Late\n\nlateword\n");
    dying = true;
    assert.equal(
      dies(() => other.syncIndex()),
      true,
    );
    dying = false;
  });
  const options = { rebuild: false, batchDocuments: 2 };
  assert.deepEqual(store.syncIndex(options), { superseded: true });
  assert.equal(hooks, 2, "no document of the superseded batch got its hook");
  assert.equal(firstBatch, 2);
  const left = readIndex(home);
  assert.equal(left.docs.length, 2, "the finished batch stays and the superseded one left nothing");
  assert.deepEqual(syncSnapshot(left, "done"), { seq: -1 });
  // The next sync completes the index.
  assert.deepEqual(store.syncIndex(), { added: 4, replaced: 0, removed: 0, failed: 0 });
  const done = assertIndexMatchesState(home, "after the next sync");
  assert.deepEqual(syncSnapshot(done, "done"), stateCursor(home));
  assert.equal(done.docs.length, docs.length + 1);
});

test("a crash between two batches leaves an index the next sync completes with the same rows", (t) => {
  const { home, store } = storeWith(t, 7);
  let hooks = 0;
  setHook(t, "afterDocument", () => {
    hooks++;
    if (hooks === 3) throw new SimulatedDeath("the process dies after the first batch");
  });
  const options = { rebuild: false, batchDocuments: 3 };
  assert.equal(
    dies(() => store.syncIndex(options)),
    true,
  );
  const left = readIndex(home);
  assert.equal(left.docs.length, 3, "the first batch committed whole");
  assert.deepEqual(syncSnapshot(left, "done"), { seq: -1 }, "done did not move");
  setHook(t, "afterDocument", () => {});
  assert.deepEqual(store.syncIndex(), { added: 4, replaced: 0, removed: 0, failed: 0 });
  const finished = assertIndexMatchesState(home, "after the next sync");
  assert.deepEqual(syncSnapshot(finished, "done"), stateCursor(home));
  assert.deepEqual(store.syncIndex({ rebuild: true }), { added: 7, replaced: 0, removed: 0, failed: 0 });
  assert.deepEqual(comparable(readIndex(home)), comparable(finished), "the same rows as an uninterrupted build");
});

test("batchDocuments must be a positive integer", (t) => {
  const { home, store } = storeWith(t, 1);
  for (const batchDocuments of [0, -1, 1.5, "2", null]) {
    const options = { rebuild: false, batchDocuments } as unknown as { rebuild: boolean };
    throwsStoreError(() => store.syncIndex(options), "InvalidEvent");
  }
  assert.throws(
    () => store.syncIndex({ rebuild: false, batchDocuments: 0 } as unknown as { rebuild: boolean }),
    (error: unknown) =>
      error instanceof StoreError && error.message === "syncIndex: batchDocuments must be a positive integer",
  );
  assert.equal(existsSync(indexPath(home)), false, "a refused call did not even create index.db");
});
