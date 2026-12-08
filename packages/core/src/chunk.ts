// Split extracted text and outlines into full-text search chunks.
// Changing chunking rules requires a CHUNKER_REV bump to rebuild the derived index.
import { InternalError, invalidEvent, StoreError } from "./errors.ts";
import { isCharBoundary, type Outline, type OutlineSection, STRICT_UTF8 } from "./extract.ts";

/**
 * Bump for any chunking rule or constant change, or a change to headingText in index-db.ts: index-db.ts rebuilds the
 * whole index when its stored chunker_rev differs. c2 added the source filename stem to heading text.
 */
export const CHUNKER_REV = "c2";

/** UTF-8 bytes, not characters. A starting point, tunable once the evaluation set exists. */
export const CHUNK_MAX_BYTES = 2000;

/**
 * Titles have no length limit and every chunk repeats its ancestors' titles: a 256 KiB top-level title above 20,000
 * subsections needed over ten GB of indexing memory. 200 bytes hold 66 Chinese characters; normal titles fit.
 */
export const HEADING_TITLE_MAX_BYTES = 200;

/**
 * `section` is the largest index when several sections share a start, and -1 before the first heading.
 * Ordinals are assigned after dropping whitespace-only chunks, so they have no gaps.
 */
export type Chunk = { ordinal: number; start: number; end: number; section: number };

// Only these three bytes count as whitespace (a chunk of nothing else is dropped). Form feed, U+00A0, and U+3000 do not.
const LF = 0x0a;
const TAB = 0x09;
const SPACE = 0x20;

type Boundary = { start: number; section: number };

/** Throws InvalidEvent before producing any chunk when the outline does not fit the text. */
export function chunkDocument(textBytes: Uint8Array, outline: Outline): Chunk[] {
  return chunkDocumentUpTo(textBytes, outline, Number.POSITIVE_INFINITY);
}

export function firstDocumentChunk(textBytes: Uint8Array, outline: Outline): Chunk | undefined {
  return chunkDocumentUpTo(textBytes, outline, 1)[0];
}

function chunkDocumentUpTo(textBytes: Uint8Array, outline: Outline, limit: number): Chunk[] {
  const boundaries = checkFit(textBytes, outline);
  const out: Chunk[] = [];
  let segmentStart = 0;
  let segmentSection = -1;
  for (const b of boundaries) {
    if (b.start > segmentStart) chunkSegment(textBytes, segmentStart, b.start, segmentSection, out, limit);
    if (out.length >= limit) return out;
    segmentStart = b.start;
    segmentSection = b.section;
  }
  if (textBytes.byteLength > segmentStart) {
    chunkSegment(textBytes, segmentStart, textBytes.byteLength, segmentSection, out, limit);
  }
  return out;
}

/**
 * Sorting does not rely on parseOutline's nondecreasing starts (V8 scans sorted input once). Sort by (start, index) so
 * deduplication keeps the largest index.
 */
function checkFit(text: Uint8Array, outline: Outline): Boundary[] {
  if (!(text instanceof Uint8Array)) throw invalidEvent("the extracted text must be a Uint8Array");
  if (typeof outline !== "object" || outline === null || !Array.isArray(outline.sections)) {
    throw invalidEvent("the outline must be an object with a sections array");
  }
  // InvalidEvent like this function's other input checks, not decodeStrict's NotUtf8.
  try {
    STRICT_UTF8.decode(text);
  } catch (cause) {
    throw new StoreError("InvalidEvent", "the extracted text is not valid UTF-8", { cause });
  }
  const bytes = text.byteLength;
  if (outline.bytes !== bytes) {
    throw invalidEvent("the outline does not describe a text of this length", {
      bytes,
      outlineBytes: typeof outline.bytes === "number" ? outline.bytes : null,
    });
  }
  // Integers first: a fraction or NaN reads text[offset] as undefined, which isCharBoundary treats as a boundary.
  const entries: Boundary[] = [];
  const sections: readonly unknown[] = outline.sections;
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    if (typeof s !== "object" || s === null) throw invalidEvent("an outline section must be an object", { section: i });
    const { start, end } = s as OutlineSection;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || end > bytes) {
      throw invalidEvent("an outline section must satisfy 0 <= start <= end <= bytes", { section: i, bytes });
    }
    if (!isCharBoundary(text, start) || !isCharBoundary(text, end)) {
      throw invalidEvent("an outline section does not fall on character boundaries", { section: i, start, end });
    }
    entries.push({ start, section: i });
  }
  entries.sort((a, b) => a.start - b.start || a.section - b.section);
  const boundaries: Boundary[] = [];
  for (const e of entries) {
    if (boundaries.at(-1)?.start === e.start) {
      boundaries[boundaries.length - 1] = e;
    } else {
      boundaries.push(e);
    }
  }
  return boundaries;
}

