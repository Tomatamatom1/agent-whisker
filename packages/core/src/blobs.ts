// Manage immutable, content-addressed files in truth/blobs.
// Fully write and sync temporary files before atomic rename; recheck hashes on read. Only maintenance may prune them.
// A filesystem error of the blob store's own files is the store's StorageFailed (blobFailure), never a raw error.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { withMaintenance } from "./barrier.ts";
import { crashPoint } from "./crashpoints.ts";
import {
  ensurePrivateDir,
  fileSystemFailed,
  fsyncDir,
  isErrno,
  lstatOrNull,
  openJournalDb,
  removeQuietly,
  requireLayout,
} from "./db.ts";
import { sha256, toHex } from "./encoding.ts";
import { invalidEvent, StoreError } from "./errors.ts";
import type { Host } from "./host.ts";
import { checkBlobHash } from "./ids.ts";
import { isPlainObject } from "./validation.ts";

/** Maximum blob size: 2 GiB = 2147483648 bytes, inclusive. */
export const MAX_BLOB_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Maximum bytes per file read/write system call: 64 MiB.
 * Node's writeSync/readSync limit each call to 2^31 - 1 bytes, but blobs can reach 2^31 bytes, so use chunks.
 */
const IO_CHUNK_BYTES = 64 * 1024 * 1024;

/** Names of the two shard directory levels under truth/blobs/: two lowercase hex characters. */
const SHARD = /^[0-9a-f]{2}$/;

/** Blob filename: 64 lowercase hex characters. */
const BLOB_NAME = /^[0-9a-f]{64}$/;

const WINDOWS = process.platform === "win32";

/**
 * The handle's store.blobs. Each method uses StoreHandle.run: closed handles throw Closed, yielded handles throw
 * MaintenanceInProgress, and valid maintenance requests cause yielding before throwing MaintenanceInProgress.
 */
export type Blobs = {
  /** Store bytes and return their hash. See putBlob. */
  put(bytes: Uint8Array): string;
  /** Read a blob's bytes with hash verification. See getBlob. */
  get(hash: string): Uint8Array;
  /** Check whether this blob's file exists. See hasBlob. */
  has(hash: string): boolean;
  /** Blobs no event needs, sorted by hash. See unreferencedBlobs. */
  unreferenced(): string[];
};

/**
 * Blob file path: `<dir>/<first two characters of h>/<third and fourth characters of h>/<h>`.
 *
 * Parameters: `dir` is the blob directory (truth/blobs in the data directory); `hash` must be 64 lowercase hex characters.
 * Returns an absolute path if dir is absolute. Does not access the filesystem.
 * Throws InvalidEvent for malformed hashes. Validate before joining so inputs such as `../` cannot enter the path.
 */
export function blobPath(dir: string, hash: string): string {
  const h = checkBlobHash(hash);
  return join(dir, h.slice(0, 2), h.slice(2, 4), h);
}

/**
 * Store bytes and return their SHA-256 as 64 lowercase hex characters.
 *
 * Steps:
 * 1. Compute SHA-256 as h; see blobPath for the target path.
 * 2. If the target is already a regular file, return h without rewriting or syncing again.
 * 3. Write `<dir>/tmp/<32 random hex characters>` (0600) and sync the file.
 * 4. Create two directory levels (0700, skip existing ones) and rename to the target. If another process stored the same content
 *    first, delete our temporary file.
 * 5. Sync the target directory, then its parent if the second level was created, then dir if the first level was created. Skip on Windows.
 *    Do this even after deleting our temporary file: the winning process may not have finished syncing, and the caller will write an event referencing h.
 *
 * Parameters: `dir` is the blob directory; it and its tmp/ must already exist (created by initStore). `bytes` is a Uint8Array
 * (including Buffer), length 0 through MAX_BLOB_BYTES. Stores content as of the call; later array changes cannot affect the file.
 * Optional host supplies this write's I/O observer via host.storeIO.blobs (observers.ts's BlobObserver); omitted means no observation.
 * Returns h with a complete, synced file that survives process termination.
 *
 * Throws:
 * - InvalidEvent: bytes is not a Uint8Array or exceeds 2 GiB. Nothing has been written.
 * - NotAStore: a file occupies a shard directory path (ensurePrivateDir).
 * - StorageFailed: a filesystem error of any step (a read-only tmp/ or shard directory, a full disk, I/O), naming
 *   the path it failed on (blobFailure). Errors clean up our temporary file; only process death leaves it in tmp/.
 * An observer's own error propagates unchanged. No lock required; no database access. Side effects: writes and renames a temporary file, possibly creating two directory levels.
 *
 * Crash points: blob.tmp-written (temporary file written → sync), blob.tmp-synced (synced → rename),
 * blob.renamed (renamed, or existing target found and temporary file removed → sync directory), blob.dir-synced (directory synced → return).
 * Death at the first two leaves no target and one temporary file; at the last two, the target is complete. A blob is either absent or fully readable.
 */
