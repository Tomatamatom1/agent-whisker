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
import { applyExtraction, type ExtractionOptions, type ExtractionWork, planExtraction } from "./evidence/extraction.ts";
import { storeInspectEvidence } from "./evidence/library.ts";
import { storeRecordEvidence } from "./evidence/record.ts";
import type { EvidenceInput, EvidenceQuery, EvidenceReceipt, EvidenceRecord, Fact } from "./evidence/types.ts";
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
import { storeCountSessions, storeCountSessionsUpTo, storeSearchSessions } from "./sessions-search.ts";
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

const YIELD_INTERVAL_MS = 2_000;

const BLOB_TMP_MAX_AGE_MS = DAY_MS;

/** The device id is fixed at creation and names "here" in the store's locations. */
export type StoreIdentity = { deviceId: string };

type InitStoreOptions = {
  home: string;
  deviceId: string;
};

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
 * For the places that would advise `agent-whisker init` after a NotAStore: where this is false, init would refuse or
 * fail, so they pass core's message on instead. False whenever it cannot tell. Never throws.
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

export type OpenStoreOptions = {
  observers?: StoreObservers | undefined;
  home: string;
  /** The time of each append. Request and temporary-file ages use filesystem time instead. */
  now?: () => number;
  yieldCheck?: boolean;
  /** quick_check of the truth databases at open; frequent read-only clients may opt out. */
  check?: boolean;
  /** A sync skips the programs that are off, and searches, reads and status do not show them. */
  agents?: AgentsSetting;
};

