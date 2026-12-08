// The session tools on an open handle (session_search, session_read and session_grep) and their answers. Session
// tools are not project-scoped: the call's working directory narrows the sessions only when project: true asks for it.
// session_search's defaults are this layer's (dialogue entries of main sessions), not core's or the CLI's, and a note
// names the argument that lifts a default which left entries out. session_read fits its whole serialized answer to
// max_bytes (by default SESSION_READ_TOOL_BYTES, smaller than core's) by shortening a cwd that takes more than a quarter
// of it, dropping whole units farthest from where the read is centred, never the centre's own, then cutting the texts
// of that unit, and leaving out its emptied tool outputs from the end, all but the first, when their fields alone are
// too many, and last shortening the cwd and title further (shapeRead, fitUnit, clipJson).
import {
  AGENTS_ENV,
  GREP_DEFAULT_LIMIT,
  HARNESS_NAMES,
  HARNESSES,
  type Harness,
  isoTime,
  type SessionGrepResult,
  type SessionHit,
  type SessionReadResult,
  type SessionSearchQuery,
  type SessionSummary,
  type Store,
} from "@agent-whisker/core";
import { boundedCount, ignoredNote, movedNote, nativeGrep, raisedNote, takenLimit } from "./arguments.ts";
import { SESSION_READ_TOOL_BYTES } from "./definitions.ts";
import {
  documentsLine,
  type LibraryDocuments,
  libraryDocuments,
  NAMED_DOCUMENTS,
  namedPaths,
} from "./document-sessions.ts";
import { GREP_DEADLINE_MS, grepCutNote, stoppedNote } from "./grep.ts";
import { libraryLine } from "./other-store.ts";
import { noticeOf, type ShownItem, shapeItem } from "./session-entries.ts";
import { counted, joinNotes, listed, noteField } from "./text.ts";

/**
 * Extra session_search hint when core has no usable index (none built, one of another tokenizer revision, or no
 * completed sync): who builds it. Whether the service runs is not looked up, so the hint promises no time.
 */
const NO_SESSION_INDEX_HINT =
  "No usable session index yet; the agent-whisker background service builds it while it runs (or run: agent-whisker sessions sync).";

/**
 * Execute session_search/session_read after schema type/range checks. Core validates date syntax
 * and IDs (InvalidArgument/NoSuchSession become isError). Times are ISO 8601 UTC. session_search without role
 * searches user and assistant entries (role "all": every kind), and without subagents leaves subagent sessions out
 * unless parent is given; core and the CLI keep their own defaults (every kind, subagents included). file and
 * except_session, in no schema (UNLISTED), are core's file and exceptSession: a listing or a search keeps to the
 * sessions naming that file at a path boundary, and leaves out that session. Search with queries returns `{ synced,
 * note?, sessions, hits: [{ session, time, who, origin?, child?, error?, at, text, matched?, chars?,
 * earlier_summaries? }], more?, library_search? }` with excerpts, sessions stating each hit's session once with its
 * span and the
 * entries of it the search read beyond its hits (sessionsOf), then the sessions core found by their title alone
 * (titled, with titleMatch), and the hits in core's order; group: "session" gives groups in place of both, a titled
 * session as a group without hits. origin and child are core's (on a user entry no person typed: task-notification, a
 * notice whose text is what it reports, with child the subagent session it reports; agent-message, another agent's
 * message, its text the report; interrupt, an interrupt marker; role "user" leaves all three out; or origin "summary",
 * a program's own summary); who: "result" with error is a
 * kept tool result; matched, chars, more and the session's more say what the answer left out; library_search, what
 * that tool finds for the same queries in the library of cwd
 * (libraryLine), is left out when session or parent keeps the search to sessions the caller chose. note, after what
 * was ignored or moved, has one sentence on a miss (missNote), on entries holding every word that a default left out
 * (outsideNote, from core's counts asked with countOutside while a default applied), on CJK-only queries that matched
 * scattered characters, and on an index older than STALE_INDEX_MS by now, the host's clock (staleNote).
 * Without queries: `{ synced, sessions: [{ session, harness, cwd, title, first, last, entries, subagent?, recent? }],
 * next? }`, recent the start of a session's latest user request when its title does not begin with it; pass next as
 * after. synced is the last completed catch-up time, or null plus a note if unbuilt.
 * subagent appears only when true; parent only when uniquely resolved. session_search with session searches that one
 * session (core lifts the per-session cap) and, like parent, lifts the main-sessions default. Read returns
 * `{ session, harness, cwd, title, entries, bytes, from, to, items: [{ at?, who, origin?, child?, error?, time, text,
 * cut?, bytes?, reduced? }], truncated?, note?, next?, library_read? }`, where library_read is the library documents
 * among the files its items name (libraryDocuments, looked up last, then documentsLine), bytes the UTF-8 size of the
 * session's retained entry text (core reads it when asked with size), and an item's the size of its whole text when
 * the budget shortened it
 * (shapeItem). Tool results use who: result, after their own call without at, or with at when the result was kept
 * as an entry (with results, its whole text from the source, in its own place), and error: true when the source marks
 * them as failed; read with results, reduced: true marks a tool entry whose step its program has since reduced.
 * shapeRead keeps the whole serialized answer within max_bytes (default SESSION_READ_TOOL_BYTES, passed to core as its
 * budget, or the minimum core raised it to), the default and an explicit max_bytes alike: core gives the entry at names
 * and each tool output under it up to max_bytes each, and shapeRead cuts them further until the answer with its own
 * fields and JSON escapes fits, leaving out outputs it emptied from the end, all but the first, when they are too many
 * even so (a call with hundreds of outputs), before it cuts the entry at names, so ITEM_CUT_NOTE's call shows an item
 * whole only with room for the envelope (shapeRead). The session's cwd and title are cut, ending in …, only for an
 * answer over its budget: a cwd taking more than a quarter of it first, both further once nothing else is left to cut.
 * It adds note to a truncated answer; whole: true without max_bytes has no budget, so nothing is dropped or cut and the
 * answer has neither truncated nor next; beside max_bytes it reads forward within it, from from when given. A cut
 * answer around at still holds at.
 * tail reads the last entries; a cut tail keeps the end and has no next. Core reads by the first given of whole, from,
 * at and tail; the read is shaped around the locator it used, and the note first names what it ignored, raised or
 * moved (an at or from past the last entry).
 * session_search with project: true outside a registered project keeps the sessions recorded in cwd or below it, and
 * its note says so, as it names an after a search with queries ignored, an explicit role or group a listing ignored,
 * subagents: false beside parent (whose children are subagent sessions, so it lists them), max_results beside limit
 * and a limit moved to 1. session_read with outline: true shows each entry as core's one-line preview with its whole
 * size in bytes, and ignores results.
 */
