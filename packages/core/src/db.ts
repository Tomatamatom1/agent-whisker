// Data directories and databases: create, stat and sync files/directories, configure connections, open and verify authoritative and derived databases; the synchronous sleep of retry loops.
// Takes no maintenance locks here; empty-database identity and table checks must share one read snapshot.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { InternalError, StoreError } from "./errors.ts";
import type { Host } from "./host.ts";
import type { StateOpenObserver } from "./observers.ts";
import {
  applySchema,
  type Identity,
  INDEX_SCHEMA,
  JOURNAL_SCHEMA,
  KEPT_SESSIONS_SCHEMA,
  LOCK_SCHEMA,
  missingFtsSupport,
  readIdentity,
  type Schema,
  SESSIONS_SCHEMA,
  STATE_SCHEMA,
  upgradeKeptSessions,
  VECTORS_SCHEMA,
} from "./schema.ts";

/**
 * Connection busy timeout: 5000 ms for journal.db, state.db, and index.db.
 * See barrier.ts for store.lock settings.
 */
export const BUSY_TIMEOUT_MS = 5000;

/** One day in milliseconds. Temporary directories and blob temporary files are stale when their mtime is over a day old. */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** SQLite primary error codes (low 8 bits of node:sqlite errcode). */
const SQLITE_ERROR = 1;
export const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * SQLite primary codes of a failure to read or write a file, not of its content: PERM, READONLY, IOERR, FULL,
 * CANTOPEN, PROTOCOL (a file lock the OS would not give), NOLFS and AUTH. The rest are SQL, constraint and API errors,
 * which a transaction's mapper leaves as they are, or damage (CORRUPT, NOTADB).
 */
const STORAGE_CODES: ReadonlySet<number> = new Set([3, 8, 10, 13, 14, 15, 22, 23]);

const WINDOWS = process.platform === "win32";
const DARWIN = process.platform === "darwin";

// ---------------------------------------------------------------------------
// Data-directory layout
// ---------------------------------------------------------------------------

/** Absolute paths to files and directories within a data directory. */
export type StorePaths = {
  /** The data directory itself, resolved to an absolute path. */
  readonly home: string;
  /** store.lock: maintenance barrier. */
  readonly lock: string;
  /** maintenance/: maintenance request files. */
  readonly maintenance: string;
  /** truth/. */
  readonly truth: string;
  /** truth/journal.db. */
  readonly journal: string;
  /** truth/sessions.db: retained sessions, separate from the journal. */
  readonly keptSessions: string;
  /** truth/blobs/. */
  readonly blobs: string;
  /** truth/blobs/tmp/: partially written blobs. */
  readonly blobsTmp: string;
  /** derived/: safe to delete in its entirety. */
  readonly derived: string;
  /** derived/state.db. */
  readonly state: string;
  /** derived/index.db: full-text index. removeDerived moves it aside with state.db under derived/. */
  readonly index: string;
  /** derived/sessions.db: session index. Also under derived/, and moved with it. */
  readonly sessions: string;
  /** derived/vectors.db: document vectors of the semantic stage, present only once a store has embedded. Under derived/ too. */
  readonly vectors: string;
};

/** Derive paths from home without filesystem access. Resolve home to an absolute path so later cwd changes have no effect. */
export function storePaths(home: string): StorePaths {
  const root = resolve(home);
  const truth = join(root, "truth");
  const blobs = join(truth, "blobs");
  const derived = join(root, "derived");
  return {
    home: root,
    lock: join(root, "store.lock"),
    maintenance: join(root, "maintenance"),
    truth,
    journal: join(truth, "journal.db"),
    keptSessions: join(truth, "sessions.db"),
    blobs,
    blobsTmp: join(blobs, "tmp"),
    derived,
    state: join(derived, "state.db"),
    index: join(derived, "index.db"),
    sessions: join(derived, "sessions.db"),
    vectors: join(derived, "vectors.db"),
  };
}

/** One layout entry: path and expected file/directory type. */
export type LayoutEntry = { readonly path: string; readonly kind: "file" | "dir" };

/**
 * Require every layout entry to exist with the correct type (regular files and directories; no symbolic links).
 * Throws NotAStore for invalid layout, with details.missing set to the missing entry's path relative to home.
 * Read-only: openStore must leave no files at a path that is not a store.
 */