/** Every call throws Closed after close and MaintenanceInProgress after the handle yielded. */
export type Store = {
  readonly blobs: Blobs;
  /** A failed append leaves no writes; Busy after a 5-second lock wait is retryable. */
  append(input: AppendInput): AppendReceipt;
  /**
   * Stores only extracted-text and outline blobs, never the source, and never restores a deleted document. Retries
   * at most three times while the journal keeps moving, then Busy. A failure after blob writes may leave unreferenced
   * blobs but no events.
   */
  ingestFile(input: IngestFileInput, host?: IngestHost): IngestFileResult;
  /** Reads bounded Git metadata without launching git. Catching up writes state, not the journal. */
  resolveProject(query: ResolveProjectQuery): ResolvedProject | null;
  /** Failure leaves no writes. */
  addProject(input: AddProjectInput): AddProjectResult;
  /** Keeps the project's scope and aliases. */
  setProjectRemoved(input: SetProjectRemovedInput): SetProjectRemovedResult;
  /** A path is stale when no directory has that real path now. */
  projectPaths(query: ProjectPathsQuery): ProjectPathsResult;
  /** Failure leaves no writes. */
  addProjectPath(input: AddProjectPathInput): AddProjectPathResult;
  /** The path is given exactly as projectPaths lists it; the directory need not exist. Failure leaves no writes. */
  removeProjectPath(input: RemoveProjectPathInput): RemoveProjectPathResult;
  /** Does not delete files. */
  setDocumentDeleted(input: SetDocumentDeletedInput): SetDocumentDeletedResult;
  /** Pass next back verbatim as after. */
  catalog(query: CatalogQuery): CatalogResult;
  /**
   * A deleted document reads as one that does not exist, by any version; older versions of a listed document stay
   * readable.
   */
  readSection(query: ReadSectionQuery): ReadSectionResult;
  /**
   * Pass the scopes the references were searched or read in: a version outside them reads as one that does not
   * exist. Touches no source file.
   */
  documentSources(query: DocumentSourcesQuery): DocumentSource[];
  documentsAt(query: DocumentsAtQuery): DocumentAt[];
  identity(): StoreIdentity;
  /**
   * Commits per document, so interrupted work resumes; an unreadable blob or invalid outline fails only that
   * document. Writes the projection and the index, never the journal.
   */
  syncIndex(options?: { rebuild?: boolean }): SyncIndexResult;
  recordEvidence(input: EvidenceInput): EvidenceReceipt;
  planEvidence(options: ExtractionOptions): ExtractionWork | null;
  applyEvidence(work: ExtractionWork, facts: readonly Fact[]): number;
  inspectEvidence(query: EvidenceQuery): EvidenceRecord[];
  /**
   * Rechecks visible versions and blob hashes against state before reading text, so a stale index cannot expose
   * removed or replaced content. Catch-up may write state and index, not the journal.
   */
  search(query: SearchQuery): SearchResult;
  /** Reads text blobs, not the index. A missing or corrupt blob is counted in unreadable, not thrown. */
  grep(query: GrepQuery): GrepResult;
  /** Creates nothing and opens no write transaction. */
  indexStatus(): IndexStatus;
  /** Creates nothing: { present: false } for a store that never embedded. */
  vectorStatus(): VectorStatus;
  /** Writes nothing, and creates neither vectors.db nor index.db. */
  vectorPending(options: { model: string; passage: string; maxTier: "open" | "personal" }): {
    documents: number;
    chunks: number;
  };
  /** Opens or creates vectors.db. An unusable index.db gives no work; it is not repaired here. */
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
  /** Idempotent: only vectors whose model, template, revisions and key still stand are written; the rest count as stale. */
  applyVectors(result: { model: string; passage: string; documents: readonly EmbeddedDocument[] }): {
    written: number;
    chunks: number;
    shortened: number;
    failed: number;
    stale: number;
  };
  /** Missing sources are marked lost; their retained entries stay. Never writes source files or the journal. */
  syncSessions(roots: SessionRoots): SyncSessionsResult;
  /** Read-only: neither catches up nor creates databases. */
  searchSessions(query: SessionSearchQuery): SessionSearchResult;
  /** Read-only, as searchSessions. */
  countSessions(query: SessionCountQuery): SessionCount;
  /** Main sessions that hold each query, counted no further than atMost + 1; null without a session index. */
  countSessionsUpTo(queries: readonly string[], limit: { atMost: number; exceptSession?: string }): number[] | null;
  mainSessionSummary(scope?: MainSessionScope): MainSessionSummary;
  /** Reads truth/sessions.db, never the session index. Read-only. */
  grepSessions(query: SessionGrepQuery): SessionGrepResult;
  /** Reads retained entries, so a missing source does not erase dialogue. */
  readSession(query: SessionReadQuery): SessionReadResult;

  /** CLI only; no journal writes. */
  forgetSession(session: string, undo?: boolean): ForgetResult;
  /** Creates no database. */
  sessionStatus(): SessionStatus;
  /** Never waits for a lock, and never touches truth/ or state.db. */
  compactDerived(file: CompactFile): CompactResult;
  /** Reads state without catch-up or waiting on its write lock, so the result may lag the service. */
  libraryOverview(): LibraryOverview;
  /** Catches up the journal in the same state transaction as the query. */
  readonly state: StateReader;
  close(): void;
};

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
    // Keep a moved-aside vectors.db while derived/ has none, for the repair run again to bring back.
    removeDerivedLeftovers(paths.home, { keepVectors: true });
    const createdDerived = ensurePrivateDir(paths.derived);
    if (createdDerived) fsyncDir(paths.home);
    const stateExisted = lstatOrNull(paths.state) !== null;
    state = openStateDb(paths.state, options.observers?.host);
    if (!stateExisted) fsyncDir(paths.derived);
    removeOldBlobTemps(paths.blobsTmp, Date.now());
  } catch (error) {
    closeQuietly(state);
    closeQuietly(journal);
    lock.release();
    throw openFailure(error, paths);
  }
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

