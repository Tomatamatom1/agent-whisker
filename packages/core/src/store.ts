// Manages data directories and store handles: initialization, shared locks, open checks, and yielding to maintenance.
// The layout before the lock is checked without one; truth/ is checked under the shared lock, and journal.db's version
// gate runs before derived/ is touched, so a store this code cannot read is left exactly as it was.
import { randomBytes } from "node:crypto";
import { lstatSync, opendirSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type AppendInput, type AppendReceipt, storeAppend } from "./append.ts";
import { acquireSharedLock, hasValidRequest, lockLayout, type SharedLock } from "./barrier.ts";
import { type Blobs, getBlob, hasBlob, putBlob, unreferencedBlobs } from "./blobs.ts";
import {
  type CatalogQuery,
  type CatalogResult,
  type LibraryOverview,
  type SetDocumentDeletedInput,
  type SetDocumentDeletedResult,
  storeCatalog,
  storeLibraryOverview,
  storeSetDocumentDeleted,
} from "./catalog.ts";
import { type CompactFile, type CompactResult, storeCompactDerived } from "./compact.ts";
import type { CallContext, StoreObservers } from "./context.ts";
import { crashPoint } from "./crashpoints.ts";
import {
  buildBeside,
  closeQuietly,
  createDatabaseFile,
  createSkeleton,
  DAY_MS,
  ensurePrivateDir,
  fileSystemFailed,
  fsyncDir,
  isErrno,
  lstatOrNull,
  openIndexDb,
  openJournalDb,
  openSessionsDb,
  openStateDb,
  openVectorsDb,
  peekIndexDb,
  peekKeptSessionsDb,
  peekSessionsDb,
  readDeviceId,
  requireLayout,
  type StorePaths,
  sqliteErrcode,
  storePaths,
} from "./db.ts";
import { InternalError, StoreError } from "./errors.ts";
import { type GrepQuery, type GrepResult, storeGrep } from "./grep.ts";
import { checkDeviceId } from "./ids.ts";
import { type IndexStatus, type SyncIndexResult, storeIndexStatus, storeSyncIndex } from "./index-db.ts";
import { type IngestFileInput, type IngestFileResult, type IngestHost, storeIngestFile } from "./ingest-file.ts";
import { type ReadSectionQuery, type ReadSectionResult, storeReadSection } from "./library-read.ts";
import {
  type AddProjectInput,
  type AddProjectPathInput,
  type AddProjectPathResult,
  type AddProjectResult,
  type ProjectPathsQuery,
  type ProjectPathsResult,
  type RemoveProjectPathInput,
  type RemoveProjectPathResult,
  type ResolvedProject,
  type ResolveProjectQuery,
  type SetProjectRemovedInput,
  type SetProjectRemovedResult,
  storeAddProject,
  storeAddProjectPath,
  storeProjectPaths,
  storeRemoveProjectPath,
  storeResolveProject,
  storeSetProjectRemoved,
} from "./project.ts";
import { checkHome, removeDerivedLeftovers } from "./recovery.ts";
import { JOURNAL_SCHEMA, STATE_SCHEMA } from "./schema.ts";
import { type SearchQuery, type SearchResult, storeSearch } from "./search.ts";
import { type AgentsSetting, ALL_AGENTS, type SessionRoots } from "./session-files.ts";
import { type SessionGrepQuery, type SessionGrepResult, storeGrepSessions } from "./session-grep.ts";
import {
  type MainSessionScope,
  type MainSessionSummary,
  type SessionCount,
  type SessionCountQuery,
  type SessionReadQuery,
  type SessionReadResult,
  type SessionSearchQuery,
  type SessionSearchResult,
  type SessionStatus,
  type SyncSessionsResult,
  storeMainSessionSummary,
  storeSessionStatus,
} from "./sessions.ts";
import { type ForgetResult, storeForgetSession, storeReadSession } from "./sessions-read.ts";
import { storeCountSessions, storeSearchSessions } from "./sessions-search.ts";
import { eraseFromSessionIndex, storeSyncSessions } from "./sessions-sync.ts";
import {
  type DocumentAt,
  type DocumentSource,
  type DocumentSourcesQuery,
  type DocumentsAtQuery,
  storeDocumentSources,
  storeDocumentsAt,
} from "./sources.ts";
import { createStateReader, type StateReader } from "./state.ts";
import {
  type EmbeddedDocument,
  storeApplyVectors,
  storePlanVectors,
  storeVectorPending,
  storeVectorStatus,
  type VectorStatus,
  type VectorWork,
} from "./vectors.ts";

/** Check for maintenance requests every 2 seconds. */
const YIELD_INTERVAL_MS = 2_000;

/** openStore removes temporary blob files older than one day. */
const BLOB_TMP_MAX_AGE_MS = DAY_MS;

// ---------------------------------------------------------------------------
// initStore
// ---------------------------------------------------------------------------

/** A store's identity: its device id (meta.device_id), fixed at creation, which names "here" in its locations. */
export type StoreIdentity = { deviceId: string };

/** Arguments to initStore. */
type InitStoreOptions = {
  /** Data directory path. Must be absent or empty. Missing parents are created. */
  home: string;
  /** Local device ID, matching [a-z0-9][a-z0-9-]{0,62}. */
  deviceId: string;
};

/**
 * Initialize a store once. Build and sync the layout next to home, remove the BUILDING
 * marker, rename it into place, then sync the parent. Use mode 0700 for directories
 * and 0600 for files. Clean stale staging directories older than a day first.
 * Initialize the journal's meta with the device id, the current time from Date.now() and a journal id of 16 random
 * bytes in base64url; the journal holds no event yet.
 *
 * Crash points bracket staging, writing, and renaming; home is either absent or
 * complete. No store lock is required before the store exists.
 * Throw InvalidEvent for an invalid home or deviceId. Throw
 * AlreadyInitialized if home is nonempty or a competing initializer wins.
 * Filesystem errors propagate unchanged.
 */
