// Find every entry of the retained sessions whose text a pattern matches, with the pattern rules of the library's grep
// (pattern.ts) and the filters of a session search (sessions.ts's visitRetainedSessions). Nothing is ranked or cut to
// the best few: every entry the filters leave is read and every matching entry counted, in a fixed order.
//
// It reads the retained copy, truth/sessions.db, in one read snapshot and never the session index, so the answer does
// not depend on the index being built or caught up, and it finds what the index's tokenizer splits or folds away.
// Entries are read and matched one at a time; only the listed ones, at most limit, are kept and shown, and a caller's
// deadline can stop the search between two entries, which the answer then says.

import { shownCall } from "./call-text.ts";
import type { CallContext } from "./context.ts";
import { asArgumentCheck, invalidArgument } from "./errors.ts";
import { GREP_DEFAULT_LIMIT } from "./grep.ts";
import { checkPattern, nextMatch, type PlacedMatch, showMatch } from "./pattern.ts";
import type { Harness } from "./session-files.ts";
import type { SessionSearchQuery } from "./sessions.ts";
import { type SessionFilters, visitRetainedSessions } from "./sessions-search.ts";
import { checkIntegerFrom, checkQueryObject } from "./validation.ts";

/** Arguments to store.grepSessions. Only these seventeen fields are allowed. */
export type SessionGrepQuery = {
  /**
   * What to find, with the rules of store.grep's pattern (GrepQuery.pattern): a JavaScript regular expression, always
   * compiled with the `u` flag, or with fixed a string taken literally; at most 1024 UTF-8 bytes of well-formed text
   * without NUL, and not only whitespace. A space outside a character class and not escaped stands for any run of
   * whitespace; a leading `(?i)`, `(?s)` or the like sets flags; an escape `u` refuses is the character it escapes,
   * and `\<` and `\>` are the start and end of a word. `^` and `$` match at each line of an entry's text,
   * which JavaScript also ends at U+2028 and U+2029. A match of no characters is not a match, and one that begins with
   * whitespace is placed at its first other character.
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
  /** Only this session, named as readSession takes it (searchSessions' session). */
  session?: string;
  /** Only the subagent sessions of this main session, by its id or unique native id (searchSessions' parent). */
  parent?: string;
  /** Only sessions of this agent program. */
  harness?: Harness;
  /** Only sessions recorded in this absolute directory or below it. */
  cwd?: string;
  /** Only the sessions of the registered project found from this directory, or of the directory and below it. */
  projectCwd?: string;
  /** Only entries at or after this local date (YYYY-MM-DD) or ISO 8601 date-time. */
  since?: string;
  /** Only entries up to the end of this local date or this ISO 8601 date-time, inclusive. */
  until?: string;
  /** Only entries of this role (dialogue: user and assistant). Omitted: every role, unlike session_search's default. */
  role?: SessionSearchQuery["role"];
  /** false leaves subagent sessions out. Omitted: they are searched. */
  subagents?: boolean;
  /**
   * What the answer lists: entries (the default), the matching entries of the sessions in the result's order; or
   * sessions, each session with a matching entry and its count, without entries.
   */
  list?: "entries" | "sessions";
  /**
   * How much is listed: matching entries over all sessions, or with list sessions, sessions. An integer of at least 0,
   * default GREP_DEFAULT_LIMIT, no maximum; 0 returns the counts alone.
   */
  limit?: number;
  /** Matching entries returned per session: an integer of at least 1; default: no bound but limit. Entries only. */
  perSession?: number;
  /**
   * Optional budget in milliseconds, from the start of the call on the monotonic clock (performance.now): an integer
   * of at least 0, checked before each entry after the first. Once it is spent the search stops there and the answer
   * has stopped. Omitted: no deadline. It is never checked inside an entry, so one entry's search, a regular
   * expression that backtracks without bound included, runs to its end however long that takes.
   */
  deadlineMs?: number;
};

/** One matching entry: an entry of a session whose text holds at least one match. */
export type SessionGrepMatch = {
  /** The entry's number in its session, what readSession takes as at. */
  at: number;
  /** The entry's role as a session hit shows it: user, assistant, tool, or result for a kept tool result. */
  role: "user" | "assistant" | "tool" | "result";
  /**
   * The entry's origin as a session hit shows it, present only when it has one: on a user entry no person typed
   * task-notification, agent-message or interrupt; summary on a program's own summary.
   */
  origin?: string;
  /** The entry's time, in milliseconds since the epoch. */
  timeMs: number;
  /**
   * The line of the entry's text its first match is placed on (that of its first character other than whitespace),
   * through the line it ends on: each run of whitespace as one space, trimmed, and cut to 240 bytes around the match;
   * a tool call's arguments as their own characters, on one line, when the pattern matches them so (shownCall).
   */
  text: string;
};

