// Retained sessions: the public types of sync, search, read and status; store.sessionStatus; and what the session
// modules share: which sources are shown, the optional links and origins a store may lack, a session's parent and
// task notification, the role filter and the SQL of the entries shown, the lookup of one session by its stable id,
// native id or child alias, and the transactions and error mapping of truth/sessions.db and the session index.
// sessions-sync.ts, sessions-search.ts and sessions-read.ts import this module, which imports none of them.
// The retained database is independent of the event journal. Every reader takes a store as it finds it: without
// session_links (no link), or a version-1 truth/sessions.db without entries.origin (originColumn); and rows a newer
// agent-whisker wrote (a newer parser revision or an unknown source) are answered as they are (standingOf).

import { statSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { CallContext } from "./context.ts";
import {
  damagedDerived,
  derivedDbError,
  peekKeptSessionsDb,
  peekSessionsDb,
  requireCurrentVersion,
  withImmediateTransaction,
  withReadSnapshot,
} from "./db.ts";
import { asArgumentCheck, invalidArgument, StoreError } from "./errors.ts";
import { registeredProjectPaths } from "./project.ts";
import { KEPT_SESSIONS_SCHEMA, SESSIONS_SCHEMA } from "./schema.ts";
import {
  AGENTS_ENV,
  HARNESS_NAMES,
  HARNESSES,
  type Harness,
  HIDDEN_LEAD,
  SESSION_SOURCES,
  type SkippedLines,
  type TaskNotification,
  userOriginOf,
} from "./session-files.ts";
import { TOKENIZER_REV } from "./tokenize.ts";
import { checkQueryObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/** The origin of an entry the harness wrote as a user entry when a subagent or background task ended. */
const TASK_NOTIFICATION = "task-notification" as const;

/**
 * Whether an index whose rev is stored was built by this tokenizer revision; a different one is rebuilt by sync and
 * unusable to search. The Unicode version after the slash is not compared, as for index.db (IndexRevs's unicode):
 * comparing it made two Nodes on one machine rebuild each other's index.
 */
export function sameTokenizerRev(stored: unknown): boolean {
  return typeof stored === "string" && stored.startsWith(`${TOKENIZER_REV}/`);
}

/**
 * Sync counts for scanned, reparsed, newly missing, and unchanged files, plus absent roots; off, only when the store
 * handle's agents leave sources out, names them (not read).
 */
export type SyncSessionsResult = {
  files: number;
  parsed: number;
  removed: number;
  unchanged: number;
  missing: Harness[];
  off?: Harness[];
};

/**
 * Search hit. at is its zero-based entry number for readSession; timeMs is its timestamp. title is the session's title
 * as shown (shownTitle). role and error are shownRole's: a kept tool result has role result, and error when it
 * failed. origin is the entry's as shown (shownOriginSql): on a user entry no person typed, "task-notification" for a
 * notice that a subagent or background task ended (a Claude Code task notification, whose excerpt then shows what it
 * reports, notificationExcerpt; a Codex subagent notification; a dsh child's settled notice), "agent-message" for a
 * message another agent sent and "interrupt" for an interrupt marker, which role user leaves out; "summary" on the agent
 * program's own summary (an assistant entry); the stored origin of another entry a newer agent-whisker kept; absent
 * otherwise. Previews show such entries without their envelope (shownUserText). child, only beside a task notification's origin, is the id of the subagent session that notification reports, when the store resolves it
 * (noticeFields); readSession takes it as it stands. harness is the session's stored source id: one of HARNESSES, or
 * the id of a source a newer agent-whisker has, whose sessions this code answers from the retained copy as they are.
 * nativeId is the agent program's own id for the session, which taskstate records (a Claude Code subagent shares its
 * parent's). firstMs, lastMs and entries are the session's, as a listing gives them. matched is present only on an entry that
 * holds no subquery's every word: the words of the queries it does hold (queryWords), possibly none when it holds only
 * part of a CJK word. chars is present only when excerpt shows part of the entry: the retained entry's length in
 * characters. A search answers with one summary of a session, its latest that matched: earlierSummaries, present only
 * on that hit, counts the session's earlier summaries that matched and were left out.
 */
export type SessionHit = {
  session: string;
  harness: string;
  nativeId: string;
  cwd: string;
  title: string;
  subagent: boolean;
  parent?: string;
  firstMs: number;
  lastMs: number;
  entries: number;
  at: number;
  role: "user" | "assistant" | "tool" | "result";
  origin?: string;
  child?: string;
  error?: true;
  timeMs: number;
  excerpt: string;
  matched?: string[];
  chars?: number;
  earlierSummaries?: number;
  sourceGone?: true;
};

/**
 * Listed session with title (as shown, shownTitle), first and last entry times, and entry count; harness and nativeId
 * as on a hit.
 * titleMatch only on a session of a search's titled: its title holds every word of a subquery. recent, on a listing
 * without queries only: the start of the session's latest user request, one line of at most RECENT_BYTES, when the
 * title does not already begin with it (a session's topic can drift far from its title).
 */
export type SessionSummary = {
  session: string;
  harness: string;
  nativeId: string;
  cwd: string;
  title: string;
  titleMatch?: true;
  subagent: boolean;
  parent?: string;
  firstMs: number;
  lastMs: number;
  entries: number;
  sourceGone?: true;
  recent?: string;
};

/**
 * Search result and last completed index sync time. An absent or incompatible
 * index gives null and no results. hits are ranked by fused score and limited
 * per session. sessions are ordered by descending last entry time, then
 * ascending ID. Pass next as after when another page is available.
 * ignored is present only when a search with queries was given after, or a listing was given role, and names it.
 * noProject is present only when projectCwd matched no registered project, so the sessions recorded in projectCwd or
 * below it were kept instead.
 * A search with queries also says what it left out, each field only when it applies (LeftOut), and titled, present
 * only when not empty: the sessions in scope whose title, given by the user or the agent program, holds every word of a
 * subquery and that have no hit or group in the answer, newest first, in the places within limit the hits or groups
 * leave (the rest counted in more; none are looked for when the hits fill limit). A search kept to one session has none.
 */
export type SessionSearchResult = (
  | ({ mode: "hits"; syncedMs: number | null; hits: SessionHit[]; titled?: SessionSummary[] } & LeftOut)
  | ({ mode: "groups"; syncedMs: number | null; groups: SessionHitGroup[]; titled?: SessionSummary[] } & LeftOut)
  | { mode: "sessions"; syncedMs: number | null; sessions: SessionSummary[]; next?: string }
) & { ignored?: string[]; noProject?: true; off?: Harness };

/**
 * What a search with queries left out: more, the hits among the candidates it ranked (the 50 each subquery and its
 * every-word match retrieve, at most three of a session in each) and the titled sessions that a larger limit adds;
 * capped, for each answered session, how many more of its entries the search read than it shows, left out by the limit
 * or by the cap of three (at least that many more match), which a search kept to that session searches, and none in
 * a search kept to one session, whose more counts them; outside, when asked
 * with countOutside, the entries holding every word of a subquery that the role filter left out in the sessions
 * searched (otherRoles), that subagents: false left out (subagents), and that only lifting both adds (both), counted
 * only when the hits do not already fill limit with such entries; weakCjk, the indexes of queries whose hits
 * hold under half of their CJK words (cjkCoverage), even if their non-CJK words matched. Each is present only
 * when nonzero or nonempty, outside only when counted.
 */
export type LeftOut = {
  more?: number;
  capped?: Record<string, number>;
  outside?: { otherRoles: number; subagents: number; both: number };
  weakCjk?: number[];
};

/** The fields of a hit that are its entry's, not its session's. */
type HitEntryField =
  | "at"
  | "role"
  | "origin"
  | "child"
  | "error"
  | "timeMs"
  | "excerpt"
  | "matched"
  | "chars"
  | "earlierSummaries";

/** Hits grouped by session, with shared metadata and original entry numbers. */
export type SessionHitGroup = Omit<SessionHit, HitEntryField> & { hits: Pick<SessionHit, HitEntryField>[] };

/**
 * Search or list sessions. queries contains up to eight distinct, well-formed
 * Unicode queries of at most 1024 UTF-8 bytes each. Omit it or pass an empty
 * array to list. Filter by harness, absolute cwd and descendants, or the
 * registered project's path aliases through projectCwd (projectCwd itself and
 * below when no registered project matches it). Default to all
 * projects so renamed directories do not hide older sessions.
 *
 * Filter by role or dialogue (user and assistant); a listing has no entries to filter and ignores role (ignored).
 * subagents: false excludes children. parent selects children by their parent's stable or unique native ID.
 * session keeps one session, named as readSession takes it; its hits are not capped per
 * session, and limit counts hits even with group. The other filters still apply to it.
 * With group: session, limit counts groups. limit is at least 1 (default 8) with no
 * maximum; with queries, hits also stop at the 50 candidates each query retrieves.
 * countOutside asks for the outside counts of what the role and subagent filters left out (LeftOut).
 * file keeps the sessions with a shown entry of any role, whatever role filters, whose text names that file at a path
 * boundary (a tool call's arguments included), in a listing and in a search; it is trimmed, read with `/` for `\`,
 * without a leading `./` or a trailing `/`, and must leave a non-empty path of at most 1024 UTF-8 bytes. A relative
 * path also matches after a `/`, so src/a.ts names /repo/src/a.ts; neither my-a.ts nor src/a.tsx names src/a.ts.
 * exceptSession leaves one session out of a listing and a search alike (its hits, its title match and the outside
 * counts), named as session names one; one that names no single shown session leaves nothing out and is not an error,
 * as countSessions' exceptSession: the caller's own session may not be collected yet.
 *
 * since and until accept local calendar dates or ISO 8601 timestamps with T.
 * until includes the specified day or instant. Search filters entry times;
 * listing selects sessions whose time span overlaps the bounds. after continues
 * a listing from next without a cross-call snapshot; a search with queries ignores it. Extra keys throw InvalidArgument.
 */
export type SessionSearchQuery = {
  parent?: string;
  session?: string;
  queries?: readonly string[];
  harness?: Harness;
  cwd?: string;
  since?: string;
  until?: string;
  role?: "dialogue" | "user" | "assistant" | "tool";
  subagents?: boolean;
  group?: "session";
  projectCwd?: string;
  limit?: number;
  /** Listing only: pass the previous next token unchanged. */
  after?: string;
  countOutside?: boolean;
  /** A file path the session must name in a shown entry of any role (mentionsFile); listing and search alike. */
  file?: string;
  /**
   * A session left out, named as session names one (its id, a main session's unique native id, or a child's unique
   * alias; at most 512 characters); one that names no single shown session leaves nothing out.
   */
  exceptSession?: string;
};

/** Arguments of store.countSessions. Only these six fields are allowed; queries and files do not go together. */
export type SessionCountQuery = {
  /** 0 to 8 queries, each read as searchSessions reads one (at most 1024 UTF-8 bytes). Left out: none, or files. */
  queries?: readonly string[];
  /**
   * 1 to 8 file paths counted in place of queries, each read as searchSessions reads its file (trimmed, `\` as `/`,
   * without a leading `./`; a non-empty path of at most 1024 UTF-8 bytes): a session counts for a path when a shown
   * entry of any role names that file at a path boundary (mentionsFile), so neither src/a.ts.bak nor my-a.ts counts
   * for src/a.ts. Not with queries.
   */
  files?: readonly string[];
  /** The working directory whose sessions are kept, as searchSessions' projectCwd keeps them. */
  projectCwd?: string;
  /**
   * A session whose entries are not counted, named as searchSessions' session names one (its id, a main session's
   * unique native id, or a child's unique alias; at most 512 characters). One that names no single shown session
   * leaves nothing out and is not an error: a caller's own session may not be collected yet. undefined: left out.
   */
  exceptSession?: string | undefined;
  /** false: main sessions only, as searchSessions with subagents false finds them. Left out or undefined: both kinds. */
  subagents?: boolean | undefined;
  /** true: the answer also gives each query's, or each file's, own count (SessionCount.each). */
  each?: boolean | undefined;
};

/** One query's or file's own count in SessionCount.each: the sessions that hold it and the latest such entry's time. */
export type SessionCountEach = { sessions: number; lastMs: number | null };

export type MainSessionScope = {
  cwd?: string;
  projectCwd?: string;
  except?: { session: string; harness: Harness };
};

export type MainSessionSummary = SessionCountEach & { noProject?: true };

/** Count shown main sessions, not entries, without sorting or materializing the corresponding listing. */
export function storeMainSessionSummary(ctx: CallContext, scope: MainSessionScope): MainSessionSummary {
  asArgumentCheck(() => checkQueryObject(scope, new Set(["cwd", "projectCwd", "except"]), "mainSessionSummary"));
  const { cwd, projectCwd, except } = scope;
  if (cwd !== undefined && projectCwd !== undefined) throw invalidArgument("use either cwd or projectCwd");
  const dir = cwd === undefined ? projectCwd : cwd;
  if (
    dir !== undefined &&
    (typeof dir !== "string" ||
      dir.length > 4096 ||
      dir.includes("\0") ||
      !(posix.isAbsolute(dir) || win32.isAbsolute(dir)))
  )
    throw invalidArgument("cwd must be an absolute directory path of at most 4096 characters");
  if (
    except !== undefined &&
    (!except ||
      typeof except.session !== "string" ||
      !except.session ||
      except.session.length > 512 ||
      except.session.includes("\0") ||
      !HARNESSES.includes(except.harness))
  )
    throw invalidArgument("except must name a session and its harness");
  const off = offSources(ctx);
  const project = projectCwd === undefined ? undefined : registeredProjectPaths(ctx, projectCwd);
  const notes = project === null ? { noProject: true as const } : {};
  const empty = { sessions: 0, lastMs: null, ...notes };
  const opened = ctx.openedSessions();
  const index = opened ?? peekSessionsDb(ctx.paths.sessions, { check: ctx.check });
  try {
    if (usableSyncedMs(index) === null) return empty;
  } catch (error) {
    throw sessionsError(error, ctx);
  } finally {
    if (!opened) index?.close();
  }
  const kept = peekKeptSessionsDb(ctx.paths.keptSessions, { check: false });
  if (!kept) return empty;
  try {
    return inReadTx(kept, () => {
      const params: string[] = [];
      let filter = shownSql(off);
      if (except !== undefined) {
        try {
          const own = findShown(kept, except.session, off);
          if (!own.subagent && own.harness === except.harness) {
            filter += " AND s.id <> ?";
            params.push(own.id);
          }
        } catch (error) {
          if (!(error instanceof StoreError && error.code === "NoSuchSession")) throw error;
        }
      }
      if (dir !== undefined) {
        const paths = (project ?? [dir]).map((path) =>
          path.startsWith("/") ? path.replace(/\/+$/u, "") : path.replace(/[/\\]+$/u, ""),
        );
        const prefix = "substr(s.cwd, 1, length(p.value))";
        const next = "substr(s.cwd, length(p.value) + 1, 1)";
        filter += ` AND EXISTS (SELECT 1 FROM json_each(?) p WHERE
          CASE WHEN p.value GLOB '[A-Za-z]:*' OR p.value GLOB '\\\\*\\*' THEN ${prefix} = p.value COLLATE NOCASE ELSE ${prefix} = p.value END
          AND (${next} IN ('', '/') OR (substr(p.value, 1, 1) <> '/' AND ${next} = char(92))))`;
        params.push(JSON.stringify(paths));
      }
      const row = kept
        .prepare(`SELECT count(*) AS total, max(s.last_ms) AS last FROM sessions s WHERE s.subagent = 0${filter}`)
        .get(...params);
      return { sessions: Number(row?.total ?? 0), lastMs: row?.last == null ? null : Number(row.last), ...notes };
    });
  } catch (error) {
    throw sessionsError(error, ctx);
  } finally {
    kept.close();
  }
}

/**
 * What store.countSessions found: how many sessions hold a complete hit for one of the queries, or name one of the
 * files, and the time of the latest such entry (null when none does). syncedMs is the last completed index catch-up,
 * null without a usable index (then nothing is counted). noProject, as on a search: no registered project matches
 * projectCwd.
 */
export type SessionCount = {
  syncedMs: number | null;
  sessions: number;
  lastMs: number | null;
  noProject?: true;
  /** Asked with each: every query's own count, in the queries' order (with files, every file's, in theirs). */
  each?: SessionCountEach[];
};

/**
 * Read one session by stable ID, unique primary native ID, or unique child alias, in that order. A read uses one
 * locator, the first given of whole, from, at and tail (none is at 0), and reports the others in ignored
 * (firstLocator). before counts entries before at and after entries after at or from: non-negative with
 * no maximum, defaults 2 and 8 (beside from, none: until the budget is full), and ignored elsewhere. maxBytes is the
 * serialized answer budget, an integer with no maximum (default 24576), raised to 4096 when smaller; each dialogue
 * entry is clipped to a third of it and each tool result to a twelfth (8 KB and 2 KB by default), except the entry an
 * explicit at names, clipped only at maxBytes, and its tool results, together clipped only at maxBytes more.
 * results includes each available tool result, read from the source file, directly after its own call, and shows each
 * tool call whole from its source line, clipped as dialogue is but never below the retained 2 KB.
 * The budget goes to at first, then to its neighbours nearest first, so the entry at is always in the answer; the
 * entries left out are named by leftOut, from and next (SessionReadResult). An at that names an entry hidden from
 * reads (a harness marker: a local command, Codex's internal context) is not refused: its text stays out, the window holds the nearest shown entries, and
 * hiddenAt names it. An at or from at or past the entry count reads the last entry of role instead (movedTo).
 * from takes a returned next and resumes exactly there, with no entries before it.
 * role filters entries as in search (omitted: every entry): before and after then count only entries of that role,
 * the entry at is shown whatever its role, from starts at the first such entry at or after it, next names the next
 * one, and tool results follow only tool calls that are shown.
 * tail (at least 1) reads the last tail shown entries (of role, when given; hidden harness markers never count),
 * after the refresh, so a caller sees how a session ended without knowing its length. When the budget cannot hold
 * them all it keeps the last ones and leaves out the earliest: from is then the first entry kept, truncated is true
 * and next is null.
 * whole returns every entry (of role) from the first to the last in one answer: no budget, each entry at its full
 * retained text (a tool call whole, with results) and each tool result whole, truncated false and next null. Beside
 * an explicit maxBytes it reads forward from from, or from entry 0, until that budget is full, as from without after
 * does.
 * size adds bytes to the result, so a caller can choose between a window and whole; without it the result has no bytes.
 * outline shows each entry as a one-line preview of at most OUTLINE_BYTES with its whole size in bytes (cut true when
 * the preview is shorter), so a budget holds many more entries; results is then ignored. The whole size of a user or
 * assistant entry cut when it was kept is its source's, as a read without outline takes it; when the source cannot
 * give it, the entry is cut "retained" and bytes is its retained size.
 * A child result includes parent only if the primary session resolves uniquely.
 */
export type SessionReadQuery = {
  session: string;
  at?: number;
  from?: number;
  tail?: number;
  before?: number;
  after?: number;
  role?: SessionSearchQuery["role"];
  whole?: boolean;
  size?: boolean;
  results?: boolean;
  outline?: boolean;
  maxBytes?: number;
};

/**
 * One retained entry with its ordinal, or one result following its tool call with role result and at null. A kept
 * tool result is an entry of role result with its ordinal; read with results, its text is the source's whole result
 * in place of the kept excerpt (itemsWithResults), never also under its call. cut is
 * true when this read's budget shortened the text (SessionReadQuery.maxBytes), and bytes then gives the UTF-8 size of
 * the whole text this store can show (the retained text of an entry, or its matching source's for a user or assistant
 * entry cut when it was retained; the source file's of a result or of a tool call read with results), so a read by at
 * with maxBytes of at least bytes shows it whole. cut is "retained" when the text is whole as retained but was cut
 * when the session was collected (32 KB for a message, 64 KB for a summary, TOOL_CALL_BYTES for a tool call, the
 * excerpt of a kept result) and this read could not take the rest from the source: no budget shows more of it.
 * Otherwise cut is false and there is no bytes. origin and child are as on a SessionHit; a task notification's text
 * is the retained text, unchanged. error is true on a result the source marks as failed (Codex by its exit code or
 * script status), absent otherwise. reduced is true, in a read with results only, on a tool call or kept result whose
 * record the source's program has since reduced in place: the source no longer holds its arguments or output, so what
 * is shown is all this store has; absent otherwise.
 */
export type SessionItem = {
  at: number | null;
  role: "user" | "assistant" | "tool" | "result";
  origin?: string;
  child?: string;
  error?: true;
  reduced?: true;
  timeMs: number;
  text: string;
  cut: boolean | "retained";
  bytes?: number;
};

/**
 * Session metadata and entries from from through to, inclusive, in file order; title is as shown (shownTitle).
 * entries is the total; bytes, only when asked with size, is the UTF-8 size of the text of all of them, as retained
 * (an entry cut at retention counts its retained part). truncated marks that the byte budget (24 KB by default) left
 * out entries of the window, and leftOut says on which side of the entries kept: before (from is then the first entry
 * kept; a tail is only ever cut there) or after. next gives the first entry left out after them, whether by the
 * budget or after the window, or null when none follows. Pass next as from to continue. hiddenAt is present only for
 * a read around an explicit at whose entry is retained but hidden from search and read (SessionSource's
 * hiddenUserPrefixes): that ordinal, whose text is not in items. harness is as on a SessionHit. resultsUnavailable,
 * on a read with results that has none, says why in a sentence for each reason: the source is gone; it does not match
 * the retained copy; a newer agent-whisker collected the session; an older one did and the source could not be collected
 * again; or the source is a database its program holds busy, and a later call may succeed.
 */
export type SessionReadResult = {
  session: string;
  harness: string;
  cwd: string;
  title: string;
  subagent: boolean;
  parent?: string;
  entries: number;
  bytes?: number;
  from: number;
  to: number;
  items: SessionItem[];
  truncated: boolean;
  leftOut: { before: boolean; after: boolean };
  next: number | null;
  hiddenAt?: number;
  sourceGone?: true;
  resultsUnavailable?: string;
  /**
   * Present only when the query gave arguments the read did not use: the locators after the one used (in the order
   * whole, from, at, tail; from is used beside whole with an explicit maxBytes), then before and after where they do
   * not apply.
   */
  ignored?: string[];
  /** Present only when maxBytes was below the minimum: the minimum, 4096, which the read used instead. */
  raisedMaxBytes?: number;
  /**
   * Present only when the at or from used was at or past the entry count: the entry read instead, the last that
   * passes role (the last shown one without role), or the last entry when none passes.
   */
  movedTo?: number;
  /**
   * Present only when the session's source had changed and the read could not collect it, another process holding
   * truth/sessions.db's write lock past the busy timeout: the answer is the retained copy, and a later read includes the
   * newest entries.
   */
  notRefreshed?: true;
};

/**
 * Per-harness status. root, present, and syncedMs reflect the last sync, or null
 * if it has never run. off, only on a source the handle's agents leave out: it is not collected and its kept sessions,
 * counted here, are not shown.
 */
export type HarnessStatus = {
  harness: Harness;
  root: string | null;
  present: boolean | null;
  syncedMs: number | null;
  files: number;
  sessions: number;
  subagents: number;
  sourceGone: number;
  entries: number;
  skipped: SkippedLines;
  firstMs: number | null;
  lastMs: number | null;
  off?: true;
};

/**
 * Retained database status. present is false if absent; bytes measures the main
 * file, and rejected and forgotten are counts.
 */
export type SessionStatus =
  | { present: false }
  | {
      present: true;
      syncedMs: number | null;
      harnesses: HarnessStatus[];
      bytes: number;
      rejected: number;
      forgotten: number;
    };

// ---------------------------------------------------------------------------
// Shared by sync, search and read
// ---------------------------------------------------------------------------

/**
 * The sources a session call leaves out: the store handle's agents' off. Throws
 * InvalidArgument, naming the variable and the wrong names, when the setting is wrong, so that a typo neither collects
 * nor shows anything.
 */
export function offSources(ctx: CallContext): readonly Harness[] {
  if (!ctx.agents.ok)
    throw invalidArgument(`${ctx.agents.why}: sessions are neither collected nor shown until it is fixed`);
  return ctx.agents.off;
}

/** The SQL condition that leaves the sources in off out, for the sessions aliased s; "" for none. */
export function shownSql(off: readonly Harness[]): string {
  return off.length === 0 ? "" : ` AND s.harness NOT IN (${off.map((id) => `'${id}'`).join(", ")})`;
}

/**
 * The SQL for the origin of an entry e of schema's entries: e.origin, or NULL in a version-1 truth/sessions.db, which a
 * read-only open reads as it is and which has no such column until a write-open upgrades it.
 */
export function originColumn(db: DatabaseSync, schema: "main" | "kept"): string {
  const found = db.prepare("SELECT 1 FROM pragma_table_info('entries', ?) WHERE name = 'origin'").get(schema);
  return found === undefined ? "NULL" : "e.origin";
}

/** Never install link extensions on read. A missing table means no link. */
export function hasLinks(db: DatabaseSync, schema: "main" | "kept" = "main"): boolean {
  return (
    db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE name = 'session_links' AND type = 'table'`).get() !==
    undefined
  );
}

/**
 * Resolve the primary session of session id in the same snapshot. Omit parent for absent links, a missing table, a
 * main session or an ambiguous ID.
 */
export function parentOf(db: DatabaseSync, id: string, schema: "main" | "kept" = "main"): { parent?: string } {
  return parentLookup(db, schema)(id, true);
}

/**
 * A parent lookup for the rows of one listing or search, in the caller's snapshot: it checks for session_links once
 * and prepares the parent query once, on first use. The function it returns resolves a session as parentOf does, given
 * the row's id and whether it is a subagent session; a main session gets {} without a query, which is what the query
 * answers for it, since it matches subagent sessions only. Use it within the snapshot it was made in.
 */
export function parentLookup(
  db: DatabaseSync,
  schema: "main" | "kept" = "main",
): (id: string, subagent: boolean) => { parent?: string } {
  if (!hasLinks(db, schema)) return () => ({});
  let query: StatementSync | undefined;
  return (id, subagent) => {
    if (!subagent) return {};
    query ??= db.prepare(`SELECT p.id FROM ${schema}.session_links l JOIN ${schema}.sessions s USING(id)
      JOIN ${schema}.sessions p ON p.harness = s.harness AND p.native_id = l.parent_native_id AND p.subagent = 0
      WHERE l.id = ? AND s.subagent = 1 LIMIT 2`);
    const rows = query.all(id);
    return rows.length === 1 ? { parent: String(rows[0]?.id) } : {};
  };
}

/**
 * The fields a hit or read item gets from its entry's task notification (null: the entry is none): origin, and child
 * when the store resolves the subagent session it reports. That session is the one subagent session of the entry's
 * harness and native id (a Claude Code subagent shares its parent's) whose recorded agent id is the notification's
 * task id, as readSession takes a child alias (the row's childAlias.agentId prefixes), and whose link, where it names
 * a parent, resolves to session as parentOf resolves it (the one main session of that harness and native id): two
 * main sessions sharing a native id cannot tell which started it. A notification without a task id, a background
 * command (its task id names no session), a subagent whose session is not kept, two matches or a store without
 * session_links give no child. Two lookups through sessions_native and the links' key, in the caller's snapshot;
 * schema as in findSession. Run on rows already chosen, after the result caps.
 */
export function noticeFields(
  db: DatabaseSync,
  schema: "main" | "kept",
  session: { id: string; harness: string; nativeId: string; subagent: boolean },
  notification: TaskNotification | null,
): { origin?: typeof TASK_NOTIFICATION; child?: string } {
  if (notification === null) return {};
  const origin = { origin: TASK_NOTIFICATION };
  const prefixes = sourceOf(session.harness)?.childAlias.agentId ?? [];
  if (notification.taskId === null || prefixes.length === 0 || !hasLinks(db, schema)) return origin;
  const parents = session.subagent
    ? []
    : db
        .prepare(`SELECT id FROM ${schema}.sessions WHERE native_id = ? AND harness = ? AND subagent = 0 LIMIT 2`)
        .all(session.nativeId, session.harness);
  const parent = parents.length === 1 && parents[0]?.id === session.id;
  const alias = prefixes.map(() => "? || l.agent_id = ?").join(" OR ");
  const rows = db
    .prepare(`SELECT s.id FROM ${schema}.sessions s JOIN ${schema}.session_links l USING(id)
    WHERE s.native_id = ? AND s.harness = ? AND s.subagent = 1 AND (${alias})
      AND (l.parent_native_id IS NULL OR (l.parent_native_id = ? AND ?)) LIMIT 2`)
    .all(
      session.nativeId,
      session.harness,
      ...prefixes.flatMap((prefix) => [prefix, notification.taskId]),
      session.nativeId,
      parent ? 1 : 0,
    );
  return rows.length === 1 ? { ...origin, child: String(rows[0]?.id) } : origin;
}

/** Validate a role filter: dialogue, user, assistant, tool or undefined (every role); else throw InvalidArgument. */
export function checkRole(role: unknown): SessionSearchQuery["role"] {
  if (role !== undefined && role !== "user" && role !== "assistant" && role !== "tool" && role !== "dialogue") {
    throw invalidArgument("role must be dialogue, user, assistant or tool");
  }
  return role;
}

/**
 * SQL that is true for an entry e the role filter keeps, as every session statement filters: every entry without a
 * filter; user and assistant entries for dialogue, notices and summaries included; for user, the user entries a person
 * typed, whose shown origin (originSql, shownOriginSql's) is NULL, so no notice, agent message or interrupt marker;
 * assistant and tool entries by their role. role is checked (checkRole), so it is written as a literal.
 */
export function rolePredicate(role: SessionSearchQuery["role"], originSql: string): string {
  if (role === undefined) return "1";
  if (role === "dialogue") return "e.role IN ('user', 'assistant')";
  if (role === "user") return `(e.role = 'user' AND (${originSql}) IS NULL)`;
  return `e.role = '${role === "assistant" ? "assistant" : "tool"}'`;
}

/** The SQL function shownOriginSql calls: userOriginOf of a harness id and a text. */
const USER_ORIGIN_FUNCTION = "agent_whisker_user_origin";

/** The connections USER_ORIGIN_FUNCTION is defined on. */
const withOriginFunction = new WeakSet<DatabaseSync>();

/**
 * The SQL for the origin of an entry e of schema's entries joined to its session s, as shown: the stored origin
 * (originColumn, NULL in a version-1 file) when there is one, else for a user entry the origin its source's row tells
 * from the text (userOriginOf, defined on db as a deterministic SQL function the first time, so SQL and JavaScript
 * tell entries apart alike), asked only of a text that starts, after the HIDDEN_LEAD characters, with one of the row's
 * userOrigins starts; NULL for what a person typed. Read when shown, so retained copies of every revision, gone sources
 * and version-1 files are told apart alike.
 */
export function shownOriginSql(db: DatabaseSync, schema: "main" | "kept"): string {
  if (!withOriginFunction.has(db)) {
    db.function(USER_ORIGIN_FUNCTION, { deterministic: true }, (harness, text) =>
      typeof harness === "string" && typeof text === "string" ? userOriginOf(harness, text) : null,
    );
    withOriginFunction.add(db);
  }
  const stored = originColumn(db, schema);
  const lead = `ltrim(e.text, char(${HIDDEN_LEAD.map((c) => c.charCodeAt(0)).join(",")}))`;
  const cases = SESSION_SOURCES.flatMap((source) =>
    source.userOrigins === null
      ? []
      : [
          `WHEN s.harness = '${source.id}' AND (${source.userOrigins.starts.map((start) => `${lead} GLOB ${globOf(start)}`).join(" OR ")}) THEN ${USER_ORIGIN_FUNCTION}(s.harness, e.text)`,
        ],
  );
  return `CASE WHEN ${stored} IS NOT NULL OR e.role <> 'user' THEN ${stored} ${cases.join(" ")} ELSE NULL END`;
}

/** A GLOB pattern, quoted, matching texts that start with prefix literally and case-sensitively. Pure. */
function globOf(prefix: string): string {
  return `'${prefix.replace(/[*?[]/gu, "[$&]").replace(/'/gu, "''")}*'`;
}

/**
 * Return the last completed sync time for a usable index, or null if absent,
 * incompatible, or never completed.
 */
export function usableSyncedMs(db: DatabaseSync | null): number | null {
  if (db === null) return null;
  const meta = new Map<string, string>();
  for (const row of db.prepare("SELECT key, value FROM session_meta").all())
    meta.set(String(row.key), String(row.value));
  if (!sameTokenizerRev(meta.get("rev"))) return null;
  const synced = meta.get("synced_ms");
  return synced === undefined ? null : Number(synced);
}

/**
 * SQL that is false for a user entry its row hides (hiddenUserPrefixes: its text starts with one of them after leading
 * HIDDEN_LEAD characters, as hidesUserText tests it) and true for every other entry; retained ordinals are unchanged.
 * `harness`, `role` and `text` are the SQL for the entry's harness id, role and text. Prefixes are quoted and their GLOB wildcards
 * escaped, so they match literally and case-sensitively.
 */
function shownEntry(harness: string, role: string, text: string): string {
  const cases = SESSION_SOURCES.filter((source) => source.hiddenUserPrefixes.length > 0).map((source) => {
    const starts = source.hiddenUserPrefixes.map(
      (prefix) =>
        `ltrim(${text}, char(${HIDDEN_LEAD.map((lead) => lead.charCodeAt(0)).join(",")})) GLOB ${globOf(prefix)}`,
    );
    return `WHEN ${harness} = '${source.id}' AND ${role} = 'user' THEN NOT (${starts.join(" OR ")})`;
  });
  return cases.length === 0 ? "1" : `CASE ${cases.join(" ")} ELSE 1 END`;
}

/** shownEntry for statements over entries e joined to their session s. */
export const SHOWN_ENTRY = shownEntry("s.harness", "e.role", "e.text");

/** shownEntry for the entries of a subquery: its entries e2 joined to their session s2. */
export const SHOWN_ENTRY_2 = shownEntry("s2.harness", "e2.role", "e2.text");

/** Entries e joined to their session s, the FROM clause of every read statement that filters on shownEntry. */
export const READ_FROM = "FROM entries e JOIN sessions s ON s.session_key = e.session_key";

/** A retained session and its source version; harness is the stored id, standing how its revision compares. */
export type FoundSession = {
  key: number;
  id: string;
  nativeId: string;
  path: string;
  rel: string;
  size: number;
  mtimeUs: number;
  parsed: number;
  standing: Standing;
  rejectedSize: number | null;
  rejectedMtimeUs: number | null;
  sourceGone: boolean;
  harness: string;
  cwd: string;
  title: string;
  subagent: boolean;
  entries: number;
};

const SESSION_COLUMNS = `s.session_key, s.id, s.native_id, s.harness, s.cwd, s.title, s.subagent, s.entries,
  f.path, f.rel, f.size, f.mtime_us, f.parsed, f.parser_rev, f.rejected_size, f.rejected_mtime_us, f.gone_ms`;

function foundOf(row: Record<string, unknown>): FoundSession {
  return {
    key: Number(row.session_key),
    id: String(row.id),
    nativeId: String(row.native_id),
    path: String(row.path),
    rel: String(row.rel),
    size: Number(row.size),
    mtimeUs: Number(row.mtime_us),
    parsed: Number(row.parsed),
    standing: standingOf(row.harness, row.parser_rev),
    rejectedSize: row.rejected_size === null ? null : Number(row.rejected_size),
    rejectedMtimeUs: row.rejected_mtime_us === null ? null : Number(row.rejected_mtime_us),
    sourceGone: row.gone_ms !== null,
    harness: String(row.harness),
    cwd: String(row.cwd),
    title: String(row.title),
    subagent: Number(row.subagent) === 1,
    entries: Number(row.entries),
  };
}

/**
 * Resolve by stable ID, unique primary native ID, or unique child alias (each row's childAlias, all rows in one query,
 * so a name two rows' children answer to is ambiguous). schema names the retained database: main when it is the
 * connection's own database (reads), kept when it is attached to the session index (search). off: the sources whose
 * sessions are not shown; a native ID or child alias is looked for among the other sources' sessions only, and one
 * that only sessions of a source in off answer to is offSession, naming the program. A stable ID is not filtered.
 * Throw NoSuchSession for no match or ambiguity.
 */
export function findSession(
  db: DatabaseSync,
  session: string,
  schema: "main" | "kept" = "main",
  off: readonly Harness[] = [],
): FoundSession {
  const tables = `${schema}.sessions s JOIN ${schema}.files f USING(id)`;
  const byId = db.prepare(`SELECT ${SESSION_COLUMNS} FROM ${tables} WHERE s.id = ?`).get(session);
  if (byId !== undefined) return foundOf(byId);
  // The sessions a name answers to under filter: main sessions by native ID, else children by alias; at most limit.
  const answering = (filter: string, limit: number): Record<string, unknown>[] => {
    const byNative = db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM ${tables} WHERE s.native_id = ? AND s.subagent = 0${filter} LIMIT ?`)
      .all(session, limit);
    if (byNative.length > 0) return byNative;
    const clauses: string[] = [];
    const names: string[] = [];
    for (const { id, childAlias } of SESSION_SOURCES) {
      if (childAlias.nativeId) {
        clauses.push(`(s.harness = '${id}' AND s.native_id = ?)`);
        names.push(session);
      }
      if (childAlias.agentId.length > 0 && hasLinks(db, schema)) {
        const any = childAlias.agentId.map(() => "? || l.agent_id = ?").join(" OR ");
        clauses.push(
          `(s.harness = '${id}' AND EXISTS (SELECT 1 FROM ${schema}.session_links l WHERE l.id = s.id AND (${any})))`,
        );
        names.push(...childAlias.agentId.flatMap((prefix) => [prefix, session]));
      }
    }
    if (clauses.length === 0) return [];
    return db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM ${tables}
      WHERE s.subagent = 1 AND (${clauses.join(" OR ")})${filter} LIMIT ?`)
      .all(...names, limit);
  };
  const shown = answering(shownSql(off), 2);
  if (shown.length === 1 && shown[0] !== undefined) return foundOf(shown[0]);
  if (shown.length === 0 && off.length > 0) {
    const hidden = answering(` AND s.harness IN (${off.map((id) => `'${id}'`).join(", ")})`, 1)[0];
    if (hidden !== undefined) throw offSession(session, String(hidden.harness));
  }
  throw noSuchSession(session);
}