export function initStore(options: InitStoreOptions): void {
  const home = checkHome(options);
  const deviceId = checkDeviceId(options.deviceId);
  buildBeside(home, (dir) => fillNewStore(dir, deviceId, Date.now()), {
    afterBuildingCreated: () => crashPoint("init.building"),
    afterFilled: () => crashPoint("init.filled"),
    afterRenamed: () => crashPoint("init.renamed"),
  });
}

/**
 * Whether initStore({ home }) would create a store at home: home is a valid path (checkHome) that is not a root
 * directory, and it does not exist or is an empty directory, lstat deciding (a symbolic link is neither), as
 * buildBeside's checkTarget does. For the places that would advise `agent-whisker init` after a NotAStore (the CLI's
 * remedy line, MCP's fixed text, doctor's store row, the session-start notice, the service's install, ensure and start):
 * where it is false they pass core's message on instead, since init refuses or fails there (a store, a store of an
 * earlier format, a directory with anything in it, a file).
 * Returns false whenever it cannot tell (an invalid home, a path below a file, a permission or other filesystem
 * error), as initStore could not create the store there either. Read-only: one lstat and, for a directory, one read
 * of its first entry; creates nothing, takes no lock and never throws.
 */
export function initCreatesStore(home: string): boolean {
  try {
    const target = resolve(checkHome({ home }));
    if (basename(target) === "" || dirname(target) === target) return false;
    const stats = lstatSync(target, { throwIfNoEntry: false });
    if (stats === undefined) {
      let parent = dirname(target);
      while (true) {
        const anc = lstatSync(parent, { throwIfNoEntry: false });
        if (anc !== undefined) return anc.isDirectory();
        const next = dirname(parent);
        if (next === parent) return true;
        parent = next;
      }
    }
    if (!stats.isDirectory()) return false;
    const dir = opendirSync(target);
    try {
      return dir.readSync() === null;
    } finally {
      dir.closeSync();
    }
  } catch {
    return false;
  }
}

/** Populate the staging directory for buildBeside. */
function fillNewStore(dir: string, deviceId: string, nowMs: number): void {
  const paths = createSkeleton(dir);
  createDatabaseFile(paths.journal, JOURNAL_SCHEMA, (db) => {
    const meta = db.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
    meta.run("device_id", deviceId);
    meta.run("created_ms", String(nowMs));
    meta.run("journal_id", randomBytes(16).toString("base64url"));
  });
  createDatabaseFile(paths.state, STATE_SCHEMA);
  fsyncDir(paths.truth);
  fsyncDir(paths.derived);
}

// ---------------------------------------------------------------------------
// openStore
// ---------------------------------------------------------------------------

/** Arguments to openStore. */
export type OpenStoreOptions = {
  /** Optional observers for this open and its handle. Use host for I/O observation. */
  observers?: StoreObservers | undefined;
  /** Data directory path. */
  home: string;
  /**
   * Clock in milliseconds for the time of each append (events.at_ms). Defaults to
   * Date.now. Request and temporary file ages use real filesystem time instead.
   */
  now?: () => number;
  /** Whether to start the maintenance timer (default true). Pre-call checks still run. */
  yieldCheck?: boolean;
  /** Whether to run PRAGMA quick_check on open (default true). Frequent read-only clients may opt out. */
  check?: boolean;
  /**
   * The agent programs the handle's session calls work with (agentsSetting of AGENTS_ENV):
   * a sync skips the sources that are off, and searches, reads and status do not show them. Wrong, every session call
   * throws InvalidArgument and the library is unaffected. Default: every program.
   */
  agents?: AgentsSetting;
};

