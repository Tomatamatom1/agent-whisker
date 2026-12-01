// Find every line of the visible documents' extracted text that a pattern matches: a regular expression or a fixed
// string, searched in the text as stored, without the index. Nothing is ranked or cut to the best few: every visible
// document's current version is read and every matching line counted, in a fixed order, so the same library and
// pattern always give the same answer; a caller's deadline can stop the search between two documents, and the answer
// then says so. One state snapshot pins each document's version and text blob; the blobs are read after it commits,
// and a document whose text cannot be read is counted, never left out silently.
//
// What a pattern matches, how it is compiled, where a match is placed and how a matching line is shown are the rules
// both exact searches share (pattern.ts). Documents with physical pages also match words split at a line-end hyphen;
// their locations and excerpts still refer to the original text.
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getBlob } from "./blobs.ts";
import type { CallContext } from "./context.ts";
import { placeholders, readDeviceId } from "./db.ts";
import { asArgumentCheck, invalidArgument, StoreError } from "./errors.ts";
import { STRICT_UTF8 } from "./extract.ts";
import { hasPages } from "./extractors.ts";
import { checkTier, type Tier } from "./ids.ts";
import { checkDocKinds, checkFolder, checkScopes, folderCondition, foldsCase, onWindows } from "./library-filters.ts";
import { pageBreaks, pagesOf } from "./pages.ts";
import { checkPattern, contextLine, nextMatch, type PlacedMatch, showMatch } from "./pattern.ts";
import type { DocKind } from "./reducers/library.ts";
import { documentsUnder } from "./sources.ts";
import { readState } from "./state.ts";
import { checkIntegerFrom, checkQueryObject } from "./validation.ts";

/**
 * What is listed when limit is not given: matching lines (store.grep) or entries (store.grepSessions), or with list
 * documents or sessions, that many of them. There is no maximum: the limit only bounds how much one call returns, and
 * the caller decides how much its task needs. The counts are of everything matched whatever the limit.
 */
export const GREP_DEFAULT_LIMIT = 100;

/** The most context lines store.grep returns before, and after, a matching line. */
export const GREP_MAX_CONTEXT = 20;

