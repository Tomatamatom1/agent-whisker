// Only the two derived search indexes are ever compacted: truth/ is the record that cannot be rebuilt, and
// compacting state.db would be a change of its own.
// VACUUM holds the database's write lock for as long as it copies, so once its connection is open it does not wait
// for a lock itself. The session index never starts on more live data than it can copy inside the time other
// connections wait for that lock; the document index has no such ceiling, only the disk-space rule.
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CallContext } from "./context.ts";
import { BUSY_TIMEOUT_MS, derivedDbError, lstatOrNull, SQLITE_BUSY, sqliteErrcode, withRepairHint } from "./db.ts";
import { StoreError } from "./errors.ts";

export type CompactFile = "index.db" | "sessions.db";

/** Free pages must reach both minFreeBytes and minFreeRatio. reserveBytes is kept free beyond VACUUM's copies. */
export type CompactLimits = { minFreeBytes: number; minFreeRatio: number; maxLiveBytes: number; reserveBytes: number };

const MiB = 1024 * 1024;

/**
 * - 16 MiB and a third of the file: a smaller saving is not worth rewriting the file, and at a third a compaction
 *   reclaims at least half as much as it rewrites.
 * - Only the session index limits live data to 128 MiB to bound its write lock. A large document index can reclaim
 *   its free pages when it has enough disk space for the live data.
 * - 1 GiB left free on the volume of derived/, so a compaction cannot fill a disk.
 */
const SESSION_LIMITS: CompactLimits = {
  minFreeBytes: 16 * MiB,
  minFreeRatio: 1 / 3,
  maxLiveBytes: 128 * MiB,
  reserveBytes: 1024 * MiB,
};
const INDEX_LIMITS: CompactLimits = { ...SESSION_LIMITS, maxLiveBytes: Infinity };

/**
 * afterBytes stays the old size while a reader still holds the old snapshot; once it is released, a later commit's
 * automatic checkpoint, or the last connection to close, copies the rest back.
 */
export type CompactResult =
  | { file: CompactFile; status: "absent" }
  | { file: CompactFile; status: "busy" }
  | { file: CompactFile; status: "not-needed" | "too-large"; bytes: number; freeBytes: number }
  | {
      file: CompactFile;
      status: "low-disk";
      bytes: number;
      freeBytes: number;
      directory: string;
      neededBytes: number;
      availableBytes: number;
    }
  | {
      file: CompactFile;
      status: "compacted";
      bytes: number;
      freeBytes: number;
      afterBytes: number;
      durationMs: number;
    };

/**
 * A missing file is absent before anything is opened, so nothing is ever created. Opening may wait the usual busy
 * timeout; after that the busy timeout is 0, so any SQLITE_BUSY in any step is the busy outcome. After VACUUM a
 * PASSIVE checkpoint copies the new pages back without the write lock; only when it copied everything does TRUNCATE
 * empty the log, holding the write lock briefly. Both name main, so they never checkpoint an attached database.
 * VACUUM is one transaction, so a failure leaves the database as it was.
 */
export function storeCompactDerived(
  ctx: CallContext,
  file: CompactFile,
  limits: CompactLimits = file === "index.db" ? INDEX_LIMITS : SESSION_LIMITS,
): CompactResult {
  if (file !== "index.db" && file !== "sessions.db") {
    throw new StoreError("InvalidArgument", "file must be index.db or sessions.db: no other database is compacted");
  }
  const path = file === "index.db" ? ctx.paths.index : ctx.paths.sessions;
  if (lstatOrNull(path)?.isFile() !== true) return { file, status: "absent" };
  let db: DatabaseSync;
  try {
    db = file === "index.db" ? ctx.index() : ctx.sessions();
  } catch (error) {
    if (busy(error)) return { file, status: "busy" };
    throw error;
  }
  db.exec("PRAGMA busy_timeout = 0");
  try {
    const pragma = (name: string): number => Number(db.prepare(`PRAGMA ${name}`).get()?.[name]);
    const pageSize = pragma("page_size");
    const pages = pragma("page_count");
    const free = pragma("freelist_count");
    const liveBytes = (pages - free) * pageSize;
    const sizes = { bytes: pages * pageSize, freeBytes: free * pageSize };
    if (sizes.freeBytes < limits.minFreeBytes || sizes.freeBytes < limits.minFreeRatio * sizes.bytes) {
      return { file, status: "not-needed", ...sizes };
    }
    if (liveBytes > limits.maxLiveBytes) return { file, status: "too-large", ...sizes };
    if (file === "index.db" && syncInFlight(db)) return { file, status: "busy" };
    const short = lackOfRoom(dirname(path), liveBytes, limits.reserveBytes);
    if (short !== null) return { file, status: "low-disk", ...sizes, ...short };
    const started = performance.now();
    vacuumIn(db, dirname(path));
    const copied = db.prepare("PRAGMA main.wal_checkpoint(PASSIVE)").get();
    if (copied?.log === copied?.checkpointed) db.prepare("PRAGMA main.wal_checkpoint(TRUNCATE)").get();
    const durationMs = Math.round(performance.now() - started);
    return { file, status: "compacted", ...sizes, afterBytes: lstatOrNull(path)?.size ?? 0, durationMs };
  } catch (error) {
    if (busy(error)) return { file, status: "busy" };
    throw withRepairHint(derivedDbError(error, file));
  } finally {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

function busy(error: unknown): boolean {
  return sqliteErrcode(error) === SQLITE_BUSY || (error instanceof StoreError && error.code === "Busy");
}

/** A sync in flight would wait behind VACUUM and then refill the pages. A missing row counts too. */
function syncInFlight(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT high_seq, done_seq FROM sync").get();
  return row === undefined || Number(row.high_seq) !== Number(row.done_seq);
}

/**
 * VACUUM's temporary copy holds the index's text; left to itself SQLite makes it in SQLITE_TMPDIR, else TMPDIR, else
 * /var/tmp, which every local user may write in. `PRAGMA temp_store_directory` is deprecated and process-wide, but it
 * is the one setting node:sqlite reaches, and core runs SQLite on one thread. Changing it drops the connection's
 * temporary tables, of which compaction's connection holds none.
 */
function vacuumIn(db: DatabaseSync, dir: string): void {
  const before = db.prepare("PRAGMA temp_store_directory").get()?.temp_store_directory;
  const point = (value: string): void => {
    db.exec(`PRAGMA temp_store_directory = '${value.replaceAll("'", "''")}'`);
  };
  point(dir);
  try {
    db.exec("VACUUM");
  } finally {
    point(typeof before === "string" ? before : "");
  }
}

/** VACUUM copies the live pages to a temporary file, then into the WAL before the old file shrinks: twice liveBytes. */
function lackOfRoom(
  derivedDir: string,
  liveBytes: number,
  reserveBytes: number,
): { directory: string; neededBytes: number; availableBytes: number } | null {
  const neededBytes = reserveBytes + 2 * liveBytes;
  const stats = statfsSync(derivedDir);
  const availableBytes = stats.bavail * stats.bsize;
  return availableBytes < neededBytes ? { directory: derivedDir, neededBytes, availableBytes } : null;
}
