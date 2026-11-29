// The version gate and the journal identity. A store from before format 3 is refused at journal.db before anything
// is created or changed; a format-3 journal.db must carry meta.journal_id; and a derived file built from another
// journal (state.db's cursor, index.db's index_meta) is rebuilt or wiped instead of being taken as caught up. The old
// stores are written by the test from SQL: no binary fixture, no copy of a store.
import assert from "node:assert/strict";
import { cpSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { ProjectionOutcome } from "../../packages/core/src/observers.ts";
import { probeStore, rebuildDerived } from "../../packages/core/src/recovery.ts";
import { initStore, openStore, type Store } from "../../packages/core/src/store.ts";
import { snapshotTree } from "../cli/cli-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import {
  exclusiveAvailable,
  newStore,
  tempDir,
  throwsStoreError,
  writeFormatV1Store,
  writePreV1Store,
} from "./store-helpers.ts";

const PRE_V1_MESSAGE =
  "journal.db has format 1, from before agent-whisker's first public format; this version opens format 3";
const PRE_V1_DETAILS = { file: "journal.db", applicationId: 1095586644, userVersion: 1, supportedUserVersion: 3 };
const V1_MESSAGE =
  "journal.db has format 2, from before agent-whisker's single-machine format; this version opens format 3. Nothing in " +
  "the store was changed: convert it once before this version opens it";
const V1_DETAILS = { file: "journal.db", applicationId: 1095586644, userVersion: 2, supportedUserVersion: 3 };

// The layout of a pre-v1 store passes and its lock opens; openJournalDb then stops with NotAStore, with the exact
// message and details, before derived/ is touched. Every file under home keeps its bytes and mode, no -wal or -shm
// file is left, and the shared lock is released. initStore refuses the non-empty directory, so nothing is lost.
test("a store from before format v1 is refused at journal.db and left exactly as it was", (t) => {
  const home = writePreV1Store(join(tempDir(t), "home"));
  const before = snapshotTree(home);
  probeStore({ home });

  const refused = throwsStoreError(() => openStore({ home, yieldCheck: false }), "NotAStore");
  assert.equal(refused.message, PRE_V1_MESSAGE);
  assert.deepEqual(refused.details, PRE_V1_DETAILS);
  assert.deepEqual(snapshotTree(home), before, "nothing in the store was created or changed");
  assert.equal(exclusiveAvailable(home), true, "the shared lock was released");

  throwsStoreError(() => initStore({ home, deviceId: "laptop" }), "AlreadyInitialized");
  assert.deepEqual(snapshotTree(home), before, "init changed nothing either");
});

// A store in format v1 (journal.db version 2, every store written before the single-machine format) is refused the same
// way, with a message that says nothing was changed and that the store is converted once: opening it, rebuilding its
// derived files and initialising over it all stop before any file under home is created or changed.
test("a store in format v1 is refused at journal.db and left exactly as it was", (t) => {
  const home = writeFormatV1Store(join(tempDir(t), "home"));
  const before = snapshotTree(home);
  probeStore({ home });

  for (const check of [true, false]) {
    const refused = throwsStoreError(() => openStore({ home, check, yieldCheck: false }), "NotAStore");
    assert.equal(refused.message, V1_MESSAGE);
    assert.deepEqual(refused.details, V1_DETAILS);
    assert.deepEqual(snapshotTree(home), before, "nothing in the store was created or changed");
    assert.equal(exclusiveAvailable(home), true, "the shared lock was released");
  }
  const rebuilt = throwsStoreError(() => rebuildDerived({ home }), "NotAStore");
  assert.equal(rebuilt.message, V1_MESSAGE);
  assert.deepEqual(snapshotTree(home), before, "rebuildDerived changed nothing");

  throwsStoreError(() => initStore({ home, deviceId: "laptop" }), "AlreadyInitialized");
  assert.deepEqual(snapshotTree(home), before, "init changed nothing either");
});