/** Migrate identified legacy indexes only. Missing, damaged and future files belong to their reader. */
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
    legacy(() => peekIndexDb(ctx.paths.index), "SELECT 1 FROM index_meta WHERE key = 'tokenizer_rev' AND value = 't1'")
  )
    storeSyncIndex(ctx);
  let previous = false;
  if (
    legacy(
      () =>
        peekSessionsDb(ctx.paths.sessions, {
          check: false,
          onOlder: (version) => {
            previous = version === 2;
          },
        }),
      "SELECT 1 FROM session_meta WHERE key = 'rev' AND value GLOB 't1/*'",
    ) ||
    previous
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

/** The databases' opens map their own errors; this maps the filesystem errors of openStore's other steps. */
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

function removeOldBlobTemps(dir: string, nowMs: number): void {
  for (const entry of readDir(dir)) {
    const path = join(dir, entry);
    const stats = lstatOrNull(path);
    if (stats?.isFile() && nowMs - stats.mtimeMs > BLOB_TMP_MAX_AGE_MS) rmSync(path, { force: true });
  }
}

type HandleStatus = "open" | "yielded" | "closed";

/**
 * An outermost call yields to a valid maintenance request before using the store; an unref'ed timer covers idle
 * processes, and a request it sees during a call yields once the outermost call returns.
 */
class StoreHandle implements Store {
  readonly paths: StorePaths;
  readonly now: () => number;
  readonly blobs: Blobs;
  readonly state: StateReader;
  #status: HandleStatus = "open";
  #context: CallContext | null;
  #lock: SharedLock | null;
  #index: DatabaseSync | null = null;
  #sessions: DatabaseSync | null = null;
  #vectors: DatabaseSync | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #depth = 0;
  #yieldPending = false;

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

  get status(): HandleStatus {
    return this.#status;
  }

  /** Starts no transaction; fn controls its own locks. */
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

  /** Never throws from the timer: a failed request read is a missed poll. */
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

  append(input: AppendInput): AppendReceipt {
    return this.run((ctx) => storeAppend(ctx, input));
  }

  ingestFile(input: IngestFileInput, host?: IngestHost): IngestFileResult {
    return this.run((ctx) => storeIngestFile(ctx, input, host));
  }

  resolveProject(query: ResolveProjectQuery): ResolvedProject | null {
    return this.run((ctx) => storeResolveProject(ctx, query));
  }

  addProject(input: AddProjectInput): AddProjectResult {
    return this.run((ctx) => storeAddProject(ctx, input));
  }

  setProjectRemoved(input: SetProjectRemovedInput): SetProjectRemovedResult {
    return this.run((ctx) => storeSetProjectRemoved(ctx, input));
  }

  projectPaths(query: ProjectPathsQuery): ProjectPathsResult {
    return this.run((ctx) => storeProjectPaths(ctx, query));
  }

  addProjectPath(input: AddProjectPathInput): AddProjectPathResult {
    return this.run((ctx) => storeAddProjectPath(ctx, input));
  }

  removeProjectPath(input: RemoveProjectPathInput): RemoveProjectPathResult {
    return this.run((ctx) => storeRemoveProjectPath(ctx, input));
  }

  setDocumentDeleted(input: SetDocumentDeletedInput): SetDocumentDeletedResult {
    return this.run((ctx) => storeSetDocumentDeleted(ctx, input));
  }

  catalog(query: CatalogQuery): CatalogResult {
    return this.run((ctx) => storeCatalog(ctx, query));
  }

  readSection(query: ReadSectionQuery): ReadSectionResult {
    return this.run((ctx) => storeReadSection(ctx, query));
  }

  documentSources(query: DocumentSourcesQuery): DocumentSource[] {
    return this.run((ctx) => storeDocumentSources(ctx, query));
  }

  documentsAt(query: DocumentsAtQuery): DocumentAt[] {
    return this.run((ctx) => storeDocumentsAt(ctx, query));
  }

  identity(): StoreIdentity {
    return this.run((ctx) => ({ deviceId: readDeviceId(ctx.journal) }));
  }

  syncIndex(options?: { rebuild?: boolean }): SyncIndexResult {
    return this.run((ctx) => storeSyncIndex(ctx, options));
  }

  planEvidence(options: ExtractionOptions) {
    return this.run((ctx) => planExtraction(ctx, options));
  }
  applyEvidence(work: ExtractionWork, facts: readonly Fact[]): number {
    return this.run((ctx) => applyExtraction(ctx, work, facts));
  }
  recordEvidence(input: EvidenceInput): EvidenceReceipt {
    return this.run((ctx) => storeRecordEvidence(ctx, input));
  }
  inspectEvidence(query: EvidenceQuery): EvidenceRecord[] {
    return this.run((ctx) => storeInspectEvidence(ctx, query));
  }

  search(query: SearchQuery): SearchResult {
    return this.run((ctx) => storeSearch(ctx, query));
  }

  grep(query: GrepQuery): GrepResult {
    return this.run((ctx) => storeGrep(ctx, query));
  }

  indexStatus(): IndexStatus {
    return this.run((ctx) => storeIndexStatus(ctx));
  }

  vectorStatus(): VectorStatus {
    return this.run((ctx) => storeVectorStatus(ctx));
  }

  vectorPending(options: Parameters<typeof storeVectorPending>[1]): ReturnType<typeof storeVectorPending> {
    return this.run((ctx) => storeVectorPending(ctx, options));
  }

  planVectors(options: Parameters<typeof storePlanVectors>[1]): ReturnType<typeof storePlanVectors> {
    return this.run((ctx) => storePlanVectors(ctx, options));
  }

  applyVectors(result: Parameters<typeof storeApplyVectors>[1]): ReturnType<typeof storeApplyVectors> {
    return this.run((ctx) => storeApplyVectors(ctx, result));
  }

  syncSessions(roots: SessionRoots): SyncSessionsResult {
    return this.run((ctx) => storeSyncSessions(ctx, roots));
  }

  searchSessions(query: SessionSearchQuery): SessionSearchResult {
    return this.run((ctx) => storeSearchSessions(ctx, query));
  }

  countSessions(query: SessionCountQuery): SessionCount {
    return this.run((ctx) => storeCountSessions(ctx, query));
  }

  countSessionsUpTo(queries: readonly string[], limit: { atMost: number; exceptSession?: string }): number[] | null {
    return this.run((ctx) => storeCountSessionsUpTo(ctx, queries, limit));
  }

  mainSessionSummary(scope: MainSessionScope = {}): MainSessionSummary {
    return this.run((ctx) => storeMainSessionSummary(ctx, scope));
  }

  grepSessions(query: SessionGrepQuery): SessionGrepResult {
    return this.run((ctx) => storeGrepSessions(ctx, query));
  }

  readSession(query: SessionReadQuery): SessionReadResult {
    return this.run((ctx) => storeReadSession(ctx, query));
  }

  forgetSession(session: string, undo = false): ForgetResult {
    return this.run((ctx) => storeForgetSession(ctx, session, undo));
  }

  sessionStatus(): SessionStatus {
    return this.run((ctx) => storeSessionStatus(ctx));
  }

  compactDerived(file: CompactFile): CompactResult {
    return this.run((ctx) => storeCompactDerived(ctx, file));
  }

  libraryOverview(): LibraryOverview {
    return this.run((ctx) => storeLibraryOverview(ctx));
  }

  /** Stored before a new file's directory is synced, so the handle still owns it if that sync fails. */
  #indexConnection(): DatabaseSync {
    if (this.#index?.isOpen) return this.#index;
    if (this.#status !== "open") throw new InternalError("the index connection was asked for on a closed handle");
    const existed = lstatOrNull(this.paths.index) !== null;
    this.#index = openIndexDb(this.paths.index);
    if (!existed) fsyncDir(this.paths.derived);
    return this.#index;
  }

  #sessionsConnection(): DatabaseSync {
    if (this.#sessions?.isOpen) return this.#sessions;
    if (this.#status !== "open") throw new InternalError("the sessions connection was asked for on a closed handle");
    const existed = lstatOrNull(this.paths.sessions) !== null;
    this.#sessions = openSessionsDb(this.paths.sessions);
    if (!existed) fsyncDir(this.paths.derived);
    return this.#sessions;
  }

  #vectorsConnection(): DatabaseSync {
    if (this.#vectors?.isOpen) return this.#vectors;
    if (this.#status !== "open") throw new InternalError("the vectors connection was asked for on a closed handle");
    const existed = lstatOrNull(this.paths.vectors) !== null;
    this.#vectors = openVectorsDb(this.paths.vectors);
    if (!existed) fsyncDir(this.paths.derived);
    return this.#vectors;
  }

  close(): void {
    if (this.#status !== "open") return;
    this.#shutdown("closed");
  }

  /** Close errors are dropped: the timer must not crash, and a deferred yield must not obscure a completed call. */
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

  /** Open connections must never outlive the shared lock; cleanup continues past a failure and throws the first one. */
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

/** For core and tests, not the package entry point. */
export function asHandle(store: Store): StoreHandle {
  if (!(store instanceof StoreHandle)) throw new InternalError("not a store handle returned by openStore");
  return store;
}

/** Empty when the directory disappeared after the layout check. */
function readDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
}