/** An open store handle. All operations check for Closed or MaintenanceInProgress. */
export type Store = {
  /**
   * Blob storage operations, with validation and errors as in blobs.ts.
   * StoreHandle.run checks for close or maintenance before each operation.
   */
  readonly blobs: Blobs;
  /**
   * Append an event in BEGIN IMMEDIATE, which gets the next seq and the time.
   * Use AppendInput and return AppendReceipt.
   * Throw InvalidEvent, MissingBlob for an absent prerequisite,
   * or retryable Busy after a 5-second lock wait. Failed appends leave no writes.
   */
  append(input: AppendInput): AppendReceipt;
  /**
   * Ingest a Markdown, text, PDF, or DOCX file and return its docId, version, status
   * (added, moved, updated or unchanged), whether the document is removed, and its label.
   * Compute the location from its real path, hash the source for identity, and store only
   * extracted-text and outline blobs. Read the candidate documents in one state read and
   * stat their locations outside any transaction; in BEGIN IMMEDIATE, if the journal has not
   * moved since that read, choose the document by the identity rules (input.docId, current
   * location or another spelling of it, moved file, else a new document) and append its
   * events; otherwise repeat, at most three times. Do not restore a deleted document
   * automatically.
   *
   * host.run runs converters on cache misses with a 120-second deadline each; host.homeDir places
   * files outside a project. Throw InvalidEvent for invalid input, a nonregular file, a file
   * outside the scope's project, a location over 1024 bytes, size limits, or a docId whose
   * document still has a file here; Excluded for a file below a directory holding .agent-whisker-exclude, before the
   * file is opened; NoSuchDocument for a docId not in this scope and tier;
   * UnsupportedFormat for an unsupported extension or overlong title; NotUtf8 for invalid
   * text; NotAvailable for a missing converter, host.run or host.homeDir; ConvertFailed on
   * converter failure, timeout, or excessive output; NoTextLayer for a PDF without text;
   * or Busy on a lock wait or a journal that kept moving. Filesystem errors
   * propagate. Errors after blob writes may leave unreferenced blobs but no events.
   */
  ingestFile(input: IngestFileInput, host?: IngestHost): IngestFileResult;
  /**
   * Resolve a project from an absolute cwd in the maxTier view. Resolve its real path
   * and walk up to 64 levels for .git. Try the canonical origin first, then the repo
   * root and device path alias. Outside a repo, try ancestor path aliases nearest
   * first. Return the first matching projectId, scope, root, and alias type, or null
   * if there is no match or cwd is not an existing directory.
   *
   * Read bounded Git metadata directly without launching git. Throw InvalidArgument
   * for invalid cwd, maxTier, or extra fields, or Busy. Catching up writes state,
   * not the journal.
   */
  resolveProject(query: ResolveProjectQuery): ResolvedProject | null;
  /**
   * Register an existing absolute root from a human entry point. In BEGIN IMMEDIATE,
   * catch up state and check Git and path aliases in the sensitive view. Reuse an
   * existing project and fill missing aliases, or append a project and its aliases.
   * Return projectId, created, and aliasesAdded. Throw InvalidEvent for invalid
   * input, an absent directory, or conflicting alias owners, or Busy.
   * Failure leaves no writes.
   */
  addProject(input: AddProjectInput): AddProjectResult;
  /**
   * Deactivate or restore a project, retaining its scope and aliases. Throw
   * InvalidArgument for invalid input or a project that is not visible.
   */
  setProjectRemoved(input: SetProjectRemovedInput): SetProjectRemovedResult;
  /**
   * List the project's path aliases on this device in the maxTier view, in the order they were added, each marked
   * stale when no directory has that real path now. Throw InvalidArgument for invalid input or a project that is
   * not visible. Catching up writes state, not the journal.
   */
  projectPaths(query: ProjectPathsQuery): ProjectPathsResult;
  /**
   * Add an existing directory (a repository root, when inside a repository) as another path of a visible, active
   * project on this device by appending one project.alias; report the directory's remote when no project claims it.
   * Throw InvalidEvent for invalid input, an unknown or deregistered project, a missing directory, a directory whose
   * path or remote another project owns, or one inside or around another path of the project; or Busy. Failure leaves
   * no writes.
   */
  addProjectPath(input: AddProjectPathInput): AddProjectPathResult;
  /**
   * Remove one of the project's paths on this device, given exactly as projectPaths lists it (the directory need not
   * exist), by appending one project.unalias; report how many paths the project still has here. Throw InvalidEvent
   * for invalid input, a project that is not visible, or a path the list does not show; or Busy.
   * Failure leaves no writes.
   */
  removeProjectPath(input: RemoveProjectPathInput): RemoveProjectPathResult;
  /**
   * Delete or restore a document within the requested scope and view by appending a
   * change event. Does not delete files. Throw NoSuchDocument if not visible.
   */
  setDocumentDeleted(input: SetDocumentDeletedInput): SetDocumentDeletedResult;
  /**
   * List visible, nondeleted documents in byte order by scope and docId. The limit
   * is at least 1 (default 50, no maximum); pass next back verbatim as after. Throw InvalidArgument
   * for invalid input or cursor, or Busy. No journal writes.
   */
  catalog(query: CatalogQuery): CatalogResult;
  /**
   * Read extracted text by section or byte range. Pin the version and blob hashes
   * in one state read, then read by hash. Truncate at a character boundary up to
   * maxBytes (at least 4, default 16384, no maximum), setting more; continue with version
   * and end. Without a locator the text is read from its start, so a maxBytes of at least
   * its bytes reads the whole extracted text. A deleted (removed) document is read as one
   * that does not exist, by any version; older versions of a listed document stay readable.
   *
   * Throw InvalidArgument for invalid options, including conflicting or invalid
   * ranges; NoSuchDocument for an invisible or deleted document or a missing version;
   * NotACharBoundary, MissingBlob, CorruptBlob, NotUtf8, Busy, or InvalidEvent
   * for an invalid stored outline. No journal writes.
   */
  readSection(query: ReadSectionQuery): ReadSectionResult;
  /**
   * For each document version in query.docs, in order, the time it entered the library and its current locations as
   * the state records them, with this device's id and project roots (DocumentSource), for markSource to check after
   * the caller is done with the store. Only the view is read: a version outside query.scopes, above query.maxTier or
   * of a removed document comes back as one that does not exist (ingestedMs null, source ""). Pass the scopes the
   * references were searched or read in. One state read; touches no source file. Throw InvalidArgument for a
   * malformed query, Busy, or Corrupt for a journal without a device id. No journal writes.
   */
  documentSources(query: DocumentSourcesQuery): DocumentSource[];
  /**
   * The visible, undeleted documents in query.scopes with a current location here at query.path (a source as answers
   * show it, with `~/`, or absolute), in scope order and then by id (DocumentAt); one state read using the
   * current-location index. Throw InvalidArgument for a malformed query, Busy, or Corrupt for a journal without a
   * device id. No journal writes.
   */
  documentsAt(query: DocumentsAtQuery): DocumentAt[];
  /**
   * Read this store's device ID (meta.device_id), which init, install's init step, doctor and status print. No writes.
   * Throw Corrupt when journal.db has no device id.
   */
  identity(): StoreIdentity;
  /**
   * Bring the document index up to date. Read the projection cursor and current
   * nondeleted document versions before touching index.db. Rebuild on revision
   * mismatch or rebuild: true. An up-to-date index returns upToDate; newer work or
   * a replaced build stops this run with superseded.
   *
   * Commit a transaction per document, so interrupted work can resume. Count each
   * document once as added, replaced, removed, or failed; kind-only edits do not
   * count. An unreadable blob or invalid outline fails only that document.
   *
   * Open index.db lazily, creating it if needed. Throw InvalidEvent for invalid
   * options before any I/O, Busy after 5 seconds waiting for a state or index write
   * lock, Corrupt for a damaged index, or StorageFailed for an index or a blob that
   * cannot be read or written. The journal is not written;
   * the projection and index may be.
   */
  syncIndex(options?: { rebuild?: boolean }): SyncIndexResult;
  /**
   * Search the requested scopes and tier, optionally filtering by kind. Pass 1 to
   * 8 scopes and subqueries; each query is at most 1024 UTF-8 bytes. Limit is 1 to
   * 50, default 8. Catch up the index when possible, unless syncIndex is false; on
   * Busy, or without catch-up, use the existing index only if its revisions are compatible.
   *
   * Rank a bounded list per query by BM25 and fuse ranks. Recheck visible versions and
   * blob hashes against state before reading text, so a stale index cannot expose
   * inaccessible, removed, or replaced content. Return hits, a stale flag for
   * potentially incomplete results, and the dropped count for unreadable content.
   *
   * Throw InvalidArgument before opening databases for invalid input, Busy if
   * state verification times out, or Corrupt for an invalid index. Catch-up may
   * write state and index, not the journal.
   */
  search(query: SearchQuery): SearchResult;
  /**
   * Find every line of the visible documents' extracted text that a pattern matches (a regular expression, or a
   * fixed string), without reading the index: one state read pins each document's current version and text blob,
   * then every pinned text is read and searched. Counts every matching line and document, and lists the first limit
   * lines (default 100, no maximum) with line, page and byte range, or with list documents the first limit
   * documents, in order of source. With deadlineMs it stops between two documents once that long has passed, and
   * says so with stopped.
   *
   * Throw InvalidArgument for invalid input, a pattern that does not compile included, or Busy. A document whose
   * text blob is missing or corrupt is counted in unreadable, not thrown. Catch-up may write state, not the journal.
   */
  grep(query: GrepQuery): GrepResult;
  /**
   * Read document index status without opening a write transaction or creating a
   * database. Return present: false for a missing or empty index. Otherwise report
   * document and chunk counts, the first 100 failed documents in key order and
   * their total, the build ID, high and done cursors, and recorded revisions.
   * Throw Corrupt for invalid index contents or identity, or Busy. No state read or writes.
   */
  indexStatus(): IndexStatus;
  /**
   * Read what derived/vectors.db holds (the model, the vectors' length, how many documents and chunks, how many of them
   * embedded from shortened text, how many failed, whether it was made by this code's revisions) without opening a
   * write transaction or creating the file: { present: false } for a store that never embedded. Throw StoreTooNew,
   * Corrupt, StorageFailed or Busy.
   */
  vectorStatus(): VectorStatus;
  /**
   * What a plan for this model, passage template and tier would still embed, counted without writing anything
   * (storeVectorPending in vectors.ts): the indexed documents of the tiers up to maxTier whose vectors vectors.db does
   * not hold, every stored row counting as missing when the file is absent or was made for another model, passage
   * template or revision of the code. Creates neither vectors.db nor index.db. Throw InvalidArgument for bad options,
   * StoreTooNew, Corrupt, StorageFailed or Busy.
   */
  vectorPending(options: { model: string; passage: string; maxTier: "open" | "personal" }): {
    documents: number;
    chunks: number;
  };
  /**
   * One planning step of the semantic stage (storePlanVectors in vectors.ts): bring vectors.db to the model, the
   * passage template and this code's revisions, delete the vectors that are no longer right, and return the next whole
   * documents to embed, about maxChunks chunks of them (default 256) with the text of each chunk (the passage template
   * filled), and what is still pending. retry first makes the failed documents and those embedded from shortened text
   * pending again. Opens or creates vectors.db and reads index.db, which must be usable (it is not made so: an unusable
   * one gives no work). Throw InvalidArgument for bad options, StoreTooNew, Corrupt, StorageFailed or Busy. No journal
   * writes.
   */
  planVectors(options: {
    model: string;
    passage: string;
    maxTier: "open" | "personal";
    maxChunks?: number;
    retry?: boolean;
    skip?: ReadonlySet<string>;
  }): {
    work: VectorWork[];
    pending: { documents: number; chunks: number };
  };
  /**
   * Keep the vectors of documents a plan asked for and the endpoint answered (storeApplyVectors): only those whose
   * model, passage template, revisions and key still stand are written, the rest counted in stale; a document that
   * could not be embedded is recorded as failed, with the reason, and one embedded from shortened text is marked so
   * (shortened counts those written). Idempotent. Throw InvalidArgument for vectors that are not one per chunk of equal
   * length, StoreTooNew, Corrupt, StorageFailed or Busy.
   */
  applyVectors(result: { model: string; passage: string; documents: readonly EmbeddedDocument[] }): {
    written: number;
    chunks: number;
    shortened: number;
    failed: number;
    stale: number;
  };
  /**
   * Collect session files from every session source (one root per row) into truth/sessions.db and catch up
   * the index. Pass absolute roots. Skip missing directories and mark lost sources
   * without removing retained entries. Return files, parsed, removed, unchanged,
   * and missing counts. Do not write source files or the journal.
   * Throw InvalidArgument, Busy, or Corrupt; filesystem errors propagate.
   */
  syncSessions(roots: SessionRoots): SyncSessionsResult;
  /**
   * Search retained sessions or list recent ones when no query is supplied.
   * SessionSearchQuery accepts up to eight queries, harness, cwd prefix, time
   * bounds, and a limit of at least 1 (default 8, no maximum). Return the last index sync time.
   * Read-only: do not catch up or create databases. Throw InvalidArgument, NoSuchSession
   * (an unknown parent or session), Busy, or Corrupt.
   */
  searchSessions(query: SessionSearchQuery): SessionSearchResult;
  /**
   * Count the sessions, main and subagent (main only with subagents false), with a shown entry of any role holding
   * every word of one of the queries as searchSessions reads them, or with files in their place naming one of the files
   * at a path boundary as searchSessions' file keeps them (a Windows path a tool call's JSON arguments escape included),
   * within projectCwd's sessions when given and without exceptSession's entries, and the latest such entry's time
   * (storeCountSessions). Read-only, as searchSessions.
   * Throw InvalidArgument, StoreTooNew, Busy, or Corrupt.
   */
  countSessions(query: SessionCountQuery): SessionCount;
  mainSessionSummary(scope?: MainSessionScope): MainSessionSummary;
  /**
   * Find every entry of the retained sessions whose text a pattern matches (a regular expression, or a fixed string,
   * with grep's rules), within searchSessions' filters but searching every role and subagent sessions by default.
   * Reads truth/sessions.db in one read snapshot, never the session index. Counts every matching entry and session,
   * and lists the first limit entries (default 100, no maximum), or with list sessions the first limit sessions,
   * newest session first (storeGrepSessions). With deadlineMs it stops between two entries once that long has passed,
   * and says so with stopped. Read-only: nothing is created, caught up or written. Throw InvalidArgument,
   * NoSuchSession (an unknown parent or session), StoreTooNew, Busy, or Corrupt.
   */
  grepSessions(query: SessionGrepQuery): SessionGrepResult;
  /**
   * Read part of one session in source order, within the response budget (maxBytes, default 24 KB).
   * Try to refresh changed sources. Read from retained entries so a missing source
   * does not erase dialogue. Throw InvalidArgument, NoSuchSession, Busy, or Corrupt;
   * filesystem errors propagate.
   */
  readSession(query: SessionReadQuery): SessionReadResult;

  /**
   * Forget a session, with the subagent sessions linked to it, erasing them from both
   * session databases, or undo the marker and report whether the source still exists.
   * CLI only; no journal writes. Throw InvalidArgument, NoSuchSession, Busy, or Corrupt.
   */
  forgetSession(session: string, undo?: boolean): ForgetResult;
  /**
   * Read per-harness session status: last synced roots, presence, file and session
   * counts, entries, skipped lines, and time range. Report present: false if the
   * retained database is absent. Do not create databases. Throw Busy or Corrupt.
   */
  sessionStatus(): SessionStatus;
  /**
   * Compact derived/index.db or derived/sessions.db with VACUUM when at least 16 MiB and a third of the file are free
   * pages, its live data is at most 128 MiB, the disk has room, and no other connection is writing it; see
   * storeCompactDerived in compact.ts. Return the CompactResult: compacted, or why not (absent, busy, not-needed,
   * too-large, low-disk). Never waits for a lock; holds the write lock while VACUUM copies. Never touches truth/ or
   * state.db. Throw InvalidArgument for any other file, Corrupt or StoreTooNew for an unusable database. No journal writes.
   */
  compactDerived(file: CompactFile): CompactResult;
  /**
   * Count documents visible to MCP by source folder. Read state without projection
   * catch-up or waiting on its write lock, so the result may lag the service.
   * Read-only; SQLite errors propagate.
   */
  libraryOverview(): LibraryOverview;
  /**
   * Read state after catching up the journal, using the same state transaction
   * for projection and query. StateReader defines arguments and query errors.
   */
  readonly state: StateReader;
  /**
   * Stop maintenance polling, close all database connections, then release the shared
   * lock. Closing a closed or yielded handle is a no-op. Later calls report Closed
   * for an explicit close and MaintenanceInProgress for a yielded handle.
   */
  close(): void;
};

