// The dsh (DeepSeek Harness) session files: one directory per
// session, <root>/<project>/<session>/, holding one file per format generation, of which this reader reads generation
// 4 in Zstandard, a header frame and then one checksummed frame per append batch, each frame's plaintext JSON lines.
// What a line means is session-files.ts's (the row's line parser); this module owns the container: which directories
// are sessions, which file of one is read, where its lines are, a line's position, and a fork's inherited history.
// Two constraints shape it: memory stays bounded (one 1 MiB window, one frame's bytes and at most FRAME_MAX of its
// plaintext), and nothing is written, created or locked beside dsh's files.
// Imports from session-files.ts are types only, since session-files.ts holds this reader in its table.

import { createHash, type Hash } from "node:crypto";
import { closeSync, type Dirent, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { isErrno, mtimeUs } from "./db.ts";
import type { FramedFile, FramedFiles, FramedLine, SourceVersion } from "./session-reader.ts";

/** The generation this reader reads, the one dsh 0.2.0-rc.2 and later write. */
const READ_GENERATION = "session.v4.jsonl.zstd";

/** A generation file's name: `session.jsonl` (generation 0) or `session.v<N>.jsonl`, `.zstd` in a Zstandard root. */
const GENERATION = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/u;

/** A project directory: `--<key of the session's cwd>--`, or `_no-cwd` for a session without one. */
const PROJECT = /^(?:--.+--|_no-cwd)$/u;

/** Positions per frame: a line's position is frameStart × KEY_SPAN + its index in the frame's plaintext. */
const KEY_SPAN = 2 ** 21;

/** Bytes of the file read: frames that end past this are held back, so positions stay safe integers. */
const FILE_MAX = 2 ** 32;

/**
 * The most plaintext one frame is decoded to: a larger frame is one huge record. Every line is at least 40 bytes with
 * its newline, so a frame of this size holds fewer than KEY_SPAN lines.
 */
const FRAME_MAX = 64 * 1024 * 1024;

/** File read size. */
const CHUNK = 1024 * 1024;

/** The Zstandard frame magic number (RFC 8878). */
const MAGIC = 0xfd2fb528;

/** The bytes that mark a line as a candidate inherited marker, checked by parsing it. */
const MARKER = Buffer.from('"session/end-seed"');

/** dsh's session files as the framed reader of the dsh row. */
export const DSH_FILES: FramedFiles = { list, stamp, open, unread };

/** One session directory and the canonical generation files in it: version, Zstandard or plain lines, file name. */
type SessionDir = {
  rel: string;
  dir: string;
  generations: { version: number; zstd: boolean; name: string }[];
};

/**
 * Every session directory of every project directory under root, with its generation files. Other entries (the SQLite
 * provider's .segments, stray files, symbolic links) are skipped; at most limit directory entries are looked at.
 * Read-only; propagates filesystem errors other than an entry that went away.
 */
function sessionDirs(root: string, limit: number): SessionDir[] {
  const found: SessionDir[] = [];
  let visited = 0;
  for (const project of entries(root)) {
    if (++visited > limit) break;
    if (!project.isDirectory() || !PROJECT.test(project.name)) continue;
    for (const session of entries(join(root, project.name))) {
      if (++visited > limit) break;
      if (!session.isDirectory()) continue;
      const dir = join(root, project.name, session.name);
      const generations: SessionDir["generations"] = [];
      for (const file of entries(dir)) {
        if (++visited > limit) break;
        const match = GENERATION.exec(file.name);
        if (match === null || !file.isFile()) continue;
        generations.push({
          version: match[1] === undefined ? 0 : Number(match[1]),
          zstd: match[2] !== undefined,
          name: file.name,
        });
      }
      found.push({ rel: `${project.name}/${session.name}`, dir, generations });
    }
  }
  return found;
}

/** Whether a session directory is read: it holds generation 4 in Zstandard and no generation of the other encoding. */
function readable(session: SessionDir): boolean {
  return (
    session.generations.some((generation) => generation.name === READ_GENERATION) &&
    session.generations.every((generation) => generation.zstd)
  );
}

/**
 * One entry per session directory that is read (readable): path and rel name its lowest generation file, which dsh
 * never moves, rewrites or deletes. Read-only; as sessionDirs.
 */
function list(root: string, limit: number): { path: string; rel: string }[] {
  const found: { path: string; rel: string }[] = [];
  for (const session of sessionDirs(root, limit)) {
    if (!readable(session)) continue;
    const lowest = session.generations.reduce((a, b) => (b.version < a.version ? b : a));
    found.push({ path: join(session.dir, lowest.name), rel: `${session.rel}/${lowest.name}` });
  }
  return found;
}

/**
 * What the reader finds under root and does not read, as phrases for doctor (FramedFiles.unread): counts of session
 * directories in an older format only, in a newer one only, beside a newer one (read up to generation 4), with plain
 * lines, and with both encodings; and the SQLite provider's database when it exists. Empty when everything is read.
 * Read-only; as sessionDirs.
 */
function unread(root: string, limit: number): string[] {
  const counts = { older: 0, newerOnly: 0, newer: 0, plain: 0, mixed: 0 };
  for (const session of sessionDirs(root, limit)) {
    const zstd = session.generations.filter((generation) => generation.zstd);
    const plain = session.generations.length - zstd.length;
    if (plain > 0 && zstd.length > 0) counts.mixed++;
    else if (plain > 0) counts.plain++;
    else if (readable(session)) {
      if (zstd.some((generation) => generation.version > 4)) counts.newer++;
    } else if (zstd.some((generation) => generation.version > 4)) counts.newerOnly++;
    else if (zstd.length > 0) counts.older++;
  }
  const dirs = (n: number) => `${n} session ${n === 1 ? "directory" : "directories"}`;
  const phrases: string[] = [];
  if (counts.older > 0)
    phrases.push(
      `${dirs(counts.older)} in an older format only, read once dsh converts ${counts.older === 1 ? "it" : "them"}`,
    );
  if (counts.newerOnly > 0) phrases.push(`${dirs(counts.newerOnly)} in a newer format only, not read yet`);
  if (counts.newer > 0)
    phrases.push(`${dirs(counts.newer)} with a newer format beside generation 4, read up to generation 4`);
  if (counts.plain > 0) phrases.push(`${dirs(counts.plain)} with plain lines`);
  if (counts.mixed > 0) phrases.push(`${dirs(counts.mixed)} with both encodings`);
  const sqlite = join(root, ".segments", "sessions.sqlite");
  if (existsSync(sqlite)) {
    phrases.push(
      `a SQLite session store at ${sqlite}, which this source does not read: sessions dsh keeps there are not collected`,
    );
  }
  return phrases;
}

/** The entries of dir, or none when it went away or is no directory. */
function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return [];
    throw error;
  }
}

