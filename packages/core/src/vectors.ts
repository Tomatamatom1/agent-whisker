// Keeps the document vectors of the semantic stage in derived/vectors.db and scans them: what to embed next (plan),
// what was embedded (apply), what is held (status) and which chunks lie nearest a query vector (scan). It never calls
// the endpoint: embed.ts does that, vector-sync.ts joins the two, search.ts fuses the scan with the lexical lists.
// A row stands for an indexed document only while its key (text_hash, outline_hash, title, source, chunks) equals the
// index.db docs row's and meta holds the code's revisions, the model and the passage template the text was made with.
// Nothing else is trusted, so a lexical rebuild keeps every vector, and a changed document, a renamed file, another
// chunker, another model or another passage template loses exactly the vectors that are wrong. Every function here is
// synchronous, and none holds a store handle across a network wait.
import type { DatabaseSync } from "node:sqlite";
import { getBlob } from "./blobs.ts";
import { CHUNKER_REV, chunkDocument, headingPath } from "./chunk.ts";
import type { CallContext } from "./context.ts";
import {
  derivedDbError,
  peekIndexDb,
  peekVectorsDb,
  requireCurrentVersion,
  withImmediateTransaction,
  withReadSnapshot,
  withRepairHint,
} from "./db.ts";
import { DEFAULT_PASSAGE_TEMPLATE, fillTemplate, templateProblem } from "./embed.ts";
import { invalidArgument, StoreError } from "./errors.ts";
import { decodeStrict, parseOutline } from "./extract.ts";
import { tiersUpTo } from "./ids.ts";
import { headingText, readIndex } from "./index-db.ts";
import { INDEX_SCHEMA, type Schema, VECTORS_SCHEMA } from "./schema.ts";
import { KERNEL_MAX_DIMS, scoreRows, setKernelQuery } from "./vector-kernel.ts";

/**
 * Revision of what a vector is made of: the embedded text of a chunk (the passage template filled with its heading
 * lines joined with " / " and its stored text, not the index view; by default the heading line, a newline, the text)
 * and the quantization (L2-normalized, then q[j] = round(x[j] * 127 / max|x|) as signed bytes, with the inverse norm of
 * q as a float32). A change to either raises it, which drops every vector at the next plan. meta also holds
 * CHUNKER_REV, so a new chunker does the same. e2 also records meta's dims as the vectors' exact length, where e1 could
 * leave the width a vector is padded to (32 for vectors of 31 numbers), so a file of e1 is made again.
 */
export const EMBED_REV = "e2";

/** Chunks a plan asks for by default: about 256, taken as whole documents (a plan holds at least one). */
export const PLAN_CHUNKS = 256;

/** Everything the embedded text of a document was built from, and what a stored row must equal to stand for it. */
export type VectorKey = { textHash: string; outlineHash: string; title: string; source: string; chunks: number };

/** One document to embed: its key as index.db holds it, and the text of each chunk in ordinal order. */
export type VectorWork = { scope: string; docId: string; key: VectorKey; texts: string[] };

/**
 * What vectors.db holds. present is false for no file, and for a file no plan has touched (it names no model yet), which
 * holds nothing; dims is 0 from the first plan to the first vector. passage is the template the vectors were made with:
 * DEFAULT_PASSAGE_TEMPLATE for a file with no passage row, which every file made before templates existed is.
 */
export type VectorStatus =
  | { present: false }
  | {
      present: true;
      model: string;
      passage: string;
      dims: number;
      /** meta names the code's revisions, both of them. */
      current: boolean;
      /** Rows with status embedded, and their chunks. */
      documents: number;
      chunks: number;
      /** Rows with status embedded whose text was cut before the endpoint answered it (SHORTENED). */
      shortened: number;
      /** Rows with status failed. */
      failed: number;
    };

/**
 * The note of an embedded row a chunk of which was embedded from its first part, because the endpoint would not answer
 * its whole text: a failed row's note is its reason, an embedded row's is this or NULL.
 */