export function runSessionTool(
  store: Store,
  name: "session_search" | "session_read",
  args: Record<string, unknown>,
  cwd: string,
  now: number,
  homeDir: string,
  off: readonly string[],
): unknown {
  if (name === "session_read") {
    const result = store.readSession({
      session: args.session as string,
      ...(args.at === undefined ? {} : { at: args.at as number }),
      ...(args.from === undefined ? {} : { from: args.from as number }),
      ...(args.tail === undefined ? {} : { tail: args.tail as number }),
      ...(args.before === undefined ? {} : { before: args.before as number }),
      ...(args.after === undefined ? {} : { after: args.after as number }),
      ...(args.role === undefined || args.role === "all" ? {} : { role: args.role as SessionSearchQuery["role"] }),
      ...(args.whole === undefined ? {} : { whole: args.whole as boolean }),
      size: true,
      ...(args.results === undefined ? {} : { results: args.results as boolean }),
      ...(args.outline === undefined ? {} : { outline: args.outline as boolean }),
      // This tool's default budget, not core's: an answer a client shows inline. whole: true without max_bytes has none.
      ...(args.max_bytes !== undefined
        ? { maxBytes: args.max_bytes as number }
        : args.whole === true
          ? {}
          : { maxBytes: SESSION_READ_TOOL_BYTES }),
    });
    // The locator core used: the one given that it did not ignore (whole: false names none; whole: true is always
    // used, and beside max_bytes it reads within that budget, from from when given).
    const used = (field: string) => args[field] !== undefined && !(result.ignored ?? []).includes(field);
    const whole = args.whole === true;
    const paged = whole && args.max_bytes !== undefined;
    const moved = used("from") ? "from" : "at";
    // The files the items name, then the call's last access to the store: which of them are library documents.
    const paths = result.items.map((item) => namedPaths(item.text, result.cwd, homeDir));
    const documents = libraryDocuments(store, paths, result.cwd, cwd, homeDir);
    return shapeRead(
      result,
      whole && !paged
        ? Number.POSITIVE_INFINITY
        : (result.raisedMaxBytes ?? (args.max_bytes as number | undefined) ?? SESSION_READ_TOOL_BYTES),
      {
        centre:
          whole || used("from")
            ? "first"
            : used("at")
              ? (result.movedTo ?? (args.at as number))
              : used("tail")
                ? "last"
                : 0,
        toolCalls: args.role === undefined || args.role === "all",
        role: args.role === undefined || args.role === "all" ? null : (args.role as RoleName),
        outline: args.outline === true,
        paged,
        paths,
        documents,
        adjusted: joinNotes(
          ignoredNote("session_read", result.ignored),
          raisedNote(args.max_bytes, result.raisedMaxBytes),
          movedNote(moved, args[moved], result.movedTo),
        ),
      },
    );
  }
  // Defaults of this layer, not of core or the CLI: dialogue entries (role: "all" lifts it) and, unless parent asks
  // for children or session names one, main sessions only. Most hits were tool calls and subagent sessions, and no
  // call ever narrowed them; a session named on purpose is searched whether or not it is a subagent's.
  // A listing has no entries to filter, so core gets no role there; an explicit role, all included, is named instead.
  const role = (args.role ?? "dialogue") as NonNullable<SessionSearchQuery["role"]> | "all";
  const listing = ((args.queries as string[] | undefined) ?? []).length === 0;
  const mainOnly = args.subagents === undefined && args.parent === undefined && args.session === undefined;
  const asked = takenLimit(name, args);
  // A parent's children are subagent sessions, so subagents: false beside parent would leave nothing: it is ignored.
  const children = args.parent !== undefined;
  const found = store.searchSessions({
    ...(args.parent === undefined ? {} : { parent: args.parent as string }),
    ...(args.session === undefined ? {} : { session: args.session as string }),
    ...(args.queries === undefined ? {} : { queries: args.queries as string[] }),
    ...(args.harness === undefined ? {} : { harness: args.harness as Harness }),
    ...(args.cwd === undefined ? {} : { cwd: args.cwd as string }),
    ...(args.since === undefined ? {} : { since: args.since as string }),
    ...(args.until === undefined ? {} : { until: args.until as string }),
    ...(args.after === undefined ? {} : { after: args.after as string }),
    ...(role === "all" || listing ? {} : { role }),
    subagents: children || ((args.subagents as boolean | undefined) ?? !mainOnly),
    ...(args.group === "session" ? { group: "session" } : {}),
    ...(args.project === true ? { projectCwd: cwd } : {}),
    ...(asked.limit === undefined ? {} : { limit: asked.limit }),
    // Unlisted: the file a session must name at a path boundary, and a session left out (the prompt pointer's call).
    ...(args.file === undefined ? {} : { file: args.file as string }),
    ...(args.except_session === undefined ? {} : { exceptSession: args.except_session as string }),
    // What a default left out is worth a count; what the caller chose to leave out is not.
    ...(!listing && (args.role === undefined || mainOnly) ? { countOutside: true } : {}),
  });
  // The call's last access to the store, as in library_search.
  const line =
    listing || args.session !== undefined || args.parent !== undefined
      ? {}
      : { library_search: libraryLine(store, args.queries as string[], cwd) };
  const synced = found.syncedMs === null ? null : isoTime(found.syncedMs);
  const searched = found.mode === "sessions" ? null : found;
  const empty = searched !== null && (searched.mode === "hits" ? searched.hits : searched.groups).length === 0;
  // Only what a default left out is named, by the argument that lifts that default.
  const outside = {
    tools: args.role === undefined ? (searched?.outside?.otherRoles ?? 0) : 0,
    subagents: mainOnly ? (searched?.outside?.subagents ?? 0) : 0,
    both: args.role === undefined && mainOnly ? (searched?.outside?.both ?? 0) : 0,
  };
  const note = noteField(
    joinNotes(
      ignoredNote(
        "session_search",
        [
          ...(found.ignored ?? []),
          ...(listing && args.role !== undefined ? ["role"] : []),
          ...(listing && args.group !== undefined ? ["group"] : []),
          ...(children && args.subagents === false ? ["subagents"] : []),
          ...asked.ignored,
        ],
        asked.because,
      ),
      asked.moved,
      found.noProject ? noProjectNote(cwd) : null,
      found.off !== undefined
        ? offNote(found.off)
        : found.syncedMs === null
          ? NO_SESSION_INDEX_HINT
          : searched === null
            ? null
            : empty
              ? missNote(args, outside, off)
              : outsideNote(outside),
      searched?.weakCjk === undefined
        ? null
        : `queries [${searched.weakCjk.join(", ")}] matched few of their CJK words in these hits; if the sessions are mostly in another language, add keyword queries in that language.`,
      found.syncedMs === null ? null : staleNote(now - found.syncedMs),
    ),
  );
  if (found.mode === "sessions") {
    return {
      synced,
      ...note,
      ...(found.next === undefined ? {} : { next: found.next }),
      sessions: shortTitles(found.sessions).map(listedOf),
    };
  }
  const more = found.more === undefined ? {} : { more: found.more };
  // Sessions found by their title alone come after those of the hits, marked, with no hit of their own.
  const titled = (found.titled ?? []).map(listedOf);
  if (found.mode === "groups") {
    return {
      synced,
      ...note,
      groups: shortTitles([
        ...found.groups.map(({ hits, subagent, firstMs, lastMs, entries, ...session }) => ({
          ...session,
          ...spanOf({ firstMs, lastMs, entries }),
          ...(subagent ? { subagent: true } : {}),
          ...cappedOf(found.capped, session.session),
          hits: hits.map(shapeHit),
        })),
        ...titled.map((session) => ({ ...session, hits: [] })),
      ]),
      ...more,
      ...line,
    };
  }
  return {
    synced,
    ...note,
    sessions: shortTitles([...sessionsOf(found.hits, found.capped), ...titled]),
    hits: found.hits.map((hit) => ({ session: hit.session, ...shapeHit(hit) })),
    ...more,
    ...line,
  };
}