/**
 * findSession for a session to show: a name is looked for among the sources not in off, and a session of a source in
 * off, by its stable ID or by a name only such sessions answer to, is NoSuchSession saying which program is off.
 * Throws as findSession does.
 */
export function findShown(
  db: DatabaseSync,
  session: string,
  off: readonly Harness[],
  schema: "main" | "kept" = "main",
): FoundSession {
  const found = findSession(db, session, schema, off);
  if (off.some((id) => id === found.harness)) throw offSession(session, found.harness);
  return found;
}

/** NoSuchSession for a session of a source that is off, naming the program. */
export function offSession(session: string, harness: string): StoreError {
  const name = HARNESS_NAMES[harness as Harness] ?? harness;
  return new StoreError(
    "NoSuchSession",
    `no session ${JSON.stringify(session.slice(0, 80))} is shown: it is a ${name} session, and ${name} is off for agent-whisker on this machine (${AGENTS_ENV})`,
  );
}

/** The part of a session id that names its source, with the hyphen after it (sessionIdOf): `claude-` of `claude-…`. */
export function sourcePrefix(id: string): string {
  return id.slice(0, id.indexOf("-") + 1);
}

// ---------------------------------------------------------------------------
// store.sessionStatus
// ---------------------------------------------------------------------------

/**
 * Report per-harness retained counts and source state, database bytes, and
 * rejected and forgotten counts. Return present: false if absent. Hold the
 * maintenance shared lock. Read-only; do not create a database. Throw Corrupt or Busy.
 */
