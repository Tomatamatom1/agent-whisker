// StorageFailed: a storage failure that is not damage (a read-only or unreadable file or directory) is reported with
// its own code, details { file, sqlite } and a message that names no repair command; Corrupt and NotAStore stay for
// what they mean. Permission cases are skipped on Windows and as root, which ignore file modes. Every mode changed is
// restored in finally so the temporary directory can be removed.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openStore, type Store, type StoreError } from "../../packages/core/src/index.ts";
import type { IngestFileResult } from "../../packages/core/src/ingest-file.ts";
import { snapshotTree } from "../cli/cli-helpers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

const SKIP =
  process.platform === "win32"
    ? "file modes are not enforced on Windows"
    : process.getuid?.() === 0
      ? "root ignores file modes"
      : false;

/** Opens the store at home, as the cases below do; a handle that opens is closed again. */
function open(home: string): unknown {
  const store = openStore({ home, yieldCheck: false });
  store.close();
  return store;
}

/** The text a person would read: the message and every string in the details. */
function everything(error: StoreError): string {
  return `${error.message} ${JSON.stringify(error.details ?? {})}`;
}

/** What a StorageFailed must never advise: a repair of damage, a fresh init or a rebuild. */
function assertNoRepairAdvice(error: StoreError): void {
  assert.doesNotMatch(error.message, /index repair|init|rebuild/i, `message: ${error.message}`);
}

/** Runs body with path set to mode, and restores restoreTo afterwards whatever happens. */
function withMode(path: string, mode: number, restoreTo: number, body: () => void): void {
  chmodSync(path, mode);
  try {
    body();
  } finally {
    chmodSync(path, restoreTo);
  }
}

test("a read-only derived/ is StorageFailed, not Corrupt, and truth/ keeps its bytes", {
  skip: SKIP,
}, (t: TestContext) => {
  const home = newStore(tempDir(t));
  const derived = join(home, "derived");
  const truthBefore = snapshotTree(join(home, "truth"));
  withMode(derived, 0o555, 0o755, () => {
    const failed = throwsStoreError(() => open(home), "StorageFailed");
    assertNoRepairAdvice(failed);
    assert.doesNotMatch(everything(failed), /index repair/);
    assert.match(String(failed.details?.file), /(state|index|sessions)\.db/, "details.file names a derived file");
    assert.ok(failed.details?.sqlite !== undefined && failed.details.sqlite !== null, "details.sqlite is present");
  });
  assert.deepEqual(snapshotTree(join(home, "truth")), truthBefore, "truth/ is byte-for-byte unchanged");
});

test("a read-only derived/ without its files is StorageFailed too", { skip: SKIP }, (t: TestContext) => {
  const home = newStore(tempDir(t));
  const derived = join(home, "derived");
  // Make the derived files absent so opening has to create them in a directory that cannot take a new file.

  for (const name of ["state.db", "state.db-wal", "state.db-shm", "index.db", "index.db-wal", "index.db-shm"]) {
    rmSync(join(derived, name), { force: true });
  }
  const truthBefore = snapshotTree(join(home, "truth"));
  withMode(derived, 0o555, 0o755, () => {
    const failed = throwsStoreError(() => open(home), "StorageFailed");
    assertNoRepairAdvice(failed);
    assert.match(String(failed.details?.file), /\.db/);
  });
  assert.deepEqual(snapshotTree(join(home, "truth")), truthBefore);
});

test("an unreadable truth/journal.db is StorageFailed, not Corrupt or NotAStore", { skip: SKIP }, (t: TestContext) => {
  const home = newStore(tempDir(t));
  const journal = join(home, "truth", "journal.db");
  withMode(journal, 0o000, 0o644, () => {
    const failed = throwsStoreError(() => open(home), "StorageFailed");
    assertNoRepairAdvice(failed);
    assert.match(String(failed.details?.file), /journal\.db/, "details.file names the journal");
    assert.ok(failed.details?.sqlite !== undefined && failed.details.sqlite !== null, "details.sqlite is present");
  });
});

test("an unreadable store.lock is StorageFailed, not NotAStore", { skip: SKIP }, (t: TestContext) => {
  const home = newStore(tempDir(t));
  const lock = join(home, "store.lock");
  withMode(lock, 0o000, 0o644, () => {
    const failed = throwsStoreError(() => open(home), "StorageFailed");
    assertNoRepairAdvice(failed);
    assert.match(String(failed.details?.file), /store\.lock/, "details.file names the lock");
    assert.ok(failed.details?.sqlite !== undefined && failed.details.sqlite !== null, "details.sqlite is present");
  });
});

test("a read-only truth/ is StorageFailed naming the journal, and truth/ keeps its bytes", {
  skip: SKIP,
}, (t: TestContext) => {
  const home = newStore(tempDir(t));
  const truth = join(home, "truth");
  const truthBefore = snapshotTree(truth);
  withMode(truth, 0o555, 0o755, () => {
    const failed = throwsStoreError(() => open(home), "StorageFailed", { file: "journal.db" });
    assertNoRepairAdvice(failed);
    assert.ok(failed.details?.sqlite !== undefined && failed.details.sqlite !== null, "details.sqlite is present");
  });
  assert.deepEqual(snapshotTree(truth), truthBefore, "truth/ is byte-for-byte unchanged");
});

