// Retained sessions: public types, store.sessionStatus, and what the session modules share. Every reader takes a store
// as it finds it: without session_links, a version-1 truth/sessions.db without entries.origin, or rows a newer
// agent-whisker wrote (answered as they are).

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
import type { Assessment } from "./evidence/types.ts";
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

/** A user entry the harness wrote when a subagent or background task ended. */
const TASK_NOTIFICATION = "task-notification" as const;

/**
 * The Unicode version after the slash is not compared, as for index.db: comparing it made two Nodes on one machine
 * rebuild each other's index.
 */
export function sameTokenizerRev(stored: unknown): boolean {
  return typeof stored === "string" && stored.startsWith(`${TOKENIZER_REV}/`);
}

/** removed counts newly missing files; missing names absent roots; off names sources the handle leaves out. */
export type SyncSessionsResult = {
  files: number;
  parsed: number;
  removed: number;
  unchanged: number;
  missing: Harness[];
  off?: Harness[];
};

/**
 * at is the zero-based entry number readSession takes. A kept tool result has role result. origin, on a user entry no
 * person typed: task-notification (a subagent or background task ended), agent-message, or interrupt; summary on the
 * program's own summary; or an origin a newer agent-whisker kept. child is the subagent session a task notification
 * reports, when resolved. harness may be a source only a newer agent-whisker has. nativeId is the program's own id (a
 * Claude Code subagent shares its parent's). matched, only on an entry holding no subquery's every word, lists the
 * words it does hold, possibly none for part of a CJK word. chars is the entry's length when excerpt shows part of it.
 * Prefer the latest complete summary. earlierSummaries counts older matches with the same completeness.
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
 * titleMatch: the title holds every word of a subquery. recent, on a listing only: the start of the latest user
 * request when the title does not begin with it (a session's topic can drift far from its title).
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
 * An absent or incompatible index gives syncedMs null and no results. sessions are newest last entry first, then by
 * id. noProject: projectCwd matched no registered project, so projectCwd and below were searched instead. titled: the
 * sessions whose title holds every word of a subquery but have no hit in the answer, in the places within limit the
 * hits leave (the rest counted in more); none in a search kept to one session.
 */
export type SessionSearchResult = (
  | ({ mode: "hits"; syncedMs: number | null; hits: SessionHit[]; titled?: SessionSummary[] } & LeftOut)
  | ({ mode: "groups"; syncedMs: number | null; groups: SessionHitGroup[]; titled?: SessionSummary[] } & LeftOut)
  | { mode: "sessions"; syncedMs: number | null; sessions: SessionSummary[]; next?: string }
) &
  Assessment & { ignored?: string[]; noProject?: true; off?: Harness };

/**
 * more: the hits and titled sessions a larger limit adds, among the 50 candidates each subquery retrieves (at most
 * three of a session each). capped: per answered session, how many more of its entries were read than shown, which a
 * search kept to that session finds. outside (with countOutside): entries holding every word of a subquery that the
 * role filter, subagents: false, or only both left out, counted only when the hits do not fill limit. weakCjk: queries
 * whose hits hold under half of their CJK words.
 */
export type LeftOut = {
  more?: number;
  capped?: Record<string, number>;
  outside?: { otherRoles: number; subagents: number; both: number };
  weakCjk?: number[];
};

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

export type SessionHitGroup = Omit<SessionHit, HitEntryField> & { hits: Pick<SessionHit, HitEntryField>[] };

/**
 * No queries lists sessions. The default scope is every project, so renamed directories do not hide older sessions.
 * A listing ignores role. With session, hits are not capped per session and limit counts hits even with group. With
 * queries, hits also stop at the 50 candidates each query retrieves. file keeps sessions with a shown entry of any role
 * naming that file at a path boundary: src/a.ts names /repo/src/a.ts, but neither my-a.ts nor src/a.tsx names it.
 * exceptSession naming no single shown session is not an error: the caller's own session may not be collected yet.
 * until includes the given day or instant. A search filters entry times; a listing keeps sessions whose span overlaps
 * the bounds. after continues a listing from next without a cross-call snapshot.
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
  projectEvidence?: boolean;
  limit?: number;
  after?: string;
  countOutside?: boolean;
  file?: string;
  exceptSession?: string;
  caller?: { harness: Harness; nativeId: string };
  maxExcerptBytes?: number;
};

/** queries and files do not go together; each field means what it does on searchSessions. */
export type SessionCountQuery = {
  queries?: readonly string[];
  files?: readonly string[];
  projectCwd?: string;
  exceptSession?: string | undefined;
  subagents?: boolean | undefined;
  each?: boolean | undefined;
};

export type SessionCountEach = { sessions: number; lastMs: number | null };

export type MainSessionScope = {
  cwd?: string;
  projectCwd?: string;
  except?: { session: string; harness: Harness };
};