const SHORTENED = "shortened";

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

/**
 * The bytes a stored vector of length numbers takes: length rounded up to a multiple of 16, which the kernel reads in.
 * meta's dims is the length itself, so a vector of another length is told apart even when it pads to the same width.
 */
function paddedDims(length: number): number {
  return Math.ceil(length / 16) * 16;
}

/**
 * x as signed bytes of length width (the tail zero): q[j] = round(x[j] * 127 / max|x|), and the float32 inverse of q's
 * norm, so that dot(query, q) * inv orders chunks as cosine does. null for a vector of zeros. x.length <= width.
 */
function quantize(x: Float32Array, width: number): { q: Int8Array; inv: number } | null {
  let max = 0;
  for (const value of x) max = Math.max(max, Math.abs(value));
  if (!(max > 0)) return null;
  const q = new Int8Array(width);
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

/** Whether meta names the code's revisions, both of them. */
function revisionsCurrent(meta: ReadonlyMap<string, string>): boolean {
  return meta.get("embed_rev") === EMBED_REV && meta.get("chunker_rev") === CHUNKER_REV;
}

/** The passage template meta names: the default for a file with no passage row, made before templates existed. */
function passageOf(meta: ReadonlyMap<string, string>): string {
  return meta.get("passage") ?? DEFAULT_PASSAGE_TEMPLATE;
}

/** What a vectors.db was made with, as VectorStatus gives it: all that vectorFit asks of it. */
type Made = Pick<Extract<VectorStatus, { present: true }>, "model" | "passage" | "current">;

/** What meta names the vectors were made with; model is "" for a file no plan has touched. */
function madeOf(meta: ReadonlyMap<string, string>): Made {
  return { model: meta.get("model") ?? "", passage: passageOf(meta), current: revisionsCurrent(meta) };
}

/**
 * How stored vectors stand to the settings wanted: fits (the model, the passage template and the code's revisions are
 * those wanted), or the first of other-model, other-passage and other-revisions that does not hold, in that order. The
 * one place the question is decided: a plan, an apply and a scan act on it, and the command line words it.
 */
export type VectorFit = "fits" | "other-model" | "other-passage" | "other-revisions";

/** How vectors made as made (a VectorStatus that is present, or meta's own) stand to wanted: a VectorFit. Pure. */
export function vectorFit(made: Made, wanted: { model: string; passage: string }): VectorFit {
  if (made.model !== wanted.model) return "other-model";
  if (made.passage !== wanted.passage) return "other-passage";
  return made.current ? "fits" : "other-revisions";
}

/**
 * Whether meta names model, passage and both of the code's revisions: what a plan makes it, and apply and scan require.
 * An absent passage row is the default template, so the vectors of a store made before templates stay valid.
 */
function alignedWith(meta: ReadonlyMap<string, string>, model: string, passage: string): boolean {
  return vectorFit(madeOf(meta), { model, passage }) === "fits";
}

/**
 * store.vectorStatus(): read-only, and never creates the file, as indexStatus never creates index.db: the handle's open
 * vectors.db connection if it has one, otherwise a read-only peek (absent, empty or older: { present: false }) closed
 * afterwards. One read snapshot. Throws StoreTooNew, Corrupt (naming the repair), StorageFailed or Busy.
 */
export function storeVectorStatus(ctx: CallContext): VectorStatus {
  try {
    return (
      readVectorsDb(ctx, (db): VectorStatus => {
        const meta = readMeta(db);
        if (!meta.has("model")) return { present: false };
        const count = (status: string) =>
          db
            .prepare("SELECT count(*) AS n, coalesce(sum(chunks), 0) AS chunks FROM doc_vectors WHERE status = ?")
            .get(status);
        const embedded = count("embedded");
        const shortened = db
          .prepare("SELECT count(*) AS n FROM doc_vectors WHERE status = 'embedded' AND note = ?")
          .get(SHORTENED);
        const { model, passage, current } = madeOf(meta);
        return {
          present: true,
          model,
          passage,
          dims: Number(meta.get("dims") ?? 0),
          current,
          documents: Number(embedded?.n ?? 0),
          chunks: Number(embedded?.chunks ?? 0),
          shortened: Number(shortened?.n ?? 0),
          failed: Number(count("failed")?.n ?? 0),
        };
      }) ?? { present: false }
    );
  } catch (error) {
    throw vectorsError(error);
  }
}

/**
 * What read makes of a database in one read snapshot, after the file's version is checked: on the handle's open
 * connection (opened) when it has one, otherwise on a read-only peek of the file, which is closed afterwards; null when
 * the file is absent, empty or older, which a peek never creates. Errors propagate as they are, for the caller to word.
 */
function readPeeked<T extends object>(
  opened: DatabaseSync | null,
  peek: () => DatabaseSync | null,
  schema: Schema,
  read: (db: DatabaseSync) => T,
): T | null {
  const db = opened ?? peek();
  if (db === null) return null;
  try {
    return withReadSnapshot(db, () => {
      requireCurrentVersion(db, schema);
      return read(db);
    });
  } finally {
    if (opened === null) db.close();
  }
}

/** readPeeked on vectors.db. */
function readVectorsDb<T extends object>(ctx: CallContext, read: (db: DatabaseSync) => T): T | null {
  return readPeeked(
    ctx.openedVectors(),
    () => peekVectorsDb(ctx.paths.vectors, { check: ctx.check }),
    VECTORS_SCHEMA,
    read,
  );
}

/** A stored row without its vectors: what a plan compares with index.db. */
type StoredRow = { scope: string; docId: string; key: VectorKey };

/**
 * One planning step, synchronous: bring meta to (model, passage, EMBED_REV, CHUNKER_REV), deleting every row when any
 * differs; delete the rows whose document is no longer indexed, is past maxTier, has no chunks or no longer matches its
 * key, each only if it still has the key the plan read (the rowid alone could be another writer's new row); then return
 * the next documents to embed, whole documents only, about maxChunks chunks (default 256; at least one document), with
 * the text of each chunk: the passage template filled with its heading line and its text. retry first deletes the
 * failed rows and the embedded rows marked shortened, so their documents are pending again. A document
 * whose blobs cannot be read or chunked into the count index.db holds is recorded as failed (it is tried again when its
 * key changes) and left out. pending counts every document and chunk still to embed after this call's deletions, this
 * batch included.
 *
 * Reads index.db in one read snapshot and requires it usable, as readIndex does: an unusable index gives no work and
 * deletes nothing, since what it holds cannot be told. Opens or creates vectors.db. Throws InvalidArgument for bad
 * options (a passage that is not a passage template included), and what the two files and the blobs throw:
 * StoreTooNew, Corrupt, StorageFailed, Busy.
 */
export function storePlanVectors(
  ctx: CallContext,
  options: {
    model: string;
    passage: string;
    maxTier: "open" | "personal";
    maxChunks?: number;
    retry?: boolean;
    skip?: ReadonlySet<string>;
  },
): { work: VectorWork[]; pending: { documents: number; chunks: number } } {
  const { model, passage, maxTier } = options;
  const maxChunks = options.maxChunks ?? PLAN_CHUNKS;
  if (typeof model !== "string" || model === "") throw invalidArgument("a plan needs a model name");
  checkPassage(passage);
  if (maxTier !== "open" && maxTier !== "personal") throw invalidArgument('a plan\'s maxTier is "open" or "personal"');
  if (!Number.isSafeInteger(maxChunks) || maxChunks < 1) throw invalidArgument("maxChunks must be a positive integer");
  if (options.retry !== undefined && typeof options.retry !== "boolean")
    throw invalidArgument("retry must be true or false");
  const db = ctx.vectors();
  let stored: Map<string, StoredRow>;
  try {
    alignMeta(db, model, passage);
    if (options.retry === true) forgetUnfinished(db);
    stored = readStored(db);
  } catch (error) {
    throw vectorsError(error);
  }
  const found = readIndex(ctx, (index) => compareWithIndex(index, stored, tiersUpTo(maxTier), maxChunks, options.skip));
  if (found.found === null) return { work: [], pending: { documents: 0, chunks: 0 } };
  const { drop, wanted, pending } = found.found;
  const unreadable: { doc: Wanted; note: string }[] = [];
  const work: VectorWork[] = [];
  for (const doc of wanted) {
    const texts = chunkTexts(ctx.paths.blobs, doc, passage);
    if ("note" in texts) unreadable.push({ doc, note: texts.note });
    else work.push({ scope: doc.scope, docId: doc.docId, key: doc.key, texts: texts.texts });
  }
  try {
    withImmediateTransaction(
      db,
      () => {
        requireCurrentVersion(db, VECTORS_SCHEMA);
        const remove = db.prepare(
          `DELETE FROM doc_vectors WHERE scope = ? AND doc_id = ? AND text_hash = ? AND outline_hash = ? AND title = ?
             AND source = ? AND chunks = ?`,
        );
        for (const { scope, docId, key } of drop) {
          remove.run(scope, docId, key.textHash, key.outlineHash, key.title, key.source, key.chunks);
        }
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

/**
 * store.vectorPending(): what a plan for model, passage and maxTier would still embed, counted without writing anything
 * and without creating vectors.db or index.db. It is the plan's own comparison (compareWithIndex) of the indexed
 * documents of the tiers up to maxTier with the stored rows' keys, run read-only on the handle's open connections or
 * read-only peeks. Every stored row counts as missing when vectors.db is absent or empty, or was made for another
 * model, passage template or revision of the code (a plan deletes them all); a failed row counts as done, as in a plan.
 * A document whose blobs a plan finds unreadable is counted here, since only reading them tells; index.db is read as it
 * stands, so documents a sync would add are not counted, and an absent or empty index has none. Throws InvalidArgument
 * for bad options, StoreTooNew, Corrupt (naming the repair), StorageFailed or Busy.
 */
export function storeVectorPending(
  ctx: CallContext,
  options: { model: string; passage: string; maxTier: "open" | "personal" },
): { documents: number; chunks: number } {
  const { model, passage, maxTier } = options;
  if (typeof model !== "string" || model === "") throw invalidArgument("a pending count needs a model name");
  checkPassage(passage);
  if (maxTier !== "open" && maxTier !== "personal") throw invalidArgument('maxTier is "open" or "personal"');
  const stored = storedUnder(ctx, model, passage);
  try {
    return (
      readPeeked(
        ctx.openedIndex(),
        () => peekIndexDb(ctx.paths.index, { check: ctx.check }),
        INDEX_SCHEMA,
        (index) => compareWithIndex(index, stored, tiersUpTo(maxTier), 0).pending,
      ) ?? { documents: 0, chunks: 0 }
    );
  } catch (error) {
    throw withRepairHint(derivedDbError(error, "index.db"));
  }
}

/**
 * The stored rows a plan for model and passage would keep: all of them when vectors.db holds vectors made for that
 * model, passage template and the code's revisions, none otherwise, or when the file is absent. Reads through the
 * handle's open connection or a read-only peek, which is closed afterwards; never creates the file.
 */
function storedUnder(ctx: CallContext, model: string, passage: string): Map<string, StoredRow> {
  try {
    return (
      readVectorsDb(ctx, (db) =>
        alignedWith(readMeta(db), model, passage) ? storedRows(db) : new Map<string, StoredRow>(),
      ) ?? new Map<string, StoredRow>()
    );
  } catch (error) {
    throw vectorsError(error);
  }
}

/** A passage that is no passage template is a caller's mistake: its vectors would hold none of the chunk's text. */
function checkPassage(passage: unknown): asserts passage is string {
  const problem = typeof passage === "string" ? templateProblem(passage, "passage") : "must be a string";
  if (problem !== null) throw invalidArgument(`a passage template ${problem}`);
}

/**
 * Bring meta to model, passage and the code's revisions, deleting every row first when any of them differs. The
 * default passage template has no row, which is how a file made before templates existed already reads.
 */
function alignMeta(db: DatabaseSync, model: string, passage: string): void {
  if (withReadSnapshot(db, () => alignedWith(readMeta(db), model, passage))) return;
  withImmediateTransaction(
    db,
    () => {
      requireCurrentVersion(db, VECTORS_SCHEMA);
      if (alignedWith(readMeta(db), model, passage)) return;
      db.exec("DELETE FROM doc_vectors; DELETE FROM meta;");
      const put = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
      put.run("model", model);
      put.run("embed_rev", EMBED_REV);
      put.run("chunker_rev", CHUNKER_REV);
      if (passage !== DEFAULT_PASSAGE_TEMPLATE) put.run("passage", passage);
    },
    vectorsError,
  );
}

/** Delete the failed rows and the embedded rows marked shortened, so that the next comparison finds them pending. */
function forgetUnfinished(db: DatabaseSync): void {
  withImmediateTransaction(
    db,
    () => {
      requireCurrentVersion(db, VECTORS_SCHEMA);
      db.prepare("DELETE FROM doc_vectors WHERE status = 'failed' OR (status = 'embedded' AND note = ?)").run(
        SHORTENED,
      );
    },
    vectorsError,
  );
}

/** Every row's scope, id and key, without the vectors, in one read snapshot. */
function readStored(db: DatabaseSync): Map<string, StoredRow> {
  return withReadSnapshot(db, () => {
    requireCurrentVersion(db, VECTORS_SCHEMA);
    return storedRows(db);
  });
}

/** Every row's scope, id and key, without the vectors, inside a read snapshot the caller holds. */
function storedRows(db: DatabaseSync): Map<string, StoredRow> {
  const rows = db
    .prepare("SELECT scope, doc_id, text_hash, outline_hash, title, source, chunks FROM doc_vectors")
    .all();
  return new Map(
    rows.map((row) => {
      const stored = { scope: String(row.scope), docId: String(row.doc_id), key: keyOf(row) };
      return [eligibleKey(stored.scope, stored.docId), stored];
    }),
  );
}

/** The key of a docs row (index.db) or a doc_vectors row (vectors.db): they name its five fields alike. */
export function keyOf(row: Record<string, unknown>): VectorKey {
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
  skip?: ReadonlySet<string>,
): { drop: StoredRow[]; wanted: Wanted[]; pending: { documents: number; chunks: number } } {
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
    const id = eligibleKey(scope, docId);
    const have = stored.get(id);
    if (have !== undefined && sameKey(have.key, key)) {
      claimed.add(id);
      continue;
    }
    pending.documents++;
    pending.chunks += key.chunks;
    if (taken < maxChunks && !skip?.has(id)) {
      wanted.push({ scope, docId, key });
      taken += key.chunks;
    }
  }
  const drop = [...stored].filter(([id]) => !claimed.has(id)).map(([, row]) => row);
  return { drop, wanted, pending };
}

/**
 * The embedded text of one chunk (EMBED_REV): the passage template filled with the chunk's heading lines joined with
 * " / " and its stored text. The default template makes the heading line, a newline, then the text.
 */
function embeddedText(
  passage: string,
  title: string,
  source: string,
  headings: readonly string[],
  body: string,
): string {
  return fillTemplate(passage, { title: headingText(title, source, headings).split("\n").join(" / "), text: body });
}

/**
 * The text of every chunk of a document, chunked as the index chunked it (chunkDocument over the blobs the key names),
 * or why that cannot be done: a blob that is missing, damaged or not UTF-8, an outline that does not fit, or a chunk
 * count other than the key's. A StorageFailed of a blob is the store's failure and propagates.
 */
function chunkTexts(blobs: string, doc: Wanted, passage: string): { texts: string[] } | { note: string } {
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
        return embeddedText(
          passage,
          doc.key.title,
          doc.key.source,
          path,
          decodeStrict(bytes.subarray(chunk.start, chunk.end)),
        );
      }),
    };
  } catch (error) {
    if (error instanceof StoreError && error.code !== "StorageFailed") return { note: error.code };
    throw error;
  }
}