export function storeSessionStatus(ctx: CallContext): SessionStatus {
  const off = offSources(ctx);
  const path = ctx.paths.keptSessions;
  const db = peekKeptSessionsDb(path, { check: ctx.check });
  if (db === null) return { present: false };
  try {
    return inReadTx(db, () => keptStatus(db, statSync(path).size, off));
  } catch (error) {
    throw sessionsError(error, ctx);
  } finally {
    db.close();
  }
}

/** Summarize retained sessions and sources in one read snapshot. */
function keptStatus(db: DatabaseSync, bytes: number, off: readonly Harness[]): SessionStatus {
  const meta = db.prepare("SELECT value FROM session_meta WHERE key = 'synced_ms'").get();
  const roots = new Map<string, Record<string, unknown>>();
  for (const row of db.prepare("SELECT harness, root, present, synced_ms FROM harnesses").all()) {
    roots.set(String(row.harness), row);
  }
  const files = groupBy(
    db.prepare(
      `SELECT harness, count(*) AS files, sum(unknown) AS unknown, sum(bad) AS bad, sum(huge) AS huge
          FROM files WHERE gone_ms IS NULL GROUP BY harness`,
    ),
  );
  const sessions = groupBy(
    db.prepare(
      `SELECT s.harness, count(*) AS sessions, sum(subagent) AS subagents, sum(entries) AS entries,
                sum(f.gone_ms IS NOT NULL) AS source_gone,
                min(first_ms) AS first_ms, max(last_ms) AS last_ms FROM sessions s JOIN files f USING(id) GROUP BY s.harness`,
    ),
  );
  const harnesses = HARNESSES.map((harness): HarnessStatus => {
    const root = roots.get(harness);
    const f = files.get(harness);
    const s = sessions.get(harness);
    return {
      harness,
      root: root === undefined ? null : String(root.root),
      present: root === undefined ? null : Number(root.present) === 1,
      syncedMs: root === undefined ? null : Number(root.synced_ms),
      files: Number(f?.files ?? 0),
      sessions: Number(s?.sessions ?? 0),
      subagents: Number(s?.subagents ?? 0),
      sourceGone: Number(s?.source_gone ?? 0),
      entries: Number(s?.entries ?? 0),
      skipped: { unknown: Number(f?.unknown ?? 0), bad: Number(f?.bad ?? 0), huge: Number(f?.huge ?? 0) },
      firstMs: s?.first_ms === undefined || s.first_ms === null ? null : Number(s.first_ms),
      lastMs: s?.last_ms === undefined || s.last_ms === null ? null : Number(s.last_ms),
      ...(off.includes(harness) ? { off: true as const } : {}),
    };
  });
  const rejected = Number(db.prepare("SELECT value FROM session_meta WHERE key = 'rejected'").get()?.value ?? 0);
  const forgotten = Number(db.prepare("SELECT count(*) AS count FROM forgotten").get()?.count ?? 0);
  return {
    present: true,
    syncedMs: meta === undefined ? null : Number(meta.value),
    harnesses,
    bytes,
    rejected,
    forgotten,
  };
}

