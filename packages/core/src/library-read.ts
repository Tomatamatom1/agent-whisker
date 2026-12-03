// A pinned version of a document and what store.readSection reads from it: one locator (a chunk, page or section, each
// widened by neighbours in its own unit, a returned next, or a byte range; given several, the first in a fixed order,
// the others reported as ignored), or none for the text from its start, and the outline when asked. One state read
// pins the version and its blob hashes and the blobs are read after it commits, so a newer version cannot enter a
// result mid-read; chunk reads recompute chunk boundaries from the pinned blobs and never depend on the index.
// The read holds the view itself: the scopes in order, the tier, and a removed document left out for every version,
// as listings leave it out.

import type { DatabaseSync } from "node:sqlite";
import { getBlob } from "./blobs.ts";
import { type Chunk, chunkDocument } from "./chunk.ts";
import type { CallContext } from "./context.ts";
import { asArgumentCheck, invalidArgument, StoreError } from "./errors.ts";
import { checkCharRange, decodeStrict, isCharBoundary, type Outline, parseOutline } from "./extract.ts";
import { hasPages } from "./extractors.ts";
import { checkDocId, checkTier, isDocId, type Tier } from "./ids.ts";
import { checkScopes } from "./library-filters.ts";
import { type PageSpan, pageBounds, pageBreaks, pageCount, pagesOf } from "./pages.ts";
import { readState } from "./state.ts";
import { checkBudget, checkIntegerFrom, checkQueryObject, firstLocator, growWindow } from "./validation.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/** Accepted explicit document version: full hash or cursor-length prefix. */
const VERSION_PATTERN = /^(?:[0-9a-f]{12}|[0-9a-f]{64})$/;

/**
 * readSection maxBytes: default 16384, no maximum, for the same reason as the catalog limit. A smaller value than 4,
 * the largest UTF-8 character, is raised to it (ReadSectionResult.raisedMaxBytes).
 */
const SECTION_MIN_BYTES = 4;
const SECTION_DEFAULT_BYTES = 16_384;

/**
 * Arguments to store.readSection. A read uses one locator: from, a byte range (start, end or both), chunk, page or
 * section, the first given in that order (with wholeChunks the byte range comes last), the others ignored; none reads
 * from the start of the text. before and after widen chunk, page and section in their own unit and are ignored beside
 * any other locator or none. Only these fifteen fields are allowed.
 */
export type ReadSectionQuery = {
  /** Find the document in this order, using the first match: 1 through 8 scopes, with the same rules as CatalogQuery.scopes. */
  scopes: readonly string[];
  /** Document ID, `d<tier letter>_…`. */
  docId: string;
  /** View to read from. */
  maxTier: Tier;
  /**
   * Version to read, 64 lowercase hex characters; defaults to the current version at state-read time, or with from to
   * the version from was returned for, which version must then match.
   */
  version?: string;
  /**
   * Zero-based outline section index, a non-negative integer; reads that section's [start, end). With before/after, the
   * sections around it in outline order as one range, from the first one's start to the furthest end among them.
   */
  section?: number;
  /** Starting byte offset in extracted UTF-8 text, an integer; defaults to 0. With end, a byte range (the CLI's). */
  start?: number;
  /** Exclusive ending offset, an integer; defaults to text end. */
  end?: number;
  /**
   * With a byte range: read the whole chunks that hold its bytes instead of the bytes themselves, as a chunk read of
   * the first of them with after reaching the last (MCP's start and end, offsets copied from a search hit), and put the
   * range last among the locators, after from, chunk, page and section. A range outside the text is then
   * InvalidArgument saying what to pass. Default false: the exact bytes, right after from (the CLI's --start/--end).
   */
  wholeChunks?: boolean;
  /**
   * One-based physical PDF page number; reads that page's extracted text, without the page breaks around it. Only
   * PDF-converted documents support page reads. With before/after, the pages around it as one range, the page breaks
   * between them included.
   */
  page?: number;
  /**
   * Zero-based chunk ordinal (SearchHit.ordinal); reads that chunk, cut exactly on chunk boundaries recomputed from the
   * version's text and outline. With before/after, its neighbouring chunks too (chunkWindow).
   */
  chunk?: number;
  /**
   * A next returned by an earlier readSection, unchanged: reads on from where that read stopped to the end of what it
   * was asked for, in the version it read.
   */
  from?: string;
  /** With chunk, page or section: how many chunks, pages or sections before it to include; default 0, no maximum. */
  before?: number;
  /** With chunk, page or section: how many chunks, pages or sections after it to include; default 0, no maximum. */
  after?: number;
  /**
   * Maximum bytes for this read: an integer, default 16384, no maximum, raised to 4 when smaller. A longer range is
   * cut (next).
   */
  maxBytes?: number;
  /** Include the parsed outline when true; default false. With no locator, the outline alone, without text. */
  outline?: boolean;
};