/**
 * What apply keeps of one document: its vectors, one per chunk, and whether any of them was made from the first part of
 * its chunk's text (shortened); or why none could be made.
 */
export type EmbeddedDocument = { scope: string; docId: string; key: VectorKey } & (
  | { vectors: readonly Float32Array[]; shortened: boolean }
  | { failed: string }
);

/**
 * Keep the vectors of documents just embedded. A document is written only if meta still names model, passage and the
 * code's revisions and index.db still holds the document under the same key; otherwise it is skipped and counted in
 * stale. A document that comes with a failure, or whose vectors do not have the length the stored ones have (the model
 * changed under its name), is written as failed with the reason: written counts rows with vectors (chunks, their
 * chunks; shortened, those of them marked SHORTENED), failed the rows without.
 * Idempotent: applying the same result twice leaves one row per document. vectors must hold one vector per chunk of its
 * key, all of one length of at most KERNEL_MAX_DIMS, which is a caller's mistake otherwise (InvalidArgument).
 */
export function storeApplyVectors(
  ctx: CallContext,
  result: { model: string; passage: string; documents: readonly EmbeddedDocument[] },
): { written: number; chunks: number; shortened: number; failed: number; stale: number } {
  if (typeof result.model !== "string" || result.model === "") throw invalidArgument("an apply needs a model name");
  checkPassage(result.passage);
  for (const doc of result.documents) checkEmbedded(doc);
  if (result.documents.length === 0) return { written: 0, chunks: 0, shortened: 0, failed: 0, stale: 0 };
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
  const counts = { written: 0, chunks: 0, shortened: 0, failed: 0, stale: 0 };
  try {
    withImmediateTransaction(
      db,
      () => {
        requireCurrentVersion(db, VECTORS_SCHEMA);
        const meta = readMeta(db);
        const aligned = alignedWith(meta, result.model, result.passage);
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
            dims = length;
            db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('dims', ?)").run(String(dims));
          }
          const blob = vectorBlob(doc.vectors, dims);
          if (blob === null) {
            const note = `vectors of ${length} numbers, where the stored ones have ${dims}`;
            writeRow(db, { scope: doc.scope, docId: doc.docId, key: doc.key }, { failed: note });
            counts.failed++;
            return;
          }
          writeRow(db, { scope: doc.scope, docId: doc.docId, key: doc.key }, { blob, shortened: doc.shortened });
          counts.written++;
          counts.chunks += doc.key.chunks;
          if (doc.shortened) counts.shortened++;
        });
      },
      vectorsError,
    );
  } catch (error) {
    throw vectorsError(error);
  }
  return counts;
}

