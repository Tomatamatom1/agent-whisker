// Share store layout and evidence assertions for tests, not production maintenance or journal repair.
import assert from "node:assert/strict";
import { readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, type Store } from "../../packages/core/src/store.ts";

/** Check SQLite integrity and foreign keys without modifying the connection or its data. */
export function assertJournalIntegrity(db: DatabaseSync, label = "journal"): void {
  assert.deepEqual(
    db
      .prepare("PRAGMA quick_check")
      .all()
      .map((row) => row.quick_check),
    ["ok"],
    label,
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], label);
}
/** Open with yielding disabled, run the callback, and close even on error. */
export function withStore<T>(home: string, fn: (store: Store) => T): T {
  const store = openStore({ home, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}
/** Bring project views at every tier up to date. */
export function readAllViews(home: string): void {
  withStore(home, (store) => {
    for (const maxTier of ["open", "personal", "sensitive"] as const) store.state.projects({ maxTier });
  });
}
/** Resolve the journal's fixed path. */
export function journalPath(home: string): string {
  return join(home, "truth", "journal.db");
}
/** Run the callback on an independent journal read connection, then close it. */
export function readJournal<T>(home: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(journalPath(home), { timeout: 5000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
/** Build a registry event without writing it. */
export function registryEvent(
  scope: string,
  tier: "open" | "personal",
  kind: string,
  payload: Record<string, unknown>,
) {
  return {
    scope,
    tier,
    stream: "registry" as const,
    kind,
    subject: scope.slice("project:".length),
    actor: "human",
    entry: "test",
    payload,
  };
}
/** Compute a stable content key without position or hashes. */
export function contentKey(row: Record<string, unknown>): string {
  return JSON.stringify([row.stream, row.kind, row.subject, row.actor, row.entry, row.payload, row.evidence]);
}
/** Age a legacy request to simulate a holder that left a minute ago. */
export function ageRequestFiles(home: string): void {
  const dir = join(home, "maintenance"),
    at = (Date.now() - 60000) / 1000;
  for (const name of readdirSync(dir)) if (name.endsWith(".req")) utimesSync(join(dir, name), at, at);
}
/** List store directories for before-and-after snapshot comparisons. */
export function homeListing(home: string): Record<string, string[]> {
  const out: Record<string, string[]> = { ".": readdirSync(home).sort() };
  for (const dir of ["derived", "maintenance"]) {
    try {
      out[dir] = readdirSync(join(home, dir)).sort();
    } catch {
      out[dir] = ["<missing>"];
    }
  }
  return out;
}
/** Resolve a stored blob's path. */
export function storeBlobFile(home: string, hash: string): string {
  return join(home, "truth", "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
}
/** Find the temporary directory left by initialization. */
export function buildingDirs(parent: string, base = "home"): string[] {
  return readdirSync(parent)
    .filter((name) => name.startsWith(`${base}.building-`))
    .sort();
}
