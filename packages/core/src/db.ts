// Takes no maintenance locks; empty-database identity and table checks must share one read snapshot.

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

export const BUSY_TIMEOUT_MS = 5000;

export const DAY_MS = 24 * 60 * 60 * 1000;

/** SQLite primary error codes (low 8 bits of node:sqlite errcode). */
const SQLITE_ERROR = 1;
export const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * SQLite primary codes of a failure to read or write a file, not of its content: PERM, READONLY, IOERR, FULL,
 * CANTOPEN, PROTOCOL (a file lock the OS would not give), NOLFS and AUTH.
 */
const STORAGE_CODES: ReadonlySet<number> = new Set([3, 8, 10, 13, 14, 15, 22, 23]);

const WINDOWS = process.platform === "win32";
const DARWIN = process.platform === "darwin";

export type StorePaths = {
  readonly home: string;
  readonly lock: string;
  readonly maintenance: string;
  readonly truth: string;
  readonly journal: string;
  readonly keptSessions: string;
  readonly blobs: string;
  readonly blobsTmp: string;
  /** Safe to delete in its entirety. */
  readonly derived: string;
  readonly state: string;
  readonly index: string;
  readonly sessions: string;
  /** Present only once a store has embedded. */
  readonly vectors: string;
};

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

export type LayoutEntry = { readonly path: string; readonly kind: "file" | "dir" };

/** Read-only: openStore must leave no files at a path that is not a store. Symbolic links do not count. */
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

export function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

/**
 * Null on any error, not only absence: only for callers to which every failure means "nothing usable here". A caller
 * that must report other filesystem errors uses lstatOrNull.
 */
export function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/**
 * Session source versions store this in truth/sessions.db and compare it for equality, so every reader must round
 * the same way.
 */
export function mtimeUs(mtimeMs: number): number {
  return Math.round(mtimeMs * 1000);
}

/** mkdir's mode is masked by the process umask, so chmod afterwards to get exactly 0700. */
export function makePrivateDir(path: string): void {
  mkdirSync(path, { mode: 0o700 });
  if (!WINDOWS) chmodSync(path, 0o700);
}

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
 * Leaves an existing file untouched. Create database files here before SQLite opens them: SQLite gives -wal, -shm and
 * -journal files the database's permissions, and would create the database itself as 0644.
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

/** Windows flushes only a handle opened for writing (EPERM otherwise), so there the file is opened read-write. */
function fsyncFile(path: string): void {
  const fd = openSync(path, WINDOWS ? "r+" : "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Ignores every error: only while another error propagates, which this cleanup must not replace. A file it cannot
 * delete is a temporary file its owner's sweep finds later.
 */
export function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Intentionally ignored: see above.
  }
}