/** The sentence of a session tool whose project: true matched no registered project at cwd (core's noProject). */
function noProjectNote(cwd: string): string {
  return `No registered project matches ${cwd}; searched the sessions recorded in it or below it.`;
}

/** The sentence of a session tool whose harness names a program that is off (core's off). */
function offNote(harness: Harness): string {
  return `${HARNESS_NAMES[harness]} is off for agent-whisker on this machine (${AGENTS_ENV}), so its sessions are not searched.`;
}

/**
 * session_grep's sentence when it searched no session and no filter narrowed it: no session of the agent programs
 * this server works with is retained. Who collects them, as NO_SESSION_INDEX_HINT says who builds the index.
 */
const NO_SESSIONS_HINT =
  "No session has been collected on this machine yet; the agent-whisker background service collects them while it runs (or run: agent-whisker sessions sync).";

/**
 * Execute session_grep after schema checks: core's grepSessions with this tool's arguments, which keep core's defaults
 * (every role, subagent sessions included; role "all" is no role), project: true as the server's directory, and
 * subagents: false beside parent ignored, as session_search ignores it. Returns `{ searched, searched_sessions,
 * matched, entries, returned?, note?, sessions }`, core's counts and the sessions listed, each as `{ session, harness,
 * cwd, title, time, entries, subagent?, matches? }` (time of its last entry, entries its count of matching entries,
 * subagent only when true, as session_search marks one, title as shortTitles shows it) with its matches as `{ at, who,
 * origin?, time, text }`, at being what session_read takes; a listing of sessions has neither returned nor matches. Core gets deadlineMs GREP_DEADLINE_MS. The names of coding agents' own search tool are read
 * as nativeGrep and takenLimit say; -C, -A and -B are ignored. note names what was ignored or moved (per_session is
 * ignored in a listing of sessions), a search that stopped at its deadline (stoppedNote), a cut listing (grepCutNote), a
 * project: true no registered project matched, a harness that is off, and NO_SESSIONS_HINT when no session was
 * searched and no filter narrowed the search.
 */
export function runSessionGrep(store: Store, args: Record<string, unknown>, cwd: string): unknown {
  const asked = takenLimit("session_grep", args);
  const native = nativeGrep("session_grep", args);
  const listSessions = native.listing;
  // A listing of sessions has no entries to bound: per_session is ignored there, and said so. An entry is listed by
  // its matching line alone, so the context names of coding agents' own search tool are ignored, and said so.
  const unused = [
    ...(listSessions && args.per_session !== undefined ? ["per_session"] : []),
    ...["-C", "-A", "-B"].filter((field) => args[field] !== undefined),
  ];
  const perSession = boundedCount(
    "session_grep",
    "per_session",
    (listSessions ? undefined : args.per_session) as number | undefined,
  );
  const role = args.role as NonNullable<SessionSearchQuery["role"]> | "all" | undefined;
  const children = args.parent !== undefined;
  const narrowed =
    ["session", "parent", "harness", "cwd", "since", "until"].some((field) => args[field] !== undefined) ||
    args.project === true ||
    (role !== undefined && role !== "all") ||
    args.subagents === false;
  const found: SessionGrepResult = store.grepSessions({
    pattern: args.pattern as string,
    ...(args.fixed === undefined ? {} : { fixed: args.fixed as boolean }),
    ...(native.ignoreCase === undefined ? {} : { ignoreCase: native.ignoreCase }),
    ...(args.word === undefined ? {} : { word: args.word as boolean }),
    ...(args.session === undefined ? {} : { session: args.session as string }),
    ...(args.parent === undefined ? {} : { parent: args.parent as string }),
    ...(args.harness === undefined ? {} : { harness: args.harness as Harness }),
    ...(args.cwd === undefined ? {} : { cwd: args.cwd as string }),
    ...(args.project === true ? { projectCwd: cwd } : {}),
    ...(args.since === undefined ? {} : { since: args.since as string }),
    ...(args.until === undefined ? {} : { until: args.until as string }),
    ...(role === undefined || role === "all" ? {} : { role }),
    ...(args.subagents === undefined || children ? {} : { subagents: args.subagents as boolean }),
    ...(listSessions ? { list: "sessions" as const } : {}),
    ...(asked.limit === undefined ? {} : { limit: asked.limit }),
    ...(perSession.value === undefined ? {} : { perSession: perSession.value }),
    deadlineMs: GREP_DEADLINE_MS,
  });
  const note = joinNotes(
    ignoredNote(
      "session_grep",
      [...(children && args.subagents === false ? ["subagents"] : []), ...unused, ...asked.ignored, ...native.ignored],
      asked.because,
    ),
    asked.moved,
    perSession.moved,
    found.stopped ? stoppedNote("entries", "session, harness, cwd, project, since, until or role") : null,
    grepCutNote(
      listSessions ? found.sessions.length : found.returned,
      listSessions ? found.matched : found.entries,
      listSessions ? "sessions" : "entries",
      asked.limit ?? GREP_DEFAULT_LIMIT,
      perSession.value === undefined ? null : `${perSession.value} a session: raise per_session`,
      "session, harness, cwd, project, since, until or role",
    ),
    found.noProject ? noProjectNote(cwd) : null,
    found.off === undefined ? null : offNote(found.off),
    found.searchedSessions === 0 && !narrowed ? NO_SESSIONS_HINT : null,
  );
  return {
    searched: found.searched,
    searched_sessions: found.searchedSessions,
    matched: found.matched,
    entries: found.entries,
    ...(listSessions ? {} : { returned: found.returned }),
    ...noteField(note),
    sessions: shortTitles(found.sessions).map((s) => ({
      session: s.session,
      harness: s.harness,
      cwd: s.cwd,
      title: s.title,
      time: isoTime(s.lastMs),
      entries: s.entries,
      ...(s.subagent ? { subagent: true } : {}),
      ...(listSessions
        ? {}
        : {
            matches: s.matches.map((match) => ({
              at: match.at,
              who: match.role,
              ...(match.origin === undefined ? {} : { origin: match.origin }),
              time: isoTime(match.timeMs),
              text: match.text,
            })),
          }),
    })),
  };
}