/** Arguments to store.grep. Only these seventeen fields are allowed. */
export type GrepQuery = {
  /** Visible scopes: 1 through 8 valid scopes, without duplicates (checkScopes in library-filters.ts). */
  scopes: readonly string[];
  /** View to search: only documents at or below this tier are visible. */
  maxTier: Tier;
  /**
   * What to find: a JavaScript regular expression, always compiled with the `u` flag, or with fixed a string taken
   * literally. At most 1024 UTF-8 bytes of well-formed text without NUL, and not only whitespace.
   * - A space outside a character class and not escaped stands for any run of whitespace; `\ ` is one space. A `{`
   *   or `}` that is no part of a quantifier, and a `]` that closes no class, is a character to find.
   * - `.` does not match a line break; `^` and `$` match at the start and end of each line, and a line that begins
   *   with form feeds (a page break) begins, for `^`, after them and nowhere else. JavaScript also ends a line at
   *   U+2028 and U+2029 for `.`, `^` and `$`, while line numbers count line feeds only.
   * - A leading `(?i)`, `(?-i)`, `(?s)` or `(?m)`, or a combination such as `(?is)`, sets the flags as ripgrep reads
   *   them. An escape that `u` refuses (`\-`, `\"`, `\#`, `\,`) is the character it escapes, never syntax; `\<` and
   *   `\>` are the start and the end of a word; in a class a `-` next to a class escape (`[\w-.]`) is a hyphen.
   * - A match of no characters is not a match. A match that begins with whitespace is placed at its first other
   *   character: that is its line, its page and the start of its byte range and of its text.
   */
  pattern: string;
  /** Take pattern as a fixed string, not a regular expression; default false. Its spaces still stand for whitespace. */
  fixed?: boolean;
  /**
   * true: letters match whatever their case; false: case matters. Omitted: a leading inline `(?i)` or `(?-i)` decides,
   * else smart case, true exactly when the pattern holds no uppercase letter, the letter of an escape such as `\S` or
   * `\P{L}` not counting unless fixed (smartCase).
   */
  ignoreCase?: boolean;
  /** Match only where no letter, digit or `_` of any script directly precedes or follows the match; default false. */
  word?: boolean;
  /** Optional: 1 through 4 distinct document kinds; search only these (checkDocKinds in library-filters.ts). */
  docKinds?: readonly DocKind[];
  /**
   * Optional path, in the forms the catalog takes a folder in (checkFolder): only the document whose source it is, and
   * the documents under it when it is a folder. A path that names neither matches nothing. Never with at.
   */
  path?: string;
  /**
   * Optional place on this machine, an absolute path: only the documents whose file here is that path or lies under
   * it, whatever their scope and source (sources.ts's documentsUnder: a current location's full path here). Given
   * with homeDir and never with path. To match what ingest recorded, a path that exists is given as the file system
   * resolves it (its real path). At most 4096 characters, without U+0000.
   */
  at?: string;
  /**
   * With at, and only with it: the home directory, absolute and as the file system resolves it, that this device's
   * locations stored under `~` are read against.
   */
  homeDir?: string;
  /**
   * Optional, with at only: the directory the caller's project was resolved at (store.resolveProject's root), absolute
   * and as the file system resolves it, a checkout that may be no registered path of the project (a linked worktree,
   * a second clone). The project's documents are placed under it first, then under the project's paths here, as
   * ingest counts the root it resolved the project at. The project is the one project scope in scopes. It selects
   * nothing outside the view. At most 4096 characters, without U+0000.
   */
  root?: string;
  /**
   * What the answer lists: lines (the default), the matching lines of the documents in the result's order; or
   * documents, each document with a matching line and its count, without lines.
   */
  list?: "lines" | "documents";
  /**
   * How much is listed: matching lines over all documents, or with list documents, documents. An integer of at least
   * 0, default GREP_DEFAULT_LIMIT, no maximum; 0 returns the counts alone. Documents are taken in the result's order
   * until the limit is reached.
   */
  limit?: number;
  /** Matching lines returned per document: an integer of at least 1; default: no bound but limit. Lines only. */
  perDocument?: number;
  /** Lines returned before each matching line: an integer from 0 to GREP_MAX_CONTEXT, default 0. Lines only. */
  before?: number;
  /** Lines returned after the line each match ends on: an integer from 0 to GREP_MAX_CONTEXT, default 0. Lines only. */
  after?: number;
  /**
   * Optional budget in milliseconds, from the start of the call on the monotonic clock (performance.now): an integer
   * of at least 0, checked before each document after the first. Once it is spent the search stops there and the
   * answer has stopped. Omitted: no deadline. It is never checked inside a document, so one document's search, a
   * regular expression that backtracks without bound included, runs to its end however long that takes.
   */
  deadlineMs?: number;
};

/** One matching line: a line of the extracted text on which at least one match is placed. */
export type GrepMatch = {
  /**
   * 1-based line of the extracted text the match is placed on, the line of its first character other than
   * whitespace; lines end at a line feed.
   */
  line: number;
  /** 1-based physical page the match is placed on (pages.ts); only for documents whose extractor has pages. */
  page?: number;
  /**
   * Byte range [start, end) of the line's first match in the extracted text, from the character it is placed at, as
   * readSection's start and end take it.
   */
  start: number;
  end: number;
  /**
   * The line the match is placed on, through the line it ends on: each run of whitespace as one space, trimmed, and
   * cut to 240 bytes around the match.
   */
  text: string;
  /** The lines before, oldest first, each as text is and cut from its start; only when before was asked for. */
  before?: string[];
  /** The lines after the line the match ends on, each as text is and cut from its start; only when after was asked. */
  after?: string[];
};