/** Result of store.readSection. */
export type ReadSectionResult = {
  docId: string;
  /** Scope where the document was found: the first in scopes containing it. */
  scope: string;
  /** Version actually read. Pass it back unchanged to read the same version over multiple calls. */
  version: string;
  /** Starting byte offset of the range. */
  start: number;
  /** Exclusive ending offset after truncation. */
  end: number;
  /** Text decoded from [start, end). */
  text: string;
  /** Whether maxBytes cut the selected range (for a chunk read, the chunks chosen) at a character boundary. */
  more: boolean;
  /**
   * Present only when the read stopped before the end of what was asked (more, or a window that left out the chunks,
   * pages or sections after it): pass it as from to read on. `<start>-<end>@<version prefix>`: the byte range still
   * to read, and the first NEXT_VERSION_CHARS characters of version.
   */
  next?: string;
  /** Total extracted-text byte count. */
  bytes: number;
  /**
   * Present only when outline is true: this version's parsed outline. In an outline read without a locator its
   * sections are cut to maxBytes (outlineWithin), and outlineOmitted counts those left out.
   */
  outline?: Outline;
  /**
   * Present only on an outline read without a locator whose sections, as JSON, are longer than maxBytes: how many
   * sections at the end were left out; the leading ones kept fit maxBytes as JSON.
   */
  outlineOmitted?: number;
  /**
   * Physical PDF pages spanned by [start, end), one-based. Present only for PDF-converted documents, whether read by section, range, or page.
   * For an untruncated page read, both numbers equal that page.
   */
  pages?: PageSpan;
  /**
   * Present only for chunk reads: the first and last chunk ordinals returned and the version's chunk count. More chunks
   * exist before when first > 0 and after when last < count - 1. omitted is present only when maxBytes left out
   * requested chunks: how many on each side of the returned ones (the requested chunk itself is never left out; when it
   * alone exceeds maxBytes it is cut and more is true).
   */
  chunks?: ChunkWindow;
  /**
   * Present only for a page or section window that maxBytes left requested pages or sections out of: how many on each
   * side of the returned ones, as chunks.omitted counts chunks. The page or section asked for is never left out.
   */
  omitted?: { before: number; after: number };
  /**
   * Present only when the query gave arguments the read did not use: the locators after the one used, in the order
   * from, start, end, chunk, page, section (with wholeChunks from, chunk, page, section, start, end), then before and
   * after where they have no unit (with from, a byte range or no locator).
   */
  ignored?: string[];
  /** Present only when maxBytes was below SECTION_MIN_BYTES: the minimum, which the read used instead. */
  raisedMaxBytes?: number;
};

/** Chunks a chunk read returns: first and last ordinals, the version's chunk count, and requested chunks left out. */
type ChunkWindow = { first: number; last: number; count: number; omitted?: { before: number; after: number } };

// ---------------------------------------------------------------------------
// readSection
// ---------------------------------------------------------------------------

const SECTION_FIELDS: ReadonlySet<string> = new Set([
  "scopes",
  "docId",
  "maxTier",
  "version",
  "section",
  "start",
  "end",
  "wholeChunks",
  "page",
  "chunk",
  "from",
  "before",
  "after",
  "maxBytes",
  "outline",
]);

/**
 * Version characters a next carries: 12 (48 bits). Within one document's few versions a clash is not to be expected,
 * and a model copies 12 characters more reliably than 64; a clash is refused, asking for version as well.
 */
const NEXT_VERSION_CHARS = 12;

/** A next as readSection writes it: canonical decimal offsets, start below end, and the version's first characters. */
const NEXT_PATTERN = new RegExp(`^(0|[1-9][0-9]{0,15})-([1-9][0-9]{0,15})@([0-9a-f]{${NEXT_VERSION_CHARS}})$`);

/** A parsed next: the byte range [start, end) still to read, and the prefix of the version it was returned for. */
type Continuation = { start: number; end: number; version: string };

/**
 * checkReadSectionQuery result: defaults filled; locator names the locator used, if any, and of section, start, end,
 * page, chunk and from only its own fields are set. wholeChunks is true only when the byte range is the locator used.
 * ignored and raised are what ReadSectionResult reports.
 */
