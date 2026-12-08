// Observers for OpenStoreOptions.observers and Host.storeIO, letting tests pause, interleave or fail an operation at a
// fixed point. Types only, importing nothing: context.ts and host.ts need them and nearly every module imports one of
// those two, so declaring them in the calling module would make an import cycle.

/** beforeRename runs after both directory levels exist, before checking for the target and renaming. */
export type BlobObserver = { beforeRename: (target: string) => void };

/**
 * - betweenSnapshotReads: inside the read transaction, after identity and before emptiness. Without that transaction,
 *   a connection that initializes in between mixes stale identity 0 with new tables and is falsely reported Corrupt;
 *   afterIdentityRead runs too late to test this. A failure here is handled like a read failure.
 * - afterIdentityRead: after the read transaction ends, before deciding whether to initialize. It must wait for that
 *   end: on an empty non-WAL file the read lock stops another connection from enabling WAL and taking a write lock.
 */
export type StateOpenObserver = {
  betweenSnapshotReads: (path: string) => void;
  afterIdentityRead: (path: string) => void;
};

/** beforeFile runs before parsing each changed source, in a sync and in a read's refresh. */
export type SessionObserver = { beforeFile: (path: string) => void };

/**
 * - afterBlobsStored: after both blobs are stored, before the write transaction opens; no write lock is held.
 * - beforeCommit: after the appends, before COMMIT, with the write lock held; a throw rolls the whole transaction back.
 */
export type IngestFileObserver = { afterBlobsStored: () => void; beforeCommit: () => void };

/**
 * All three run outside transactions. afterSync runs even if sync hit Busy or was skipped; afterIndexRead runs before
 * state verification; afterStateRead runs after pinning hashes, before loading blobs.
 */
export type SearchObserver = {
  afterSync: () => void;
  afterIndexRead: () => void;
  afterStateRead: () => void;
};

/** seq is 0 for an empty journal. */
export type ProjectionSnapshot = { readonly seq: number; readonly journalId: string };

/** eventsApplied counts deliveries to reducers, so one event delivered to two views counts twice. */
export type ProjectionOutcome = {
  readonly path: "fresh" | "rebuild" | "incremental";
  readonly seq: number;
  readonly viewsReplayed: number;
  readonly eventsApplied: number;
};

/** afterSnapshot runs after the journal snapshot is pinned, before the state lock is taken. */
export type ProjectionObserver = {
  afterSnapshot: (snapshot: ProjectionSnapshot) => void;
  onProjected: (outcome: ProjectionOutcome) => void;
};

/** afterStateRead runs after the version and both hashes are pinned, before blobs are read, with no transaction open. */
export type SectionObserver = { afterStateRead: () => void };

/**
 * The revisions the index is built with, recorded in index_meta. An older stored value wipes the index, a newer one
 * is refused, except:
 * - unicode is recorded for status only, never compared: between Unicode 16.0 and 17.0 only characters new in 17.0
 *   classify differently for the tokenizer, and comparing it made two Nodes on one machine refuse or rebuild each
 *   other's index.
 * - viewRev is separate from TOKENIZER_REV so a bump leaves the session index, which shares the tokenizer but has no
 *   view, alone. An index older than the view has no such row and is rebuilt.
 */
export type IndexRevs = {
  tokenizerRev: string;
  chunkerRev: string;
  unicode: string;
  reducers: string;
  viewRev: string;
};

/** state.db's cursor: the journal seq the state was caught up to. */
export type IndexSnapshot = { seq: number };

type IndexDocKey = { scope: string; docId: string };

export type IndexRegistration = { buildId: string; high: IndexSnapshot };

/**
 * Steps are those of index-db.ts's storeSyncIndex. No transaction is open when a hook runs, so a throw leaves the
 * transactions committed before it.
 * - revs replaces the revisions the code reports, for search too.
 * - afterStateRead runs at most once per sync, after the state read and before registering, or on the fast path
 *   after index.db is read; when index.db does not exist yet, always before it is first opened.
 * - afterRegister runs only when this run's snapshot was actually registered.
 * - afterDocument runs after each document's transaction, including a skipped one.
 */
export type IndexObserver = {
  revs: (revs: IndexRevs) => IndexRevs;
  afterStateRead: (snapshot: IndexSnapshot) => void;
  afterRegister: (registration: IndexRegistration) => void;
  afterDocument: (key: IndexDocKey) => void;
  beforeFinish: (registration: IndexRegistration) => void;
};