/** A listed document: one with at least one matching line. */
export type GrepDocument = {
  scope: string;
  docId: string;
  /** The version searched: the document's current one in the state snapshot (64 lowercase hex characters). */
  version: string;
  docKind: DocKind;
  title: string;
  /** The document's label (documents.source), as catalog and search show it. */
  source: string;
  /** Whether the document has pages: its matches then carry page. */
  paged: boolean;
  /** Every matching line of the document, returned or not. */
  lines: number;
  /**
   * The matching lines returned, in text order: the first perDocument of them, fewer when limit is reached; empty
   * with list documents.
   */
  matches: GrepMatch[];
};

/**
 * store.grep's answer. The counts are of the whole view whatever limit leaves out of the listing: searched, the
 * documents whose text was read; matched, those with a matching line; lines, every matching line in them; unreadable,
 * the documents whose text blob is missing, corrupt or not UTF-8, which were not searched, so with unreadable above 0
 * the answer is not about the whole view. stopped is present only when true: deadlineMs was spent before the last
 * document, so the documents after the ones counted were neither read nor counted and the answer is not about the
 * whole view either; without deadlineMs it never is. documents is the listing, ordered by source, then scope, then
 * document id (each in UTF-16 code unit order): with list lines, the documents that have a returned line, and returned
 * counts those lines; with list documents, the first limit documents with a matching line, and returned is 0. Its size
 * is bounded by limit either way.
 */
export type GrepResult = {
  documents: GrepDocument[];
  searched: number;
  matched: number;
  lines: number;
  returned: number;
  unreadable: number;
  stopped?: true;
};

const GREP_FIELDS: ReadonlySet<string> = new Set([
  "scopes",
  "maxTier",
  "pattern",
  "fixed",
  "ignoreCase",
  "word",
  "docKinds",
  "path",
  "at",
  "homeDir",
  "root",
  "list",
  "limit",
  "perDocument",
  "before",
  "after",
  "deadlineMs",
]);

/**
 * checkGrepQuery's result: defaults filled (deadlineMs infinite when omitted), the pattern compiled, path in the form
 * sources are stored in, and at with homeDir as place, with root and the project scope it belongs to (null without
 * root).
 */
type CheckedGrepQuery = {
  scopes: string[];
  maxTier: Tier;
  regex: RegExp;
  docKinds: DocKind[] | undefined;
  path: string | undefined;
  place: Place | undefined;
  listDocuments: boolean;
  limit: number;
  perDocument: number;
  before: number;
  after: number;
  deadlineMs: number;
};

/** What the state snapshot pins of one visible document: its identity, label and the text to search. */
type PinnedText = {
  scope: string;
  docId: string;
  version: string;
  docKind: DocKind;
  title: string;
  source: string;
  textHash: string;
  extractor: string | null;
};

/**
 * The handle's store.grep(query).
 *
 * Validate the arguments, catch up the projection, pin in one state read every undeleted document of scopes in the
 * maxTier view that has a current version (with docKinds, path and at, only those), then read each pinned text blob
 * and find the pattern in it, until deadlineMs is spent. The index is not read, so the answer does not depend on it
 * being caught up.
 *
 * Parameters: ctx comes from StoreHandle.run; query is GrepQuery.
 * Returns GrepResult. Time grows with the bytes of text in the view: every document is read and its SHA-256 checked
 * on every call, and a regular expression that backtracks without bound runs as long as JavaScript takes for it,
 * deadlineMs or not, since the deadline is checked only between documents.
 * Throws InvalidArgument for invalid arguments, a pattern that is no regular expression included; Busy if the state
 * read times out waiting for locks; Corrupt as readState does, and with at when journal.db has no meta.device_id;
 * file system errors of a blob read other than a missing or corrupt blob, unchanged.
 * Side effects: catches up state.db as usual; writes nothing else and never the journal.
 */