export function putBlob(dir: string, bytes: Uint8Array, host?: Pick<Host, "storeIO">): string {
  if (!(bytes instanceof Uint8Array)) throw new StoreError("InvalidEvent", "a blob must be a Uint8Array");
  // Check length before reading content to avoid allocating memory for an oversized file.
  if (bytes.byteLength > MAX_BLOB_BYTES) {
    throw new StoreError("InvalidEvent", `a blob is larger than ${MAX_BLOB_BYTES} bytes`);
  }
  // Compute the hash.
  const hash = toHex(sha256(bytes));
  try {
    return writeBlob(dir, bytes, hash, host);
  } catch (error) {
    throw blobFailure(error, dir);
  }
}

/** putBlob's steps 2 to 5 for bytes whose hash is hash; filesystem errors propagate raw for putBlob to map. */
function writeBlob(dir: string, bytes: Uint8Array, hash: string, host?: Pick<Host, "storeIO">): string {
  const target = blobPath(dir, hash);
  // Reuse an existing file.
  if (lstatOrNull(target)?.isFile()) return hash;

  // Write the temporary file.
  const temp = join(dir, "tmp", randomBytes(16).toString("hex"));
  writeTempFile(temp, bytes);

  // Create directories and move into place.
  const first = join(dir, hash.slice(0, 2));
  const second = join(first, hash.slice(2, 4));
  let createdFirst: boolean;
  let createdSecond: boolean;
  try {
    createdFirst = ensurePrivateDir(first);
    createdSecond = ensurePrivateDir(second);
    host?.storeIO?.blobs?.beforeRename?.(target);
    moveIntoPlace(temp, target);
  } catch (error) {
    removeQuietly(temp);
    throw error;
  }
  crashPoint("blob.renamed");

  // Sync directories.
  fsyncDir(second);
  if (createdSecond) fsyncDir(first);
  if (createdFirst) fsyncDir(dir);
  crashPoint("blob.dir-synced");
  return hash;
}

/**
 * Create a temporary file (0600, fresh random name, EEXIST if occupied), write all bytes in chunks, sync, and close.
 * Reapply permissions with fchmod because the process umask may remove bits from open's mode.
 * On write/sync errors, close and delete the temporary file before rethrowing. Hosts crash points blob.tmp-written and blob.tmp-synced.
 */
function writeTempFile(temp: string, bytes: Uint8Array): void {
  const fd = openSync(temp, "wx", 0o600);
  try {
    if (!WINDOWS) fchmodSync(fd, 0o600);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const length = Math.min(IO_CHUNK_BYTES, bytes.byteLength - offset);
      const written = writeSync(fd, bytes, offset, length);
      // writeSync on regular files writes at least one byte or throws; stop on zero progress to avoid an infinite loop.
      if (written <= 0) throw new Error(`writing ${temp} made no progress`);
      offset += written;
    }
    crashPoint("blob.tmp-written");
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    removeQuietly(temp);
    throw error;
  }
  closeSync(fd);
  crashPoint("blob.tmp-synced");
}

/**
 * Delete the temporary file if the target is already a regular file; otherwise rename it to the target.
 *
 * Check before rename to honor the rule to delete our temporary file instead of replacing an existing target.
 * Another process may still create it after the check: POSIX rename replaces atomically with identical bytes, leaving readers unaffected;
 * on Windows, replacing an open file gives EPERM/EACCES/EEXIST, so delete our temporary file if the target is now present.
 * If rename fails and the target is not a regular file (e.g. a directory), rethrow unchanged; the caller removes the temporary file.
 */
function moveIntoPlace(temp: string, target: string): void {
  if (lstatOrNull(target)?.isFile()) {
    unlinkSync(temp);
    return;
  }
  try {
    renameSync(temp, target);
  } catch (error) {
    if (!lstatOrNull(target)?.isFile()) throw error;
    unlinkSync(temp);
  }
}

