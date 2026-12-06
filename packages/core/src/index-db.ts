// Maintains the full-text index and sync state in derived/index.db, provides read-only status queries, and gives
// search its read of the index (readIndex): the gates of the file and its revisions, then the caller's query, in one
// read snapshot.
// The index is rebuildable from the source of truth; registration, chunk building and publishing the done cursor
// run in separate transactions, and an old snapshot must never be published as the new state.
// Chunk bodies of converted documents are indexed through index-view.ts's view; returned text always comes from blobs.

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
 * Result of syncIndex:
 * - { upToDate: true }: step 2 found done no older than this snapshot and changed nothing.
 * - { superseded: true }: a newer sync registered (high newer than this snapshot), or the index was wiped and
 *   rebuilt after this registration (build_id changed), or a newer sync started (high changed). This run stops;
 *   the document transactions it committed earlier stay in the database, each complete.
 * - { added, replaced, removed, failed }: this run finished and set done to its snapshot. Each document this run
 *   processed counts in exactly one number: deleted ones in removed; ones recorded as failed in failed; ones absent
 *   from docs and now built in added; ones present and rebuilt in replaced. Kind-only changes are not counted, nor
 *   are documents another process just finished with the same snapshot and this run skipped (this run did not
 *   process them).
 */
export type SyncIndexResult =
  | { upToDate: true }
  | { superseded: true }
  | { added: number; replaced: number; removed: number; failed: number };

/**
 * Result of indexStatus.
 * - { present: false }: index.db does not exist, or exists but is still empty (no tables created).
 * - When present is true:
 *   - docs: row count of the docs table, counting both indexed and failed documents.
 *   - chunks: row count of the chunks table.
 *   - failed: documents recorded as failed, in byte order of (scope, docId), at most 100; note is the reason
 *     (an error code, e.g. MissingBlob).
 *   - failedTotal: total number of failed documents (may exceed failed's length).
 *   - buildId: sync.build_id, 16 hex characters; an empty string when the database exists but no sync has
 *     registered yet.
 *   - high, done: the latest snapshot a sync started, and the latest one fully synced; null when there is none
 *     (-1 in the database).
 *   - revs: the five values in index_meta; an entry is an empty string when missing (e.g. `--rebuild` just cleared
 *     index_meta, or the index was built before view_rev existed).
 *   - nodeUnicode: the Unicode version of the Node running this process, as currentIndexRevs reports it. A value
 *     other than revs.unicode is information: the index is neither refused nor rebuilt for it.
 */
export type IndexStatus =
  | { present: false }
  | {
      present: true;
      docs: number;
      chunks: number;
      failed: { scope: string; docId: string; note: string }[];
      failedTotal: number;
      buildId: string;
      high: IndexSnapshot | null;
      done: IndexSnapshot | null;
      revs: IndexRevs;
      nodeUnicode: string;
    };

/** The sync row. high and done are null when -1. */
type IndexSyncRow = { buildId: string; high: IndexSnapshot | null; done: IndexSnapshot | null };

/** Maximum number of failed documents indexStatus lists: 100. */
const INDEX_FAILED_LIST_MAX = 100;

// ---------------------------------------------------------------------------
// Reading the index: search's read snapshot, and the accessors sync and status use as well
// ---------------------------------------------------------------------------

/**
 * What readIndex found: read's result, or null when the index's revisions are older than the code's or incomplete
 * (the index is not usable and read did not run); and staleAgainst, which says whether the index cannot stand for a
 * state snapshot taken after it: true when it is not usable, was built from another journal than journalId (or from
 * none recorded), or its done cursor is older than cursor (no done cursor is older than any). staleAgainst is pure.
 */
type IndexRead<T> = { found: T | null; staleAgainst: (cursor: IndexSnapshot, journalId: string) => boolean };

/**
 * Search's read of the index: one read snapshot of the handle's index.db (indexConnection, which opens or creates it
 * first, outside the snapshot) that checks, in this order, the file's user_version (requireCurrentVersion), the
 * code's revisions (currentIndexRevs, through IndexObserver.revs) against index_meta's (readIndexMeta,
 * compareIndexRevs), refusing a newer index, then reads the journal the index was built from (readIndexJournal) and
 * the sync row's done cursor (readSyncRow), and runs read on the connection only when the revisions are the same.
 *
 * Parameters: ctx comes from StoreHandle.run with no journal.db or state.db transaction open (lock order); read gets
 * the index.db connection inside the snapshot and must only read.
 * Returns an IndexRead. Throws what opening index.db throws, unmapped (Corrupt, StorageFailed, Busy); inside the
 * snapshot StoreTooNew for a newer user_version or revision (details { file: "index.db", found, supported }), and
 * every error, read's included, through indexError (a StoreError as is, SQLite busy as Busy, damage as Corrupt, a
 * file that cannot be read as StorageFailed). Writes nothing.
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

/**
 * The handle's index.db connection: opened on first call, created when absent or empty (db.ts's openIndexDb;
 * openStore's check option applies to it too); afterwards the same connection is returned until close or yielding.
 * Call only inside run's callback with no journal.db or state.db transaction open (lock order).
 * Throws Corrupt (details.file is index.db) or Busy (timed out waiting for the write lock while creating it).
 */
