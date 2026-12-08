// Prompts the background service to run soon by touching run/nudge. Opens no database and takes no lock, so it
// works even while maintenance holds the store.
import { lstatSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { lockLayout } from "./barrier.ts";
import { createPrivateFile, isErrno, makePrivateDir, requireLayout, storePaths } from "./db.ts";
import { StoreError } from "./errors.ts";
import { checkHome } from "./recovery.ts";

type NudgeStoreOptions = {
  home: string;
  nowMs: number;
};

/**
 * The only place the nudge file name is written; the service reads the same path.
 * Checks home even though it touches no file: an empty home would silently yield `run/nudge` under the working
 * directory.
 */
export function nudgePath(home: string): string {
  return join(checkHome({ home }), "run", "nudge");
}

/**
 * Sets run/nudge's times to nowMs when home is a data directory; false (touching nothing) when it is not. True says
 * nothing about whether the service runs: a nudge left while it is down is picked up on startup anyway.
 *
 * nowMs is checked before anything is created: Node's utimesSync silently turns negatives into "now" and throws
 * TypeError on NaN, by which time run/ and nudge would already exist. File-system errors propagate unwrapped.
 * No fsync: a nudge lost to power failure costs nothing, since the service runs a pass on its own within 60 seconds.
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
    // A regular file occupying run/ makes the next step fail with ENOTDIR. Not NotAStore (as ensurePrivateDir would
    // say): run/ is not part of the store layout. The service creates run/ concurrently and also accepts EEXIST.
    if (!isErrno(error, "EEXIST")) throw error;
  }
  createPrivateFile(file);
  const seconds = nowMs / 1000;
  utimesSync(file, seconds, seconds);
  return true;
}

/**
 * A fingerprint of what the store's writers last touched, for an interface deciding whether to read again. Equal
 * stamps mean nothing changed; a different stamp means something may have. Takes no lock, so it answers at once
 * even while maintenance holds the store and never blocks `index repair`.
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
