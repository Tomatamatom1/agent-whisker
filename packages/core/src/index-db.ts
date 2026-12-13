// The rebuildable full-text index in derived/index.db. Registration, chunk building and publishing the done cursor run
// in separate transactions, and an old snapshot must never be published as the new state. Returned text always comes
// from blobs, never from the index view.

import { randomBytes } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { getBlob } from "./blobs.ts";
import { CHUNKER_REV, chunkDocument, clipTitle, headingPath } from "./chunk.ts";
import type { CallContext } from "./context.ts";
import {
  derivedDbError,
  derivedTooNew,
  lstatOrNull,
  peekIndexDb,
  requireCurrentVersion,
  withImmediateTransaction,
  withReadSnapshot,
  withRepairHint,
} from "./db.ts";
import { InternalError, StoreError } from "./errors.ts";
import { harvest, isNoise } from "./evidence/harvest.ts";
import type { Extracted } from "./evidence/types.ts";
import { unitWriter } from "./evidence/units.ts";
import { decodeStrict, parseOutline, sourceStem } from "./extract.ts";
import { isConverted } from "./extractors.ts";
import { INDEX_VIEW_REV, indexView, profileText } from "./index-view.ts";
import type { IndexObserver, IndexRegistration, IndexRevs, IndexSnapshot } from "./observers.ts";
import { compareRosters, readCursor, reducersVersion } from "./replay.ts";
import { INDEX_SCHEMA } from "./schema.ts";
import { REDUCERS, readState } from "./state.ts";
import { TOKENIZER_REV, tokenizeForIndex } from "./tokenize.ts";
import { checkQueryObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * superseded: a newer sync registered or the index was wiped after this registration; the batches this run committed
 * stay. The counts cover documents this run processed only: kind-only changes and documents another process just
 * finished for the same snapshot are not counted.
 */
export type SyncIndexResult =
  | { upToDate: true }
  | { superseded: true }
  | { added: number; replaced: number; removed: number; failed: number };

/**
 * present is false when index.db is absent or has no tables yet. docs counts failed documents too; failed.note is an
 * error code. high is the latest snapshot a sync started, done the latest fully synced. A missing revs entry is "".
 * nodeUnicode differing from revs.unicode is information only: the index is neither refused nor rebuilt for it.
 */
export type IndexStatus =
  | { present: false }
  | {
      present: true;
      docs: number;
      chunks: number;
      failed: { scope: string; docId: string; note: string }[];
      failedTotal: number;
      units?: number;
      historyFailed?: number;
      buildId: string;
      high: IndexSnapshot | null;
      done: IndexSnapshot | null;
      revs: IndexRevs;
      nodeUnicode: string;
    };

type IndexSyncRow = { buildId: string; high: IndexSnapshot | null; done: IndexSnapshot | null };

const INDEX_FAILED_LIST_MAX = 100;

// ---------------------------------------------------------------------------
// Reading the index: search's read snapshot, and the accessors sync and status use as well
// ---------------------------------------------------------------------------

/**
 * found is null when the index's revisions are older than the code's or incomplete, and read did not run.
 * staleAgainst says the index cannot stand for a state snapshot taken after it: unusable, built from another journal,
 * or its done cursor older than cursor.
 */
type IndexRead<T> = { found: T | null; staleAgainst: (cursor: IndexSnapshot, journalId: string) => boolean };

/**
 * Search's read of the index in one read snapshot: refuses a newer index (StoreTooNew), and runs read only when the
 * revisions match the code's. Call with no journal.db or state.db transaction open (lock order); read must only read.
 */
export function readIndex<T>(ctx: CallContext, read: (db: DatabaseSync) => T): IndexRead<T> {
  const db = indexConnection(ctx);
  try {
    // The snapshot ends with ROLLBACK, so an accidental write cannot commit.
    return withReadSnapshot(db, () => {
      requireCurrentVersion(db, INDEX_SCHEMA);
      const revs = compareIndexRevs(currentIndexRevs(ctx.observers?.index), readIndexMeta(db));
      if (revs.order === "newer") throw derivedTooNew(INDEX_SCHEMA.file, revs.found, revs.supported);
      const usable = revs.order === "same";
      const journal = readIndexJournal(db);
      const done = readSyncRow(db)?.done ?? null;
      return {
        found: usable ? read(db) : null,
        staleAgainst: (cursor, journalId) => !usable || journal !== journalId || isNewerSnapshot(cursor, done),
      };
    });
  } catch (error) {
    throw indexError(error);
  }
}

/** Opens, or creates, on first call. Call with no journal.db or state.db transaction open (lock order). */
function indexConnection(ctx: CallContext): DatabaseSync {
  return ctx.index();
}

/**
 * Every state read rewrites cursor.reducers to reducersVersion(REDUCERS), so this always equals the cursor.reducers
 * syncIndex reads in step 1.
 */
function currentIndexRevs(observer: Partial<IndexObserver> = {}): IndexRevs {
  return codeRevs(reducersVersion(REDUCERS), observer);
}

type RevsOrder = { order: "same" | "older" } | { order: "newer"; found: string; supported: string };

/**
 * unicode is recorded, never compared. Newer in any value wins over older, naming the first such value in index_meta's
 * key order. Missing metadata (stored null) is older; a stored value that does not parse counts as newer, since this
 * code cannot tell what wrote it.
 */
function compareIndexRevs(code: IndexRevs, stored: IndexRevs | null): RevsOrder {
  if (stored === null) return { order: "older" };
  let older = false;
  for (const [, field] of META_KEYS) {
    if (field === "unicode") continue;
    const order = compareRev(field, stored[field], code[field]);
    if (order === "newer") return { order, found: stored[field], supported: code[field] };
    if (order === "older") older = true;
  }
  return { order: older ? "older" : "same" };
}

function compareRev(
  field: Exclude<keyof IndexRevs, "unicode">,
  stored: string,
  code: string,
): "same" | "older" | "newer" {
  if (stored === code) return "same";
  if (field === "reducers") return compareRosters(stored, code);
  // Letter and number, e.g. t1: a value with another letter is another scheme this code does not know.
  const letter = (value: string) => /^([a-z])(0|[1-9][0-9]*)$/.exec(value);
  const a = letter(stored);
  const b = letter(code);
  if (a === null || b === null || a[1] !== b[1]) return "newer";
  return Number(a[2]) > Number(b[2]) ? "newer" : "older";
}

/** null when any value is missing: `--rebuild` cleared index_meta, no sync has registered, or it predates view_rev. */
function readIndexMeta(db: DatabaseSync): IndexRevs | null {
  const values = readMetaMap(db);
  const revs: Partial<IndexRevs> = {};
  for (const [key, field] of META_KEYS) {
    const value = values.get(key);
    if (value === undefined) return null;
    revs[field] = value;
  }
  return revs as IndexRevs;
}

/** null before the first registration. */
function readSyncRow(db: DatabaseSync): IndexSyncRow | null {
  const row = db.prepare("SELECT build_id, high_seq, done_seq FROM sync WHERE id = 1").get();
  if (row === undefined) return null;
  return { buildId: String(row.build_id), high: snapshotOrNull(row.high_seq), done: snapshotOrNull(row.done_seq) };
}

/** null means none and is older than any snapshot. */
function isNewerSnapshot(a: IndexSnapshot | null, b: IndexSnapshot | null): boolean {
  if (a === null) return false;
  if (b === null) return true;
  return a.seq > b.seq;
}

/** Pass errors of index.db connections only: a Corrupt one is given index.db's repair hint. Returns, never throws. */
function indexError(error: unknown): unknown {
  return withRepairHint(derivedDbError(error, "index.db"));
}

// ---------------------------------------------------------------------------
// store.syncIndex
// ---------------------------------------------------------------------------

/**
 * rebuild wipes the index even when its revisions match; a newer index is still refused. batchDocuments 1 gives every
 * document a transaction of its own, for tests that interleave two syncs at afterDocument.
 */
type SyncIndexOptions = { rebuild?: boolean; batchDocuments?: number };

/**
 * Most documents step 3 applies in one BEGIN IMMEDIATE transaction. One commit per document cost about 0.5 ms, near
 * half of a full build (critique C9). Measured on a made-up store of 200 short notes and 8 long documents (Node 26,
 * macOS, warm, median of five rebuilds): 155 ms with one commit per document, 90 ms in batches of 200, and applying a
 * batch of 200 notes held the write lock about 23 ms. Other writers wait on it with SQLite's 5-second busy timeout, so
 * a batch stays far below that.
 */
const INDEX_BATCH_DOCUMENTS = 200;

/**
 * Most prepared text (the four chunk_fts columns of every chunk, as UTF-16 code units) a batch collects before it is
 * applied, so a batch of long documents holds the lock about as briefly as a batch of short ones: in the measurement
 * above, five long documents reaching 4 Mi units were applied in about 32 ms. A single document larger than this is
 * applied alone.
 */
const INDEX_BATCH_PREPARED_BYTES = 4 * 1024 * 1024;

/**
 * Catches derived/index.db up to the state's cursor C:
 * 1. read C and the desired document set D from the state;
 * 2. register: refuse a newer index, wipe an outdated one, or set high to C;
 * 3. prepare each document to change outside any transaction, and apply them in batches of one BEGIN IMMEDIATE
 *    transaction each, so the write lock is held for applying only; Superseded rolls back that batch, earlier ones stay;
 * 4. set done to C unless superseded.
 * The fast path exists because every search catches up first and usually nothing changed: without it every search would
 * load every document and take index.db's write lock, queuing concurrent searches and the background service.
 * Call with no journal or state transaction open.
 */
export function storeSyncIndex(ctx: CallContext, options?: SyncIndexOptions): SyncIndexResult {
  // Before any database is read, so bad options never create index.db.
  const { rebuild, batchDocuments } = checkSyncOptions(options);
  if (!rebuild && alreadyCaughtUp(ctx)) return { upToDate: true };

  // Step 1.
  const read = readDesired(ctx);
  const cursor = read.cursor;
  ctx.observers?.index?.afterStateRead?.(cursor);
  const revs = codeRevs(read.reducers, ctx.observers?.index);

  // Step 2. The connection is first opened only here: both of step 1's transactions have ended (lock order).
  const db = indexConnection(ctx);
  const statements = prepareStatements(db);
  const registered = register(db, statements, revs, read.journalId, cursor, rebuild);
  if ("upToDate" in registered || "superseded" in registered) return registered;
  const registration: IndexRegistration = { buildId: registered.buildId, high: cursor };
  ctx.observers?.index?.afterRegister?.(registration);

  // Step 3.
  const counts = { added: 0, replaced: 0, removed: 0, failed: 0 };
  let batch: { task: Task; prepared: Prepared | null }[] = [];
  let batchBytes = 0;
  const flush = (): void => {
    if (batch.length === 0) return;
    const applying = batch;
    batch = [];
    batchBytes = 0;
    const outcomes = inWriteTx(db, () => {
      const changes = applying.map(({ task, prepared }) => applyDocument(statements, registration, task, prepared));
      if (changes.some((outcome) => outcome !== "skipped" && outcome !== "kind"))
        db.exec("UPDATE sync SET generation=generation+1 WHERE id=1");
      return changes;
    });
    for (const outcome of outcomes) {
      if (outcome === "added" || outcome === "replaced" || outcome === "removed" || outcome === "failed") {
        counts[outcome]++;
      }
    }
    for (const { task } of applying) ctx.observers?.index?.afterDocument?.({ scope: task.scope, docId: task.docId });
  };
  try {
    for (const task of planDocuments(read.desired, registered.existing)) {
      let prepared: Prepared | null = null;
      if (task.action === "replace") {
        try {
          prepared = prepareDocument(ctx.paths.blobs, task.want);
        } catch (error) {
          // Finished documents stay: apply what was prepared before this one, then report its error. A batch the
          // newer sync superseded is not applied, and the error still propagates.
          try {
            flush();
          } catch (flushError) {
            if (!(flushError instanceof Superseded)) throw flushError;
          }
          throw error;
        }
      }
      const docBytes = preparedBytes(prepared);
      if (batch.length > 0 && batchBytes + docBytes > INDEX_BATCH_PREPARED_BYTES) flush();
      batch.push({ task, prepared });
      batchBytes += docBytes;
      if (batch.length >= batchDocuments || batchBytes >= INDEX_BATCH_PREPARED_BYTES) flush();
    }
    flush();

    // Step 4.
    ctx.observers?.index?.beforeFinish?.(registration);
    inWriteTx(db, () => {
      requireRegistration(statements, registration);
      statements.setDone.run(cursor.seq);
    });
  } catch (error) {
    if (error instanceof Superseded) return { superseded: true };
    throw error;
  }
  return counts;
}

const SYNC_OPTION_FIELDS: ReadonlySet<string> = new Set(["rebuild", "batchDocuments"]);

/** Extra fields are errors, so a misspelled option is not silently ignored. */
function checkSyncOptions(options: unknown): { rebuild: boolean; batchDocuments: number } {
  if (options === undefined) return { rebuild: false, batchDocuments: INDEX_BATCH_DOCUMENTS };
  const fields = checkQueryObject(options, SYNC_OPTION_FIELDS, "syncIndex");
  // Only undefined counts as omitted; ?? is not used, or rebuild: null would silently become false.
  const rebuild = fields.rebuild === undefined ? false : fields.rebuild;
  if (typeof rebuild !== "boolean") throw new StoreError("InvalidEvent", "syncIndex: rebuild must be a boolean");
  const batchDocuments = fields.batchDocuments === undefined ? INDEX_BATCH_DOCUMENTS : fields.batchDocuments;
  if (typeof batchDocuments !== "number" || !Number.isSafeInteger(batchDocuments) || batchDocuments < 1) {
    throw new StoreError("InvalidEvent", "syncIndex: batchDocuments must be a positive integer");
  }
  return { rebuild, batchDocuments };
}

/** Counts UTF-16 code units of the four chunk_fts columns, not bytes. */
function preparedBytes(prepared: Prepared | null): number {
  if (prepared === null || prepared.status === "failed") return 0;
  let total = prepared.units.reduce((n, u) => n + u.end - u.start, 0);
  for (const chunk of prepared.chunks) {
    total += chunk.terms.length + chunk.pairs.length + chunk.hTerms.length + chunk.hPairs.length;
  }
  return total;
}

// ---------------------------------------------------------------------------
// store.indexStatus
// ---------------------------------------------------------------------------

/**
 * Never creates index.db: checking status should not create one in a data directory never searched. A peeked
 * read-only connection is closed, not kept on the handle. Opening a WAL database read-only may still make SQLite create
 * the -wal and -shm files.
 */
export function storeIndexStatus(ctx: CallContext): IndexStatus {
  const nodeUnicode = currentIndexRevs(ctx.observers?.index).unicode;
  const opened = ctx.openedIndex();
  if (opened !== null) return readStatus(opened, nodeUnicode);
  const peeked = peekIndexDb(ctx.paths.index);
  if (peeked === null) return { present: false };
  try {
    return readStatus(peeked, nodeUnicode);
  } finally {
    peeked.close();
  }
}

function readStatus(db: DatabaseSync, nodeUnicode: string): IndexStatus {
  try {
    return withReadSnapshot(db, () => {
      requireCurrentVersion(db, INDEX_SCHEMA);
      const count = (sql: string) => Number(db.prepare(sql).get()?.n ?? 0);
      const docs = count("SELECT count(*) AS n FROM docs");
      const chunks = count("SELECT count(*) AS n FROM chunks");
      const units = count("SELECT count(*) AS n FROM doc_units");
      const historyFailed = count("SELECT sum(history_failed) AS n FROM docs WHERE history_failed>0");
      const failedTotal = count("SELECT count(*) AS n FROM docs WHERE status = 'failed'");
      const failed = db
        .prepare("SELECT scope, doc_id, note FROM docs WHERE status = 'failed' ORDER BY scope, doc_id LIMIT ?")
        .all(INDEX_FAILED_LIST_MAX)
        .map((row) => ({ scope: String(row.scope), docId: String(row.doc_id), note: String(row.note ?? "") }));
      const sync = readSyncRow(db);
      const values = readMetaMap(db);
      const revs = Object.fromEntries(META_KEYS.map(([key, field]) => [field, values.get(key) ?? ""])) as IndexRevs;
      return {
        present: true,
        docs,
        chunks,
        failed,
        failedTotal,
        ...(units > 0 && { units }),
        ...(historyFailed > 0 && { historyFailed }),
        buildId: sync?.buildId ?? "",
        high: sync?.high ?? null,
        done: sync?.done ?? null,
        revs,
        nodeUnicode,
      };
    });
  } catch (error) {
    throw indexError(error);
  }
}

// ---------------------------------------------------------------------------
// Fast path and step 1: reading the state
// ---------------------------------------------------------------------------

/**
 * The fast path, without index.db's write lock. An absent index.db is not created here: the first sync creates it after
 * afterStateRead as usual.
 */
function alreadyCaughtUp(ctx: CallContext): boolean {
  const head = readState(ctx, (state) => readHead(state));
  const db = ctx.openedIndex() ?? (lstatOrNull(ctx.paths.index) === null ? null : indexConnection(ctx));
  if (db === null) return false;
  const revs = codeRevs(head.reducers, ctx.observers?.index);
  let caughtUp: boolean;
  try {
    caughtUp = withReadSnapshot(db, () => {
      requireCurrentVersion(db, INDEX_SCHEMA);
      const sync = readSyncRow(db);
      return (
        sync !== null &&
        compareIndexRevs(revs, readIndexMeta(db)).order === "same" &&
        readIndexJournal(db) === head.journalId &&
        !isNewerSnapshot(head.cursor, sync.done)
      );
    });
  } catch (error) {
    throw indexError(error);
  }
  if (!caughtUp) return false;
  ctx.observers?.index?.afterStateRead?.(head.cursor);
  return true;
}

type StateHead = { cursor: IndexSnapshot; reducers: string; journalId: string };

function readHead(state: DatabaseSync): StateHead {
  const row = readCursor(state);
  if (row === null) throw new InternalError("the projector left no cursor in state.db");
  return { cursor: { seq: row.seq }, reducers: row.reducers, journalId: row.journalId };
}

/**
 * source is the document's label: it gives the file name in every chunk's heading text, so a moved file rebuilds its
 * chunks. extractor only decides whether chunk bodies go through the index view; it is not compared, because it enters
 * the version id.
 */
type Version = { version: string; textHash: string; seq: number; atMs: number };
type DesiredDoc = {
  history: Version[];
  seq: number;
  atMs: number;
  scope: string;
  docId: string;
  tier: string;
  docKind: string;
  version: string;
  textHash: string;
  outlineHash: string;
  title: string;
  source: string;
  extractor: string;
};

type StateRead = StateHead & { desired: DesiredDoc[] };

/**
 * Step 1: the cursor and D come from one state snapshot. The inner join never drops a document: the library reducer
 * always inserts the version row before setting current_version.
 */
function readDesired(ctx: CallContext): StateRead {
  return readState(ctx, (state) => {
    const head = readHead(state);
    const history = new Map<string, Version[]>();
    for (const old of state
      .prepare(`SELECT v.scope,v.doc_id,v.version,v.text_hash,v.seq,v.at_ms
      FROM versions v JOIN documents d USING(max_tier,scope,doc_id)
      WHERE v.max_tier='sensitive' AND d.deleted=0 AND v.version<>d.current_version`)
      .iterate()) {
      const key = docKey(String(old.scope), String(old.doc_id));
      const rows = history.get(key) ?? [];
      rows.push({
        version: String(old.version),
        textHash: String(old.text_hash),
        seq: Number(old.seq),
        atMs: Number(old.at_ms),
      });
      history.set(key, rows);
    }
    const desired = state
      .prepare(
        `SELECT d.scope, d.doc_id, d.tier, d.doc_kind, d.title, d.source, d.current_version, v.text_hash, v.outline_hash,
                v.extractor,v.seq,v.at_ms
           FROM documents d
           JOIN versions v ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id
                          AND v.version = d.current_version
          WHERE d.max_tier = 'sensitive' AND d.deleted = 0 AND d.current_version IS NOT NULL`,
      )
      .all()
      .map((r) => ({
        scope: String(r.scope),
        docId: String(r.doc_id),
        seq: Number(r.seq),
        atMs: Number(r.at_ms),
        history: history.get(docKey(String(r.scope), String(r.doc_id))) ?? [],
        tier: String(r.tier),
        docKind: String(r.doc_kind),
        version: String(r.current_version),
        textHash: String(r.text_hash),
        outlineHash: String(r.outline_hash),
        title: String(r.title),
        source: String(r.source),
        extractor: String(r.extractor),
      }));
    return { ...head, desired };
  });
}

// ---------------------------------------------------------------------------
// Step 2: registration
// ---------------------------------------------------------------------------

type ExistingDoc = {
  historyCount: number;
  tier: string;
  docKind: string;
  version: string;
  textHash: string;
  outlineHash: string;
  title: string;
  source: string;
};

type RegisterResult =
  | { upToDate: true }
  | { superseded: true }
  | { buildId: string; existing: Map<string, ExistingDoc> };

/** Step 2. Commits in every outcome: a wipe stays even when superseded, as an index of old rules is useless. */
function register(
  db: DatabaseSync,
  s: Statements,
  revs: IndexRevs,
  journalId: string,
  cursor: IndexSnapshot,
  rebuild: boolean,
): RegisterResult {
  return inWriteTx(db, () => {
    requireCurrentVersion(db, INDEX_SCHEMA);
    const revsOrder = compareIndexRevs(revs, readIndexMeta(db));
    if (revsOrder.order === "newer") throw derivedTooNew(INDEX_SCHEMA.file, revsOrder.found, revsOrder.supported);
    let sync = readSyncRow(db);
    if (rebuild || sync === null || revsOrder.order === "older" || readIndexJournal(db) !== journalId) {
      wipeIndex(db, s, revs, journalId);
      sync = readSyncRow(db);
      if (sync === null) throw new InternalError("index.db has no sync row right after a wipe");
    }
    if (!isNewerSnapshot(cursor, sync.done)) return { upToDate: true };
    if (isNewerSnapshot(sync.high, cursor)) return { superseded: true };
    s.setHigh.run(cursor.seq);
    const existing = new Map<string, ExistingDoc>();
    for (const row of s.allDocs.all()) {
      existing.set(docKey(String(row.scope), String(row.doc_id)), existingOf(row));
    }
    return { buildId: sync.buildId, existing };
  });
}

/**
 * FTS5's 'delete-all' works on contentless tables (measured with SQLite 3.54.1) and clears the inverted index at once
 * instead of row by row. The caller holds an index.db write transaction.
 */
function wipeIndex(db: DatabaseSync, s: Statements, revs: IndexRevs, journalId: string): void {
  db.exec("DELETE FROM docs; DELETE FROM chunks; DELETE FROM unit_aliases; DELETE FROM doc_units;");
  db.exec("INSERT INTO chunk_fts(chunk_fts) VALUES ('delete-all')");
  s.resetSync.run(randomBytes(8).toString("hex"));
  db.exec("DELETE FROM index_meta");
  for (const [key, field] of META_KEYS) s.insertMeta.run(key, revs[field]);
  s.insertMeta.run(META_JOURNAL, journalId);
}

// ---------------------------------------------------------------------------
// Step 3: processing documents one by one
// ---------------------------------------------------------------------------

type Task = { scope: string; docId: string; action: "delete" } | ({ action: "replace" | "kind" } & KeyedWant);

type KeyedWant = { scope: string; docId: string; want: DesiredDoc };

/**
 * Yields in (scope, label, doc_id) order because chunk ids are assigned in it: stores indexing equal documents get
 * equal chunk ids, so search ties, which fall back to chunk ids, follow labels rather than random document ids.
 */
function* planDocuments(desired: readonly DesiredDoc[], existing: ReadonlyMap<string, ExistingDoc>): Generator<Task> {
  const wanted = new Map<string, DesiredDoc>();
  for (const doc of desired) wanted.set(docKey(doc.scope, doc.docId), doc);
  const order = (key: string) => {
    const [scope = "", docId = ""] = key.split(KEY_SEPARATOR);
    return [scope, wanted.get(key)?.source ?? existing.get(key)?.source ?? "", docId].join(KEY_SEPARATOR);
  };
  const keys = [...new Set([...wanted.keys(), ...existing.keys()])]
    .map((key) => ({ key, by: order(key) }))
    .sort((a, b) => compareKeys(a.by, b.by))
    .map(({ key }) => key);
  for (const key of keys) {
    const want = wanted.get(key);
    const have = existing.get(key);
    if (want === undefined) {
      const [scope = "", docId = ""] = key.split(KEY_SEPARATOR);
      yield { scope, docId, action: "delete" };
    } else if (have === undefined || !sameContent(want, have)) {
      yield { scope: want.scope, docId: want.docId, action: "replace", want };
    } else if (want.docKind !== have.docKind) {
      yield { scope: want.scope, docId: want.docId, action: "kind", want };
    }
  }
}

type PreparedChunk = {
  noise: number;
  ordinal: number;
  start: number;
  end: number;
  section: number;
  terms: string;
  pairs: string;
  hTerms: string;
  hPairs: string;
};

type Prepared =
  | { status: "indexed"; chunks: PreparedChunk[]; historyFailed: number; units: (Extracted & { version: Version })[] }
  | { status: "failed"; note: string };

/**
 * The file name is left out when empty or equal to the title (PDF and docx without a given title): the same word once
 * more in every chunk would give an unearned boost on title queries. It lives in every chunk rather than a per-document
 * table so search SQL and scoring need no change. \n is whitespace, so no phrase spans two headings. Every part is
 * clipped, or one very long title would be tokenized and stored again for every chunk.
 */
export function headingText(title: string, source: string, headings: readonly string[]): string {
  const stem = sourceStem(source);
  const names = stem === "" || stem === title ? [title] : [title, stem];
  return [...names, ...headings].map(clipTitle).join("\n");
}

/**
 * Runs outside any transaction, so no lock is held while reading blobs. Converted documents tokenize chunk bodies
 * through the index view: their text layer may hold extraction defects a correctly spelled search should get past.
 * A StoreError other than StorageFailed records the document as failed and it is not retried for the same content.
 * StorageFailed (EACCES, EIO) is not a content problem, so it propagates and the next sync retries.
 * The heading path is computed once per section with chunks: computing it for every section of a 100,000-section
 * document took about 4 seconds (measured).
 */
function prepareDocument(blobs: string, want: DesiredDoc): Prepared {
  try {
    const text = getBlob(blobs, want.textHash);
    const outline = parseOutline(decodeStrict(getBlob(blobs, want.outlineHash)));
    const headings = new Map<number, { terms: string; pairs: string }>();
    const parts = chunkDocument(text, outline);
    const raw = decodeStrict(text);
    const units = harvest(raw).map((row) => ({ ...row, version: want as Version }));
    let historyFailed = 0;
    for (const version of want.history) {
      try {
        const previous = decodeStrict(getBlob(blobs, version.textHash));
        for (const row of harvest(previous)) units.push({ ...row, version });
      } catch (error) {
        if (!(error instanceof StoreError) || error.code === "StorageFailed") throw error;
        historyFailed++;
      }
    }
    const profile = isConverted(want.extractor) ? profileText(raw) : null;
    const chunks = parts.map((chunk): PreparedChunk => {
      let heading = headings.get(chunk.section);
      if (heading === undefined) {
        heading = tokenizeForIndex(headingText(want.title, want.source, headingPath(outline, chunk.section)));
        headings.set(chunk.section, heading);
      }
      // chunkDocument checked that chunk ends lie on character boundaries of valid UTF-8, so this cannot fail.
      const stored = decodeStrict(text.subarray(chunk.start, chunk.end));
      const body = tokenizeForIndex(profile === null ? stored : indexView(stored, profile));
      return {
        noise: Number(isNoise(stored)),
        ordinal: chunk.ordinal,
        start: chunk.start,
        end: chunk.end,
        section: chunk.section,
        terms: body.terms,
        pairs: body.pairs,
        hTerms: heading.terms,
        hPairs: heading.pairs,
      };
    });
    return { status: "indexed", chunks, units, historyFailed };
  } catch (error) {
    if (error instanceof StoreError && error.code !== "StorageFailed") return { status: "failed", note: error.code };
    throw error;
  }
}

type Outcome = "skipped" | "added" | "replaced" | "removed" | "failed" | "kind";

/**
 * Comparing content and kind is enough to skip a row: after registration only syncs holding the same snapshot, and so
 * the same D, can write docs under this build_id and high, so the row is either as registration read it or as wanted.
 */
function applyDocument(s: Statements, registration: IndexRegistration, task: Task, prepared: Prepared | null): Outcome {
  requireRegistration(s, registration);
  const row = s.oneDoc.get(task.scope, task.docId);
  const have = row === undefined ? undefined : existingOf(row);
  if (task.action === "delete") {
    if (have === undefined) return "skipped";
    deleteChunks(s, task.scope, task.docId);
    s.deleteDoc.run(task.scope, task.docId);
    return "removed";
  }
  const want = task.want;
  if (have !== undefined && sameContent(want, have) && have.docKind === want.docKind) return "skipped";
  if (task.action === "kind") {
    s.setKind.run(want.docKind, task.scope, task.docId);
    return "kind";
  }
  if (prepared === null) throw new InternalError("a document to replace was not prepared");
  deleteChunks(s, task.scope, task.docId);
  const chunks = prepared.status === "indexed" ? prepared.chunks : [];
  for (const chunk of chunks) {
    const inserted = s.insertChunk.run(
      task.scope,
      task.docId,
      chunk.ordinal,
      chunk.start,
      chunk.end,
      chunk.section,
      chunk.noise,
    );
    s.insertFts.run(Number(inserted.lastInsertRowid), chunk.terms, chunk.pairs, chunk.hTerms, chunk.hPairs);
  }
  if (prepared.status === "indexed")
    for (const unit of prepared.units) {
      const v = unit.version;
      s.units.add(unit, v.atMs, task.scope, task.docId, v.version, v.textHash, v.seq);
    }
  s.upsertDoc.run(
    task.scope,
    task.docId,
    want.tier,
    want.docKind,
    want.version,
    want.textHash,
    want.outlineHash,
    want.title,
    want.source,
    want.history.length,
    prepared.status === "indexed" ? prepared.historyFailed : 0,
    prepared.status,
    prepared.status === "failed" ? prepared.note : null,
    chunks.length,
  );
  if (prepared.status === "failed") return "failed";
  return have === undefined ? "added" : "replaced";
}

/**
 * Not `DELETE FROM chunk_fts WHERE rowid IN (SELECT …)`: FTS5 seeks on rowid equality but not necessarily on an IN
 * subquery, so each deletion might scan all of chunk_fts, quadratic over a hundred thousand documents.
 */
function deleteChunks(s: Statements, scope: string, docId: string): void {
  for (const row of s.chunkIds.all(scope, docId)) s.deleteFts.run(Number(row.chunk_id));
  s.deleteChunks.run(scope, docId);
  s.units.remove(scope, docId);
}

/** A changed build_id means the index was wiped; a changed high means a newer sync started. */
function requireRegistration(s: Statements, registration: IndexRegistration): void {
  const row = s.syncRow.get();
  const same =
    row !== undefined &&
    String(row.build_id) === registration.buildId &&
    Number(row.high_seq) === registration.high.seq;
  if (!same) throw new Superseded();
}

class Superseded extends Error {}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const META_KEYS = [
  ["tokenizer_rev", "tokenizerRev"],
  ["chunker_rev", "chunkerRev"],
  ["unicode", "unicode"],
  ["reducers", "reducers"],
  ["view_rev", "viewRev"],
] as const satisfies readonly (readonly [string, keyof IndexRevs])[];

/** The meta.journal_id the index was built from. Not a revision: compared for equality only. */
const META_JOURNAL = "journal";

function readIndexJournal(db: DatabaseSync): string | null {
  return readMetaMap(db).get(META_JOURNAL) ?? null;
}

function codeRevs(reducers: string, observer: Partial<IndexObserver> = {}): IndexRevs {
  return (observer.revs ?? ((revs) => revs))({
    tokenizerRev: TOKENIZER_REV,
    chunkerRev: CHUNKER_REV,
    unicode: process.versions.unicode ?? "",
    reducers,
    viewRev: INDEX_VIEW_REV,
  });
}

function readMetaMap(db: DatabaseSync): Map<string, string> {
  const values = new Map<string, string>();
  for (const row of db.prepare("SELECT key, value FROM index_meta").all())
    values.set(String(row.key), String(row.value));
  return values;
}

/** -1 means "none". */
function snapshotOrNull(seq: unknown): IndexSnapshot | null {
  const n = Number(seq);
  return n < 0 ? null : { seq: n };
}

/** Store strings may not contain U+0000. */
const KEY_SEPARATOR = "\u0000";

function docKey(scope: string, docId: string): string {
  return `${scope}${KEY_SEPARATOR}${docId}`;
}

/** The separator is the smallest code unit, so whole-string comparison orders part by part. */
function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function existingOf(row: Record<string, unknown>): ExistingDoc {
  return {
    historyCount: Number(row.history_count),
    tier: String(row.tier),
    docKind: String(row.doc_kind),
    version: String(row.version),
    textHash: String(row.text_hash),
    outlineHash: String(row.outline_hash),
    title: String(row.title),
    source: String(row.source),
  };
}

/** Hashes are compared too: one version number can map to two blob sets over time. doc_kind is compared separately. */
function sameContent(want: DesiredDoc, have: ExistingDoc): boolean {
  return (
    want.tier === have.tier &&
    want.history.length === have.historyCount &&
    want.version === have.version &&
    want.textHash === have.textHash &&
    want.outlineHash === have.outlineHash &&
    want.title === have.title &&
    want.source === have.source
  );
}

function inWriteTx<T>(db: DatabaseSync, fn: () => T): T {
  return withImmediateTransaction(db, fn, indexError);
}

/** See prepareStatements for why these return BigInt. */
const WRITE_STATEMENTS = [
  "setHigh",
  "setDone",
  "resetSync",
  "insertMeta",
  "deleteDoc",
  "setKind",
  "upsertDoc",
  "deleteFts",
  "deleteChunks",
  "insertChunk",
  "insertFts",
] as const;

/** Prepared per sync, not cached on the connection: the connection is closed and reopened when yielding. */
type Statements = {
  syncRow: StatementSync;
  setHigh: StatementSync;
  setDone: StatementSync;
  resetSync: StatementSync;
  insertMeta: StatementSync;
  allDocs: StatementSync;
  oneDoc: StatementSync;
  deleteDoc: StatementSync;
  setKind: StatementSync;
  upsertDoc: StatementSync;
  chunkIds: StatementSync;
  deleteFts: StatementSync;
  deleteChunks: StatementSync;
  insertChunk: StatementSync;
  insertFts: StatementSync;
  units: ReturnType<typeof unitWriter>;
};

function prepareStatements(db: DatabaseSync): Statements {
  try {
    const docColumns =
      "scope, doc_id, tier, doc_kind, version, text_hash, outline_hash, title, source,history_count,history_failed";
    const statements: Statements = {
      syncRow: db.prepare("SELECT build_id, high_seq FROM sync WHERE id = 1"),
      setHigh: db.prepare("UPDATE sync SET high_seq = ? WHERE id = 1"),
      setDone: db.prepare("UPDATE sync SET done_seq = ? WHERE id = 1"),
      resetSync: db.prepare(
        `INSERT INTO sync(id, build_id, high_seq, done_seq) VALUES (1, ?, -1, -1)
         ON CONFLICT(id) DO UPDATE SET build_id = excluded.build_id, generation=0, high_seq = -1, done_seq = -1`,
      ),
      insertMeta: db.prepare("INSERT INTO index_meta(key, value) VALUES (?, ?)"),
      allDocs: db.prepare(`SELECT ${docColumns} FROM docs`),
      oneDoc: db.prepare(`SELECT ${docColumns} FROM docs WHERE scope = ? AND doc_id = ?`),
      deleteDoc: db.prepare("DELETE FROM docs WHERE scope = ? AND doc_id = ?"),
      setKind: db.prepare("UPDATE docs SET doc_kind = ? WHERE scope = ? AND doc_id = ?"),
      upsertDoc: db.prepare(
        `INSERT INTO docs(${docColumns}, status, note, chunks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, doc_id) DO UPDATE SET tier = excluded.tier, doc_kind = excluded.doc_kind,
           version = excluded.version, text_hash = excluded.text_hash, outline_hash = excluded.outline_hash,
           title = excluded.title, source = excluded.source, status = excluded.status, note = excluded.note,
           history_count=excluded.history_count, history_failed=excluded.history_failed, chunks = excluded.chunks`,
      ),
      chunkIds: db.prepare("SELECT chunk_id FROM chunks WHERE scope = ? AND doc_id = ?"),
      deleteFts: db.prepare("DELETE FROM chunk_fts WHERE rowid = ?"),
      deleteChunks: db.prepare("DELETE FROM chunks WHERE scope = ? AND doc_id = ?"),
      insertChunk: db.prepare(
        "INSERT INTO chunks(scope, doc_id, ordinal, start_byte, end_byte, section,noise) VALUES (?, ?, ?, ?, ?, ?,?)",
      ),
      units: unitWriter(db, true),
      insertFts: db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (?, ?, ?, ?, ?)"),
    };
    // FTS5 writes rows into its shadow table chunk_fts_data with rowids above 2^53, and SQLite's last_insert_rowid is
    // shared by the connection, so run() of any later statement reports it and node:sqlite throws RangeError converting
    // it to a number. Measured (Node 26.13.1, SQLite 3.54.1): after deleting a chunk by rowid, the next
    // DELETE FROM chunks run() throws. Read statements stay numbers: the columns they read are safe integers.
    for (const name of WRITE_STATEMENTS) statements[name].setReadBigInts(true);
    return statements;
  } catch (error) {
    throw indexError(error);
  }
}
