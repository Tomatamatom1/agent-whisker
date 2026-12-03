// Split extracted text and outlines into full-text search chunks.
// Ranges must end on UTF-8 character boundaries; changing chunking rules requires a revision bump to rebuild the derived index.
import { InternalError, invalidEvent, StoreError } from "./errors.ts";
import { isCharBoundary, type Outline, type OutlineSection, STRICT_UTF8 } from "./extract.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/**
 * Chunking revision. Increment for any rule change (including constants such as CHUNK_MAX_BYTES) or changes to
 * heading text assembly (headingText in index-db.ts): index-db.ts stores it as index_meta.chunker_rev and rebuilds
 * the whole index when it differs from the code's revision.
 * - c1: original chunking rules, with document title and heading path as heading text.
 * - c2: heading text also includes the source filename without its extension; chunking itself is unchanged.
 */
export const CHUNKER_REV = "c2";

/**
 * Maximum chunk size: 2000 UTF-8 bytes of extracted text, not characters.
 * Like fusion constants and weights, this is a starting point, tunable once the evaluation set exists;
 * changing it requires incrementing CHUNKER_REV.
 */
export const CHUNK_MAX_BYTES = 2000;

/**
 * Maximum bytes per title in a heading path: 200 UTF-8 bytes, clipped at a character boundary.
 *
 * Each chunk's heading text includes the document title and ancestor section titles, stored and tokenized separately for each chunk.
 * Titles have no length limit (the foundation outline only requires well-formed Unicode), so a long ancestor title repeats in every
 * descendant section and chunk. For example, a 256 KiB top-level title above 20,000 subsections requires over ten GB of indexing memory
 * and just as many copies in the index. Clipping each title to 200 bytes bounds a chunk's heading text to eight titles
 * (document title, six levels and, since c2, the source filename stem), comparable to its body (at most 2000 bytes).
 * 200 bytes hold 66 Chinese characters or 200 English letters; normal titles do not reach that limit.
 */
export const HEADING_TITLE_MAX_BYTES = 200;

/**
 * A chunk: byte range [start, end) in extracted UTF-8 text.
 *
 * - `ordinal`: consecutive zero-based chunk number within the document, in ascending start order.
 *   Assigned after discarding whitespace-only chunks, so there are no gaps.
 * - `start`, `end`: byte offsets, 0 <= start < end <= text byte length, end - start <= CHUNK_MAX_BYTES.
 *   Both are character boundaries, so `textBytes.subarray(start, end)` always decodes directly.
 *   Chunks are neither empty nor composed only of spaces, tabs, and `\n`.
 * - `section`: index in `outline.sections` (the largest index when multiple sections share a start).
 *   The text before the first heading has no section and uses -1. text@1 outlines have no sections, so all chunks use -1.
 */
export type Chunk = { ordinal: number; start: number; end: number; section: number };

// Only these three bytes count as whitespace (a chunk of nothing else is dropped): space, tab, and `\n`. Form feed,
// U+00A0, and U+3000 do not.
const LF = 0x0a;
const TAB = 0x09;
const SPACE = 0x20;

/**
 * A segment's starting offset and section.
 */
type Boundary = { start: number; section: number };

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/**
 * Validate that outline and text agree, then split the text into chunks.
 *
 * Parameters:
 * - `textBytes`: extracted UTF-8 text (the extracted-text blob's contents), left unchanged.
 * - `outline`: usually parsed from outline text with parseOutline. Reads only `bytes` and each section's `start` and `end`
 *   (only headingPath uses titles and levels). Left unchanged.
 * Returns chunks in ascending start order with consecutive ordinals from 0. Empty or whitespace-only text returns an empty array.
 * Deterministic, with no side effects, clock reads, or environment reads. No caller transaction or lock required
 * (index-db.ts calls it outside transactions).
 *
 * Throws StoreError("InvalidEvent") before producing any chunks if:
 * - text is not valid UTF-8;
 * - `outline.bytes` differs from the text's byte length;
 * - a section's start or end is not an integer, violates 0 <= start <= end <= byte length, or splits a character;
 * - argument types are wrong (text is not Uint8Array, outline is not an object, sections is not an array, or a section is not an object).
 * Throws InternalError only for a core bug (no character boundary found while splitting a line; validated text cannot cause this).
 *
 * Complexity: O(bytes + sections × log sections). Even 64 MiB text is scanned linearly.
 */
export function chunkDocument(textBytes: Uint8Array, outline: Outline): Chunk[] {
  return chunkDocumentUpTo(textBytes, outline, Number.POSITIVE_INFINITY);
}

