// Coordinate opening and maintenance through store.lock shared/exclusive locks and request files.
// Maintenance writes no phase marker: an operation that dies leaves only state that the next open or the same
// operation repeated can finish, so nothing has to be resumed.
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  checkIdentity,
  isErrno,
  type LayoutEntry,
  lstatOrNull,
  requireLayout,
  rollbackQuietly,
  SQLITE_BUSY,
  type StorePaths,
  sleepSync,
  sqliteErrcode,
  storageFailed,
  storePaths,
} from "./db.ts";
import { InternalError, StoreError } from "./errors.ts";
import { LOCK_SCHEMA, readIdentity } from "./schema.ts";

/** A request file is valid only if its mtime is within this many milliseconds of now: 30 seconds. */
const REQUEST_FRESH_MS = 30_000;

/** Waiting maintenance processes refresh their request file's mtime at this interval: 5 seconds. */
const REQUEST_REFRESH_MS = 5_000;

/** Delay after each failed BEGIN EXCLUSIVE attempt: 200 milliseconds. */
const EXCLUSIVE_RETRY_MS = 200;

/** Default deadline for maintenance to acquire the exclusive lock: 30 seconds. */
const DEFAULT_MAINTENANCE_DEADLINE_MS = 30_000;

/** Maximum deadline: 1 hour. Applies only to waiting for the lock, not fn's runtime; the cap keeps the wait loop bounded. */
const MAX_MAINTENANCE_DEADLINE_MS = 60 * 60 * 1000;

const REQUEST_SUFFIX = ".req";

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/**
 * Layout required before locking: home, maintenance/ and store.lock.
 * Maintenance never moves these, so they can be checked without a lock. Maintenance may replace files under truth/,
 * so openStore checks those under the shared lock (store.ts).
 */
export function lockLayout(paths: StorePaths): LayoutEntry[] {
  return [
    { path: paths.home, kind: "dir" },
    { path: paths.maintenance, kind: "dir" },
    { path: paths.lock, kind: "file" },
  ];
}

// ---------------------------------------------------------------------------
// Request files
// ---------------------------------------------------------------------------

/**
 * Check maintenance/ for a valid request: a regular .req file with mtime within 30 seconds of now.
 *
 * - Use real time: the filesystem supplies mtime, so compare with Date.now(), not openStore({ now })'s injected clock.
 * - Use the absolute difference: files more than 30 seconds in the future are also invalid. Otherwise, after a backward clock
 *   adjustment, a crashed maintenance process's file could block opening for a long time. Live processes refresh every 5 seconds.
 * - Ignore contents and process IDs: the OS reuses PIDs. Any filename ending in .req counts; 32 hex characters are not required.
 *
 * With options.removeStale true, also delete invalid requests encountered ("anyone who sees one may delete it").
 * Deletion failure is harmless: the file is only garbage. Return false if maintenance/ is absent; the caller checks layout.
 * Propagate other directory-read errors. Reads filesystem metadata only (plus deletion with removeStale); takes no locks.
 */
export function hasValidRequest(maintenanceDir: string, options: { removeStale?: boolean } = {}): boolean {
  let names: string[];
  try {
    names = readdirSync(maintenanceDir);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
  const nowMs = Date.now();
  let found = false;
  for (const name of names) {
    if (!name.endsWith(REQUEST_SUFFIX)) continue;
    const path = join(maintenanceDir, name);
    const stats = lstatOrNull(path);
    if (stats === null || !stats.isFile()) continue;
    if (Math.abs(nowMs - stats.mtimeMs) <= REQUEST_FRESH_MS) {
      found = true;
      if (!options.removeStale) return true;
    } else if (options.removeStale) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Intentionally ignored: see above.
      }
    }
  }
  return found;
}

/** One maintenance process's request file: path and contents (reused to recreate it if someone deletes it as stale). */
type RequestFile = { readonly path: string; readonly content: string };

/**
 * Create our request file in maintenance/: 32 random hex characters plus .req, contents { "pid", "createdMs" }, mode 0600.
 * Use "wx": if a random-name collision occurs, throw rather than change someone else's file.
 * No sync: this is only a hint; after process death, any leftover file expires in 30 seconds.
 */
function createRequestFile(maintenanceDir: string): RequestFile {
  const path = join(maintenanceDir, `${randomBytes(16).toString("hex")}${REQUEST_SUFFIX}`);
  const content = JSON.stringify({ pid: process.pid, createdMs: Date.now() });
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  return { path, content };
}

/**
 * Refresh the request file's mtime to now. If it was deleted as stale (e.g. this process was suspended for over 30 seconds),
 * recreate it with its original contents. Ignore all errors: a broken request file can at worst cause maintenance to time out,
 * not corrupt data; the file is only a hint.
 */
