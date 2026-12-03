// The observers a store handle and its Host can be given, and the values their callbacks are handed: the fields of
// OpenStoreOptions.observers (context.ts's StoreObservers) and of Host.storeIO (host.ts). Tests use them to pause,
// interleave or fail an operation at a fixed point; omitted, nothing is observed and nothing changes.
// Types only, importing nothing: each is declared apart from the module that calls it because context.ts and host.ts
// need them and nearly every module imports one of those two, so a declaration in the calling module would make an
// import cycle. The modules that call a callback use the values it is handed (IndexRevs, the snapshots) as well.

/**
 * Optional I/O observer of blobs.ts's putBlob, supplied through Host.storeIO.blobs; no observation when omitted.
 * beforeRename receives the absolute target path after both directory levels exist, before checking for the target and renaming.
 * Tests place identical content at the target here to deterministically exercise the "another process got there first" branch;
 * concurrent two-process tests use it to count collisions.
 */
export type BlobObserver = { beforeRename: (target: string) => void };

/**
 * Optional I/O observers of db.ts's openStateDb, supplied through Host.storeIO.stateOpen; all arguments are state.db paths.
 * - betweenSnapshotReads: inside the short read transaction, after identity but before emptiness (db.ts's readStateSnapshot).
 *   Using an empty WAL database, let another connection fully initialize and commit in this callback to test snapshot consistency.
 *   With the read transaction the second read still sees empty; without it, stale identity 0 mixes with new tables and falsely reports Corrupt.
 *   Observing only after the initial read cannot test this interleaving, so afterIdentityRead cannot replace this hook.
 *   Handle callback failures like read failures: roll back, close, and map through db.ts's mapOpenError.
 * - afterIdentityRead: after initial identity/emptiness reads and transaction end, before deciding whether to initialize.
 *   Let another connection initialize here to check the later write lock triggers an identity reread instead of duplicate table creation
 *   based on stale emptiness. Must wait until the read transaction ends: for an empty non-WAL file, its read lock prevents the other
 *   connection from enabling WAL and acquiring a write lock.
 */
export type StateOpenObserver = {
  betweenSnapshotReads: (path: string) => void;
  afterIdentityRead: (path: string) => void;
};

/**
 * Optional Host.storeIO.sessions observer of a session sync and of a session read's refresh (sessions-sync.ts's
 * collectFile, called by both). beforeFile runs before parsing each changed source, letting tests exercise a file
 * changing after enumeration or after a read's check.
 */
export type SessionObserver = { beforeFile: (path: string) => void };

/**
 * Optional observer callbacks for ingestFile (ingest-file.ts), supplied by callers through
 * OpenStoreOptions.observers.ingestFile; nothing is observed when omitted.
 * - afterBlobsStored: after the two blobs (extracted text and outline) are stored and crash point file.blobs-stored, before the write
 *   transaction opens. The journal.db write lock is not held.
 * - beforeCommit: after the appends are done (or it decided to append nothing) and crash point file.appended,
 *   before COMMIT. The write lock is held.
 * Test child processes pause at these two points so the parent can interleave two processes' ingests in a fixed
 * order ("two processes ingesting one file append one document and one version").
 * Errors thrown by the hooks are handled like ingestFile's own: thrown in beforeCommit, the whole transaction
 * rolls back.
 */
export type IngestFileObserver = { afterBlobsStored: () => void; beforeCommit: () => void };

/**
 * Optional observers of store.search (search.ts) from OpenStoreOptions.observers.search; only handles
 * explicitly given the same instance share them. The first three callbacks run
 * outside transactions, so tests may ingest or delete on the same
 * handle, subject to reentrancy checks. Observer errors propagate unchanged.
 *
 * afterSync runs before the index read, even if sync hit Busy or was skipped. afterIndexRead
 * runs before state verification and can make a candidate stale. afterStateRead
 * runs after pinning hashes but before loading blobs and can make them unreadable.
 * Host.storeIO.onBlobRead observes actual blob reads by hash.
 */
export type SearchObserver = {
  afterSync: () => void;
  afterIndexRead: () => void;
  afterStateRead: () => void;
};

/** Journal snapshot: the largest seq (0 for an empty journal) and meta.journal_id, which names the journal it belongs to. */
export type ProjectionSnapshot = { readonly seq: number; readonly journalId: string };

/**
 * Projection outcome for observers: fresh makes no changes, rebuild replays all
 * views, and incremental catches up from the cursor. viewsReplayed counts full
 * views replayed; eventsApplied counts deliveries to reducers, including separate
 * deliveries to different views. seq describes the snapshot.
 */
export type ProjectionOutcome = {
  readonly path: "fresh" | "rebuild" | "incremental";
  readonly seq: number;
  readonly viewsReplayed: number;
  readonly eventsApplied: number;
};