/**
 * Open the store and return a process-local handle. Validate the layout before
 * the lock (home, maintenance/, store.lock) and check maintenance requests before
 * taking a shared lock. Only check the truth layout after locking: maintenance
 * can change it before then. Open and validate journal.db before touching
 * derived/, so a journal this code refuses leaves the store unchanged. Then remove
 * invalid requests and stale derived or blob temporary files as needed (a moved-aside
 * vectors.db stays while derived/ has none, for index repair: removeDerivedLeftovers'
 * keepVectors), create or open state.db, and start maintenance polling unless disabled.
 *
 * Throw InvalidEvent for invalid options; NotAStore for missing required paths
 * or an unrecognized store identity, including a journal.db from before format 3
 * (see openJournalDb for its message and details); StoreTooNew for a newer schema
 * with the expected identity; MaintenanceInProgress for a request or blocked lock;
 * Corrupt for a damaged or invalid database, or a journal.db without
 * meta.journal_id; StorageFailed when a file or directory of the store cannot be
 * read or written (its permissions, a full disk, I/O), which is not damage and
 * changes nothing (openFailure, and each database's open); or Busy after 5 seconds
 * waiting for a database write lock.
 * Close opened connections and release the lock on failure. On success, retain
 * both connections and the shared lock until close or yield.
 */