/** The file read for the session whose lowest generation file is at path: generation 4 beside it. */
function readPath(path: string): string {
  return join(dirname(path), READ_GENERATION);
}

/** The size and modification time of the file read for the session at path; null when no regular file is there. */
function stamp(path: string): SourceVersion | null {
  try {
    const stats = statSync(readPath(path));
    return stats.isFile() ? { size: stats.size, mtimeUs: mtimeUs(stats.mtimeMs) } : null;
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

/** A frame's extent: complete with its end, torn (EOF inside it), or broken (no Zstandard frame starts there). */
type Extent = { end: number } | "torn" | "broken";

/**
 * The session file read for the session at path, open at the size and time it has now; null when it is gone.
 * Propagates other filesystem errors. Read-only; close it when done.
 */
function open(path: string): FramedFile | null {
  let fd: number;
  try {
    fd = openSync(readPath(path), "r");
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      closeSync(fd);
      return null;
    }
    return new DshFile(fd, stats.size, stats.mtimeMs);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * One open generation-4 file (FramedFile): read through a window of CHUNK bytes, frames found from their frame and
 * block headers, each decoded on its own. A seeded file (a fork) hands nothing up to and including its last inherited
 * marker (cut), which it finds the first time lines is called.
 */
class DshFile implements FramedFile {
  readonly version: SourceVersion;
  readonly mtimeMs: number;
  private readonly fd: number;
  private readonly size: number;
  private window = Buffer.alloc(0);
  private windowAt = 0;
  /** The undigested hash of the bytes before hashed; hashed is -1 while no hash is held. */
  private hash: Hash | null = null;
  private hashed = -1;
  /** The position of the last inherited record of a seeded file; null for none to skip; undefined until known. */
  private cut: number | "none" | null | undefined = undefined;

  constructor(fd: number, size: number, mtimeMs: number) {
    this.fd = fd;
    this.size = size;
    this.mtimeMs = mtimeMs;
    this.version = { size, mtimeUs: mtimeUs(mtimeMs) };
  }

  /**
   * The SHA-256 of the bytes before the frame boundary at end (for a position inside a frame, through that frame's end);
   * "" when the file ends before it. Kept running from a scan that began at the boundary it covers.
   */
  prefix(end: number): string {
    const offset = this.boundaryOf(end);
    if (offset === null || offset > this.size) return "";
    if (offset !== this.hashed || this.hash === null) {
      const hash = createHash("sha256");
      for (let at = 0; at < offset; at += CHUNK) {
        const bytes = this.bytes(at, Math.min(CHUNK, offset - at));
        if (bytes === null) return "";
        hash.update(bytes);
      }
      this.hash = hash;
      this.hashed = offset;
    }
    return this.hash.copy().digest("hex");
  }

  /**
   * Hand each complete line whose position is in [start, end) to each, in order, with its length; a frame that does not
   * decode as one bad record and one over FRAME_MAX as one huge record, at the frame's first position. Return the
   * position after the last line handed, holding back a torn last frame and one that ends past FILE_MAX; a frame that is
   * no Zstandard frame is one bad record and ends the readable part. A seeded file's inherited history is not handed;
   * when its marker is nowhere, every line after the header is bad, and an inherited marker after the cut is bad too.
   * Stops when each returns true.
   */
  lines(start: number, end: number, each: (line: FramedLine, position: number, bytes: number) => boolean | undefined) {
    const first = Math.floor(start / KEY_SPAN);
    const skip = start % KEY_SPAN;
    const cut = this.cutOf();
    // Frames wholly before the one holding the cut hold only inherited lines: they are not decoded.
    const cutFrame = typeof cut === "number" ? Math.floor(cut / KEY_SPAN) : -1;
    const running = this.hash !== null && this.hashed === first && skip === 0 ? this.hash : null;
    let at = first;
    while (at < this.size) {
      const base = at * KEY_SPAN;
      if (base >= end) return base;
      const extent = this.extentAt(at);
      const held = at === first ? start : base;
      if (extent === "torn" || (typeof extent !== "string" && extent.end > FILE_MAX)) return held;
      if (extent === "broken") {
        if (skip === 0 || at !== first) each("bad", base, 0);
        return held;
      }
      if (at === 0 || at >= cutFrame) {
        const stop = this.frameLines(at, extent.end, at === first ? skip : 0, end, cut, each);
        if (stop !== null) return stop;
      }
      if (running !== null && this.hashed === at) {
        for (let piece = at; piece < extent.end; piece += CHUNK) {
          const bytes = this.bytes(piece, Math.min(CHUNK, extent.end - piece));
          if (bytes === null) break;
          running.update(bytes);
        }
        this.hashed = extent.end;
      }
      at = extent.end;
    }
    return at === first ? start : at * KEY_SPAN;
  }

  /**
   * Hand the lines of the frame [at, frameEnd) from its skip-th on (lines), under the seeded file's cut; the position to
   * return when the scan stops in it (end reached, or each returned true), else null.
   */
  private frameLines(
    at: number,
    frameEnd: number,
    skip: number,
    end: number,
    cut: number | "none" | null,
    each: (line: FramedLine, position: number, bytes: number) => boolean | undefined,
  ): number | null {
    const base = at * KEY_SPAN;
    const decoded = this.decode(at, frameEnd);
    if (typeof decoded === "string") return skip === 0 && each(decoded, base, frameEnd - at) === true ? base + 1 : null;
    let index = 0;
    let from = 0;
    for (let newline = decoded.indexOf(10); newline !== -1; newline = decoded.indexOf(10, from)) {
      const line = decoded.subarray(from, newline);
      const position = base + index;
      from = newline + 1;
      index += 1;
      if (index <= skip) continue;
      if (position >= end) return position;
      let handed: FramedLine = line;
      if (position !== 0 && cut !== null) {
        if (typeof cut === "number" && position <= cut) continue;
        if (cut === "none" || isMarker(line)) handed = "bad";
      }
      if (each(handed, position, line.length) === true) return position + 1;
    }
    // dsh ends every frame's plaintext with a newline; anything after the last one is a damaged line.
    const position = base + index;
    if (from < decoded.length && index >= skip) {
      if (position >= end) return position;
      if (each("bad", position, decoded.length - from) === true) return position + 1;
    }
    return null;
  }

  matches(version: SourceVersion): boolean {
    const now = fstatSync(this.fd);
    return now.isFile() && now.size === version.size && mtimeUs(now.mtimeMs) === version.mtimeUs;
  }

  close(): void {
    closeSync(this.fd);
  }

  /**
   * The position of the last inherited record of a seeded file (the header says isSeeded): its last inherited
   * session/end-seed marker, looked for in the first frame after the header (where dsh writes a fork's copy) and else in
   * the frames after it, the first frame holding one giving the cut. A first frame over FRAME_MAX is taken as the copy
   * whole. "none" when no marker is found in the complete frames; null for a file that is not seeded.
   */
  private cutOf(): number | "none" | null {
    if (this.cut !== undefined) return this.cut;
    this.cut = null;
    const head = this.extentAt(0);
    if (typeof head === "string") return this.cut;
    const header = this.decode(0, head.end);
    if (typeof header === "string" || !seeded(header)) return this.cut;
    this.cut = "none";
    for (let at = head.end, frame = 1; at < this.size; frame++) {
      const extent = this.extentAt(at);
      if (typeof extent === "string" || extent.end > FILE_MAX) {
        // An unfinished copy: nothing after the header is handed until it is complete.
        this.cut = Number.MAX_SAFE_INTEGER;
        break;
      }
      const decoded = this.decode(at, extent.end);
      if (decoded === "huge" && frame === 1) {
        this.cut = at * KEY_SPAN + (KEY_SPAN - 1);
        break;
      }
      if (typeof decoded !== "string") {
        const last = lastMarker(decoded);
        if (last !== null) {
          this.cut = at * KEY_SPAN + last;
          break;
        }
      }
      at = extent.end;
    }
    return this.cut;
  }

  /** The plaintext of the frame [at, end), or huge (over FRAME_MAX) or bad (does not decode, checksum included). */
  private decode(at: number, end: number): Buffer | "huge" | "bad" {
    if (end - at > FRAME_MAX) return "huge";
    const bytes = this.bytes(at, end - at);
    if (bytes === null) return "bad";
    try {
      return zstdDecompressSync(bytes, { maxOutputLength: FRAME_MAX });
    } catch (error) {
      return isErrno(error, "ERR_BUFFER_TOO_LARGE") || error instanceof RangeError ? "huge" : "bad";
    }
  }

  /** The extent of the frame that starts at offset, from its frame and block headers (RFC 8878, section 3.1.1). */
  private extentAt(offset: number): Extent {
    const head = this.bytes(offset, Math.min(18, this.size - offset));
    if (head === null || head.length < 6) return "torn";
    if (head.readUInt32LE(0) !== MAGIC) return "broken";
    const descriptor = head[4] ?? 0;
    if ((descriptor & 0x18) !== 0) return "broken";
    const single = (descriptor & 0x20) !== 0;
    const dictionary = [0, 1, 2, 4][descriptor & 3] ?? 0;
    const contentSize = [single ? 1 : 0, 2, 4, 8][descriptor >>> 6] ?? 0;
    let at = offset + 5 + (single ? 0 : 1) + dictionary + contentSize;
    for (;;) {
      const block = at + 3 <= this.size ? this.bytes(at, 3) : null;
      if (block === null) return "torn";
      const header = block.readUIntLE(0, 3);
      const type = (header >>> 1) & 3;
      if (type === 3) return "broken";
      at += 3 + (type === 1 ? 1 : header >>> 3);
      if (at > this.size) return "torn";
      if ((header & 1) === 1) break;
    }
    if ((descriptor & 4) !== 0) at += 4;
    return at > this.size ? "torn" : { end: at };
  }

  /**
   * length bytes at offset, from the window when they are in it, else read: through a refilled window when they fit
   * in one, else on their own. null when the file is shorter.
   */
  private bytes(offset: number, length: number): Buffer | null {
    if (offset + length > this.size) return null;
    if (offset >= this.windowAt && offset + length <= this.windowAt + this.window.length) {
      return this.window.subarray(offset - this.windowAt, offset - this.windowAt + length);
    }
    if (length <= CHUNK) {
      const size = Math.min(CHUNK, this.size - offset);
      const window = Buffer.allocUnsafe(size);
      if (readFully(this.fd, window, offset) < size) return null;
      this.window = window;
      this.windowAt = offset;
      return window.subarray(0, length);
    }
    const buffer = Buffer.allocUnsafe(length);
    return readFully(this.fd, buffer, offset) < length ? null : buffer;
  }

  /** The offset of the frame boundary that position names, or the end of the frame it lies in; null when unknown. */
  private boundaryOf(position: number): number | null {
    const at = Math.floor(position / KEY_SPAN);
    if (position % KEY_SPAN === 0) return at;
    const extent = this.extentAt(at);
    return typeof extent === "string" ? null : extent.end;
  }
}

/** Read buffer.length bytes of fd from offset; the number read, fewer at the end of the file. */
function readFully(fd: number, buffer: Buffer, offset: number): number {
  let done = 0;
  while (done < buffer.length) {
    const read = readSync(fd, buffer, done, buffer.length - done, offset + done);
    if (read <= 0) break;
    done += read;
  }
  return done;
}

/** Whether a header frame's plaintext is a header line saying isSeeded: true. */
function seeded(plain: Buffer): boolean {
  const newline = plain.indexOf(10);
  try {
    const value: unknown = JSON.parse(plain.subarray(0, newline < 0 ? plain.length : newline).toString("utf8"));
    return typeof value === "object" && value !== null && (value as { isSeeded?: unknown }).isSeeded === true;
  } catch {
    // A header that does not parse says nothing: the line parser counts it as bad.
    return false;
  }
}

/** Whether line is a session/end-seed event marked inherited. */
function isMarker(line: Buffer): boolean {
  if (line.indexOf(MARKER) < 0) return false;
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    if (typeof value !== "object" || value === null) return false;
    const { type, data } = value as { type?: unknown; data?: unknown };
    return type === "session/end-seed" && typeof data === "object" && data !== null && "inherited" in data
      ? (data as { inherited?: unknown }).inherited === true
      : false;
  } catch {
    // A line that does not parse is no marker; the line parser counts it.
    return false;
  }
}

/** The index of the last inherited marker among a frame's lines, or null for none. */
function lastMarker(plain: Buffer): number | null {
  let last: number | null = null;
  let index = 0;
  let from = 0;
  for (let newline = plain.indexOf(10); newline !== -1; newline = plain.indexOf(10, from), index++) {
    if (isMarker(plain.subarray(from, newline))) last = index;
    from = newline + 1;
  }
  return last;
}
