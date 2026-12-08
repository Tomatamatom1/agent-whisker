// The lock-free layout probe, cleanup of derived-store leftovers, and rebuilding the derived store under the
// exclusive barrier. Nothing here writes a phase marker: every step checks whether its result is already in place,
// so repeating an interrupted operation, or the next open, finishes it.
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { renameOver } from "./atomic-file.ts";
import { lockLayout, withMaintenance } from "./barrier.ts";
import { crashPoint } from "./crashpoints.ts";
import {
  ensurePrivateDir,
  fsyncDir,
  isErrno,
  lstatOrNull,
  openJournalDb,
  requireLayout,
  type StorePaths,
  storePaths,
} from "./db.ts";
import { StoreError } from "./errors.ts";
import { readIdentity, VECTORS_SCHEMA } from "./schema.ts";
import { KERNEL_MAX_DIMS } from "./vector-kernel.ts";

/** Directory-name prefix for a derived store moved aside: `<home>/derived.removing-<16 hex characters>`. */
const DERIVED_REMOVING_PREFIX = "derived.removing-";

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

/** Options for probeStore. */
type ProbeStoreOptions = { home: string };

/**
 * Checks, without opening a database or taking a lock, that home has the layout a store has before its lock:
 * home and maintenance/ are directories and store.lock is a regular file (lstat only: symbolic links do not count).
 * For callers that cannot wait for a lock, such as the pi extension at session start (waiting there would block
 * pi's event loop), and for status and doctor before they open the store.
 *
 * It does not see whether truth/ is complete (openStore checks that under the shared lock), whether a database is
 * damaged, or its version: only openStore knows those, so a store that passes may still fail to open.
 *
 * Parameter options.home: the data directory path, a non-empty string without U+0000.
 * Throws InvalidEvent (invalid home); NotAStore (incomplete layout, including a missing home), with details.missing
 * naming the first missing entry relative to home ("." for home itself); other lstat errors propagate as is (e.g.
 * permission denied).
 * No side effects: creates nothing and does not delete stale request files.
 */
export function probeStore(options: ProbeStoreOptions): void {
  const paths = storePaths(checkHome(options));
  requireLayout(paths, lockLayout(paths));
}

/** home in an options object: a non-empty string without U+0000. Throws InvalidEvent (same rule as store.ts's checkHome). */
export function checkHome(options: unknown): string {
  if (typeof options !== "object" || options === null) {
    throw new StoreError("InvalidEvent", "options must be an object with home");
  }
  const home = (options as { home?: unknown }).home;
  if (typeof home !== "string" || home === "" || home.includes("\u0000")) {
    throw new StoreError("InvalidEvent", "home must be a non-empty path");
  }
  return home;
}

// ---------------------------------------------------------------------------
// Derived store
// ---------------------------------------------------------------------------

/**
 * Deletes directories under home whose names start with derived.removing- (step 3 of removeDerived, and
 * openStore's cleanup on open). Returns the deleted directory names.
 *
 * With options.keepVectors, while home/derived/ holds no vectors.db, a directory that holds a vectors.db regular file
 * is kept, with that file and its -wal, -shm and -journal, and only the rest of what it holds is deleted: it is a
 * derived/ a default repair moved aside and died before bringing the vectors back (removeDerived's steps 1 and 2),
 * and that repair, run again, finds them there (rescueVectors). Once derived/ holds a vectors.db again, or without
 * keepVectors (removeDerived's step 3), every such directory goes. openStore passes it: an ordinary open, as MCP, a
 * search or the service make once the dead repair's request is stale, must not lose the vectors the retry would keep.
 *
 * Deletes directories only (symlinks and regular files are left alone: removeDerived never moves those aside).
 * A directory already gone is not an error (rmSync's force). home is not synced: what is deleted is garbage, and
 * if a deletion is lost (power failure) the next run deletes it again with the same result.
 * Requires the maintenance barrier's shared or exclusive lock. The derived store is moved aside only inside the
 * barrier, so while a shared lock is held no maintainer is moving one, and any leftovers seen were left by a
 * maintainer that died; no process has a file of them open.
 * Throws: file-system errors from reading or deleting directories propagate as is (a missing home returns []).
 */
