// The lock-free layout probe, cleanup of derived-store leftovers, and rebuilding the derived store under the
// exclusive barrier. Nothing here writes a phase marker: every step checks whether its result is already in place,
// so repeating an interrupted operation, or the next open, finishes it.
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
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
 * Deletes directories only (symlinks and regular files are left alone: removeDerived never moves those aside).
 * A directory already gone is not an error (rmSync's force). home is not synced: what is deleted is garbage, and
 * if a deletion is lost (power failure) the next run deletes it again with the same result.
 * Requires the maintenance barrier's shared or exclusive lock. The derived store is moved aside only inside the
 * barrier, so while a shared lock is held no maintainer is moving one, and any leftovers seen were left by a
 * maintainer that died.
 * Throws: file-system errors from reading or deleting directories propagate as is (a missing home returns []).
 */
export function removeDerivedLeftovers(home: string): string[] {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith(DERIVED_REMOVING_PREFIX)) continue;
    const path = join(home, name);
    if (lstatOrNull(path)?.isDirectory()) {
      rmSync(path, { recursive: true, force: true });
      removed.push(name);
    }
  }
  return removed;
}

/**
 * Deletes the derived store. Internal; called only inside the maintenance barrier. Three steps, each first
 * checking whether its result is already in place, so if a maintenance operation dies at any point, calling it
 * again from step 1 reaches the final state without relying on openStore to clean up:
 *
 * 1. If <home>/derived/ is a directory, rename it to <home>/derived.removing-<16 hex characters> and sync home;
 *    if absent, skip. Crash point derived.renamed follows this step (whether or not it was skipped: it marks the
 *    position between steps 1 and 2).
 * 2. If <home>/derived/ is absent, create an empty one (0700) and sync home; if present, skip. Crash point
 *    derived.recreated follows this step.
 * 3. Delete every derived.removing-* directory under home (removeDerivedLeftovers). Already gone is not an error.
 *
 * Why rename instead of deleting state.db, -wal and -shm one by one: dying midway through separate deletions can
 * leave a -wal without its main database, which a newly created state.db would then pair with, and a mismatched
 * database and log corrupt the database (per SQLite's documentation). One rename moves all three files together,
 * and the matched pair is deleted with the directory. Step 1 uses a fresh random name so it never collides with
 * one a previous crash left undeleted.
 *
 * Parameter paths: the data directory paths (MaintenanceContext.paths).
 * On return derived/ is an empty directory and no derived.removing-* remains. The next openStore creates an empty
 * state.db, and the first state read rebuilds it in full.
 * Throws NotAStore when derived is a file or symlink rather than a directory (wrong layout; left untouched);
 * file-system errors propagate as is.
 * Requires the exclusive lock (inside withMaintenance's fn), so no other process has state.db open; otherwise
 * they would write into a file no longer in the directory (which is also why openStore does not delete it
 * directly).
 */
function removeDerived(paths: StorePaths): void {
  // Step 1.
  const stats = lstatOrNull(paths.derived);
  if (stats?.isDirectory()) {
    const aside = join(paths.home, `${DERIVED_REMOVING_PREFIX}${randomBytes(8).toString("hex")}`);
    // On Windows a virus scanner or the search indexer may hold a file in derived/ for an instant: retried there.
    renameOver(paths.derived, aside);
    fsyncDir(paths.home);
  }
  crashPoint("derived.renamed");
  // Step 2. ensurePrivateDir creates it as 0700 if absent and reports NotAStore if a file occupies it.
  if (ensurePrivateDir(paths.derived)) fsyncDir(paths.home);
  crashPoint("derived.recreated");
  // Step 3.
  removeDerivedLeftovers(paths.home);
}

/** Options for rebuildDerived. */
type RebuildDerivedOptions = { home: string };

/**
 * Repairs a broken derived file: deletes the derived store inside the maintenance barrier; the next state read
 * rebuilds state.db, the next index sync index.db and the next session sync derived/sessions.db. The CLI's
 * `agent-whisker index repair` calls it and then runs those three.
 *
 * Runs through withMaintenance: creates a request file, waits for the exclusive lock (30-second deadline), opens
 * truth/journal.db when it is there, without the integrity check, so that its version gate refuses a journal this code
 * cannot open before derived/ is touched, then calls removeDerived.
 * Writes no phase marker: if it dies at any point, what remains is either derived/ still in place, or a moved-aside
 * derived.removing-* plus (possibly) a new empty derived/, both of which openStore's cleanup on open handles by
 * deleting the leftovers and creating derived/.
 *
 * Does not check whether a derived file is actually broken: deleting and rebuilding a healthy derived store gives
 * the same result at the cost of one replay and full index builds.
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
 * Side effects: the derived store is replaced by an empty derived/; a request file under maintenance/ (deleted
 * at the end).
 */
export function rebuildDerived(options: RebuildDerivedOptions): void {
  const home = checkHome(options);
  withMaintenance(home, (ctx) => {
    if (lstatOrNull(ctx.paths.journal)?.isFile() === true) openJournalDb(ctx.paths.journal, { check: false }).close();
    removeDerived(ctx.paths);
  });
}
