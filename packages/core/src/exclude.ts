// The ingest exclusion marker: a directory holding an entry named .agent-whisker-exclude is kept out of the library
// with everything below it. The rule lives only here. Only the entry's existence counts (lstat, so a dangling symlink
// counts too); its content is never read.

import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isErrno } from "./db.ts";
import { StoreError } from "./errors.ts";

const EXCLUDE_MARKER = ".agent-whisker-exclude";

/** Injectable so a caller can observe which paths are looked up, resolved, statted or listed, and in which order. */
export type PathFs = {
  lstatSync: typeof lstatSync;
  readdirSync: typeof readdirSync;
  realpathSync: typeof realpathSync;
  statSync: typeof statSync;
};

export const NODE_FS: PathFs = Object.freeze({ lstatSync, readdirSync, realpathSync, statSync });

/** Throws on EACCES, ELOOP and the like: an exclusion that cannot be checked must not be taken as absent. */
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
 * Walks path as given and then its real path: the first catches a file reached through a symlink inside a marked
 * directory, the second a marked directory reached through a symlinked parent. The walk as given comes before anything
 * is resolved or statted, so a path below a marked directory is refused on marker lookups alone. A missing path not
 * below a marker throws ENOENT.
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
 * Outermost first, so nothing inside any directory is looked up before the directory is cleared. at itself is statted
 * only when its marker path is too long to look up (ENAMETOOLONG): a file close to the path-length limit is not refused
 * for a marker path that could not exist.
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

function markedAncestor(from: string, fs: PathFs): string | null {
  const dirs = [from];
  for (let dir = from; dirname(dir) !== dir; dir = dirname(dir)) dirs.unshift(dirname(dir));
  return dirs.find((dir) => holdsExcludeMarker(dir, fs)) ?? null;
}