/**
 * Offsets are local to `segment`; add `base` when emitting a chunk. Pieces are contiguous, so the next piece starts at
 * `end` and addPiece needs only its ending offset.
 */
type Packer = {
  segment: Uint8Array;
  base: number;
  section: number;
  start: number;
  end: number;
  out: Chunk[];
  limit: number;
};

/**
 * A run of two or more `\n` ends a subsegment. Newlines before the segment's start do not count; that matters only for
 * external outlines whose boundaries are not at line starts.
 */
function chunkSegment(text: Uint8Array, a: number, b: number, section: number, out: Chunk[], limit: number): void {
  const segment = text.subarray(a, b);
  const length = segment.byteLength;
  const p: Packer = { segment, base: a, section, start: 0, end: 0, out, limit };
  let smallStart = 0;
  let i = 0;
  while (i < length) {
    const lf = segment.indexOf(LF, i);
    if (lf === -1) break;
    let j = lf + 1;
    while (j < length && segment[j] === LF) j++;
    if (j - lf >= 2 && j < length) {
      addSmallSegment(p, smallStart, j);
      if (out.length >= limit) return;
      smallStart = j;
    }
    i = j;
  }
  addSmallSegment(p, smallStart, length);
  if (out.length < limit) finishChunk(p);
}

/** An oversized subsegment splits after each `\n`; the newline belongs to the preceding line. */
function addSmallSegment(p: Packer, s: number, e: number): void {
  if (e - s <= CHUNK_MAX_BYTES) {
    addPiece(p, e);
    return;
  }
  let lineStart = s;
  while (lineStart < e) {
    const lf = p.segment.indexOf(LF, lineStart);
    const lineEnd = lf === -1 || lf >= e ? e : lf + 1;
    addLine(p, lineStart, lineEnd);
    if (p.out.length >= p.limit) return;
    lineStart = lineEnd;
  }
}

/**
 * In validated UTF-8 a boundary lies at most 3 bytes back, so reaching c without one is a core bug: throw rather than
 * emit an empty slice and loop forever.
 */
function addLine(p: Packer, l: number, e: number): void {
  let c = l;
  while (e - c > CHUNK_MAX_BYTES) {
    let k = c + CHUNK_MAX_BYTES;
    while (k > c && !isCharBoundary(p.segment, k)) k--;
    if (k === c) throw new InternalError("no character boundary within CHUNK_MAX_BYTES of a cut");
    addPiece(p, k);
    if (p.out.length >= p.limit) return;
    c = k;
  }
  addPiece(p, e);
}

function addPiece(p: Packer, pieceEnd: number): void {
  if (p.end > p.start && pieceEnd - p.start > CHUNK_MAX_BYTES) {
    finishChunk(p);
    p.start = p.end;
  }
  p.end = pieceEnd;
}

function finishChunk(p: Packer): void {
  const { segment, start, end } = p;
  if (end <= start) return;
  let i = start;
  while (i < end) {
    const byte = segment[i];
    if (byte !== SPACE && byte !== TAB && byte !== LF) break;
    i++;
  }
  if (i === end) return;
  p.out.push({ ordinal: p.out.length, start: p.base + start, end: p.base + end, section: p.section });
}

/**
 * Outermost title first. The end check excludes earlier sections that ended before this one began: they are not ancestors.
 * Indexed heading text and search-result headings both use this path, so they share the title clip.
 */
export function headingPath(outline: Outline, section: number): string[] {
  if (section === -1) return [];
  if (typeof outline !== "object" || outline === null || !Array.isArray(outline.sections)) {
    throw invalidEvent("the outline must be an object with a sections array");
  }
  const sections = outline.sections;
  const target = Number.isInteger(section) ? sections[section] : undefined;
  if (target === undefined) {
    throw invalidEvent("section must be -1 or the index of a section of the outline", {
      sections: sections.length,
      // JSON cannot represent NaN or infinity (ErrorDetails must survive JSON logging unchanged); record null.
      section: Number.isFinite(section) ? section : null,
    });
  }
  const path = [clipTitle(target.title)];
  let level = target.level;
  for (let j = section - 1; j >= 0 && level > 1; j--) {
    const s = sections[j];
    if (s !== undefined && s.level < level && s.end > target.start) {
      path.push(clipTitle(s.title));
      level = s.level;
    }
  }
  return path.reverse();
}

/** A lone surrogate counts as 3 bytes (UTF-8 encodes it as U+FFFD). Inspects at most 201 code points of any title. */
export function clipTitle(title: string): string {
  if (title.length * 3 <= HEADING_TITLE_MAX_BYTES) return title;
  let bytes = 0;
  let end = 0;
  for (const c of title) {
    const point = c.codePointAt(0) ?? 0;
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes + size > HEADING_TITLE_MAX_BYTES) return title.slice(0, end);
    bytes += size;
    end += c.length;
  }
  return title;
}