/** Index grouped query results by harness. */
function groupBy(statement: StatementSync): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const row of statement.all()) out.set(String(row.harness), row);
  return out;
}

// ---------------------------------------------------------------------------
// Database and error helpers
// ---------------------------------------------------------------------------

/** Run related queries in the same read snapshot, then end the transaction. */
export function inReadTx<T>(db: DatabaseSync, fn: () => T): T {
  return withReadSnapshot(db, fn);
}

/**
 * Run fn in BEGIN IMMEDIATE on an idle sessions.db connection. Commit on
 * success, otherwise roll back and rethrow the error as it is: every caller
 * runs inside a store call whose catch translates it (sessionsError), which
 * must see a SQLite corruption error before it becomes a StoreError to tell
 * which file is damaged. SQLITE_BUSY after 5 seconds waiting for the write lock
 * becomes Busy there.
 */
export function inWriteTx<T>(db: DatabaseSync, fn: () => T): T {
  return withImmediateTransaction(db, fn, (error) => error);
}

/**
 * inWriteTx on truth/sessions.db: first read user_version again under the write lock and refuse a newer one
 * (StoreTooNew, nothing written), since a newer agent-whisker may have upgraded the file after this connection opened it.
 */
export function inKeptWriteTx<T>(db: DatabaseSync, fn: () => T): T {
  return inWriteTx(db, () => {
    requireCurrentVersion(db, KEPT_SESSIONS_SCHEMA);
    return fn();
  });
}