function checkEmbedded(doc: EmbeddedDocument): void {
  if ("failed" in doc) return;
  if (typeof doc.shortened !== "boolean")
    throw invalidArgument(`the vectors of ${doc.docId} need shortened, true or false`);
  const length = doc.vectors[0]?.length ?? 0;
  const consistent = doc.vectors.length === doc.key.chunks && doc.vectors.every((vector) => vector.length === length);
  if (!consistent || length === 0 || length > KERNEL_MAX_DIMS) {
    throw invalidArgument(
      `the vectors of ${doc.docId} are not one of equal length, at most ${KERNEL_MAX_DIMS}, for each chunk`,
    );
  }
}

/**
 * The blob of a document: its quantized vectors in ordinal order, each paddedDims(dims) signed bytes, then one float32
 * inverse norm per chunk, little-endian. null when a vector does not have exactly dims numbers, or is all zeros.
 */
function vectorBlob(vectors: readonly Float32Array[], dims: number): Uint8Array | null {
  const width = paddedDims(dims);
  const blob = new Uint8Array(vectors.length * (width + 4));
  const view = new DataView(blob.buffer);
  for (const [i, vector] of vectors.entries()) {
    const quantized = vector.length !== dims ? null : quantize(vector, width);
    if (quantized === null) return null;
    blob.set(new Uint8Array(quantized.q.buffer), i * width);
    view.setFloat32(vectors.length * width + i * 4, quantized.inv, true);
  }
  return blob;
}