function refreshRequestFile(request: RequestFile): void {
  const now = new Date();
  try {
    utimesSync(request.path, now, now);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) return;
    try {
      writeFileSync(request.path, request.content, { mode: 0o600 });
    } catch {
      // Intentionally ignored: see above.
    }
  }
}

/** Delete our request file. Ignore absence and other errors (it expires in 30 seconds); cleanup must not mask fn's result or error. */
function removeRequestFile(request: RequestFile): void {
  try {
    rmSync(request.path, { force: true });
  } catch {
    // Intentionally ignored: see above.
  }
}

// ---------------------------------------------------------------------------
// Shared lock
// ---------------------------------------------------------------------------

/** Shared lock held by openStore. release is idempotent: subsequent calls do nothing. */
export type SharedLock = {
  /** End the read transaction and close the connection; this lock no longer blocks maintenance in this process. */
  release(): void;
};

/**
 * Acquire the maintenance barrier's shared lock: open store.lock read-only, BEGIN, read its identity,
 * then SELECT from the lock table. The read transaction keeps SQLite's shared lock until release.
 *
 * Read-only open avoids creating an empty store.lock if absent (the caller separately checks lockLayout first),
 * and guarantees this connection writes nothing. Busy timeout is zero.
 *
 * Precondition: the caller has confirmed all of lockLayout(paths) exists.
 * Throws:
 * - MaintenanceInProgress: cannot acquire the lock (SQLITE_BUSY); maintenance holds or is trying to acquire the exclusive lock.
 * - NotAStore: store.lock is not SQLite, has the wrong application_id, or lacks the lock table. details.file = "store.lock".
 * - StorageFailed: store.lock cannot be opened or read (its permissions, I/O); details { file: "store.lock", sqlite }.
 * - StoreTooNew: store.lock user_version exceeds 1.
 * On failure, the connection is closed and no locks remain.
 */
export function acquireSharedLock(paths: StorePaths): SharedLock {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(paths.lock, { readOnly: true, timeout: 0 });
  } catch (error) {
    throw lockFileError(error);
  }
  try {
    db.exec("BEGIN");
    checkIdentity(readIdentity(db), LOCK_SCHEMA);
    db.prepare("SELECT count(*) AS n FROM lock").get();
  } catch (error) {
    endQuietly(db);
    if (error instanceof StoreError) throw error;
    if (sqliteErrcode(error) === SQLITE_BUSY) {
      throw new StoreError(
        "MaintenanceInProgress",
        "maintenance holds or is acquiring the store lock; try again later",
        {
          cause: error,
        },
      );
    }
    throw lockFileError(error);
  }
  let held = true;
  return {
    release() {
      if (!held) return;
      held = false;
      endQuietly(db);
    },
  };
}

/**
 * The error of a store.lock that failed to open or to be read, other than SQLITE_BUSY: StorageFailed when it could
 * not be read or written (storageFailed: its permissions, I/O), since that says nothing of what the file is;
 * otherwise NotAStore, the file not being this store's lock (not a database, no lock table).
 */
function lockFileError(cause: unknown): StoreError {
  return storageFailed(cause, LOCK_SCHEMA.file) ?? notALockFile(cause);
}

function notALockFile(cause: unknown): StoreError {
  return new StoreError("NotAStore", "store.lock is not a lock file of this store", {
    details: { file: LOCK_SCHEMA.file },
    cause,
  });
}

/** Roll back any open transaction and close, ignoring errors from both steps. Closing makes the OS release all of this connection's file locks. */
function endQuietly(db: DatabaseSync): void {
  rollbackQuietly(db);
  try {
    if (db.isOpen) db.close();
  } catch {
    // Intentionally ignored.
  }
}

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

/** Context withMaintenance passes to fn. */
type MaintenanceContext = {
  /** Absolute data-directory path. */
  readonly home: string;
  /** Paths within the data directory. */
  readonly paths: StorePaths;
  /** Our request file's path, for diagnostics/tests only. fn should not delete it (deletion only hides the hint from others; cleanup tolerates absence). */
  readonly requestFile: string;
};

/** Options for withMaintenance. */
type MaintenanceOptions = {
  /** Exclusive-lock deadline in milliseconds, an integer from 0 through MAX_MAINTENANCE_DEADLINE_MS; defaults to 30 seconds. Does not limit fn's runtime. */
  readonly deadlineMs?: number;
};