type CheckedSectionQuery = {
  scopes: string[];
  docId: string;
  maxTier: Tier;
  version: string | undefined;
  locator: "chunk" | "page" | "section" | "from" | "start/end" | undefined;
  section: number | undefined;
  start: number | undefined;
  end: number | undefined;
  wholeChunks: boolean;
  page: number | undefined;
  chunk: number | undefined;
  from: Continuation | undefined;
  before: number;
  after: number;
  maxBytes: number;
  outline: boolean;
  ignored: string[];
  raised: boolean;
};

/** Pinned by the state read: matching scope, version, its two blob hashes, and extractor name (which determines page support). */
type PinnedVersion = {
  scope: string;
  version: string;
  textHash: string;
  outlineHash: string;
  extractor: string;
  bytes: number;
};

/**
 * State-query result: found, or why not: three NoSuchDocument cases differing only in the error message, and a from
 * whose version prefix names no version of the document, or several.
 */
type Lookup =
  | { found: PinnedVersion }
  | { missing: "document" | "no-version" | "version" | "from" | "ambiguous"; scope?: string };

/**
 * outline with as many leading sections as fit maxBytes when the sections are written as JSON (the array, brackets and
 * commas counted, as a tool answer carries them), and how many were left out; the outline itself when they all fit.
 * Pure.
 */
function outlineWithin(outline: Outline, maxBytes: number): { outline: Outline; omitted: number } {
  if (Buffer.byteLength(JSON.stringify(outline.sections)) <= maxBytes) return { outline, omitted: 0 };
  let used = 2;
  let kept = 0;
  for (const section of outline.sections) {
    const size = Buffer.byteLength(JSON.stringify(section)) + (kept === 0 ? 0 : 1);
    if (used + size > maxBytes) break;
    used += size;
    kept++;
  }
  return {
    outline: { ...outline, sections: outline.sections.slice(0, kept) },
    omitted: outline.sections.length - kept,
  };
}

/**
 * The handle's store.readSection(query): read one pinned version by one locator. Steps:
 *
 * 1. Validate the arguments (checkReadSectionQuery) and choose the locator used; invalid input throws InvalidArgument
 *    before anything is read.
 * 2. Pin the version in one state read (pinVersion): the requested one, the one from names, or the current one. A
 *    removed document is not found, as one that does not exist, whatever version is asked; an older version of one
 *    that is listed stays readable. SectionObserver.afterStateRead runs after this read.
 * 3. Read the outline when a chunk or section read or outline needs it; outline without a locator returns here, its
 *    sections cut to maxBytes (outlineWithin).
 * 4. Select the range and where what was asked ends: a chunk, page or section window filled from the unit asked for
 *    outward (chunkWindow, growWindow; by whole chunks, the window of the chunks that hold the range, heldChunks), the
 *    range from names, or a byte range whose split characters widen.
 * 5. Check the range (checkCharRange), cut it at maxBytes on a character boundary (lastBoundary), decode it, and set
 *    next when the returned text ends before what was asked does.
 *
 * Error order: arguments (InvalidArgument) → document/version (NoSuchDocument; InvalidArgument for from) → blobs
 * (MissingBlob, CorruptBlob, StorageFailed for a blob file that cannot be read; outline decoding NotUtf8,
 * noncanonical outline InvalidEvent) → section index, page,
 * chunk, from range or range read by whole chunks (InvalidArgument; chunking InvalidEvent) → range (NotACharBoundary)
 * → truncation/decoding
 * (NotUtf8). Section indexes and pages follow blob reads because outline/text must be read to know section/page
 * counts. Also throws Busy for a state.db write-lock timeout, and hook errors unchanged.
 *
 * Returns ReadSectionResult, with ignored and raisedMaxBytes when they apply. Each refusal's message ends with what to
 * pass instead. Takes no journal.db write lock; writes neither journal nor blobs. Side effect: projection catch-up
 * writes state.db.
 */
