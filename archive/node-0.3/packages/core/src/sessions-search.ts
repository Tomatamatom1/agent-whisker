// Session search, listing and counts over the session index with truth/sessions.db attached read-only. Nothing here
// creates, upgrades or catches up a database. Ranking rows stay narrow: excerpt text and display metadata are read
// after fusion and the result caps, and the eligibility filters apply before each query's limit.

import { posix, win32 } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { shownCall } from "./call-text.ts";
import type { CallContext } from "./context.ts";
import { peekKeptSessionsDb, peekSessionsDb } from "./db.ts";
import { asArgumentCheck, InternalError, invalidArgument, StoreError } from "./errors.ts";
import {
  assessment,
  LOCAL_MIN,
  limitReport,
  literalAbsence,
  resolve,
  unsupportedAlternatives,
} from "./evidence/graph.ts";
import { libraryAliases, libraryRecords } from "./evidence/library.ts";
import {
  conceptMatches,
  localSupport,
  parallelTerms,
  type Route,
  routeQuery,
  wantsDecision,
} from "./evidence/query.ts";
import { sessionRecords } from "./evidence/session.ts";
import type { Assessment, EvidenceRecord } from "./evidence/types.ts";
import { densestStart, densestWord, excerptWithin } from "./excerpt.ts";
import { clipBytes } from "./extract.ts";
import { registeredProjectPaths, storeResolveProject } from "./project.ts";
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
  anyWordMatch,
  CJK_WEAK_COVERAGE,
  cjkCoverage,
  hanCompoundMatch,
  keywordCoverage,
  MAX_QUERY_BYTES,
  nearWordsMatch,
  type QueryWord,
  queryWords,
  tokenizeForIndex,
} from "./tokenize.ts";
import { checkLimit, checkQueryObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

export const SESSION_MAX_QUERIES = 8;

/** No maximum: the limit only bounds how much one call returns. */
const SESSION_DEFAULT_LIMIT = 8;

/** So one long session cannot crowd out others; a search kept to one session has no cap. */
const SESSION_HITS_PER_SESSION = 3;

const PER_QUERY = 50;

/**
 * For an entry with a shown origin (notification, agent message, interrupt, summary) in a dialogue search: it is a
 * delivery or an echo and often repeats the dialogue's words. It ranks behind a comparable typed turn, while a complete
 * match still beats a partial one, and two subqueries' hit (2 × 0.85 / 61) beats one subquery's (1 / 61).
 */
const INJECTED_WEIGHT = 0.85;

/**
 * Reading four times PER_QUERY costs as little as PER_QUERY, since the cost is in matching and scoring every row, and
 * it is enough unless a few sessions hold most of the best-scoring entries.
 */
const READ_PER_QUERY = 4 * PER_QUERY;

/** Characters, not bytes. */
const EXCERPT_CHARS = 300;

/** A task notification's summary, status and error come on top of its result's EXCERPT_CHARS. */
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
  "projectEvidence",
  "after",
  "countOutside",
  "file",
  "exceptSession",
  "caller",
  "maxExcerptBytes",
]);

/** [sinceMs, untilMs) is half-open. */
type CheckedSearch = {
  parent?: string;
  session?: string;
  exceptSession?: string;
  caller?: SessionSearchQuery["caller"];
  maxExcerptBytes?: number;
  queries: string[];
  matches: (string | null)[];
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
  projectEvidence: boolean;
  projectPaths?: string[];
  after?: { lastMs: number; id: string };
  ignored: string[];
  countOutside: boolean;
  /** checkSearch gives none; the caller sets the handle's. */
  off: readonly Harness[];
  file: { target: string; match: string | null } | null;
};