/** A session as a listing shows it: its title and the other fields of its kind of listing. */
type Listed = { title: string } & Record<string, unknown>;

/** The characters a listed title keeps at most, its ellipses included. */
const LISTED_TITLE_CHARS = 100;

/** The fewest characters two listed titles begin with alike for shortTitles to leave that start out. */
const SHARED_TITLE_START = 60;

/**
 * The sessions of a listing with their titles as it shows them. A title that begins with the same SHARED_TITLE_START
 * characters or more as another listed title shows `…` in place of that start, up to the last space within it, so
 * that what tells the titles apart comes first; a title that is no more than that start keeps it. Each title is then
 * cut to LISTED_TITLE_CHARS characters, ending in `…`. Pure.
 */
function shortTitles<T extends { title: string }>(sessions: readonly T[]): T[] {
  const order = sessions.map((_, index) => index).sort((a, b) => compareText(sessions, a, b));
  const shared = new Array<number>(sessions.length).fill(0);
  for (let place = 1; place < order.length; place++) {
    const a = order[place - 1] as number;
    const b = order[place] as number;
    const length = sharedStart(sessions[a]?.title ?? "", sessions[b]?.title ?? "");
    shared[a] = Math.max(shared[a] ?? 0, length);
    shared[b] = Math.max(shared[b] ?? 0, length);
  }
  return sessions.map((session, index) => {
    const start = shared[index] ?? 0;
    const space = session.title.lastIndexOf(" ", start);
    const rest = start < SHARED_TITLE_START ? "" : session.title.slice(space > 0 ? space + 1 : start).trim();
    const points = Array.from(rest === "" ? session.title : `…${rest}`);
    const title =
      points.length <= LISTED_TITLE_CHARS ? points.join("") : `${points.slice(0, LISTED_TITLE_CHARS - 1).join("")}…`;
    return title === session.title ? session : { ...session, title };
  });
}

/** The listed titles of a and b in UTF-16 order. Pure. */
function compareText(sessions: readonly { title: string }[], a: number, b: number): number {
  const x = sessions[a]?.title ?? "";
  const y = sessions[b]?.title ?? "";
  return x < y ? -1 : x > y ? 1 : 0;
}

/** How many UTF-16 units a and b begin with alike, never half a surrogate pair. Pure. */
function sharedStart(a: string, b: string): number {
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const last = a.charCodeAt(at - 1);
  return last >= 0xd800 && last <= 0xdbff ? at - 1 : at;
}

/**
 * A listed session as answers give it: `{ session, harness, cwd, title, titleMatch?, first, last, entries, subagent?,
 * parent?, sourceGone?, recent? }`, titleMatch on a session a search found by its title alone, recent core's (a
 * listing's only). Pure.
 */
function listedOf(s: SessionSummary): Listed {
  return {
    session: s.session,
    harness: s.harness,
    cwd: s.cwd,
    title: s.title,
    ...(s.titleMatch ? { titleMatch: true } : {}),
    ...spanOf(s),
    ...(s.subagent ? { subagent: true } : {}),
    ...(s.parent === undefined ? {} : { parent: s.parent }),
    ...(s.sourceGone ? { sourceGone: true } : {}),
    ...(s.recent === undefined ? {} : { recent: s.recent }),
  };
}

/** `{ first, last, entries }` of a session, as a listing gives them: its first and last entry time and its size. Pure. */
function spanOf(s: { firstMs: number; lastMs: number; entries: number }) {
  return { first: isoTime(s.firstMs), last: isoTime(s.lastMs), entries: s.entries };
}

/** `{ more }`: how many more of this session's entries the search read than it shows (core's capped), when any. Pure. */
function cappedOf(capped: Record<string, number> | undefined, session: string): { more?: number } {
  const more = capped?.[session];
  return more === undefined ? {} : { more };
}

/**
 * The sessions of these hits, each once, in the order of its first hit: `{ session, harness, cwd, title, first, last,
 * entries, subagent?, parent?, sourceGone?, more? }`, a listed session's fields, and more, how many more of its entries
 * the search read than it shows (core's capped). A hit names its session by that id, the one session_read takes, so a
 * caller opens a hit without looking it up here. Pure.
 */
