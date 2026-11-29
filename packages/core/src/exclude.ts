// The ingest exclusion marker: a directory that holds an entry named .agent-whisker-exclude is kept out of the library,
// with everything below it. The rule lives only here: the CLI's directory walk asks holdsExcludeMarker before it
// enters a directory, and checkNotExcluded refuses a path below a marked directory, both in the CLI for each argument
// and in store.ingestFile, the one function through which a file's content enters the store.
// Only the entry's existence counts (lstat, so a dangling symlink counts too); its content is never read.

import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isErrno } from "./db.ts";
import { StoreError } from "./errors.ts";

/** The name of the entry that marks a directory as excluded from ingest: `.agent-whisker-exclude`. */
const EXCLUDE_MARKER = ".agent-whisker-exclude";

/**
 * The node:fs functions the exclusion check and source marks (sources.ts) call, each used as node:fs defines it, so
 * that a caller can observe which paths are looked up, resolved, statted or listed, and in which order.
 */
export type PathFs = {
  lstatSync: typeof lstatSync;
  readdirSync: typeof readdirSync;
  realpathSync: typeof realpathSync;
  statSync: typeof statSync;
};

/** node:fs itself, the PathFs every caller gets unless it passes another. */
export const NODE_FS: PathFs = Object.freeze({ lstatSync, readdirSync, realpathSync, statSync });

/**
 * Whether dir directly holds an entry named EXCLUDE_MARKER, of any kind (file, directory, symlink, dangling or not).
 * dir is a directory path; a path that is not a directory holds no marker (false).
 * Throws the file-system error of the lstat when it is not ENOENT or ENOTDIR (EACCES, ELOOP, ...): an exclusion that
 * cannot be checked must not be taken as absent. fs is node:fs unless a caller observes the lookup. No side effects;
 * reads nothing but the entry's metadata.
 */
export function holdsExcludeMarker(dir: string, fs: PathFs = NODE_FS): boolean {
  try {
    fs.lstatSync(join(dir, EXCLUDE_MARKER));
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return false;
    throw error;
  }
}

/**
 * Refuses path when it is a marked directory or lies anywhere below one. The walk is markedOn, along path as given
 * (made absolute against the process's current directory) and, when it differs, along its real path
 * (realpathSync.native): the first catches a path that reaches its file through a symlink inside a marked directory,
 * the second one that reaches a marked directory through a symlinked parent, so naming a path directly never gets
 * around a marker. The walk along path as given comes before anything is resolved or statted on path, so a path below
 * a marked directory is refused on marker lookups alone; path is then resolved, and its real path walked.
 * Throws StoreError Excluded, naming the outermost marked directory on the walk that found one, when one is found.
 * File-system errors propagate as is:
 * ENOENT when path does not exist (its real path cannot be resolved; a missing path below a marked directory is
 * Excluded), and any error holdsExcludeMarker throws.
 * fs is node:fs unless a caller observes the calls. No side effects; takes no lock.
 */
export function checkNotExcluded(path: string, fs: PathFs = NODE_FS): void {
  const given = resolve(path);
  let marked = markedOn(given, fs);
  if (marked === null) {
    const real = fs.realpathSync.native(given);
    if (real !== given) marked = markedOn(real, fs);
  }
  if (marked === null) return;
  throw new StoreError(
    "Excluded",
    `${marked} holds ${EXCLUDE_MARKER}, which keeps it and everything below it out of the library`,
  );
}

/**
 * The marked directory on the absolute path at, or null when none holds the marker: the file-system root and each
 * directory below it down to at's parent, outermost first, stopping at the first marked one (which is named), then at
 * itself. So nothing inside a marked directory is looked up but its own marker, and nothing inside any directory is
 * looked up before the directory is cleared. at itself is not statted: looking for a marker in a file fails with
 * ENOTDIR, and in a missing path with ENOENT, which is no marker. Only when at's marker path is too long to look up
 * (ENAMETOOLONG) is at statted, its ancestors cleared by then: a file has no marker, and for a directory the error
 * stands, so a file close to the path-length limit is not refused for a marker path that could not exist.
 */
function markedOn(at: string, fs: PathFs): string | null {
  const parent = dirname(at);
  const above = parent === at ? null : markedAncestor(parent, fs);
  if (above !== null) return above;
  try {
    return holdsExcludeMarker(at, fs) ? at : null;
  } catch (error) {
    if (isErrno(error, "ENAMETOOLONG") && !fs.statSync(at).isDirectory()) return null;
    throw error;
  }
}

/**
 * The outermost of the absolute directory path `from` and its ancestors that holds the marker, or null when none does:
 * the walk starts at the file-system root and stops at the first marked directory.
 */
function markedAncestor(from: string, fs: PathFs): string | null {
  const dirs = [from];
  for (let dir = from; dirname(dir) !== dir; dir = dirname(dir)) dirs.unshift(dirname(dir));
  return dirs.find((dir) => holdsExcludeMarker(dir, fs)) ?? null;
}