/** Skipped on Windows, where a directory cannot be opened for syncing. */
export function fsyncDir(path: string): void {
  if (WINDOWS) return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function sqliteErrcode(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const errcode = (error as { errcode?: unknown }).errcode;
  return typeof errcode === "number" ? errcode & 0xff : undefined;
}

/**
 * Truth files and store.lock sync FULL (F_FULLFSYNC on macOS): a commit is on disk when it returns. Derived files
 * sync NORMAL: a power loss can take back their last commits but not damage them, and the next catch-up redoes them;
 * one sync per commit made indexing many times slower.
 * journal_mode = WAL is not set here: it changes the file header and must follow the identity check (enableWal), or
 * opening another application's SQLite file would switch it to WAL before reporting NotAStore. No
 * locking_mode = EXCLUSIVE: several processes open the same database.
 */
export function configureConnection(db: DatabaseSync, schema: Schema): void {
  const synchronous = isDerivedSchema(schema) ? "NORMAL" : "FULL";
  db.exec(`PRAGMA synchronous = ${synchronous}; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;`);
  db.exec("PRAGMA cell_size_check = ON;");
  if (DARWIN && synchronous === "FULL") db.exec("PRAGMA fullfsync = ON; PRAGMA checkpoint_fullfsync = ON;");
}

/** Blocks the thread: for retry loops that cannot await (enableWal, the maintenance barrier's lock wait). */
export function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function enableWal(db: DatabaseSync, file: string): void {
  // journal_mode reads then upgrades to a write lock; SQLite may bypass its busy handler to avoid deadlock, so concurrent empty-database opens can fail BUSY immediately.
  // Retry within one budget, with SQLite's own wait off so each attempt cannot consume another 5000 ms.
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
 * For some damage SQLite throws "database disk image is malformed" (errcode 11) instead of returning issue rows; the
 * caller's catch maps that to Corrupt too.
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
 * SQLITE_ERROR at open means a file with this store's identity lacks the tables it reads, so it is Corrupt.
 * StorageFailed is not damage: no repair command is named, and nothing is rebuilt or deleted for it.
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

/** For the mappers of transactions, which leave SQL and constraint errors as they are. */
export function storageFailed(error: unknown, file: string): StoreError | null {
  if (error instanceof StoreError) return null;
  const code = sqliteErrcode(error);
  if (code === undefined || !STORAGE_CODES.has(code)) return null;
  return storageFailure(error as Error, file, extendedErrcode(error) ?? code);
}

/** Only for the store's own files: a session source that cannot be read is its program's, not the store's. */
export function fileSystemFailed(error: unknown, file: string): StoreError | null {
  if (!(error instanceof Error)) return null;
  const { code, errno, syscall } = error as NodeJS.ErrnoException;
  if (typeof code !== "string" || typeof errno !== "number" || typeof syscall !== "string") return null;
  return storageFailure(error, file, code);
}

/** Names no command: what fixes it (the permissions, the free space, the disk) is outside agent-whisker. */
function storageFailure(error: Error, file: string, sqlite: number | string): StoreError {
  return new StoreError("StorageFailed", `${file} cannot be read or written: ${error.message}`, {
    details: { file, sqlite },
    cause: error,
  });
}

function extendedErrcode(error: unknown): number | undefined {
  const errcode = error instanceof Error ? (error as { errcode?: unknown }).errcode : undefined;
  return typeof errcode === "number" ? errcode : undefined;
}

/** The CLI, MCP, the service's log and doctor pass core's message on, so each of them names the command. */
const REPAIR_TEXT = "rebuild derived/ from truth/ with: agent-whisker index repair";

function isDerivedSchema(schema: Schema): boolean {
  return schema === STATE_SCHEMA || schema === INDEX_SCHEMA || schema === SESSIONS_SCHEMA || schema === VECTORS_SCHEMA;
}

/**
 * Only for an error about a derived file: truth/sessions.db reports details.file "sessions.db" too, and no rebuild
 * repairs truth/.
 */
export function withRepairHint(error: unknown): unknown {
  if (!(error instanceof StoreError) || error.code !== "Corrupt" || error.message.endsWith(REPAIR_TEXT)) return error;
  return new StoreError("Corrupt", `${error.message}; ${REPAIR_TEXT}`, {
    ...("cause" in error ? { cause: error.cause } : {}),
    ...(error.details === undefined ? {} : { details: error.details }),
  });
}

/**
 * For a corruption error from a call that read a derived file and truth/ together: SQLite does not say which file is
 * damaged, so the derived one is quick-checked. Only for failure paths: the check reads the whole file.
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

/** Only for a failure path about to throw another error, which a close error must not mask. */
export function closeQuietly(db: DatabaseSync | undefined): void {
  try {
    if (db?.isOpen) db.close();
  } catch {
    // Intentionally ignored: see above.
  }
}

type OpenDbOptions = { readonly check: boolean };

const PRE_V1_JOURNAL_VERSION = 1;

const V1_JOURNAL_VERSION = 2;

/**
 * The identity is checked before anything else touches the file, and callers open journal.db before derived/, so a
 * refused journal leaves every file of the store as it was. There is no conversion of older formats in this code.
 * The caller must confirm the file exists (DatabaseSync creates an empty database at a missing path) and hold the
 * maintenance barrier's shared lock.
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
 * state.db's cursor and index.db's index_meta record the journal id, and any difference makes them rebuild or wipe: a
 * journal put in place of another can sit at a seq that a derived file has already passed.
 */
export function readJournalId(journal: DatabaseSync): string {
  const value = journal.prepare("SELECT value FROM meta WHERE key = 'journal_id'").get()?.value;
  if (typeof value !== "string" || value === "") {
    throw new StoreError("Corrupt", "journal.db has no meta.journal_id", { details: { file: JOURNAL_SCHEMA.file } });
  }
  return value;
}

/** Read from journal.db, never state.db, so that state.db stays a function of journal.db. */
export function readDeviceId(journal: DatabaseSync): string {
  const value = journal.prepare("SELECT value FROM meta WHERE key = 'device_id'").get()?.value;
  if (typeof value !== "string" || value === "") {
    throw new StoreError("Corrupt", "journal.db has no meta.device_id", { details: { file: JOURNAL_SCHEMA.file } });
  }
  return value;
}

/**
 * For journal.db and store.lock: a lower user_version is NotAStore, as there is no older format to support. Derived
 * files report identity mismatches as Corrupt instead (requireDerivedIdentity).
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

/** A newer version is not corruption: the old process must restart; nothing on disk changes. */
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
 * found and supported are user_version numbers or the strings of a reducer roster or index revision. Nothing rebuilds
 * a derived file downward, which is why two versions never rebuild each other's files in a loop.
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
 * Call inside each transaction: a newer agent-whisker may have rebuilt or upgraded the file in place after this
 * handle opened it, and its tables are then not the ones this code knows. A lower version cannot appear, because
 * nothing rebuilds downward and truth/sessions.db is upgraded at open.
 */
export function requireCurrentVersion(db: DatabaseSync, schema: Schema): void {
  const identity = readIdentity(db);
  if (identity.userVersion <= schema.userVersion) return;
  throw schema === KEPT_SESSIONS_SCHEMA
    ? storeTooNew(identity, schema)
    : derivedTooNew(schema.file, identity.userVersion, schema.userVersion);
}

/**
 * No derived database is quick-checked: damage shows when a read meets it, as Corrupt naming the repair command.
 * openStore does not delete a corrupt file because other processes may have it open. An older state.db is rebuilt
 * empty, and the next state read replays the journal from scratch.
 */
export function openStateDb(path: string, host?: Pick<Host, "storeIO">): DatabaseSync {
  return openDerivedDb(path, STATE_SCHEMA, { check: false }, host?.storeIO?.stateOpen ?? {});
}

/**
 * Opened lazily on first index use, not in openStore: processes that do not search should not pay for it. Lock order
 * is always journal.db, then state.db, then index.db, so no journal.db or state.db transaction may be open. A rebuilt
 * index has no sync row, so the next sync wipes and fills it. The caller syncs derived/.
 */
export function openIndexDb(path: string): DatabaseSync {
  return openDerivedDb(path, INDEX_SCHEMA, { check: false }, {});
}

/**
 * Null for a missing, blank or older file, which the next read-write open creates or rebuilds. SQLite may create
 * -wal/-shm files when opening a WAL database read-only (observed on Node 26.13.1); the next read-write connection
 * removes them on close. A zero-byte file is answered without opening it, so not even those appear.
 */
export function peekIndexDb(path: string): DatabaseSync | null {
  return peekDerivedDb(path, INDEX_SCHEMA, { check: false });
}

export function openSessionsDb(path: string): DatabaseSync {
  return openDerivedDb(path, SESSIONS_SCHEMA, { check: false }, {});
}

/** The ignored second parameter goes once sessions.ts stops passing it. */
export function peekSessionsDb(path: string, _ignored?: OpenDbOptions): DatabaseSync | null {
  return peekDerivedDb(path, SESSIONS_SCHEMA, { check: false });
}

/** A rebuilt file holds no vectors; the next embedding run makes them again. */
export function openVectorsDb(path: string): DatabaseSync {
  return openDerivedDb(path, VECTORS_SCHEMA, { check: false }, {});
}

/** Readers use this, so a store that never embedded never gets the file. */
export function peekVectorsDb(path: string): DatabaseSync | null {
  return peekDerivedDb(path, VECTORS_SCHEMA, { check: false });
}

/** Authoritative: a version-1 file is upgraded in place, never rebuilt or recreated. */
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
 * A version-1 file is returned as it is, not upgraded: a client that only reads must keep working before any
 * write-open, so a read of entries.origin, which version 2 added, takes NULL where the column is absent.
 */
export function peekKeptSessionsDb(path: string, options: OpenDbOptions): DatabaseSync | null {
  return peekDerivedDb(path, KEPT_SESSIONS_SCHEMA, options);
}

/** Only an old session index may be discarded in place; do not overwrite identity mismatches in other databases. */
function oldSessionsIndex(identity: Identity, schema: Schema): boolean {
  return schema === SESSIONS_SCHEMA && identity.applicationId === schema.applicationId && identity.userVersion === 1;
}

/** Version 0 with this application id was never written by agent-whisker and stays Corrupt. */
function olderKept(identity: Identity, schema: Schema): boolean {
  return (
    schema === KEPT_SESSIONS_SCHEMA && identity.applicationId === schema.applicationId && identity.userVersion === 1
  );
}

/** Version 0 with this application id was never written by agent-whisker and stays Corrupt. */
function olderDerived(identity: Identity, schema: Schema): boolean {
  return (
    (schema === STATE_SCHEMA || schema === INDEX_SCHEMA || schema === VECTORS_SCHEMA) &&
    identity.applicationId === schema.applicationId &&
    identity.userVersion >= 1 &&
    identity.userVersion < schema.userVersion
  );
}

/**
 * Virtual tables go first: dropping one drops its shadow tables, which cannot be dropped on their own. Derived tables
 * carry no foreign keys, so no drop can fail on one.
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
 * The caller holds the shared lock, so a nonempty database cannot be moved aside during this call.
 *
 * A blank file (identity 0/0, no objects) is one a crash left before applySchema committed; applySchema writes tables
 * and identity in one transaction, so treating blank as uninitialized keeps one crash from making the store
 * unopenable. Identity and emptiness come from one read snapshot: with separate autocommit reads, A can read identity
 * 0, B finish creating, and A then see tables with stale identity 0 and report a healthy file Corrupt. That read
 * transaction ends before BEGIN IMMEDIATE: tests showed upgrading it can report "database is locked" indefinitely if
 * another connection commits in between, however long the wait. Under the write lock the identity is read again, so a
 * concurrent opener that initialized the file first wins.
 * A nonempty file with a wrong identity is never recreated, and WAL is enabled only after the identity check, so
 * another application's file is left unmodified. Nothing is deleted or rebuilt for the caller on error.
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
    const snapshot = readStateSnapshot(db, path, hooks);
    let identity = snapshot.identity;
    hooks.afterIdentityRead?.(path);
    if (
      snapshot.blank ||
      oldSessionsIndex(snapshot.identity, schema) ||
      olderDerived(snapshot.identity, schema) ||
      olderKept(snapshot.identity, schema)
    ) {
      // journal_mode cannot change inside a transaction.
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

/** An older truth/sessions.db is Corrupt here: callers upgrade or accept it first (olderKept). */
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
 * See openDerivedDb for why this is one short transaction. Observed on Node 26.13.1/macOS: in WAL mode, a commit by
 * another connection during it stays invisible until it ends; for an empty non-WAL file, the other connection cannot
 * commit until it ends. Both keep the two reads consistent.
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

function isBlank(db: DatabaseSync, identity: Identity): boolean {
  if (identity.applicationId !== 0 || identity.userVersion !== 0) return false;
  return Number(db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()?.n) === 0;
}

/**
 * Only for a new directory, such as initStore's temporary one; a failed fill leaves the file for the caller to delete
 * with it. Closing the last WAL connection checkpoints and removes -wal/-shm, so renaming into place cannot leave
 * mismatched journal files.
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

const BUILDING_MARK = "BUILDING";

const BUILDING_SUFFIX = /^[0-9a-f]{16}$/;

type BuildHooks = {
  readonly afterBuildingCreated?: () => void;
  readonly afterFilled?: () => void;
  readonly afterRenamed?: () => void;
};

/**
 * Build the data directory beside home, then rename it into place, so home is either complete or absent; a crash
 * leaves only the temporary directory, swept after a day. Missing parents are made 0700: another user who could write
 * one could swap the data directory. fill must fsync every file and subdirectory it writes. No lock: nothing can have
 * a store open at a path that does not exist yet.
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
      // Renaming over a nonempty directory reports ENOTEMPTY, EEXIST or EPERM, by platform.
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

/** True for an empty directory, false for an absent one. */
function checkTarget(target: string): boolean {
  const stats = lstatOrNull(target);
  if (stats === null) return false;
  if (stats.isDirectory() && readdirSync(target).length === 0) return true;
  throw new StoreError("AlreadyInitialized", `${target} exists and is not an empty directory`);
}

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
 * Without BUILDING, buildBeside died between removing the marker and renaming, so the directory's own mtime (updated
 * when the marker went) dates it. A BUILDING that is not a regular file is not our form and is left alone.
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

/** Derived databases are created on first open; the caller writes journal.db and fsyncs dir. */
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
 * node:sqlite does not cache prepared statements. Hold the returned function for one unit of work only. Not a
 * per-connection WeakMap: statements strongly reference their connection, so keys would never be collected. Only for
 * run/get/all; no concurrent iterate on one statement.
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

/** "" when n is 0: callers must leave an empty list out of the SQL themselves. */
export function placeholders(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/** Only for failure cleanup by the transaction's owner; never take over a caller's transaction. */
export function rollbackQuietly(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec("ROLLBACK");
  } catch {
    // A cleanup error must not replace the error already propagating.
  }
}

/** The default ROLLBACK keeps an accidental write from committing. */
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
 * Adds no repair command: errors of truth/sessions.db are mapped here too. Callers that touch derived files only add
 * it with withRepairHint.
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