export function openStore(options: OpenStoreOptions): Store {
  const home = checkHome(options);
  const now = options.now ?? Date.now;
  if (typeof now !== "function") throw new StoreError("InvalidEvent", "now must be a function returning milliseconds");
  const yieldCheck = checkFlag(options.yieldCheck, "yieldCheck");
  const check = checkFlag(options.check, "check");

  const paths = storePaths(home);
  try {
    requireLayout(paths, lockLayout(paths));
    if (hasValidRequest(paths.maintenance, { removeStale: true })) throw maintenanceInProgress();
  } catch (error) {
    throw openFailure(error, paths);
  }
  const lock = acquireSharedLock(paths);
  let journal: DatabaseSync | undefined;
  let state: DatabaseSync | undefined;
  try {
    // Inspect truth while holding the shared lock; maintenance can move the journal.
    requireLayout(paths, [
      { path: paths.truth, kind: "dir" },
      { path: paths.journal, kind: "file" },
      { path: paths.blobs, kind: "dir" },
      { path: paths.blobsTmp, kind: "dir" },
    ]);
    journal = openJournalDb(paths.journal, { check });
    // Use the same cleanup as removeDerived for directories left by interrupted removal, keeping a moved-aside
    // vectors.db while derived/ has none, for the repair run again to bring back.
    removeDerivedLeftovers(paths.home, { keepVectors: true });
    const createdDerived = ensurePrivateDir(paths.derived);
    if (createdDerived) fsyncDir(paths.home);
    const stateExisted = lstatOrNull(paths.state) !== null;
    state = openStateDb(paths.state, { check }, options.observers?.host);
    if (!stateExisted) fsyncDir(paths.derived);
    removeOldBlobTemps(paths.blobsTmp, Date.now());
  } catch (error) {
    closeQuietly(state);
    closeQuietly(journal);
    lock.release();
    throw openFailure(error, paths);
  }
  // Keep check on the handle for the first lazy index open.
  const handle = new StoreHandle(
    paths,
    now,
    journal,
    state,
    lock,
    yieldCheck,
    check,
    options.agents ?? ALL_AGENTS,
    options.observers,
  );
  try {
    handle.run(upgradeTokenizerIndexes);
    return handle;
  } catch (error) {
    handle.close();
    throw error;
  }
}