function indexConnection(ctx: CallContext): DatabaseSync {
  return ctx.index();
}

/**
 * The code's current five revision values, through the test hook IndexObserver.revs. reducers is replay.ts's
 * reducersVersion(REDUCERS): every state read by the projector writes cursor.reducers as this value (rebuilding
 * everything when it differs), so it always equals the cursor.reducers syncIndex reads in step 1. observer is
 * optional and overrides the revision values for this call only; when omitted the code values are used. Reads no
 * database; no side effects.
 */
function currentIndexRevs(observer: Partial<IndexObserver> = {}): IndexRevs {
  return codeRevs(reducersVersion(REDUCERS), observer);
}

/** How index_meta's revisions compare with the code's (compareIndexRevs); a newer index names the value that is. */
type RevsOrder = { order: "same" | "older" } | { order: "newer"; found: string; supported: string };

/**
 * Compare the code's revision values with index_meta's (stored), value by value, leaving out unicode (recorded, never
 * compared; see IndexRevs): the number after the letter of tokenizerRev, chunkerRev and viewRev, and compareRosters
 * for reducers. An index newer in any value is newer, reporting the first such value in index_meta's key order as
 * found and the code's as supported; otherwise one older in any value, or with incomplete metadata (stored null), is
 * older; otherwise the same. A stored value that does not parse counts as newer: this code cannot tell what wrote it.
 * Pure; throws InternalError only when the code's roster does not parse (a core bug).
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

/** One value of compareIndexRevs. */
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

/**
 * Reads the five values in index_meta. Returns null when any is missing (`--rebuild` cleared index_meta, the
 * database was just created and no sync has registered, or older code built it without view_rev). Extra keys are
 * ignored.
 * Parameter db is an index.db connection, possibly inside the caller's transaction. Read-only. SQLite errors
 * propagate as is (callers map them through indexError).
 */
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

/**
 * Reads the sync row: { buildId, high, done }, with high and done null when -1 in the database. Returns null when
 * there is no such row (the database was just created and no sync has registered).
 * Parameter db is an index.db connection, possibly inside the caller's transaction. Read-only. SQLite errors
 * propagate as is.
 */
function readSyncRow(db: DatabaseSync): IndexSyncRow | null {
  const row = db.prepare("SELECT build_id, high_seq, done_seq FROM sync WHERE id = 1").get();
  if (row === undefined) return null;
  return { buildId: String(row.build_id), high: snapshotOrNull(row.high_seq), done: snapshotOrNull(row.done_seq) };
}

/**
 * Snapshot a is newer than b: a.seq > b.seq.
 * null means "none" (-1 in the database) and is older than any snapshot: isNewerSnapshot(x, null) is true for any
 * x, and isNewerSnapshot(null, y) is always false.
 */
function isNewerSnapshot(a: IndexSnapshot | null, b: IndexSnapshot | null): boolean {
  if (a === null) return false;
  if (b === null) return true;
  return a.seq > b.seq;
}

/**
 * Maps an index.db error to a public error code: a StoreError as is; SQLITE_BUSY (waited over 5000 milliseconds
 * for a lock) to Busy; SQLITE_CORRUPT and SQLITE_NOTADB (corruption found only while reading) to Corrupt; a failure to
 * read or write the file (a full disk, I/O, a read-only directory) to StorageFailed; each with details.file index.db and
 * the original error as cause. A Corrupt one names the repair command (withRepairHint): callers pass errors of index.db
 * connections only. Other errors (a blob's StorageFailed, which blobs.ts gives, among them) are returned as is.
 * Returns, never throws:
 * callers write `throw indexError(error)`.
 */
function indexError(error: unknown): unknown {
  return withRepairHint(derivedDbError(error, "index.db"));
}

// ---------------------------------------------------------------------------
// store.syncIndex
// ---------------------------------------------------------------------------