export type MainSessionSummary = SessionCountEach & { noProject?: true };

/** Counts shown main sessions without sorting or materializing the listing. */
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

/** Sessions holding a complete hit for a query. Without a usable index syncedMs is null and nothing is counted. */
export type SessionCount = {
  syncedMs: number | null;
  sessions: number;
  lastMs: number | null;
  noProject?: true;
  each?: SessionCountEach[];
};

/**
 * One locator is used, the first given of whole, from, at and tail; the others are reported in ignored. maxBytes is
 * the serialized answer budget; a dialogue entry is clipped to a third of it and a tool result to a twelfth, except
 * the entry an explicit at names and its results, clipped only at maxBytes each. The budget goes to at first, then to
 * its nearest neighbours, so at is always in the answer. An at naming an entry hidden from reads (a harness marker: a
 * local command, Codex's internal context) is not refused: hiddenAt names it. With role, before and after count only
 * entries of that role, but at is shown whatever its role. tail reads the last shown entries after the refresh, so a
 * caller sees how a session ended without knowing its length; when the budget is short it keeps the last ones. whole
 * has no budget unless maxBytes is given, then it reads forward as from does. outline shows one-line previews with
 * each entry's whole size, so a budget holds many more entries; results is then ignored.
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
 * at is null on a result shown after its tool call. cut true: this read's budget shortened the text, and a read by at
 * with maxBytes of at least bytes shows it whole. cut "retained": the text was cut when collected (32 KB for a message,
 * 64 KB for a summary, TOOL_CALL_BYTES for a tool call) and the source cannot give the rest. reduced: the source's
 * program has since cut the record down in place, so what is shown is all this store has.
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
 * Entries from through to, inclusive. bytes (with size) is the retained text size of every entry. next is the first
 * entry left out after the ones kept, by the budget or the window; pass it as from to continue.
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
  ignored?: string[];
  raisedMaxBytes?: number;
  /** The at or from given was at or past the entry count: the last entry that passes role was read instead. */
  movedTo?: number;
  /** Another process held truth/sessions.db's write lock past the busy timeout, so the changed source was not read. */
  notRefreshed?: true;
};

/** root, present and syncedMs are null before the first sync. An off source's kept sessions are counted, not shown. */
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

/** bytes measures the main file only. */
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

/** A wrong agents setting throws, so that a typo neither collects nor shows anything. */
export function offSources(ctx: CallContext): readonly Harness[] {
  if (!ctx.agents.ok)
    throw invalidArgument(`${ctx.agents.why}: sessions are neither collected nor shown until it is fixed`);
  return ctx.agents.off;
}

export function shownSql(off: readonly Harness[]): string {
  return off.length === 0 ? "" : ` AND s.harness NOT IN (${off.map((id) => `'${id}'`).join(", ")})`;
}

/** A version-1 truth/sessions.db, read as it is, has no origin column until a write-open upgrades it. */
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

/** No parent for absent links, a main session or an ambiguous id. */
export function parentOf(db: DatabaseSync, id: string, schema: "main" | "kept" = "main"): { parent?: string } {
  return parentLookup(db, schema)(id, true);
}

/** parentOf for many rows: checks for session_links and prepares once. Use it within the snapshot it was made in. */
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
 * child is the one subagent session of the entry's harness and native id (a Claude Code subagent shares its parent's)
 * whose agent id is the notification's task id and whose parent is session: two main sessions sharing a native id
 * cannot tell which started it. A background command's task id names no session. Run on rows already chosen, after
 * the result caps.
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

export function checkRole(role: unknown): SessionSearchQuery["role"] {
  if (role !== undefined && role !== "user" && role !== "assistant" && role !== "tool" && role !== "dialogue") {
    throw invalidArgument("role must be dialogue, user, assistant or tool");
  }
  return role;
}

/** user keeps only what a person typed; dialogue keeps notices and summaries. role is checked, so it is a literal. */
export function rolePredicate(role: SessionSearchQuery["role"], originSql: string): string {
  if (role === undefined) return "1";
  if (role === "dialogue") return "e.role IN ('user', 'assistant')";
  if (role === "user") return `(e.role = 'user' AND (${originSql}) IS NULL)`;
  return `e.role = '${role === "assistant" ? "assistant" : "tool"}'`;
}

const USER_ORIGIN_FUNCTION = "agent_whisker_user_origin";

const withOriginFunction = new WeakSet<DatabaseSync>();

