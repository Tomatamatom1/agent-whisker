// Only maintenance may prune blobs. A filesystem error of the blob store's own files is the store's StorageFailed
// (blobFailure), never a raw error.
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

export const MAX_BLOB_BYTES = 2 * 1024 * 1024 * 1024;

/** Node's writeSync/readSync take at most 2^31 - 1 bytes per call, but a blob can reach 2^31 bytes. */
const IO_CHUNK_BYTES = 64 * 1024 * 1024;

const SHARD = /^[0-9a-f]{2}$/;

const BLOB_NAME = /^[0-9a-f]{64}$/;

const WINDOWS = process.platform === "win32";

export type Blobs = {
  put(bytes: Uint8Array): string;
  get(hash: string): Uint8Array;
  has(hash: string): boolean;
  unreferenced(): string[];
};

/** The hash is validated before joining, so input such as `../` cannot enter the path. */
export function blobPath(dir: string, hash: string): string {
  const h = checkBlobHash(hash);
  return join(dir, h.slice(0, 2), h.slice(2, 4), h);
}

/**
 * A blob is either absent or fully readable: written and synced in tmp/, then renamed into place. Directories are
 * synced even when another process stored the same content first: the winner may not have finished syncing, and the
 * caller will write an event referencing the hash.
 */
export function putBlob(dir: string, bytes: Uint8Array, host?: Pick<Host, "storeIO">): string {
  if (!(bytes instanceof Uint8Array)) throw new StoreError("InvalidEvent", "a blob must be a Uint8Array");
  // Check length before reading content to avoid allocating memory for an oversized file.
  if (bytes.byteLength > MAX_BLOB_BYTES) {
    throw new StoreError("InvalidEvent", `a blob is larger than ${MAX_BLOB_BYTES} bytes`);
  }
  const hash = toHex(sha256(bytes));
  try {
    return writeBlob(dir, bytes, hash, host);
  } catch (error) {
    throw blobFailure(error, dir);
  }
}

function writeBlob(dir: string, bytes: Uint8Array, hash: string, host?: Pick<Host, "storeIO">): string {
  const target = blobPath(dir, hash);
  if (lstatOrNull(target)?.isFile()) return hash;

  const temp = join(dir, "tmp", randomBytes(16).toString("hex"));
  writeTempFile(temp, bytes);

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

  fsyncDir(second);
  if (createdSecond) fsyncDir(first);
  if (createdFirst) fsyncDir(dir);
  crashPoint("blob.dir-synced");
  return hash;
}

/** fchmod again because the process umask may remove bits from open's mode. */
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
 * Another process may create the target after the check: POSIX rename replaces it atomically with identical bytes,
 * leaving readers unaffected; on Windows replacing an open file gives EPERM/EACCES/EEXIST, so the temporary file is
 * deleted once the target is present.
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
 * Returns a new plain Uint8Array, free for callers to modify. Never follows a symlink. A file over 2 GiB is
 * CorruptBlob, since put cannot produce one.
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

/** A file that shrank or grew after lstat gives bytes whose hash does not match, so the caller reports CorruptBlob. */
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

/** Neither reads content nor verifies the hash. */
export function hasBlob(dir: string, hash: string): boolean {
  const path = blobPath(dir, hash);
  try {
    return lstatOrNull(path)?.isFile() === true;
  } catch (error) {
    throw blobFailure(error, dir);
  }
}

/** Only put's layout counts: malformed names and files in the wrong shard are skipped. No hash checks. */
export function listBlobs(dir: string): string[] {
  try {
    return blobNames(dir);
  } catch (error) {
    throw blobFailure(error, dir);
  }
}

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
 * A recognised document version needs only its text and outline; other events and unreadable version payloads keep
 * every declared dependency.
 * Files are listed before references are queried, deliberately: another process may be storing a blob before
 * appending the event that references it, and the later query sees references committed in between. Deleting
 * unreferenced blobs depends on this order. requires has no blob index, so all references are read once.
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
 * Mapped here because every reader and writer of a blob (reads, search, grep, the index's sync, ingest) reaches the
 * files through this module, so a blob is the store's file everywhere.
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
