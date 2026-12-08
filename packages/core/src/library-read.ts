// store.readSection. One state read pins the version and its blob hashes and the blobs are read after it commits, so a
// newer version cannot enter a result mid-read. Chunk reads recompute chunk boundaries from the pinned blobs and never
// depend on the index. A removed document is left out for every version, as listings leave it out.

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

const VERSION_PATTERN = /^(?:[0-9a-f]{12}|[0-9a-f]{64})$/;

/** 4 is the largest UTF-8 character. */
const SECTION_MIN_BYTES = 4;
const SECTION_DEFAULT_BYTES = 16_384;

/**
 * One locator is used: the first given of from, a byte range, chunk, page and section (with wholeChunks the byte range
 * comes last); the others are reported as ignored. None reads from the start of the text.
 */
export type ReadSectionQuery = {
  /** Searched in order; the first scope holding the document wins. */
  scopes: readonly string[];
  docId: string;
  maxTier: Tier;
  /** With from, must match the version from was returned for. */
  version?: string;
  /** With before/after, ends at the furthest end among the sections, since sections nest. */
  section?: number;
  start?: number;
  end?: number;
  /**
   * Read the whole chunks that hold the byte range instead of its bytes (MCP's start and end, copied from a search
   * hit). Default false: the exact bytes (the CLI's --start/--end).
   */
  wholeChunks?: boolean;
  /** One-based physical PDF page, without the page breaks around it. */
  page?: number;
  chunk?: number;
  /** A next returned by an earlier read, unchanged. */
  from?: string;
  before?: number;
  after?: number;
  maxBytes?: number;
  /** With no locator, the outline alone, without text. */
  outline?: boolean;
};

export type ReadSectionResult = {
  docId: string;
  scope: string;
  /** Pass it back unchanged to read the same version over multiple calls. */
  version: string;
  start: number;
  end: number;
  text: string;
  more: boolean;
  /**
   * `<start>-<end>@<version prefix>`, present when the read stopped before the end of what was asked (more, or a
   * window that left out what came after it).
   */
  next?: string;
  bytes: number;
  outline?: Outline;
  outlineOmitted?: number;
  pages?: PageSpan;
  chunks?: ChunkWindow;
  /** The unit asked for is never left out; when it alone exceeds maxBytes it is cut and more is true. */
  omitted?: { before: number; after: number };
  ignored?: string[];
  raisedMaxBytes?: number;
};

type ChunkWindow = { first: number; last: number; count: number; omitted?: { before: number; after: number } };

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
 * 48 bits: within one document's few versions a clash is not to be expected, and a model copies 12 characters more
 * reliably than 64. A clash is refused, asking for version as well.
 */
const NEXT_VERSION_CHARS = 12;

const NEXT_PATTERN = new RegExp(`^(0|[1-9][0-9]{0,15})-([1-9][0-9]{0,15})@([0-9a-f]{${NEXT_VERSION_CHARS}})$`);

type Continuation = { start: number; end: number; version: string };

/** Of section, start, end, page, chunk and from, only the used locator's fields are set. */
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

type PinnedVersion = {
  scope: string;
  version: string;
  textHash: string;
  outlineHash: string;
  extractor: string;
  bytes: number;
};

type Lookup =
  | { found: PinnedVersion }
  | { missing: "document" | "no-version" | "version" | "from" | "ambiguous"; scope?: string };

/** Sizes the sections as JSON, brackets and commas counted, as a tool answer carries them. */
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

/** Each refusal's message ends with what to pass instead. */
export function storeReadSection(ctx: CallContext, query: ReadSectionQuery): ReadSectionResult {
  const q = asArgumentCheck(() => checkReadSectionQuery(query));
  const lookup = readState(ctx, (db) => pinVersion(db, q));
  if (!("found" in lookup)) throw lookupError(q, lookup);
  const pinned = lookup.found;
  ctx.observers?.section?.afterStateRead?.();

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

  const paged = hasPages(pinned.extractor);
  const breaks = paged ? pageBreaks(text) : [];
  let start: number;
  let end: number;
  let asked: number;
  let window: ChunkWindow | undefined;
  let omitted: { before: number; after: number } | undefined;
  if ((q.chunk !== undefined || q.wholeChunks) && outline !== null) {
    const chunks = chunkDocument(text, outline);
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
    // at the furthest end among its sections, the larger of that below at and above at.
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

  const more = end - start > q.maxBytes;
  const cut = more ? lastBoundary(text, start, start + q.maxBytes) : end;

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

function adjustments(q: CheckedSectionQuery): Pick<ReadSectionResult, "ignored" | "raisedMaxBytes"> {
  return {
    ...(q.ignored.length === 0 ? {} : { ignored: q.ignored }),
    ...(q.raised ? { raisedMaxBytes: SECTION_MIN_BYTES } : {}),
  };
}

/**
 * The chunk read a byte range read by whole chunks stands for. An empty range, or one inside a stretch the chunker
 * dropped, takes the chunk after it (the last chunk at the text's end).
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

function countOf(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

/**
 * The span includes any whitespace-only stretch between chunks that the chunker dropped, so a neighbour beyond a long
 * blank stretch costs that stretch and is left out rather than letting the span grow past maxBytes. The requested
 * chunk is always included; the caller cuts it if it alone is larger.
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
 * At most three bytes back, the longest UTF-8 continuation; malformed text with longer runs is left for
 * checkCharRange to reject.
 */
function characterStart(text: Uint8Array, offset: number): number {
  let at = offset;
  while (at > 0 && offset - at < 3 && !isCharBoundary(text, at)) at--;
  return at;
}

function characterEnd(text: Uint8Array, offset: number): number {
  let at = offset;
  while (at < text.byteLength && at - offset < 3 && !isCharBoundary(text, at)) at++;
  return at;
}

/**
 * Only the type is checked here: a negative integer is a valid number at a wrong position, which checkCharRange
 * refuses later with NotACharBoundary.
 */
function checkOffset(value: unknown, what: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) throw invalidArgument(`${what} must be an integer`);
  return value;
}

/** Each argument is checked on its own, also when it is then ignored. */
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
  const ignored = others.flatMap((name): string[] =>
    name === "start/end" ? ["start", "end"].filter((field) => fields[field] !== undefined) : [name],
  );
  const windowed = locator === "chunk" || locator === "page" || locator === "section";
  if (!windowed) ignored.push(...["before", "after"].filter((name) => fields[name] !== undefined));
  if (from !== undefined && typeof version === "string" && !version.startsWith(from.version)) {
    throw invalidArgument(
      `from was returned for version ${from.version}…, not for version ${version.slice(0, NEXT_VERSION_CHARS)}…; leave out version to read on, or from to read that version`,
    );
  }
  const budget = checkBudget(fields.maxBytes, "maxBytes", SECTION_MIN_BYTES, SECTION_DEFAULT_BYTES);
  // Not `?? false`: that would silently accept null as false.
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

/** Says what from takes first, so the caller can tell a mistyped value from a stale one. */
function fromInvalid(why: string): StoreError {
  return invalidArgument(`from takes a next returned by an earlier read of this document, unchanged; ${why}`);
}

/** The first scope holding the document is the one selected: if it lacks the version, later scopes are not searched. */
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

/** No boundary means four or more continuation bytes in a row, which only malformed events written elsewhere make. */
function lastBoundary(bytes: Uint8Array, start: number, limit: number): number {
  for (let offset = limit; offset > start; offset--) {
    if (isCharBoundary(bytes, offset)) return offset;
  }
  throw new StoreError("NotUtf8", "the extracted text has no character boundary where it must be cut");
}