/**
 * Preserve existing StoreErrors. Map SQLITE_BUSY to Busy, SQLITE_CORRUPT or SQLITE_NOTADB to Corrupt, and a failure
 * to read or write (a read-only directory, a full disk, I/O) to StorageFailed, each with file sessions.db
 * (derivedDbError); propagate other errors, a session source's filesystem errors among them. A corruption error names
 * the repair command only when derived/sessions.db fails quick_check (damagedDerived): these calls also read
 * truth/sessions.db, which no rebuild repairs, and SQLite does not say which file the error came from.
 */
export function sessionsError(error: unknown, ctx: CallContext): unknown {
  return damagedDerived(error, ctx.paths.sessions, SESSIONS_SCHEMA) ?? derivedDbError(error, "sessions.db");
}

/**
 * The SESSION_SOURCES row of a stored harness value, or undefined for an id no row has, which a newer agent-whisker
 * wrote: such a session is never read as another source's. Pure.
 */
export function sourceOf(value: unknown): (typeof SESSION_SOURCES)[number] | undefined {
  return SESSION_SOURCES.find((source) => source.id === value);
}

/** How a retained file row's parser revision compares with its source row's rev (standingOf). */
type Standing = "older" | "current" | "newer";

/**
 * The standing of a retained file row from its stored harness and parser_rev.
 * older: collected again where its source exists, never resumed. current: as
 * collected. newer, also for a harness id no row has: written by a newer agent-whisker and left alone (not parsed,
 * refreshed, resumed, backfilled or marked gone), answered from the retained copy. Pure.
 */
