// Exhaustive, unranked grep over the retained sessions. It reads truth/sessions.db, never the session index, so the
// answer does not wait on the index catching up and finds what the index's tokenizer splits or folds away.

import { shownCall } from "./call-text.ts";
import type { CallContext } from "./context.ts";
import { asArgumentCheck, invalidArgument } from "./errors.ts";
import { GREP_DEFAULT_LIMIT } from "./grep.ts";
import { checkPattern, nextMatch, type PlacedMatch, showMatch } from "./pattern.ts";
import type { Harness } from "./session-files.ts";
import type { SessionSearchQuery } from "./sessions.ts";
import { type SessionFilters, visitRetainedSessions } from "./sessions-search.ts";
import { checkIntegerFrom, checkQueryObject } from "./validation.ts";

export type SessionGrepQuery = {
  /** With store.grep's pattern rules (GrepQuery.pattern); `^` and `$` match at each line of an entry's text. */
  pattern: string;
  /** Spaces in a fixed pattern still stand for whitespace. */
  fixed?: boolean;
  /** Omitted: a leading inline `(?i)` or `(?-i)` decides, else smart case. */
  ignoreCase?: boolean;
  word?: boolean;
  session?: string;
  parent?: string;
  harness?: Harness;
  cwd?: string;
  projectCwd?: string;
  since?: string;
  until?: string;
  /** Omitted: every role, unlike session_search's default. */
  role?: SessionSearchQuery["role"];
  subagents?: boolean;
  list?: "entries" | "sessions";
  /** Matching entries, or with list sessions, sessions. Default GREP_DEFAULT_LIMIT, no maximum; 0 returns the counts. */
  limit?: number;
  perSession?: number;
  /**
   * Checked only between entries, so one entry's search, a regular expression that backtracks without bound included,
   * runs to its end however long that takes.
   */
  deadlineMs?: number;
};

export type SessionGrepMatch = {
  at: number;
  role: "user" | "assistant" | "tool" | "result";
  origin?: string;
  timeMs: number;
  /**
   * The lines of the first match, whitespace runs as one space, cut to 240 bytes around it; a tool call's arguments
   * unescaped on one line when the pattern matches them so.
   */
  text: string;
};

type SessionGrepSession = {
  session: string;
  /** One of HARNESSES, or one a newer agent-whisker has. */
  harness: string;
  cwd: string;
  title: string;
  subagent: boolean;
  firstMs: number;
  lastMs: number;
  /** Every matching entry of the session, returned or not. */
  entries: number;
  matches: SessionGrepMatch[];
};

/**
 * The counts cover everything the filters leave, whatever limit leaves out of the listing; after stopped, they cover
 * what was searched until the deadline. sessions is newest last entry first, then by id; with list sessions returned
 * is 0. noProject and off mean what they do on a session search.
 */
export type SessionGrepResult = {
  sessions: SessionGrepSession[];
  searched: number;
  searchedSessions: number;
  matched: number;
  entries: number;
  returned: number;
  stopped?: true;
  noProject?: true;
  off?: Harness;
};

const FILTER_FIELDS = [
  "session",
  "parent",
  "harness",
  "cwd",
  "projectCwd",
  "since",
  "until",
  "role",
  "subagents",
] as const satisfies readonly (keyof SessionFilters)[];

const GREP_SESSIONS_FIELDS: ReadonlySet<string> = new Set([
  "pattern",
  "fixed",
  "ignoreCase",
  "word",
  ...FILTER_FIELDS,
  "list",
  "limit",
  "perSession",
  "deadlineMs",
]);

/** The filters are not yet checked: visitRetainedSessions checks them. */
type CheckedGrepSessionsQuery = {
  regex: RegExp;
  filters: SessionFilters;
  listSessions: boolean;
  limit: number;
  perSession: number;
  deadlineMs: number;
};

/** An entry that is only counted is not shown: its count costs the match test alone. */
export function storeGrepSessions(ctx: CallContext, query: SessionGrepQuery): SessionGrepResult {
  const started = performance.now();
  const checked = asArgumentCheck(() => checkGrepSessionsQuery(query));
  const result: SessionGrepResult = {
    sessions: [],
    searched: 0,
    searchedSessions: 0,
    matched: 0,
    entries: 0,
    returned: 0,
  };
  const notes = visitRetainedSessions(ctx, checked.filters, (session, entries) => {
    const take = checked.listSessions ? 0 : Math.min(checked.perSession, checked.limit - result.returned);
    const matches: SessionGrepMatch[] = [];
    let read = 0;
    let matching = 0;
    for (const entry of entries) {
      if (result.searched + read > 0 && performance.now() - started >= checked.deadlineMs) {
        result.stopped = true;
        break;
      }
      read++;
      const found = firstMatch(checked.regex, entry.text);
      if (found === null) continue;
      matching++;
      if (matches.length < take)
        matches.push({
          at: entry.at,
          role: entry.role,
          ...(entry.origin === undefined ? {} : { origin: entry.origin }),
          timeMs: entry.timeMs,
          text: shownMatch(checked.regex, entry, found),
        });
    }
    if (read > 0) {
      result.searched += read;
      result.searchedSessions++;
    }
    if (matching > 0) {
      result.matched++;
      result.entries += matching;
      result.returned += matches.length;
      const listed = checked.listSessions ? result.sessions.length < checked.limit : matches.length > 0;
      if (listed) result.sessions.push({ ...session, entries: matching, matches });
    }
    return result.stopped !== true;
  });
  return { ...result, ...notes };
}

function checkGrepSessionsQuery(query: unknown): CheckedGrepSessionsQuery {
  const fields = checkQueryObject(query, GREP_SESSIONS_FIELDS, "grepSessions");
  const regex = checkPattern(fields);
  const list = fields.list;
  if (list !== undefined && list !== "entries" && list !== "sessions")
    throw invalidArgument("list must be entries or sessions");
  const filters: Record<string, unknown> = {};
  for (const name of FILTER_FIELDS) if (fields[name] !== undefined) filters[name] = fields[name];
  return {
    regex,
    filters: filters as SessionFilters,
    listSessions: list === "sessions",
    limit: checkIntegerFrom(fields.limit, "limit", 0, GREP_DEFAULT_LIMIT),
    perSession: checkIntegerFrom(fields.perSession, "perSession", 1, Number.POSITIVE_INFINITY),
    deadlineMs: checkIntegerFrom(fields.deadlineMs, "deadlineMs", 0, Number.POSITIVE_INFINITY),
  };
}

function shownMatch(regex: RegExp, entry: { role: string; text: string }, found: PlacedMatch): string {
  if (entry.role === "tool") {
    const call = shownCall(entry.text);
    const line = call.replace(/\s+/gu, " ");
    const there = call === entry.text ? null : firstMatch(regex, line);
    if (there !== null) return showMatch(line, there).text;
  }
  return showMatch(entry.text, found).text;
}

function firstMatch(regex: RegExp, text: string): PlacedMatch | null {
  regex.lastIndex = 0;
  return nextMatch(regex, text);
}
