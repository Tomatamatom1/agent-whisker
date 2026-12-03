// Compacts the two derived search indexes, derived/index.db and derived/sessions.db, with VACUUM when enough of a
// file is free pages. Nothing else is ever compacted: truth/ is the record that cannot be rebuilt, and compacting
// state.db would be a change of its own.
// VACUUM holds the database's write lock for as long as it copies, so once its connection is open it does not wait
// for a lock itself. The session index never starts on more live data than it can copy inside the time other
// connections wait for that lock; the document index has no such ceiling, only the disk-space rule.
// The trigger, the ceiling and the disk-space rule are COMPACT_LIMITS below, each with its reason.
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CallContext } from "./context.ts";
import { BUSY_TIMEOUT_MS, derivedDbError, lstatOrNull, SQLITE_BUSY, sqliteErrcode, withRepairHint } from "./db.ts";
import { StoreError } from "./errors.ts";

/** The derived databases compaction may touch: the document index and the session index. */
export type CompactFile = "index.db" | "sessions.db";

/**
 * When compaction is worth it and safe. minFreeBytes and minFreeRatio: free pages must reach both. maxLiveBytes: the
 * most live data VACUUM may copy while it holds the write lock. reserveBytes: disk space the volume of derived/, where
 * VACUUM writes, must keep beyond its copies. Production uses limits by file; tests pass other values through
 * storeCompactDerived.
 */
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
 * Outcome of one attempt. bytes and freeBytes are the logical file size and its free pages before.
 * - absent: no such database yet; nothing was opened.
 * - busy: another connection held a lock compaction needed, or (index.db) a sync had registered but not finished.
 * - not-needed: free pages are below the thresholds. too-large: live data is above maxLiveBytes.
 * - low-disk: directory's volume has availableBytes free, less than neededBytes (the copies plus the reserve).
 * - compacted: VACUUM committed; afterBytes is the database file's size on disk after it, which stays the old size
 *   while a reader still holds the old snapshot (once it is released, the automatic checkpoint of a later commit, or
 *   the last connection to close, copies the rest back). durationMs covers VACUUM and the checkpoints.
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
 * store.compactDerived(file): VACUUM derived/index.db or derived/sessions.db when its free pages reach both thresholds,
 * its live data is within maxLiveBytes, the disk has room, and no other connection is writing it.
 *
 * Works on the handle's own connection, opened like any index call (openIndexDb/openSessionsDb check identity and WAL
 * mode); a missing file returns absent before anything is opened, so nothing is ever created. A connection the handle
 * has not opened yet is opened first with the usual busy timeout, so that open can wait for a lock up to
 * BUSY_TIMEOUT_MS (Busy from it is the busy outcome). After that the connection's busy timeout is 0 for the duration
 * and restored after: compaction does not wait for a lock, and any SQLITE_BUSY, in any step, is the busy outcome.
 * After VACUUM a PASSIVE checkpoint copies the new pages back without the write lock; only when it copied everything
 * does a TRUNCATE checkpoint empty the log, which then holds the write lock only briefly. Both name the main database,
 * so they never checkpoint a database attached to the connection.
 *
 * Expects StoreHandle.run: the maintenance barrier's shared lock keeps maintenance from moving the file, and no
 * transaction is open on the handle's connections. In WAL mode readers keep their snapshot throughout; writers in
 * other processes wait for VACUUM to commit: for the session index at most about as long as maxLiveBytes allows, for
 * the document index (maxLiveBytes Infinity) as long as copying its live data takes.
 * Throws InvalidArgument for any other file. Corrupt or StoreTooNew from opening an unusable database, Corrupt for
 * damage found while compacting (either Corrupt names the repair command), StorageFailed for a full disk or an I/O
 * error (derivedDbError); other SQLite errors and disk-space check errors propagate unchanged. VACUUM is one
 * transaction, so a failure leaves the database as it was.
 * Side effects: rewrites the database and its WAL; VACUUM writes a temporary copy into derived/ (vacuumIn) and removes
 * it. Never touches truth/, state.db or any other file. limits defaults to the production limits.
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

/** SQLITE_BUSY from a statement, or the Busy an opener maps it to. */
function busy(error: unknown): boolean {
  return sqliteErrcode(error) === SQLITE_BUSY || (error instanceof StoreError && error.code === "Busy");
}

/**
 * Whether index.db's sync row shows a sync that registered (high) but has not finished (done): another process is in
 * the middle of a catch-up or rebuild that would wait behind VACUUM and refill the pages. A missing row counts too.
 */
function syncInFlight(db: DatabaseSync): boolean {
  const row = db.prepare("SELECT high_seq, done_seq FROM sync").get();
  return row === undefined || Number(row.high_seq) !== Number(row.done_seq);
}

/**
 * VACUUM with SQLite's temporary directory pointed at dir, the database's own folder (derived/, 0700 inside the data
 * directory), and set back after. VACUUM builds its copy of the live pages, which hold the index's text, in a
 * temporary file that SQLite unlinks once open; left to itself it makes that file in SQLITE_TMPDIR, else TMPDIR, else
 * /var/tmp, which every local user may write in, and a process may run with neither variable set. `PRAGMA
 * temp_store_directory` is deprecated and process-wide, but it is the one setting node:sqlite reaches, and core runs
 * SQLite on one thread, so no other temporary file is made while it points at dir. Changing it drops the connection's
 * temporary tables, which compaction's connection holds none of between calls.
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

/**
 * VACUUM builds a copy of the live pages in derived/ (vacuumIn), then writes that copy into the write-ahead log beside
 * the database before the old file shrinks: twice liveBytes on derived/'s volume, which must keep reserveBytes free
 * besides. Return the shortfall, or null.
 */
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
