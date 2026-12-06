// Keeps the document vectors of the semantic stage in derived/vectors.db and scans them: what to embed next (plan),
// what was embedded (apply), what is held (status) and which chunks lie nearest a query vector (scan). It never calls
// the endpoint: embed.ts does that, vector-sync.ts joins the two, search.ts fuses the scan with the lexical lists.
// A row stands for an indexed document only while its key (text_hash, outline_hash, title, source, chunks) equals the
// index.db docs row's and meta holds the code's revisions and the model. Nothing else is trusted, so a lexical rebuild
// keeps every vector, and a changed document, a renamed file, another chunker or another model loses exactly the
// vectors that are wrong. Every function here is synchronous, and none holds a store handle across a network wait.
import type { DatabaseSync } from "node:sqlite";
import { getBlob } from "./blobs.ts";
import { CHUNKER_REV, chunkDocument, headingPath } from "./chunk.ts";
import type { CallContext } from "./context.ts";
import {
  derivedDbError,
  peekVectorsDb,
  requireCurrentVersion,
  withImmediateTransaction,
  withReadSnapshot,
  withRepairHint,
} from "./db.ts";
import { invalidArgument, StoreError } from "./errors.ts";
import { decodeStrict, parseOutline } from "./extract.ts";
import { tiersUpTo } from "./ids.ts";
import { headingText, readIndex } from "./index-db.ts";
import { VECTORS_SCHEMA } from "./schema.ts";
import { KERNEL_MAX_DIMS, scoreRows, setKernelQuery } from "./vector-kernel.ts";

/**
 * Revision of what a vector is made of: the embedded text of a chunk (its heading lines joined with " / ", a newline,
 * then its stored text, not the index view) and the quantization (L2-normalized, then q[j] = round(x[j] * 127 /
 * max|x|) as signed bytes, with the inverse norm of q as a float32). A change to either raises it, which drops every
 * vector at the next plan. meta also holds CHUNKER_REV, so a new chunker does the same.
 */
export const EMBED_REV = "e1";

/** Chunks a plan asks for by default: about 256, taken as whole documents (a plan holds at least one). */
const PLAN_CHUNKS = 256;

/** Everything the embedded text of a document was built from, and what a stored row must equal to stand for it. */
export type VectorKey = { textHash: string; outlineHash: string; title: string; source: string; chunks: number };

/** One document to embed: its key as index.db holds it, and the text of each chunk in ordinal order. */
export type VectorWork = { scope: string; docId: string; key: VectorKey; texts: string[] };

/** What vectors.db holds. model is "" before the first plan and dims 0 before the first vector. */
export type VectorStatus =
  | { present: false }
  | {
      present: true;
      model: string;
      dims: number;
      /** meta's revisions are the code's (a file with no meta yet has nothing out of date). */
      current: boolean;
      /** Rows with status embedded, and their chunks. */
      documents: number;
      chunks: number;
      /** Rows with status failed. */
      failed: number;
    };

/** The vectors.db error for a failure of the file: a StoreError as is, SQLite's mapped, Corrupt naming the repair. */
function vectorsError(error: unknown): unknown {
  return withRepairHint(derivedDbError(error, "vectors.db"));
}

/** The key of a document in VectorQuery.eligible, and in the maps of a plan: its scope and id, apart. */
export const eligibleKey = (scope: string, docId: string): string => `${scope}\u0000${docId}`;

const sameKey = (a: VectorKey, b: VectorKey): boolean =>
  a.textHash === b.textHash &&
  a.outlineHash === b.outlineHash &&
  a.title === b.title &&
  a.source === b.source &&
  a.chunks === b.chunks;

/** A length rounded up to a multiple of 16, which the kernel reads in. */
function paddedDims(length: number): number {
  return Math.ceil(length / 16) * 16;
}

/**
 * x as signed bytes of length dims (the tail zero): q[j] = round(x[j] * 127 / max|x|), and the float32 inverse of q's
 * norm, so that dot(query, q) * inv orders chunks as cosine does. null for a vector of zeros. x.length <= dims.
 */