/** Every blob file under home's truth/blobs (tmp/ left out), as the shard layout holds them. */
function blobFiles(home: string): string[] {
  const blobs = join(home, "truth", "blobs");
  const files: string[] = [];
  for (const first of readdirSync(blobs)) {
    if (first === "tmp") continue;
    for (const second of readdirSync(join(blobs, first))) {
      for (const name of readdirSync(join(blobs, first, second))) files.push(join(blobs, first, second, name));
    }
  }
  return files;
}

/** Writes dir/notes/<name>.md and ingests it into the user scope, with dir as the home directory. */
function ingestNote(store: Store, dir: string, name: string, text: string): IngestFileResult {
  mkdirSync(join(dir, "notes"), { recursive: true });
  const path = join(dir, "notes", `${name}.md`);
  writeFileSync(path, text);
  return store.ingestFile({ scope: "user", tier: "open", path, entry: "test" }, { homeDir: dir });
}

/** Asserts failed is the StorageFailed of a blob: a file under truth/blobs, the errno code, no repair advice. */
function assertBlobFailure(failed: StoreError): void {
  assertNoRepairAdvice(failed);
  assert.match(String(failed.details?.file), /^truth[/\\]blobs([/\\]|$)/, `details.file: ${failed.details?.file}`);
  assert.equal(failed.details?.sqlite, "EACCES");
  assert.match(failed.message, /cannot be read or written: EACCES/);
}

// A blob of the store that cannot be read is the store's storage failure wherever it is read: a section read, a search,
// a grep and a rebuild of the index. The rebuild does not record the document as failed for it, so once the files
// are readable again the next sync indexes it.
test("a blob that cannot be read is StorageFailed for a read, a search, a grep and a rebuild", {
  skip: SKIP,
}, (t: TestContext) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  const note = ingestNote(store, dir, "unreadable", "# Unreadable\n\nThe quick brown fox reads a blob.\n");
  store.syncIndex();
  const view = { scopes: ["user"], maxTier: "open" as const };
  const files = blobFiles(home);
  assert.ok(files.length >= 2, "the note left its text and outline blobs");
  for (const file of files) chmodSync(file, 0o000);
  try {
    assertBlobFailure(
      throwsStoreError(() => store.readSection({ ...view, docId: note.docId, maxBytes: 100_000 }), "StorageFailed"),
    );
    assertBlobFailure(throwsStoreError(() => store.search({ ...view, queries: ["quick brown fox"] }), "StorageFailed"));
    assertBlobFailure(throwsStoreError(() => store.grep({ ...view, pattern: "brown fox" }), "StorageFailed"));
    assertBlobFailure(throwsStoreError(() => store.syncIndex({ rebuild: true }), "StorageFailed"));
  } finally {
    for (const file of files) chmodSync(file, 0o600);
  }
  store.syncIndex();
  const status = store.indexStatus();
  assert.ok(status.present && status.failedTotal === 0, `no document recorded as failed: ${JSON.stringify(status)}`);
  assert.equal(store.search({ ...view, queries: ["quick brown fox"] }).hits[0]?.docId, note.docId);
});

// Writing a blob into a blob store the file system refuses is StorageFailed: with truth/blobs and its tmp/ read-only
// the temporary file cannot be made; with only truth/blobs read-only the shard directory cannot be. No temporary file
// is left behind and the journal gains no event.
test("ingesting into a blob store that cannot be written is StorageFailed", { skip: SKIP }, (t: TestContext) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  const blobs = join(home, "truth", "blobs");
  const tmp = join(blobs, "tmp");
  for (const [name, readOnly] of [
    ["both", [blobs, tmp]],
    ["shard", [blobs]],
  ] as const) {
    const before = snapshotTree(join(home, "truth"));
    for (const path of readOnly) chmodSync(path, 0o555);
    try {
      assertBlobFailure(
        throwsStoreError(
          () => ingestNote(store, dir, name, `# ${name}\n\nA note no blob store takes.\n`),
          "StorageFailed",
        ),
      );
    } finally {
      for (const path of readOnly) chmodSync(path, 0o700);
    }
    assert.deepEqual(readdirSync(tmp), [], `${name}: no temporary file is left`);
    assert.deepEqual(snapshotTree(join(home, "truth")), before, `${name}: truth/ is unchanged`);
  }
});

test("controls: a journal that is not a database stays Corrupt, a directory that is no store stays NotAStore", (t: TestContext) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  writeFileSync(join(home, "truth", "journal.db"), "this is plain text and no database. ".repeat(200));
  const corrupt = throwsStoreError(() => open(home), "Corrupt");
  assert.match(corrupt.message, /journal\.db/);

  const empty = join(dir, "no-store");
  mkdirSync(empty);
  throwsStoreError(() => open(empty), "NotAStore");
  const missing = join(dir, "missing");
  throwsStoreError(() => open(missing), "NotAStore");
});