export function removeDerivedLeftovers(home: string, options: { keepVectors?: boolean } = {}): string[] {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  const keepVectors = options.keepVectors === true && lstatOrNull(join(home, "derived", VECTORS_SCHEMA.file)) === null;
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith(DERIVED_REMOVING_PREFIX)) continue;
    const path = join(home, name);
    if (!lstatOrNull(path)?.isDirectory()) continue;
    if (keepVectors && lstatOrNull(join(path, VECTORS_SCHEMA.file))?.isFile() === true) {
      for (const entry of readdirSync(path)) {
        if (!isVectorsFile(entry)) rmSync(join(path, entry), { recursive: true, force: true });
      }
      continue;
    }
    rmSync(path, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/** Whether name is vectors.db or one of SQLite's files beside it (-wal, -shm, -journal). Pure. */
function isVectorsFile(name: string): boolean {
  return name === VECTORS_SCHEMA.file || ["-wal", "-shm", "-journal"].some((end) => name === VECTORS_SCHEMA.file + end);
}

/**
 * Deletes the derived store, keeping a healthy derived/vectors.db unless dropVectors. Internal; called only inside
 * the maintenance barrier. Three steps, each first checking whether its result is already in place, so if a
 * maintenance operation dies at any point, calling it again from step 1 reaches the final state without relying on
 * openStore to clean up:
 *
 * 1. If <home>/derived/ is a directory, rename it to <home>/derived.removing-<16 hex characters> and sync home;
 *    if absent, skip. Crash point derived.renamed follows this step (whether or not it was skipped: it marks the
 *    position between steps 1 and 2).
 * 2. If <home>/derived/ is absent, create an empty one (0700) and sync home; if present, skip. Crash point
 *    derived.recreated follows this step. Then, unless dropVectors, a healthy vectors.db comes back into the new
 *    derived/ (rescueVectors): the one of the directory moved aside in step 1, or else, newest first, one that an
 *    earlier removal killed after its step 1 left in its own derived.removing-* (with no derived/ yet, or an empty one,
 *    which this step 1 then moved aside); otherwise they stay aside.
 * 3. Delete every derived.removing-* directory under home (removeDerivedLeftovers). Already gone is not an error.
 *
 * Why rename instead of deleting state.db, -wal and -shm one by one: dying midway through separate deletions can
 * leave a -wal without its main database, which a newly created state.db would then pair with, and a mismatched
 * database and log corrupt the database (per SQLite's documentation). One rename moves all three files together,
 * and the matched pair is deleted with the directory. Step 1 uses a fresh random name so it never collides with
 * one a previous crash left undeleted. The vectors come back as their main file alone, after its log was folded
 * into it, so no -wal is ever paired with another file. Dying before they come back leaves them aside, where calling
 * this again finds them; an openStore in between deletes the rest of that directory but keeps them while derived/
 * holds no vectors.db (removeDerivedLeftovers' keepVectors). Dying after leaves the aside directory for openStore's
 * cleanup.
 *
 * Parameter paths: the data directory paths (MaintenanceContext.paths); dropVectors: true to let vectors.db go with
 * the rest.
 * On return derived/ is an empty directory, or holds only a healthy vectors.db, and no derived.removing-* remains.
 * The next openStore creates an empty state.db, and the first state read rebuilds it in full.
 * Throws NotAStore when derived is a file or symlink rather than a directory (wrong layout; left untouched);
 * file-system errors propagate as is.
 * Requires the exclusive lock (inside withMaintenance's fn), so no other process has state.db open; otherwise
 * they would write into a file no longer in the directory (which is also why openStore does not delete it
 * directly).
 */
function removeDerived(paths: StorePaths, dropVectors = false): void {
  // Step 1.
  const stats = lstatOrNull(paths.derived);
  let aside: string | null = null;
  if (stats?.isDirectory()) {
    aside = join(paths.home, `${DERIVED_REMOVING_PREFIX}${randomBytes(8).toString("hex")}`);
    // On Windows a virus scanner or the search indexer may hold a file in derived/ for an instant: retried there.
    renameOver(paths.derived, aside);
    fsyncDir(paths.home);
  }
  crashPoint("derived.renamed");
  // Step 2. ensurePrivateDir creates it as 0700 if absent and reports NotAStore if a file occupies it.
  if (ensurePrivateDir(paths.derived)) fsyncDir(paths.home);
  crashPoint("derived.recreated");
  if (!dropVectors) rescueVectors(paths, aside);
  // Step 3.
  removeDerivedLeftovers(paths.home);
}

/**
 * Bring a healthy vectors.db back into paths.derived, the new derived/ of removeDerived's step 2: from aside (the
 * derived/ its step 1 moved aside, null when there was none), then from each other derived.removing-* directory under
 * home, the most recently changed first, stopping at the first that keepVectors brings back. The others come from a
 * removal killed after its step 1: its derived/ with the healthy vectors.db is there, and a retry's step 1 found no
 * derived/, or moved an empty one aside. Whatever is not brought back stays aside for step 3. Errors reading home or
 * a directory's status propagate (a missing home gives aside alone).
 */
function rescueVectors(paths: StorePaths, aside: string | null): void {
  let names: string[];
  try {
    names = readdirSync(paths.home);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
    names = [];
  }
  const others = names
    .filter((name) => name.startsWith(DERIVED_REMOVING_PREFIX))
    .map((name) => join(paths.home, name))
    .filter((path) => path !== aside)
    .flatMap((path) => {
      const stats = lstatOrNull(path);
      return stats?.isDirectory() === true ? [{ path, changedMs: stats.mtimeMs }] : [];
    })
    .sort((a, b) => b.changedMs - a.changedMs)
    .map(({ path }) => path);
  for (const dir of aside === null ? others : [aside, ...others]) {
    if (keepVectors(dir, paths.derived)) return;
  }
}

/**
 * Bring the vectors.db of aside (a derived/ moved aside) into derived when it is healthy (healthyVectors), its log
 * folded into the main file first, which alone is moved, and derived synced: true once it is there; else leave it
 * aside, where step 3 deletes it, and give false. A regular file only: a symlink, a directory or nothing there is left
 * as it is. A file that cannot be read, checked or moved stays aside too, since the vectors can always be made again;
 * only a failure to sync derived after the move propagates.
 */
function keepVectors(aside: string, derived: string): boolean {
  const from = join(aside, VECTORS_SCHEMA.file);
  if (lstatOrNull(from)?.isFile() !== true) return false;
  try {
    if (!healthyVectors(from)) return false;
    renameOver(from, join(derived, VECTORS_SCHEMA.file));
  } catch {
    // Deliberately ignored: a vectors.db that cannot be checked or moved goes with the rest of derived/.
    return false;
  }
  fsyncDir(derived);
  return true;
}

/**
 * Whether the vectors.db at path is one this code reads as it stands, with its log folded into the main file: the
 * identity of VECTORS_SCHEMA (its application id and exactly its user_version, so neither an older file nor a newer
 * one), meta and doc_vectors present, PRAGMA quick_check ok, meta's dims, when present, a whole number from 1 to
 * KERNEL_MAX_DIMS, and every row either failed without vectors or embedded with chunks whole rows of the width dims
 * pads to plus a float32 inverse norm each (an embedded row needs dims and model in meta). Then
 * wal_checkpoint(TRUNCATE) must leave nothing behind (busy 0). Opens one read-write connection, closed on return;
 * SQLite's errors propagate (a file that is no database, damage), for the caller to treat as unhealthy.
 */
function healthyVectors(path: string): boolean {
  const db = new DatabaseSync(path);
  try {
    const identity = readIdentity(db);
    if (identity.applicationId !== VECTORS_SCHEMA.applicationId || identity.userVersion !== VECTORS_SCHEMA.userVersion)
      return false;
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
        .all()
        .map((row) => String(row.name)),
    );
    if (!VECTORS_SCHEMA.tables.every((table) => tables.has(table))) return false;
    const checked = db.prepare("PRAGMA quick_check").all();
    if (checked.length !== 1 || checked[0]?.quick_check !== "ok") return false;
    const meta = new Map(
      db
        .prepare("SELECT key, value FROM meta")
        .all()
        .map((row) => [String(row.key), String(row.value)]),
    );
    const dims = meta.get("dims");
    if (dims !== undefined && !(/^[1-9][0-9]{0,3}$/.test(dims) && Number(dims) <= KERNEL_MAX_DIMS)) return false;
    // The bytes of one chunk: its signed bytes, padded to a multiple of 16, and its inverse norm.
    const width = dims === undefined || !meta.has("model") ? null : Math.ceil(Number(dims) / 16) * 16 + 4;
    const wrong = db
      .prepare(
        `SELECT count(*) AS n FROM doc_vectors WHERE NOT coalesce(
           (status = 'failed' AND vectors IS NULL)
           OR (status = 'embedded' AND ? IS NOT NULL AND typeof(chunks) = 'integer' AND chunks >= 0
               AND typeof(vectors) = 'blob' AND length(vectors) = chunks * ?), 0)`,
      )
      .get(width, width);
    if (Number(wrong?.n) !== 0) return false;
    const folded = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    return Number(folded?.busy) === 0;
  } finally {
    db.close();
  }
}