function sessionsOf(hits: readonly SessionHit[], capped: Record<string, number> | undefined): Listed[] {
  const seen = new Map<string, Listed>();
  for (const hit of hits) {
    if (seen.has(hit.session)) continue;
    seen.set(hit.session, {
      session: hit.session,
      harness: hit.harness,
      cwd: hit.cwd,
      title: hit.title,
      ...spanOf(hit),
      ...(hit.subagent ? { subagent: true } : {}),
      ...(hit.parent === undefined ? {} : { parent: hit.parent }),
      ...(hit.sourceGone ? { sourceGone: true } : {}),
      ...cappedOf(capped, hit.session),
    });
  }
  return [...seen.values()];
}

/**
 * Shape one hit's entry fields as { time, who, origin?, child?, error?, at, text, matched?, chars?,
 * earlier_summaries? }: who is core's role (result for a kept tool result), origin and child are core's (a task
 * notification, or a program's summary), error marks a kept failed result, matched (the query words a partial hit
 * holds), chars (the entry's length when text is an excerpt of it) and earlier_summaries (on a session's one summary,
 * how many earlier ones matched and were left out) present only when core gave them.
 */
function shapeHit(
  hit: Pick<
    SessionHit,
    "timeMs" | "role" | "origin" | "child" | "error" | "at" | "excerpt" | "matched" | "chars" | "earlierSummaries"
  >,
) {
  return {
    time: isoTime(hit.timeMs),
    who: hit.role,
    ...noticeOf(hit),
    ...(hit.error ? { error: true as const } : {}),
    at: hit.at,
    text: hit.excerpt,
    ...(hit.matched === undefined ? {} : { matched: hit.matched }),
    ...(hit.chars === undefined ? {} : { chars: hit.chars }),
    ...(hit.earlierSummaries === undefined ? {} : { earlier_summaries: hit.earlierSummaries }),
  };
}

/**
 * The one sentence on a session_search with queries that found no hit: which kinds of entry of which sessions of
 * which agents were searched, within which filters;
 * that of tool output at most failures and web lookups are kept (which, and since when, differs by agent and by when a
 * session was collected), and a miss proves nothing; and every argument that widens the search, with the counts of
 * entries holding every word that a default left out (outside; tool entries are calls and kept results; both, the tool
 * entries of subagent sessions, which only both arguments add), so the caller can tell whether widening is worth a
 * call. The agents come from core's source table (HARNESS_NAMES), those off (the agent list) left out. Pure.
 */
function missNote(
  args: Record<string, unknown>,
  outside: { tools: number; subagents: number; both: number },
  off: readonly string[],
): string {
  const role = args.role as string | undefined;
  const kinds =
    role === undefined || role === "dialogue"
      ? "user or assistant entry"
      : role === "all"
        ? "entry"
        : role === "tool"
          ? "tool entry"
          : `${role} entry`;
  const names = HARNESSES.filter((id) => (args.harness === undefined || args.harness === id) && !off.includes(id)).map(
    (id) => HARNESS_NAMES[id],
  );
  const programs = listed(names, "or");
  const included = args.session === undefined && args.parent === undefined && args.subagents === true;
  const scope =
    args.session !== undefined
      ? args.parent === undefined
        ? "that session"
        : "that session among the subagent sessions of that parent"
      : args.parent !== undefined
        ? "the subagent sessions of that parent"
        : included
          ? `any ${programs} session, main or subagent`
          : `a main ${programs} session`;
  const filtered = ["cwd", "project", "since", "until"].some((field) => args[field] !== undefined);
  const subject = `No ${kinds} of ${scope}${filtered ? `${included ? "," : ""} within the filters given` : ""}${included ? "," : ""}`;
  const holds = (n: number) => `${n === 1 ? "holds" : "hold"} every word of a query`;
  const other =
    role === undefined || role === "dialogue"
      ? "tool entries"
      : role === "tool"
        ? "user and assistant entries"
        : role === "user"
          ? "assistant entries, tool entries and notices"
          : "user and tool entries";
  const ways = [
    "other word forms (whole words match, without stemming)",
    ...(role === "all"
      ? []
      : [
          `role: "all" (${outside.tools > 0 ? `${counted(outside.tools, "tool entry", "tool entries")} ${holds(outside.tools)}` : other})`,
        ]),
    ...(args.session !== undefined || args.parent !== undefined || args.subagents === true
      ? []
      : [
          `subagents: true (${
            outside.subagents > 0
              ? `${counted(outside.subagents, "subagent-session entry", "subagent-session entries")} ${holds(outside.subagents)}`
              : "subagent sessions"
          })`,
        ]),
    ...(outside.both > 0
      ? [
          `role: "all" with subagents: true (${counted(outside.both, "tool entry of a subagent session", "tool entries of subagent sessions")} ${holds(outside.both)})`,
        ]
      : []),
  ];
  return `${subject} holds any of these words; of tool output at most failures and web lookups are kept, and a miss does not prove absence: widen with ${listed(ways, "or")}.`;
}

/**
 * The sentence on a session_search with hits whose defaults left out entries holding every word of a query (outside,
 * counted by core only while the hits do not already fill limit with such entries), each count with the arguments
 * that add it; null when they left none out. Pure.
 */
function outsideNote(outside: { tools: number; subagents: number; both: number }): string | null {
  const parts = [
    ...(outside.tools > 0 ? [`${counted(outside.tools, "tool entry", "tool entries")} (role: "all")`] : []),
    ...(outside.subagents > 0
      ? [`${counted(outside.subagents, "subagent-session entry", "subagent-session entries")} (subagents: true)`]
      : []),
    ...(outside.both > 0
      ? [
          `${counted(outside.both, "tool entry of a subagent session", "tool entries of subagent sessions")} (role: "all" with subagents: true)`,
        ]
      : []),
  ];
  if (parts.length === 0) return null;
  const single = outside.tools + outside.subagents + outside.both === 1;
  return `Outside this search, ${listed(parts, "and")} ${single ? "holds" : "hold"} every word of a query.`;
}

/**
 * Age of the session index at which an answer says so: five minutes. The background service catches the index up in
 * every round, at least once a minute while it runs (packages/service, DEFAULT_IDLE_MS) and sooner when a client
 * nudges it, so an index five rounds behind means the service is not running or its rounds fail.
 */
const STALE_INDEX_MS = 5 * 60_000;

