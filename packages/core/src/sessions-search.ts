// store.searchSessions and store.countSessions: full-text search, listing and counts of the retained sessions in the
// derived session index, with truth/sessions.db attached read-only: the filters a search takes and their checks, the
// fusion of its queries, the caps per session, excerpts, titles that match and what a search left out; and
// visitRetainedSessions, which keeps to the same filters and the entries shown in truth/sessions.db alone, for the
// exact search of session-grep.ts. Nothing here creates, upgrades or catches up a database.
// Ranking rows stay narrow: excerpt text and display metadata are read after fusion and the result caps, and the
// eligibility filters apply before each query's limit.

import { posix, win32 } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { shownCall } from "./call-text.ts";
import type { CallContext } from "./context.ts";
import { peekKeptSessionsDb, peekSessionsDb } from "./db.ts";
import { asArgumentCheck, InternalError, invalidArgument, StoreError } from "./errors.ts";
import { densestStart, densestWord } from "./excerpt.ts";
import { clipBytes } from "./extract.ts";
import { registeredProjectPaths } from "./project.ts";
import { rrfScore } from "./ranking.ts";
import { CHUNK_FTS_DDL } from "./schema.ts";
import {
  HARNESSES,
  type Harness,
  leadingReminders,
  pastesShown,
  shownTitle,
  shownUserText,
  type TaskNotification,
  taskNotificationOf,
} from "./session-files.ts";
import {
  checkRole,
  findShown,
  hasLinks,
  inReadTx,
  type LeftOut,
  noticeFields,
  offSession,
  offSources,
  parentLookup,
  READ_FROM,
  roleOf,
  rolePredicate,
  type SessionCount,
  type SessionCountEach,
  type SessionCountQuery,
  type SessionHit,
  type SessionHitGroup,
  type SessionItem,
  type SessionSearchQuery,
  type SessionSearchResult,
  type SessionSummary,
  SHOWN_ENTRY,
  SHOWN_ENTRY_2,
  sessionsError,
  shownOriginSql,
  shownRole,
  shownSql,
  usableSyncedMs,
} from "./sessions.ts";
import {
  allWordsMatch,
  buildMatch,
  CJK_WEAK_COVERAGE,
  cjkCoverage,
  MAX_QUERY_BYTES,
  type QueryWord,
  queryWords,
  tokenizeForIndex,
} from "./tokenize.ts";
import { checkLimit, checkQueryObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/**
 * Maximum subqueries per session search. Zero means list sessions by time. The CLI and the MCP server state it before
 * calling (a usage error, the schema's maxItems).
 */
export const SESSION_MAX_QUERIES = 8;

/**
 * Default limit for hits or listed sessions. There is no maximum: the limit only bounds how much one call returns.
 * With queries, hits also stop at the PER_QUERY candidates each query retrieves.
 */
const SESSION_DEFAULT_LIMIT = 8;

/**
 * Cap hits per session, in each subquery's candidates and in the answer, so one long session cannot crowd out others.
 * A search kept to one session (session) has no others to make room for, so the cap does not apply there.
 */
const SESSION_HITS_PER_SESSION = 3;

/** Retrieve this many candidates per subquery, at most SESSION_HITS_PER_SESSION of a session, before fusion and the limit. */
const PER_QUERY = 50;

/**
 * The weight of an entry whose shown origin is not NULL (a task notification, an agent's message, an interrupt marker,
 * a program's summary) in a dialogue search: such an entry is a delivery or an echo, not what a person or the assistant
 * said, and often repeats their words. Applied to its BM25 score in each list and to its fused score, it ranks behind
 * a typed or assistant turn of a comparable rank, while a complete match still comes before a partial one, and an
 * entry two subqueries retrieved (2 × 0.85 / 61) before one a single subquery did (1 / 61).
 */
const INJECTED_WEIGHT = 0.85;

/**
 * Rows a subquery's list reads first to find its PER_QUERY candidates with at most SESSION_HITS_PER_SESSION of a
 * session. Reading four times as many costs as little as reading PER_QUERY, since the cost is in matching and scoring
 * every row, and it is enough unless a few sessions hold most of the best-scoring entries.
 */
const READ_PER_QUERY = 4 * PER_QUERY;

/** Maximum excerpt length in characters, not bytes. */
const EXCERPT_CHARS = 300;

/**
 * Characters a task notification's summary, status and error keep before its result in an excerpt, so that they come
 * on top of the result's EXCERPT_CHARS without crowding it out.
 */
const NOTIFICATION_HEAD_CHARS = 120;

// ---------------------------------------------------------------------------
// store.searchSessions
// ---------------------------------------------------------------------------

const SEARCH_FIELDS: ReadonlySet<string> = new Set([
  "parent",
  "session",
  "queries",
  "harness",
  "cwd",
  "since",
  "until",
  "limit",
  "role",
  "subagents",
  "group",
  "projectCwd",
  "after",
  "countOutside",
  "file",
  "exceptSession",
]);

/**
 * Validated search parameters, with nullable MATCH strings and a millisecond
 * interval [sinceMs, untilMs).
 */
type CheckedSearch = {
  parent?: string;
  session?: string;
  /** The session left out (scopeFilter resolves it with namedSession; one naming none leaves nothing out). */
  exceptSession?: string;
  queries: string[];
  matches: (string | null)[];
  /** Per subquery: its words (queryWords) and the expression holding every one of them, or null (allWordsMatch). */
  words: QueryWord[][];
  allMatches: (string | null)[];
  harness: Harness | null;
  cwd: string | null;
  sinceMs: number | null;
  untilMs: number | null;
  limit: number;
  role: SessionSearchQuery["role"];
  subagents: boolean;
  group: SessionSearchQuery["group"];
  projectCwd: string | undefined;
  projectPaths?: string[];
  after?: { lastMs: number; id: string };
  /** after, when a search with queries was given it; role, when a listing was. */
  ignored: string[];
  countOutside: boolean;
  /** The sources left out (offSources); checkSearch gives none, the caller sets the handle's. */
  off: readonly Harness[];
  /** The file a session must name (checkFile's target) and the FTS5 phrase holding its words, or null without file. */
  file: { target: string; match: string | null } | null;
};

/**
 * Search or list sessions using SessionSearchQuery. For search, take the top 50 BM25 candidates per query within scope,
 * at most three of a session; fuse by reciprocal rank, break ties by session ID and entry number, cap each session,
 * build excerpts from retained text, and add the sessions found by their title alone (titled). Without queries, list
 * the newest matching sessions.
 *
 * Read-only: do not create or catch up the index; titled tokenizes titles into a table of the connection's temp schema
 * only (titleMatches). Missing or incompatible
 * indexes return no results and null syncedMs. Throw InvalidArgument before
 * any reads for invalid input, NoSuchSession when parent names no single primary
 * session or session names no single session, or Corrupt or Busy for database errors.
 * A projectCwd that no registered project matches keeps the sessions recorded in it or below it (noProject).
 */
export function storeSearchSessions(ctx: CallContext, query: SessionSearchQuery): SessionSearchResult {
  const q = { ...asArgumentCheck(() => checkSearch(query)), off: offSources(ctx) };
  const listing = q.queries.length === 0;
  const adjusted = {
    ...(q.ignored.length === 0 ? {} : { ignored: q.ignored }),
    ...scopeNotes(q, keepToProject(ctx, q)),
  };
  const found = withReader(ctx, (db): SessionSearchResult => {
    const syncedMs = usableSyncedMs(db);
    const ready = syncedMs !== null && db !== null;
    if (listing) return { mode: "sessions", syncedMs, ...(ready ? listSessions(db, q) : { sessions: [] }) };
    const { hits, ...left } = ready ? findEntries(db, q) : { hits: [] };
    return q.group === "session"
      ? { mode: "groups", syncedMs, groups: groupHits(hits), ...left }
      : { mode: "hits", syncedMs, hits, ...left };
  });
  return { ...found, ...adjusted };
}

const COUNT_FIELDS: ReadonlySet<string> = new Set([
  "queries",
  "files",
  "projectCwd",
  "exceptSession",
  "subagents",
  "each",
]);

/**
 * Count the sessions, main and subagent (main only with subagents false), with a shown entry of any role that holds
 * every word of one of the queries as a search reads them (each query's every-word expression, its any-word one when
 * it has a single unit), within the sessions projectCwd keeps when given, leaving out exceptSession's entries; and the
 * latest such entry's time. These are the sessions searchSessions with the same queries, projectCwd and subagents
 * (true when left out) and no role gives complete hits,
 * without its per-query and per-session caps, its ranking or its titles. exceptSession is resolved as a search's
 * session is (findShown); one that names no single shown session leaves nothing out. With each true, the answer also
 * gives each query's own count and latest time, in the queries' order, from the same read: what one call per query
 * would give, for the price of one opening of the databases. One aggregate read per query in one read transaction;
 * read-only like storeSearchSessions. With files in place of queries, each counts the sessions with a shown entry of
 * any role whose text names that file at a path boundary, as searchSessions' file keeps them: checkFile reads the
 * path, the entries holding its words' FTS5 phrase are read (every shown entry when it has none), and mentionsFile
 * decides, so src/a.ts.bak and my-a.ts do not count for src/a.ts. Throws InvalidArgument for a malformed query or
 * file, or files beside queries, StoreTooNew for a newer session index, Busy or Corrupt for database errors.
 */
export function storeCountSessions(ctx: CallContext, query: SessionCountQuery): SessionCount {
  const { each, files, ...rest } = asArgumentCheck(() => checkQueryObject(query, COUNT_FIELDS, "countSessions"));
  if (each !== undefined && typeof each !== "boolean") throw invalidArgument("each must be a boolean");
  const targets = files === undefined ? null : checkFiles(files, rest.queries);
  const q = {
    ...asArgumentCheck(() => checkSearch({ ...rest, subagents: rest.subagents ?? true })),
    off: offSources(ctx),
  };
  const noProject = keepToProject(ctx, q);
  const found = withReader(ctx, (db): SessionCount => {
    const syncedMs = usableSyncedMs(db);
    const alone = (counts: SessionCountEach[]) => (each === true ? { each: counts } : {});
    if (syncedMs === null || db === null)
      return {
        syncedMs: null,
        sessions: 0,
        lastMs: null,
        ...alone((targets ?? q.matches).map(() => ({ sessions: 0, lastMs: null }))),
      };
    const filter = scopeFilter(db, q, { since: "e.ts_ms", until: "e.ts_ms" });
    const params = filter.params;
    const latest = new Map<string, number>();
    /** One query's or file's count from its rows (a session and its latest entry each), added to latest. */
    const tally = (rows: readonly Record<string, unknown>[]): SessionCountEach => {
      let last: number | null = null;
      for (const row of rows) {
        const session = String(row.id);
        latest.set(session, Math.max(latest.get(session) ?? Number.NEGATIVE_INFINITY, Number(row.last)));
        last = Math.max(last ?? Number(row.last), Number(row.last));
      }
      return { sessions: rows.length, lastMs: last };
    };
    let counts: SessionCountEach[];
    if (targets === null) {
      const statement = db.prepare(
        `SELECT s.id, max(e.ts_ms) AS last FROM entry_fts
           JOIN kept.entries e ON e.entry_id = entry_fts.rowid
           JOIN kept.sessions s ON s.session_key = e.session_key
          WHERE entry_fts MATCH ?${filter.sql} AND ${SHOWN_ENTRY}
          GROUP BY s.id`,
      );
      counts = q.matches.map((match, index): SessionCountEach => {
        const complete = q.allMatches[index] ?? match;
        return complete === null ? { sessions: 0, lastMs: null } : tally(statement.all(complete, ...params));
      });
    } else {
      defineMentionsFile(db);
      const named = `${SHOWN_ENTRY} AND ${MENTIONS_FILE_FUNCTION}(e.text, ?)`;
      // The entries holding the file's phrase, as fileFilter reads the session index; every shown one without it.
      const phrased = db.prepare(
        `SELECT s.id, max(e.ts_ms) AS last FROM entry_fts
           JOIN kept.entries e ON e.entry_id = entry_fts.rowid
           JOIN kept.sessions s ON s.session_key = e.session_key
          WHERE entry_fts MATCH ?${filter.sql} AND ${named}
          GROUP BY s.id`,
      );
      let unphrased: ReturnType<DatabaseSync["prepare"]> | undefined;
      counts = targets.map((file): SessionCountEach => {
        if (file.match !== null) return tally(phrased.all(file.match, ...params, file.target));
        unphrased ??= db.prepare(
          `SELECT s.id, max(e.ts_ms) AS last FROM kept.entries e
             JOIN kept.sessions s ON s.session_key = e.session_key
            WHERE 1${filter.sql} AND ${named}
            GROUP BY s.id`,
        );
        return tally(unphrased.all(...params, file.target));
      });
    }
    let lastMs: number | null = null;
    for (const ms of latest.values()) lastMs = Math.max(lastMs ?? ms, ms);
    return { syncedMs, sessions: latest.size, lastMs, ...alone(counts) };
  });
  return noProject ? { ...found, noProject: true } : found;
}

/**
 * The id of the one shown session name names (findShown over schema's truth/sessions.db: kept, attached to the session
 * index, by default), or null when it names none, several, or one of a source that is off. Throws database errors as
 * they come.
 */
function namedSession(
  db: DatabaseSync,
  name: string,
  off: readonly Harness[],
  schema: "main" | "kept" = "kept",
): string | null {
  try {
    return findShown(db, name, off, schema).id;
  } catch (error) {
    if (error instanceof StoreError && error.code === "NoSuchSession") return null;
    throw error;
  }
}

/**
 * Keep q to the sessions of projectCwd, when given: those recorded in the paths of the registered project found from
 * it (registeredProjectPaths), or in projectCwd itself and below it when no registered project matches. Sets
 * q.projectPaths; returns true exactly when projectCwd was given and no registered project matches it (noProject).
 * Reads state; throws as registeredProjectPaths does.
 */
function keepToProject(ctx: CallContext, q: CheckedSearch): boolean {
  if (q.projectCwd === undefined) return false;
  const paths = registeredProjectPaths(ctx, q.projectCwd);
  q.projectPaths = (paths ?? [q.projectCwd]).map(pathPrefix);
  return paths === null;
}

/**
 * What an answer says of its filters: noProject when no registered project matched projectCwd (keepToProject's
 * result), and off, the harness the filter names when that program is off, so that nothing of it was searched.
 */
function scopeNotes(q: CheckedSearch, noProject: boolean): { noProject?: true; off?: Harness } {
  return {
    ...(noProject ? { noProject: true as const } : {}),
    ...(q.harness !== null && q.off.includes(q.harness) ? { off: q.harness } : {}),
  };
}

/** Validate search options and compile MATCH expressions. Pure; invalid input throws InvalidArgument. */
function checkSearch(query: unknown): CheckedSearch {
  const fields = checkQueryObject(query ?? {}, SEARCH_FIELDS, "searchSessions");
  const queries = fields.queries === undefined ? [] : fields.queries;
  if (!Array.isArray(queries) || queries.length > SESSION_MAX_QUERIES) {
    throw invalidArgument(`queries must be an array of 0 to ${SESSION_MAX_QUERIES} strings`);
  }
  const texts: string[] = [];
  const matches: (string | null)[] = [];
  const words: QueryWord[][] = [];
  for (const text of Array.from(queries)) {
    matches.push(buildMatch(text));
    words.push(queryWords(text));
    texts.push(String(text));
  }
  const harness = fields.harness === undefined ? null : fields.harness;
  if (harness !== null && !HARNESSES.some((name) => name === harness)) {
    throw invalidArgument(`harness must be one of ${HARNESSES.join(", ")}`);
  }
  const cwd = fields.cwd === undefined ? null : fields.cwd;
  if (
    cwd !== null &&
    (typeof cwd !== "string" ||
      cwd.length > 4096 ||
      cwd.includes("\0") ||
      !(posix.isAbsolute(cwd) || win32.isAbsolute(cwd)))
  ) {
    throw invalidArgument("cwd must be an absolute directory path of at most 4096 characters");
  }
  const sinceMs = fields.since === undefined ? null : timeBound(fields.since, "since");
  const untilMs = fields.until === undefined ? null : timeBound(fields.until, "until");
  // Kept although both bounds are valid: swapping them is a guess that turns a mistyped bound into a wide interval.
  if (sinceMs !== null && untilMs !== null && sinceMs >= untilMs) {
    throw invalidArgument("since must be earlier than until; pass the earlier time as since");
  }
  let after: CheckedSearch["after"];
  if (fields.after !== undefined) {
    let cursor: unknown;
    try {
      if (typeof fields.after !== "string" || fields.after.length > 8192) throw new Error();
      cursor = JSON.parse(fields.after);
    } catch {
      throw invalidArgument("after must be a cursor returned in next");
    }
    if (
      !Array.isArray(cursor) ||
      cursor.length !== 2 ||
      !Number.isSafeInteger(cursor[0]) ||
      Math.abs(cursor[0]) > 8_640_000_000_000_000 ||
      typeof cursor[1] !== "string" ||
      !cursor[1] ||
      cursor[1].length > 4096 ||
      cursor[1].includes("\0") ||
      !cursor[1].isWellFormed()
    )
      throw invalidArgument("after must be a cursor returned in next");
    // A cursor continues a listing; a search with queries has no pages, so it ignores one.
    if (queries.length === 0) after = { lastMs: cursor[0], id: cursor[1] };
  }
  const limit = checkLimit(fields.limit === undefined ? SESSION_DEFAULT_LIMIT : fields.limit);
  const { group, projectCwd } = fields;
  const role = checkRole(fields.role);
  const subagents = fields.subagents === undefined ? true : fields.subagents;
  if (typeof subagents !== "boolean") throw invalidArgument("subagents must be a boolean");
  for (const name of ["parent", "session", "exceptSession"])
    if (fields[name] !== undefined) checkSessionName(fields[name], name);
  if (group !== undefined && group !== "session") throw invalidArgument("group must be session");
  if (projectCwd !== undefined && (typeof projectCwd !== "string" || projectCwd === "")) {
    throw invalidArgument("projectCwd must be a non-empty working directory");
  }
  const countOutside = fields.countOutside ?? false;
  if (typeof countOutside !== "boolean") throw invalidArgument("countOutside must be a boolean");
  const file = fields.file === undefined ? null : checkFile(fields.file);
  return {
    queries: texts,
    matches,
    words,
    allMatches: words.map(allWordsMatch),
    countOutside,
    harness: harness === null ? null : (HARNESSES.find((name) => name === harness) ?? null),
    cwd: cwd === null ? null : pathPrefix(cwd),
    sinceMs,
    untilMs,
    limit,
    role,
    group,
    subagents,
    projectCwd,
    off: [],
    file,
    ...(fields.parent === undefined ? {} : { parent: String(fields.parent) }),
    ...(fields.session === undefined ? {} : { session: String(fields.session) }),
    ...(fields.exceptSession === undefined ? {} : { exceptSession: String(fields.exceptSession) }),
    ...(after === undefined ? {} : { after }),
    // A search has no pages for after to continue, and a listing no entries for role to filter.
    ignored: [
      ...(fields.after !== undefined && queries.length > 0 ? ["after"] : []),
      ...(fields.role !== undefined && queries.length === 0 ? ["role"] : []),
    ],
  };
}

/**
 * The file a search keeps to, as mentionsFile looks for it: trimmed, a backslash read as `/`, runs of `/` as one,
 * without a leading `./` or a trailing `/` (a root stays `/`); and the FTS5 phrase of its words as the session index
 * tokenizes an entry, which every entry naming it holds (null when it has no word, and every entry is read). Throws
 * InvalidArgument, naming the argument as name, for anything but a well-formed string without U+0000 that leaves a path
 * of 1 to 1024 UTF-8 bytes. Pure.
 */
function checkFile(value: unknown, name = "file"): { target: string; match: string | null } {
  const refused = () => invalidArgument(`${name} must be a non-empty path of at most ${MAX_QUERY_BYTES} UTF-8 bytes`);
  if (typeof value !== "string" || value.includes("\0") || !value.isWellFormed()) throw refused();
  let target = value
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/{2,}/gu, "/");
  while (target.startsWith("./")) target = target.slice(2);
  while (target.length > 1 && target.endsWith("/")) target = target.slice(0, -1);
  if (target === "" || target === "." || Buffer.byteLength(target) > MAX_QUERY_BYTES) throw refused();
  const { terms } = tokenizeForIndex(target);
  const match = /[\p{L}\p{N}]/u.test(terms) ? `{terms h_terms} : "${terms.replaceAll('"', '""')}"` : null;
  return { target, match };
}

