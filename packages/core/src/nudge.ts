// Prompts the background service to run soon by touching the modification time of run/nudge.
// Opens no database and takes no maintenance lock; it only reports whether the prompt was left and
// triggers neither indexing nor maintenance.
import { lstatSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { lockLayout } from "./barrier.ts";
import { createPrivateFile, isErrno, makePrivateDir, requireLayout, storePaths } from "./db.ts";
import { StoreError } from "./errors.ts";
import { checkHome } from "./recovery.ts";

/** Options for nudgeStore. */
type NudgeStoreOptions = {
  /** Path of the data directory: the (absolute) result of resolveHome. Same rule as probeStore's home: a non-empty string without U+0000. */
  home: string;
  /** The current time in Unix milliseconds (fractions allowed). Must be a finite number >= 0. run/nudge's modification time is set to it. */
  nowMs: number;
};

/**
 * Path of `<home>/run/nudge`. The background service reads nudges from the same path (service's servicePaths);
 * this is the only place the file name is written.
 *
 * Parameter home: the data directory path. Pure computation: it does not touch the file system, does not check
 * that home is a data directory, and does not make relative paths absolute (a relative home gives a relative
 * path, relative to the process working directory).
 * Throws InvalidEvent when home is not a non-empty string or contains U+0000 (the same rule as nudgeStore and
 * probeStore). Even pure computation checks it, because an empty home would silently yield the
 * relative path `run/nudge` under the working directory.
 */
export function nudgePath(home: string): string {
  return join(checkHome({ home }), "run", "nudge");
}

/**
 * Prompts the background service to work sooner: when home is a data directory, sets the modification time of
 * `<home>/run/nudge` to nowMs.
 *
 * Steps, in order:
 * 1. Validate parameters: home by probeStore's rule, nowMs a finite number >= 0. Otherwise throws
 *    InvalidEvent having touched nothing.
 * 2. Check for a data directory, by the same rule as probeStore (requireLayout(paths, lockLayout(paths)):
 *    home, maintenance/ and store.lock all present with the right types; symlinks do not count).
 *    If not, returns false having created or changed nothing.
 * 3. Create `run/` if absent (0700, chmod after creation so umask does not apply); an existing one keeps its mode.
 * 4. Create `run/nudge` if absent (empty file, 0600, likewise chmod); an existing one is neither truncated nor
 *    re-moded.
 * 5. Set both access and modification time of run/nudge to nowMs and return true.
 *
 * Returns true when the nudge was left, false when home is not a data directory (including when it does not
 * exist). The result says nothing about whether the service is running: if it is not, the nudge stays, and the
 * service catches up on startup anyway.
 *
 * Throws:
 * - InvalidEvent (StoreError): home is invalid, or nowMs is not a finite number >= 0. nowMs must be checked
 *   first, because Node's utimesSync silently turns negatives into "now" and throws TypeError on NaN, by which
 *   time run/ and nudge would already exist. Invalid parameters always report InvalidEvent.
 * - File-system errors propagate unwrapped (not as StoreError), e.g. run occupied by a regular file (ENOTDIR
 *   when creating nudge) or missing permissions (EACCES). Other lstat errors during the layout check propagate
 *   likewise.
 *
 * Locks and transactions: opens no database, takes no lock (neither store.lock nor service.lock) and runs no
 * transaction, so it nudges and returns true immediately even while maintenance holds the data directory
 * exclusively.
 * No fsync: run/ holds rewritable runtime state; a nudge lost to power failure costs nothing, since the service
 * runs a pass on its own within 60 seconds.
 * Side effects are steps 3 to 5 only: it may create run/ and run/nudge and changes run/nudge's times. It does not
 * create derived/, clean temporary files or write logs.
 * Creating run/ concurrently with the service's ensureRunDirectory is safe: both treat EEXIST as already present.
 */
export function nudgeStore(options: NudgeStoreOptions): boolean {
  const home = checkHome(options);
  const nowMs = (options as { nowMs?: unknown }).nowMs;
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) {
    throw new StoreError("InvalidEvent", "nowMs must be a finite, non-negative number of milliseconds");
  }
  const paths = storePaths(home);
  try {
    requireLayout(paths, lockLayout(paths));
  } catch (error) {
    if (error instanceof StoreError && error.code === "NotAStore") return false;
    throw error;
  }
  const file = nudgePath(paths.home);
  try {
    makePrivateDir(dirname(file));
  } catch (error) {
    // Already present: whether or not it is a directory. If a regular file occupies it, creating nudge in the next
    // step fails with ENOTDIR, which propagates. It does not report NotAStore here (as db.ts's ensurePrivateDir
    // would): run/ is not part of the core store layout, and the data directory itself is fine.
    if (!isErrno(error, "EEXIST")) throw error;
  }
  createPrivateFile(file);
  const seconds = nowMs / 1000;
  utimesSync(file, seconds, seconds);
  return true;
}

/**
 * A fingerprint of what the store's writers last touched, for an interface deciding whether to read again: for each of
 * `truth/journal.db`, `truth/journal.db-wal`, `truth/sessions.db`, `truth/sessions.db-wal` and `run/nudge`, in that
 * order, its size and modification time in milliseconds (`<size>:<mtimeMs>`), or `-` when it is absent or cannot be
 * looked up, joined by `|`. Equal stamps mean none of them changed; a different stamp means something may have.
 *
 * Parameter home: the data directory path (resolveHome's result), checked as nudgeStore checks it.
 * Opens no database and takes no lock (neither store.lock nor service.lock): it only lstats five paths, so it answers
 * at once even while maintenance holds the store, and never blocks `index repair`. A home that is not a data
 * directory gives a stamp of dashes. Throws InvalidEvent for an invalid home; no other error (a failed lstat is `-`).
 * No side effects.
 */
export function storeStamp(home: string): string {
  const paths = storePaths(checkHome({ home }));
  const files = [
    paths.journal,
    `${paths.journal}-wal`,
    paths.keptSessions,
    `${paths.keptSessions}-wal`,
    join(paths.home, "run", "nudge"),
  ];
  return files
    .map((file) => {
      try {
        const stat = lstatSync(file);
        return `${stat.size}:${stat.mtimeMs}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}