/**
 * Return only the first non-whitespace chunk, or undefined if none; full-text/outline validation, errors, and side effects match chunkDocument.
 */
export function firstDocumentChunk(textBytes: Uint8Array, outline: Outline): Chunk | undefined {
  return chunkDocumentUpTo(textBytes, outline, 1)[0];
}

function chunkDocumentUpTo(textBytes: Uint8Array, outline: Outline, limit: number): Chunk[] {
  const boundaries = checkFit(textBytes, outline);
  const out: Chunk[] = [];
  // Each pair of adjacent hard boundaries encloses a segment, as do the document edges and the nearest boundaries. Skip empty segments.
  // The initial segment exists only if the first boundary is not 0; it has no section, so uses -1. A boundary at 0 makes it empty and skipped.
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
 * Run the three initial validations, then return hard boundaries with distinct starts in ascending order, each carrying its section.
 *
 * When sections share a start (outlines only require nondecreasing starts, so external outlines may do this), use the largest section index.
 * A section starting at the text's end is also a hard boundary; its following segment is empty and produces no chunks.
 *
 * Why sort: parseOutline guarantees nondecreasing starts, so V8 scans this already-sorted input only once (at most 100,000 sections).
 * But the definition "a segment's section starts at its starting offset" does not itself require ordering. Sorting makes the result depend
 * only on that definition, not another module's guarantees. Sort by (start, index) so deduplication retains the largest index.
 */
function checkFit(text: Uint8Array, outline: Outline): Boundary[] {
  if (!(text instanceof Uint8Array)) throw invalidEvent("the extracted text must be a Uint8Array");
  if (typeof outline !== "object" || outline === null || !Array.isArray(outline.sections)) {
    throw invalidEvent("the outline must be an object with a sections array");
  }
  // Validate UTF-8 with extract.ts's decoder, but report InvalidEvent like this function's other input checks, not
  // decodeStrict's NotUtf8. Discard the decoded string; only whether decoding throws matters.
  try {
    STRICT_UTF8.decode(text);
  } catch (cause) {
    throw new StoreError("InvalidEvent", "the extracted text is not valid UTF-8", { cause });
  }
  // Check that outline.bytes equals the text's byte length.
  const bytes = text.byteLength;
  if (outline.bytes !== bytes) {
    throw invalidEvent("the outline does not describe a text of this length", {
      bytes,
      outlineBytes: typeof outline.bytes === "number" ? outline.bytes : null,
    });
  }
  // Check each section endpoint is in range and on a character boundary. Check integers first: fractions or NaN read text[offset] as undefined,
  // which isCharBoundary treats as a boundary (it requires callers to validate ranges first).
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
 * Per-segment chunk assembly state. Offsets are local to the `segment` view; add `base` when emitting a chunk.
 *
 * - Current chunk is [start, end), empty when start === end.
 * - Pieces are contiguous and exactly cover the segment, so the next piece starts at `end`; addPiece needs only its ending offset.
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
 * Chunk a nonempty segment [a, b) whose endpoints are character boundaries: split into subsegments, break into pieces, then pack chunks.
 * finishChunk discards whitespace-only chunks and assigns ordinals. Append chunks to `out` in ascending start order.
 *
 * A run of two or more `\n` creates one subsegment boundary after the run. A boundary at the segment's end produces no empty subsegment.
 * Count newlines only within this segment, excluding any `\n` before its start ("split each segment on blank lines").
 * In markdown@1 outlines every section starts at a heading line's initial `#`, so counting across segments would give the same result;
 * the distinction matters only for external outlines whose boundaries are not at line starts.
 */
function chunkSegment(text: Uint8Array, a: number, b: number, section: number, out: Chunk[], limit: number): void {
  const segment = text.subarray(a, b);
  const length = segment.byteLength;
  const p: Packer = { segment, base: a, section, start: 0, end: 0, out, limit };
  let smallStart = 0;
  let i = 0;
  // Each iteration advances i past the found `\n`, or exits if none; at most length iterations.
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

/**
 * First split a nonempty subsegment [s, e) (local offsets): it is one piece if at most CHUNK_MAX_BYTES;
 * otherwise split after each `\n` into lines (the newline belongs to the preceding line), with the last line ending at e.
 */
function addSmallSegment(p: Packer, s: number, e: number): void {
  if (e - s <= CHUNK_MAX_BYTES) {
    addPiece(p, e);
    return;
  }
  let lineStart = s;
  // lineStart strictly advances each iteration, at most e - s times. A subsegment ends at the segment end or immediately after `\n`,
  // so a newline found from lineStart cannot pass e; if it does (or none is found), the line ends at e.
  while (lineStart < e) {
    const lf = p.segment.indexOf(LF, lineStart);
    const lineEnd = lf === -1 || lf >= e ? e : lf + 1;
    addLine(p, lineStart, lineEnd);
    if (p.out.length >= p.limit) return;
    lineStart = lineEnd;
  }
}

/**
 * Then split a nonempty line [l, e) (local offsets): it is one piece if at most CHUNK_MAX_BYTES; otherwise split into slices.
 * Each slice starts where the previous one ended and ends at the last character boundary at or before its start + CHUNK_MAX_BYTES.
 * The final slice is the remainder once it fits within CHUNK_MAX_BYTES.
 *
 * To find a boundary, scan backwards: c is a character boundary (line start follows `\n` or starts the segment; later starts reuse the
 * previous boundary), text is valid UTF-8, and characters occupy at most 4 bytes. Retreat at most 3 bytes from c + CHUNK_MAX_BYTES;
 * the slice cannot be empty. Reaching c without a boundary means a core bug (unvalidated text): throw InternalError rather than
 * emitting an empty slice and looping forever.
 */
function addLine(p: Packer, l: number, e: number): void {
  let c = l;
  // c strictly advances each iteration (k > c); at most (e - l) / (CHUNK_MAX_BYTES - 3) iterations.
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

/**
 * Pack all pieces (subsegments, lines, or slices) identically: if the current chunk is nonempty and adding this piece would exceed
 * CHUNK_MAX_BYTES, finish it and start a new chunk; then add the piece.
 * The piece is [p.end, pieceEnd), since pieces are contiguous. Thus an oversized subsegment's first line can join the current chunk,
 * and its last line can share a chunk with the next subsegment. Each piece fits CHUNK_MAX_BYTES, so a newly started chunk does too.
 */
function addPiece(p: Packer, pieceEnd: number): void {
  if (p.end > p.start && pieceEnd - p.start > CHUNK_MAX_BYTES) {
    finishChunk(p);
    p.start = p.end;
  }
  p.end = pieceEnd;
}

/**
 * Finish the current chunk: discard it if it contains only spaces, tabs, and `\n`, then number retained chunks.
 * Chunks are produced in ascending start order (segments are split and pieces packed in order), so the ordinal is out's current length,
 * giving 0 through n-1 without gaps. Whitespace checks stop at the first non-whitespace byte; nonoverlapping chunks keep total work linear.
 */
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

// ---------------------------------------------------------------------------
// Chunk headings
// ---------------------------------------------------------------------------

/**
 * A chunk's heading path: its section title and ancestor titles, outermost first.
 *
 * Section -1 (a chunk in no section) has an empty path. Otherwise start at section i with its title and level = sections[i].level.
 * Walk backwards from i-1 to 0; when a section has a smaller level and end greater than section i's start, prepend its title and adopt its level.
 * The end check excludes sections that ended before section i began: they do not contain it and are not ancestors.
 *
 * Parameters:
 * - `outline`: the outline used to chunk this document. Reads section level, title, start, and end without modifying them.
 * - `section`: the chunk's section, -1 or an integer from 0 through sections.length - 1.
 * Returns a new array, outermost title first and this section's title last. Titles may be empty (such as `# `).
 * Every title passes through clipTitle, retaining only the prefix within HEADING_TITLE_MAX_BYTES. Both indexed heading text and search-result
 * headings use this path, so they share the same limit. At most six levels, strictly decreasing at each addition, mean at most six elements.
 * No side effects. Throws StoreError("InvalidEvent") if section is neither -1 nor a valid index (out of range, negative, fractional, NaN,
 * or not a number), or outline has no sections array.
 *
 * Complexity: O(i). Stop at level 1: parseOutline guarantees levels 1 through 6, so no earlier section can add another title.
 * Stopping early preserves the result. index-db.ts computes this only once per section's chunks.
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
  // Collect inside out, then reverse: same result as unshift without moving array contents on every addition.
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

/**
 * Clip a title to HEADING_TITLE_MAX_BYTES of UTF-8: return unchanged if it fits, otherwise keep a prefix ending at a code-point boundary
 * (without splitting a character or surrogate pair).
 *
 * `title`: any string. Outline titles are well-formed Unicode; a lone surrogate, if present, counts as 3 bytes (UTF-8 encodes it as U+FFFD).
 * Returns the clipped string. No errors or side effects.
 * Bounded work: use code-unit count to accept short strings first (at most 3 bytes per unit); for long strings count bytes by code point
 * until the limit is exceeded, inspecting at most 201 code points regardless of title length.
 * headingPath uses this for every path title; headingText in index-db.ts also uses it for the document title, which is repeated in every chunk.
 */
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