export function storeReadSection(ctx: CallContext, query: ReadSectionQuery): ReadSectionResult {
  const q = asArgumentCheck(() => checkReadSectionQuery(query));
  // Pin the version in one state read.
  const lookup = readState(ctx, (db) => pinVersion(db, q));
  if (!("found" in lookup)) throw lookupError(q, lookup);
  const pinned = lookup.found;
  ctx.observers?.section?.afterStateRead?.();

  // Read the outline when needed.
  const outline =
    q.section !== undefined || q.chunk !== undefined || q.wholeChunks || q.outline
      ? parseOutline(decodeStrict(getBlob(ctx.paths.blobs, pinned.outlineHash)))
      : null;
  if (q.outline && outline !== null && q.locator === undefined) {
    const within = outlineWithin(outline, q.maxBytes);
    return {
      docId: q.docId,
      scope: pinned.scope,
      version: pinned.version,
      start: 0,
      end: 0,
      text: "",
      more: false,
      bytes: pinned.bytes,
      outline: within.outline,
      ...(within.omitted === 0 ? {} : { outlineOmitted: within.omitted }),
      ...adjustments(q),
    };
  }
  const text = getBlob(ctx.paths.blobs, pinned.textHash);

  // Select and validate the range, and where what was asked ends.
  const paged = hasPages(pinned.extractor);
  const breaks = paged ? pageBreaks(text) : [];
  let start: number;
  let end: number;
  let asked: number;
  let window: ChunkWindow | undefined;
  let omitted: { before: number; after: number } | undefined;
  if ((q.chunk !== undefined || q.wholeChunks) && outline !== null) {
    const chunks = chunkDocument(text, outline);
    // A byte range read by whole chunks is the chunk read heldChunks chooses for it.
    const { chunk, after } = q.chunk !== undefined ? { chunk: q.chunk, after: q.after } : heldChunks(chunks, text, q);
    window = chunkWindow(chunks, chunk, q.before, after, q.maxBytes);
    start = chunks[window.first]?.start ?? 0;
    end = chunks[window.last]?.end ?? 0;
    asked = chunks[Math.min(window.count - 1, chunk + after)]?.end ?? end;
  } else if (q.page !== undefined) {
    if (!paged) {
      throw new StoreError(
        "InvalidArgument",
        `document ${q.docId} has no pages: it was not converted from a PDF; read it by chunk or section instead`,
        { details: { page: q.page, pages: 0 } },
      );
    }
    const pages = pageCount(text, breaks);
    if (q.page > pages) {
      throw new StoreError(
        "InvalidArgument",
        `page ${q.page} is out of range: document ${q.docId} has ${countOf(pages, "page")}; ${
          pages === 1 ? "pass page 1" : `pass a page from 1 to ${pages}`
        }`,
        { details: { page: q.page, pages } },
      );
    }
    // The page window grows from the page asked for, so the budget goes to it first (growWindow).
    const bounds = (page: number) => pageBounds(text, breaks, page) ?? { start: 0, end: 0 };
    const lowest = Math.max(1, q.page - q.before);
    const highest = Math.min(pages, q.page + q.after);
    const pick = growWindow(q.page, lowest, highest, (a, b) => bounds(b).end - bounds(a).start, q.maxBytes);
    start = bounds(pick.first).start;
    end = bounds(pick.last).end;
    asked = bounds(highest).end;
    omitted = omittedOf(lowest, highest, pick.first, pick.last);
  } else if (q.section !== undefined) {
    const sections = outline?.sections ?? [];
    if (sections[q.section] === undefined) {
      const count = sections.length;
      throw new StoreError(
        "InvalidArgument",
        `section ${q.section} is out of range: document ${q.docId} ${
          count === 0
            ? "has no sections; read it by chunk instead"
            : `has ${countOf(count, "section")}; ${count === 1 ? "pass section 0" : `pass a section from 0 to ${count - 1}`} (an outline read lists them)`
        }`,
        { details: { section: q.section, sections: count } },
      );
    }
    const at = q.section;
    const lowest = Math.max(0, at - q.before);
    const highest = Math.min(sections.length - 1, at + q.after);
    // Sections nest, so the last one in outline order may end before an earlier one that contains it: a window ends
    // at the furthest end among its sections. Every window holds at, so that end is the larger of the furthest end
    // from its first section to at (below) and from at to its last section (above). What was asked ends at the
    // furthest end among all the sections asked for, also a parent the budget left out before at.
    const below: number[] = [];
    for (let i = at, far = 0; i >= lowest; i--) below[i - lowest] = far = Math.max(far, sections[i]?.end ?? 0);
    const above: number[] = [];
    for (let i = at, far = 0; i <= highest; i++) above[i - at] = far = Math.max(far, sections[i]?.end ?? 0);
    const furthest = (a: number, b: number) => Math.max(below[a - lowest] ?? 0, above[b - at] ?? 0);
    const pick = growWindow(at, lowest, highest, (a, b) => furthest(a, b) - (sections[a]?.start ?? 0), q.maxBytes);
    start = sections[pick.first]?.start ?? 0;
    end = furthest(pick.first, pick.last);
    asked = furthest(lowest, highest);
    omitted = omittedOf(lowest, highest, pick.first, pick.last);
  } else if (q.from !== undefined) {
    ({ start, end } = q.from);
    if (end > text.byteLength || !isCharBoundary(text, start) || !isCharBoundary(text, end)) {
      throw fromInvalid(`bytes ${start}-${end} do not fit version ${pinned.version} of document ${q.docId}`);
    }
    asked = end;
  } else {
    start = q.start ?? 0;
    end = q.end ?? text.byteLength;
    if (
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      start >= 0 &&
      start <= end &&
      end <= text.byteLength
    ) {
      start = characterStart(text, start);
      end = characterEnd(text, end);
    }
    asked = end;
  }
  // Only a byte range widens a split character. Section and page ranges are checked strictly: text and outline are
  // separate blobs, and an external version may pair mismatched ones, so a split there is an error.
  checkCharRange(text, start, end);

  // Truncate the range if needed.
  const more = end - start > q.maxBytes;
  const cut = more ? lastBoundary(text, start, start + q.maxBytes) : end;

  // Decode and return the result.
  const result: ReadSectionResult = {
    docId: q.docId,
    scope: pinned.scope,
    version: pinned.version,
    start,
    end: cut,
    text: decodeStrict(text.subarray(start, cut)),
    more,
    bytes: text.byteLength,
  };
  if (cut < asked) result.next = `${cut}-${asked}@${pinned.version.slice(0, NEXT_VERSION_CHARS)}`;
  if (q.outline && outline !== null) result.outline = outline;
  if (paged) result.pages = pagesOf(text, breaks, start, cut);
  if (window !== undefined) result.chunks = window;
  if (omitted !== undefined) result.omitted = omitted;
  return { ...result, ...adjustments(q) };
}