/** Only migrate identified t1 indexes. Absent, damaged, or future files remain the responsibility of their reader. */
function upgradeTokenizerIndexes(ctx: CallContext): void {
  const legacy = (peek: () => DatabaseSync | null, sql: string): boolean => {
    let db: DatabaseSync | null = null;
    try {
      db = peek();
      return db?.prepare(sql).get() !== undefined;
    } catch (error) {
      if (error instanceof StoreError || sqliteErrcode(error) !== undefined) return false;
      throw error;
    } finally {
      db?.close();
    }
  };
  if (
    legacy(
      () => peekIndexDb(ctx.paths.index, { check: false }),
      "SELECT 1 FROM index_meta WHERE key = 'tokenizer_rev' AND value = 't1'",
    )
  )
    storeSyncIndex(ctx);
  if (
    legacy(
      () => peekSessionsDb(ctx.paths.sessions, { check: false }),
      "SELECT 1 FROM session_meta WHERE key = 'rev' AND value GLOB 't1/*'",
    )
  ) {
    const kept = peekKeptSessionsDb(ctx.paths.keptSessions, { check: ctx.check });
    if (!kept) return;
    try {
      const synced = kept.prepare("SELECT value FROM session_meta WHERE key = 'synced_ms'").get();
      eraseFromSessionIndex(ctx.sessions(), kept, Number(synced?.value ?? ctx.now()));
    } finally {
      kept.close();
    }
  }
}

/**
 * An error of openStore as it is thrown: a Node filesystem error of its own steps on the store's directories (the
 * layout checks, maintenance requests, leftover and temporary-file cleanup, creating derived/) becomes StorageFailed
 * (fileSystemFailed), naming the path it failed on relative to the data directory ("." for the directory itself);
 * any other error is returned unchanged, the databases' opens having mapped their own. Pure.
 */
function openFailure(error: unknown, paths: StorePaths): unknown {
  const path = error instanceof Error ? (error as NodeJS.ErrnoException).path : undefined;
  const rel = typeof path === "string" ? relative(paths.home, path) : "";
  const file = rel === "" ? "." : rel.startsWith("..") || isAbsolute(rel) ? basename(rel) : rel;
  return fileSystemFailed(error, file) ?? error;
}

function checkFlag(value: unknown, name: string): boolean {
  if (value === undefined) return true;
  if (typeof value !== "boolean") throw new StoreError("InvalidEvent", `${name} must be a boolean`);
  return value;
}

function maintenanceInProgress(message = "maintenance is in progress or waiting; try again later"): StoreError {
  return new StoreError("MaintenanceInProgress", message);
}

/**
 * Remove regular files older than a day relative to nowMs. Skip subdirectories
 * and tolerate a file disappearing before deletion.
 */