// meta.journal_id is part of format 3: initStore writes 16 random bytes in base64url, different for every store, and a
// format-3 journal.db without it is Corrupt with details { file: "journal.db" }, refused at open like any other
// damaged journal.
test("a format-3 journal.db carries a journal id, and one without it is Corrupt", (t) => {
  const dir = tempDir(t);
  const ids = ["a", "b"].map((name) => journalId(newStore(dir, name)));
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(ids[0], ids[1]);

  const home = join(dir, "a");
  const journal = new DatabaseSync(join(home, "truth", "journal.db"));
  journal.exec("DELETE FROM meta WHERE key = 'journal_id'");
  journal.close();
  const error = throwsStoreError(() => openStore({ home, yieldCheck: false }), "Corrupt");
  assert.deepEqual(error.details, { file: "journal.db" });
  assert.equal(exclusiveAvailable(home), true);
});

// A journal put in place of another (as a conversion does) can sit at a position the derived files have already
// passed: here the new journal holds fewer events than the old one. The different
// journal id makes state.db replay from scratch and index.db wipe rather than call itself up to date.
test("derived files built from another journal are rebuilt or wiped", (t) => {
  const dir = tempDir(t);
  const home = newStore(dir, "home");
  const other = newStore(dir, "other");
  withStore(t, home, (store) => {
    store.ingestFile(markdown(dir, "first", "Lantern notes"), { homeDir: dir });
    store.ingestFile(markdown(dir, "second", "Harbour notes"), { homeDir: dir });
    assert.deepEqual(store.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 });
  });
  withStore(t, other, (store) => store.ingestFile(markdown(dir, "third", "Meadow notes"), { homeDir: dir }));

  replaceJournal(home, other);
  cpSync(join(other, "truth", "blobs"), join(home, "truth", "blobs"), { recursive: true });
  const paths: ProjectionOutcome["path"][] = [];
  observersFor(t).projection.onProjected = (outcome) => paths.push(outcome.path);
  withStore(t, home, (store) => {
    assert.deepEqual(
      store.state.documents({ scope: "user", maxTier: "open" }).map((doc) => doc.source),
      ["third.md"],
    );
    assert.deepEqual(paths, ["rebuild"]);
    assert.deepEqual(store.syncIndex(), { added: 1, replaced: 0, removed: 0, failed: 0 });
    assert.deepEqual(store.syncIndex(), { upToDate: true });
  });
});

/** Open home with this test's observers, run fn and close the handle. */
function withStore<T>(t: TestContext, home: string, fn: (store: Store) => T): T {
  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** The journal id stored in home's truth/journal.db. */
function journalId(home: string): string {
  const db = new DatabaseSync(join(home, "truth", "journal.db"), { readOnly: true });
  try {
    return String(db.prepare("SELECT value FROM meta WHERE key = 'journal_id'").get()?.value);
  } finally {
    db.close();
  }
}

/** Put other's journal.db in place of home's, as a conversion would; both stores are closed, so no -wal file is left. */
function replaceJournal(home: string, other: string): void {
  for (const dir of [home, other]) {
    assert.deepEqual(
      readdirSync(join(dir, "truth")).filter((name) => name.startsWith("journal.db-")),
      [],
      "journal.db has no -wal or -shm file while the store is closed",
    );
  }
  rmSync(join(home, "truth", "journal.db"));
  cpSync(join(other, "truth", "journal.db"), join(home, "truth", "journal.next.db"));
  renameSync(join(home, "truth", "journal.next.db"), join(home, "truth", "journal.db"));
}

/** Write a Markdown file under dir and return the ingest input for it at user/open; with dir as the home directory its label is <name>.md. */
function markdown(dir: string, name: string, title: string) {
  const path = join(dir, `${name}.md`);
  writeFileSync(path, `# ${title}\n\nSynthetic text for ${name}.\n`);
  return { path, scope: "user", tier: "open" as const, actor: "human", entry: "test" };
}