/**
 * Run the maintenance workflow for operations such as rebuilding derived databases and reclassifying document kinds.
 * Internal function, not exported from index.ts.
 *
 * 1. Create our request file under maintenance/.
 * 2. Open store.lock read/write with zero busy timeout; retry BEGIN EXCLUSIVE every 200 milliseconds until the deadline.
 *    Refresh the request file's mtime every 5 seconds while waiting. Throw BarrierTimeout when time expires.
 *    The function is synchronous, so refresh by elapsed time in this loop, not setInterval. Do not refresh while fn runs:
 *    the exclusive lock then makes new openStore calls fail to acquire a shared lock (MaintenanceInProgress), so the hint is no longer needed.
 * 3. After acquisition, verify store.lock identity, then run fn.
 * 4. While fn runs, no other process has journal.db or state.db open: every handle holds a shared lock, and this holds the exclusive lock.
 *    fn may rename, overwrite, or delete them.
 * 5. Commit, release the lock, and delete our request file. If any step (including fn) throws, still finish cleanup and rethrow unchanged.
 *
 * Parameters:
 * - home: data directory.
 * - fn: synchronous function run under the exclusive lock; its result becomes withMaintenance's result.
 * - options.deadlineMs: see MaintenanceOptions.
 *
 * Throws:
 * - NotAStore: home lacks lockLayout, or store.lock is not this data directory's lock file. No request file is created.
 * - StorageFailed: store.lock cannot be opened, read or written (lockFileError).
 * - StoreTooNew: store.lock user_version exceeds 1.
 * - BarrierTimeout: exclusive lock not acquired by the deadline; details.waitedMs records actual wait time.
 * - InternalError: deadlineMs is out of range, a bug in the calling core code.
 * - Any error from fn, unchanged.
 *
 * Precondition: this process holds no handle to this data directory. No caller transaction required.
 * Side effects: one request file under maintenance/ (removed on completion), plus fn's side effects.
 */
export function withMaintenance<T>(
  home: string,
  fn: (ctx: MaintenanceContext) => T,
  options: MaintenanceOptions = {},
): T {
  const deadlineMs = options.deadlineMs ?? DEFAULT_MAINTENANCE_DEADLINE_MS;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0 || deadlineMs > MAX_MAINTENANCE_DEADLINE_MS) {
    throw new InternalError(`withMaintenance deadline must be 0 to ${MAX_MAINTENANCE_DEADLINE_MS} ms`);
  }
  const paths = storePaths(home);
  requireLayout(paths, lockLayout(paths));

  const request = createRequestFile(paths.maintenance);
  let db: DatabaseSync | undefined;
  try {
    try {
      db = new DatabaseSync(paths.lock, { timeout: 0 });
    } catch (error) {
      throw lockFileError(error);
    }
    waitForExclusive(db, request, deadlineMs);
    try {
      checkIdentity(readIdentity(db), LOCK_SCHEMA);
    } catch (error) {
      throw error instanceof StoreError ? error : lockFileError(error);
    }
    const result = fn({ home: paths.home, paths, requestFile: request.path });
    db.exec("COMMIT");
    return result;
  } finally {
    if (db !== undefined) endQuietly(db);
    removeRequestFile(request);
  }
}

/**
 * Wait for the exclusive lock; on return db has an open exclusive transaction.
 *
 * Use performance.now() (monotonic) so system clock adjustments cannot extend or shorten the deadline.
 * Also cap attempts (deadline / 200 milliseconds + 2) to keep the loop bounded independently of time.
 * Throws BarrierTimeout, NotAStore if store.lock is not a SQLite database, or StorageFailed (lockFileError).
 */
function waitForExclusive(db: DatabaseSync, request: RequestFile, deadlineMs: number): void {
  const started = performance.now();
  let refreshed = started;
  const maxAttempts = Math.ceil(deadlineMs / EXCLUSIVE_RETRY_MS) + 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (tryBeginExclusive(db)) return;
    const now = performance.now();
    const remaining = deadlineMs - (now - started);
    if (remaining <= 0) break;
    if (now - refreshed >= REQUEST_REFRESH_MS) {
      refreshRequestFile(request);
      refreshed = now;
    }
    sleepSync(Math.min(EXCLUSIVE_RETRY_MS, remaining));
  }
  const waitedMs = Math.round(performance.now() - started);
  throw new StoreError("BarrierTimeout", `no exclusive store lock within ${deadlineMs} ms`, {
    details: { waitedMs, deadlineMs },
  });
}

/**
 * Attempt BEGIN EXCLUSIVE once. Return true on success, false for SQLITE_BUSY (leaving no locks); throw lockFileError's
 * StorageFailed or NotAStore for other errors.
 */
function tryBeginExclusive(db: DatabaseSync): boolean {
  try {
    db.exec("BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    rollbackQuietly(db);
    if (sqliteErrcode(error) === SQLITE_BUSY) return false;
    throw lockFileError(error);
  }
}