/** The ignored and raisedMaxBytes fields of a read's result, each only when it applies. Pure. */
function adjustments(q: CheckedSectionQuery): Pick<ReadSectionResult, "ignored" | "raisedMaxBytes"> {
  return {
    ...(q.ignored.length === 0 ? {} : { ignored: q.ignored }),
    ...(q.raised ? { raisedMaxBytes: SECTION_MIN_BYTES } : {}),
  };
}

/**
 * The chunk read a byte range read by whole chunks stands for:
 * the chunks that hold [start, end), start and end defaulting to the text's start and end, as the first of them and
 * how many follow it. They run from the first chunk that ends after start to the last one that starts before end; an
 * empty range, or one inside a stretch the chunker dropped, takes the chunk after it (the last chunk at the text's
 * end). Throws InvalidArgument, saying what to pass, for a range outside the text or with start after end, and for a
 * text without chunks (empty or blank), naming the offsets given. Pure.
 */
function heldChunks(
  chunks: readonly Chunk[],
  text: Uint8Array,
  q: CheckedSectionQuery,
): { chunk: number; after: number } {
  const start = q.start ?? 0;
  const end = q.end ?? text.byteLength;
  const named = [...(q.start === undefined ? [] : ["start"]), ...(q.end === undefined ? [] : ["end"])];
  if (!(start >= 0 && start <= end && end <= text.byteLength)) {
    const given = named.map((field) => `${field} ${field === "start" ? q.start : q.end}`);
    throw new StoreError(
      "InvalidArgument",
      `${given.join(" and ")} ${given.length === 1 ? "is" : "are"} out of range: document ${q.docId} has ${countOf(text.byteLength, "byte")}; pass start and end from 0 to ${text.byteLength}, start not after end, or read by chunk instead`,
      { details: { start, end, bytes: text.byteLength } },
    );
  }
  if (chunks.length === 0) {
    throw new StoreError(
      "InvalidArgument",
      `the document has no chunks: its text is empty or blank; read it without ${named.join(" and ")}`,
      { details: { start, end, chunks: 0 } },
    );
  }
  const found = chunks.findIndex((chunk) => chunk.end > start);
  const first = found === -1 ? Math.max(0, chunks.length - 1) : found;
  let last = first;
  while (last + 1 < chunks.length && (chunks[last + 1]?.start ?? end) < end) last++;
  return { chunk: first, after: last - first };
}

