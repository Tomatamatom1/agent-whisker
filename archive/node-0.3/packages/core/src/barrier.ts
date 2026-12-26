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

const REQUEST_FRESH_MS = 30_000;

const REQUEST_REFRESH_MS = 5_000;

const EXCLUSIVE_RETRY_MS = 200;

const DEFAULT_MAINTENANCE_DEADLINE_MS = 30_000;

/** Bounds only the wait for the lock, not fn's runtime. */
const MAX_MAINTENANCE_DEADLINE_MS = 60 * 60 * 1000;

const REQUEST_SUFFIX = ".req";

/** Maintenance never moves these, so they can be checked without a lock; truth/ is checked under the shared lock. */
export function lockLayout(paths: StorePaths): LayoutEntry[] {
  return [
    { path: paths.home, kind: "dir" },
    { path: paths.maintenance, kind: "dir" },
    { path: paths.lock, kind: "file" },
  ];
}

/**
 * Real time, not openStore's injected clock: the filesystem supplies mtime. The absolute difference makes a file far
 * in the future invalid too, or after a backward clock jump a crashed maintainer's file could block opening for a long
 * time. Contents and PIDs are ignored: the OS reuses PIDs. Anyone who sees a stale request may delete it.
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
        // A stale request left behind is only garbage.
      }
    }
  }
  return found;
}

type RequestFile = { readonly path: string; readonly content: string };

/** No fsync: the file is only a hint, and a leftover expires in 30 seconds. */
function createRequestFile(maintenanceDir: string): RequestFile {
  const path = join(maintenanceDir, `${randomBytes(16).toString("hex")}${REQUEST_SUFFIX}`);
  const content = JSON.stringify({ pid: process.pid, createdMs: Date.now() });
  writeFileSync(path, content, { flag: "wx", mode: 0o600 });
  return { path, content };
}

/**
 * A request deleted as stale (this process suspended for over 30 seconds) is recreated. Errors are ignored: a broken
 * request file can at worst make maintenance time out, never corrupt data.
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

/** Errors are ignored: the file expires in 30 seconds, and cleanup must not mask fn's result or error. */
function removeRequestFile(request: RequestFile): void {
  try {
    rmSync(request.path, { force: true });
  } catch {
    // Intentionally ignored: see above.
  }
}

/** release is idempotent. */
export type SharedLock = {
  release(): void;
};

/**
 * The read transaction keeps SQLite's shared lock until release. The read-only open cannot create an empty
 * store.lock and guarantees this connection writes nothing; the caller has checked lockLayout first.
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

/** StorageFailed when the file could not be read or written, since that says nothing of what the file is. */
function lockFileError(cause: unknown): StoreError {
  return storageFailed(cause, LOCK_SCHEMA.file) ?? notALockFile(cause);
}

function notALockFile(cause: unknown): StoreError {
  return new StoreError("NotAStore", "store.lock is not a lock file of this store", {
    details: { file: LOCK_SCHEMA.file },
    cause,
  });
}

/** Closing makes the OS release all of this connection's file locks. */
function endQuietly(db: DatabaseSync): void {
  rollbackQuietly(db);
  try {
    if (db.isOpen) db.close();
  } catch {
    // Intentionally ignored.
  }
}

type MaintenanceContext = {
  readonly home: string;
  readonly paths: StorePaths;
  /** For diagnostics and tests; fn should not delete it. */
  readonly requestFile: string;
};

type MaintenanceOptions = {
  readonly deadlineMs?: number;
};

/**
 * While fn runs, no other process has journal.db or state.db open: every handle holds a shared lock, and this holds
 * the exclusive one, so fn may rename, overwrite or delete them. The request is not refreshed while fn runs: new
 * opens then fail to get a shared lock anyway. This process must hold no handle on this home.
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
 * Monotonic time, so clock adjustments cannot move the deadline; the attempt cap bounds the loop independently of
 * time. Refreshed by elapsed time here, not setInterval: the whole wait is synchronous.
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