/** A listed session: one with at least one matching entry. */
type SessionGrepSession = {
  /** Its stable id, what readSession takes. */
  session: string;
  /** Its stored source id: one of HARNESSES, or one a newer agent-whisker has. */
  harness: string;
  cwd: string;
  /** Its title as a search shows it. */
  title: string;
  subagent: boolean;
  firstMs: number;
  lastMs: number;
  /** Every matching entry of the session, returned or not. */
  entries: number;
  /**
   * The matching entries returned, in their order in the session: the first perSession of them, fewer when limit is
   * reached; empty with list sessions.
   */
  matches: SessionGrepMatch[];
};

/**
 * store.grepSessions' answer. The counts are of everything the filters leave, whatever limit leaves out of the listing:
 * searched, the entries read; searchedSessions, the sessions with an entry read; matched, those with a matching entry;
 * entries, every matching entry in them. stopped is present only when true: deadlineMs was spent before the last
 * entry, so the entries after the ones counted, in this session and the sessions after it, were neither read nor
 * counted, and the counts are of what was searched until then; without deadlineMs it never is. sessions is the
 * listing, newest last entry first, then by id: with list entries, the sessions that have a returned entry, and
 * returned counts those entries; with list sessions, the first limit sessions with a matching entry, and returned is
 * 0. Its size is bounded by limit either way. noProject and off are present only when true, as on a session search:
 * no registered project matches projectCwd, so the sessions of projectCwd and below it were searched; the program
 * harness names is off, so none of its sessions were.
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

/** The filter fields of a SessionGrepQuery, passed on to visitRetainedSessions as they are. */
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

/**
 * checkGrepSessionsQuery's result: the pattern compiled, the listing's defaults filled (deadlineMs infinite when
 * omitted), the filters unchecked.
 */
type CheckedGrepSessionsQuery = {
  regex: RegExp;
  filters: SessionFilters;
  listSessions: boolean;
  limit: number;
  perSession: number;
  deadlineMs: number;
};

/**
 * The handle's store.grepSessions(query).
 *
 * Validate the arguments, then visit every retained session and entry the filters leave (visitRetainedSessions: one
 * read snapshot of truth/sessions.db, sessions newest first, entries in order), test each entry's text for a match of
 * no fewer than one character, count every matching entry, and keep and show the first ones until perSession and limit
 * are met, until deadlineMs is spent. An entry that is only counted is not shown: its count costs the test alone.
 *
 * Parameters: ctx comes from StoreHandle.run; query is SessionGrepQuery.
 * Returns SessionGrepResult. Time grows with the text of the entries in scope, and a regular expression that
 * backtracks without bound runs as long as JavaScript takes for it, deadlineMs or not, since the deadline is checked
 * only between entries.
 * Throws InvalidArgument for invalid arguments, a pattern that is no regular expression included, and for filters as
 * searchSessions does; NoSuchSession when parent or session names no single session; StoreTooNew, Busy or Corrupt for
 * truth/sessions.db.
 * Side effects: none; reads state only to find projectCwd's project. The session index is neither read nor written.
 */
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

/**
 * Validate grepSessions' own arguments and return them with defaults filled and the pattern compiled (checkPattern);
 * the filters are copied for visitRetainedSessions to check. Throws InvalidArgument for a non-plain object, extra
 * fields, a pattern or flag checkPattern refuses, a list that is neither entries nor sessions, and a count that is not
 * a safe integer of at least its minimum (deadlineMs included).
 */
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

/**
 * The line of an entry's text found matches as listed (showMatch). A tool call shows its arguments as their own
 * characters (shownCall), on one line, when regex matches that text too. Pure apart from regex.lastIndex.
 */
function shownMatch(regex: RegExp, entry: { role: string; text: string }, found: PlacedMatch): string {
  if (entry.role === "tool") {
    const call = shownCall(entry.text);
    const line = call.replace(/\s+/gu, " ");
    const there = call === entry.text ? null : firstMatch(regex, line);
    if (there !== null) return showMatch(line, there).text;
  }
  return showMatch(entry.text, found).text;
}

/**
 * The first match of regex in text of at least one character (nextMatch), or null when there is none. regex is
 * checkPattern's and is used from its start. Pure apart from regex.lastIndex.
 */
function firstMatch(regex: RegExp, text: string): PlacedMatch | null {
  regex.lastIndex = 0;
  return nextMatch(regex, text);
}
