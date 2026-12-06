// Manage service locks, nudges and state under run/.
// SQLite exclusive locks enforce one instance and release on exit; state is published through core's atomic writer.
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  initCreatesStore,
  isErrno,
  isPlainObject,
  nudgePath,
  openStore,
  SQLITE_BUSY,
  StoreError,
  sqliteErrcode,
  writeFileAtomic,
} from "@agent-whisker/core";
import type { ServiceState } from "./types.ts";

/** Service paths for a store, all absolute when home is absolute. */
export type ServicePaths = {
  /** `<home>/run/`: service files, mode 0700. */
  run: string;
  /** `<home>/run/service.lock`: single-instance lock. */
  lock: string;
  /**
   * `<home>/run/nudge`: empty file whose changed mtime signals a nudge. Core's nudgePath(home);
   * nudgeStore creates/updates it. It must live under run/, the parent nudgeStore creates.
   * The service tests check that both packages use the same file.
   */
  nudge: string;
  /** `<home>/run/stop`: where a request to stop is written on Windows, where the service is not stopped by a signal. */
  stop: string;
  /** `<home>/run/service.json`: service state. */
  state: string;
  /** `<home>/run/service.log`: LaunchAgent redirects stdout/stderr here, and on Windows ensure opens it for the service it starts; the service never opens it itself. */
  log: string;
};

/**
 * Compute service paths from absolute resolveHome output without filesystem access.
 * Throws InvalidEvent for empty home or U+0000, via nudgePath; resolveHome does not produce these.
 */
export function servicePaths(home: string): ServicePaths {
  const run = join(home, "run");
  return {
    run,
    lock: join(run, "service.lock"),
    nudge: nudgePath(home),
    stop: join(run, "stop"),
    state: join(run, "service.json"),
    log: join(run, "service.log"),
  };
}

/**
 * Verify an initialized store by opening with check: false/yieldCheck: false and closing immediately.
 * Reuse core's layout/database-identity rules rather than duplicate them. Skip quick_check and
 * yield timers because this handle is short-lived. Propagate NotAStore and non-StoreError failures (a core
 * bug). Other StoreErrors, including MaintenanceInProgress, Corrupt, StorageFailed (a file of the store that cannot
 * be read or written), Busy and StoreTooNew, mean the store exists but is unavailable; let the service start
 * and record them in lastError. No lock survives close. Only openStore's side effects occur
 * (possible derived/ creation, stale-temp cleanup, and rebuilding a derived index still on tokenizer t1); it never
 * creates a store.
 */
export function requireStore(home: string): void {
  try {
    openStore({ home, check: false, yieldCheck: false }).close();
  } catch (error) {
    if (error instanceof StoreError && error.code !== "NotAStore") return;
    throw error;
  }
}

/**
 * Like requireStore, but return false for NotAStore so status can report uninitialized stores quietly. Not used for
 * nudging, which checks only layout rather than opening databases, nor where the answer advises init (hasStoreOrInit).
 */
export function hasStore(home: string): boolean {
  try {
    requireStore(home);
    return true;
  } catch (error) {
    if (error instanceof StoreError && error.code === "NotAStore") return false;
    throw error;
  }
}

/**
 * hasStore for the places whose false answer advises `agent-whisker init` (install, ensure, start): true for a store,
 * false only for a NotAStore where init would create a store in home (core's initCreatesStore: it does not exist or is
 * an empty directory). Any other NotAStore (a store of an earlier format, whose message says it is converted once; a
 * directory init refuses as not empty) propagates with core's message, for the caller to pass on instead. Same side
 * effects and other errors as requireStore; initCreatesStore only reads.
 */
export function hasStoreOrInit(home: string): boolean {
  try {
    requireStore(home);
    return true;
  } catch (error) {
    if (error instanceof StoreError && error.code === "NotAStore" && initCreatesStore(home)) return false;
    throw error;
  }
}

/**
 * Create `<home>/run/` with mode 0700; caller must first verify the store with requireStore/hasStore.
 * Do not recurse: a missing store must fail ENOENT, not be silently initialized. chmod new directories
 * to defeat umask, but preserve permissions on existing ones. Propagate mkdir/chmod errors except EEXIST.
 */
