// Helpers for append, concurrency, and encoding tests: read journal.db and independently check its events.
// The specification requires checking what is stored, not merely append's reported results: append.ts is not
// involved in verification, so its bugs cannot validate themselves. This is not a test file.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { Stream, Tier } from "../../packages/core/src/ids.ts";

/** One journal row with database column names. */
export type JournalRow = {
  seq: number;
  at_ms: number;
  scope: string;
  tier: Tier;
  stream: Stream;
  actor: string;
  entry: string;
  kind: string;
  subject: string;
  payload: string;
  evidence: string | null;
};

/** Opens journal.db directly, outside the code under test; closes after the test and uses core's 5-second busy timeout. */
export function openJournal(t: TestContext, home: string): DatabaseSync {
  const db = new DatabaseSync(join(home, "truth", "journal.db"), { timeout: 5000 });
  t.after(() => {
    if (db.isOpen) db.close();
  });
  return db;
}

/** All journal rows in ascending seq order. */
export function allRows(db: DatabaseSync): JournalRow[] {
  return db.prepare("SELECT * FROM events ORDER BY seq").all() as unknown as JournalRow[];
}

/** Blobs required by an event, in ascending order. */
export function requiresOf(db: DatabaseSync, seq: number): string[] {
  return db
    .prepare("SELECT blob FROM requires WHERE seq = ? ORDER BY blob")
    .all(seq)
    .map((row) => String(row.blob));
}

/** Checks that the journal's seqs run from 1 without a gap or a duplicate. Includes label in assertion failures. */
export function assertSeqsContiguous(rows: readonly JournalRow[], label = "journal"): void {
  for (const [index, row] of rows.entries()) {
    assert.equal(row.seq, index + 1, `${label}: seq is not contiguous at position ${index}`);
  }
}
