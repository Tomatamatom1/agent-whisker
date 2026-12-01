// Write a whole file atomically outside the store: the launcher, install's files in other programs' folders, the file
// key store and the service's run/ files. A reader sees the old file or the whole new one, never a part.
// The temporary file lies beside its target (a rename is atomic only within one file system) under one name pattern,
// so a caller that clears what an interrupted write left can tell it from a person's file.
import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, linkSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fsyncDir, isErrno, removeQuietly, sleepSync } from "./db.ts";

const WINDOWS = process.platform === "win32";

/** The tag in every temporary file's name: `.<file name>.agent-whisker-<12 hex characters>.tmp`. */
const TEMP_TAG = "agent-whisker";

const TEMP_NAME = new RegExp(`^\\.(.+)\\.${TEMP_TAG}-[0-9a-f]{12}\\.tmp$`);

/** How writeFileAtomic creates the file and takes its place. */
type AtomicWriteOptions = {
  /** Permission bits of the new file (at most 0o7777), given to open when it creates the temporary file. */
  mode: number;
  /**
   * true: the process umask narrows mode, as it narrows any file open creates. Omitted or false: the file has exactly
   * mode, set on the new descriptor before a byte is written (so the file is never wider than mode); not on Windows,
   * where Node keeps no permission bits.
   */
  umask?: boolean;
  /**
   * "replace" (the default): renamed over whatever is at path, a reader holding it on Windows waited out (renameOver).
   * "new": linked to path, which fails with EEXIST when anything is there, so nothing is ever replaced.
   */
  place?: "replace" | "new";
  /** Runs on the new temporary file while it is still empty and open, before a byte is written (temp is its path). */
  beforeWrite?: (temp: string) => void;
  /**
   * Runs once the temporary file is whole, synced and closed, right before it is put in place (temp is its path); a
   * caller checks there that path still holds what it read. A throw abandons the write: path is untouched.
   */
  beforePlace?: (temp: string) => void;
};

/**
 * Write bytes (a string as UTF-8) to path through a temporary file in path's directory: create it exclusively with
 * options.mode, write it whole, sync it, close it, put it in place (options.place), then sync the directory (fsyncDir:
 * not on Windows). path's directory must exist; nothing else is created.
 * Throws the file-system error unchanged (EEXIST from "new" when path exists), or what a hook throws. An error before
 * the file is in place removes the temporary file and leaves path as it was; only process death leaves the temporary
 * file, which atomicTempTarget recognises. Once the file is in place, a failure to remove the temporary name ("new")
 * or to open or sync the directory is still thrown. No error carries the bytes. Takes no lock.
 */
export function writeFileAtomic(path: string, bytes: string | Uint8Array, options: AtomicWriteOptions): void {
  const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes;
  const dir = dirname(path);
  const temp = join(dir, `.${basename(path)}.${TEMP_TAG}-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", options.mode);
  try {
    try {
      if (options.umask !== true && !WINDOWS) fchmodSync(fd, options.mode);
      options.beforeWrite?.(temp);
      writeAll(fd, data, temp);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    options.beforePlace?.(temp);
    if (options.place === "new") linkSync(temp, path);
    else renameOver(temp, path);
  } catch (error) {
    removeQuietly(temp);
    throw error;
  }
  if (options.place === "new") unlinkSync(temp);
  fsyncDir(dir);
}

/**
 * The name of the file a temporary file of writeFileAtomic named name (a directory entry, without a directory) was
 * written for, or null when name is no such temporary file's. Pure.
 */
export function atomicTempTarget(name: string): string | null {
  return TEMP_NAME.exec(name)?.[1] ?? null;
}

/** Write every byte of data to fd; temp names the file in the error a write that makes no progress throws. */
function writeAll(fd: number, data: Uint8Array, temp: string): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = writeSync(fd, data, offset, data.byteLength - offset);
    // A write to a regular file writes at least one byte or throws; stop on no progress rather than loop for ever.
    if (written <= 0) throw new Error(`writing ${temp} made no progress`);
    offset += written;
  }
}

/** How often, and how far apart, a rename onto a held file is tried on Windows: 50 times 20 ms, one second in all. */
const HELD_TRIES = 50;
const HELD_PAUSE_MS = 20;

/**
 * Rename from over to. On Windows a rename onto a file another process has open (or of a folder holding one, as
 * recovery.ts moves derived/ aside) fails with EPERM, EACCES or EBUSY until that process closes it, and a reader
 * (status or doctor reading service.json, a virus scanner, the search indexer) holds it for an instant: there
 * the rename is tried HELD_TRIES times, HELD_PAUSE_MS apart, and the last error is thrown. Any other error, and every
 * error on another platform, is thrown at the first try. options: platform, default process.platform (the file system
 * node:fs writes to, not a Host's claim); rename and pause, default renameSync and a blocking wait (sleepSync).
 */
export function renameOver(
  from: string,
  to: string,
  options: {
    platform?: NodeJS.Platform;
    rename?: (from: string, to: string) => void;
    pause?: (ms: number) => void;
  } = {},
): void {
  const rename = options.rename ?? renameSync;
  const pause = options.pause ?? sleepSync;
  const tries = (options.platform ?? process.platform) === "win32" ? HELD_TRIES : 1;
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const held = isErrno(error, "EPERM") || isErrno(error, "EACCES") || isErrno(error, "EBUSY");
      if (!held || attempt >= tries) throw error;
      pause(HELD_PAUSE_MS);
    }
  }
}