/**
 * Options for syncIndex; may be omitted.
 * - rebuild: when true, step 2 wipes the index first (with a new build_id) whether or not index_meta's revisions
 *   match, then syncs as usual. Default false. `agent-whisker index --rebuild` uses it; search's catch-up sync does
 *   not.
 * - batchDocuments: the most documents step 3 applies in one transaction, a positive safe integer, default
 *   INDEX_BATCH_DOCUMENTS. Tests that interleave two syncs at the afterDocument hook pass 1, which gives every document
 *   a transaction of its own as before batching.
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
 * store.syncIndex(options) on a handle: catches derived/index.db up to the state's cursor C, in these steps:
 * 0. Check options (checkSyncOptions), before any database is read.
 * Before 1. Fast path (alreadyCaughtUp; skipped on rebuild): an index already caught up to C returns upToDate.
 * 1. Read state (readDesired): C, cursor.reducers, cursor.journal_id and the desired document set D.
 * 2. Register (register): refuse a newer index, wipe an outdated one, return upToDate or superseded, or set high to C.
 * 3. Process the documents to change in batches (planDocuments, prepareDocument, applyDocument): each document is
 *    prepared outside any transaction, and the prepared documents of a batch (at most batchDocuments, and at most
 *    INDEX_BATCH_PREPARED_BYTES of prepared text) are applied in one BEGIN IMMEDIATE transaction, so the write lock is
 *    held for applying only. Each document in it still checks the registration (Superseded rolls back that batch
 *    only; finished batches stay) and skips a row already as wanted. A preparation that throws first applies the
 *    documents prepared before it, then propagates. afterDocument runs for each document of a batch after its commit.
 * 4. Finish: set done to C, unless a newer sync or a wipe superseded this one.
 * Why the fast path exists: every search first catches up (catchUpIndex), and usually nothing changed between two
 * searches; without it, every search would load every document as an object and take index.db's write lock, at a
 * cost linear in the number of documents, also queuing concurrent searches and the background service.
 * The test hooks run where IndexObserver says.
 *
 * Parameters: ctx comes from StoreHandle.run, and its journal and state connections must not be in a transaction;
 * options see SyncIndexOptions (passed through from the caller as is and checked here).
 * Returns a SyncIndexResult.
 * Throws:
 * - InvalidEvent: options is neither omitted (undefined) nor a plain object whose only field is rebuild, which is
 *   absent, undefined or a boolean; nothing has been read or written, and a missing index.db has not been created.
 * - Busy: waited over 5000 milliseconds for state.db's (projection) or index.db's write lock.
 * - StoreTooNew: a newer agent-whisker wrote index.db (its user_version, or a revision in index_meta; details
 *   { file: "index.db", found, supported }), or state.db (from the projection).
 * - Corrupt: index.db is damaged, has the wrong identity, fails the integrity check, or is found damaged while
 *   reading or writing (details.file is index.db).
 * - StorageFailed: a blob cannot be read (e.g. no read permission; details { file, sqlite }), or index.db cannot be
 *   opened, read or written. A blob's is not a problem with the content itself and is never recorded as failed (see
 *   prepareDocument).
 * - InternalError: the projector left no cursor (a core bug).
 * - Errors thrown by test hooks, as is.
 * Side effects: writes state.db (projection) and index.db. Writes neither the journal nor blobs.
 */