/** Write one document's row, replacing any: vectors, marked SHORTENED or not, or a failure with its reason. */
function writeRow(
  db: DatabaseSync,
  doc: { scope: string; docId: string; key: VectorKey },
  body: { blob: Uint8Array; shortened: boolean } | { failed: string },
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
    "blob" in body ? (body.shortened ? SHORTENED : null) : body.failed,
    key.chunks,
    "blob" in body ? body.blob : null,
  );
}

/**
 * A scan's question: the vector of the model and the passage template the stored vectors must have been made with, how
 * many chunks to keep, and the documents it may take them from, by scope and id, each with the key index.db holds for
 * it (a row of another key is a vector of other text, so it is left out).
 */
type VectorQuery = {
  model: string;
  passage: string;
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
 * no vectors are cached in the process. Not applied, with the reason, when the file is absent or empty, belongs to
 * another model, was made with another passage template, was made by other revisions of the code, holds vectors of
 * another length than the query's, or cannot be used (newer than this code, damaged, locked): a search then goes on
 * with its lexical lists. Another error propagates.
 */
export function scanVectors(ctx: CallContext, query: VectorQuery): VectorScan {
  try {
    return readVectorsDb(ctx, (db) => scan(db, query)) ?? { applied: false, reason: NO_VECTORS };
  } catch (error) {
    return unusable(error);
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
  const made = madeOf(meta);
  if (made.model === "" || dims === 0) return { applied: false, reason: NO_VECTORS };
  const fit = vectorFit(made, query);
  if (fit === "other-model") {
    return { applied: false, reason: `the vectors are of the model ${made.model}, not ${query.model}` };
  }
  if (fit === "other-passage") {
    return {
      applied: false,
      reason: "the vectors were made with another passage template (agent-whisker index embed makes them again)",
    };
  }
  if (fit === "other-revisions") {
    return {
      applied: false,
      reason: "the vectors were made by other revisions of the code (agent-whisker index embed makes them again)",
    };
  }
  if (query.vector.length !== dims) {
    return {
      applied: false,
      reason: `the query vector has ${query.vector.length} numbers and the stored vectors ${dims}`,
    };
  }
  if (query.eligible.size === 0) return { applied: true, chunks: [] };
  const width = paddedDims(dims);
  const quantized = quantize(query.vector, width);
  if (quantized === null) return { applied: false, reason: "the query vector is all zeros" };
  setKernelQuery(quantized.q);
  const kept = new Best(query.limit);
  const readBlob = db.prepare("SELECT vectors FROM doc_vectors WHERE rowid = ?");
  const rows = db
    .prepare(
      "SELECT rowid, scope, doc_id, text_hash, outline_hash, title, source, chunks FROM doc_vectors WHERE status = 'embedded'",
    )
    .iterate();
  for (const row of rows) {
    const scope = String(row.scope);
    const docId = String(row.doc_id);
    const key = keyOf(row);
    const wanted = query.eligible.get(eligibleKey(scope, docId));
    if (wanted === undefined || !sameKey(wanted, key)) continue;
    const blob = readBlob.get(Number(row.rowid))?.vectors;
    if (!(blob instanceof Uint8Array)) continue;
    if (blob.byteLength !== key.chunks * (width + 4)) continue;
    const scores = scoreRows(blob, key.chunks, width);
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