export function ensureRunDirectory(paths: ServicePaths): void {
  try {
    mkdirSync(paths.run, { mode: 0o700 });
  } catch (error) {
    if (isErrno(error, "EEXIST")) return;
    throw error;
  }
  chmodSync(paths.run, 0o700);
}

/**
 * Try BEGIN EXCLUSIVE on service.lock with zero busy timeout. Create a missing lock file (0600);
 * run/ must already exist. Return the open transaction for the caller to hold until releaseServiceLock,
 * or null on SQLITE_BUSY after closing. Other SQLite errors and file-creation errors propagate.
 * The OS releases locks on process death, so no stale-lock cleanup or PID checks are needed.
 * Never delete the file: another process may lock its inode, allowing two instances on different files.
 */
export function tryServiceLock(paths: ServicePaths): DatabaseSync | null {
  closeSync(openSync(paths.lock, "a", 0o600));
  const db = new DatabaseSync(paths.lock, { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if (sqliteErrcode(error) === SQLITE_BUSY) return null;
    throw error;
  }
}

/** Release a tryServiceLock connection by rolling back (nothing was written) and closing to release OS locks. Idempotent. */
export function releaseServiceLock(db: DatabaseSync): void {
  if (!db.isOpen) return;
  try {
    if (db.isTransaction) db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}

/**
 * Probe whether the service lock is held, acquiring and immediately releasing it if free.
 * A missing file means false without creating it (status is read-only). SQLITE_BUSY means true;
 * other errors propagate. A known race: during this brief BEGIN/ROLLBACK, a starting service may
 * see contention and exit 0 as already-running. An installed LaunchAgent will restart it.
 */
export function serviceLockHeld(paths: ServicePaths): boolean {
  if (!existsSync(paths.lock)) return false;
  const db = new DatabaseSync(paths.lock, { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
    return false;
  } catch (error) {
    if (sqliteErrcode(error) === SQLITE_BUSY) return true;
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Return nudge mtime in milliseconds (possibly fractional), or null if absent.
 * Other errors such as ENOTDIR propagate as environmental failures; the service exits and launchd restarts it.
 */
export function nudgeMtime(paths: ServicePaths): number | null {
  const stats = statSync(paths.nudge, { throwIfNoEntry: false });
  return stats === undefined ? null : stats.mtimeMs;
}

/**
 * Write service.json as one JSON line plus newline, mode exactly 0600, through core's writeFileAtomic (readers see the
 * old or the new file whole; a reader holding it on Windows is waited out). Caller holds the service lock; filesystem
 * errors propagate.
 */
export function writeState(paths: ServicePaths, state: ServiceState): void {
  writeFileAtomic(paths.state, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

/**
 * A failure service.json records (lastError, lastSessions.error), checked by stateFields: code; message ("" when the
 * file holds none); atMs, when the latest failing round ended (lastError's own, lastSessions' report's); and sinceMs,
 * when the present run of identical failures began, only when the file holds a time earlier than atMs.
 */
export type RecordedFailure = { code: string; message: string; atMs: number | undefined; sinceMs?: number };

/** What the session half last did, as stateFields reads lastSessions: its counts, or its failure. */
export type RecordedSessions =
  | {
      atMs: number | undefined;
      files: number;
      parsed: number;
      unchanged: number;
      removed: number;
      missing: string[];
      off: string[];
    }
  | { atMs: number | undefined; failure: RecordedFailure };

/** What the vector half last did, as stateFields reads lastVectors (types.ts's ServiceVectorsReport, checked). */
export type RecordedVectors = {
  atMs: number;
  state: "done" | "paused" | "failed";
  model: string;
  embedded: { documents: number; chunks: number };
  failed: number;
  pending: { documents: number; chunks: number };
  reason?: string;
};

/** The fields of service.json beyond the process's own that status and doctor show, as stateFields gives them. */
type StateFields = {
  version: string | undefined;
  lastRoundMs: number | undefined;
  lastError: RecordedFailure | undefined;
  lastSessions: RecordedSessions | undefined;
  lastVectors: RecordedVectors | undefined;
};

/**
 * The one reader of service.json's fields that may be absent or, in a file another program or an earlier service
 * wrote, of another form: each field of its documented form (types.ts's ServiceState), undefined when it is absent or
 * of any other form, so a reader skips it rather than fails. version a string; lastRoundMs a finite number; lastError
 * an object with a string code; lastSessions an object with a finite atMs and either an error of that form or the
 * four counts (finite numbers) and missing (and off, when present) as arrays of strings; lastVectors an object with a
 * finite atMs, a state of done, paused or failed, a string model, finite counts (embedded and pending as documents and
 * chunks, failed) and a reason that is a string when present. Times that are not finite numbers are undefined. Pure;
 * for `service status` and doctor's service row.
 */
export function stateFields(state: ServiceState | null): StateFields {
  const value = (state ?? {}) as Record<string, unknown>;
  return {
    version: typeof value.version === "string" ? value.version : undefined,
    lastRoundMs: finite(value.lastRoundMs),
    lastError: failureOf(value.lastError, isPlainObject(value.lastError) ? value.lastError.atMs : undefined),
    lastSessions: sessionsOf(value.lastSessions),
    lastVectors: vectorsOf(value.lastVectors),
  };
}

/** value when it is a finite number, else undefined. */
function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A RecordedFailure from an error record whose time is atMs, or undefined when it is not an object with a string code. */
function failureOf(value: unknown, atMs: unknown): RecordedFailure | undefined {
  if (!isPlainObject(value) || typeof value.code !== "string") return undefined;
  const at = finite(atMs);
  const since = finite(value.sinceMs);
  return {
    code: value.code,
    message: typeof value.message === "string" ? value.message : "",
    atMs: at,
    ...(since !== undefined && at !== undefined && since < at ? { sinceMs: since } : {}),
  };
}

/** lastSessions as RecordedSessions, or undefined when it is of neither form. */
function sessionsOf(value: unknown): RecordedSessions | undefined {
  if (!isPlainObject(value)) return undefined;
  const atMs = finite(value.atMs);
  if (atMs === undefined) return undefined;
  if ("error" in value) {
    const failure = failureOf(value.error, atMs);
    return failure === undefined ? undefined : { atMs, failure };
  }
  const [files, parsed, unchanged, removed] = [value.files, value.parsed, value.unchanged, value.removed].map(finite);
  const strings = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((item) => typeof item === "string");
  if (files === undefined || parsed === undefined || unchanged === undefined || removed === undefined) return undefined;
  if (!strings(value.missing) || (value.off !== undefined && !strings(value.off))) return undefined;
  return { atMs, files, parsed, unchanged, removed, missing: value.missing, off: value.off ?? [] };
}

/** lastVectors as RecordedVectors, or undefined when it is not of the form the vector half writes. */
function vectorsOf(value: unknown): RecordedVectors | undefined {
  if (!isPlainObject(value)) return undefined;
  const { state, model, reason } = value;
  const atMs = finite(value.atMs);
  const failed = finite(value.failed);
  const embedded = counts(value.embedded);
  const pending = counts(value.pending);
  if (state !== "done" && state !== "paused" && state !== "failed") return undefined;
  if (atMs === undefined || failed === undefined || embedded === undefined || pending === undefined) return undefined;
  if (typeof model !== "string" || (reason !== undefined && typeof reason !== "string")) return undefined;
  return { atMs, state, model, embedded, failed, pending, ...(reason === undefined ? {} : { reason }) };
}

/** A document count and a chunk count, or undefined when value is not an object of two finite numbers so named. */
function counts(value: unknown): { documents: number; chunks: number } | undefined {
  if (!isPlainObject(value)) return undefined;
  const documents = finite(value.documents);
  const chunks = finite(value.chunks);
  return documents === undefined || chunks === undefined ? undefined : { documents, chunks };
}

/**
 * Read service.json; return null for missing files, invalid JSON or a non-object top level.
 * This is replaceable runtime state, rewritten at startup, so unreadable content must not break status.
 * Only check the top-level object, not fields (stateFields checks those a reader shows). Other filesystem errors
 * propagate.
 */
export function readState(paths: ServicePaths): ServiceState | null {
  let text: string;
  try {
    text = readFileSync(paths.state, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
  try {
    const value: unknown = JSON.parse(text);
    return isPlainObject(value) ? (value as ServiceState) : null;
  } catch {
    return null;
  }
}