/**
 * The sentence saying the session index is old enough to miss what the sessions recorded since, with the age of its
 * last completed catch-up in whole minutes, hours or days; null below STALE_INDEX_MS, including an index synced after
 * the host's clock. It says may: a read refreshes the session it reads in the index, without a catch-up. Pure.
 */
function staleNote(ageMs: number): string | null {
  if (!(ageMs >= STALE_INDEX_MS)) return null;
  const minutes = Math.floor(ageMs / 60_000);
  const age =
    minutes < 120
      ? `${minutes} minutes`
      : minutes < 48 * 60
        ? `${Math.floor(minutes / 60)} hours`
        : `${Math.floor(minutes / 1440)} days`;
  return `The session index was last caught up ${age} ago, so entries written since then may be missing from this answer; the background service renews it about every minute while it runs.`;
}

/**
 * Notes on a session_read answer the byte budget cut, saying how to get the rest: entries left out after to come by
 * reading on from next, entries left out before from (around at, or the earliest of a tail) by raising max_bytes, and
 * the rest of a whole: true beside max_bytes also by leaving out max_bytes. A note is data in the answer rather than
 * tool-description text, so it costs context only when a cut happens. The dialogue hint is added only while tool calls
 * can be in the answer (role omitted or all): a long session's tool calls are what usually fill the budget.
 * ITEM_CUT_NOTE comes on an answer with an item the budget shortened (cut: true, with bytes): it names the one call
 * that shows such an item whole, since the share a neighbour gets would need a far larger max_bytes; max_bytes bounds
 * the whole serialized answer, so that call needs max_bytes above the item's bytes by the answer's other fields and
 * the JSON escapes of its text, or whole: true without max_bytes. RETAINED_CUT_NOTE
 * comes on one with a user or assistant item cut when its session was kept that core could not read whole from its
 * source (cut: "retained"), so that the caller does not look for the rest in the session file; a tool call so cut is
 * left to results. REDUCED_NOTE comes on an answer with an item marked reduced: it says that neither another read nor
 * the source file holds more.
 */
const READ_CUT_NOTE = "The byte budget cut this answer: pass next as from to read on, or raise max_bytes.";
const WHOLE_CUT_NOTE =
  "The whole session did not fit in max_bytes: pass next as from to read on, or leave out max_bytes to get all of it in one answer.";
const ITEM_CUT_NOTE =
  "Items with cut: true are shortened: at with max_bytes above an item's bytes (with room for the JSON envelope, or whole: true) shows it whole (a tool output: at its call, with results).";
/** OUTLINE_CUT_NOTE takes ITEM_CUT_NOTE's place in an outline, whose every item has bytes, its entry's whole size. */
const OUTLINE_CUT_NOTE = "Previews with cut: true are shortened: read at without outline to show an entry whole.";
const RETAINED_CUT_NOTE =
  'Messages with cut: "retained" were cut when the session was kept; no read can show more of them now.';
/**
 * OUTLINE_RETAINED_NOTE takes RETAINED_CUT_NOTE's place in an outline: there a read without outline still shows more
 * of such a message than its preview, up to its retained size.
 */
const OUTLINE_RETAINED_NOTE =
  'Messages with cut: "retained" were cut when the session was kept: bytes is their retained size, all a read at without outline can show now.';
const REDUCED_NOTE =
  "Items with reduced: true belong to steps their program has since reduced: the source no longer holds their arguments or output, so what is shown is all there is.";
const BEFORE_CUT_NOTE = "The byte budget left out entries before from: raise max_bytes to get them.";
const AROUND_CUT_NOTE =
  "The byte budget left out entries before from and after to: raise max_bytes to get them, or pass next as from to read on.";
const TAIL_CUT_NOTE = "The byte budget left out the earliest entries of this tail: raise max_bytes to get them.";
const DIALOGUE_HINT = ' role: "dialogue" leaves out tool calls.';
/** The sentence of an answer core could not refresh (its notRefreshed). */
const NOT_REFRESHED_NOTE =
  "The session was not refreshed: another process was writing the retained sessions, so this is the retained copy; a later read includes the newest entries.";

/** The note on a read around an at that names a hidden entry (core's hiddenAt): after read.adjusted, before a cut note. */
const hiddenNote = (at: number) => `Entry ${at} is not shown (a harness marker); the nearest shown entries follow.`;

/** A session_read role other than all: the kinds of entry it keeps. */
type RoleName = "dialogue" | "user" | "assistant" | "tool";

/** What a role keeps, as one entry and as several. */
const ROLE_KINDS: Readonly<Record<RoleName, readonly [string, string]>> = {
  dialogue: ["user or assistant entry", "user or assistant entries"],
  user: ["user entry", "user entries"],
  assistant: ["assistant entry", "assistant entries"],
  tool: ["tool entry", "tool entries"],
};

/**
 * The note on a read with a role that reached the last entry of that role (no next) before the session's end: the
 * entries after the answer, from first to its last entry, hold none of it, so the caller does not read them with role:
 * "all" to make sure; null when the answer reached the last entry. Pure.
 */
function endNote(role: RoleName, first: number, entries: number): string | null {
  const last = entries - 1;
  if (first > last) return null;
  const [one, many] = ROLE_KINDS[role];
  return first === last ? `Entry ${first} is not a ${one}.` : `Entries ${first}..${last} hold no ${many}.`;
}