/** "1 page", "3 pages": a count with its noun. Pure. */
function countOf(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

/**
 * Choose the chunks a read returns: the requested chunk, then neighbours within [chunk - before, chunk + after],
 * nearest first, while the span from the first chunk's start to the last one's end stays within maxBytes (growWindow,
 * so a bound that cannot hold both neighbours keeps the cheaper one rather than always the earlier one). The span
 * includes any whitespace-only stretch between chunks that the chunker dropped, so a neighbour beyond a long blank
 * stretch costs that stretch, and is left out rather than letting the span grow past maxBytes.
 * The requested chunk is always included (the caller cuts it if it alone is larger). omitted counts the requested
 * neighbours left out on each side; it is absent when none were. Search widening uses the same rule with one
 * neighbour on each side and WIDEN_MAX_BYTES, so both stay within their byte bound for any document.
 * Throws InvalidArgument when chunk is not an ordinal of chunks, naming the count. Pure.
 */
export function chunkWindow(
  chunks: readonly Chunk[],
  chunk: number,
  before: number,
  after: number,
  maxBytes: number,
): ChunkWindow {
  const count = chunks.length;
  if (chunk >= count) {
    throw new StoreError(
      "InvalidArgument",
      count === 0
        ? "the document has no chunks: its text is empty or blank; read it without chunk"
        : `chunk ${chunk} is out of range: the document has ${countOf(count, "chunk")}; ${
            count === 1 ? "pass chunk 0" : `pass a chunk from 0 to ${count - 1}`
          }`,
      { details: { chunk, chunks: count } },
    );
  }
  const lowest = Math.max(0, chunk - before);
  const highest = Math.min(count - 1, chunk + after);
  const span = (first: number, last: number) => (chunks[last]?.end ?? 0) - (chunks[first]?.start ?? 0);
  const { first, last } = growWindow(chunk, lowest, highest, span, maxBytes);
  const omitted = omittedOf(lowest, highest, first, last);
  return { first, last, count, ...(omitted === undefined ? {} : { omitted }) };
}

/** Units of [lowest, highest] that a window [first, last] left out on each side, or undefined when none. Pure. */
function omittedOf(
  lowest: number,
  highest: number,
  first: number,
  last: number,
): { before: number; after: number } | undefined {
  const omitted = { before: first - lowest, after: highest - last };
  return omitted.before > 0 || omitted.after > 0 ? omitted : undefined;
}

/**
 * Move an offset inside a multi-byte character back to the character's first byte; return a boundary unchanged.
 * Retreats at most three bytes (the longest UTF-8 continuation); malformed text with longer runs is left for
 * checkCharRange to reject. The caller ensures 0 <= offset <= text length.
 */
function characterStart(text: Uint8Array, offset: number): number {
  let at = offset;
  while (at > 0 && offset - at < 3 && !isCharBoundary(text, at)) at--;
  return at;
}

/** Move an offset inside a multi-byte character forward past the character; same bounds as characterStart. */
function characterEnd(text: Uint8Array, offset: number): number {
  let at = offset;
  while (at < text.byteLength && at - offset < 3 && !isCharBoundary(text, at)) at++;
  return at;
}

/**
 * start and end parameters: undefined when not given; when given they must be integers (Number.isInteger), else
 * InvalidArgument `<what> must be an integer`. Range and character boundaries are checked later: a negative integer is
 * a valid number at a wrong position, which checkCharRange refuses with NotACharBoundary (the same split as extract.ts's
 * checkCharRange), and heldChunks with InvalidArgument for a range read by whole chunks.
 */
function checkOffset(value: unknown, what: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) throw invalidArgument(`${what} must be an integer`);
  return value;
}

/**
 * Validate readSection arguments, choose the locator used, and return a copy with defaults filled.
 * Throws InvalidArgument for non-plain objects, extra fields, invalid scopes/docId/maxTier, supplied version not a full hash or a cursor-length prefix,
 * supplied section not a non-negative safe integer, supplied start/end not integers, supplied page not a safe integer
 * >= 1, supplied chunk/before/after not non-negative safe integers, supplied from not a next as readSection writes it
 * (parseNext), version not starting with the prefix from carries, maxBytes not a safe integer, or supplied outline or
 * wholeChunks not boolean. Each argument is checked on its own, also when it is then ignored.
 * Of several locators the first of from, start/end, chunk, page and section (with wholeChunks from, chunk, page,
 * section, start/end) is used (firstLocator) and the others go to ignored, as do before and after beside from, a byte
 * range or no locator; a maxBytes below SECTION_MIN_BYTES is raised.
 * Negative or beyond-text integer start/end values are valid numbers at invalid positions: range checking throws
 * NotACharBoundary later (InvalidArgument with wholeChunks, heldChunks), as checkOffset says.
 */