/**
 * Optional observers of one projection (replay.ts), for that call only. afterSnapshot runs after the journal
 * snapshot is pinned and before acquiring the state lock. Tests can use another
 * handle to append and project first, exercising the stale-snapshot case.
 * An error aborts the projection and propagates unchanged.
 *
 * onProjected receives the outcome before the query and should only observe.
 * The handle passes these options from OpenStoreOptions.observers.projection;
 * calling the same handle from an observer remains subject to reentrancy checks.
 */
export type ProjectionObserver = {
  afterSnapshot: (snapshot: ProjectionSnapshot) => void;
  onProjected: (outcome: ProjectionOutcome) => void;
};

/**
 * Optional observer of library-read.ts's readSection supplied through OpenStoreOptions.observers.section; no observation when omitted.
 * afterStateRead runs after reading state and pinning the version and both hashes, before reading blobs. No transaction is open then;
 * the hook may ingest through the same handle (run supports nesting). Tests ingest a new version here to check the result still uses
 * the pinned version. Propagate hook errors unchanged.
 */
export type SectionObserver = { afterStateRead: () => void };

/**
 * The five revision values the index is built with, recorded in index_meta.
 * - tokenizerRev: tokenize.ts's TOKENIZER_REV (index_meta's tokenizer_rev).
 * - chunkerRev: chunk.ts's CHUNKER_REV (chunker_rev).
 * - unicode: process.versions.unicode (unicode), the Unicode version of the Node that built the index. Recorded for
 *   status only, never compared: between Unicode 16.0 and 17.0 only characters new in 17.0 classify differently for
 *   the tokenizer, and comparing it made two Nodes on one machine refuse or rebuild each other's index.
 * - reducers: the value of cursor.reducers in state.db (reducers). The document set depends on which reducer
 *   version computed the state.
 * - viewRev: index-view.ts's INDEX_VIEW_REV (view_rev). An index written before the view existed has no such row,
 *   so index-db.ts's readIndexMeta returns null and the first sync rebuilds it. A separate value instead of a
 *   TOKENIZER_REV bump leaves the session index, which uses the same tokenizer but no view, alone.
 * index-db.ts's compareIndexRevs orders the other four stored values against the code's, value by value: an older
 * index is wiped, a newer one refused. A wipe records all five as the code reports them.
 */
export type IndexRevs = {
  tokenizerRev: string;
  chunkerRev: string;
  unicode: string;
  reducers: string;
  viewRev: string;
};

/**
 * A snapshot of the state: state.db's cursor, the journal seq it was caught up to. A larger seq is newer: the same
 * order the projector uses to decide "the cursor is newer than my snapshot".
 */
export type IndexSnapshot = { seq: number };

/** A document key (scope, docId). Received by the test hook afterDocument. */
type IndexDocKey = { scope: string; docId: string };

/** One registration (step 2 of syncIndex): the build_id at that time (B) and the registered snapshot (high = C). Received by the test hooks afterRegister and beforeFinish. */
export type IndexRegistration = { buildId: string; high: IndexSnapshot };

/**
 * Optional index observer callbacks, injected through OpenStoreOptions.observers.index; without revs the revision
 * values are used as is, and the other callbacks do not run by default. The steps named are those of syncIndex
 * (index-db.ts's storeSyncIndex).
 * Only handles that explicitly share the options go through the same callbacks; calling the same handle from inside
 * a callback must still guard against reentry.
 * Errors thrown by a hook propagate from syncIndex as is; when thrown no transaction is open, and transactions
 * committed earlier remain (tests use this to simulate "this sync died here").
 *
 * - revs(revs): receives the five revision values the code reports and returns the ones to use. Tests replace one
 *   of them to simulate "the code's revision changed". index-db.ts's currentIndexRevs goes through it too, so search
 *   sees the replaced values as well.
 * - afterStateRead(snapshot): after step 1 reads the state and before step 2 registers. The argument is this
 *   run's snapshot C. No database transaction is held. When the fast path (before step 1 in storeSyncIndex) finds
 *   the index caught up, it is called once after index.db is read and before upToDate is returned, without going
 *   through step 1. Called at most once per syncIndex; when index.db does not exist yet, always before it is first
 *   opened.
 * - afterRegister(registration): after step 2's registration transaction commits and before step 3 (only when
 *   high = C was actually registered; not for upToDate or superseded).
 * - afterDocument(key): after each document's transaction in step 3 ends (committed changes, or found it already
 *   as wanted and skipped). Crash-test child processes end themselves here (instead of crashPoint, a test hook ends
 *   the child between two transactions).
 * - beforeFinish(registration): after step 3, before step 4's closing transaction.
 */
export type IndexObserver = {
  revs: (revs: IndexRevs) => IndexRevs;
  afterStateRead: (snapshot: IndexSnapshot) => void;
  afterRegister: (registration: IndexRegistration) => void;
  afterDocument: (key: IndexDocKey) => void;
  beforeFinish: (registration: IndexRegistration) => void;
};