/**
 * The files countSessions counts in place of queries, each read as checkFile reads a search's file (files[i] in a
 * refusal). Throws InvalidArgument beside queries, or for anything but an array of 1 to SESSION_MAX_QUERIES such
 * paths. Pure.
 */
function checkFiles(value: unknown, queries: unknown): { target: string; match: string | null }[] {
  if (queries !== undefined) throw invalidArgument("use either queries or files");
  if (!Array.isArray(value) || value.length === 0 || value.length > SESSION_MAX_QUERIES)
    throw invalidArgument(`files must be an array of 1 to ${SESSION_MAX_QUERIES} paths`);
  return Array.from(value, (file: unknown, index) => checkFile(file, `files[${index}]`));
}

/** What may come right before a file a text names: its start, a space, a quote or backtick, ( [ < = { , : or @. */
const PATH_BEFORE = /[\s"'`([<={,:@]/u;

/** What may come right after it: its end, a space, a quote or backtick, ) ] > } , ; ! or ?. */
const PATH_AFTER = /[\s"'`)\]>},;!?]/u;

/**
 * Whether text names the file target (checkFile's) at a path boundary, reading backslashes as JSON escapes them: a
 * quote after any run of backslashes is the quote (`\"` in a JSON string inside a JSON string), and any other run of
 * backslashes one `/`, so a Windows path in a tool call's JSON arguments (C:\\repo\\a.ts, or C:\\\\repo\\\\a.ts one
 * string deeper) reads as C:/repo/a.ts. target occurs where a delimiter (PATH_BEFORE) or the text's start comes before
 * it, or a `/` when target is relative (src/a.ts in /repo/src/a.ts, C:/repo/src/a.ts or ./src/a.ts; a path from `/` or
 * a drive, C:/repo/src/a.ts, is not relative, so /other/C:/repo/src/a.ts does not name it), and a delimiter
 * (PATH_AFTER) or the end after it, or `:` before a digit, a space or the end (a.ts:37), or `.` before a space or the
 * end (a sentence's). So src/a.ts is not named by my-src/a.ts, by src/a.tsx or by src/a.ts.bak. Case-sensitive. Pure.
 */
function mentionsFile(text: string, target: string): boolean {
  const hay = text.includes("\\") ? text.replace(/\\+"/gu, '"').replace(/\\+/gu, "/") : text;
  const relative = !target.startsWith("/") && !/^[A-Za-z]:\//u.test(target);
  for (let at = hay.indexOf(target); at !== -1; at = hay.indexOf(target, at + 1)) {
    const before = hay[at - 1];
    if (before !== undefined && !PATH_BEFORE.test(before) && !(relative && before === "/")) continue;
    const end = at + target.length;
    const after = hay[end];
    if (after === undefined || PATH_AFTER.test(after)) return true;
    const next = hay[end + 1];
    if (after === ":" && (next === undefined || /[\s\d]/u.test(next))) return true;
    if (after === "." && (next === undefined || /\s/u.test(next))) return true;
  }
  return false;
}

/** The SQL function the file filter calls: mentionsFile of an entry's text and the target, 1 or 0. */
const MENTIONS_FILE_FUNCTION = "agent_whisker_mentions_file";

/** The connections MENTIONS_FILE_FUNCTION is defined on. */
const withFileFunction = new WeakSet<DatabaseSync>();

/** Define MENTIONS_FILE_FUNCTION on db, a deterministic SQL function, the first time a connection needs it. */
function defineMentionsFile(db: DatabaseSync): void {
  if (withFileFunction.has(db)) return;
  db.function(MENTIONS_FILE_FUNCTION, { deterministic: true }, (text, target) =>
    typeof text === "string" && typeof target === "string" && mentionsFile(text, target) ? 1 : 0,
  );
  withFileFunction.add(db);
}

/**
 * The predicate on sessions s, and its bound parameters, that keeps those with a shown entry of any role whose text
 * names file (mentionsFile, defined on db by defineMentionsFile). On the session index (kept)
 * the entries come from entry_fts holding the file's phrase, so only they are read; without a phrase, or on
 * truth/sessions.db alone (main), every shown entry of schema's. One subquery, evaluated once per statement.
 */
function fileFilter(
  db: DatabaseSync,
  file: { target: string; match: string | null },
  schema: "main" | "kept",
): { sql: string; params: string[] } {
  defineMentionsFile(db);
  const named = `${SHOWN_ENTRY_2} AND ${MENTIONS_FILE_FUNCTION}(e2.text, ?)`;
  const join = `JOIN ${schema}.sessions s2 ON s2.session_key = e2.session_key`;
  if (schema === "kept" && file.match !== null)
    return {
      sql: `s.session_key IN (SELECT e2.session_key FROM entry_fts ef
        JOIN kept.entries e2 ON e2.entry_id = ef.rowid ${join}
        WHERE ef.entry_fts MATCH ? AND ${named})`,
      params: [file.match, file.target],
    };
  return {
    sql: `s.session_key IN (SELECT e2.session_key FROM ${schema}.entries e2 ${join} WHERE ${named})`,
    params: [file.target],
  };
}

/**
 * Refuse a session argument (named name in the message) that is not a non-empty string of at most 512 characters
 * without U+0000: InvalidArgument. Pure.
 */
function checkSessionName(id: unknown, name: string): asserts id is string {
  if (typeof id !== "string" || !id || id.length > 512 || id.includes("\0"))
    throw invalidArgument(`${name} must be a session id`);
}

/**
 * Convert a local calendar date or ISO 8601 timestamp into the corresponding
 * half-open interval bound. Use midnight tomorrow for a date upper bound and
 * add one millisecond for an instant upper bound. Throw InvalidArgument for
 * invalid formats or impossible dates.
 */
function timeBound(value: unknown, name: "since" | "until"): number {
  if (typeof value === "string") {
    const day = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
    if (day !== null) {
      const [year, month, date] = [Number(day[1]), Number(day[2]), Number(day[3])];
      const start = new Date(0);
      start.setFullYear(year, month - 1, date);
      start.setHours(0, 0, 0, 0);
      if (start.getFullYear() === year && start.getMonth() === month - 1 && start.getDate() === date) {
        if (name === "until") start.setDate(start.getDate() + 1);
        return start.getTime();
      }
    } else if (value.includes("T")) {
      const calendar = /^(\d{4}-\d{2}-\d{2})T/u.exec(value);
      if (calendar !== null) timeBound(calendar[1], "since");
      const instant = Date.parse(value);
      if (Number.isFinite(instant)) return name === "until" ? instant + 1 : instant;
    }
  }
  throw invalidArgument(`${name} must be a date YYYY-MM-DD or an ISO 8601 date-time`);
}

/**
 * Attach the existing authoritative database via a read-only URI and search in
 * one read transaction. Do not create or write it.
 */
function withReader<T>(ctx: CallContext, fn: (db: DatabaseSync | null) => T): T {
  const opened = ctx.openedSessions();
  const db = opened ?? peekSessionsDb(ctx.paths.sessions);
  if (db === null) return fn(null);
  try {
    const kept = peekKeptSessionsDb(ctx.paths.keptSessions, { check: false });
    if (kept === null) return fn(null);
    kept.close();
    const uri = pathToFileURL(ctx.paths.keptSessions);
    uri.searchParams.set("mode", "ro");
    const attach = db.prepare("ATTACH DATABASE ? AS kept");
    attach.setReadBigInts(true);
    attach.run(uri.href);
    try {
      return inReadTx(db, () => fn(db));
    } finally {
      db.exec("DETACH DATABASE kept");
    }
  } catch (error) {
    throw sessionsError(error, ctx);
  } finally {
    if (opened === null) db.close();
  }
}

/**
 * Build WHERE predicates and bound parameters for parent, session, exceptSession (when it names one shown session),
 * harness, the sources shown, cwd prefix, project paths, subagents, file, and time, each as ` AND <predicate>` over
 * the sessions s. time identifies the entry or session time columns the bounds apply to (timeFilter), or is null for
 * no time predicate. schema names truth/sessions.db as in findSession: kept when it is attached to the session index
 * (search), main when it is the connection's own database.
 * Throw NoSuchSession when parent is neither the id nor the unique native id of a primary session, or when session
 * names no single session.
 */
function scopeFilter(
  db: DatabaseSync,
  q: CheckedSearch,
  time: { since: string; until: string } | null,
  schema: "main" | "kept" = "kept",
): { sql: string; params: (string | number)[] } {
  const parts: string[] = [];
  const params: (string | number)[] = [];
  if (q.parent !== undefined) {
    const byId = db
      .prepare(`SELECT harness, native_id FROM ${schema}.sessions WHERE id = ? AND subagent = 0`)
      .get(q.parent);
    // A native id is counted among the sessions shown: one of a program that is off neither answers to it nor makes it
    // ambiguous, and is named only when nothing shown answers.
    const rows = byId
      ? [byId]
      : db
          .prepare(
            `SELECT s.harness, s.native_id FROM ${schema}.sessions s WHERE s.native_id = ? AND s.subagent = 0${shownSql(q.off)} LIMIT 2`,
          )
          .all(q.parent);
    const hidden =
      rows.length === 0 && q.off.length > 0
        ? db
            .prepare(`SELECT harness FROM ${schema}.sessions WHERE native_id = ? AND subagent = 0 LIMIT 1`)
            .get(q.parent)
        : undefined;
    if (hidden !== undefined) throw offSession(q.parent, String(hidden.harness));
    // NoSuchSession, as session_read answers an unknown session, so that it is not taken for a parent without children.
    if (rows.length !== 1)
      throw new StoreError(
        "NoSuchSession",
        `no primary session ${JSON.stringify(q.parent.slice(0, 80))} in the session index; pass a main session's id from a session search`,
      );
    const harness = String(rows[0]?.harness);
    if (q.off.some((id) => id === harness)) throw offSession(q.parent, harness);
    if (!hasLinks(db, schema)) parts.push("0");
    else {
      parts.push(
        `s.subagent = 1 AND s.harness = ? AND EXISTS (SELECT 1 FROM ${schema}.session_links l WHERE l.id = s.id AND l.parent_native_id = ?)`,
      );
      params.push(String(rows[0]?.harness), String(rows[0]?.native_id));
    }
  }
  if (q.session !== undefined) {
    parts.push("s.id = ?");
    params.push(findShown(db, q.session, q.off, schema).id);
  }
  const left = q.exceptSession === undefined ? null : namedSession(db, q.exceptSession, q.off, schema);
  if (left !== null) {
    parts.push("s.id <> ?");
    params.push(left);
  }
  if (q.harness !== null) {
    parts.push("s.harness = ?");
    params.push(q.harness);
  }
  const shown = shownSql(q.off);
  if (shown !== "") parts.push(shown.slice(" AND ".length));
  if (q.cwd !== null) {
    parts.push(`EXISTS (SELECT 1 FROM json_each(?) p WHERE ${PATH_MATCH})`);
    params.push(JSON.stringify([q.cwd]));
  }
  if (q.projectPaths !== undefined) {
    parts.push(`EXISTS (SELECT 1 FROM json_each(?) p WHERE ${PATH_MATCH})`);
    params.push(JSON.stringify(q.projectPaths));
  }
  if (!q.subagents) parts.push("s.subagent = 0");
  if (q.file !== null) {
    const named = fileFilter(db, q.file, schema);
    parts.push(named.sql);
    params.push(...named.params);
  }
  const bounds = time === null ? { sql: "", params: [] } : timeFilter(q, time);
  return { sql: parts.map((part) => ` AND ${part}`).join("") + bounds.sql, params: [...params, ...bounds.params] };
}

/**
 * The time bounds of q as ` AND <predicate>` SQL and its bound parameters: since inclusive on the column time.since
 * and until exclusive on time.until, the half-open interval checkSearch made of them; "" when neither is given. Pure.
 */
function timeFilter(
  q: Pick<CheckedSearch, "sinceMs" | "untilMs">,
  time: { since: string; until: string },
): { sql: string; params: number[] } {
  const parts: string[] = [];
  const params: number[] = [];
  if (q.sinceMs !== null) {
    parts.push(`${time.since} >= ?`);
    params.push(q.sinceMs);
  }
  if (q.untilMs !== null) {
    parts.push(`${time.until} < ?`);
    params.push(q.untilMs);
  }
  return { sql: parts.map((part) => ` AND ${part}`).join(""), params };
}

/**
 * Match path prefixes on directory boundaries, including roots with trailing separators removed. A directory in drive
 * or share form (pathPrefix lowered it) is compared with the session's cwd as SQLite's lower() gives it, which folds
 * ASCII letters only; any other directory is compared as it is.
 */
const PATH_MATCH = (() => {
  const match = (cwd: string) => `${cwd} = p.value OR substr(${cwd}, 1, length(p.value) + 1) = p.value || '/'
  OR (substr(p.value, 1, 1) <> '/' AND substr(${cwd}, 1, length(p.value) + 1) = p.value || char(92))`;
  const windows = String.raw`p.value GLOB '[A-Za-z]:*' OR p.value GLOB '\\*\*'`;
  return `CASE WHEN ${windows} THEN ${match("lower(s.cwd)")} ELSE ${match("s.cwd")} END`;
})();

/** A directory in drive or share form: pathPrefix's test, the same as PATH_MATCH's GLOBs. */
const WINDOWS_DIR = /^(?:[A-Za-z]:|\\\\[\s\S]*\\)/u;

function pathPrefix(dir: string): string {
  const trimmed = dir.startsWith("/") ? dir.replace(/\/+$/u, "") : dir.replace(/[/\\]+$/u, "");
  return WINDOWS_DIR.test(trimmed) ? trimmed.replace(/[A-Z]/gu, (c) => c.toLowerCase()) : trimmed;
}

/** The columns of kept.sessions s and kept.files f that summaryOf reads. */
const SUMMARY_COLUMNS =
  "s.id, s.harness, s.native_id, s.cwd, s.title, s.subagent, s.first_ms, s.last_ms, s.entries, f.gone_ms";

/**
 * A listed session from a row of SUMMARY_COLUMNS, with its parent resolved by parent, the caller's lookup in the same
 * snapshot (parentLookup).
 */
function summaryOf(parent: ReturnType<typeof parentLookup>, row: Record<string, unknown>): SessionSummary {
  const subagent = Number(row.subagent) === 1;
  return {
    session: String(row.id),
    harness: String(row.harness),
    nativeId: String(row.native_id),
    cwd: String(row.cwd),
    title: shownTitle(String(row.title)),
    subagent,
    ...parent(String(row.id), subagent),
    firstMs: Number(row.first_ms),
    lastMs: Number(row.last_ms),
    entries: Number(row.entries),
    ...(row.gone_ms !== null ? { sourceGone: true as const } : {}),
  };
}

/** The UTF-8 bytes of a listed session's recent at most, its ellipsis included. */
const RECENT_BYTES = 100;

/** The characters of a listed session's latest user request, as previewed, that recentOf reads: far more than it shows. */
const RECENT_CHARS = 1000;

/**
 * The latest user request of each session listSessions lists, for recent: its last shown user entry (SHOWN_ENTRY, so
 * no hidden command marker) that a person typed, as role user keeps it (rolePredicate: no notice, agent message or
 * interrupt marker), with its harness; undefined when it has none. A request starting with `<` counts, such as one
 * opening with HTML, a paste, or a single line naming the notification tag. The (session_key, ordinal) index reads a
 * session's user entries backwards from its last entry, and the read stops at the first such request.
 */
function latestRequest(db: DatabaseSync): (id: string) => { harness: string; text: string } | undefined {
  const request = db.prepare(
    `SELECT s.harness AS harness, e.text AS text FROM kept.sessions s
      JOIN kept.entries e ON e.session_key = s.session_key
      WHERE s.id = ? AND ${rolePredicate("user", shownOriginSql(db, "kept"))} AND ${SHOWN_ENTRY}
      ORDER BY e.ordinal DESC LIMIT 1`,
  );
  return (id) => {
    const row = request.get(id);
    return row === undefined ? undefined : { harness: String(row.harness), text: String(row.text) };
  };
}

/**
 * A listed session's recent from the start of its latest user request: its text as a preview shows it (shownUserText:
 * no leading system reminder, pasted blocks without their tags, a large one marked), on one line (whitespace runs as
 * one space), clipped to RECENT_BYTES with an ellipsis; nothing when there is no such request or the title (as shown,
 * its ellipsis aside) and the request begin alike, one being the start of the other, as when the title was taken from
 * it. Pure.
 */
function recentOf(title: string, request: { harness: string; text: string } | undefined): { recent?: string } {
  if (request === undefined) return {};
  const line = shownUserText(request.harness, "user", null, request.text)
    .slice(0, RECENT_CHARS)
    .replace(/\s+/gu, " ")
    .trim();
  const head = title.replace(/…$/u, "").replace(/\s+/gu, " ").trim();
  if (line === "" || (head !== "" && (line.startsWith(head) || head.startsWith(line)))) return {};
  return {
    recent: Buffer.byteLength(line) <= RECENT_BYTES ? line : `${clipBytes(line, RECENT_BYTES - 3).trimEnd()}…`,
  };
}

/**
 * Read limit + 1 recent sessions, ordered by last entry time descending and ID
 * ascending. The extra row answers whether another page exists. Each listed session has recent when recentOf gives it.
 */
function listSessions(db: DatabaseSync, q: CheckedSearch): { sessions: SessionSummary[]; next?: string } {
  const filter = scopeFilter(db, q, { since: "s.last_ms", until: "s.first_ms" });
  if (q.after !== undefined) {
    // Bound the index time scan so later pages do not revisit newer sessions.
    filter.sql += " AND s.last_ms <= ? AND (s.last_ms < ? OR s.id > ?)";
    filter.params.push(q.after.lastMs, q.after.lastMs, q.after.id);
  }
  const rows = db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS} FROM kept.sessions s CROSS JOIN kept.files f USING(id)
        WHERE 1 = 1${filter.sql} ORDER BY s.last_ms DESC, s.id LIMIT ?`,
    )
    .all(...filter.params, q.limit + 1);
  const parent = parentLookup(db, "kept");
  // Asked for the listed sessions only, after the page is chosen: a backward index scan to each one's latest request.
  const latest = latestRequest(db);
  const sessions = rows.slice(0, q.limit).map((row) => {
    const summary = summaryOf(parent, row);
    return { ...summary, ...recentOf(summary.title, latest(summary.session)) };
  });
  const last = sessions.at(-1);
  return {
    sessions,
    ...(rows.length > q.limit && last !== undefined ? { next: JSON.stringify([last.lastMs, last.session]) } : {}),
  };
}

/** Candidate row ID and sort fields. Text and display metadata are not used for ranking. */
type RankedEntry = {
  entryId: number;
  session: string;
  ordinal: number;
};

/**
 * A fused candidate: its ranks in every list that retrieved it, whether it holds every word of a subquery (complete:
 * an every-word list retrieved it, or the index says so), which subqueries retrieved it, and, in a dialogue search,
 * whether its shown origin is not NULL (injected: a delivery, weighed by INJECTED_WEIGHT), and whether it is a program's
 * summary.
 */
type Fused = {
  candidate: RankedEntry;
  ranks: number[];
  complete: boolean;
  queries: Set<number>;
  injected: boolean;
  summary: boolean;
};

/**
 * Rank, cap, shape and count what was left out:
 * 1. each subquery's top 50 by the every-word match when it has more than one unit, then by the any-word match unless
 *    the first list filled its 50 places or, without group, the complete entries fill limit; a list that cannot hold
 *    every match holds at most three entries of a session (no cap in a search kept to one session);
 * 2. the lists fused by reciprocal rank, an entry a list set aside for its session's room with that rank when another
 *    list retrieved it too; entries holding every word of a subquery first, among them an entry outside a full
 *    every-word list that the index says holds its words; in a dialogue search an entry of a shown origin (a
 *    notification, an agent's message, an interrupt marker, a summary) weighed by INJECTED_WEIGHT, in its lists' BM25
 *    order and in the fused score, so the turns a person typed and the assistant wrote come before deliveries echoing
 *    their words;
 * 3. one summary per session, its latest, in the place of its first (latestSummaries); then at most three hits per
 *    session and limit hits (groups with group: session), counting what a larger limit adds
 *    (more) and the entries the lists read of an answered session beyond its hits shown (capped);
 * 4. excerpts, words held by a partial hit and the CJK coverage from the retained text of the kept hits only;
 * 5. when the hits leave places within limit, the sessions in scope whose title, given by the user or the agent
 *    program, holds every word of a subquery and that have no hit (titleMatches), newest first, in those places;
 * 6. when asked and the hits are not all complete and up to limit, the complete entries the filters left out.
 */
function findEntries(db: DatabaseSync, q: CheckedSearch): { hits: SessionHit[]; titled?: SessionSummary[] } & LeftOut {
  const filter = scopeFilter(db, q, { since: "e.ts_ms", until: "e.ts_ms" });
  const originSql = shownOriginSql(db, "kept");
  const roleFilter = q.role === undefined ? "" : ` AND ${rolePredicate(q.role, originSql)}`;
  const one = q.session !== undefined;
  const bySession = q.group === "session" && !one;
  const dialogue = q.role === "dialogue";
  // BM25 is negative, better first: a weight below 1 moves a delivery behind a turn of the same score.
  const weight = dialogue ? `(CASE WHEN (${originSql}) IS NULL THEN 1.0 ELSE ${INJECTED_WEIGHT} END) * ` : "";
  const statement = db.prepare(
    `SELECT e.entry_id, e.ordinal, s.id, ${weight}bm25(entry_fts, 1.0, 1.0, 0.0, 0.0) AS score,
            (${originSql}) IS 'summary' AS summary${dialogue ? `, (${originSql}) IS NOT NULL AS injected` : ""}
       FROM entry_fts
       JOIN kept.entries e ON e.entry_id = entry_fts.rowid
       JOIN kept.sessions s ON s.session_key = e.session_key
       JOIN kept.files f USING(id)
      WHERE entry_fts MATCH ?${filter.sql}${roleFilter}
        AND ${SHOWN_ENTRY}
        AND s.id NOT IN (SELECT value FROM json_each(?))
      ORDER BY score, s.id, e.ordinal
      LIMIT ?`,
  );
  const fused = new Map<number, Fused>();
  // Entries a list read but left out for their session's room, with the place each would have taken there.
  const aside = new Map<number, Fused>();
  // Every entry a list read, by session: what capped counts beyond the hits shown.
  const read = new Map<string, Set<number>>();
  /**
   * One list: the first PER_QUERY entries in score order and, when more entries match than it has places, at most
   * SESSION_HITS_PER_SESSION of a session (no cap in a search kept to one session), so that a session matching more
   * entries than the list holds cannot take every place. It reads READ_PER_QUERY rows and, while it is short and more
   * rows exist, reads twice as many again without the sessions already at the cap. An entry left out for its session's
   * room goes aside with the place it would have taken. Returns how many entries it holds.
   */
  const add = (match: string, query: number, complete: boolean): number => {
    let perSession = SESSION_HITS_PER_SESSION;
    const listed = new Map<string, number>();
    const atCap: string[] = [];
    const taken = new Set<number>();
    const setAside = new Set<number>();
    for (let reach = one ? PER_QUERY : READ_PER_QUERY; ; reach *= 2) {
      const rows = statement.all(match, ...filter.params, JSON.stringify(atCap), reach);
      // When every matching entry fits, no session crowds another out: the list takes them all.
      if (one || (atCap.length === 0 && taken.size === 0 && rows.length <= PER_QUERY)) perSession = PER_QUERY;
      for (const row of rows) {
        if (taken.size === PER_QUERY) break;
        const entryId = Number(row.entry_id);
        const session = String(row.id);
        read.set(session, (read.get(session) ?? new Set()).add(entryId));
        const count = listed.get(session) ?? 0;
        if (taken.has(entryId) || setAside.has(entryId)) continue;
        const into = count >= perSession ? aside : fused;
        if (into === aside) setAside.add(entryId);
        else {
          listed.set(session, count + 1);
          if (count + 1 === perSession) atCap.push(session);
          taken.add(entryId);
        }
        const known = into.get(entryId) ?? {
          candidate: { entryId, session, ordinal: Number(row.ordinal) },
          ranks: [],
          complete: false,
          queries: new Set<number>(),
          injected: Number(row.injected ?? 0) === 1,
          summary: Number(row.summary) === 1,
        };
        // An entry set aside ranks where it would have been placed, behind the entries placed so far.
        known.ranks.push(into === aside ? taken.size + 1 : taken.size);
        known.complete ||= complete;
        known.queries.add(query);
        into.set(entryId, known);
      }
      if (taken.size === PER_QUERY || rows.length < reach) return taken.size;
    }
  };
  // The every-word expressions whose list filled its places: an entry holding every word may lie beyond them.
  const full: string[] = [];
  const partial: number[] = [];
  q.matches.forEach((match, query) => {
    if (match === null) return;
    const all = q.allMatches[query] ?? null;
    // An entry the any-word match ranks below 50 others may still hold every word, so that match has its own list,
    // taken first.
    if (all === null) {
      if (add(match, query, true) === PER_QUERY) full.push(match);
    } else if (add(all, query, true) < PER_QUERY) partial.push(query);
    else full.push(all);
  });
  // Partial matches rank after the complete ones, so the any-word lists, as costly for common words, are read only
  // when the complete entries cannot fill the hits by themselves: those of a session count up to the cap.
  const completeOf = new Map<string, number>();
  for (const { candidate } of fused.values())
    completeOf.set(candidate.session, (completeOf.get(candidate.session) ?? 0) + 1);
  const shown = [...completeOf.values()].reduce((sum, n) => sum + (one ? n : Math.min(n, SESSION_HITS_PER_SESSION)), 0);
  if (bySession || shown < q.limit) for (const query of partial) add(q.matches[query] as string, query, false);
  // An entry set aside in one list is fused with that rank when another list retrieved it too, placed or set aside:
  // its session's room in each list must not hide the entry that answers several subqueries. One that only a single
  // list retrieved stays out, as before: in that list it ranks behind the entries of its session placed there.
  for (const [entryId, entry] of aside) {
    const placed = fused.get(entryId);
    if (placed !== undefined) {
      placed.ranks.push(...entry.ranks);
      placed.complete ||= entry.complete;
      for (const query of entry.queries) placed.queries.add(query);
    } else if (entry.ranks.length > 1) fused.set(entryId, entry);
  }
  // Rowids are bound as integers: FTS5 ignores a rowid constraint given as a floating-point number.
  const holds = db.prepare("SELECT 1 FROM entry_fts WHERE entry_fts MATCH ? AND rowid = ?");
  // An entry outside a full every-word list that holds every word ranks as complete, as its label says. Outside a list
  // that was not full, only one capped by its session's three can, and those three rank before it.
  for (const entry of fused.values())
    entry.complete ||= full.some((match) => holds.get(match, BigInt(entry.candidate.entryId)) !== undefined);
  const ranked = [...fused.values()]
    .map((entry) => ({
      ...entry,
      // Add scores in a fixed order so floating-point rounding cannot break ties differently.
      score: rrfScore(entry.ranks) * (dialogue && entry.injected ? INJECTED_WEIGHT : 1),
    }))
    .sort(
      (a, b) =>
        Number(b.complete) - Number(a.complete) ||
        b.score - a.score ||
        compareText(a.candidate.session, b.candidate.session) ||
        a.candidate.ordinal - b.candidate.ordinal,
    );
  // Hits per session within the cap (shown, or left out by limit), hits shown per session, and what was left out.
  const counted = new Map<string, number>();
  const answered = new Map<string, number>();
  let more = 0;
  const kept: Fused[] = [];
  const { entries: oneSummaryEach, earlier } = latestSummaries(ranked);
  for (const entry of oneSummaryEach) {
    const session = entry.candidate.session;
    const count = counted.get(session) ?? 0;
    if (!one && count >= SESSION_HITS_PER_SESSION) continue;
    counted.set(session, count + 1);
    const room = bySession ? answered.has(session) || answered.size < q.limit : kept.length < q.limit;
    if (!room) {
      more++;
      continue;
    }
    kept.push(entry);
    answered.set(session, (answered.get(session) ?? 0) + 1);
  }
  // What the answer leaves out of an answered session, by the limit or by the cap: the entries of it the lists read,
  // less its hits shown. A search kept to one session has none: its more counts them.
  const capped = new Map<string, number>();
  if (!one)
    for (const [session, shown] of answered) {
      const left = (read.get(session)?.size ?? 0) - shown;
      if (left > 0) capped.set(session, left);
    }
  // Sessions found by their title take the places the hits leave, so they never crowd out an entry that matched.
  const room = one ? 0 : q.limit - (bySession ? answered.size : kept.length);
  const titled = room > 0 ? titleMatches(db, q) : new Set<string>();
  const payload = db.prepare(
    `SELECT e.role, ${originSql} AS origin, e.ts_ms, e.text, length(e.text) AS chars, s.harness,
            s.native_id, s.cwd, s.title, s.subagent, s.first_ms, s.last_ms, s.entries, f.gone_ms
       FROM kept.entries e
       JOIN kept.sessions s ON s.session_key = e.session_key
       JOIN kept.files f USING(id)
      WHERE e.entry_id = ?`,
  );
  const words = [...new Map(q.words.flat().map((word) => [word.word, word])).values()];
  const texts: string[] = [];
  const parent = parentLookup(db, "kept");
  const hits = kept.map(({ candidate: { entryId, session, ordinal }, complete, summary }): SessionHit => {
    const row = payload.get(entryId);
    if (row === undefined) throw new InternalError("ranked session entry missing from the read snapshot");
    const harness = String(row.harness);
    const role = roleOf(row.role);
    const shown = shownRole(role, row.origin);
    const text = String(row.text);
    texts.push(text);
    const notification = taskNotificationOf(harness, role, text);
    const excerpt = entryExcerpt(harness, role, row.origin, text, q.queries);
    const held = complete ? null : words.filter((word) => holds.get(word.match, BigInt(entryId)) !== undefined);
    const left = summary ? earlier.get(session) : undefined;
    return {
      session,
      harness,
      nativeId: String(row.native_id),
      cwd: String(row.cwd),
      title: shownTitle(String(row.title)),
      subagent: Number(row.subagent) === 1,
      ...parent(session, Number(row.subagent) === 1),
      firstMs: Number(row.first_ms),
      lastMs: Number(row.last_ms),
      entries: Number(row.entries),
      at: ordinal,
      ...shown,
      ...noticeFields(
        db,
        "kept",
        { id: session, harness, nativeId: String(row.native_id), subagent: Number(row.subagent) === 1 },
        notification,
      ),
      timeMs: Number(row.ts_ms),
      excerpt: excerpt.text,
      ...(held === null ? {} : { matched: held.map((word) => word.word) }),
      ...(excerpt.cut ? { chars: Number(row.chars) } : {}),
      ...(left === undefined ? {} : { earlierSummaries: left }),
      ...(row.gone_ms !== null ? { sourceGone: true } : {}),
    };
  });
  const alone = [...titled].filter((session) => !answered.has(session));
  more += Math.max(0, alone.length - room);
  const titledSessions =
    alone.length === 0
      ? []
      : db
          .prepare(
            `SELECT ${SUMMARY_COLUMNS} FROM kept.sessions s CROSS JOIN kept.files f USING(id)
              WHERE s.id IN (SELECT value FROM json_each(?)) ORDER BY s.last_ms DESC, s.id LIMIT ?`,
          )
          .all(JSON.stringify(alone), room)
          .map((row) => ({ ...summaryOf(parent, row), titleMatch: true as const }));
  const weakCjk = q.queries.flatMap((query, index) => {
    const coverage = kept.flatMap((entry, at) => {
      const share = entry.queries.has(index) ? cjkCoverage(query, texts[at] ?? "") : null;
      return share === null ? [] : [share];
    });
    return coverage.length > 0 && Math.max(...coverage) < CJK_WEAK_COVERAGE ? [index] : [];
  });
  const filled =
    hits.length > 0 &&
    hits.every((hit) => hit.matched === undefined) &&
    (bySession ? answered.size >= q.limit : hits.length >= q.limit);
  const outside = q.countOutside && !filled ? countOutside(db, q, originSql) : null;
  return {
    hits,
    ...(titledSessions.length === 0 ? {} : { titled: titledSessions }),
    ...(more === 0 ? {} : { more }),
    ...(capped.size === 0 ? {} : { capped: Object.fromEntries(capped) }),
    ...(outside === null ? {} : { outside }),
    ...(weakCjk.length === 0 ? {} : { weakCjk }),
  };
}

/**
 * ranked with one summary of each session: its latest, the one of the highest ordinal, in the place of the first of
 * them; and earlier, by session, how many of its summaries that left out. A program's summaries of one session repeat
 * each other, so more than one is the same words again. Pure.
 */
function latestSummaries(ranked: readonly Fused[]): { entries: Fused[]; earlier: Map<string, number> } {
  const latest = new Map<string, Fused>();
  const earlier = new Map<string, number>();
  for (const entry of ranked) {
    if (!entry.summary) continue;
    const session = entry.candidate.session;
    const known = latest.get(session);
    if (known !== undefined) earlier.set(session, (earlier.get(session) ?? 0) + 1);
    if (known === undefined || entry.candidate.ordinal > known.candidate.ordinal) latest.set(session, entry);
  }
  const placed = new Set<string>();
  const entries = ranked.flatMap((entry) => {
    if (!entry.summary) return [entry];
    const session = entry.candidate.session;
    if (placed.has(session)) return [];
    placed.add(session);
    return [latest.get(session) as Fused];
  });
  return { entries, earlier };
}

/** The FTS5 table titleMatches builds in the connection's temp schema, with the session index's columns and tokenizer. */
const TITLE_FTS_DDL = CHUNK_FTS_DDL.replace("chunk_fts", "temp.session_titles");

/** SQL for text with its spaces, tabs, carriage returns and line feeds removed. */
function unspaced(text: string): string {
  return `replace(replace(replace(replace(${text}, ' ', ''), char(9), ''), char(13), ''), char(10), '')`;
}

/**
 * SQL for the start of the user entry of session s that titleOf takes a title from, originSql being the shown origin
 * of an entry (shownOriginSql): its first shown user entry a person typed that does not start with `<`, else its first
 * such entry, else its first shown user entry of another origin that does not start with `<`, else the first of them;
 * NULL when it has none.
 */
function titleEntry(originSql: string): string {
  const first = (condition: string) =>
    `(SELECT substr(e.text, 1, 1000) FROM kept.entries e WHERE e.session_key = s.session_key AND e.role = 'user'
       AND ${SHOWN_ENTRY}${condition} ORDER BY e.ordinal LIMIT 1)`;
  const plain = " AND ltrim(e.text, ' ' || char(9, 10, 13)) NOT GLOB '<*'";
  const typed = ` AND (${originSql}) IS NULL`;
  return `coalesce(${first(typed + plain)}, ${first(typed)}, ${first(plain)}, ${first("")})`;
}

/**
 * The ids of the sessions in scope whose title, as shown (shownTitle), holds every word of one of the subqueries as
 * the session index reads an entry, and was given by the user or the agent program.
 * Scope is scopeFilter's, with since and until on the session's span as a listing takes them, and no role filter,
 * since a title is no entry. A title taken from a user entry is left out, since that entry holds its words: one that,
 * without spaces, tabs and line breaks, begins the entry titleOf takes a title from (titleEntry), checked for the
 * titles that match only. The session index holds no titles and is not changed: the titles are tokenized as entries
 * are, into an FTS5 table of the connection's temp schema that is dropped before this returns. Expects the caller's
 * read transaction; touches no file of the store.
 */
function titleMatches(db: DatabaseSync, q: CheckedSearch): Set<string> {
  const expressions = q.matches.flatMap((match, query) => (match === null ? [] : [q.allMatches[query] ?? match]));
  const scope = scopeFilter(db, q, { since: "s.last_ms", until: "s.first_ms" });
  const rows = db
    .prepare(
      `SELECT s.session_key, s.title FROM kept.sessions s CROSS JOIN kept.files f USING(id)
        WHERE s.title <> ''${scope.sql}`,
    )
    .all(...scope.params);
  const keys = new Set<number>();
  if (rows.length === 0 || expressions.length === 0) return new Set();
  db.exec(TITLE_FTS_DDL);
  try {
    const insert = db.prepare(
      "INSERT INTO session_titles(rowid, terms, pairs, h_terms, h_pairs) VALUES (?, ?, ?, '', '')",
    );
    for (const row of rows) {
      const words = tokenizeForIndex(shownTitle(String(row.title)));
      insert.run(Number(row.session_key), words.terms, words.pairs);
    }
    const match = db.prepare("SELECT rowid FROM session_titles WHERE session_titles MATCH ?");
    for (const expression of expressions) for (const row of match.all(expression)) keys.add(Number(row.rowid));
  } finally {
    db.exec("DROP TABLE temp.session_titles");
  }
  if (keys.size === 0) return new Set();
  const given = db.prepare(
    `SELECT s.id FROM kept.sessions s WHERE s.session_key IN (SELECT value FROM json_each(?))
        AND coalesce(substr(${unspaced(titleEntry(shownOriginSql(db, "kept")))}, 1, length(${unspaced("s.title")})) <> ${unspaced("s.title")}, 1)`,
  );
  return new Set(given.all(JSON.stringify([...keys])).map((row) => String(row.id)));
}

/**
 * The entries holding every word of one of the subqueries, with the other filters, that the role filter (rolePredicate
 * over originSql, the shown origin) and subagents: false left out, in one count over the index: otherRoles, those the
 * role filter leaves out in the sessions searched (with role user, notices, agent messages and interrupt markers too);
 * subagents, those the role filter keeps in subagent sessions; both, those it leaves out in subagent sessions, which
 * only lifting both filters adds. null when neither filter left anything out.
 */
function countOutside(
  db: DatabaseSync,
  q: CheckedSearch,
  originSql: string,
): { otherRoles: number; subagents: number; both: number } | null {
  const matches = q.matches.flatMap((match, query) => (match === null ? [] : [q.allMatches[query] ?? match]));
  const match = matches.length === 1 ? (matches[0] as string) : matches.map((one) => `(${one})`).join(" OR ");
  const all = q.role === undefined;
  if (matches.length === 0 || (all && q.subagents)) return null;
  const inRoles = rolePredicate(q.role, originSql);
  const searched = q.subagents ? "1" : "s.subagent = 0";
  const count = (when: string) => `sum(CASE WHEN ${when} THEN 1 ELSE 0 END)`;
  const otherRoles = all ? "0" : count(`${searched} AND NOT (${inRoles})`);
  const subagents = q.subagents ? "0" : count(`s.subagent = 1 AND ${inRoles}`);
  const both = q.subagents || all ? "0" : count(`s.subagent = 1 AND NOT (${inRoles})`);
  const wide = scopeFilter(db, { ...q, subagents: true }, { since: "e.ts_ms", until: "e.ts_ms" });
  const row = db
    .prepare(
      `SELECT coalesce(${otherRoles}, 0) AS otherRoles, coalesce(${subagents}, 0) AS subagents,
              coalesce(${both}, 0) AS both
         FROM entry_fts
         JOIN kept.entries e ON e.entry_id = entry_fts.rowid
         JOIN kept.sessions s ON s.session_key = e.session_key
         JOIN kept.files f USING(id)
        WHERE entry_fts MATCH ?${wide.sql}
          AND ${SHOWN_ENTRY}`,
    )
    .get(match, ...wide.params);
  return {
    otherRoles: Number(row?.otherRoles ?? 0),
    subagents: Number(row?.subagents ?? 0),
    both: Number(row?.both ?? 0),
  };
}

function groupHits(hits: readonly SessionHit[]): SessionHitGroup[] {
  const groups = new Map<string, SessionHitGroup>();
  for (const {
    at,
    role,
    origin,
    child,
    error,
    timeMs,
    excerpt,
    matched,
    chars,
    earlierSummaries,
    ...session
  } of hits) {
    const hit = {
      at,
      role,
      ...(origin === undefined ? {} : { origin }),
      ...(child === undefined ? {} : { child }),
      ...(error === undefined ? {} : { error }),
      timeMs,
      excerpt,
      ...(matched === undefined ? {} : { matched }),
      ...(chars === undefined ? {} : { chars }),
      ...(earlierSummaries === undefined ? {} : { earlierSummaries }),
    };
    const group = groups.get(session.session);
    if (group === undefined) groups.set(session.session, { ...session, hits: [hit] });
    else group.hits.push(hit);
  }
  return [...groups.values()];
}

/** Characters an excerpt shows before the first query word of its window. */
const EXCERPT_LEAD = 80;

/**
 * An excerpt of text: whitespace collapsed, EXCERPT_CHARS characters starting up to EXCERPT_LEAD before the query
 * word that opens the window holding the most distinct query words (densestStart), or from the start when the text
 * holds no query word, and earlier when that would leave room at the end, so a text of at most EXCERPT_CHARS is
 * whole; an ellipsis marks each clipped end, and cut says whether it clipped. Pure.
 */
function excerptOf(text: string, queries: readonly string[]): { text: string; cut: boolean } {
  const flat = text.replace(/\s+/gu, " ").trim();
  if (flat === "") return { text: "", cut: false };
  const points = Array.from(flat);
  const best = densestStart(flat, queries, EXCERPT_CHARS - EXCERPT_LEAD);
  // A window that would run past the end starts earlier instead, so an entry that fits is shown whole.
  const start = Math.max(0, Math.min(best - EXCERPT_LEAD, points.length - EXCERPT_CHARS));
  const end = Math.min(points.length, start + EXCERPT_CHARS);
  const cut = start > 0 || end < points.length;
  return { text: `${start > 0 ? "…" : ""}${points.slice(start, end).join("")}${end < points.length ? "…" : ""}`, cut };
}

/**
 * The excerpt of an entry of harness, stored role and shown origin as a hit shows it: a Claude Code task notification
 * by what it reports (notificationExcerpt); a tool call with its arguments as their own characters (shownCall); any
 * other entry by excerptOf of its text as a preview shows it (shownUserText: a Codex notice's status and text, an agent
 * message's report, no leading system reminder, pasted blocks without their tags). Only a person's request (no origin) whose query words are all left out with the
 * system-reminder blocks it starts with shows them: excerptOf of the text with those blocks, its pastes still shown
 * without their tags (pastesShown). A word only an envelope or a tag's attribute holds (an agent message's sender, a
 * paste's id, a Codex notification's JSON key) never brings the envelope or the tag back. Pure.
 */
export function entryExcerpt(
  harness: string,
  role: string,
  origin: unknown,
  text: string,
  queries: readonly string[],
): { text: string; cut: boolean } {
  const notification = taskNotificationOf(harness, role, text);
  if (notification !== null) return notificationExcerpt(notification, queries);
  const shownOrigin = typeof origin === "string" ? origin : null;
  if (role === "tool" && shownOrigin === null) return excerptOf(shownCall(text), queries);
  const shown = shownUserText(harness, role, shownOrigin, text);
  if (
    role === "user" &&
    shownOrigin === null &&
    shown !== text &&
    queries.length > 0 &&
    densestWord(shown, queries, EXCERPT_CHARS) === null
  ) {
    const reminders = leadingReminders(text);
    if (reminders !== "" && densestWord(reminders, queries, EXCERPT_CHARS) !== null)
      return excerptOf(pastesShown(text), queries);
  }
  return excerptOf(shown, queries);
}

/**
 * The excerpt of a task notification: its head, the summary, then
 * `status: <status>` and `error: <error>` when present, joined by ` · `; then, when it has a result, `result: ` and
 * excerptOf of the result alone, so the window falls where the query's words are densest in the result, else at its
 * start. With a result the head is cut to NOTIFICATION_HEAD_CHARS characters and comes on top of the window; without
 * one the excerpt is excerptOf of the head. The task id, tool-use id, output file, note and usage are never in it, and
 * cut says whether the head or the window was clipped, not that they were left out.
 */
function notificationExcerpt(
  notification: TaskNotification,
  queries: readonly string[],
): { text: string; cut: boolean } {
  const { summary, status, error, result } = notification;
  const head = [summary, status === null ? null : `status: ${status}`, error === null ? null : `error: ${error}`]
    .filter((part) => part !== null)
    .join(" · ")
    .replace(/\s+/gu, " ");
  if (result === null) return excerptOf(head, queries);
  const points = Array.from(head);
  const clipped = points.length > NOTIFICATION_HEAD_CHARS;
  const window = excerptOf(result, queries);
  return {
    text: `${clipped ? `${points.slice(0, NOTIFICATION_HEAD_CHARS).join("")}…` : head} · result: ${window.text}`,
    cut: clipped || window.cut,
  };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// The retained entries in scope, for store.grepSessions
// ---------------------------------------------------------------------------

/** The filters of a session search that visitRetainedSessions takes, each with its meaning in searchSessions. */
export type SessionFilters = Pick<
  SessionSearchQuery,
  "session" | "parent" | "harness" | "cwd" | "projectCwd" | "since" | "until" | "role" | "subagents"
>;

/**
 * A session as visitRetainedSessions gives it: its stable id (what readSession takes), stored source id (harness, as
 * on a SessionHit), working directory, title as shown (shownTitle), whether it is a subagent's, and its first and
 * last entry times.
 */
type RetainedSession = Pick<
  SessionSummary,
  "session" | "harness" | "cwd" | "title" | "subagent" | "firstMs" | "lastMs"
>;

/**
 * An entry as visitRetainedSessions gives it: at, the number readSession takes; its role and origin as shown
 * (shownRole over shownOriginSql), as on a session hit; its time and retained text.
 */
type RetainedEntry = { at: number; role: SessionItem["role"]; origin?: string; timeMs: number; text: string };

/**
 * Visit the retained sessions and entries a session filter leaves, for a search of every entry's text.
 * 1. Check filters as searchSessions checks them (InvalidArgument before any read), with its defaults: every role
 *    when role is omitted, subagent sessions included when subagents is; keep to projectCwd's sessions (keepToProject).
 * 2. Open truth/sessions.db read-only and, in one read snapshot, call visit once for each session the filters leave,
 *    newest last entry first, then by id, with its shown entries (shownEntry) that pass role, since and until, in
 *    their order, until visit returns false. A session of a source that is off is never visited, and a forgotten one
 *    is no longer retained.
 * The entries are read one row at a time and are valid only while visit runs; visit may stop reading them at any
 * entry. Reads truth/sessions.db alone: the session index is neither read, created nor caught up, and nothing is
 * written; no retained copy visits nothing. Returns noProject and off as searchSessions answers them (scopeNotes).
 * Throws InvalidArgument, NoSuchSession (parent or session naming no single session), StoreTooNew, Busy or Corrupt,
 * and what visit throws.
 */
export function visitRetainedSessions(
  ctx: CallContext,
  filters: SessionFilters,
  visit: (session: RetainedSession, entries: Iterable<RetainedEntry>) => boolean,
): { noProject?: true; off?: Harness } {
  const q = { ...asArgumentCheck(() => checkSearch(filters)), off: offSources(ctx) };
  const notes = scopeNotes(q, keepToProject(ctx, q));
  const db = peekKeptSessionsDb(ctx.paths.keptSessions, { check: ctx.check });
  if (db === null) return notes;
  try {
    inReadTx(db, () => {
      const scope = scopeFilter(db, q, null, "main");
      const time = timeFilter(q, { since: "e.ts_ms", until: "e.ts_ms" });
      const originSql = shownOriginSql(db, "main");
      const chosen = q.role === undefined ? "" : ` AND ${rolePredicate(q.role, originSql)}`;
      const entries = db.prepare(
        `SELECT e.ordinal, e.role, ${originSql} AS origin, e.ts_ms, e.text ${READ_FROM}
          WHERE e.session_key = ?${time.sql}${chosen} AND ${SHOWN_ENTRY} ORDER BY e.ordinal`,
      );
      const sessions = db.prepare(
        `SELECT s.session_key, s.id, s.harness, s.cwd, s.title, s.subagent, s.first_ms, s.last_ms FROM sessions s
          WHERE 1 = 1${scope.sql} ORDER BY s.last_ms DESC, s.id`,
      );
      for (const row of sessions.iterate(...scope.params)) {
        const session: RetainedSession = {
          session: String(row.id),
          harness: String(row.harness),
          cwd: String(row.cwd),
          title: shownTitle(String(row.title)),
          subagent: Number(row.subagent) === 1,
          firstMs: Number(row.first_ms),
          lastMs: Number(row.last_ms),
        };
        if (!visit(session, retainedEntries(entries.iterate(Number(row.session_key), ...time.params)))) break;
      }
    });
    return notes;
  } catch (error) {
    throw sessionsError(error, ctx);
  } finally {
    db.close();
  }
}

/** The RetainedEntry of each row of visitRetainedSessions' entry statement, in the rows' order. */
function* retainedEntries(rows: Iterable<Record<string, unknown>>): Generator<RetainedEntry> {
  for (const row of rows) {
    const { role, origin } = shownRole(roleOf(row.role), row.origin);
    yield {
      at: Number(row.ordinal),
      role,
      ...(origin === undefined ? {} : { origin }),
      timeMs: Number(row.ts_ms),
      text: String(row.text),
    };
  }
}