/**
 * Options for rebuildDerived: home, and dropVectors true to delete derived/vectors.db with the rest of derived/ even
 * when it is healthy (left out: a healthy one is kept).
 */
type RebuildDerivedOptions = { home: string; dropVectors?: boolean };

/**
 * Repairs a broken derived file: deletes the derived store inside the maintenance barrier, keeping a healthy
 * derived/vectors.db unless options.dropVectors; the next state read rebuilds state.db, the next index sync index.db
 * and the next session sync derived/sessions.db. The CLI's `agent-whisker index repair` calls it and then runs those
 * three, and with the semantic stage configured the vector sync, which a kept vectors.db spares every document whose
 * vectors still match the rebuilt index.
 *
 * Runs through withMaintenance: creates a request file, waits for the exclusive lock (30-second deadline), opens
 * truth/journal.db when it is there, without the integrity check, so that its version gate refuses a journal this code
 * cannot open before derived/ is touched, then calls removeDerived.
 * Writes no phase marker: if it dies at any point, what remains is either derived/ still in place, or a moved-aside
 * derived.removing-* plus (possibly) a new derived/, empty or holding the kept vectors.db, both of which openStore's
 * cleanup on open handles by deleting the leftovers and creating derived/. Called again before any open, without
 * dropVectors, it keeps the healthy vectors.db the killed call had moved aside (removeDerived's rescueVectors).
 *
 * Does not check whether state.db, index.db or sessions.db is actually broken: deleting and rebuilding a healthy
 * derived store gives the same result at the cost of one replay and full index builds. vectors.db is checked, since
 * only an embedding endpoint makes it again, and slowly: one of another identity or version, damaged, or holding a
 * row whose vectors are not of the length meta's dims gives goes with the rest (healthyVectors).
 *
 * Throws:
 * - InvalidEvent: home is not a non-empty string.
 * - NotAStore: home is not a data directory, journal.db is of a format this code does not open (openJournalDb), or a
 *   file occupies derived.
 * - Corrupt: journal.db is damaged or has no meta.journal_id (openJournalDb).
 * - StorageFailed: journal.db or a directory of the store cannot be opened, read or written (openJournalDb).
 * - StoreTooNew: store.lock's version is newer than the code.
 * - BarrierTimeout: the exclusive lock was not obtained within 30 seconds (some handle never gave way).
 * Requires that the calling process holds no handle on this data directory, or it would wait for its own shared
 * lock until the timeout.
 * Side effects: the derived store is replaced by an empty derived/, or one holding only the kept vectors.db; a request
 * file under maintenance/ (deleted at the end).
 */
export function rebuildDerived(options: RebuildDerivedOptions): void {
  const home = checkHome(options);
  withMaintenance(home, (ctx) => {
    if (lstatOrNull(ctx.paths.journal)?.isFile() === true) openJournalDb(ctx.paths.journal, { check: false }).close();
    removeDerived(ctx.paths, options.dropVectors === true);
  });
}
