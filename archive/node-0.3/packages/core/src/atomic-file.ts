// A reader sees the old file or the whole new one, never a part. The temporary file lies beside its target (a rename
// is atomic only within one file system) under one name pattern, so a caller that clears what an interrupted write
// left can tell it from a person's file.
import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, linkSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fsyncDir, isErrno, removeQuietly, sleepSync } from "./db.ts";

const WINDOWS = process.platform === "win32";

const TEMP_TAG = "agent-whisker";

const TEMP_NAME = new RegExp(`^\\.(.+)\\.${TEMP_TAG}-[0-9a-f]{12}\\.tmp$`);

type AtomicWriteOptions = {
  mode: number;
  /**
   * Unless true, the file gets exactly mode, set before a byte is written so it is never wider; not on Windows, where
   * Node keeps no permission bits.
   */
  umask?: boolean;
  /** "new" links instead of renaming, failing with EEXIST, so nothing is ever replaced. */
  place?: "replace" | "new";
  beforeWrite?: (temp: string) => void;
  /** Where a caller checks that path still holds what it read; a throw leaves path untouched. */
  beforePlace?: (temp: string) => void;
};

/**
 * Only process death leaves the temporary file behind, which atomicTempTarget recognises. No error carries the bytes.
 * Once the file is in place, a failure to sync the directory is still thrown.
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

export function atomicTempTarget(name: string): string | null {
  return TEMP_NAME.exec(name)?.[1] ?? null;
}

function writeAll(fd: number, data: Uint8Array, temp: string): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = writeSync(fd, data, offset, data.byteLength - offset);
    // A write to a regular file writes at least one byte or throws; stop on no progress rather than loop for ever.
    if (written <= 0) throw new Error(`writing ${temp} made no progress`);
    offset += written;
  }
}

const HELD_TRIES = 50;
const HELD_PAUSE_MS = 20;

/**
 * On Windows a rename onto a file another process has open (or of a folder holding one) fails with EPERM, EACCES or
 * EBUSY until it closes it, and a reader (status reading service.json, a virus scanner, the search indexer) holds it
 * for an instant, so there it is retried for about a second. platform defaults to process.platform, the file system
 * node:fs writes to, not a Host's claim.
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
