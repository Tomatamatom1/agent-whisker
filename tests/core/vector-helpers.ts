// Helpers for the semantic stage's tests: a fake host that has it configured, a store with a few made-up documents,
// independent reads of vectors.db (so the product cannot vouch for itself), and a plain-loop scorer. Not a test file.
// Documents are English notes about bicycles, compost and lanterns; the fake endpoint's concept groups make the Chinese
// word for each one meaning with its English word, so a Chinese query shares no word with any document and still has a
// nearest one. Everything lives in temporary directories; no network, no child process.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { HostFetch } from "../../packages/core/src/host.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { syncVectors, type VectorSyncResult } from "../../packages/core/src/vector-sync.ts";
import { embedFetch, embedOn, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";
import type { Row } from "./state-helpers.ts";

/** Words of one meaning for the fake endpoint: the first is what the others count as. */
export const CONCEPTS: readonly (readonly string[])[] = [
  ["bicycle", "自行车", "cycle", "单车"],
  ["compost", "堆肥"],
  ["lantern", "灯笼"],
];

/** The notes of the standard store, by file name. */
export const NOTES: Readonly<Record<string, string>> = {
  bicycle: "# Bicycle care\n\nThe bicycle chain needs oil to run smoothly. Wipe the chain after rain.\n",
  compost: "# Compost\n\nCompost needs turning weekly. Keep the pile damp but not wet.\n",
  lantern: "# Lantern\n\nTrim the lantern wick before every use so the flame burns clean.\n",
  cooking: "# Cooking\n\nSimmer the onions slowly in butter until golden.\n",
};

/** A store with the four notes (NOTES) ingested and indexed; their document ids by note name. */
export function notes(t: TestContext) {
  const setup = setupSearch(t);
  const ids = Object.fromEntries(
    Object.entries(NOTES).map(([name, text]) => [name, ingestScoped(setup.store, setup.dir, name, text).docId]),
  );
  setup.store.syncIndex();
  return { ...setup, ids };
}

/** The path of derived/vectors.db. */
export function vectorsPath(home: string): string {
  return join(home, "derived", "vectors.db");
}

/** A fake host with the stage configured for TEST_EMBED_ENV (plus extra), answering through fetch (a fake endpoint). */
export function embedHost(
  homeDir: string,
  options: { fetch?: HostFetch; env?: Record<string, string> } = {},
): FakeHost {
  return fakeHost({
    homeDir,
    env: { ...TEST_EMBED_ENV, ...options.env },
    fetch: options.fetch ?? embedFetch({ concepts: CONCEPTS }),
  });
}

/** Run syncVectors to the end against an open store, which the sync steps use directly. */
export function embedAll(
  store: Store,
  host: FakeHost,
  options: Parameters<typeof syncVectors>[3] = {},
): Promise<VectorSyncResult> {
  return syncVectors(host, embedOn(host), (step) => step(store), options);
}

/** Read vectors.db through an independent read-only connection; null when the file does not exist. */
export function withVectorsDb<T>(home: string, read: (db: DatabaseSync) => T): T | null {
  if (!existsSync(vectorsPath(home))) return null;
  const db = new DatabaseSync(vectorsPath(home), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** Every doc_vectors row without its blob, plus the blob's length, in (scope, doc_id) order. */
export function vectorRows(home: string): Row[] {
  return (
    withVectorsDb(home, (db) =>
      db
        .prepare(
          `SELECT rowid, scope, doc_id, text_hash, outline_hash, title, source, status, note, chunks, length(vectors) AS bytes
             FROM doc_vectors ORDER BY scope, doc_id`,
        )
        .all()
        .map((row) => ({ ...row }) as Row),
    ) ?? []
  );
}

/** The meta rows of vectors.db as an object; empty when the file does not exist. */
export function vectorMeta(home: string): Record<string, string> {
  return (
    withVectorsDb(home, (db) =>
      Object.fromEntries(
        db
          .prepare("SELECT key, value FROM meta")
          .all()
          .map((row) => [String(row.key), String(row.value)]),
      ),
    ) ?? {}
  );
}

/** The stored blob of one document: its signed bytes, and its float32 inverse norms, for chunks of dims bytes each. */
export function vectorBlob(
  home: string,
  docId: string,
  dims: number,
  chunks: number,
): { rows: Int8Array[]; inverse: Float32Array } {
  const blob = withVectorsDb(
    home,
    (db) => db.prepare("SELECT vectors FROM doc_vectors WHERE doc_id = ?").get(docId)?.vectors,
  );
  if (!(blob instanceof Uint8Array) || blob.byteLength !== chunks * (dims + 4)) throw new Error("no such vector blob");
  const rows = Array.from(
    { length: chunks },
    (_, i) => new Int8Array(blob.buffer.slice(blob.byteOffset + i * dims, blob.byteOffset + (i + 1) * dims)),
  );
  const inverse = new Float32Array(
    blob.buffer.slice(blob.byteOffset + chunks * dims, blob.byteOffset + blob.byteLength),
  );
  return { rows, inverse };
}

/**
 * The signed bytes and inverse norm the stage keeps for a vector of x, written out from its specification (EMBED_REV
 * e1) and nothing else: x is L2-normalized first, then q[j] = round(x[j] * 127 / max|x|), the tail up to dims zero,
 * and inverse is float32(1 / sqrt(sum q[j]^2)).
 */
export function quantized(x: readonly number[], dims: number): { q: Int8Array; inverse: number } {
  const length = Math.sqrt(x.reduce((sum, value) => sum + value * value, 0));
  const unit = Float32Array.from(x, (value) => value / length);
  const max = Math.max(...Array.from(unit, Math.abs));
  const q = new Int8Array(dims);
  let squares = 0;
  unit.forEach((value, j) => {
    q[j] = Math.round((value * 127) / max);
    squares += (q[j] ?? 0) ** 2;
  });
  return { q, inverse: Math.fround(1 / Math.sqrt(squares)) };
}

/** The kernel's score written as a plain loop: the dot product of two signed-byte vectors times the inverse norm, in float32. */
export function plainScore(query: Int8Array, row: Int8Array, inverse: number): number {
  let sum = 0;
  for (let j = 0; j < query.length; j++) sum += (query[j] ?? 0) * (row[j] ?? 0);
  return Math.fround(Math.fround(sum) * inverse);
}
