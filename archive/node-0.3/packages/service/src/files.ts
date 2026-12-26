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
import type { RecordedVectors, ServiceState } from "./types.ts";

export type ServicePaths = {
  run: string;
  lock: string;
  /** An empty file whose changed mtime signals a nudge; it must live under run/, the parent nudgeStore creates. */
  nudge: string;
  stop: string;
  state: string;
  /** launchd, or ensure on Windows, points the service's output here; the service never opens it itself. */
  log: string;
};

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
 * Opens and closes the store to reuse core's layout and identity rules. Every StoreError but NotAStore means the store
 * exists but is unavailable: the service starts and records it in lastError.
 */
export function requireStore(home: string): void {
  try {
    openStore({ home, check: false, yieldCheck: false }).close();
  } catch (error) {
    if (error instanceof StoreError && error.code !== "NotAStore") return;
    throw error;
  }
}

/** Not for nudging, which checks only layout rather than opening databases. */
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
 * hasStore for the places whose false answer advises `agent-whisker init`: any other NotAStore (a store of an earlier
 * format, a directory init refuses as not empty) propagates with core's message.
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
 * Not recursive: a missing store must fail ENOENT, not be silently initialised. A new directory is chmodded to defeat
 * umask; an existing one keeps its permissions.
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
 * The OS releases the lock on process death, so no stale-lock cleanup or PID check is needed. Never delete the file:
 * another process may lock its inode, allowing two instances on different files.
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

export function releaseServiceLock(db: DatabaseSync): void {
  if (!db.isOpen) return;
  try {
    if (db.isTransaction) db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}

/**
 * A known race: during this brief BEGIN/ROLLBACK, a starting service may see contention and exit 0 as
 * already-running; an installed LaunchAgent restarts it.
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

/** Other errors such as ENOTDIR propagate: the service exits and launchd restarts it. */
export function nudgeMtime(paths: ServicePaths): number | null {
  const stats = statSync(paths.nudge, { throwIfNoEntry: false });
  return stats === undefined ? null : stats.mtimeMs;
}

/** The caller holds the service lock. */
export function writeState(paths: ServicePaths, state: ServiceState): void {
  writeFileAtomic(paths.state, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

/** sinceMs only when the file holds a time earlier than atMs. */
export type RecordedFailure = { code: string; message: string; atMs: number | undefined; sinceMs?: number };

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

type StateFields = {
  version: string | undefined;
  lastRoundMs: number | undefined;
  lastError: RecordedFailure | undefined;
  lastSessions: RecordedSessions | undefined;
  lastVectors: RecordedVectors | undefined;
  lastEvidence?: ServiceState["lastEvidence"];
};

/**
 * The one reader of the fields an earlier service or another program may have written in another form: such a field
 * is undefined, so that a reader skips it rather than fails.
 */
export function stateFields(state: ServiceState | null): StateFields {
  const value = (state ?? {}) as Record<string, unknown>;
  const extraction = evidenceOf(value.lastEvidence);
  return {
    ...(extraction && { lastEvidence: extraction }),
    version: typeof value.version === "string" ? value.version : undefined,
    lastRoundMs: finite(value.lastRoundMs),
    lastError: failureOf(value.lastError, isPlainObject(value.lastError) ? value.lastError.atMs : undefined),
    lastSessions: sessionsOf(value.lastSessions),
    lastVectors: vectorsOf(value.lastVectors),
  };
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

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

function evidenceOf(value: unknown): ServiceState["lastEvidence"] {
  if (!isPlainObject(value)) return;
  const { state, reason } = value;
  if (state !== "done" && state !== "paused" && state !== "failed") return;
  const atMs = finite(value.atMs),
    scanned = finite(value.scanned),
    proposed = finite(value.proposed);
  if (atMs === undefined || scanned === undefined || proposed === undefined) return;
  return { atMs, state, scanned, proposed, ...(typeof reason === "string" && { reason }) };
}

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

function counts(value: unknown): { documents: number; chunks: number } | undefined {
  if (!isPlainObject(value)) return undefined;
  const documents = finite(value.documents);
  const chunks = finite(value.chunks);
  return documents === undefined || chunks === undefined ? undefined : { documents, chunks };
}

/** Replaceable state, rewritten at startup, so unreadable content must not break status: null instead. */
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