function checkReadSectionQuery(query: unknown): CheckedSectionQuery {
  const fields = checkQueryObject(query, SECTION_FIELDS, "readSection");
  const scopes = checkScopes(fields.scopes);
  if (typeof fields.docId === "string" && !isDocId(fields.docId)) {
    throw invalidArgument("document id has the wrong format; pass one exactly as search or catalog returned it");
  }
  const docId = checkDocId(fields.docId);
  const maxTier = checkTier(fields.maxTier);
  const version = fields.version;
  if (version !== undefined && (typeof version !== "string" || !VERSION_PATTERN.test(version))) {
    throw invalidArgument("version must be a full 64-character lowercase hexadecimal hash or its 12-character prefix");
  }
  const section = fields.section;
  if (section !== undefined && (typeof section !== "number" || !Number.isSafeInteger(section) || section < 0)) {
    throw invalidArgument("section must be a non-negative integer");
  }
  const start = checkOffset(fields.start, "start");
  const end = checkOffset(fields.end, "end");
  const page = fields.page;
  if (page !== undefined && (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1)) {
    throw invalidArgument("page must be an integer from 1");
  }
  const chunk = fields.chunk === undefined ? undefined : checkIntegerFrom(fields.chunk, "chunk", 0, 0);
  const from = fields.from === undefined ? undefined : parseNext(fields.from);
  const before = checkIntegerFrom(fields.before, "before", 0, 0);
  const after = checkIntegerFrom(fields.after, "after", 0, 0);
  const wholeChunks = fields.wholeChunks === undefined ? false : fields.wholeChunks;
  if (typeof wholeChunks !== "boolean") throw invalidArgument("wholeChunks must be a boolean");
  // Exact bytes (the CLI's) are as precise as from; offsets read by whole chunks are copied from a hit beside the
  // chunk, page or section it names, which then reads what was located.
  const range = start === undefined && end === undefined ? [] : (["start/end"] as const);
  const given = [
    ...(from === undefined ? [] : (["from"] as const)),
    ...(wholeChunks ? [] : range),
    ...(chunk === undefined ? [] : (["chunk"] as const)),
    ...(page === undefined ? [] : (["page"] as const)),
    ...(section === undefined ? [] : (["section"] as const)),
    ...(wholeChunks ? range : []),
  ];
  const { locator, ignored: others } = firstLocator(given);
  // A byte range is reported by the fields given, start, end or both.
  const ignored = others.flatMap((name): string[] =>
    name === "start/end" ? ["start", "end"].filter((field) => fields[field] !== undefined) : [name],
  );
  // before and after count chunks, pages or sections; beside any other locator, or none, they have no unit.
  const windowed = locator === "chunk" || locator === "page" || locator === "section";
  if (!windowed) ignored.push(...["before", "after"].filter((name) => fields[name] !== undefined));
  if (from !== undefined && typeof version === "string" && !version.startsWith(from.version)) {
    throw invalidArgument(
      `from was returned for version ${from.version}…, not for version ${version.slice(0, NEXT_VERSION_CHARS)}…; leave out version to read on, or from to read that version`,
    );
  }
  const budget = checkBudget(fields.maxBytes, "maxBytes", SECTION_MIN_BYTES, SECTION_DEFAULT_BYTES);
  // Default only when undefined. Do not use `?? false`: that silently accepts null as false instead of reporting invalid input.
  const outline = fields.outline === undefined ? false : fields.outline;
  if (typeof outline !== "boolean") throw invalidArgument("outline must be a boolean");
  return {
    scopes,
    docId,
    maxTier,
    version,
    locator,
    section: locator === "section" ? section : undefined,
    start: locator === "start/end" ? start : undefined,
    end: locator === "start/end" ? end : undefined,
    wholeChunks: locator === "start/end" && wholeChunks,
    page: locator === "page" ? page : undefined,
    chunk: locator === "chunk" ? chunk : undefined,
    from: locator === "from" ? from : undefined,
    before: windowed ? before : 0,
    after: windowed ? after : 0,
    maxBytes: budget.bytes,
    outline,
    ignored,
    raised: budget.raised,
  };
}

/**
 * Parse a from value: a next exactly as readSection writes it (NEXT_PATTERN), with safe-integer offsets and start
 * below end. Throws InvalidArgument (fromInvalid) for anything else. Pure.
 */
function parseNext(value: unknown): Continuation {
  const match = typeof value === "string" ? NEXT_PATTERN.exec(value) : null;
  const start = Number(match?.[1]);
  const end = Number(match?.[2]);
  const version = match?.[3];
  if (version === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end) {
    const shown =
      typeof value === "string" ? JSON.stringify(value.length > 64 ? `${value.slice(0, 64)}…` : value) : typeof value;
    throw fromInvalid(`${shown} is not one`);
  }
  return { start, end, version };
}

/**
 * InvalidArgument for a from that is not a next readSection returned for this document: the message says what from
 * takes first, so the caller can tell a mistyped value from a stale one, then why this one does not fit.
 */
function fromInvalid(why: string): StoreError {
  return invalidArgument(`from takes a next returned by an earlier read of this document, unchanged; ${why}`);
}