/**
 * Read a blob's bytes and verify its SHA-256.
 *
 * Parameters: `dir` is the blob directory; `hash` is 64 lowercase hex characters.
 * Returns a newly allocated plain Uint8Array (not Buffer), free for callers to modify.
 * Throws:
 * - InvalidEvent: malformed hash.
 * - MissingBlob: target is absent, a directory, or a symlink, matching hasBlob; never follows symlinks outside dir.
 * - CorruptBlob: content SHA-256 differs from hash (modified, truncated, or extended), or file exceeds 2 GiB (put cannot produce it).
 *   details.hash contains the hash.
 * - StorageFailed: any other filesystem error (no read permission, I/O), naming the blob's path (blobFailure).
 * Read-only, no lock required. Reads the entire blob into memory with no streaming.
 */
export function getBlob(dir: string, hash: string): Uint8Array {
  const path = blobPath(dir, hash);
  let bytes: Uint8Array;
  try {
    const stats = lstatOrNull(path);
    if (!stats?.isFile()) throw missing(hash);
    if (stats.size > MAX_BLOB_BYTES) throw corrupt(hash);
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) throw missing(hash);
      throw error;
    }
    try {
      bytes = readAll(fd, stats.size);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    throw blobFailure(error, dir);
  }
  if (toHex(sha256(bytes)) !== hash) throw corrupt(hash);
  return bytes;
}

/**
 * Read at most size bytes from fd. If the file shrank after lstat, return only the bytes read (hash mismatch makes the caller throw CorruptBlob);
 * if it grew, ignore extra bytes (also a mismatch). Each iteration reads at least one byte or stops, bounding iterations by size.
 */
function readAll(fd: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const read = readSync(fd, out, offset, Math.min(IO_CHUNK_BYTES, size - offset), offset);
    if (read <= 0) return out.subarray(0, offset);
    offset += read;
  }
  return out;
}

/**
 * Check whether a blob file exists, without reading content or verifying its hash.
 *
 * Parameters match getBlob. Returns true only for a regular file at the target path; does not follow symlinks.
 * Throws InvalidEvent for malformed hashes, StorageFailed when the path cannot be inspected (blobFailure). Read-only,
 * no lock required.
 * Append and ingest use this to check required blobs; get and backup verification check content rather than reading entire files before commit.
 */
export function hasBlob(dir: string, hash: string): boolean {
  const path = blobPath(dir, hash);
  try {
    return lstatOrNull(path)?.isFile() === true;
  } catch (error) {
    throw blobFailure(error, dir);
  }
}

/**
 * List all blob hashes in ascending (byte) order.
 *
 * Accept only put's layout: `<dir>/<two hex characters>/<two hex characters>/<64 hex characters>`, regular files whose first four
 * filename characters match the directory names. Skip tmp/, malformed names, and files in the wrong shard.
 * No content reads or hash checks. `dir` is the blob directory. Read-only, no lock required; loops are bounded by directory entry count.
 * Throws StorageFailed when a directory cannot be listed or an entry inspected (blobFailure).
 */
export function listBlobs(dir: string): string[] {
  try {
    return blobNames(dir);
  } catch (error) {
    throw blobFailure(error, dir);
  }
}

/** listBlobs' walk; filesystem errors propagate raw for listBlobs to map. */
function blobNames(dir: string): string[] {
  const out: string[] = [];
  for (const first of readdirSync(dir)) {
    if (!SHARD.test(first) || !lstatOrNull(join(dir, first))?.isDirectory()) continue;
    for (const second of readdirSync(join(dir, first))) {
      const shard = join(dir, first, second);
      if (!SHARD.test(second) || !lstatOrNull(shard)?.isDirectory()) continue;
      for (const name of readdirSync(shard)) {
        if (!BLOB_NAME.test(name) || !name.startsWith(first + second)) continue;
        if (lstatOrNull(join(shard, name))?.isFile()) out.push(name);
      }
    }
  }
  return out.sort();
}

/**
 * List blobs no event needs, in ascending hash order. Recognised document versions need only text and outline;
 * other events and unreadable version payloads retain every declared dependency.
 *
 * Parameters: `dir` is the blob directory; `journal` is this data directory's journal.db connection (no open transaction required).
 * Returns an array of hashes. Throws node:sqlite errors (database corruption) and listBlobs' StorageFailed. Read-only.
 *
 * List files before querying references deliberately: another process may be storing a blob before appending its referencing event.
 * Every listed blob is already on disk; the later query sees references committed in between, avoiding false unreferenced results.
 * Querying first could miss references committed after the query. Deleting unreferenced blobs depends on this ordering.
 * requires has primary key (seq, blob) and no blob index, so read all referenced hashes once instead of querying per file.
 */