/**
 * Shape session_read for serialization within maxBytes, the budget also given to core (infinite for whole without
 * max_bytes). Core's budget counts shorter keys/timestamps; if this form is too large, remove whole units (an entry
 * and the tool results after it, as core keeps them) farthest from read.centre first, the later one on a tie, and
 * never the centre's: a unit before it sets from to the first entry kept, one after it sets next to its entry.
 * read.centre is the at of an at read, or the first or last unit for a forward read or a tail. next appears whenever
 * an entry follows the answer, also when the window ended before the session did. A truncated answer carries note
 * (READ_CUT_NOTE, or WHOLE_CUT_NOTE for read.paged, a whole: true beside max_bytes; BEFORE_CUT_NOTE, AROUND_CUT_NOTE
 * or TAIL_CUT_NOTE by the sides cut; plus DIALOGUE_HINT when read.toolCalls), after read.adjusted, the sentences on
 * ignored, raised or moved arguments, which every answer carries when given, after NOT_REFRESHED_NOTE when core could
 * not refresh the session (notRefreshed), and after hiddenNote when core gave hiddenAt; ITEM_CUT_NOTE (OUTLINE_CUT_NOTE
 * for read.outline) comes when an item shown is cut: true or fitUnit left out outputs of the centre's unit (even all
 * of them), RETAINED_CUT_NOTE (OUTLINE_RETAINED_NOTE for read.outline)
 * when a message shown is cut: "retained",
 * and REDUCED_NOTE when one is reduced: true; endNote when read.role is given, the answer has no next and its last
 * entry is not the session's. The answer ends with library_read, the library documents
 * among the files the items it holds name (documentsLine of read.paths, the files of result.items by position, and
 * read.documents), whose sentence comes in note after those. Once only the centre's unit is left and the answer is
 * still larger, the line's documents go from its end. Around an explicit at, core clips that entry, and each tool
 * output under it, at maxBytes each rather than to a share (clipSourced), so they and the JSON escapes of their text
 * can take an answer to twice maxBytes or more; for every finite maxBytes, the default and an explicit max_bytes alike,
 * that unit's texts are then cut, its outputs first, and its emptied outputs but the first left out from its end before
 * its entry's text is cut (fitUnit), so the answer never exceeds maxBytes unless its envelope alone does. An item
 * is so shown whole only when maxBytes leaves room for the answer's other fields beside its escaped text, as
 * ITEM_CUT_NOTE says. The session's cwd and title are cut only for a finite maxBytes the answer is over (clipJson,
 * ending in …): first, before any unit goes, a cwd larger as JSON than a quarter of maxBytes (and 256 bytes) is cut
 * to that, so that a deep directory leaves the entries room; then, once the unit's texts are cut and the answer is
 * still over, the cwd and after it the title by what it is over, until it fits or both are empty. Its envelope is
 * then only what no cut shortens: the session id, the notes and the other fixed fields. The loops are bounded by the
 * unit count, NAMED_DOCUMENTS, the unit's outputs, fitUnit's halvings, clipJson's searches and the two fields.
 */
function shapeRead(
  result: SessionReadResult,
  maxBytes: number,
  read: {
    centre: number | "first" | "last";
    toolCalls: boolean;
    role: RoleName | null;
    outline: boolean;
    paged: boolean;
    adjusted: string | undefined;
    paths: readonly (readonly string[])[];
    documents: LibraryDocuments;
  },
): unknown {
  const units: ShownItem[][] = [];
  const pathsOf = new Map<ShownItem, readonly string[]>();
  result.items.forEach((entry, position) => {
    const item = shapeItem(entry);
    pathsOf.set(item, read.paths[position] ?? []);
    const unit = units.at(-1);
    if (item.at === undefined && unit !== undefined) unit.push(item);
    else units.push([item]);
  });
  const centre = read.centre;
  const index = typeof centre === "number" ? units.findIndex(([entry]) => (entry?.at ?? -1) >= centre) : -1;
  const middle = centre === "first" ? 0 : index === -1 ? units.length - 1 : index;
  let first = 0;
  let last = units.length - 1;
  let { before, after } = result.leftOut;
  let from = result.from;
  let next = result.next;
  /** Documents the library_read line lists; fewer once only the centre's unit is left and the answer is too large. */
  let listed = NAMED_DOCUMENTS;
  /** True once fitUnit left out tool outputs of the centre's unit: the answer then says it was cut, as for a cut item. */
  let droppedOutputs = false;
  /** The session's cwd and title as the answer shows them: clipJson cuts them only when the answer is over maxBytes. */
  let cwd = result.cwd;
  let title = result.title;
  const build = () => {
    const items = units.slice(first, last + 1).flat();
    const onward = read.paged ? WHOLE_CUT_NOTE : READ_CUT_NOTE;
    const cut =
      centre === "last" ? TAIL_CUT_NOTE : before && after ? AROUND_CUT_NOTE : before ? BEFORE_CUT_NOTE : onward;
    const library = documentsLine(items, pathsOf, read.documents, listed);
    return {
      session: result.session,
      harness: result.harness,
      cwd,
      title,
      entries: result.entries,
      bytes: result.bytes,
      from,
      to: Math.min(result.to, lastAt(items) ?? result.to),
      ...(result.subagent ? { subagent: true } : {}),
      ...(result.parent === undefined ? {} : { parent: result.parent }),
      ...(result.sourceGone ? { sourceGone: true } : {}),
      ...(result.resultsUnavailable === undefined ? {} : { resultsUnavailable: result.resultsUnavailable }),
      items,
      ...(before || after ? { truncated: true } : {}),
      ...noteField(
        joinNotes(
          read.adjusted,
          result.notRefreshed ? NOT_REFRESHED_NOTE : null,
          result.hiddenAt === undefined ? null : hiddenNote(result.hiddenAt),
          before || after ? `${cut}${read.toolCalls ? DIALOGUE_HINT : ""}` : null,
          droppedOutputs || items.some((item) => item.cut === true)
            ? read.outline
              ? OUTLINE_CUT_NOTE
              : ITEM_CUT_NOTE
            : null,
          items.some((item) => item.cut === "retained" && (item.who === "user" || item.who === "assistant"))
            ? read.outline
              ? OUTLINE_RETAINED_NOTE
              : RETAINED_CUT_NOTE
            : null,
          items.some((item) => item.reduced === true) ? REDUCED_NOTE : null,
          read.role === null || next !== null
            ? null
            : endNote(read.role, (lastAt(items) ?? from - 1) + 1, result.entries),
          library.note,
        ),
      ),
      ...(next === null ? {} : { next }),
      ...(library.line === undefined ? {} : { library_read: library.line }),
    };
  };
  let shaped = build();
  // A cwd that takes more than a quarter of the budget goes down to that before any entry goes for it.
  const cwdCap = Math.max(256, Math.floor(maxBytes / 4));
  if (Number.isFinite(maxBytes) && jsonBytes(cwd) > cwdCap && jsonBytes(shaped) > maxBytes) {
    cwd = clipJson(cwd, cwdCap);
    shaped = build();
  }
  // Precompute serialized item bytes per unit so large windows trim in O(U) before exact envelope fitting.
  const unitBytes = units.map((unit) => Math.max(0, Buffer.byteLength(JSON.stringify(unit)) - 2));
  let itemsBytes = unitBytes.reduce((sum, n) => sum + n, 0) + Math.max(0, last - first);
  const dropOne = () => {
    if (middle - first > last - middle) {
      itemsBytes -= (unitBytes[first] ?? 0) + (last > first ? 1 : 0);
      first++;
      before = true;
      from = units[first]?.[0]?.at ?? from;
    } else {
      itemsBytes -= (unitBytes[last] ?? 0) + (last > first ? 1 : 0);
      next = units[last]?.[0]?.at ?? next;
      last--;
      after = true;
    }
  };
  let pretrimmed = false;
  while (last > first && itemsBytes > maxBytes) {
    dropOne();
    pretrimmed = true;
  }
  if (pretrimmed) shaped = build();
  while (last > first && jsonBytes(shaped) > maxBytes) {
    dropOne();
    shaped = build();
  }
  // Only the centre's unit is left: its documents go from the line's end, metadata that never takes an answer past
  // max_bytes, at most NAMED_DOCUMENTS rounds.
  while (listed > 0 && jsonBytes(shaped) > maxBytes) {
    listed = Math.max(0, Math.min(listed, shaped.library_read?.length ?? 0) - 1);
    shaped = build();
  }
  // Then the unit's own texts, under every finite budget: max_bytes bounds the whole serialized answer.
  if (Number.isFinite(maxBytes)) {
    shaped = fitUnit(units[first] ?? [], maxBytes, build, shaped, () => {
      droppedOutputs = true;
    });
    // Still over with the unit's texts cut: the cwd, then the title, shorter by what the answer is over.
    for (let over = jsonBytes(shaped) - maxBytes; over > 0; over = jsonBytes(shaped) - maxBytes) {
      if (cwd !== "") cwd = clipJson(cwd, jsonBytes(cwd) - over);
      else if (title !== "") title = clipJson(title, jsonBytes(title) - over);
      else break;
      shaped = build();
    }
  }
  return shaped;
}

