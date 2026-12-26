// Exact search over the visible documents' extracted text as stored, without the index, so the answer never depends
// on the index being caught up. Every document is read and every matching line counted, in a fixed order, so the same
// library and pattern always give the same answer. A document whose text cannot be read is counted, never left out
// silently. Documents with physical pages also match words split at a line-end hyphen.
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

/** No maximum: the limit only bounds how much one call returns. The counts cover everything matched. */
export const GREP_DEFAULT_LIMIT = 100;

export const GREP_MAX_CONTEXT = 20;

export type GrepQuery = {
  scopes: readonly string[];
  maxTier: Tier;
  /** Rules in pattern.ts. A match that begins with whitespace is placed at its first other character. */
  pattern: string;
  /** Its spaces still stand for whitespace. */
  fixed?: boolean;
  ignoreCase?: boolean;
  word?: boolean;
  docKinds?: readonly DocKind[];
  /** A document's source, or a folder of them. Never with at. */
  path?: string;
  /**
   * Documents whose file on this machine is at or under this path, whatever their scope and source. To match what
   * ingest recorded, give an existing path as the file system resolves it. Needs homeDir.
   */
  at?: string;
  /** What this device's locations stored under `~` are read against. */
  homeDir?: string;
  /**
   * The directory the caller's project was resolved at, which may be no registered path of it (a linked worktree, a
   * second clone). Its documents are placed under it first, as ingest counts the root it resolved the project at.
   */
  root?: string;
  list?: "lines" | "documents";
  /** 0 returns the counts alone. */
  limit?: number;
  perDocument?: number;
  before?: number;
  after?: number;
  /**
   * Checked only between documents, so one document's search, a regular expression that backtracks without bound
   * included, runs to its end however long that takes.
   */
  deadlineMs?: number;
};

export type GrepMatch = {
  line: number;
  page?: number;
  /** UTF-8 byte range of the line's first match, as readSection takes it. */
  start: number;
  end: number;
  text: string;
  before?: string[];
  after?: string[];
};

export type GrepDocument = {
  scope: string;
  docId: string;
  version: string;
  docKind: DocKind;
  title: string;
  source: string;
  paged: boolean;
  /** Every matching line of the document, returned or not. */
  lines: number;
  matches: GrepMatch[];
};

/**
 * The counts cover the whole view whatever limit leaves out. With unreadable above 0 or stopped, the answer is not
 * about the whole view. Documents are ordered by source, scope, then id in UTF-16 code unit order.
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
 * One state read pins each document's version and text blob; the blobs are read after it commits. Time grows with the
 * bytes of text in the view: every blob is read and its SHA-256 checked on every call.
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

function checkContext(value: unknown, what: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > GREP_MAX_CONTEXT)
    throw invalidArgument(`${what} must be an integer from 0 to ${GREP_MAX_CONTEXT}`);
  return value;
}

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

type Place = { at: string; homeDir: string; root: { scope: string; dir: string } | null };

/** A place beside path is refused: path selects by the label a document is shown with, at by where its file is. */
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

function isPlacePath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && value.length <= 4096 && !value.includes("\0");
}

function checkList(value: unknown): boolean {
  if (value !== undefined && value !== "lines" && value !== "documents")
    throw invalidArgument("list must be lines or documents");
  return value === "documents";
}

/** In no particular order. A Windows store's drive or share path matches in any ASCII case. */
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
 * Counts each line with a match once, describing the first take. After a line's first match the search resumes from
 * the run of whitespace that ends the line, so a match beginning there with whitespace is counted on the next line.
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
  // Running positions, only ever moved forward.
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

function linesBefore(text: string, lineStart: number, count: number): string[] {
  const out: string[] = [];
  for (let end = lineStart - 1; end >= 0 && out.length < count; ) {
    const start = end === 0 ? 0 : text.lastIndexOf("\n", end - 1) + 1;
    out.unshift(contextLine(text.slice(start, end)));
    end = start - 1;
  }
  return out;
}

/** The empty stretch after a final line feed is not a line. */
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

/** The same on every machine and locale, unlike localeCompare. */
function compareUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