export function standingOf(harness: unknown, parserRev: unknown): Standing {
  const source = sourceOf(harness);
  if (source === undefined) return "newer";
  const rev = revisionOf(parserRev);
  return rev < source.rev ? "older" : rev > source.rev ? "newer" : "current";
}

/** The revision a stored files.parser_rev records: N for `s<N>` (N from 1, no leading zero), 0 for any other value. */
export function revisionOf(value: unknown): number {
  const match = typeof value === "string" ? /^s([1-9][0-9]*)$/u.exec(value) : null;
  return match === null ? 0 : Number(match[1]);
}

/** A stored role as one of the three an entry can have: user and assistant as they are, anything else as tool. Pure. */
export function roleOf(value: unknown): "user" | "assistant" | "tool" {
  return value === "user" || value === "assistant" ? value : "tool";
}

/**
 * How an entry of stored role and origin is shown on a hit or read item: a kept tool result as role result, with
 * error when it failed and no origin; another stored origin (summary, or one a newer agent-whisker kept) beside the stored
 * role; what the conversation said (no origin) as its role alone. Pure.
 */
export function shownRole(
  role: "user" | "assistant" | "tool",
  origin: unknown,
): { role: SessionItem["role"]; origin?: string; error?: true } {
  if (origin === "result") return { role: "result" };
  if (origin === "result-error") return { role: "result", error: true };
  return typeof origin === "string" ? { role, origin } : { role };
}

/**
 * The NoSuchSession error for a session argument that names no single retained session: its message quotes the first
 * 80 characters of what was given and says where an id comes from.
 */
export function noSuchSession(session: string): StoreError {
  return new StoreError(
    "NoSuchSession",
    `no session ${JSON.stringify(session.slice(0, 80))} in the session index; pass a session id from a session search`,
  );
}