/**
 * Cut the texts of unit, the one unit left, until build's answer serializes to at most maxBytes: its tool outputs
 * first, the one whose text takes the most bytes as JSON each time. Once they are all empty and the answer is still
 * over, the emptied outputs themselves go from the end of unit (dropOutputs is told), as many at once as the bytes over
 * take at the size of the last one, so a call with thousands of outputs needs few rounds, down to the first, which
 * stays to say the call has output and its size; then the entry's text, so the entry at names is never cut for outputs
 * the answer can leave out; and that first output only once the entry's text is empty too. Each cut takes at least
 * half of what the answer is over off the text's UTF-8 bytes, and at least one byte; a byte of text is at least one
 * byte of JSON (an escape takes two to six), so what is over halves each round and the rounds are logarithmic in the
 * text's size. A text is cut at a character boundary (clipUtf8); the first cut here marks it cut: true with bytes, the
 * UTF-8 size of the text core gave, unless core had marked it so. unit is the array build reads, so a dropped output
 * leaves the answer. Returns the answer built last; once no output is left and the entry's text is empty it is
 * returned as it is.
 */
function fitUnit<T>(unit: ShownItem[], maxBytes: number, build: () => T, shaped: T, dropOutputs: () => void): T {
  let answer = shaped;
  /** Leave out the last count outputs of unit, never its entry, and build the answer again. */
  const drop = (count: number) => {
    unit.splice(unit.length - count);
    dropOutputs();
    answer = build();
  };
  for (let over = jsonBytes(answer) - maxBytes; over > 0; over = jsonBytes(answer) - maxBytes) {
    const outputs = unit.slice(1).filter((item) => item.at === undefined && item.text !== "");
    if (outputs.length === 0 && unit.length > 2) {
      // Every output is empty: what is left of each is its fields. Drop as many from the end as the bytes over take
      // at the size of the last one (a comma each), at least one, keeping the entry and the first output.
      const size = jsonBytes(unit.at(-1)) + 1;
      drop(Math.max(1, Math.min(unit.length - 2, Math.ceil(over / Math.max(1, size)))));
      continue;
    }
    const entry = unit[0];
    const chosen =
      outputs.length > 0
        ? outputs.reduce((a, b) => (jsonBytes(b.text) > jsonBytes(a.text) ? b : a))
        : entry !== undefined && entry.text !== ""
          ? entry
          : undefined;
    if (chosen === undefined) {
      // The entry's text is empty too: the first output goes last, then nothing is left to cut.
      if (unit.length > 1) {
        drop(unit.length - 1);
        continue;
      }
      break;
    }
    const bytes = Buffer.byteLength(chosen.text, "utf8");
    if (chosen.cut !== true) {
      chosen.bytes ??= bytes;
      chosen.cut = true;
    }
    chosen.text = clipUtf8(chosen.text, Math.max(0, Math.min(bytes - 1, bytes - Math.ceil(over / 2))));
    answer = build();
  }
  return answer;
}

/** The UTF-8 size of value serialized as JSON. Pure. */
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/**
 * text as it fits in maxBytes serialized as JSON, quotes and escapes included: whole when it does, else its longest
 * start cut at a character boundary (clipUtf8) that fits followed by "…", or "" when no character fits beside the "…".
 * A start's JSON size only grows with its length, so a binary search over its UTF-8 length, at most maxBytes less the
 * quotes and the "…" (5 bytes), finds it in rounds logarithmic in maxBytes, whatever the text's escapes. Pure.
 */
function clipJson(text: string, maxBytes: number): string {
  if (jsonBytes(text) <= maxBytes) return text;
  let fits = "";
  let low = 1;
  let high = Math.min(Buffer.byteLength(text, "utf8") - 1, maxBytes - 5);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const cut = clipUtf8(text, middle);
    if (jsonBytes(`${cut}…`) <= maxBytes) {
      if (cut !== "") fits = `${cut}…`;
      low = middle + 1;
    } else high = middle - 1;
  }
  return fits;
}

/** The longest start of text of at most maxBytes UTF-8 bytes that ends between two characters. Pure. */
function clipUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  // Back to the first byte of a character: a continuation byte is 10xxxxxx.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/** Index of the last entry (not tool result), or null if absent. */
function lastAt(items: readonly { at?: number }[]): number | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const at = items[i]?.at;
    if (at !== undefined) return at;
  }
  return null;
}