export function unreferencedBlobs(dir: string, journal: DatabaseSync): string[] {
  const present = listBlobs(dir);
  return garbageIn(present, journal);
}

function garbageIn(present: string[], journal: DatabaseSync): string[] {
  const referenced = new Set<string>();
  const requires = journal.prepare("SELECT blob FROM requires WHERE seq = ?");
  const references = journal.prepare(`SELECT seq, payload, NULL AS blob FROM events WHERE kind = 'doc.version'
    UNION ALL SELECT NULL, NULL, blob FROM requires JOIN events USING (seq) WHERE kind != 'doc.version'`);
  for (const { seq, payload, blob } of references.iterate()) {
    if (typeof blob === "string") {
      referenced.add(blob);
      continue;
    }
    let version: unknown;
    try {
      version = JSON.parse(String(payload));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (
      isPlainObject(version) &&
      typeof version.textHash === "string" &&
      BLOB_NAME.test(version.textHash) &&
      typeof version.outlineHash === "string" &&
      BLOB_NAME.test(version.outlineHash)
    ) {
      referenced.add(version.textHash);
      referenced.add(version.outlineHash);
    } else {
      for (const row of requires.iterate(Number(seq))) referenced.add(String(row.blob));
    }
  }
  return present.filter((hash) => !referenced.has(hash));
}

export function pruneBlobs(options: { home: string }): { checked: number; removed: number; reclaimedBytes: number } {
  if (typeof options?.home !== "string" || options.home.trim() === "")
    throw invalidEvent("home must be a non-empty string");
  return withMaintenance(options.home, ({ paths }) => {
    requireLayout(paths, [
      { path: paths.truth, kind: "dir" },
      { path: paths.journal, kind: "file" },
      { path: paths.blobs, kind: "dir" },
      { path: paths.blobsTmp, kind: "dir" },
    ]);
    const journal = openJournalDb(paths.journal, { check: true });
    try {
      const present = listBlobs(paths.blobs);
      const garbage = garbageIn(present, journal);
      let reclaimedBytes = 0;
      for (const hash of garbage) {
        const path = blobPath(paths.blobs, hash);
        reclaimedBytes += lstatOrNull(path)?.size ?? 0;
        unlinkSync(path);
      }
      for (const entry of readdirSync(paths.blobsTmp, { withFileTypes: true })) {
        if (entry.isFile()) unlinkSync(join(paths.blobsTmp, entry.name));
      }
      removeEmptyShards(paths.blobs, 2);
      return { checked: present.length, removed: garbage.length, reclaimedBytes };
    } catch (error) {
      throw blobFailure(error, paths.blobs);
    } finally {
      journal.close();
    }
  });
}

function removeEmptyShards(dir: string, levels: number): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !SHARD.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (levels > 1) removeEmptyShards(path, levels - 1);
    if (readdirSync(path).length === 0) rmdirSync(path);
  }
}

/**
 * A filesystem error of the blob store dir (one with an errno code and a syscall) as StorageFailed (db.ts's
 * fileSystemFailed): details.file is the path it failed on as the data directory names it, `truth/blobs/…` (dir itself
 * when the error names no path inside it), details.sqlite the errno code. Any other value, a StoreError or an
 * observer's own error included, is returned unchanged. Why here: every reader and writer of a blob (reads, search,
 * grep, the index's sync, ingest) reaches the files through this module, so a blob is the store's file everywhere.
 * Pure.
 */
function blobFailure(error: unknown, dir: string): unknown {
  const failed = error instanceof Error ? (error as NodeJS.ErrnoException).path : undefined;
  const rel = typeof failed === "string" ? relative(dir, failed) : "";
  const inside = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  return fileSystemFailed(error, inside ? join("truth", "blobs", rel) : join("truth", "blobs")) ?? error;
}

function missing(hash: string): StoreError {
  return new StoreError("MissingBlob", `blob ${hash} is not in the blob store`, { details: { hash } });
}

function corrupt(hash: string): StoreError {
  return new StoreError("CorruptBlob", `blob ${hash} does not match its hash`, { details: { hash } });
}