export function storeGrep(ctx: CallContext, query: GrepQuery): GrepResult {
  const started = performance.now();
  const checked = asArgumentCheck(() => checkGrepQuery(query));
  const device = checked.place === undefined ? "" : readDeviceId(ctx.journal);
  const pinned = readState(ctx, (db) => pinnedTexts(db, checked, onWindows(ctx), device));
  pinned.sort(
    (a, b) => compareUnits(a.source, b.source) || compareUnits(a.scope, b.scope) || compareUnits(a.docId, b.docId),
  );
  const result: GrepResult = { documents: [], searched: 0, matched: 0, lines: 0, returned: 0, unreadable: 0 };
  for (const [index, doc] of pinned.entries()) {
    if (index > 0 && performance.now() - started >= checked.deadlineMs) {
      result.stopped = true;
      break;
    }
    const read = readText(ctx.paths.blobs, doc.textHash);
    if (read === null) {
      result.unreadable++;
      continue;
    }
    result.searched++;
    const paged = hasPages(doc.extractor);
    const take = checked.listDocuments ? 0 : Math.min(checked.perDocument, checked.limit - result.returned);
    const found = scanText(read.bytes, read.text, checked.regex, paged, take, checked.before, checked.after);
    if (found.lines === 0) continue;
    result.matched++;
    result.lines += found.lines;
    result.returned += found.matches.length;
    const listed = checked.listDocuments ? result.documents.length < checked.limit : found.matches.length > 0;
    if (!listed) continue;
    result.documents.push({
      scope: doc.scope,
      docId: doc.docId,
      version: doc.version,
      docKind: doc.docKind,
      title: doc.title,
      source: doc.source,
      paged,
      lines: found.lines,
      matches: found.matches,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Arguments and the pattern
// ---------------------------------------------------------------------------

/**
 * Validate grep's arguments and return a copy with defaults filled and the pattern compiled (checkPattern). Throws
 * InvalidArgument for a non-plain object, extra fields, invalid scopes, maxTier or docKinds (their own checks), a path
 * that names nothing (empty, `~`, `/`), a place that is not as GrepQuery's at, homeDir and root say (checkPlace), a
 * pattern that is not a string of the allowed size and content or does not compile, a flag that is not a boolean, a
 * list that is neither lines nor documents, a count that is not a safe integer of at least its minimum (deadlineMs
 * included), and before or after above GREP_MAX_CONTEXT.
 */
function checkGrepQuery(query: unknown): CheckedGrepQuery {
  const fields = checkQueryObject(query, GREP_FIELDS, "grep");
  const scopes = checkScopes(fields.scopes);
  const maxTier = checkTier(fields.maxTier);
  const docKinds = checkDocKinds(fields.docKinds);
  const path = checkPath(fields.path);
  const place = checkPlace(fields, scopes, path !== undefined);
  const regex = checkPattern(fields);
  return {
    scopes,
    maxTier,
    regex,
    docKinds,
    path,
    place,
    listDocuments: checkList(fields.list),
    limit: checkIntegerFrom(fields.limit, "limit", 0, GREP_DEFAULT_LIMIT),
    perDocument: checkIntegerFrom(fields.perDocument, "perDocument", 1, Number.POSITIVE_INFINITY),
    before: checkContext(fields.before, "before"),
    after: checkContext(fields.after, "after"),
    deadlineMs: checkIntegerFrom(fields.deadlineMs, "deadlineMs", 0, Number.POSITIVE_INFINITY),
  };
}

/**
 * A count of context lines: 0 when omitted, otherwise a safe integer from 0 to GREP_MAX_CONTEXT. what names it in the
 * error. Throws InvalidArgument for any other value. Pure.
 */
function checkContext(value: unknown, what: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > GREP_MAX_CONTEXT)
    throw invalidArgument(`${what} must be an integer from 0 to ${GREP_MAX_CONTEXT}`);
  return value;
}

/**
 * The path argument in the form sources are stored in (checkFolder's: no leading `~/`, no trailing slash), or
 * undefined when omitted. Throws InvalidArgument for a non-string or a value that names nothing.
 */
function checkPath(value: unknown): string | undefined {
  try {
    return checkFolder(value);
  } catch (cause) {
    throw new StoreError(
      "InvalidArgument",
      "path must name a document's source or a folder, as answers show it or as ~/<path> for one under home",
      { cause },
    );
  }
}

/** A checked place: at, homeDir, and root with the one project scope of the query it belongs to, or null. */
type Place = { at: string; homeDir: string; root: { scope: string; dir: string } | null };

/**
 * The place, from the query's at, homeDir and root (fields), or undefined when none is given: at and root absolute
 * paths of at most 4096 characters without U+0000, homeDir an absolute path; root belongs to the one project scope
 * among scopes (checked). withPath says path was given. Throws InvalidArgument when at or homeDir is given without
 * the other, root without them, for a value that is not such a path, for root when scopes hold no project scope or
 * more than one, and for a place beside path, since path selects by the label a document is shown with and at by
 * where its file is. Pure.
 */
function checkPlace(fields: Record<string, unknown>, scopes: readonly string[], withPath: boolean): Place | undefined {
  const { at, homeDir, root } = fields;
  if (at === undefined && homeDir === undefined && root === undefined) return undefined;
  if (at === undefined || homeDir === undefined)
    throw invalidArgument("at and homeDir must be given together, and root only with them");
  if (withPath) throw invalidArgument("give path or at, not both: path is a source as answers show it, at a place");
  if (!isPlacePath(at)) throw invalidArgument("at must be an absolute path of at most 4096 characters, without U+0000");
  if (typeof homeDir !== "string" || !isAbsolute(homeDir)) throw invalidArgument("homeDir must be an absolute path");
  if (root === undefined) return { at, homeDir, root: null };
  if (!isPlacePath(root))
    throw invalidArgument("root must be an absolute path of at most 4096 characters, without U+0000");
  const projects = scopes.filter((scope) => scope.startsWith("project:"));
  const [scope] = projects;
  if (scope === undefined || projects.length > 1)
    throw invalidArgument("root is the directory of the project of scopes, which must hold exactly one project scope");
  return { at, homeDir, root: { scope, dir: root } };
}

/** Whether value is an absolute path of at most 4096 characters without U+0000. Pure. */
function isPlacePath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && value.length <= 4096 && !value.includes("\0");
}

/** The list argument as "documents or not": false when omitted or lines. Throws InvalidArgument for any other value. */
function checkList(value: unknown): boolean {
  if (value !== undefined && value !== "lines" && value !== "documents")
    throw invalidArgument("list must be lines or documents");
  return value === "documents";
}

// ---------------------------------------------------------------------------
// The documents and their text
// ---------------------------------------------------------------------------

/**
 * Every undeleted document of the query's scopes in the maxTier view that has a current version, with that version's
 * text blob and extractor, in no particular order. A document without a version has no text and is left out.
 *
 * SQL (all parameters are bound; only the placeholder counts are interpolated):
 *   SELECT d.scope, d.doc_id, d.doc_kind, d.title, d.source, v.version, v.text_hash, v.extractor
 *     FROM documents d
 *     JOIN versions v ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id
 *                    AND v.version = d.current_version
 *    WHERE d.max_tier = ? AND d.deleted = 0 AND d.scope IN (…)
 *      [AND d.doc_kind IN (…)]   -- only when docKinds is supplied
 *      [AND (d.source = ? OR (folder match))]  -- only when path is supplied: the source itself, or under it as a
 *                                                 folder (folderCondition in library-filters.ts); a Windows
 *                                                 store's drive or share path in any ASCII case (foldsCase)
 * With a place, only the documents whose file here is at or under it (documentsUnder, with device, this store's device
 * id, and the place's root). db is state.db inside the projector transaction. Read-only; throws no StoreError.
 */
function pinnedTexts(db: DatabaseSync, query: CheckedGrepQuery, windows: boolean, device: string): PinnedText[] {
  const params: (string | number)[] = [query.maxTier, ...query.scopes];
  let sql = `SELECT d.scope, d.doc_id, d.doc_kind, d.title, d.source, v.version, v.text_hash, v.extractor
      FROM documents d
      JOIN versions v
        ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id AND v.version = d.current_version
     WHERE d.max_tier = ? AND d.deleted = 0 AND d.scope IN (${placeholders(query.scopes.length)})`;
  if (query.docKinds !== undefined) {
    sql += ` AND d.doc_kind IN (${placeholders(query.docKinds.length)})`;
    params.push(...query.docKinds);
  }
  if (query.path !== undefined) {
    const under = folderCondition("d.source", query.path, windows);
    sql += ` AND (d.source = ?${foldsCase(query.path, windows) ? " COLLATE NOCASE" : ""} OR ${under.sql})`;
    params.push(query.path, ...under.params);
  }
  const placed =
    query.place === undefined
      ? null
      : documentsUnder(db, {
          scopes: query.scopes,
          maxTier: query.maxTier,
          place: query.place.at,
          home: query.place.homeDir,
          device,
          root: query.place.root,
        });
  return db
    .prepare(sql)
    .all(...params)
    .filter((row) => placed === null || placed.has(`${String(row.scope)}\u0000${String(row.doc_id)}`))
    .map((row) => ({
      scope: String(row.scope),
      docId: String(row.doc_id),
      version: String(row.version),
      docKind: row.doc_kind as DocKind,
      title: String(row.title),
      source: String(row.source),
      textHash: String(row.text_hash),
      extractor: row.extractor === null ? null : String(row.extractor),
    }));
}

/**
 * A text blob's bytes (SHA-256 checked by getBlob) and its text, or null when the blob is missing, corrupt or not
 * UTF-8. Other read errors propagate unchanged. Read-only, no lock required.
 */
function readText(blobs: string, hash: string): { bytes: Uint8Array; text: string } | null {
  let bytes: Uint8Array;
  try {
    bytes = getBlob(blobs, hash);
  } catch (error) {
    if (error instanceof StoreError && (error.code === "MissingBlob" || error.code === "CorruptBlob")) return null;
    throw error;
  }
  try {
    return { bytes, text: STRICT_UTF8.decode(bytes) };
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// One text
// ---------------------------------------------------------------------------

const PDF_LINE_HYPHEN = /(?<=[A-Za-z])-\r?\n[ \t]*(?=[a-z])/g;

function* matchesAcrossHyphens(text: string, pattern: RegExp): Generator<PlacedMatch, undefined> {
  const joined = text.replace(PDF_LINE_HYPHEN, "");
  if (joined.length === text.length) return;
  const gaps = text.matchAll(PDF_LINE_HYPHEN);
  let gap = gaps.next().value;
  let omitted = 0;
  const omittedThrough = (offset: number) => {
    while (gap !== undefined && gap.index - omitted <= offset) {
      omitted += gap[0].length;
      gap = gaps.next().value;
    }
    return omitted;
  };
  const regex = new RegExp(pattern.source, pattern.flags);
  for (let found = nextMatch(regex, joined); found !== null; found = nextMatch(regex, joined)) {
    const before = omittedThrough(found.at);
    const after = omittedThrough(found.end - 1);
    if (after !== before) yield { start: found.start + before, at: found.at + before, end: found.end + after };
    if (gap === undefined) return;
  }
}

/**
 * Find regex in one document's text. bytes are the text's UTF-8 bytes and text their decoding; regex is checkPattern's
 * and is used from its start. Counts every line on which a match is placed (nextMatch: at its first character other
 * than whitespace), once, and describes the first take of them with the line's first match; before and after are the
 * context lines wanted. Each line is searched until its first match: the search goes on from the run of whitespace
 * that ends it (its line feed and the whitespace before it), so that a match beginning there with whitespace is
 * placed and counted on the next line, or from the match's end when that is later, and a match placed on a line
 * already counted is passed over. Pure; time grows with the text and, for the described lines, their number.
 */
function scanText(
  bytes: Uint8Array,
  text: string,
  regex: RegExp,
  paged: boolean,
  take: number,
  before: number,
  after: number,
): { lines: number; matches: GrepMatch[] } {
  const matches: GrepMatch[] = [];
  let lines = 0;
  // Running positions, each only ever moved forward: the line number of the line starting at lineAt, the UTF-8 byte
  // offset of the UTF-16 index unitAt, and counted, the line feed that ends the last counted line.
  let lineNumber = 1;
  let lineAt = 0;
  let byteAt = 0;
  let unitAt = 0;
  let counted = -1;
  let breaks: number[] | null = null;
  regex.lastIndex = 0;
  const joined = paged ? matchesAcrossHyphens(text, regex) : undefined;
  let across = joined?.next().value;
  let exact = nextMatch(regex, text);
  while (true) {
    const found = across !== undefined && (exact === null || across.at < exact.at) ? across : exact;
    if (found === null) break;
    lines++;
    if (matches.length < take) {
      const shown = showMatch(text, found);
      for (let at = text.indexOf("\n", lineAt); at !== -1 && at < shown.lineStart; at = text.indexOf("\n", at + 1))
        lineNumber++;
      lineAt = shown.lineStart;
      byteAt += Buffer.byteLength(text.slice(unitAt, found.at));
      unitAt = found.at;
      const start = byteAt;
      const end = start + Buffer.byteLength(text.slice(found.at, found.end));
      let page: number | undefined;
      if (paged) {
        breaks ??= pageBreaks(bytes);
        page = pagesOf(bytes, breaks, start, end)[0];
      }
      matches.push({
        line: lineNumber,
        ...(page === undefined ? {} : { page }),
        start,
        end,
        text: shown.text,
        ...(before === 0 ? {} : { before: linesBefore(text, shown.lineStart, before) }),
        ...(after === 0 ? {} : { after: linesAfter(text, shown.lineEnd, after) }),
      });
    }
    counted = text.indexOf("\n", found.at);
    if (counted === -1) break;
    // A match placed after the line feed and starting before it is all whitespace up to it, so it starts in the run of
    // whitespace the line ends with: the search skips the rest of the line only up to that run.
    if (exact !== null && exact.at <= counted) {
      let resume = counted;
      while (resume > regex.lastIndex && /\s/u.test(text.charAt(resume - 1))) resume--;
      if (regex.lastIndex < resume) regex.lastIndex = resume;
      exact = nextMatch(regex, text, counted);
    }
    while (across !== undefined && across.at <= counted) across = joined?.next().value;
  }
  return { lines, matches };
}

/** Up to count lines before the line starting at lineStart, the earliest first, each as contextLine shows it. Pure. */
function linesBefore(text: string, lineStart: number, count: number): string[] {
  const out: string[] = [];
  // end is the line feed that ends the line being taken; the first line of the text has none before it.
  for (let end = lineStart - 1; end >= 0 && out.length < count; ) {
    const start = end === 0 ? 0 : text.lastIndexOf("\n", end - 1) + 1;
    out.unshift(contextLine(text.slice(start, end)));
    end = start - 1;
  }
  return out;
}

/**
 * Up to count lines after the line ending at lineEnd (a line feed's index, or the text's length), each as contextLine
 * shows it. The empty stretch after a final line feed is not a line. Pure.
 */
function linesAfter(text: string, lineEnd: number, count: number): string[] {
  const out: string[] = [];
  for (let at = lineEnd; at + 1 < text.length && out.length < count; ) {
    const feed = text.indexOf("\n", at + 1);
    const stop = feed === -1 ? text.length : feed;
    out.push(contextLine(text.slice(at + 1, stop)));
    at = stop;
  }
  return out;
}

/** Order of two strings by UTF-16 code units: negative, zero or positive. The same on every machine and locale. */
function compareUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