/** Read-only, apart from titled tokenizing titles into a table of the connection's temp schema. */
export function storeSearchSessions(ctx: CallContext, query: SessionSearchQuery): SessionSearchResult {
  const q = { ...asArgumentCheck(() => checkSearch(query)), off: offSources(ctx) };
  const listing = q.queries.length === 0;
  const adjusted = {
    ...(q.ignored.length === 0 ? {} : { ignored: q.ignored }),
    ...scopeNotes(q, keepToProject(ctx, q)),
  };
  const base = routeQuery(q.queries);
  const project =
    base && q.projectCwd ? storeResolveProject(ctx, { cwd: q.projectCwd, maxTier: "personal" })?.scope : undefined;
  const route =
    base && libraryAliases(ctx, { scopes: project ? ["user", project] : ["user"], maxTier: "personal" }, base, true);
  let history: EvidenceRecord[] = [];
  if (
    project &&
    route &&
    wantsDecision(route) &&
    q.projectEvidence &&
    q.sinceMs === null &&
    q.untilMs === null &&
    !q.file &&
    !q.session &&
    !q.parent &&
    (!q.role || q.role === "dialogue")
  ) {
    try {
      history = libraryRecords(ctx, { scopes: [project], maxTier: "personal" }, route).records;
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
    }
  }
  const found = withReader(ctx, (db): SessionSearchResult => {
    const syncedMs = usableSyncedMs(db);
    const ready = syncedMs !== null && db !== null;
    if (listing) return { mode: "sessions", syncedMs, ...(ready ? listSessions(db, q) : { sessions: [] }) };
    const { hits, ...left } = ready
      ? findEntries(db, q, route, project, history)
      : { hits: [], ...(route ? assessment(resolve([], route), [], false, true) : literalAbsence(q.queries, true)) };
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
 * The sessions searchSessions with the same queries and no role gives complete hits, without its caps, ranking or
 * titles. each gives what one call per query would, for the price of one opening of the databases.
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
 * For each query the number of main sessions countSessions would give, except that counting stops at atMost + 1: the
 * caller asks only whether a word is rare. A common word matches tens of thousands of entries, so this reads the index's
 * row ids alone and takes a session from the range its entries lie in, and an entry's text only once or so a session.
 * null without a usable index.
 */
export function storeCountSessionsUpTo(
  ctx: CallContext,
  queries: readonly string[],
  { atMost, exceptSession }: { atMost: number; exceptSession?: string },
): number[] | null {
  const q = {
    ...asArgumentCheck(() => checkSearch({ queries, subagents: false, exceptSession })),
    off: offSources(ctx),
  };
  return withReader(ctx, (db) => {
    if (db === null || usableSyncedMs(db) === null) return null;
    const filter = scopeFilter(db, q, null);
    const ranges = db
      .prepare(
        `SELECT i.first_entry AS first, i.last_entry AS last FROM indexed_sessions i
           JOIN kept.sessions s ON s.session_key = i.session_key
          WHERE 1${filter.sql} ORDER BY i.first_entry`,
      )
      .all(...filter.params)
      .map((row) => ({ first: Number(row.first), last: Number(row.last) }));
    const matching = db.prepare("SELECT rowid AS id FROM entry_fts WHERE entry_fts MATCH ? ORDER BY rowid");
    const shown = db.prepare(
      `SELECT 1 FROM kept.entries e JOIN kept.sessions s ON s.session_key = e.session_key
        WHERE e.entry_id = ? AND ${SHOWN_ENTRY}`,
    );
    return q.matches.map((match, index) => {
      const complete = q.allMatches[index] ?? match;
      if (complete === null) return 0;
      let sessions = 0;
      let at = 0;
      for (const row of matching.iterate(complete)) {
        const id = Number(row.id);
        while (at < ranges.length && (ranges[at]?.last ?? 0) < id) at++;
        const range = ranges[at];
        if (range === undefined) break;
        if (id < range.first || shown.get(BigInt(id)) === undefined) continue;
        at++;
        if (++sessions > atMost) break;
      }
      return sessions;
    });
  });
}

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

/** Sets q.projectPaths; true when no registered project matches projectCwd (noProject). */
function keepToProject(ctx: CallContext, q: CheckedSearch): boolean {
  if (q.projectCwd === undefined) return false;
  const paths = registeredProjectPaths(ctx, q.projectCwd);
  q.projectPaths = (paths ?? [q.projectCwd]).map(pathPrefix);
  return paths === null;
}

function scopeNotes(q: CheckedSearch, noProject: boolean): { noProject?: true; off?: Harness } {
  return {
    ...(noProject ? { noProject: true as const } : {}),
    ...(q.harness !== null && q.off.includes(q.harness) ? { off: q.harness } : {}),
  };
}

function checkSearch(query: unknown): CheckedSearch {
  const fields = checkQueryObject(query ?? {}, SEARCH_FIELDS, "searchSessions");
  const queries = fields.queries === undefined ? [] : fields.queries;
  if (!Array.isArray(queries) || queries.length > SESSION_MAX_QUERIES) {
    throw invalidArgument(`queries must be an array of 0 to ${SESSION_MAX_QUERIES} strings`);
  }
  const texts: string[] = [];
  const words: QueryWord[][] = [];
  for (const text of Array.from(queries)) {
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
  let caller: SessionSearchQuery["caller"];
  if (fields.caller !== undefined) {
    const value = checkQueryObject(fields.caller, new Set(["harness", "nativeId"]), "caller");
    const id = HARNESSES.find((name) => name === value.harness);
    if (!id) throw invalidArgument("caller needs a known harness");
    checkSessionName(value.nativeId, "caller.nativeId");
    caller = { harness: id, nativeId: value.nativeId };
  }
  if (group !== undefined && group !== "session") throw invalidArgument("group must be session");
  if (projectCwd !== undefined && (typeof projectCwd !== "string" || projectCwd === "")) {
    throw invalidArgument("projectCwd must be a non-empty working directory");
  }
  const { maxExcerptBytes } = fields;
  if (
    maxExcerptBytes !== undefined &&
    (typeof maxExcerptBytes !== "number" || !Number.isSafeInteger(maxExcerptBytes) || maxExcerptBytes < 0)
  )
    throw invalidArgument("maxExcerptBytes must be a non-negative integer");
  const projectEvidence = fields.projectEvidence ?? true;
  if (typeof projectEvidence !== "boolean") throw invalidArgument("projectEvidence must be a boolean");
  const countOutside = fields.countOutside ?? false;
  if (typeof countOutside !== "boolean") throw invalidArgument("countOutside must be a boolean");
  const file = fields.file === undefined ? null : checkFile(fields.file);
  return {
    queries: texts,
    matches: words.map(anyWordMatch),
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
    projectEvidence,
    off: [],
    file,
    ...(fields.parent === undefined ? {} : { parent: String(fields.parent) }),
    ...(fields.session === undefined ? {} : { session: String(fields.session) }),
    ...(caller && { caller }),
    ...(maxExcerptBytes !== undefined && { maxExcerptBytes }),
    ...(fields.exceptSession === undefined ? {} : { exceptSession: String(fields.exceptSession) }),
    ...(after === undefined ? {} : { after }),
    ignored: [
      ...(fields.after !== undefined && queries.length > 0 ? ["after"] : []),
      ...(fields.role !== undefined && queries.length === 0 ? ["role"] : []),
    ],
  };
}

/** match is the FTS5 phrase every entry naming the file holds; null when it has no word, and every entry is read. */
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

function checkFiles(value: unknown, queries: unknown): { target: string; match: string | null }[] {
  if (queries !== undefined) throw invalidArgument("use either queries or files");
  if (!Array.isArray(value) || value.length === 0 || value.length > SESSION_MAX_QUERIES)
    throw invalidArgument(`files must be an array of 1 to ${SESSION_MAX_QUERIES} paths`);
  return Array.from(value, (file: unknown, index) => checkFile(file, `files[${index}]`));
}

const PATH_BEFORE = /[\s"'`([<={,:@]/u;

const PATH_AFTER = /[\s"'`)\]>},;!?]/u;

/**
 * Backslash runs are read as JSON escapes, so a Windows path in a tool call's JSON arguments, at any nesting depth,
 * reads as C:/repo/a.ts. A relative target also matches after a `/`. A trailing `:` before a digit (a.ts:37) or `.`
 * ending a sentence still ends the path. So src/a.ts is not named by my-src/a.ts, src/a.tsx or src/a.ts.bak.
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

const MENTIONS_FILE_FUNCTION = "agent_whisker_mentions_file";

const withFileFunction = new WeakSet<DatabaseSync>();

function defineMentionsFile(db: DatabaseSync): void {
  if (withFileFunction.has(db)) return;
  db.function(MENTIONS_FILE_FUNCTION, { deterministic: true }, (text, target) =>
    typeof text === "string" && typeof target === "string" && mentionsFile(text, target) ? 1 : 0,
  );
  withFileFunction.add(db);
}

/**
 * On the session index only the entries holding the file's phrase are read; without a phrase, or on truth/sessions.db
 * alone, every shown entry. One subquery, evaluated once per statement.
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

function checkSessionName(id: unknown, name: string): asserts id is string {
  if (typeof id !== "string" || !id || id.length > 512 || id.includes("\0"))
    throw invalidArgument(`${name} must be a session id`);
}

/** A half-open interval bound, so an until is the next midnight or the instant plus one millisecond. */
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

/** time names the columns the bounds apply to; null for no time predicate. */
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
  } else if (q.caller) {
    // Claude children can carry the same native id as their parent.
    parts.push(`NOT (s.harness = ? AND s.native_id = ?${q.caller.harness === "claude" ? " AND s.subagent = 0" : ""})`);
    params.push(q.caller.harness, q.caller.nativeId);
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
 * A directory in drive or share form (pathPrefix lowered it) is compared with SQLite's lower() of the cwd, which folds
 * ASCII letters only; any other directory is compared as it is.
 */
const PATH_MATCH = (() => {
  const match = (cwd: string) => `${cwd} = p.value OR substr(${cwd}, 1, length(p.value) + 1) = p.value || '/'
  OR (substr(p.value, 1, 1) <> '/' AND substr(${cwd}, 1, length(p.value) + 1) = p.value || char(92))`;
  const windows = String.raw`p.value GLOB '[A-Za-z]:*' OR p.value GLOB '\\*\*'`;
  return `CASE WHEN ${windows} THEN ${match("lower(s.cwd)")} ELSE ${match("s.cwd")} END`;
})();

/** Must agree with PATH_MATCH's GLOBs. */
const WINDOWS_DIR = /^(?:[A-Za-z]:|\\\\[\s\S]*\\)/u;

function pathPrefix(dir: string): string {
  const trimmed = dir.startsWith("/") ? dir.replace(/\/+$/u, "") : dir.replace(/[/\\]+$/u, "");
  return WINDOWS_DIR.test(trimmed) ? trimmed.replace(/[A-Z]/gu, (c) => c.toLowerCase()) : trimmed;
}

const SUMMARY_COLUMNS =
  "s.id, s.harness, s.native_id, s.cwd, s.title, s.subagent, s.first_ms, s.last_ms, s.entries, f.gone_ms";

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

/** UTF-8 bytes, ellipsis included. */
const RECENT_BYTES = 100;

const RECENT_CHARS = 1000;

/**
 * A request starting with `<` counts, such as one opening with HTML, a paste, or a line naming the notification tag.
 * The (session_key, ordinal) index reads backwards from the last entry and stops at the first request.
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

/** Nothing when the title and the request begin alike, as when the title was taken from it. */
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

/** Reads limit + 1 rows: the extra one says whether another page exists. */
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
  // Only for the page's sessions: a backward index scan each.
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

type RankedEntry = {
  entryId: number;
  session: string;
  ordinal: number;
};

/** complete gives a nearby match priority. Scattered matches still report all the words they hold. */
type Fused = {
  candidate: RankedEntry;
  ranks: number[];
  complete: boolean;
  queries: Set<number>;
  injected: boolean;
  summary: boolean;
};

function findEntries(
  db: DatabaseSync,
  q: CheckedSearch,
  base?: Route,
  project?: string,
  history?: EvidenceRecord[],
): { hits: SessionHit[]; titled?: SessionSummary[] } & LeftOut & Assessment {
  const filter = scopeFilter(db, q, { since: "e.ts_ms", until: "e.ts_ms" });
  const originSql = shownOriginSql(db, "kept");
  const roleFilter = q.role === undefined ? "" : ` AND ${rolePredicate(q.role, originSql)}`;
  const resolved =
    base &&
    sessionRecords(
      db,
      base,
      `${filter.sql}${roleFilter} AND ${SHOWN_ENTRY} AND (${originSql}) IS NULL`,
      filter.params,
      project,
      history,
    );
  const route = resolved?.route;
  // As in library search: only a chain replaces the ordinary lists, and entries naming the topic come before them.
  const chained = wantsDecision(route) && Boolean(resolved?.ranked.length);
  const concept = route && route.intent !== "lookup" && !chained ? conceptMatches(route).join(" OR ") : "";
  const targeted = chained || concept !== "";
  if (chained) {
    q.matches = [null];
    q.allMatches = [null];
  }
  const one = q.session !== undefined;
  const bySession = q.group === "session" && !one;
  const dialogue = q.role === "dialogue";
  // BM25 is negative, better first: a weight below 1 moves a delivery behind a turn of the same score.
  const weight = dialogue ? `(CASE WHEN (${originSql}) IS NULL THEN 1.0 ELSE ${INJECTED_WEIGHT} END) * ` : "";
  const statement = db.prepare(
    `SELECT e.entry_id, e.ordinal, s.id, ${weight}(CASE WHEN e.entry_id IN entry_noise THEN 0.02 ELSE 1 END) * bm25(entry_fts, 1.0, 1.0, 0.0, 0.0) AS score,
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
  // Entries a list left out for their session's room, with the place each would have taken.
  const aside = new Map<number, Fused>();
  const read = new Map<string, Set<number>>();
  const compounds = chained ? [] : q.words.map((words, i) => hanCompoundMatch(q.queries[i] as string, words));
  // Prefer intact compounds before the cutoff. Both lists share one budget and one vote per entry.
  const ordered = (match: string, query: number, atCap: string[], reach: number) => {
    const params = [...filter.params, JSON.stringify(atCap), reach];
    const compound = match === concept ? undefined : compounds[query];
    const rows = statement.all(compound ?? match, ...params);
    if (!compound || rows.length === reach) return rows;
    const seen = new Set(rows.map((row) => row.entry_id));
    for (const row of statement.all(match, ...params)) {
      if (!seen.has(row.entry_id)) rows.push(row);
      if (rows.length === reach) break;
    }
    return rows;
  };
  const add = (match: string, query: number, complete: boolean): number => {
    let perSession = SESSION_HITS_PER_SESSION;
    const listed = new Map<string, number>();
    const atCap: string[] = [];
    const taken = new Set<number>();
    const setAside = new Set<number>();
    for (let reach = one ? PER_QUERY : READ_PER_QUERY; ; reach *= 2) {
      const rows = ordered(match, query, atCap, reach);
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
  // Every-word lists that filled their places: an entry holding every word may lie beyond them.
  const full: string[] = [];
  const partial: number[] = [];
  if (concept) add(concept, 0, true);
  q.matches.forEach((match, query) => {
    if (match === null) return;
    const all = q.allMatches[query] ?? null;
    if (all === null) {
      if (add(match, query, true) === PER_QUERY) full.push(match);
    } else {
      const near = nearWordsMatch(q.words[query] ?? [], all);
      if (add(near, query, true) < PER_QUERY) partial.push(query);
      else full.push(near);
    }
  });
  // Partial matches rank after the complete ones, so the any-word lists, as costly for common words, are read only
  // when the complete entries cannot fill the hits by themselves: those of a session count up to the cap.
  const completeOf = new Map<string, number>();
  const summaries = new Set<string>();
  for (const { candidate, summary } of fused.values()) {
    if (summary && summaries.has(candidate.session)) continue;
    if (summary) summaries.add(candidate.session);
    completeOf.set(candidate.session, (completeOf.get(candidate.session) ?? 0) + 1);
  }
  const shown = [...completeOf.values()].reduce((sum, n) => sum + (one ? n : Math.min(n, SESSION_HITS_PER_SESSION)), 0);
  if (bySession || shown < q.limit) for (const query of partial) add(q.matches[query] as string, query, false);
  // An entry set aside is fused when another list retrieved it too: its session's room must not hide the entry that
  // answers several subqueries.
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
  // Outside a list that was not full, only an entry capped by its session's three can hold every word, and those three
  // rank before it.
  for (const entry of fused.values())
    entry.complete ||= full.some((match) => holds.get(match, BigInt(entry.candidate.entryId)) !== undefined);
  const priority = new Map<number, number>();
  for (const row of resolved?.ranked ?? []) {
    if (!("session" in row.source)) continue;
    const { session, at: ordinal } = row.source;
    const entryId = resolved?.entries.get(row.id);
    if (entryId === undefined || priority.has(entryId)) continue;
    priority.set(entryId, priority.size + 1);
    read.set(session, (read.get(session) ?? new Set()).add(entryId));
    fused.set(entryId, {
      candidate: { entryId, session, ordinal },
      complete: true,
      ranks: [priority.size],
      queries: new Set([0]),
      injected: false,
      summary: false,
    });
  }
  const topicLength = new Map<number, number>();
  if (concept && wantsDecision(route)) {
    const size = db.prepare("SELECT length(text) AS n FROM kept.entries WHERE entry_id=?");
    for (const [id, entry] of fused) {
      if (entry.complete && !entry.injected && holds.get(concept, BigInt(id)))
        topicLength.set(id, Math.max(EXCERPT_CHARS, Number(size.get(id)?.n)));
    }
  }
  const ranked = [...fused.values()]
    .map((entry) => ({
      ...entry,
      // Add scores in a fixed order so floating-point rounding cannot break ties differently.
      score: rrfScore(entry.ranks) * (dialogue && entry.injected ? INJECTED_WEIGHT : 1),
    }))
    .sort(
      (a, b) =>
        (priority.get(a.candidate.entryId) ?? Infinity) - (priority.get(b.candidate.entryId) ?? Infinity) ||
        (topicLength.get(a.candidate.entryId) ?? Infinity) - (topicLength.get(b.candidate.entryId) ?? Infinity) ||
        Number(b.complete) - Number(a.complete) ||
        b.score - a.score ||
        compareText(a.candidate.session, b.candidate.session) ||
        a.candidate.ordinal - b.candidate.ordinal,
    );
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
  // A search kept to one session has none: its more counts them.
  const capped = new Map<string, number>();
  if (!one)
    for (const [session, shown] of answered) {
      const left = (read.get(session)?.size ?? 0) - shown;
      if (left > 0) capped.set(session, left);
    }
  // Sessions found by their title take the places the hits leave, so they never crowd out an entry that matched.
  const room = one ? 0 : q.limit - (bySession ? answered.size : kept.length);
  const titled = room > 0 && !targeted ? titleMatches(db, q) : new Set<string>();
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
    const excerpt = entryExcerpt(
      harness,
      role,
      row.origin,
      text,
      targeted && route ? route.terms : q.queries,
      q.maxExcerptBytes,
    );
    const held =
      complete || q.allMatches.some((match) => match && holds.get(match, BigInt(entryId)))
        ? null
        : words.filter((word) => holds.get(word.match, BigInt(entryId)) !== undefined);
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
  const weakCjk = targeted
    ? []
    : q.queries.flatMap((query, index) => {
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
  let info: Assessment = {};
  if (resolved) {
    const mentions = hits.map((hit, i) => {
      const text = texts[i] ?? "";
      return { text, source: { session: hit.session, at: hit.at, start: 0, end: Buffer.byteLength(text) } };
    });
    const supported =
      priority.size > 0 ||
      mentions.some((m) => localSupport(resolved.route, m.text) >= LOCAL_MIN) ||
      (resolved.route.intent === "lookup" &&
        /^[a-z0-9]+(?:\s+[a-z0-9]+){1,2}$/iu.test(resolved.route.topic) &&
        mentions.some(({ source }, i) => {
          const adjacent = mentions.filter(
            (m, j) =>
              m.source.session === source.session &&
              (i === j || (hits[i]?.role !== hits[j]?.role && Math.abs(m.source.at - source.at) <= 2)),
          );
          return (
            adjacent.length > 1 &&
            keywordCoverage(
              resolved.route.topic,
              adjacent.map((m) => m.text),
            )?.missing.length === 0
          );
        }));
    const split = !supported && parallelTerms(resolved.route, texts);
    if (split) resolved.missing.push("all terms in one passage");
    if (hits.length || !titledSessions.length) info = assessment(resolved, mentions, supported || split);
    if (info.evidence) info.evidence = limitReport(info.evidence, q.maxExcerptBytes);
  } else if (!titledSessions.length) {
    if (!hits.length) info = literalAbsence(q.queries);
    info = unsupportedAlternatives(q.queries, texts) ?? info;
  }
  return {
    hits,
    ...info,
    ...(titledSessions.length === 0 ? {} : { titled: titledSessions }),
    ...(more === 0 ? {} : { more }),
    ...(capped.size === 0 ? {} : { capped: Object.fromEntries(capped) }),
    ...(outside === null ? {} : { outside }),
    ...(weakCjk.length === 0 ? {} : { weakCjk }),
  };
}

/** A program's summaries of one session repeat each other, so more than one is the same words again. */
function latestSummaries(ranked: readonly Fused[]): { entries: Fused[]; earlier: Map<string, number> } {
  const latest = new Map<string, Fused>();
  const earlier = new Map<string, number>();
  for (const entry of ranked) {
    if (!entry.summary) continue;
    const session = entry.candidate.session;
    const known = latest.get(session);
    // Complete matches sort first. A newer partial summary must not inherit an older complete one's rank.
    if (known && known.complete !== entry.complete) continue;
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

const TITLE_FTS_DDL = CHUNK_FTS_DDL.replace("chunk_fts", "temp.session_titles");

function unspaced(text: string): string {
  return `replace(replace(replace(replace(${text}, ' ', ''), char(9), ''), char(13), ''), char(10), '')`;
}

/** Must pick the entry titleOf takes a title from. */
function titleEntry(originSql: string): string {
  const first = (condition: string) =>
    `(SELECT substr(e.text, 1, 1000) FROM kept.entries e WHERE e.session_key = s.session_key AND e.role = 'user'
       AND ${SHOWN_ENTRY}${condition} ORDER BY e.ordinal LIMIT 1)`;
  const plain = " AND ltrim(e.text, ' ' || char(9, 10, 13)) NOT GLOB '<*'";
  const typed = ` AND (${originSql}) IS NULL`;
  return `coalesce(${first(typed + plain)}, ${first(typed)}, ${first(plain)}, ${first("")})`;
}

/**
 * A title taken from a user entry is left out, since that entry already holds its words. The session index holds no
 * titles, so they are tokenized into a temp-schema FTS5 table dropped before this returns.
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

/** One count over the index; null when neither filter left anything out. */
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

function excerptOf(text: string, queries: readonly string[], maxBytes?: number): { text: string; cut: boolean } {
  const flat = text.replace(/\s+/gu, " ").trim();
  if (maxBytes !== undefined) {
    const excerpt = excerptWithin(flat, queries, maxBytes) ?? "";
    return { text: excerpt, cut: excerpt !== flat };
  }
  if (flat.length <= EXCERPT_CHARS) return { text: flat, cut: false };
  const points = /[\u{10000}-\u{10FFFF}]/u.test(flat) ? Array.from(flat) : flat;
  if (points.length <= EXCERPT_CHARS) return { text: flat, cut: false };
  const best = densestStart(flat, queries, EXCERPT_CHARS - EXCERPT_LEAD);
  // A window that would run past the end starts earlier instead, so an entry that fits is shown whole.
  const start = Math.max(0, Math.min(best - EXCERPT_LEAD, points.length - EXCERPT_CHARS));
  const end = Math.min(points.length, start + EXCERPT_CHARS);
  const window = points.slice(start, end);
  const body = typeof window === "string" ? window : window.join("");
  return { text: `${start > 0 ? "…" : ""}${body}${end < points.length ? "…" : ""}`, cut: true };
}

/**
 * A person's request whose query words all sit in the system-reminder blocks it starts with shows those blocks. A word
 * only an envelope or a tag's attribute holds (an agent message's sender, a paste's id, a Codex notification's JSON
 * key) never brings the envelope or the tag back.
 */
export function entryExcerpt(
  harness: string,
  role: string,
  origin: unknown,
  text: string,
  queries: readonly string[],
  maxBytes?: number,
): { text: string; cut: boolean } {
  const notification = taskNotificationOf(harness, role, text);
  if (notification !== null) return notificationExcerpt(notification, queries, maxBytes);
  const shownOrigin = typeof origin === "string" ? origin : null;
  if (role === "tool" && shownOrigin === null) return excerptOf(shownCall(text), queries, maxBytes);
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
      return excerptOf(pastesShown(text), queries, maxBytes);
  }
  return excerptOf(shown, queries, maxBytes);
}

/**
 * The window is over the result alone, so it falls where the query's words are densest in the result. cut says whether
 * the head or the window was clipped, not that the task id, output file or usage were left out.
 */
function notificationExcerpt(
  notification: TaskNotification,
  queries: readonly string[],
  maxBytes?: number,
): { text: string; cut: boolean } {
  const { summary, status, error, result } = notification;
  const head = [summary, status === null ? null : `status: ${status}`, error === null ? null : `error: ${error}`]
    .filter((part) => part !== null)
    .join(" · ")
    .replace(/\s+/gu, " ");
  if (result === null) return excerptOf(head, queries, maxBytes);
  if (maxBytes !== undefined) return excerptOf(`${head} · result: ${result}`, queries, maxBytes);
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

export type SessionFilters = Pick<
  SessionSearchQuery,
  "session" | "parent" | "harness" | "cwd" | "projectCwd" | "since" | "until" | "role" | "subagents"
>;

type RetainedSession = Pick<
  SessionSummary,
  "session" | "harness" | "cwd" | "title" | "subagent" | "firstMs" | "lastMs"
>;

type RetainedEntry = { at: number; role: SessionItem["role"]; origin?: string; timeMs: number; text: string };

/**
 * For session-grep.ts: the search filters over truth/sessions.db alone, in one read snapshot, newest last entry first,
 * until visit returns false. The entries are read one row at a time and are valid only while visit runs.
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
