// Helpers for search.test.ts: fixture setup, observer injection, and independent index reads; not a test file.
// Tests compute expected fusion scores by hand. rankChunks reads unfiltered index ranks only to verify
// assumptions such as tied BM25 scores or rank 51, never to compute expected fusion results.
// Search/index observers are explicitly injected via observersFor(t); other handles are unaffected.
// withSearchHook and whileSyncBusy restore hooks immediately after body returns or throws,
// not in t.after, whose registration order would restore the wrong hook across repeated replacements.
// once prevents reentry when a hook calls the same handle. Files stay in auto-cleaned tempDir directories;
// no children are started and no real user environment is read.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { StoreError } from "../../packages/core/src/errors.ts";
import type { Tier } from "../../packages/core/src/ids.ts";
import type { IngestFileResult } from "../../packages/core/src/ingest-file.ts";
import type { DocKind } from "../../packages/core/src/reducers/library.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { buildMatch } from "../../packages/core/src/tokenize.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { indexPath } from "./index-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import { open } from "./state-helpers.ts";
import { newStore, scopeDir, tempDir } from "./store-helpers.ts";

/** New store and handle; dir holds ingest files. Closes the handle and removes the directory after the test. */
export function setupSearch(t: TestContext): { dir: string; home: string; store: Store } {
  const dir = tempDir(t);
  const home = newStore(dir);
  return { dir, home, store: open(t, home) };
}

/**
 * Writes <folder>/<name>.md (options.folder, a relative path, default notes) under scopeDir(store, dir, scope) and
 * ingests it into options.scope (default user), options.tier (default open), with dir as the home directory, so its
 * label is <folder>/<name>.md. The same name/folder/scope/tier is the same file at the same location: a new version
 * or metadata update of the same document. Omitted docKind/title use ingestFile defaults (note; first level-one
 * heading or final label component). Writes only temporary files and this store's journal/blobs.
 */
export function ingestScoped(
  store: Store,
  dir: string,
  name: string,
  text: string,
  options: { scope?: string; tier?: Tier; docKind?: DocKind; title?: string; folder?: string } = {},
): IngestFileResult {
  const scope = options.scope ?? "user";
  const path = join(scopeDir(store, dir, scope), options.folder ?? "notes", `${name}.md`);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return store.ingestFile(
    {
      scope,
      tier: options.tier ?? "open",
      path,
      entry: "test",
      ...(options.docKind === undefined ? {} : { docKind: options.docKind }),
      ...(options.title === undefined ? {} : { title: options.title }),
    },
    { homeDir: dir },
  );
}

/**
 * Ingests synthetic PDF text into user/open as papers/<name>.pdf through the real converter path without poppler:
 * writes a dummy dir/papers/<name>.pdf with dir as the home directory, and a fake Host.run makes pdftotext return
 * text while absent qpdf means no sections. Writes only temporary files and this store's journal/blobs.
 */
export function ingestPdf(store: Store, dir: string, name: string, text: string): IngestFileResult {
  const path = join(dir, "papers", `${name}.pdf`);
  mkdirSync(join(dir, "papers"), { recursive: true });
  writeFileSync(path, `%PDF-fake ${name}\n${text}`);
  const run = asPoppler((command) =>
    command === "pdftotext" ? { code: 0, stdout: text, stderr: "" } : { code: 127, stdout: "", stderr: "" },
  );
  return store.ingestFile({ scope: "user", tier: "open", path, entry: "test" }, { run, homeDir: dir });
}

type SearchHooks = ReturnType<typeof observersFor>["search"] &
  Pick<ReturnType<typeof observersFor>["host"]["storeIO"], "onBlobRead">;

/** Replaces observersFor(t).search[name] with fn during body, restores on return/throw, and returns body's result. */
export function withSearchHook<K extends keyof SearchHooks, T>(
  t: TestContext,
  name: K,
  fn: SearchHooks[K],
  body: () => T,
): T {
  const { search, host } = observersFor(t);
  const target = name === "onBlobRead" ? host.storeIO : search;
  const previous = { ...search, onBlobRead: host.storeIO.onBlobRead }[name];
  Object.assign(target, { [name]: fn });
  try {
    return body();
  } finally {
    Object.assign(target, { [name]: previous });
  }
}

/** Runs a callback at most once, preventing reentry when hooks search through the same handle. */
export function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

/**
 * Makes syncIndex report Busy during fn: afterStateRead throws StoreError("Busy") before registration,
 * leaving the index untouched. Exercises the real storeSyncIndex Busy path and search's suppression of it;
 * a separate stale-search test covers the actual five-second lock timeout.
 * Restores the hook on return/throw and returns fn's result.
 */
export function whileSyncBusy<T>(t: TestContext, fn: () => T): T {
  const previous = observersFor(t).index.afterStateRead;
  observersFor(t).index.afterStateRead = () => {
    throw new StoreError("Busy", "simulated: the index is being synced by another process");
  };
  try {
    return fn();
  } finally {
    observersFor(t).index.afterStateRead = previous;
  }
}

/** One ranked chunk from rankChunks. */
export type RankedChunk = { docId: string; ordinal: number };

/**
 * Reads index.db with an independent connection using the same MATCH, four BM25 weights,
 * ORDER BY score, chunk_id, and LIMIT 50, but no scope/tier/kind filters. Returns whole-index ranks.
 * Verifies hand-written rank assumptions, not expected fusion scores. Read-only; closes immediately;
 * index.db must already exist.
 */
export function rankChunks(home: string, query: string): RankedChunk[] {
  const match = buildMatch(query);
  assert.ok(match !== null, `query ${query} has something to match`);
  const db = new DatabaseSync(indexPath(home), { timeout: 5000 });
  try {
    return db
      .prepare(
        `SELECT c.doc_id, c.ordinal, bm25(chunk_fts, 1.0, 1.0, 2.0, 2.0) AS score
           FROM chunk_fts JOIN chunks c ON c.chunk_id = chunk_fts.rowid
          WHERE chunk_fts MATCH ? ORDER BY score, c.chunk_id LIMIT 50`,
      )
      .all(match)
      .map((row) => ({ docId: String(row.doc_id), ordinal: Number(row.ordinal) }));
  } finally {
    db.close();
  }
}

/** Like rankChunks, also returns BM25 scores from the same SQL to check assumptions such as equal scores. */
export function bm25Scores(home: string, query: string): number[] {
  const match = buildMatch(query);
  assert.ok(match !== null, `query ${query} has something to match`);
  const db = new DatabaseSync(indexPath(home), { timeout: 5000 });
  try {
    return db
      .prepare(
        `SELECT bm25(chunk_fts, 1.0, 1.0, 2.0, 2.0) AS score
           FROM chunk_fts JOIN chunks c ON c.chunk_id = chunk_fts.rowid
          WHERE chunk_fts MATCH ? ORDER BY score, c.chunk_id LIMIT 50`,
      )
      .all(match)
      .map((row) => Number(row.score));
  } finally {
    db.close();
  }
}

/** Requires absolute difference <= 1e-12, far below adjacent fusion-rank score differences near 1/60. */
export function assertClose(actual: number | undefined, expected: number, message?: string): void {
  assert.ok(
    actual !== undefined && Math.abs(actual - expected) <= 1e-12,
    `${message ?? "score"}: expected ${expected}, got ${actual}`,
  );
}