function removeOldBlobTemps(dir: string, nowMs: number): void {
  for (const entry of readDir(dir)) {
    const path = join(dir, entry);
    const stats = lstatOrNull(path);
    if (stats?.isFile() && nowMs - stats.mtimeMs > BLOB_TMP_MAX_AGE_MS) rmSync(path, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Handle lifecycle
// ---------------------------------------------------------------------------

/** Handle state: open, yielded to maintenance, or explicitly closed. */
type HandleStatus = "open" | "yielded" | "closed";

/**
 * Internal implementation of the Store API. Core may access run via asHandle.
 * An outermost call yields to a valid maintenance request before using the store.
 * An unref'ed 2-second timer covers idle processes. If a request is seen during
 * a call, yield after the outermost call returns. The SQLite API is synchronous;
 * tests can call yieldCheckTick directly to exercise deferral.
 *
 * Yielded handles report MaintenanceInProgress; explicitly closed handles report
 * Closed. Reopen to resume use.
 */
class StoreHandle implements Store {
  /** Paths in the store directory. */
  readonly paths: StorePaths;
  /** Injected clock, in milliseconds. */
  readonly now: () => number;
  /** Frozen Store.blobs operations using paths.blobs, guarded by run. */
  readonly blobs: Blobs;
  /** Frozen Store.state reader created at construction. All methods call run. */
  readonly state: StateReader;
  #status: HandleStatus = "open";
  #context: CallContext | null;
  #lock: SharedLock | null;
  /** index.db connection, null until the first CallContext.index() call. */
  #index: DatabaseSync | null = null;
  /** sessions.db connection, null until the first CallContext.sessions() call. */
  #sessions: DatabaseSync | null = null;
  /** vectors.db connection, null until the first CallContext.vectors() call. */
  #vectors: DatabaseSync | null = null;
  /** Whether to quick-check lazily opened databases. */
  readonly #check: boolean;
  #timer: ReturnType<typeof setInterval> | null = null;
  /** Call depth. Only the outermost call checks requests and performs a deferred yield. */
  #depth = 0;
  /** The timer saw a maintenance request; yield when the current outermost call ends. */
  #yieldPending = false;

  /**
   * openStore passes already-locked connections, optional observers, and the
   * quick-check setting for lazy opens. yieldCheck starts maintenance polling.
   */
  constructor(
    paths: StorePaths,
    now: () => number,
    journal: DatabaseSync,
    state: DatabaseSync,
    lock: SharedLock,
    yieldCheck: boolean,
    check: boolean,
    agents: AgentsSetting,
    observers?: StoreObservers,
  ) {
    this.paths = paths;
    this.now = now;
    this.#check = check;
    this.#context = {
      observers,
      journal,
      state,
      paths,
      now,
      index: () => this.#indexConnection(),
      openedIndex: () => (this.#index?.isOpen ? this.#index : null),
      sessions: () => this.#sessionsConnection(),
      openedSessions: () => (this.#sessions?.isOpen ? this.#sessions : null),
      vectors: () => this.#vectorsConnection(),
      openedVectors: () => (this.#vectors?.isOpen ? this.#vectors : null),
      check,
      agents,
    };
    this.#lock = lock;
    this.blobs = Object.freeze({
      put: (bytes: Uint8Array) => this.run(({ paths, observers }) => putBlob(paths.blobs, bytes, observers?.host)),
      get: (hash: string) => this.run(({ paths }) => getBlob(paths.blobs, hash)),
      has: (hash: string) => this.run(({ paths }) => hasBlob(paths.blobs, hash)),
      unreferenced: () => this.run(({ paths, journal }) => unreferencedBlobs(paths.blobs, journal)),
    });
    this.state = createStateReader(this);
    if (yieldCheck) {
      this.#timer = setInterval(() => this.yieldCheckTick(), YIELD_INTERVAL_MS);
      this.#timer.unref();
    }
  }

  /** Current handle state. */
  get status(): HandleStatus {
    return this.#status;
  }

  /**
   * Check the handle, run fn with a CallContext, and return its result unchanged.
   * Throw Closed after explicit close or MaintenanceInProgress after yielding.
   * On a valid request, the outermost call yields without invoking fn. An ongoing
   * call may finish normally before a deferred yield. Callback errors propagate.
   * This wrapper starts no transaction; fn controls its own locks.
   */
  run<T>(fn: (ctx: CallContext) => T): T {
    const ctx = this.#usableContext();
    if (this.#depth === 0 && hasValidRequest(this.paths.maintenance)) {
      this.#yieldNow();
      throw maintenanceInProgress("maintenance requested; this handle yielded and must be reopened");
    }
    this.#depth++;
    try {
      return fn(ctx);
    } finally {
      this.#depth--;
      if (this.#depth === 0 && this.#yieldPending && this.#status === "open") this.#yieldNow();
    }
  }

  /**
   * Poll for a maintenance request and yield now or when the active call finishes.
   * Never throw from the timer. Treat request-read errors as a missed poll.
   */
  yieldCheckTick(): void {
    if (this.#status !== "open") return;
    let requested = false;
    try {
      requested = hasValidRequest(this.paths.maintenance);
    } catch {
      return;
    }
    if (!requested) return;
    if (this.#depth > 0) {
      this.#yieldPending = true;
      return;
    }
    this.#yieldNow();
  }

  /** Append through storeAppend after the handle preflight. */
  append(input: AppendInput): AppendReceipt {
    return this.run((ctx) => storeAppend(ctx, input));
  }

  /** Ingest a file through storeIngestFile after the handle preflight. */
  ingestFile(input: IngestFileInput, host?: IngestHost): IngestFileResult {
    return this.run((ctx) => storeIngestFile(ctx, input, host));
  }

  /** Resolve a project through storeResolveProject after the handle preflight. */
  resolveProject(query: ResolveProjectQuery): ResolvedProject | null {
    return this.run((ctx) => storeResolveProject(ctx, query));
  }

  /** Register a project through storeAddProject after the handle preflight. */
  addProject(input: AddProjectInput): AddProjectResult {
    return this.run((ctx) => storeAddProject(ctx, input));
  }

  /** Change project activation after the handle preflight. */
  setProjectRemoved(input: SetProjectRemovedInput): SetProjectRemovedResult {
    return this.run((ctx) => storeSetProjectRemoved(ctx, input));
  }

  /** List a project's paths through storeProjectPaths after the handle preflight. */
  projectPaths(query: ProjectPathsQuery): ProjectPathsResult {
    return this.run((ctx) => storeProjectPaths(ctx, query));
  }

  /** Add a project path through storeAddProjectPath after the handle preflight. */
  addProjectPath(input: AddProjectPathInput): AddProjectPathResult {
    return this.run((ctx) => storeAddProjectPath(ctx, input));
  }

  /** Remove a project path through storeRemoveProjectPath after the handle preflight. */
  removeProjectPath(input: RemoveProjectPathInput): RemoveProjectPathResult {
    return this.run((ctx) => storeRemoveProjectPath(ctx, input));
  }

  /** Change document deletion state after the handle preflight. */
  setDocumentDeleted(input: SetDocumentDeletedInput): SetDocumentDeletedResult {
    return this.run((ctx) => storeSetDocumentDeleted(ctx, input));
  }

  /** Read the catalog through storeCatalog after the handle preflight. */
  catalog(query: CatalogQuery): CatalogResult {
    return this.run((ctx) => storeCatalog(ctx, query));
  }

  /** Read a section through storeReadSection after the handle preflight. */
  readSection(query: ReadSectionQuery): ReadSectionResult {
    return this.run((ctx) => storeReadSection(ctx, query));
  }

  /** Read document sources through storeDocumentSources after the handle preflight. */
  documentSources(query: DocumentSourcesQuery): DocumentSource[] {
    return this.run((ctx) => storeDocumentSources(ctx, query));
  }

  /** Find documents by path through storeDocumentsAt after the handle preflight. */
  documentsAt(query: DocumentsAtQuery): DocumentAt[] {
    return this.run((ctx) => storeDocumentsAt(ctx, query));
  }

  /** Read the device id after the handle preflight. */
  identity(): StoreIdentity {
    return this.run((ctx) => ({ deviceId: readDeviceId(ctx.journal) }));
  }

  /** Sync the index after the handle preflight, passing options to storeSyncIndex for validation. */
  syncIndex(options?: { rebuild?: boolean }): SyncIndexResult {
    return this.run((ctx) => storeSyncIndex(ctx, options));
  }

  /** Search through storeSearch after the handle preflight. */
  search(query: SearchQuery): SearchResult {
    return this.run((ctx) => storeSearch(ctx, query));
  }

  /** Search document text through storeGrep after the handle preflight. */
  grep(query: GrepQuery): GrepResult {
    return this.run((ctx) => storeGrep(ctx, query));
  }

  /** Read index status through storeIndexStatus after the handle preflight. */
  indexStatus(): IndexStatus {
    return this.run((ctx) => storeIndexStatus(ctx));
  }

  /** Read the vector status through storeVectorStatus after the handle preflight. */
  vectorStatus(): VectorStatus {
    return this.run((ctx) => storeVectorStatus(ctx));
  }

  /** Count what a plan would still embed through storeVectorPending after the handle preflight. */
  vectorPending(options: Parameters<typeof storeVectorPending>[1]): ReturnType<typeof storeVectorPending> {
    return this.run((ctx) => storeVectorPending(ctx, options));
  }

  /** Plan the next vectors to make through storePlanVectors after the handle preflight. */
  planVectors(options: Parameters<typeof storePlanVectors>[1]): ReturnType<typeof storePlanVectors> {
    return this.run((ctx) => storePlanVectors(ctx, options));
  }

  /** Keep made vectors through storeApplyVectors after the handle preflight. */
  applyVectors(result: Parameters<typeof storeApplyVectors>[1]): ReturnType<typeof storeApplyVectors> {
    return this.run((ctx) => storeApplyVectors(ctx, result));
  }

  /** Sync sessions through storeSyncSessions after the handle preflight. */
  syncSessions(roots: SessionRoots): SyncSessionsResult {
    return this.run((ctx) => storeSyncSessions(ctx, roots));
  }

  /** Search sessions through storeSearchSessions after the handle preflight. */
  searchSessions(query: SessionSearchQuery): SessionSearchResult {
    return this.run((ctx) => storeSearchSessions(ctx, query));
  }

  /** Count sessions through storeCountSessions after the handle preflight. */
  countSessions(query: SessionCountQuery): SessionCount {
    return this.run((ctx) => storeCountSessions(ctx, query));
  }

  mainSessionSummary(scope: MainSessionScope = {}): MainSessionSummary {
    return this.run((ctx) => storeMainSessionSummary(ctx, scope));
  }

  /** Search the retained sessions' text through storeGrepSessions after the handle preflight. */
  grepSessions(query: SessionGrepQuery): SessionGrepResult {
    return this.run((ctx) => storeGrepSessions(ctx, query));
  }

  /** Read a session through storeReadSession after the handle preflight. */
  readSession(query: SessionReadQuery): SessionReadResult {
    return this.run((ctx) => storeReadSession(ctx, query));
  }

  /** Update retained session state after the handle preflight. */
  forgetSession(session: string, undo = false): ForgetResult {
    return this.run((ctx) => storeForgetSession(ctx, session, undo));
  }

  /** Read session status through storeSessionStatus after the handle preflight. */
  sessionStatus(): SessionStatus {
    return this.run((ctx) => storeSessionStatus(ctx));
  }

  /** Compact a derived index through storeCompactDerived after the handle preflight. */
  compactDerived(file: CompactFile): CompactResult {
    return this.run((ctx) => storeCompactDerived(ctx, file));
  }

  /** Read the library summary through storeLibraryOverview after the handle preflight. */
  libraryOverview(): LibraryOverview {
    return this.run((ctx) => storeLibraryOverview(ctx));
  }

  /**
   * Return the open index connection or open it while run holds the shared lock.
   * Store the connection before syncing a newly created file's directory, so the
   * handle still owns it if sync fails. Open failures such as Corrupt or Busy
   * leave no cached connection and propagate unchanged.
   */
  #indexConnection(): DatabaseSync {
    if (this.#index?.isOpen) return this.#index;
    if (this.#status !== "open") throw new InternalError("the index connection was asked for on a closed handle");
    const existed = lstatOrNull(this.paths.index) !== null;
    this.#index = openIndexDb(this.paths.index, { check: this.#check });
    if (!existed) fsyncDir(this.paths.derived);
    return this.#index;
  }

  /**
   * Open the session index like the document index. Like every derived file it
   * commits without a sync (configureConnection in db.ts): a power loss can take
   * back recent index transactions, which the next catch-up redoes from the
   * retained database.
   */
  #sessionsConnection(): DatabaseSync {
    if (this.#sessions?.isOpen) return this.#sessions;
    if (this.#status !== "open") throw new InternalError("the sessions connection was asked for on a closed handle");
    const existed = lstatOrNull(this.paths.sessions) !== null;
    this.#sessions = openSessionsDb(this.paths.sessions, { check: this.#check });
    if (!existed) fsyncDir(this.paths.derived);
    return this.#sessions;
  }

  /** Open vectors.db like the session index: stored on the handle before its directory is synced. */
  #vectorsConnection(): DatabaseSync {
    if (this.#vectors?.isOpen) return this.#vectors;
    if (this.#status !== "open") throw new InternalError("the vectors connection was asked for on a closed handle");
    const existed = lstatOrNull(this.paths.vectors) !== null;
    this.#vectors = openVectorsDb(this.paths.vectors, { check: this.#check });
    if (!existed) fsyncDir(this.paths.derived);
    return this.#vectors;
  }

  /** Close according to Store.close. */
  close(): void {
    if (this.#status !== "open") return;
    this.#shutdown("closed");
  }

  /**
   * Yield and ignore close errors. The timer must not crash, a preflight must report
   * MaintenanceInProgress, and a deferred yield must not obscure a completed call.
   * Shutdown releases the lock and marks the handle yielded even if cleanup fails.
   */
  #yieldNow(): void {
    try {
      this.#shutdown("yielded");
    } catch {
      // Do not replace the maintenance or call outcome with a close error.
    }
  }

  #usableContext(): CallContext {
    if (this.#status === "closed") throw new StoreError("Closed", "this store handle was closed");
    if (this.#status === "yielded") {
      throw maintenanceInProgress("this handle yielded to maintenance; open a new one");
    }
    if (this.#context === null) throw new InternalError("an open handle has no connections");
    return this.#context;
  }

  /**
   * Stop polling and close all database connections before releasing the shared lock.
   * Continue cleanup after any failure, then throw the first error. Open connections
   * must never outlive the lock.
   */
  #shutdown(status: "yielded" | "closed"): void {
    this.#status = status;
    this.#yieldPending = false;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    const context = this.#context;
    const lock = this.#lock;
    const index = this.#index;
    const sessions = this.#sessions;
    const vectors = this.#vectors;
    this.#context = null;
    this.#lock = null;
    this.#index = null;
    this.#sessions = null;
    this.#vectors = null;
    try {
      if (context?.journal.isOpen) context.journal.close();
    } finally {
      try {
        if (context?.state.isOpen) context.state.close();
      } finally {
        try {
          if (index?.isOpen) index.close();
        } finally {
          try {
            if (sessions?.isOpen) sessions.close();
          } finally {
            try {
              if (vectors?.isOpen) vectors.close();
            } finally {
              lock?.release();
            }
          }
        }
      }
    }
  }
}

/**
 * Get the internal handle for a Store returned by openStore. This is for core
 * and tests, not the package entry point. Throw InternalError for any other Store.
 */
export function asHandle(store: Store): StoreHandle {
  if (!(store instanceof StoreHandle)) throw new InternalError("not a store handle returned by openStore");
  return store;
}

// ---------------------------------------------------------------------------
// Filesystem helper
// ---------------------------------------------------------------------------

/** List a directory. Return an empty list if it disappeared after the layout check. */
function readDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
}