export function requireLayout(paths: StorePaths, entries: readonly LayoutEntry[]): void {
  for (const entry of entries) {
    const stats = lstatOrNull(entry.path);
    const ok = stats !== null && (entry.kind === "dir" ? stats.isDirectory() : stats.isFile());
    if (!ok) {
      const missing = entry.path === paths.home ? "." : entry.path.slice(paths.home.length + 1);
      throw new StoreError("NotAStore", `${paths.home} is not a store: ${missing} is missing`, {
        details: { missing },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Files and directories
// ---------------------------------------------------------------------------

/** Whether error is a Node filesystem Error matching code. Does not throw or access files; requires no lock or transaction. */
export function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

/** lstat, returning null if the path does not exist; propagate other errors. */
export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

/**
 * stat (following symbolic links), returning null on any error: absent, unreadable or otherwise. Only for callers to
 * which every failure means "nothing usable here" (a session reader that never throws, Git metadata reading); a caller
 * that must report other filesystem errors uses lstatOrNull or its own ENOENT/ENOTDIR check. Never throws.
 */
export function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/**
 * A modification time in milliseconds (Stats.mtimeMs) as integer microseconds, rounded: the unit of every session
 * source version (SourceVersion.mtimeUs), which is stored in truth/sessions.db and compared for equality, so every
 * reader must round the same way. Pure.
 */
export function mtimeUs(mtimeMs: number): number {
  return Math.round(mtimeMs * 1000);
}

/**
 * Create a new 0700 directory; throw EEXIST if it exists.
 * mkdir's mode is masked by the process umask, so chmod afterwards to ensure exactly 0700. Skip permission bits on Windows.
 */
export function makePrivateDir(path: string): void {
  mkdirSync(path, { mode: 0o700 });
  if (!WINDOWS) chmodSync(path, 0o700);
}

/** Create a missing directory with mode 0700; leave an existing directory alone. Return whether created. Throw NotAStore if a file occupies the path. */
export function ensurePrivateDir(path: string): boolean {
  try {
    makePrivateDir(path);
    return true;
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    if (!lstatSync(path).isDirectory()) {
      throw new StoreError("NotAStore", `${path} should be a directory`, { details: { missing: basename(path) } });
    }
    return false;
  }
}

/**
 * Create a missing empty file with mode 0600; leave an existing file untouched (no truncation or permission changes).
 * Return whether created.
 * Create database files here before opening with SQLite: SQLite inherits database permissions for -wal, -shm, and -journal files,
 * making those 0600 too. Letting SQLite create the database would use 0644.
 */
export function createPrivateFile(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if (isErrno(error, "EEXIST")) return false;
    throw error;
  }
  closeSync(fd);
  if (!WINDOWS) chmodSync(path, 0o600);
  return true;
}

/**
 * fsync a file's contents to disk: best-effort durability against power loss. Windows flushes only a handle opened
 * for writing (EPERM otherwise), so there the file is opened read-write; it is neither truncated nor changed.
 */
function fsyncFile(path: string): void {
  const fd = openSync(path, WINDOWS ? "r+" : "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Delete a file, ignoring every error: only while another error propagates, which this cleanup must not replace.
 * Already absent counts as deleted; a file it cannot delete is a temporary file its owner's sweep finds later (blobs'
 * tmp/ after a day at openStore, writeFileAtomic's by atomicTempTarget).
 */
export function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Intentionally ignored: see above.
  }
}

/** Sync a directory to persist created, deleted, and renamed entries. Skip on Windows, where directories cannot be opened for syncing. */
export function fsyncDir(path: string): void {
  if (WINDOWS) return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Database connections
// ---------------------------------------------------------------------------

/** Extract the low 8 bits of Error.errcode; return undefined for non-Errors or nonnumeric errcode. Does not throw or perform I/O. */
export function sqliteErrcode(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const errcode = (error as { errcode?: unknown }).errcode;
  return typeof errcode === "number" ? errcode & 0xff : undefined;
}

/**
 * Apply connection settings that do not change the file to a connection of schema's file: foreign_keys = ON,
 * trusted_schema = OFF, cell_size_check = ON, and sync settings by the kind of file:
 * - FULL for journal.db, truth/sessions.db and store.lock, with fullfsync and checkpoint_fullfsync on macOS:
 *   a commit is on disk when it returns.
 * - NORMAL for the derived files (state.db, index.db, derived/sessions.db): in WAL mode a commit is not synced, only
 *   checkpoints are, without F_FULLFSYNC. A power loss can take back a derived file's last commits but
 *   not damage it; the file is then behind truth/, never ahead, and its next catch-up redoes them.
 *   One sync per commit made indexing many times slower.
 * Busy timeout is set by the connection constructor.
 *
 * Do not set journal_mode = WAL here: it changes the file header and must follow identity checks (enableWal),
 * otherwise opening another application's SQLite file would switch it to WAL before reporting NotAStore.
 * Do not use locking_mode = EXCLUSIVE: multiple processes must be able to open the same database.
 */
export function configureConnection(db: DatabaseSync, schema: Schema): void {
  const synchronous = isDerivedSchema(schema) ? "NORMAL" : "FULL";
  db.exec(`PRAGMA synchronous = ${synchronous}; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;`);
  db.exec("PRAGMA cell_size_check = ON;");
  if (DARWIN && synchronous === "FULL") db.exec("PRAGMA fullfsync = ON; PRAGMA checkpoint_fullfsync = ON;");
}

/**
 * Block this thread for ms milliseconds (Atomics.wait on a private cell nothing notifies); return at once when ms is
 * 0 or less. For the synchronous retry loops that cannot await: enableWal's switch to WAL, and the maintenance
 * barrier's wait for its exclusive lock (withMaintenance and the fn it runs are synchronous). No I/O.
 */
export function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/** Switch to WAL within one busy-timeout budget, outside a transaction. Restore timeout on success; the open boundary maps failures. */
function enableWal(db: DatabaseSync, file: string): void {
  // journal_mode reads then upgrades to a write lock; SQLite may bypass its busy handler to avoid deadlock, so concurrent empty-database opens can fail BUSY immediately.
  // Retry with one timed budget, temporarily disabling SQLite's own wait so each attempt cannot consume another 5000 ms.
  const deadline = performance.now() + BUSY_TIMEOUT_MS;
  db.exec("PRAGMA busy_timeout = 0");
  try {
    for (;;) {
      try {
        const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
        if (mode !== "wal") {
          throw new StoreError("Corrupt", `${file} cannot be switched to WAL`, { details: { file } });
        }
        return;
      } catch (error) {
        const remaining = deadline - performance.now();
        if (sqliteErrcode(error) !== SQLITE_BUSY || remaining <= 0) throw error;
        sleepSync(Math.min(10, remaining));
      }
    }
  } finally {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

/**
 * PRAGMA quick_check: require a single "ok" row, otherwise throw Corrupt with the issue count in details.
 * For some corruption SQLite throws "database disk image is malformed" (errcode 11) instead of returning issue rows;
 * the caller's catch maps that to Corrupt too.
 */
function quickCheck(db: DatabaseSync, file: string): void {
  const rows = db.prepare("PRAGMA quick_check").all();
  if (rows.length !== 1 || rows[0]?.quick_check !== "ok") {
    throw new StoreError("Corrupt", `${file} failed PRAGMA quick_check`, {
      details: { file, problems: rows.length },
    });
  }
}

/**
 * Map errors from opening and verifying a database to public error codes:
 * - StoreError (identity mismatch or failed checks): unchanged.
 * - SQLITE_BUSY: Busy. Another process needs exclusive access and the connection timeout or WAL retry budget was exhausted.
 * - SQLITE_CORRUPT and SQLITE_NOTADB ("disk image is malformed", "not a database"), and SQLITE_ERROR, which at open
 *   means a file with this store's identity lacks the tables it reads (a failed identity check): Corrupt, with
 *   details.file identifying the database.
 * - Every other node:sqlite error ("unable to open", "attempt to write a readonly database", a full disk, I/O), and a
 *   Node filesystem error (creating or inspecting the file): StorageFailed (storageFailure). It is not damage: no
 *   repair command is named, and nothing is rebuilt or deleted for it.
 * - Any other value (an observer's own error, a bug): unchanged.
 */
function mapOpenError(error: unknown, file: string): unknown {
  if (error instanceof StoreError) return error;
  const unavailable = missingFtsSupport(error);
  if (unavailable) return unavailable;
  const code = sqliteErrcode(error);
  if (code === undefined) return fileSystemFailed(error, file) ?? error;
  if (code === SQLITE_BUSY) {
    return new StoreError("Busy", `${file} is locked by another process; try again`, {
      details: { file },
      cause: error,
    });
  }
  if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB || code === SQLITE_ERROR) {
    return new StoreError("Corrupt", `${file} cannot be read as a database`, {
      details: { file, sqlite: code },
      cause: error,
    });
  }
  return storageFailure(error as Error, file, extendedErrcode(error) ?? code);
}

/**
 * StorageFailed for file when error is a node:sqlite error whose primary code is one of STORAGE_CODES: the file could
 * not be read or written, which is not damage (storageFailure gives its message and details). null for any other value,
 * a StoreError included. For the mappers of transactions, which leave SQL and constraint errors as they are. Pure.
 */
export function storageFailed(error: unknown, file: string): StoreError | null {
  if (error instanceof StoreError) return null;
  const code = sqliteErrcode(error);
  if (code === undefined || !STORAGE_CODES.has(code)) return null;
  return storageFailure(error as Error, file, extendedErrcode(error) ?? code);
}

/**
 * StorageFailed for file when error is a Node filesystem error (one with an errno code: EACCES, EROFS, ENOSPC, …) of
 * opening or inspecting the store's own files, details.sqlite holding that code; null for any other value. Only for
 * the store's files: a session source that cannot be read is its program's, not the store's. Pure.
 */
export function fileSystemFailed(error: unknown, file: string): StoreError | null {
  if (!(error instanceof Error)) return null;
  const { code, errno, syscall } = error as NodeJS.ErrnoException;
  if (typeof code !== "string" || typeof errno !== "number" || typeof syscall !== "string") return null;
  return storageFailure(error, file, code);
}

/**
 * The StorageFailed error for file: message `<file> cannot be read or written: <the underlying message>`, details
 * { file, sqlite } (SQLite's extended code, or the errno code of a filesystem error), cause the underlying error.
 * Names no command: what fixes it (the permissions, the free space, the disk) is outside agent-whisker.
 */
function storageFailure(error: Error, file: string, sqlite: number | string): StoreError {
  return new StoreError("StorageFailed", `${file} cannot be read or written: ${error.message}`, {
    details: { file, sqlite },
    cause: error,
  });
}

/** node:sqlite's errcode as it is (the extended code, whose low 8 bits are the primary one), or undefined. Pure. */
function extendedErrcode(error: unknown): number | undefined {
  const errcode = error instanceof Error ? (error as { errcode?: unknown }).errcode : undefined;
  return typeof errcode === "number" ? errcode : undefined;
}

/**
 * How a Corrupt error of a derived file ends: the CLI command that rebuilds derived/ from truth/ (rebuildDerived under
 * the maintenance barrier, then a catch-up of each file). The CLI, MCP, the service's
 * log and doctor pass core's message on, so each of them names the command.
 */
const REPAIR_TEXT = "rebuild derived/ from truth/ with: agent-whisker index repair";

/** Whether schema is a derived file's (state.db, index.db, derived/sessions.db or vectors.db), matched by object identity. */
function isDerivedSchema(schema: Schema): boolean {
  return schema === STATE_SCHEMA || schema === INDEX_SCHEMA || schema === SESSIONS_SCHEMA || schema === VECTORS_SCHEMA;
}

/**
 * Return error with the repair command added to its message when it is a Corrupt StoreError, keeping its details and
 * cause; any other value, or a message that already names the command, unchanged. Only for an error about a derived
 * file: truth/sessions.db reports details.file "sessions.db" too, and no rebuild repairs truth/. Changes nothing.
 */
export function withRepairHint(error: unknown): unknown {
  if (!(error instanceof StoreError) || error.code !== "Corrupt" || error.message.endsWith(REPAIR_TEXT)) return error;
  return new StoreError("Corrupt", `${error.message}; ${REPAIR_TEXT}`, {
    ...("cause" in error ? { cause: error.cause } : {}),
    ...(error.details === undefined ? {} : { details: error.details }),
  });
}

/**
 * For a SQLite corruption error (SQLITE_CORRUPT or SQLITE_NOTADB, not already a StoreError) from a call that read a
 * derived file and truth/ together (a state transaction reads journal.db; a session search attaches
 * truth/sessions.db): SQLite does not say which file is damaged, so the derived one at path is checked with PRAGMA
 * quick_check on a read-only connection opened and closed here. Returns its Corrupt error, naming the repair command,
 * when the check fails; null when it passes, when the file is absent, blank or older, on any other error, and for any
 * other kind of error. Only for failure paths: the check reads the whole file. schema is that file's
 * (STATE_SCHEMA or SESSIONS_SCHEMA); the caller's connections need no transaction to have ended.
 */
export function damagedDerived(error: unknown, path: string, schema: Schema): StoreError | null {
  const code = error instanceof StoreError ? undefined : sqliteErrcode(error);
  if (code !== SQLITE_CORRUPT && code !== SQLITE_NOTADB) return null;
  try {
    peekDerivedDb(path, schema, { check: true })?.close();
    return null;
  } catch (found) {
    return found instanceof StoreError && found.code === "Corrupt" ? found : null;
  }
}

/**
 * Close db when it is given and open, ignoring a close error; undefined or an already closed connection is left
 * alone. Only for a failure path that is about to throw another error, so that cleanup cannot mask it.
 */
export function closeQuietly(db: DatabaseSync | undefined): void {
  try {
    if (db?.isOpen) db.close();
  } catch {
    // Intentionally ignored: see above.
  }
}

/** Open options: check = false skips PRAGMA quick_check (openStore({ check: false })). */
type OpenDbOptions = { readonly check: boolean };

/** journal.db's user_version for every journal written before format v1 (journal version 2). */
const PRE_V1_JOURNAL_VERSION = 1;

/** journal.db's user_version of format v1, with hash chains, writers and a logical clock, before the single-machine format. */
const V1_JOURNAL_VERSION = 2;

/**
 * Open truth/journal.db, configure the connection, verify identity and meta.journal_id, and check integrity according
 * to options.check.
 *
 * The identity is checked before anything else touches the file, and callers open journal.db before derived/: a
 * journal this code refuses therefore leaves every file of the store as it was (the connection only reads; closing it
 * removes the -wal and -shm files SQLite made for the read).
 *
 * Preconditions: the caller has confirmed the file exists (store.ts uses requireLayout under a shared lock);
 * DatabaseSync creates an empty database for a nonexistent path. The caller holds the maintenance barrier's shared lock,
 * preventing maintenance from moving this file.
 *
 * Returns a configured connection (WAL, 5000 ms busy timeout). On failure, closes the connection and throws:
 * - NotAStore: user_version 2 with this application_id, a journal of format v1:
 *   message `journal.db has format 2, from before agent-whisker's single-machine format; this version opens format 3.
 *   Nothing in the store was changed: convert it once before this version opens it`; user_version 1, a journal from
 *   before format v1: `journal.db has format 1, from before agent-whisker's first public format; this version opens
 *   format 3`. Details { file, applicationId, userVersion, supportedUserVersion: 3 }. There is no conversion in this
 *   code.
 * - NotAStore: wrong application_id, or user_version below 1 (unknown format). details.file = "journal.db".
 * - StoreTooNew: user_version > 3.
 * - Corrupt: "not a database", damaged, no meta table or meta.journal_id (details exactly { file: "journal.db" } for
 *   the missing row), or failed quick_check. details.file = "journal.db".
 * - StorageFailed: the file cannot be opened, read or written (permissions, a read-only truth/, a full disk, I/O);
 *   details { file: "journal.db", sqlite }. See mapOpenError.
 * - Busy: see mapOpenError.
 */
export function openJournalDb(path: string, options: OpenDbOptions): DatabaseSync {
  const schema = JOURNAL_SCHEMA;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    configureConnection(db, schema);
    const identity = readIdentity(db);
    const earlier = identity.userVersion === PRE_V1_JOURNAL_VERSION || identity.userVersion === V1_JOURNAL_VERSION;
    if (identity.applicationId === schema.applicationId && earlier) {
      const message =
        identity.userVersion === V1_JOURNAL_VERSION
          ? `journal.db has format ${V1_JOURNAL_VERSION}, from before agent-whisker's single-machine format; this version opens format ${schema.userVersion}. Nothing in the store was changed: convert it once before this version opens it`
          : `journal.db has format ${PRE_V1_JOURNAL_VERSION}, from before agent-whisker's first public format; this version opens format ${schema.userVersion}`;
      throw new StoreError("NotAStore", message, {
        details: {
          file: schema.file,
          applicationId: identity.applicationId,
          userVersion: identity.userVersion,
          supportedUserVersion: schema.userVersion,
        },
      });
    }
    checkIdentity(identity, schema);
    readJournalId(db);
    enableWal(db, schema.file);
    if (options.check) quickCheck(db, schema.file);
    return db;
  } catch (error) {
    closeQuietly(db);
    throw mapOpenError(error, schema.file);
  }
}

/**
 * Read meta.journal_id on a journal.db connection, inside the caller's transaction when it has one: the identity of
 * this journal, 16 random bytes in base64url that initStore writes once. state.db's cursor and index.db's index_meta
 * record it, and any difference makes them rebuild or wipe: a journal put in place of another can sit at a seq that a
 * derived file has already passed.
 * Throws Corrupt with details exactly { file: "journal.db" } when the row is missing or empty; SQLite errors propagate
 * unchanged. Read-only.
 */
export function readJournalId(journal: DatabaseSync): string {
  const value = journal.prepare("SELECT value FROM meta WHERE key = 'journal_id'").get()?.value;
  if (typeof value !== "string" || value === "") {
    throw new StoreError("Corrupt", "journal.db has no meta.journal_id", { details: { file: JOURNAL_SCHEMA.file } });
  }
  return value;
}

/**
 * Read meta.device_id on a journal.db connection, inside the caller's transaction when it has one: this store's
 * device id, which initStore writes once and nothing changes. Replay computes labels with it and ingest writes it
 * into user and agent locations; both read it from journal.db so that state.db stays a function of journal.db.
 * Throws Corrupt with details exactly { file: "journal.db" } when the row is missing or empty; SQLite errors propagate
 * unchanged. Read-only.
 */
export function readDeviceId(journal: DatabaseSync): string {
  const value = journal.prepare("SELECT value FROM meta WHERE key = 'device_id'").get()?.value;
  if (typeof value !== "string" || value === "") {
    throw new StoreError("Corrupt", "journal.db has no meta.device_id", { details: { file: JOURNAL_SCHEMA.file } });
  }
  return value;
}

/**
 * Verify file identity: wrong application_id throws NotAStore; user_version above the supported version throws StoreTooNew.
 * A lower user_version also throws NotAStore ("unknown format"): there is no older format to support. openJournalDb
 * reports journal.db version 1 with its own message before calling this.
 * Used by journal.db and store.lock, not state.db (whose identity mismatches throw Corrupt; see openStateDb).
 */
export function checkIdentity(identity: Identity, schema: Schema): void {
  const details = { file: schema.file, applicationId: identity.applicationId, userVersion: identity.userVersion };
  if (identity.applicationId !== schema.applicationId) {
    throw new StoreError("NotAStore", `${schema.file} belongs to another application`, { details });
  }
  if (identity.userVersion > schema.userVersion) {
    throw storeTooNew(identity, schema);
  }
  if (identity.userVersion < schema.userVersion) {
    throw new StoreError("NotAStore", `${schema.file} has unknown format ${identity.userVersion}`, { details });
  }
}

/**
 * A matching application identity with a newer version is not corruption: advise long-running processes to load
 * updated code; change no disk contents. For journal.db, store.lock and truth/sessions.db, with details { file,
 * applicationId, userVersion, supportedUserVersion }; derived files use derivedTooNew.
 */
function storeTooNew(identity: Identity, schema: Schema): StoreError {
  return new StoreError(
    "StoreTooNew",
    `${schema.file} was written by a newer agent-whisker version (on-disk v${identity.userVersion}, this process supports v${schema.userVersion}); restart the process/MCP server/client to pick up the new version`,
    {
      details: {
        file: schema.file,
        applicationId: identity.applicationId,
        userVersion: identity.userVersion,
        supportedUserVersion: schema.userVersion,
      },
    },
  );
}

/**
 * StoreTooNew for a derived file that a newer agent-whisker wrote: details { file, found, supported }, where found is
 * the file's value and supported this code's, either user_version numbers or the strings of a reducer roster or an
 * index revision. The message says to restart this older process, so that it picks up the newer code; nothing
 * rebuilds a derived file downward, which is why two versions never rebuild each other's files in a loop.
 * Returns the error without throwing it; changes nothing.
 */
export function derivedTooNew(file: string, found: string | number, supported: string | number): StoreError {
  const shown = (value: string | number) => (typeof value === "number" ? `v${value}` : value);
  return new StoreError(
    "StoreTooNew",
    `${file} was written by a newer agent-whisker version (on-disk ${shown(found)}, this process supports ${shown(supported)}); restart this older process, or the MCP server or client running it, to pick up the new version`,
    { details: { file, found, supported } },
  );
}

/**
 * Read user_version again on a derived database's or truth/sessions.db's connection, inside the caller's
 * transaction, and refuse a newer one: a newer agent-whisker may have rebuilt state.db or index.db, or upgraded
 * truth/sessions.db, in place after this handle opened it, and the tables it now holds are not the ones this code
 * knows. Called with the cursor in each state transaction, with index_meta in each index transaction and first in
 * each write transaction of truth/sessions.db. A lower version cannot appear, because nothing rebuilds downward and
 * truth/sessions.db is upgraded at open. Throws StoreTooNew (derivedTooNew, found and supported the two versions;
 * storeTooNew's details for truth/sessions.db); SQLite errors propagate. Read-only.
 */
export function requireCurrentVersion(db: DatabaseSync, schema: Schema): void {
  const identity = readIdentity(db);
  if (identity.userVersion <= schema.userVersion) return;
  throw schema === KEPT_SESSIONS_SCHEMA
    ? storeTooNew(identity, schema)
    : derivedTooNew(schema.file, identity.userVersion, schema.userVersion);
}

/**
 * Open derived/state.db, create if missing, verify identity, and check integrity according to options.check.
 *
 * Missing includes absent files and empty databases (application_id and user_version both 0, no tables).
 * An empty database can remain if the process dies before schema creation commits: applySchema creates tables and writes identity
 * in one transaction, so interruption leaves an empty database, never a half-built one. Treating empty as uninitialized
 * keeps a single crash from making the data directory permanently unopenable.
 *
 * - Read identity and emptiness in a short read transaction (readStateSnapshot), from one snapshot, then end the transaction.
 * - For nonempty databases, verify the identity just read. Under a shared lock, a nonempty database cannot become empty:
 *   derived databases are only moved aside within the maintenance barrier. Thus this snapshot's identity remains authoritative;
 *   mismatches throw Corrupt, except that a version older than the current one with state.db's application id is rebuilt: under the
 *   write lock below, every table and index is dropped and the current schema applied, and the next state read replays
 *   the journal from scratch.
 * - For empty or older databases, enable WAL, acquire a write lock with BEGIN IMMEDIATE, and reread under that lock.
 *   Create tables and write identity only if still empty (or still older), then reread identity under the lock, commit,
 *   and verify it.
 *   If two processes both create empty files and initially see empty databases, each takes BEGIN IMMEDIATE;
 *   the second sees the completed schema under its write lock, skips creation, and reads the fresh identity.
 *
 * The initial reads require a read transaction: separate autocommit statements can see different snapshots.
 * A can read identity 0 and pause, B can finish creating the database, then A can see tables and combine stale identity 0 with
 * new nonempty status, skip the write-lock recheck, and report a healthy database as Corrupt. One snapshot sees both values
 * either before creation (taking the creation path) or after it (matching identity), because applySchema writes both atomically.
 * End the read transaction before opening a separate BEGIN IMMEDIATE; do not upgrade it. Tests showed upgrades can keep reporting
 * "database is locked" indefinitely if another process commits between reads and upgrade, regardless of wait duration.
 *
 * Preconditions: derived/ exists (ensured by openStore); caller holds a shared lock.
 * Optional host supplies per-open I/O observers through host.storeIO.stateOpen (observers.ts's StateOpenObserver); omitted means no observation.
 * Returns a configured connection. On failure, closes it and throws:
 * - StoreTooNew: matching application identity with newer version; advise restarting to load new code, not rebuilding.
 * - Corrupt: "not a database", damaged, other identity mismatch, or failed quick_check. details.file = "state.db";
 *   the message names agent-whisker index repair (withRepairHint), which rebuilds derived/ under the maintenance barrier.
 *   openStore does not delete a corrupt file because other processes may have it open.
 * - StorageFailed: the file cannot be created, opened or written (a read-only derived/, permissions, a full disk, I/O);
 *   details { file: "state.db", sqlite }, no repair command. Nothing is rebuilt or deleted for it.
 * - Busy: waiting for the creation write lock exceeds 5000 ms.
 */
export function openStateDb(path: string, options: OpenDbOptions, host?: Pick<Host, "storeIO">): DatabaseSync {
  return openDerivedDb(path, STATE_SCHEMA, options, host?.storeIO?.stateOpen ?? {});
}

/**
 * Open derived/index.db, create if missing or empty, rebuild if of an older version, verify identity, and check
 * integrity according to options.check.
 * Creation, rebuilding, concurrent-open safety, and empty-as-uninitialized semantics match openStateDb: both use
 * openDerivedDb, differing only in INDEX_SCHEMA and omission of Host.storeIO.stateOpen (those hooks belong only to
 * state.db tests). A rebuilt index has no sync row, so the next sync wipes and fills it.
 *
 * Called lazily on the handle's first index write/query (StoreHandle in store.ts), not in openStore: processes that do not search
 * should not pay for it. Preconditions: derived/ exists, caller holds a shared lock, and no journal.db/state.db transaction is open.
 * Lock order is always journal.db, then state.db, then index.db; creation takes index.db's write lock.
 * Returns a configured connection (WAL, 5000 ms busy timeout). On failure, closes it and throws:
 * - StoreTooNew: matching application identity with newer version; advise restarting.
 * - Corrupt: "not a database", damaged, other identity mismatch, or failed quick_check.
 *   details.file = "index.db"; the message names the repair command, as for state.db.
 * - StorageFailed: the file cannot be created, opened or written, as for state.db.
 * - Busy: waiting for the creation write lock exceeds 5000 ms.
 * Side effects: create a missing empty file with mode 0600; initialize tables/identity if empty.
 * The caller syncs derived/ itself, as for state.db.
 */
export function openIndexDb(path: string, options: OpenDbOptions): DatabaseSync {
  return openDerivedDb(path, INDEX_SCHEMA, options, {});
}

/**
 * Peek at derived/index.db read-only without creating it; indexStatus uses this when the handle has not opened an index connection.
 *
 * - Missing or zero-byte file: return null without opening a connection or changing disk contents.
 * - Otherwise open read-only (readOnly prevents recreation if the file disappears; opening fails instead).
 *   Read identity and emptiness in one short read transaction. If empty (both identity values 0, no objects, left by a crash before
 *   schema creation committed) or of an older version that the next read-write open rebuilds, close and return null. Matching application identity with newer version throws StoreTooNew;
 *   other identity mismatches throw Corrupt. Unless check is false, run quick_check and throw Corrupt on failure.
 *   On success return the read-only connection; the caller closes it.
 * Does not enable WAL, create tables, or write identity. SQLite may create -wal/-shm files when opening a WAL database read-only
 * (observed on Node 26.13.1); these do not initialize the database and SQLite removes them when the next read-write connection closes.
 *
 * The zero-byte shortcut avoids even creating auxiliary files: a file left between createPrivateFile and initialization is certainly empty.
 * Preconditions match openIndexDb. Throws StoreTooNew, Corrupt (details.file = "index.db"), StorageFailed, Busy.
 */
export function peekIndexDb(path: string, options: OpenDbOptions): DatabaseSync | null {
  return peekDerivedDb(path, INDEX_SCHEMA, options);
}

/**
 * Open derived/sessions.db, create if missing or empty, verify identity, and check integrity according to options.check.
 * Uses openDerivedDb exactly as openIndexDb, with SESSIONS_SCHEMA. Same preconditions and side effects as openIndexDb;
 * throws StoreTooNew, Corrupt (details.file = "sessions.db"), StorageFailed, Busy.
 */
export function openSessionsDb(path: string, options: OpenDbOptions): DatabaseSync {
  return openDerivedDb(path, SESSIONS_SCHEMA, options, {});
}

/** Peek at derived/sessions.db read-only without creation; rules and results match peekIndexDb. Used by store.sessionStatus and the MCP map. */
export function peekSessionsDb(path: string, options: OpenDbOptions): DatabaseSync | null {
  return peekDerivedDb(path, SESSIONS_SCHEMA, options);
}

/**
 * Open derived/vectors.db, create if missing or empty, rebuild if of an older version, verify identity, and check
 * integrity according to options.check: openIndexDb's rules with VECTORS_SCHEMA, details.file "vectors.db". A rebuilt
 * file holds no vectors, which the next embedding run makes again.
 */
export function openVectorsDb(path: string, options: OpenDbOptions): DatabaseSync {
  return openDerivedDb(path, VECTORS_SCHEMA, options, {});
}

/**
 * Peek at derived/vectors.db read-only without creating it, as peekIndexDb does: null for a missing, empty or older
 * file. Search and the vector status use it, so a store that never embedded never gets the file.
 */
export function peekVectorsDb(path: string, options: OpenDbOptions): DatabaseSync | null {
  return peekDerivedDb(path, VECTORS_SCHEMA, options);
}

/**
 * Open truth/sessions.db read-write, creating it if missing; requires the maintenance barrier's shared lock. Keep FULL
 * sync. A file of version 1 is upgraded in place first, in one write transaction that reads the version again under
 * its lock (upgradeKeptSessions; a concurrent opener that upgraded it first leaves nothing to do); it is never
 * rebuilt or recreated. Throws StoreTooNew for a newer version, Corrupt for another identity, StorageFailed when it
 * cannot be created, opened or written (as openDerivedDb), or Busy.
 */
export function openKeptSessionsDb(path: string, options: OpenDbOptions): DatabaseSync {
  let existed: boolean;
  try {
    existed = lstatOrNull(path) !== null;
  } catch (error) {
    throw fileSystemFailed(error, KEPT_SESSIONS_SCHEMA.file) ?? error;
  }
  const db = openDerivedDb(path, KEPT_SESSIONS_SCHEMA, options, {});
  try {
    if (!existed) fsyncDir(dirname(path));
    return db;
  } catch (error) {
    closeQuietly(db);
    throw fileSystemFailed(error, KEPT_SESSIONS_SCHEMA.file) ?? error;
  }
}

/**
 * Open truth/sessions.db read-only without creation; return null if missing or uninitialized. A file of version 1 is
 * returned as it is, not upgraded: a client that only reads must keep working before any write-open, so a read of
 * entries.origin, which version 2 added, takes NULL where the column is absent. Caller closes; throws StoreTooNew,
 * Corrupt, StorageFailed, or Busy.
 */
export function peekKeptSessionsDb(path: string, options: OpenDbOptions): DatabaseSync | null {
  return peekDerivedDb(path, KEPT_SESSIONS_SCHEMA, options);
}

/** Only an old session index may be discarded in place; do not overwrite identity mismatches in other databases. */
function oldSessionsIndex(identity: Identity, schema: Schema): boolean {
  return schema === SESSIONS_SCHEMA && identity.applicationId === schema.applicationId && identity.userVersion === 1;
}

/**
 * Whether truth/sessions.db (matched by object identity) is of version 1, which a read-write open upgrades in place
 * (upgradeKeptSessions) and a read-only peek accepts as it is. Version 0 with its application id was never written
 * by agent-whisker and stays Corrupt.
 */
function olderKept(identity: Identity, schema: Schema): boolean {
  return (
    schema === KEPT_SESSIONS_SCHEMA && identity.applicationId === schema.applicationId && identity.userVersion === 1
  );
}

/**
 * Whether a derived file is of an older version and is rebuilt in place: state.db, index.db or vectors.db (matched by
 * object identity), its application id, and a user_version from 1 up to below the current one. Version 0 with this
 * application id was never written by agent-whisker and stays Corrupt. derived/sessions.db keeps its own rule
 * (oldSessionsIndex); truth/sessions.db is authoritative, never rebuilt, and upgraded in place (olderKept).
 */
function olderDerived(identity: Identity, schema: Schema): boolean {
  return (
    (schema === STATE_SCHEMA || schema === INDEX_SCHEMA || schema === VECTORS_SCHEMA) &&
    identity.applicationId === schema.applicationId &&
    identity.userVersion >= 1 &&
    identity.userVersion < schema.userVersion
  );
}

/**
 * Drop every table and view of a derived database in the caller's write transaction, so that the current schema can
 * be laid down whatever an older version left (state.db and index.db at open).
 * Virtual tables go first: dropping one drops its shadow tables, which cannot be dropped on their own. Indexes and
 * triggers go with their tables; SQLite's own sqlite_* tables stay. Derived tables carry no foreign keys, so no drop
 * can fail on one. Leaves the file's identity to the caller. SQLite errors propagate.
 */
function dropAllObjects(db: DatabaseSync): void {
  const names = (sql: string) =>
    db
      .prepare(sql)
      .all()
      .map((row) => String(row.name))
      .filter((name) => !name.startsWith("sqlite_"));
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  for (const name of names("SELECT name FROM sqlite_schema WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'"))
    db.exec(`DROP TABLE ${quoted(name)}`);
  for (const name of names("SELECT name FROM sqlite_schema WHERE type = 'view'")) db.exec(`DROP VIEW ${quoted(name)}`);
  for (const name of names("SELECT name FROM sqlite_schema WHERE type = 'table'"))
    db.exec(`DROP TABLE ${quoted(name)}`);
}

/**
 * Shared implementation for peekIndexDb, peekSessionsDb and peekKeptSessionsDb; see peekIndexDb, and
 * peekKeptSessionsDb for an older truth/sessions.db. Throws Corrupt (details.file = schema.file; for a derived file
 * the message names the repair command), StorageFailed (mapOpenError), Busy.
 */
function peekDerivedDb(path: string, schema: Schema, options: OpenDbOptions): DatabaseSync | null {
  let db: DatabaseSync | undefined;
  try {
    const stats = lstatOrNull(path);
    if (stats === null || (stats.isFile() && stats.size === 0)) return null;
    db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS, readOnly: true });
    configureConnection(db, schema);
    const snapshot = readStateSnapshot(db, path, {});
    // An older derived file is as good as absent: the first read-write open rebuilds it.
    if (snapshot.blank || oldSessionsIndex(snapshot.identity, schema) || olderDerived(snapshot.identity, schema)) {
      db.close();
      return null;
    }
    if (!olderKept(snapshot.identity, schema)) requireDerivedIdentity(snapshot.identity, schema);
    if (options.check) quickCheck(db, schema.file);
    return db;
  } catch (error) {
    closeQuietly(db);
    const mapped = mapOpenError(error, schema.file);
    throw isDerivedSchema(schema) ? withRepairHint(mapped) : mapped;
  }
}

/**
 * Open a derived database: state.db and index.db share initialization, snapshot, and identity checks so concurrency rules cannot diverge.
 * schema specifies file identity and table definitions; path is the database's absolute path.
 * options.check controls integrity checking; new databases always create tables and write identity atomically first.
 *
 * The caller must create derived/ beforehand and hold the data directory's shared lock.
 * Maintenance can replace derived databases only after all shared locks are released, so a confirmed nonempty database cannot move during this call.
 *
 * The initial read obtains identity and emptiness together; never combine pre-creation identity with post-creation table existence.
 * End that read transaction before attempting a write transaction; do not rely on upgrading a read lock.
 * If another connection commits between operations, upgrades can fail persistently, even with longer busy waits.
 *
 * For empty databases, enable WAL, then BEGIN IMMEDIATE and reread the snapshot under the write lock.
 * Execute schema only if still empty; if another opener initialized it, use its committed identity.
 * Table creation and identity writes share one transaction: crashes leave either empty or complete databases, never half a schema.
 *
 * For nonempty databases, use identity from the initial snapshot; do not mask corruption by recreating tables on identity mismatch.
 * The three exceptions keep the same snapshot discipline: derived/sessions.db version 1 (oldSessionsIndex) and an older
 * state.db or index.db (olderDerived) are rebuilt, and truth/sessions.db version 1 (olderKept) is upgraded in place,
 * under the write lock after the identity is read again there.
 * Enable WAL only after identity verification to avoid modifying an accidentally supplied database from another application.
 * Returns a connection with common settings applied; failure paths close the connection opened here.
 *
 * hooks observe only this call, do not influence identity checks, and are not persisted.
 * betweenSnapshotReads runs between reads inside the short read transaction to simulate cross-connection initialization interleavings.
 * afterIdentityRead runs after the initial snapshot, simulating another connection initializing before the write lock.
 * hooks is openStateDb's Host.storeIO.stateOpen; every other open passes {}. An omitted hook means no observation.
 *
 * Errors are mapped at the open boundary (mapOpenError): lock contention remains Busy; damage and invalid identity
 * become Corrupt, which uses schema.file in details.file to identify which database is damaged, and for a derived file
 * (not truth/sessions.db) its message names the repair command (withRepairHint); a file that cannot be created, opened
 * or written, filesystem errors of creating it included, becomes StorageFailed, without the command.
 * This function neither deletes nor rebuilds databases for the caller, whatever the error.
 */
function openDerivedDb(
  path: string,
  schema: Schema,
  options: OpenDbOptions,
  hooks: Partial<StateOpenObserver>,
): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    createPrivateFile(path);
    db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    configureConnection(db, schema);
    // Read identity and emptiness from the same snapshot.
    const snapshot = readStateSnapshot(db, path, hooks);
    let identity = snapshot.identity;
    hooks.afterIdentityRead?.(path);
    if (
      snapshot.blank ||
      oldSessionsIndex(snapshot.identity, schema) ||
      olderDerived(snapshot.identity, schema) ||
      olderKept(snapshot.identity, schema)
    ) {
      // journal_mode cannot change inside a transaction: enable WAL before taking the write lock; no change if already enabled elsewhere.
      enableWal(db, schema.file);
      db.exec("BEGIN IMMEDIATE");
      try {
        const before = readIdentity(db);
        if (oldSessionsIndex(before, schema)) {
          db.exec(`DROP TABLE entry_fts; DROP TABLE entries; DROP TABLE sessions;
                   DROP TABLE files; DROP TABLE harnesses; DROP TABLE session_meta;`);
          applySchema(db, schema);
        } else if (olderDerived(before, schema)) {
          // Rebuilt in the creation transaction: another opener sees either the older file or the new empty schema.
          dropAllObjects(db);
          applySchema(db, schema);
        } else if (olderKept(before, schema)) {
          // Upgraded, never rebuilt: the retained sessions may be the only copy. Another opener sees version 1 or 2.
          upgradeKeptSessions(db);
        } else if (isBlank(db, before)) {
          applySchema(db, schema);
        }
        // Reread under the write lock: whether initialized here or by another process since the initial read, use the current identity.
        identity = readIdentity(db);
        db.exec("COMMIT");
      } catch (error) {
        rollbackQuietly(db);
        throw error;
      }
    }
    requireDerivedIdentity(identity, schema);
    enableWal(db, schema.file);
    if (options.check) quickCheck(db, schema.file);
    return db;
  } catch (error) {
    closeQuietly(db);
    const mapped = mapOpenError(error, schema.file);
    throw isDerivedSchema(schema) ? withRepairHint(mapped) : mapped;
  }
}

/**
 * Shared identity verification for derived and retained-session databases: matching application with newer version throws StoreTooNew,
 * advising restart (derivedTooNew for derived files, storeTooNew for the authoritative truth/sessions.db); other
 * mismatches throw Corrupt, among them an older truth/sessions.db, which its callers upgrade or accept first
 * (olderKept). details includes filename and both observed values.
 */
function requireDerivedIdentity(identity: Identity, schema: Schema): void {
  if (identity.applicationId === schema.applicationId && identity.userVersion > schema.userVersion) {
    throw schema === KEPT_SESSIONS_SCHEMA
      ? storeTooNew(identity, schema)
      : derivedTooNew(schema.file, identity.userVersion, schema.userVersion);
  }
  if (identity.applicationId !== schema.applicationId || identity.userVersion !== schema.userVersion) {
    throw new StoreError("Corrupt", `${schema.file} has the wrong identity`, {
      details: { file: schema.file, applicationId: identity.applicationId, userVersion: identity.userVersion },
    });
  }
}

/**
 * Read identity and emptiness in a short read transaction (BEGIN … COMMIT), avoiding pre-creation identity mixed with post-creation tables.
 * hooks is openDerivedDb's; peekDerivedDb passes none ({}).
 * The transaction has ended on return: writers must start a separate BEGIN IMMEDIATE, avoiding persistent contention from upgrading
 * an old read snapshot after another connection commits.
 * PRAGMA application_id is the first read and establishes the snapshot; user_version and sqlite_schema use that same snapshot.
 * Observed on Node 26.13.1/macOS: in WAL mode, schema/identity committed by another connection during this transaction remain invisible
 * until it commits; for an empty non-WAL file, the other connection cannot commit until this short transaction ends.
 * Both cases keep the two reads consistent.
 * path is only passed to hooks.betweenSnapshotReads, called between the reads inside this transaction (see Host.storeIO.stateOpen).
 * On failure, rolls back and rethrows SQLite errors unchanged (the caller's mapOpenError maps them).
 * The connection must not already have a transaction.
 */
function readStateSnapshot(
  db: DatabaseSync,
  path: string,
  hooks: Partial<StateOpenObserver>,
): { identity: Identity; blank: boolean } {
  db.exec("BEGIN");
  let snapshot: { identity: Identity; blank: boolean };
  try {
    const identity = readIdentity(db);
    hooks.betweenSnapshotReads?.(path);
    snapshot = { identity, blank: isBlank(db, identity) };
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
  db.exec("COMMIT");
  return snapshot;
}

/** A database is empty only if both identity values are 0 and it contains no objects. */
function isBlank(db: DatabaseSync, identity: Identity): boolean {
  if (identity.applicationId !== 0 || identity.userVersion !== 0) return false;
  return Number(db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n) === 0;
}

/**
 * Create a new database file: first an empty 0600 file, then configure sync, foreign keys, trust, and cell-size checking.
 * store.lock uses these settings too: it is written only once here, with synchronous = FULL and macOS fullfsync for best-effort persistence.
 * Set journal mode from schema, create tables and write identity in one BEGIN IMMEDIATE transaction, call fill for initial rows,
 * commit, close, and sync the file.
 *
 * Only for new, unopened directories, such as initStore's temporary directory.
 * Optional fill runs in the same transaction. If it throws, roll back, close, and rethrow unchanged, leaving the file
 * (the caller deletes the temporary directory).
 * Throws InternalError if the file already exists: a caller bug, since the temporary directory is new.
 *
 * Closing the last WAL connection checkpoints and removes -wal/-shm, leaving only the database file,
 * so renaming into place cannot leave mismatched journal files.
 */
export function createDatabaseFile(path: string, schema: Schema, fill?: (db: DatabaseSync) => void): void {
  if (!createPrivateFile(path)) throw new InternalError(`${path} already exists`);
  const db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
  try {
    configureConnection(db, schema);
    if (schema.journalMode === "wal") enableWal(db, schema.file);
    else db.exec("PRAGMA journal_mode = DELETE;");
    db.exec("BEGIN IMMEDIATE");
    try {
      applySchema(db, schema);
      fill?.(db);
      db.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(db);
      throw missingFtsSupport(error) ?? error;
    }
  } finally {
    db.close();
  }
  fsyncFile(path);
}

// ---------------------------------------------------------------------------
// Build beside the destination, then rename into place
// ---------------------------------------------------------------------------

/** Empty marker filename indicating an unfinished temporary directory. */
const BUILDING_MARK = "BUILDING";

const BUILDING_SUFFIX = /^[0-9a-f]{16}$/;

/** Callbacks at three buildBeside stages. initStore installs crash points init.building, init.filled, and init.renamed here. */
type BuildHooks = {
  /** After creating and syncing the temporary directory and BUILDING, before fill. */
  readonly afterBuildingCreated?: () => void;
  /** After fill and temporary-directory sync, before removing BUILDING. */
  readonly afterFilled?: () => void;
  /** After renaming into place, before syncing the parent. */
  readonly afterRenamed?: () => void;
};

/**
 * Build a complete data directory beside the destination, then rename into place: either complete or absent.
 *
 * - Remove temporary directories for this home older than a day (removeStaleBuildingDirs).
 *   Create missing parents with mode 0700, since another user who could write one could swap the data directory; an
 *   existing parent keeps its mode.
 * - home must be absent or an empty directory; otherwise AlreadyInitialized.
 * - Create `<home basename>.building-<16 hex characters>` (0700) in the parent, put an empty BUILDING file in it, and sync.
 * - Call fill(temporary directory) to create all contents. fill must sync each file and subdirectory it writes;
 *   this function then syncs the temporary directory itself.
 * - Remove BUILDING and sync the temporary directory.
 * - Remove home if empty, rename the temporary directory to home, and sync the parent.
 *   If another process has created a nonempty home by rename time, throw AlreadyInitialized and remove our temporary directory.
 *
 * Parameters: home is the destination (relative paths resolve against cwd); fill writes the temporary contents; hooks is BuildHooks.
 * Throws AlreadyInitialized for an occupied destination before building or at rename; fill errors after deleting the temporary directory;
 * filesystem errors unchanged.
 * No lock needed: the destination does not exist, so no other process can have it open.
 * A crash during building leaves a temporary directory with BUILDING and no home (init.building/init.filled);
 * after rename, home is already complete (init.renamed).
 */
export function buildBeside(home: string, fill: (dir: string) => void, hooks: BuildHooks = {}): void {
  const target = resolve(home);
  const parent = dirname(target);
  const base = basename(target);
  if (base === "" || target === parent) throw new StoreError("AlreadyInitialized", `${target} is a root directory`);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  removeStaleBuildingDirs(parent, base, Date.now());

  const homeWasEmptyDir = checkTarget(target);

  const temp = join(parent, `${base}.building-${randomBytes(8).toString("hex")}`);
  makePrivateDir(temp);
  try {
    const mark = join(temp, BUILDING_MARK);
    createPrivateFile(mark);
    fsyncFile(mark);
    fsyncDir(temp);
    fsyncDir(parent);
    hooks.afterBuildingCreated?.();

    fill(temp);
    fsyncDir(temp);
    hooks.afterFilled?.();

    unlinkSync(mark);
    fsyncDir(temp);

    if (homeWasEmptyDir) removeEmptyDir(target);
    try {
      renameSync(temp, target);
    } catch (error) {
      // Another process created the destination after the initial check: renaming over a nonempty directory reports ENOTEMPTY or EEXIST, platform-dependent.
      if (isErrno(error, "ENOTEMPTY") || isErrno(error, "EEXIST") || isErrno(error, "EPERM")) {
        throw new StoreError("AlreadyInitialized", `${target} was created by someone else meanwhile`, { cause: error });
      }
      throw error;
    }
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  hooks.afterRenamed?.();
  fsyncDir(parent);
}

/** Return false if home is absent, true if an empty directory; otherwise throw AlreadyInitialized. */
function checkTarget(target: string): boolean {
  const stats = lstatOrNull(target);
  if (stats === null) return false;
  if (stats.isDirectory() && readdirSync(target).length === 0) return true;
  throw new StoreError("AlreadyInitialized", `${target} exists and is not an empty directory`);
}

/** Remove home only if empty: rmdir throws AlreadyInitialized if contents appeared meanwhile; already absent is not an error. */
function removeEmptyDir(target: string): void {
  try {
    rmdirSync(target);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return;
    if (isErrno(error, "ENOTEMPTY") || isErrno(error, "EEXIST")) {
      throw new StoreError("AlreadyInitialized", `${target} is no longer empty`, { cause: error });
    }
    throw error;
  }
}

/**
 * Remove stale temporary directories in parent belonging to base: exact name
 * `<base>.building-<16 lowercase hex characters>`, a directory (not a symlink), and older than a day:
 * - Regular BUILDING file present: use its mtime.
 * - No BUILDING: buildBeside died between removing the marker and renaming; contents are complete but not installed.
 *   Use the directory mtime, updated when BUILDING was removed. With the marker gone, only the directory's own time can indicate staleness.
 * - BUILDING exists but is not a regular file: not a directory in the expected form; leave it alone.
 * Leave everything else alone: recent directories may still be under construction; other names are not ours.
 * Accept lowercase hex only because generated names use lowercase.
 *
 * nowMs is wall-clock time (Date.now()), compared with filesystem mtimes.
 * Ignore directories already removed by concurrent cleanup. Return removed directory names for tests and logging.
 */
function removeStaleBuildingDirs(parent: string, base: string, nowMs: number): string[] {
  const prefix = `${base}.building-`;
  const removed: string[] = [];
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(prefix) || !BUILDING_SUFFIX.test(name.slice(prefix.length))) continue;
    const dir = join(parent, name);
    const dirStats = lstatOrNull(dir);
    if (dirStats === null || !dirStats.isDirectory()) continue;
    const mark = lstatOrNull(join(dir, BUILDING_MARK));
    // -1 means leave alone: BUILDING exists but is not a regular file.
    const ageMs = mark === null ? nowMs - dirStats.mtimeMs : mark.isFile() ? nowMs - mark.mtimeMs : -1;
    if (ageMs <= DAY_MS) continue;
    rmSync(dir, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * Create the data-directory skeleton inside a new dir: maintenance/, truth/, truth/blobs/, truth/blobs/tmp/ and
 * derived/ (0700), and store.lock. Do not create journal.db or state.db: callers fill authoritative data; derived
 * databases are created on first open.
 * Sync each directory after creating it, children before parents. The caller syncs dir itself (buildBeside's fill stage).
 */
export function createSkeleton(dir: string): StorePaths {
  const paths = storePaths(dir);
  for (const path of [paths.maintenance, paths.truth, paths.blobs, paths.blobsTmp, paths.derived]) {
    makePrivateDir(path);
  }
  createDatabaseFile(paths.lock, LOCK_SCHEMA);
  for (const path of [paths.blobsTmp, paths.blobs, paths.truth, paths.derived, paths.maintenance]) {
    fsyncDir(path);
  }
  return paths;
}

/**
 * Return a prepare function bound to db: compile each SQL text once, then return the same StatementSync (node:sqlite does not cache).
 * The cache lives only in the returned function, held by the caller for one unit of work (projection or sync), never after connection close.
 * Do not use a per-connection WeakMap: statements strongly reference the connection, preventing key collection and retaining closed connections.
 * Only for run/get/all; no concurrent iterate on the same statement. Compilation failures propagate (SQLite errors other than StoreError)
 * and are not cached. Opens no transactions and changes no connection settings.
 */
export function statementCache(db: DatabaseSync): (sql: string) => StatementSync {
  const statements = new Map<string, StatementSync>();
  return (sql) => {
    let statement = statements.get(sql);
    if (statement === undefined) {
      statement = db.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  };
}

/**
 * n `?` placeholders joined by ", " for an SQL `IN (…)` list ("?, ?, ?"); "" when n is 0, so callers leave an
 * empty list out of the SQL themselves. Pure.
 */
export function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/**
 * Roll back db's current transaction only for failure cleanup by its owner; never take over a caller's transaction.
 * No-op without a transaction; ignore rollback errors to preserve the propagating error. Does not close or return a value.
 */
export function rollbackQuietly(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec("ROLLBACK");
  } catch {
    // Only called with an existing error or for best-effort connection release; cleanup errors must not override the original result.
  }
}

/**
 * Open a read snapshot on idle db and return fn's result; end chooses ROLLBACK or COMMIT for normal completion.
 * Failed BEGIN leaves existing transactions untouched; failed fn triggers best-effort rollback and unchanged rethrow.
 * Failure to end successfully also propagates unchanged.
 * No error mapping or connection close; ROLLBACK prevents accidental writes from committing, while COMMIT preserves callers' read-only ending policy.
 */
export function withReadSnapshot<T>(db: DatabaseSync, fn: () => T, end: "ROLLBACK" | "COMMIT" = "ROLLBACK"): T {
  db.exec("BEGIN");
  let result: T;
  try {
    result = fn();
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
  if (end === "COMMIT") {
    try {
      db.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(db);
      throw error;
    }
  } else if (db.isTransaction) {
    db.exec("ROLLBACK");
  }
  return result;
}

/**
 * BEGIN IMMEDIATE on idle db, return fn's result, and commit; map failures through mapError before throwing.
 * Failed BEGIN leaves the caller's transaction untouched; after successful BEGIN, clean up only this transaction,
 * without masking the original failure on rollback errors.
 * fn controls writes; the connection stays open. Does not change busy-wait or nesting policy; callers still perform prerequisite checks.
 */
export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T, mapError: (error: unknown) => unknown): T {
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    throw mapError(error);
  }
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    rollbackQuietly(db);
    throw mapError(error);
  }
}

/**
 * Return the derived-database error corresponding to error; file identifies index.db, sessions.db or vectors.db in messages and details.
 * Preserve StoreError (a blob's StorageFailed among them) and non-SQLite errors (a session source's filesystem error
 * among them); map BUSY to
 * Busy, CORRUPT/NOTADB to Corrupt, and a failure to read or write the file (STORAGE_CODES) to StorageFailed
 * (storageFailed); leave other SQLite errors (SQL, constraints) as they are.
 * Keep the original error as cause; do not throw the returned value or touch connections/files.
 * Adds no repair command: sessions.ts maps errors of truth/sessions.db here too. indexError and compaction, which
 * touch derived files only, add it to Corrupt with withRepairHint; sessions.ts uses damagedDerived first.
 */
export function derivedDbError(error: unknown, file: "index.db" | "sessions.db" | "vectors.db"): unknown {
  if (error instanceof StoreError) return error;
  const unavailable = missingFtsSupport(error);
  if (unavailable) return unavailable;
  const code = sqliteErrcode(error);
  if (code === SQLITE_BUSY) {
    return new StoreError("Busy", `${file} is locked by another process; try again`, {
      details: { file },
      cause: error,
    });
  }
  if (code === SQLITE_CORRUPT || code === SQLITE_NOTADB) {
    return new StoreError("Corrupt", `${file} cannot be read as a database`, {
      details: { file, sqlite: code },
      cause: error,
    });
  }
  return storageFailed(error, file) ?? error;
}