function quantize(x: Float32Array, dims: number): { q: Int8Array; inv: number } | null {
  let max = 0;
  for (const value of x) max = Math.max(max, Math.abs(value));
  if (!(max > 0)) return null;
  const q = new Int8Array(dims);
  let sum = 0;
  for (let j = 0; j < x.length; j++) {
    const value = Math.round(((x[j] ?? 0) * 127) / max);
    q[j] = value;
    sum += value * value;
  }
  return { q, inv: Math.fround(1 / Math.sqrt(sum)) };
}

/** The meta rows of vectors.db. */
function readMeta(db: DatabaseSync): Map<string, string> {
  return new Map(
    db
      .prepare("SELECT key, value FROM meta")
      .all()
      .map((row) => [String(row.key), String(row.value)]),
  );
}

/** Whether meta names the code's revisions: both, or neither (a file no plan has touched). */
function revisionsCurrent(meta: ReadonlyMap<string, string>): boolean {
  return (meta.get("embed_rev") ?? EMBED_REV) === EMBED_REV && (meta.get("chunker_rev") ?? CHUNKER_REV) === CHUNKER_REV;
}

/** Whether meta names model and both of the code's revisions: what a plan makes it, and apply and scan require. */
function alignedWith(meta: ReadonlyMap<string, string>, model: string): boolean {
  return meta.get("model") === model && meta.get("embed_rev") === EMBED_REV && meta.get("chunker_rev") === CHUNKER_REV;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/**
 * store.vectorStatus(): read-only, and never creates the file, as indexStatus never creates index.db: the handle's open
 * vectors.db connection if it has one, otherwise a read-only peek (absent, empty or older: { present: false }) closed
 * afterwards. One read snapshot. Throws StoreTooNew, Corrupt (naming the repair), StorageFailed or Busy.
 */
export function storeVectorStatus(ctx: CallContext): VectorStatus {
  const opened = ctx.openedVectors();
  try {
    const db = opened ?? peekVectorsDb(ctx.paths.vectors, { check: ctx.check });
    if (db === null) return { present: false };
    try {
      return withReadSnapshot(db, () => {
        requireCurrentVersion(db, VECTORS_SCHEMA);
        const meta = readMeta(db);
        const count = (status: string) =>
          db
            .prepare("SELECT count(*) AS n, coalesce(sum(chunks), 0) AS chunks FROM doc_vectors WHERE status = ?")
            .get(status);
        const embedded = count("embedded");
        return {
          present: true as const,
          model: meta.get("model") ?? "",
          dims: Number(meta.get("dims") ?? 0),
          current: revisionsCurrent(meta),
          documents: Number(embedded?.n ?? 0),
          chunks: Number(embedded?.chunks ?? 0),
          failed: Number(count("failed")?.n ?? 0),
        };
      });
    } finally {
      if (opened === null) db.close();
    }
  } catch (error) {
    throw vectorsError(error);
  }
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** A stored row without its vectors: what a plan compares with index.db. */
type StoredRow = { rowid: number; key: VectorKey };

/**
 * One planning step, synchronous: bring meta to (model, EMBED_REV, CHUNKER_REV), deleting every row when any differs;
 * delete the rows whose document is no longer indexed, is past maxTier, has no chunks or no longer matches its key;
 * then return the next documents to embed, whole documents only, about maxChunks chunks (default 256; at least one
 * document), with the text of each chunk. A document whose blobs cannot be read or chunked into the count index.db
 * holds is recorded as failed (it is tried again when its key changes) and left out. pending counts every document
 * and chunk still to embed after this call's deletions, this batch included.
 *
 * Reads index.db in one read snapshot and requires it usable, as readIndex does: an unusable index gives no work and
 * deletes nothing, since what it holds cannot be told. Opens or creates vectors.db. Throws InvalidArgument for bad
 * options, and what the two files and the blobs throw: StoreTooNew, Corrupt, StorageFailed, Busy.
 */
export function storePlanVectors(
  ctx: CallContext,
  options: { model: string; maxTier: "open" | "personal"; maxChunks?: number },
): { work: VectorWork[]; pending: { documents: number; chunks: number } } {
  const { model, maxTier } = options;
  const maxChunks = options.maxChunks ?? PLAN_CHUNKS;
  if (typeof model !== "string" || model === "") throw invalidArgument("a plan needs a model name");
  if (maxTier !== "open" && maxTier !== "personal") throw invalidArgument('a plan\'s maxTier is "open" or "personal"');
  if (!Number.isSafeInteger(maxChunks) || maxChunks < 1) throw invalidArgument("maxChunks must be a positive integer");
  const db = ctx.vectors();
  let stored: Map<string, StoredRow>;
  try {
    alignMeta(db, model);
    stored = readStored(db);
  } catch (error) {
    throw vectorsError(error);
  }
  const found = readIndex(ctx, (index) => compareWithIndex(index, stored, tiersUpTo(maxTier), maxChunks));
  if (found.found === null) return { work: [], pending: { documents: 0, chunks: 0 } };
  const { drop, wanted, pending } = found.found;
  const unreadable: { doc: Wanted; note: string }[] = [];
  const work: VectorWork[] = [];
  for (const doc of wanted) {
    const texts = chunkTexts(ctx.paths.blobs, doc);
    if ("note" in texts) unreadable.push({ doc, note: texts.note });
    else work.push({ scope: doc.scope, docId: doc.docId, key: doc.key, texts: texts.texts });
  }
  try {
    withImmediateTransaction(
      db,
      () => {
        requireCurrentVersion(db, VECTORS_SCHEMA);
        const remove = db.prepare("DELETE FROM doc_vectors WHERE rowid = ?");
        for (const rowid of drop) remove.run(rowid);
        for (const { doc, note } of unreadable) writeRow(db, doc, { failed: note });
      },
      vectorsError,
    );
  } catch (error) {
    throw vectorsError(error);
  }
  for (const { doc } of unreadable) {
    pending.documents--;
    pending.chunks -= doc.key.chunks;
  }
  return { work, pending };
}

/** Bring meta to model and the code's revisions, deleting every row first when any of them differs. */
function alignMeta(db: DatabaseSync, model: string): void {
  if (withReadSnapshot(db, () => alignedWith(readMeta(db), model))) return;
  withImmediateTransaction(
    db,
    () => {
      requireCurrentVersion(db, VECTORS_SCHEMA);
      if (alignedWith(readMeta(db), model)) return;
      db.exec("DELETE FROM doc_vectors; DELETE FROM meta;");
      const put = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
      put.run("model", model);
      put.run("embed_rev", EMBED_REV);
      put.run("chunker_rev", CHUNKER_REV);
    },
    vectorsError,
  );
}

/** Every row's key and rowid, without the vectors, in one read snapshot. */
function readStored(db: DatabaseSync): Map<string, StoredRow> {
  return withReadSnapshot(db, () => {
    requireCurrentVersion(db, VECTORS_SCHEMA);
    const rows = db
      .prepare("SELECT rowid, scope, doc_id, text_hash, outline_hash, title, source, chunks FROM doc_vectors")
      .all();
    return new Map(
      rows.map((row) => [
        eligibleKey(String(row.scope), String(row.doc_id)),
        { rowid: Number(row.rowid), key: keyOf(row) },
      ]),
    );
  });
}

function keyOf(row: Record<string, unknown>): VectorKey {
  return {
    textHash: String(row.text_hash),
    outlineHash: String(row.outline_hash),
    title: String(row.title),
    source: String(row.source),
    chunks: Number(row.chunks),
  };
}

/** A document the plan will embed. */
type Wanted = { scope: string; docId: string; key: VectorKey };

/**
 * Inside the index snapshot: walk the indexed documents of the allowed tiers once, in key order, against the stored
 * rows. A document whose row matches is done; one without a row or with a row of another key is pending (and its row,
 * if any, is dropped). Rows no matching document claims are dropped too. The first documents pending that fit maxChunks
 * become wanted. Documents without chunks have nothing to embed and are neither pending nor kept.
 */
function compareWithIndex(
  index: DatabaseSync,
  stored: ReadonlyMap<string, StoredRow>,
  tiers: readonly string[],
  maxChunks: number,
): { drop: number[]; wanted: Wanted[]; pending: { documents: number; chunks: number } } {
  const claimed = new Set<string>();
  const wanted: Wanted[] = [];
  const pending = { documents: 0, chunks: 0 };
  let taken = 0;
  const marks = tiers.map(() => "?").join(", ");
  const rows = index
    .prepare(
      `SELECT scope, doc_id, text_hash, outline_hash, title, source, chunks FROM docs
        WHERE status = 'indexed' AND chunks > 0 AND tier IN (${marks}) ORDER BY scope, doc_id`,
    )
    .iterate(...tiers);
  for (const row of rows) {
    const scope = String(row.scope);
    const docId = String(row.doc_id);
    const key = keyOf(row);
    const have = stored.get(eligibleKey(scope, docId));
    if (have !== undefined && sameKey(have.key, key)) {
      claimed.add(eligibleKey(scope, docId));
      continue;
    }
    pending.documents++;
    pending.chunks += key.chunks;
    if (taken < maxChunks) {
      wanted.push({ scope, docId, key });
      taken += key.chunks;
    }
  }
  const drop = [...stored].filter(([id]) => !claimed.has(id)).map(([, row]) => row.rowid);
  return { drop, wanted, pending };
}

/** The embedded text of one chunk (EMBED_REV): its heading lines joined with " / ", a newline, then its stored text. */
function embeddedText(title: string, source: string, headings: readonly string[], body: string): string {
  return `${headingText(title, source, headings).split("\n").join(" / ")}\n${body}`;
}

/**
 * The text of every chunk of a document, chunked as the index chunked it (chunkDocument over the blobs the key names),
 * or why that cannot be done: a blob that is missing, damaged or not UTF-8, an outline that does not fit, or a chunk
 * count other than the key's. A StorageFailed of a blob is the store's failure and propagates.
 */
function chunkTexts(blobs: string, doc: Wanted): { texts: string[] } | { note: string } {
  try {
    const bytes = getBlob(blobs, doc.key.textHash);
    const outline = parseOutline(decodeStrict(getBlob(blobs, doc.key.outlineHash)));
    const parts = chunkDocument(bytes, outline);
    if (parts.length !== doc.key.chunks) return { note: "ChunkCount" };
    const headings = new Map<number, string[]>();
    return {
      texts: parts.map((chunk) => {
        let path = headings.get(chunk.section);
        if (path === undefined) {
          path = headingPath(outline, chunk.section);
          headings.set(chunk.section, path);
        }
        return embeddedText(doc.key.title, doc.key.source, path, decodeStrict(bytes.subarray(chunk.start, chunk.end)));
      }),
    };
  } catch (error) {
    if (error instanceof StoreError && error.code !== "StorageFailed") return { note: error.code };
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/** What apply keeps of one document: its vectors, one per chunk, or why none could be made. */
type Embedded = { scope: string; docId: string; key: VectorKey } & (
  | { vectors: readonly Float32Array[] }
  | { failed: string }
);

/**
 * Keep the vectors of documents just embedded. A document is written only if meta still names model and the code's
 * revisions and index.db still holds the document under the same key; otherwise it is skipped and counted in stale. A
 * document that comes with a failure, or whose vectors do not have the length the stored ones have (the model changed
 * under its name), is written as failed with the reason: written counts rows with vectors (chunks, their chunks),
 * failed the rows without.
 * Idempotent: applying the same result twice leaves one row per document. vectors must hold one vector per chunk of its
 * key, all of one length of at most KERNEL_MAX_DIMS, which is a caller's mistake otherwise (InvalidArgument).
 */
export function storeApplyVectors(
  ctx: CallContext,
  result: { model: string; documents: readonly Embedded[] },
): { written: number; chunks: number; failed: number; stale: number } {
  if (typeof result.model !== "string" || result.model === "") throw invalidArgument("an apply needs a model name");
  for (const doc of result.documents) checkEmbedded(doc);
  if (result.documents.length === 0) return { written: 0, chunks: 0, failed: 0, stale: 0 };
  const db = ctx.vectors();
  const held = readIndex(ctx, (index) => {
    const row = index.prepare(
      "SELECT text_hash, outline_hash, title, source, chunks FROM docs WHERE scope = ? AND doc_id = ? AND status = 'indexed'",
    );
    return result.documents.map((doc) => {
      const found = row.get(doc.scope, doc.docId);
      return found !== undefined && sameKey(keyOf(found), doc.key);
    });
  }).found;
  const counts = { written: 0, chunks: 0, failed: 0, stale: 0 };
  try {
    withImmediateTransaction(
      db,
      () => {
        requireCurrentVersion(db, VECTORS_SCHEMA);
        const meta = readMeta(db);
        const aligned = alignedWith(meta, result.model);
        let dims = Number(meta.get("dims") ?? 0);
        result.documents.forEach((doc, i) => {
          if (!aligned || held?.[i] !== true) {
            counts.stale++;
            return;
          }
          if ("failed" in doc) {
            writeRow(db, { scope: doc.scope, docId: doc.docId, key: doc.key }, { failed: doc.failed });
            counts.failed++;
            return;
          }
          const length = doc.vectors[0]?.length ?? 0;
          if (dims === 0) {
            dims = paddedDims(length);
            db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('dims', ?)").run(String(dims));
          }
          const blob = vectorBlob(doc.vectors, dims);
          if (blob === null) {
            const note = `vectors of ${length} numbers, where the stored ones have ${dims}`;
            writeRow(db, { scope: doc.scope, docId: doc.docId, key: doc.key }, { failed: note });
            counts.failed++;
            return;
          }
          writeRow(db, { scope: doc.scope, docId: doc.docId, key: doc.key }, { blob });
          counts.written++;
          counts.chunks += doc.key.chunks;
        });
      },
      vectorsError,
    );
  } catch (error) {
    throw vectorsError(error);
  }
  return counts;
}

function checkEmbedded(doc: Embedded): void {
  if ("failed" in doc) return;
  const length = doc.vectors[0]?.length ?? 0;
  const consistent = doc.vectors.length === doc.key.chunks && doc.vectors.every((vector) => vector.length === length);
  if (!consistent || length === 0 || length > KERNEL_MAX_DIMS) {
    throw invalidArgument(
      `the vectors of ${doc.docId} are not one of equal length, at most ${KERNEL_MAX_DIMS}, for each chunk`,
    );
  }
}

/**
 * The blob of a document: its quantized vectors in ordinal order, each dims signed bytes, then one float32 inverse
 * norm per chunk, little-endian. null when a vector is longer than dims or all zeros.
 */
function vectorBlob(vectors: readonly Float32Array[], dims: number): Uint8Array | null {
  const blob = new Uint8Array(vectors.length * (dims + 4));
  const view = new DataView(blob.buffer);
  for (const [i, vector] of vectors.entries()) {
    const quantized = vector.length > dims ? null : quantize(vector, dims);
    if (quantized === null) return null;
    blob.set(new Uint8Array(quantized.q.buffer), i * dims);
    view.setFloat32(vectors.length * dims + i * 4, quantized.inv, true);
  }
  return blob;
}

/** Write one document's row, replacing any: vectors, or a failure with its reason. */
function writeRow(
  db: DatabaseSync,
  doc: { scope: string; docId: string; key: VectorKey },
  body: { blob: Uint8Array } | { failed: string },
): void {
  const { key } = doc;
  db.prepare(
    `INSERT OR REPLACE INTO doc_vectors(scope, doc_id, text_hash, outline_hash, title, source, status, note, chunks, vectors)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    doc.scope,
    doc.docId,
    key.textHash,
    key.outlineHash,
    key.title,
    key.source,
    "blob" in body ? "embedded" : "failed",
    "blob" in body ? null : body.failed,
    key.chunks,
    "blob" in body ? body.blob : null,
  );
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

/**
 * A scan's question: the vector of the model, how many chunks to keep, and the documents it may take them from, by
 * scope and id, each with the key index.db holds for it (a row of another key is a vector of other text, so it is left
 * out).
 */
type VectorQuery = {
  model: string;
  vector: Float32Array;
  limit: number;
  eligible: ReadonlyMap<string, VectorKey>;
};

/** A chunk the scan kept, with its score: the dot product of the quantized vectors times the chunk's inverse norm. */
type ScannedChunk = { scope: string; docId: string; ordinal: number; score: number };

type VectorScan = { applied: true; chunks: ScannedChunk[] } | { applied: false; reason: string };

/** Higher score first, then scope, document id and ordinal ascending. The ids are ASCII, so this is SQLite's order. */
function compareScanned(a: ScannedChunk, b: ScannedChunk): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.scope !== b.scope) return a.scope < b.scope ? -1 : 1;
  if (a.docId !== b.docId) return a.docId < b.docId ? -1 : 1;
  return a.ordinal - b.ordinal;
}

/**
 * Score every chunk of the eligible documents against the query and keep the best limit, in order. Reads vectors.db
 * through the handle's open connection or a read-only peek, never creating it, in one read snapshot, a row at a time:
 * no vectors are cached in the process, since an MCP server per agent session each holding them would cost more than
 * a scan from SQLite's page cache. Not applied, with the reason, when the file is absent or empty, belongs to another
 * model, was made by other revisions of the code, holds vectors of another length than the query's, or cannot be used
 * (newer than this code, damaged, locked): a search then goes on with its lexical lists. Another error propagates.
 */
export function scanVectors(ctx: CallContext, query: VectorQuery): VectorScan {
  const opened = ctx.openedVectors();
  let db: DatabaseSync | null;
  try {
    db = opened ?? peekVectorsDb(ctx.paths.vectors, { check: ctx.check });
  } catch (error) {
    return unusable(error);
  }
  if (db === null) return { applied: false, reason: NO_VECTORS };
  try {
    return withReadSnapshot(db, () => {
      const connection = db;
      requireCurrentVersion(connection, VECTORS_SCHEMA);
      return scan(connection, query);
    });
  } catch (error) {
    return unusable(error);
  } finally {
    if (opened === null) db.close();
  }
}

const NO_VECTORS = "no vectors yet (agent-whisker index embed makes them)";

/** A scan that cannot go on: the reason of a StoreError of vectors.db, or the error itself when it is something else. */
function unusable(error: unknown): VectorScan {
  const mapped = vectorsError(error);
  if (mapped instanceof StoreError) return { applied: false, reason: mapped.message };
  throw mapped;
}

function scan(db: DatabaseSync, query: VectorQuery): VectorScan {
  const meta = readMeta(db);
  const dims = Number(meta.get("dims") ?? 0);
  if (!meta.has("model") || dims === 0) return { applied: false, reason: NO_VECTORS };
  if (meta.get("model") !== query.model) {
    return { applied: false, reason: `the vectors are of the model ${meta.get("model")}, not ${query.model}` };
  }
  if (!alignedWith(meta, query.model)) {
    return {
      applied: false,
      reason: "the vectors were made by other revisions of the code (agent-whisker index embed makes them again)",
    };
  }
  if (paddedDims(query.vector.length) !== dims) {
    return {
      applied: false,
      reason: `the query vector has ${query.vector.length} numbers and the stored vectors ${dims}`,
    };
  }
  const quantized = quantize(query.vector, dims);
  if (quantized === null) return { applied: false, reason: "the query vector is all zeros" };
  setKernelQuery(quantized.q);
  const kept = new Best(query.limit);
  const rows = db
    .prepare(
      "SELECT scope, doc_id, text_hash, outline_hash, title, source, chunks, vectors FROM doc_vectors WHERE status = 'embedded'",
    )
    .iterate();
  for (const row of rows) {
    const scope = String(row.scope);
    const docId = String(row.doc_id);
    const key = keyOf(row);
    const wanted = query.eligible.get(eligibleKey(scope, docId));
    const blob = row.vectors;
    if (wanted === undefined || !sameKey(wanted, key) || !(blob instanceof Uint8Array)) continue;
    if (blob.byteLength !== key.chunks * (dims + 4)) continue;
    const scores = scoreRows(blob, key.chunks, dims);
    for (let ordinal = 0; ordinal < key.chunks; ordinal++)
      kept.offer({ scope, docId, ordinal, score: scores[ordinal] ?? 0 });
  }
  return { applied: true, chunks: kept.result() };
}

/**
 * The best limit chunks seen, by compareScanned. Offers below the score of the limit-th best seen so far cannot reach
 * the end result and are not kept; the list is cut back to limit whenever it holds four times that.
 */
class Best {
  readonly #limit: number;
  #items: ScannedChunk[] = [];
  #floor = Number.NEGATIVE_INFINITY;

  constructor(limit: number) {
    this.#limit = limit;
  }

  offer(item: ScannedChunk): void {
    if (item.score < this.#floor) return;
    this.#items.push(item);
    if (this.#items.length >= 4 * this.#limit) this.#cut();
  }

  result(): ScannedChunk[] {
    this.#cut();
    return this.#items;
  }

  #cut(): void {
    this.#items.sort(compareScanned);
    if (this.#items.length > this.#limit) this.#items.length = this.#limit;
    if (this.#items.length === this.#limit) this.#floor = this.#items[this.#limit - 1]?.score ?? this.#floor;
  }
}
