// Session tools are not project-scoped: the call's working directory narrows the sessions only when project: true
// asks for it. session_search's defaults are this layer's (dialogue entries of main sessions), not core's or the CLI's.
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

/** Whether the service runs is not looked up, so the hint promises no time. */
const NO_SESSION_INDEX_HINT =
  "No usable session index yet; the agent-whisker background service builds it while it runs (or run: agent-whisker sessions sync).";

/**
 * A hit names its session by the id session_read takes, so that a caller opens a hit without looking it up. The note
 * names, on a miss or when a default left entries out, the argument that lifts that default.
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
      // This tool's default budget, not core's: an answer a client shows inline.
      ...(args.max_bytes !== undefined
        ? { maxBytes: args.max_bytes as number }
        : args.whole === true
          ? {}
          : { maxBytes: SESSION_READ_TOOL_BYTES }),
    });
    // whole: true is always used, and beside max_bytes it reads within that budget, from from when given.
    const used = (field: string) => args[field] !== undefined && !(result.ignored ?? []).includes(field);
    const whole = args.whole === true;
    const paged = whole && args.max_bytes !== undefined;
    const moved = used("from") ? "from" : "at";
    // The call's last access to the store.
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
  // Most hits were tool calls and subagent sessions, and no call ever narrowed them; a session named on purpose is
  // searched whether or not it is a subagent's. A listing has no entries to filter, so core gets no role there.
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
    ...(args.file === undefined ? {} : { file: args.file as string }),
    ...(args.except_session === undefined ? {} : { exceptSession: args.except_session as string }),
    // What a default left out is worth a count; what the caller chose to leave out is not.
    ...(!listing && (args.role === undefined || mainOnly) ? { countOutside: true } : {}),
  });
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

function noProjectNote(cwd: string): string {
  return `No registered project matches ${cwd}; searched the sessions recorded in it or below it.`;
}

function offNote(harness: Harness): string {
  return `${HARNESS_NAMES[harness]} is off for agent-whisker on this machine (${AGENTS_ENV}), so its sessions are not searched.`;
}

const NO_SESSIONS_HINT =
  "No session has been collected on this machine yet; the agent-whisker background service collects them while it runs (or run: agent-whisker sessions sync).";

/** Keeps core's defaults (every role, subagent sessions included), unlike session_search. */
export function runSessionGrep(store: Store, args: Record<string, unknown>, cwd: string): unknown {
  const asked = takenLimit("session_grep", args);
  const native = nativeGrep("session_grep", args);
  const listSessions = native.listing;
  // An entry is listed by its matching line alone, so the native context names are ignored.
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

type Listed = { title: string } & Record<string, unknown>;

/** Ellipses included. */
const LISTED_TITLE_CHARS = 100;

const SHARED_TITLE_START = 60;

/**
 * A title that begins with the same SHARED_TITLE_START characters or more as another listed title shows `…` in place
 * of that start, so that what tells the titles apart comes first.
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

function compareText(sessions: readonly { title: string }[], a: number, b: number): number {
  const x = sessions[a]?.title ?? "";
  const y = sessions[b]?.title ?? "";
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Never half a surrogate pair. */
function sharedStart(a: string, b: string): number {
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const last = a.charCodeAt(at - 1);
  return last >= 0xd800 && last <= 0xdbff ? at - 1 : at;
}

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

function spanOf(s: { firstMs: number; lastMs: number; entries: number }) {
  return { first: isoTime(s.firstMs), last: isoTime(s.lastMs), entries: s.entries };
}

function cappedOf(capped: Record<string, number> | undefined, session: string): { more?: number } {
  const more = capped?.[session];
  return more === undefined ? {} : { more };
}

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
 * Of tool output at most failures and web lookups are kept, so a miss proves nothing; the counts of what a default left
 * out let the caller tell whether widening is worth a call.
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

/** core counts outside only while the hits do not already fill limit with such entries. */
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
 * The background service catches the index up at least once a minute while it runs, so an index five rounds behind
 * means the service is not running or its rounds fail.
 */
const STALE_INDEX_MS = 5 * 60_000;

/** It says may: a read refreshes the session it reads in the index, without a catch-up. */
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
 * A note is data in the answer rather than tool-description text, so it costs context only when a cut happens. The
 * dialogue hint is added only while tool calls can be in the answer: a long session's tool calls are what usually fill
 * the budget. ITEM_CUT_NOTE names the one call that shows a cut item whole, since the share a neighbour gets would
 * need a far larger max_bytes. RETAINED_CUT_NOTE keeps the caller from looking for the rest in the session file.
 */
const READ_CUT_NOTE = "The byte budget cut this answer: pass next as from to read on, or raise max_bytes.";
const WHOLE_CUT_NOTE =
  "The whole session did not fit in max_bytes: pass next as from to read on, or leave out max_bytes to get all of it in one answer.";
const ITEM_CUT_NOTE =
  "Items with cut: true are shortened: at with max_bytes above an item's bytes (with room for the JSON envelope, or whole: true) shows it whole (a tool output: at its call, with results).";
/** In an outline every item has bytes, its entry's whole size. */
const OUTLINE_CUT_NOTE = "Previews with cut: true are shortened: read at without outline to show an entry whole.";
const RETAINED_CUT_NOTE =
  'Messages with cut: "retained" were cut when the session was kept; no read can show more of them now.';
/** In an outline a read without outline still shows more of such a message, up to its retained size. */
const OUTLINE_RETAINED_NOTE =
  'Messages with cut: "retained" were cut when the session was kept: bytes is their retained size, all a read at without outline can show now.';
const REDUCED_NOTE =
  "Items with reduced: true belong to steps their program has since reduced: the source no longer holds their arguments or output, so what is shown is all there is.";
const BEFORE_CUT_NOTE = "The byte budget left out entries before from: raise max_bytes to get them.";
const AROUND_CUT_NOTE =
  "The byte budget left out entries before from and after to: raise max_bytes to get them, or pass next as from to read on.";
const TAIL_CUT_NOTE = "The byte budget left out the earliest entries of this tail: raise max_bytes to get them.";
const DIALOGUE_HINT = ' role: "dialogue" leaves out tool calls.';
const NOT_REFRESHED_NOTE =
  "The session was not refreshed: another process was writing the retained sessions, so this is the retained copy; a later read includes the newest entries.";

const hiddenNote = (at: number) => `Entry ${at} is not shown (a harness marker); the nearest shown entries follow.`;

type RoleName = "dialogue" | "user" | "assistant" | "tool";

const ROLE_KINDS: Readonly<Record<RoleName, readonly [string, string]>> = {
  dialogue: ["user or assistant entry", "user or assistant entries"],
  user: ["user entry", "user entries"],
  assistant: ["assistant entry", "assistant entries"],
  tool: ["tool entry", "tool entries"],
};

/** So that the caller does not read the remaining entries with role: "all" to make sure. */
function endNote(role: RoleName, first: number, entries: number): string | null {
  const last = entries - 1;
  if (first > last) return null;
  const [one, many] = ROLE_KINDS[role];
  return first === last ? `Entry ${first} is not a ${one}.` : `Entries ${first}..${last} hold no ${many}.`;
}

/**
 * Core's budget counts shorter keys and timestamps, so whole units go from the far side of read.centre first, never the
 * centre's own. Around an explicit at, core clips that entry and each tool output under it at maxBytes each rather
 * than to a share, so they and their JSON escapes can take an answer to twice maxBytes or more: that unit's texts are
 * then cut (fitUnit), so the answer never exceeds maxBytes unless its envelope alone does. A cwd larger than a quarter
 * of maxBytes is cut first, so that a deep directory leaves the entries room.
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
  let listed = NAMED_DOCUMENTS;
  /** The answer then says it was cut, as for a cut item. */
  let droppedOutputs = false;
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
  // Precomputed, so that large windows trim in O(U) before exact envelope fitting.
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
  // max_bytes.
  while (listed > 0 && jsonBytes(shaped) > maxBytes) {
    listed = Math.max(0, Math.min(listed, shaped.library_read?.length ?? 0) - 1);
    shaped = build();
  }
  if (Number.isFinite(maxBytes)) {
    shaped = fitUnit(units[first] ?? [], maxBytes, build, shaped, () => {
      droppedOutputs = true;
    });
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
 * Tool outputs are cut first, then emptied outputs go from the end down to the first, which stays to say the call has
 * output and its size, then the entry's text, so that the entry at names is never cut for outputs the answer can leave
 * out. Each cut takes at least half of what the answer is over: a byte of text is at least one byte of JSON, so the
 * rounds are logarithmic in the text's size. unit is the array build reads, so a dropped output leaves the answer.
 */
function fitUnit<T>(unit: ShownItem[], maxBytes: number, build: () => T, shaped: T, dropOutputs: () => void): T {
  let answer = shaped;
  const drop = (count: number) => {
    unit.splice(unit.length - count);
    dropOutputs();
    answer = build();
  };
  for (let over = jsonBytes(answer) - maxBytes; over > 0; over = jsonBytes(answer) - maxBytes) {
    const outputs = unit.slice(1).filter((item) => item.at === undefined && item.text !== "");
    if (outputs.length === 0 && unit.length > 2) {
      // Drop as many from the end as the bytes over take at the size of the last one, so that a call with thousands of
      // outputs needs few rounds.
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

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** A start's JSON size only grows with its length, so a binary search finds it whatever the text's escapes. */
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

function clipUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  // Back to the first byte of a character: a continuation byte is 10xxxxxx.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

function lastAt(items: readonly { at?: number }[]): number | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const at = items[i]?.at;
    if (at !== undefined) return at;
  }
  return null;
}