/**
 * In scopes order, find the first scope with this document in the maxTier view and not removed (document remove sets
 * deleted; a removed document is not there for any version, as it is not listed); obtain the requested version (or the
 * one version starting with the prefix from carries, or the current one), its two blob hashes, and extractor name
 * there. If that scope lacks the version, stop: do not search later scopes, since the first matching document is the
 * one selected. db is state.db inside the projector transaction. Read-only; throws no StoreError.
 */
function pinVersion(db: DatabaseSync, query: CheckedSectionQuery): Lookup {
  const documentRow = db.prepare(
    "SELECT current_version FROM documents WHERE max_tier = ? AND scope = ? AND doc_id = ? AND deleted = 0",
  );
  const versionRow = db.prepare(
    `SELECT text_hash, outline_hash, extractor, bytes FROM versions
      WHERE max_tier = ? AND scope = ? AND doc_id = ? AND version = ?`,
  );
  for (const scope of query.scopes) {
    const doc = documentRow.get(query.maxTier, scope, query.docId);
    if (doc === undefined) continue;
    let version: string | null;
    const prefix = query.version ?? query.from?.version;
    if (query.version !== undefined && query.version.length !== NEXT_VERSION_CHARS) version = query.version;
    else if (prefix !== undefined) {
      // At most two rows tell none, one and several apart; the primary key keeps this to the document's own versions.
      const named = db
        .prepare(
          `SELECT version FROM versions
            WHERE max_tier = ? AND scope = ? AND doc_id = ? AND substr(version, 1, ?) = ? LIMIT 2`,
        )
        .all(query.maxTier, scope, query.docId, NEXT_VERSION_CHARS, prefix);
      if (named.length !== 1)
        return { missing: named.length > 1 ? "ambiguous" : query.version ? "version" : "from", scope };
      version = String(named[0]?.version);
    } else version = doc.current_version === null ? null : String(doc.current_version);
    if (version === null) return { missing: "no-version", scope };
    const row = versionRow.get(query.maxTier, scope, query.docId, version);
    if (row === undefined) return { missing: "version", scope };
    return {
      found: {
        scope,
        version,
        textHash: String(row.text_hash),
        outlineHash: String(row.outline_hash),
        extractor: String(row.extractor),
        bytes: Number(row.bytes),
      },
    };
  }
  return { missing: "document" };
}

/**
 * The error for a failed version lookup. NoSuchDocument, whose details include docId, space-joined scopes, maxTier,
 * requested version (null by default) and matching scope, for a missing document or version; InvalidArgument for a
 * from whose version prefix names no version of the document (fromInvalid) or several.
 */
function lookupError(query: CheckedSectionQuery, lookup: Exclude<Lookup, { found: PinnedVersion }>): StoreError {
  if (lookup.missing === "from") {
    return fromInvalid(`document ${query.docId} has no version starting ${query.from?.version}`);
  }
  if (lookup.missing === "ambiguous") {
    if (query.version)
      return invalidArgument(`version ${query.version} starts several versions; give the full 64-character version`);
    return invalidArgument(
      `from names version ${query.from?.version}…, which starts several versions of document ${query.docId}; give version too`,
    );
  }
  const message =
    lookup.missing === "document"
      ? `no document ${query.docId} in ${query.scopes.join(", ")} at ${query.maxTier}; search or catalog lists the documents readable from this directory`
      : lookup.missing === "no-version"
        ? `document ${query.docId} has no current version: nothing of it can be read; ingest its file again, or search for another document`
        : `document ${query.docId} has no version ${query.version}; pass a version search returned, or none for the current one`;
  return new StoreError("NoSuchDocument", message, {
    details: {
      docId: query.docId,
      scopes: query.scopes.join(" "),
      maxTier: query.maxTier,
      version: query.version ?? null,
      scope: lookup.scope ?? null,
    },
  });
}

/**
 * Find the last character boundary in (start, limit], using extract.ts's isCharBoundary, shared with chunking and read-offset validation.
 * The caller guarantees start is a boundary and start < limit < text length. In valid UTF-8, retreat at most 3 bytes from limit;
 * the loop is bounded by limit - start iterations.
 * Throws NotUtf8 if no boundary is found before reaching start: text has four or more consecutive continuation bytes,
 * which can only come from malformed events written elsewhere.
 */
function lastBoundary(bytes: Uint8Array, start: number, limit: number): number {
  for (let offset = limit; offset > start; offset--) {
    if (isCharBoundary(bytes, offset)) return offset;
  }
  throw new StoreError("NotUtf8", "the extracted text has no character boundary where it must be cut");
}