/**
 * A user entry's origin is told from its text when shown, through userOriginOf as an SQL function so SQL and
 * JavaScript agree, so retained copies of every revision, gone sources and version-1 files are told apart alike.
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

function globOf(prefix: string): string {
  return `'${prefix.replace(/[*?[]/gu, "[$&]").replace(/'/gu, "''")}*'`;
}

export function usableSyncedMs(db: DatabaseSync | null): number | null {
  if (db === null) return null;
  const meta = new Map<string, string>();
  for (const row of db.prepare("SELECT key, value FROM session_meta").all())
    meta.set(String(row.key), String(row.value));
  if (!sameTokenizerRev(meta.get("rev"))) return null;
  const synced = meta.get("synced_ms");
  return synced === undefined ? null : Number(synced);
}

/** False for a user entry its row hides (hiddenUserPrefixes, as hidesUserText tests); retained ordinals stay. */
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

export const SHOWN_ENTRY = shownEntry("s.harness", "e.role", "e.text");

export const SHOWN_ENTRY_2 = shownEntry("s2.harness", "e2.role", "e2.text");

export const READ_FROM = "FROM entries e JOIN sessions s ON s.session_key = e.session_key";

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
 * By stable id, unique main-session native id, or unique child alias (all rows in one query, so a name two rows'
 * children answer to is ambiguous). schema is kept when the retained database is attached to the session index. A
 * stable id ignores off; a name only off sources answer to throws offSession, naming the program.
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

/** findSession that also refuses an off source's session by its stable id. */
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

export function offSession(session: string, harness: string): StoreError {
  const name = HARNESS_NAMES[harness as Harness] ?? harness;
  return new StoreError(
    "NoSuchSession",
    `no session ${JSON.stringify(session.slice(0, 80))} is shown: it is a ${name} session, and ${name} is off for agent-whisker on this machine (${AGENTS_ENV})`,
  );
}

/** `claude-` of `claude-…`. */
export function sourcePrefix(id: string): string {
  return id.slice(0, id.indexOf("-") + 1);
}

// ---------------------------------------------------------------------------
// store.sessionStatus
// ---------------------------------------------------------------------------

/** Read-only; creates no database. */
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

function groupBy(statement: StatementSync): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const row of statement.all()) out.set(String(row.harness), row);
  return out;
}

// ---------------------------------------------------------------------------
// Database and error helpers
// ---------------------------------------------------------------------------

export function inReadTx<T>(db: DatabaseSync, fn: () => T): T {
  return withReadSnapshot(db, fn);
}

/**
 * Rethrows errors untranslated: sessionsError must see a SQLite corruption error before it becomes a StoreError, to
 * tell which file is damaged.
 */
export function inWriteTx<T>(db: DatabaseSync, fn: () => T): T {
  return withImmediateTransaction(db, fn, (error) => error);
}

/** Rereads user_version under the write lock: a newer agent-whisker may have upgraded the file since it was opened. */
export function inKeptWriteTx<T>(db: DatabaseSync, fn: () => T): T {
  return inWriteTx(db, () => {
    requireCurrentVersion(db, KEPT_SESSIONS_SCHEMA);
    return fn();
  });
}

/**
 * A corruption error names the repair command only when derived/sessions.db fails quick_check: these calls also read
 * truth/sessions.db, which no rebuild repairs, and SQLite does not say which file the error came from.
 */
export function sessionsError(error: unknown, ctx: CallContext): unknown {
  return damagedDerived(error, ctx.paths.sessions, SESSIONS_SCHEMA) ?? derivedDbError(error, "sessions.db");
}

/** undefined for an id only a newer agent-whisker has: such a session is never read as another source's. */
export function sourceOf(value: unknown): (typeof SESSION_SOURCES)[number] | undefined {
  return SESSION_SOURCES.find((source) => source.id === value);
}

type Standing = "older" | "current" | "newer";

/**
 * older: collected again where its source exists, never resumed. newer, also for an unknown harness: written by a newer
 * agent-whisker and left alone (not parsed, refreshed, resumed, backfilled or marked gone).
 */
export function standingOf(harness: unknown, parserRev: unknown): Standing {
  const source = sourceOf(harness);
  if (source === undefined) return "newer";
  const rev = revisionOf(parserRev);
  return rev < source.rev ? "older" : rev > source.rev ? "newer" : "current";
}

export function revisionOf(value: unknown): number {
  const match = typeof value === "string" ? /^s([1-9][0-9]*)$/u.exec(value) : null;
  return match === null ? 0 : Number(match[1]);
}

export function roleOf(value: unknown): "user" | "assistant" | "tool" {
  return value === "user" || value === "assistant" ? value : "tool";
}

export function shownRole(
  role: "user" | "assistant" | "tool",
  origin: unknown,
): { role: SessionItem["role"]; origin?: string; error?: true } {
  if (origin === "result") return { role: "result" };
  if (origin === "result-error") return { role: "result", error: true };
  return typeof origin === "string" ? { role, origin } : { role };
}

export function noSuchSession(session: string): StoreError {
  return new StoreError(
    "NoSuchSession",
    `no session ${JSON.stringify(session.slice(0, 80))} in the session index; pass a session id from a session search`,
  );
}