export function storeSyncIndex(ctx: CallContext, options?: SyncIndexOptions): SyncIndexResult {
  // Step 0, before reading any database.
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
    const outcomes = inWriteTx(db, () =>
      applying.map(({ task, prepared }) => applyDocument(statements, registration, task, prepared)),
    );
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
      // A document that would take the batch past INDEX_BATCH_PREPARED_BYTES first applies the batch before it, so a
      // document of that size or more is applied alone.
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

/**
 * Step 0: checks syncIndex's options and returns rebuild (default false) and batchDocuments (default
 * INDEX_BATCH_DOCUMENTS).
 * undefined (omitted) is fine. Otherwise it must be a plain object whose only own keys are rebuild and batchDocuments
 * (state.ts's checkQueryObject: extra fields are errors, since a misspelled field name should not be silently ignored,
 * the same rule as search and catalog), with rebuild undefined or a boolean and batchDocuments undefined or a positive
 * safe integer. undefined counts as omitted, as with the repository's other optional parameters (openStore's check,
 * catalog's limit).
 * Throws InvalidEvent for null, arrays or other types; other fields; a non-boolean rebuild; or a batchDocuments that
 * is not a positive safe integer. Pure function.
 */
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

/** The prepared text of a document, as UTF-16 code units of its chunks' four chunk_fts columns; 0 for none. Pure. */
function preparedBytes(prepared: Prepared | null): number {
  if (prepared === null || prepared.status === "failed") return 0;
  let total = 0;
  for (const chunk of prepared.chunks) {
    total += chunk.terms.length + chunk.pairs.length + chunk.hTerms.length + chunk.hPairs.length;
  }
  return total;
}

// ---------------------------------------------------------------------------
// store.indexStatus
// ---------------------------------------------------------------------------

/**
 * store.indexStatus() on a handle: read-only, and never creates the database: checking status should not create
 * index.db in a data directory that has never been searched.
 *
 * - If the handle already has an index.db connection (it has synced or searched), read on it. It was opened by
 *   openIndexDb, so it is never an empty database.
 * - Otherwise take a read-only look through db.ts's peekIndexDb: if the file is absent, 0 bytes, or an empty
 *   database (no tables created), return { present: false } without creating it or opening a read-write
 *   connection; if present, read on that read-only connection and close it afterwards. The read-only connection
 *   is not kept on the handle: indexStatus should not leave the handle holding index.db open from then on.
 * The reads (readStatus) happen in one read transaction, so the numbers come from one snapshot.
 *
 * Parameter: ctx comes from StoreHandle.run. Does not read the state (no projector) and does not touch journal.db or
 * state.db.
 * Returns an IndexStatus.
 * Throws Corrupt (index.db exists and is not empty but is damaged, has the wrong identity or fails the integrity
 * check; details.file is index.db), StorageFailed (it cannot be opened or read), StoreTooNew (a newer agent-whisker
 * wrote it) or Busy.
 * No side effects: writes no database. A read-only connection opening a WAL database may make SQLite create the
 * -wal and -shm helper files (see peekIndexDb); that is not creating the database.
 */
export function storeIndexStatus(ctx: CallContext): IndexStatus {
  const nodeUnicode = currentIndexRevs(ctx.observers?.index).unicode;
  const opened = ctx.openedIndex();
  if (opened !== null) return readStatus(opened, nodeUnicode);
  const peeked = peekIndexDb(ctx.paths.index, { check: ctx.check });
  if (peeked === null) return { present: false };
  try {
    return readStatus(peeked, nodeUnicode);
  } finally {
    peeked.close();
  }
}

/** indexStatus's read: in one read transaction, the row counts of docs and chunks, the first 100 failed documents and their total, the sync row, and index_meta. */
function readStatus(db: DatabaseSync, nodeUnicode: string): IndexStatus {
  try {
    return withReadSnapshot(db, () => {
      requireCurrentVersion(db, INDEX_SCHEMA);
      const count = (sql: string) => Number(db.prepare(sql).get()?.n ?? 0);
      const docs = count("SELECT count(*) AS n FROM docs");
      const chunks = count("SELECT count(*) AS n FROM chunks");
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
 * storeSyncIndex's fast path (before step 1): returns true when the index is already caught up to the current
 * cursor, having called the test hook afterStateRead.
 * First reads the cursor and cursor.reducers through the projector (when readState returns, the journal.db and
 * state.db transactions have ended), then reads index.db: the handle's connection if already open; otherwise opens
 * it (openIndexDb) if the file exists; if the file is absent, returns false without creating the database (the
 * first sync still creates it after the hook as usual).
 * The sync row and index_meta are read in one read transaction (withReadSnapshot, no write lock), and the decision
 * is made after it ends. Nothing is written when it returns false.
 * Throws Busy (projection timed out waiting for state.db's write lock), Corrupt (index.db is found damaged at open
 * or while reading, via indexError), StorageFailed (it cannot be opened or read), InternalError (no cursor), and
 * test-hook errors as is.
 * Side effects: projection may write state.db; may open the index.db connection (owned by the handle).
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

/** The state cursor as the index reads it: snapshot C, cursor.reducers and the journal it was projected from. */
type StateHead = { cursor: IndexSnapshot; reducers: string; journalId: string };

/** Reads cursor C, cursor.reducers and cursor.journal_id (readCursor) inside the state.db transaction of the projector's query step. Throws InternalError (a core bug) when there is no cursor. */
function readHead(state: DatabaseSync): StateHead {
  const row = readCursor(state);
  if (row === null) throw new InternalError("the projector left no cursor in state.db");
  return { cursor: { seq: row.seq }, reducers: row.reducers, journalId: row.journalId };
}

/**
 * One document of the desired document set: its key, content values, plus docKind, source and extractor.
 * source is the document's label, which gives the file name in every chunk's heading text: a moved file changes it,
 * so a different label builds the chunks again, and it orders the documents of one sync. extractor (the current
 * version's) only decides whether chunk bodies go through the index view; it is not a content value, because it
 * enters the version id, so a different extractor is a different version.
 */
type DesiredDoc = {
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

/** What step 1 reads: cursor C, cursor.reducers, cursor.journal_id, and the desired document set D. */
type StateRead = StateHead & { desired: DesiredDoc[] };

/**
 * Step 1: reads the state once through the projector and, in its query step (the same state.db transaction),
 * reads the cursor, cursor.reducers and the desired document set. All three come from one snapshot: the query sees
 * exactly the state just caught up to the cursor.
 *
 * The desired document set reads only the sensitive view: every documents row with max_tier = 'sensitive',
 * deleted = 0 and a non-empty current_version, together with the versions row of its current version. One query
 * reads all documents, so even a hundred thousand documents read the state once (not once per document). It uses
 * an inner join: library's reducer always inserts the version row before setting current_version, so the current
 * version always has a version row and the inner join never drops a document.
 * Throws Busy (timed out waiting for state.db's write lock); InternalError (no cursor after the projector: a core
 * bug).
 */
function readDesired(ctx: CallContext): StateRead {
  return readState(ctx, (state) => {
    const head = readHead(state);
    const desired = state
      .prepare(
        `SELECT d.scope, d.doc_id, d.tier, d.doc_kind, d.title, d.source, d.current_version, v.text_hash, v.outline_hash,
                v.extractor
           FROM documents d
           JOIN versions v ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id
                          AND v.version = d.current_version
          WHERE d.max_tier = 'sensitive' AND d.deleted = 0 AND d.current_version IS NOT NULL`,
      )
      .all()
      .map((r) => ({
        scope: String(r.scope),
        docId: String(r.doc_id),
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

/** Content values, label and kind of one docs row. The key is stored separately. */
type ExistingDoc = {
  tier: string;
  docKind: string;
  version: string;
  textHash: string;
  outlineHash: string;
  title: string;
  source: string;
};

/** Step 2's result: already caught up, superseded by a newer sync, or registered (B and every existing docs row, keyed by docKey). */
type RegisterResult =
  | { upToDate: true }
  | { superseded: true }
  | { buildId: string; existing: Map<string, ExistingDoc> };

/**
 * Step 2 (see storeSyncIndex). One BEGIN IMMEDIATE transaction that commits in all three outcomes (upToDate and
 * superseded make no changes; a wipe is committed regardless: the revision values changed, so an index built by the
 * old rules is useless anyway).
 * It also wipes when there is no sync row (the database was just created by openIndexDb and never registered, or
 * someone modified it; after the wipe the sync row always exists), and when index_meta's journal is not journalId.
 * When rebuild is true older revision values do not matter and the index is always wiped (syncIndex({ rebuild: true })),
 * but a newer index is still refused.
 * Throws StoreTooNew (a newer user_version or revision, before anything changes), Busy or Corrupt (via indexError).
 */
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
 * Wipes the index (the first case of step 2; syncIndex({ rebuild: true }) does the same thing in the same place):
 * deletes every row of docs, chunks and chunk_fts; generates a new build_id (16 hex characters from 8 random bytes);
 * sets sync's four numbers to -1 (inserting the row if absent); replaces index_meta with the current five values and
 * the journal id the index is now built from.
 * chunk_fts is cleared with FTS5's 'delete-all' command: contentless tables support it (measured with SQLite
 * 3.54.1), and it clears all inverted-index data at once instead of deleting row by row by rowid.
 * Requires the caller to hold an index.db write transaction.
 */
function wipeIndex(db: DatabaseSync, s: Statements, revs: IndexRevs, journalId: string): void {
  db.exec("DELETE FROM docs; DELETE FROM chunks;");
  db.exec("INSERT INTO chunk_fts(chunk_fts) VALUES ('delete-all')");
  s.resetSync.run(randomBytes(8).toString("hex"));
  db.exec("DELETE FROM index_meta");
  for (const [key, field] of META_KEYS) s.insertMeta.run(key, revs[field]);
  s.insertMeta.run(META_JOURNAL, journalId);
}

// ---------------------------------------------------------------------------
// Step 3: processing documents one by one
// ---------------------------------------------------------------------------

/** A document step 3 must change: delete (not in D), replace (missing from docs or different content values), or change kind (only doc_kind differs). */
type Task = { scope: string; docId: string; action: "delete" } | ({ action: "replace" | "kind" } & KeyedWant);

type KeyedWant = { scope: string; docId: string; want: DesiredDoc };

/**
 * Step 3's classification: over the union of D's keys and the existing docs keys, in (scope, label, doc_id) order
 * (the label D gives, or the stored one for a document to delete), yields each document to change and what to do;
 * identical ones (including failed ones) are not included. Chunk ids are assigned in this order, so two stores that
 * index equal documents give them equal chunk ids, and search ties, which fall back to chunk ids, follow labels rather
 * than the random ids of user documents. The order is JavaScript string comparison, which is fixed for given strings.
 * Returns a generator, so a hundred thousand documents need no separate task array.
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

/** A prepared chunk: its range, section, and the terms and pairs of its body and heading text (chunk_fts's four columns). */
type PreparedChunk = {
  ordinal: number;
  start: number;
  end: number;
  section: number;
  terms: string;
  pairs: string;
  hTerms: string;
  hPairs: string;
};

/** What was prepared outside the transaction for a document to replace: the built chunks, or failed with a reason (an error code). */
type Prepared = { status: "indexed"; chunks: PreparedChunk[] } | { status: "failed"; note: string };

/**
 * A chunk's heading text: the document title, the source file name without extension (extract.ts's sourceStem)
 * and each heading in the heading path, joined with \n, outermost heading first. The file name is left out when it
 * equals the document title (as it does for PDF and docx without a given title) or is empty: counting the same word
 * once more in every chunk would only give this document an unearned boost on title queries.
 * It is tokenized separately and stored in chunk_fts's h_terms and h_pairs columns, so heading words and body words
 * can be weighted differently and no phrase spans heading and body. \n is whitespace, so no phrase spans two
 * adjacent headings either (tokenize.ts: whitespace breaks a run).
 * Why put the file name in every chunk instead of a separate per-document table: search works on chunks, headings
 * are already in every chunk's heading text, and keeping the file name with them needs no change to search SQL or
 * scoring; the cost is a few more terms per chunk.
 * Parameters: title is the document title; source the document's label (a path, or the title of a document without
 * a location); headings the result of chunk.ts's headingPath. Pure function.
 * Each heading is capped at HEADING_TITLE_MAX_BYTES bytes (clipTitle): headingPath already clipped the heading path,
 * and here the document title and file name are clipped too (clipping again is a no-op). Without this cap, one very
 * long title would be tokenized and stored again for every chunk.
 */
export function headingText(title: string, source: string, headings: readonly string[]): string {
  const stem = sourceStem(source);
  const names = stem === "" || stem === title ? [title] : [title, stem];
  return [...names, ...headings].map(clipTitle).join("\n");
}

/**
 * Preparation for a step 3 replacement, entirely outside the transaction (so no lock is held while waiting): reads
 * the extracted text and outline text from the blob store by D's two hashes (getBlob verifies the hashes), decodes
 * strictly, parses the outline (parseOutline), chunks (chunkDocument, which first checks that outline and text match:
 * the two blobs may come from mismatched events), and tokenizes each chunk's body and heading text.
 * When the current version came from an external converter (isConverted), the whole text is decoded and profiled once
 * (index-view.ts's profileText) and each chunk body is tokenized through indexView: the converted text layer may hold
 * extraction defects that a search for the correctly spelled word should get past. Markdown and plain text are
 * tokenized as written, and heading text never goes through the view. The profile is taken after chunkDocument has
 * validated the text, so an invalid text is still recorded with chunkDocument's error code.
 *
 * Unreadable (MissingBlob), failing verification (CorruptBlob), outline text that is not valid UTF-8 (NotUtf8), or
 * an outline that does not parse or match the text (InvalidEvent): the document is recorded as failed, with the
 * error code as note and no chunks. Every StoreError these steps throw is handled this way, except StorageFailed:
 * each means "this set of content cannot be chunked", so the same content values are not retried next time.
 * StorageFailed (a blob file that cannot be read: EACCES, EIO) and other errors (core's InternalError) propagate as
 * is: they are not content problems, and recording them as failed would mean never retrying; thrown instead, this
 * sync stops here, finished documents stay, and the next sync continues.
 *
 * The heading path (headingPath) is computed once per section, and only for sections with chunks: each call walks
 * back to the start of the document, and computing it for every section of a 100,000-section document takes about
 * 4 seconds (measured). Each section's heading text is also tokenized only once.
 * Parameters: blobs is the blob store directory; want is this document's entry in D. No side effects (blobs are
 * only read).
 */
function prepareDocument(blobs: string, want: DesiredDoc): Prepared {
  try {
    const text = getBlob(blobs, want.textHash);
    const outline = parseOutline(decodeStrict(getBlob(blobs, want.outlineHash)));
    const headings = new Map<number, { terms: string; pairs: string }>();
    const parts = chunkDocument(text, outline);
    const profile = isConverted(want.extractor) ? profileText(decodeStrict(text)) : null;
    const chunks = parts.map((chunk): PreparedChunk => {
      let heading = headings.get(chunk.section);
      if (heading === undefined) {
        heading = tokenizeForIndex(headingText(want.title, want.source, headingPath(outline, chunk.section)));
        headings.set(chunk.section, heading);
      }
      // Chunk ends lie on character boundaries and the text is valid UTF-8 (chunkDocument checked), so decoding cannot fail here; if it ever did, it would be NotUtf8 and handled as failed.
      const stored = decodeStrict(text.subarray(chunk.start, chunk.end));
      const body = tokenizeForIndex(profile === null ? stored : indexView(stored, profile));
      return {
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
    return { status: "indexed", chunks };
  } catch (error) {
    if (error instanceof StoreError && error.code !== "StorageFailed") return { status: "failed", note: error.code };
    throw error;
  }
}

/** What a document's transaction did: skipped (already as wanted), one of the four counts, or a kind-only change. */
type Outcome = "skipped" | "added" | "replaced" | "removed" | "failed" | "kind";

/**
 * One document of a step 3 batch, inside the batch's transaction (BEGIN IMMEDIATE, opened by the caller):
 * 1. Check that sync.build_id is still B and sync.high still C (requireRegistration); if either is not, throw
 *    Superseded (rolls back the batch; storeSyncIndex returns { superseded: true }).
 * 2. Reread this docs row. If it is already as wanted (a row to delete is already gone; for replace or kind change,
 *    the content values and kind already equal D's, because another process with the same snapshot just finished):
 *    skip it (Outcome skipped, not counted).
 * 3. Delete: remove all its chunk_fts and chunks rows and the docs row. Replace: likewise delete the chunks first,
 *    then insert the prepared chunks (chunk_id assigned by SQLite, chunk_fts using the same rowid), and write the
 *    docs row (status, note and chunks from the prepared result). Change kind: update only the docs row's doc_kind,
 *    leaving chunks alone.
 * A document's chunks and its docs row are replaced together in one transaction, so a chunk's tier, version and
 * two hashes are read from the docs row.
 *
 * Why step 2 compares only content values and kind: after registration, only syncs holding the same snapshot can
 * write docs under this build_id and high, and the same snapshot determines the same D, so this row is either still
 * as read in step 2 of storeSyncIndex or already as wanted.
 * Parameters: prepared is given only for a replacement (prepared outside the transaction). Throws Superseded; the
 * caller's transaction maps SQLite errors (Busy, Corrupt via indexError).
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
    const inserted = s.insertChunk.run(task.scope, task.docId, chunk.ordinal, chunk.start, chunk.end, chunk.section);
    s.insertFts.run(Number(inserted.lastInsertRowid), chunk.terms, chunk.pairs, chunk.hTerms, chunk.hPairs);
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
    prepared.status,
    prepared.status === "failed" ? prepared.note : null,
    chunks.length,
  );
  if (prepared.status === "failed") return "failed";
  return have === undefined ? "added" : "replaced";
}

/**
 * Deletes all of a document's chunks: first the chunk_fts rows one by one by chunk_id from chunks, then the chunks
 * rows. Why not `DELETE FROM chunk_fts WHERE rowid IN (SELECT …)`: FTS5 can seek directly on an equality
 * constraint on rowid but not necessarily on an IN subquery, so each document deletion might scan all of chunk_fts,
 * quadratic over a hundred thousand documents. Deleting by rowid one at a time costs only in proportion to this
 * document's chunks.
 */
function deleteChunks(s: Statements, scope: string, docId: string): void {
  for (const row of s.chunkIds.all(scope, docId)) s.deleteFts.run(Number(row.chunk_id));
  s.deleteChunks.run(scope, docId);
}

/**
 * The check at the start of each document transaction and of the closing transaction: sync.build_id is still the B
 * from registration and sync.high still the C. If either is not, the index was wiped and rebuilt (build_id changed)
 * or a newer sync started (high changed): throws Superseded.
 */
function requireRegistration(s: Statements, registration: IndexRegistration): void {
  const row = s.syncRow.get();
  const same =
    row !== undefined &&
    String(row.build_id) === registration.buildId &&
    Number(row.high_seq) === registration.high.seq;
  if (!same) throw new Superseded();
}

/** This sync was superseded by a newer one or the index was wiped: thrown inside a transaction, inWriteTx rolls back and storeSyncIndex returns { superseded: true }. */
class Superseded extends Error {}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** index_meta's five keys and IndexRevs's five fields. */
const META_KEYS = [
  ["tokenizer_rev", "tokenizerRev"],
  ["chunker_rev", "chunkerRev"],
  ["unicode", "unicode"],
  ["reducers", "reducers"],
  ["view_rev", "viewRev"],
] as const satisfies readonly (readonly [string, keyof IndexRevs])[];

/** index_meta's key for the meta.journal_id of the journal the index was built from. Not a revision: compared for equality only. */
const META_JOURNAL = "journal";

/**
 * index_meta's journal: the meta.journal_id of the journal the index was built from, or null when the row is missing
 * (just created, or built before the row existed, which the first sync wipes). db is an index.db connection, possibly
 * inside the caller's transaction. Read-only; SQLite errors propagate as is.
 */
function readIndexJournal(db: DatabaseSync): string | null {
  return readMetaMap(db).get(META_JOURNAL) ?? null;
}

/** The five revision values the code reports, through the test hook. reducers comes from the caller: syncIndex uses the cursor.reducers read in step 1, currentIndexRevs the value computed from REDUCERS. */
function codeRevs(reducers: string, observer: Partial<IndexObserver> = {}): IndexRevs {
  return (observer.revs ?? ((revs) => revs))({
    tokenizerRev: TOKENIZER_REV,
    chunkerRev: CHUNKER_REV,
    unicode: process.versions.unicode ?? "",
    reducers,
    viewRev: INDEX_VIEW_REV,
  });
}

/** All key-value pairs of index_meta. */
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

/** Key separator: U+0000. Neither scope nor document id contains it (strings may not contain U+0000). */
const KEY_SEPARATOR = "\u0000";

function docKey(scope: string, docId: string): string {
  return `${scope}${KEY_SEPARATOR}${docId}`;
}

/** Compares two keys joined with KEY_SEPARATOR part by part: the separator is the smallest code unit, so whole-string comparison compares the first part first, then the next. */
function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function existingOf(row: Record<string, unknown>): ExistingDoc {
  return {
    tier: String(row.tier),
    docKind: String(row.doc_kind),
    version: String(row.version),
    textHash: String(row.text_hash),
    outlineHash: String(row.outline_hash),
    title: String(row.title),
    source: String(row.source),
  };
}

/** Whether the content values (tier, version, text_hash, outline_hash, title) and the label are equal (one version number can map to two blob sets over time, so both hashes are compared too). doc_kind is not among them and is compared separately. */
function sameContent(want: DesiredDoc, have: ExistingDoc): boolean {
  return (
    want.tier === have.tier &&
    want.version === have.version &&
    want.textHash === have.textHash &&
    want.outlineHash === have.outlineHash &&
    want.title === have.title &&
    want.source === have.source
  );
}

/**
 * Runs fn in a BEGIN IMMEDIATE transaction on index.db: commits when fn returns normally; when it throws, rolls back
 * and rethrows the error mapped through indexError (Superseded as is). Timing out (5000 milliseconds) waiting for the
 * write lock raises Busy. The connection must have no transaction open when called.
 */
function inWriteTx<T>(db: DatabaseSync, fn: () => T): T {
  return withImmediateTransaction(db, fn, indexError);
}

/** The write statements in Statements (run with run()); see prepareStatements for why they return BigInt. */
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

/** Prepared statements for one sync. Prepared afresh on every syncIndex (a dozen or so, negligible cost) and not cached on the connection: the connection is closed and reopened when yielding. */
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
};

function prepareStatements(db: DatabaseSync): Statements {
  try {
    const docColumns = "scope, doc_id, tier, doc_kind, version, text_hash, outline_hash, title, source";
    const statements: Statements = {
      syncRow: db.prepare("SELECT build_id, high_seq FROM sync WHERE id = 1"),
      setHigh: db.prepare("UPDATE sync SET high_seq = ? WHERE id = 1"),
      setDone: db.prepare("UPDATE sync SET done_seq = ? WHERE id = 1"),
      resetSync: db.prepare(
        `INSERT INTO sync(id, build_id, high_seq, done_seq) VALUES (1, ?, -1, -1)
         ON CONFLICT(id) DO UPDATE SET build_id = excluded.build_id, high_seq = -1, done_seq = -1`,
      ),
      insertMeta: db.prepare("INSERT INTO index_meta(key, value) VALUES (?, ?)"),
      allDocs: db.prepare(`SELECT ${docColumns} FROM docs`),
      oneDoc: db.prepare(`SELECT ${docColumns} FROM docs WHERE scope = ? AND doc_id = ?`),
      deleteDoc: db.prepare("DELETE FROM docs WHERE scope = ? AND doc_id = ?"),
      setKind: db.prepare("UPDATE docs SET doc_kind = ? WHERE scope = ? AND doc_id = ?"),
      upsertDoc: db.prepare(
        `INSERT INTO docs(${docColumns}, status, note, chunks) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, doc_id) DO UPDATE SET tier = excluded.tier, doc_kind = excluded.doc_kind,
           version = excluded.version, text_hash = excluded.text_hash, outline_hash = excluded.outline_hash,
           title = excluded.title, source = excluded.source, status = excluded.status, note = excluded.note,
           chunks = excluded.chunks`,
      ),
      chunkIds: db.prepare("SELECT chunk_id FROM chunks WHERE scope = ? AND doc_id = ?"),
      deleteFts: db.prepare("DELETE FROM chunk_fts WHERE rowid = ?"),
      deleteChunks: db.prepare("DELETE FROM chunks WHERE scope = ? AND doc_id = ?"),
      insertChunk: db.prepare(
        "INSERT INTO chunks(scope, doc_id, ordinal, start_byte, end_byte, section) VALUES (?, ?, ?, ?, ?, ?)",
      ),
      insertFts: db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (?, ?, ?, ?, ?)"),
    };
    // All write statements return run() results as BigInt. Why: when FTS5 writes chunk_fts it inserts rows into its shadow table chunk_fts_data itself, whose rowids
    // are computed by left-shifting segment numbers and exceed 2^53; SQLite's last_insert_rowid is shared by the whole connection, and afterwards run() of any statement
    // on this connection reports it. node:sqlite throws RangeError converting it to a JavaScript number ("Value is too large to be represented as a JavaScript number").
    // Measured (Node 26.13.1, SQLite 3.54.1): after deleting a chunk by rowid on index.db, the very next DELETE FROM chunks run() throws this error.
    // Of these statements only insertChunk's lastInsertRowid is used (chunks' own chunk_id, just inserted by it, below 2^53), converted to Number when used.
    // Read statements are not set: the columns they read (chunk_id, cursors) are within safe integers and stay numbers.
    for (const name of WRITE_STATEMENTS) statements[name].setReadBigInts(true);
    return statements;
  } catch (error) {
    throw indexError(error);
  }
}
