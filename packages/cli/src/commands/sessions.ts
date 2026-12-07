// `agent-whisker sessions status|sync|search|grep|read|wait|forget`: the CLI entry point for retained sessions;
// forgetting and waiting for another session (session-wait.ts) are offered only here. search, grep and read mirror
// MCP's session_search, session_grep and session_read and pass arguments to core unchanged (store.searchSessions,
// grepSessions, readSession); search and grep take the same filter options (FILTER_OPTIONS), and grep the pattern
// options of the library's grep (grep-options.ts). sync finds each session source's directory from Host's home
// directory and environment (core's sessionRoots), as the background service does.
//
// This file parses arguments, opens the data directory, calls core and prints. Every rule (finding files, parsing,
// search, matching, the read budget, which this command leaves at core's default) lives in core. Integer options are
// only checked to be non-negative integers (command.ts's integerOption) and --harness to be one of core's HARNESSES;
// anything else is a usage error (2). Ranges and date formats are checked by core and reported as InvalidArgument (1).
// Host's clock is passed to openStore so the "last caught up" time recorded by sync uses it. No integrity check
// (checksIntegrity is false: nothing is written to the journal).
//
// Output: with --json, core's result on one line, omitting only a false subagent (grep's answer unchanged); otherwise a
// few human-readable lines with control characters in fields replaced by `?` (displayField), while what was said in
// the session prints as is (like the document body in read), except grep's matching lines, and on an interactive
// terminal, where search's excerpts and read's texts show terminal controls and BiDi overrides as `?` (displayBody).
// Times are ISO 8601 (UTC), except the local date of grep's session lines. Exit code 0 for grep whether or not anything
// matched.
import {
  AGENTS_ENV,
  GREP_DEFAULT_LIMIT,
  HARNESS_NAMES,
  HARNESSES,
  type Harness,
  isoTime,
  openStore,
  SESSION_MAX_QUERIES,
  SESSION_READ_DEFAULT_BYTES,
  type SessionGrepQuery,
  type SessionGrepResult,
  type SessionItem,
  type SessionReadResult,
  type SessionSearchQuery,
  type SessionSearchResult,
  type SessionStatus,
  type Store,
  type SyncSessionsResult,
  sessionRoots,
} from "@agent-whisker/core";
import {
  type Command,
  type CommandContext,
  counted,
  displayBody,
  displayField,
  EXIT,
  harnessOption,
  integerOption,
  listOf,
  type ParsedArgs,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { type GrepMode, PATTERN_OPTIONS, parsePatternArgs, patternArguments } from "../grep-options.ts";
import { sessionsWait, WAIT_USAGE } from "../session-wait.ts";

/** The options that choose the sessions and entries searched, the same for search and grep (filterQuery). */
const FILTER_OPTIONS = {
  parent: { type: "string" },
  session: { type: "string" },
  harness: { type: "string" },
  "cwd-prefix": { type: "string" },
  since: { type: "string" },
  until: { type: "string" },
  role: { type: "string" },
  "no-subagents": { type: "boolean" },
  project: { type: "boolean" },
} as const;

const SEARCH_OPTIONS = {
  ...FILTER_OPTIONS,
  limit: { type: "string" },
  group: { type: "string" },
  file: { type: "string" },
} as const;

const GREP_OPTIONS = { ...PATTERN_OPTIONS, ...FILTER_OPTIONS } as const;

const READ_OPTIONS = {
  from: { type: "string" },
  at: { type: "string" },
  tail: { type: "string" },
  before: { type: "string" },
  after: { type: "string" },
  results: { type: "boolean" },
} as const;

/** Why core ignored an option of sessions read; the CLI has no --whole or --max-bytes, so they never appear. */
const READ_LOCATOR_RULE = "a read uses the first given of --from, --at and --tail";
const READ_IGNORED_BECAUSE: Readonly<Record<string, string>> = {
  before: "--before counts entries before --at",
  after: "--after counts entries after --at or --from",
};

/** The `sessions` entry in the command table. */
export const sessionsCommand: Command = {
  name: "sessions",
  summary:
    "Index, search and read the past sessions of Claude Code, Codex, pi, Antigravity and DeepSeek Harness on this machine",
  usage: [
    "agent-whisker sessions status",
    "agent-whisker sessions sync",
    "agent-whisker sessions search [<query>…] [--parent <session>] [--session <session>] [--harness <name>] [--cwd-prefix <dir>] [--since <date>] [--until <date>] [--limit <n>] [--role <dialogue|user|assistant|tool|all>] [--no-subagents] [--group session] [--project] [--file <path>]",
    "agent-whisker sessions grep [-F] [-i|-s] [-w] [-l|-c] [-m <n>] [-e <pattern>|--regexp=<pattern>] [--limit <n>] [--parent <session>] [--session <session>] [--harness <name>] [--cwd-prefix <dir>] [--since <date>] [--until <date>] [--role <dialogue|user|assistant|tool|all>] [--no-subagents] [--project] <pattern>",
    "agent-whisker sessions read <session> [--from <next> | --at <n> --before <n> | --tail <n>] [--after <n>] [--results]",
    ...WAIT_USAGE,
    "agent-whisker sessions forget <session> [--undo]",
  ].join("\n"),
  help: "Search takes up to 8 queries, at most 1024 UTF-8 bytes each; quote a multi-word query. Search defaults to dialogue; grep searches all retained roles. Search --file keeps the sessions that name a file in any entry, tool calls included. Read --results can also recover tool output from an unchanged source file.",
  needsStore: true,
  checksIntegrity: false,
  run(ctx) {
    const [sub, ...rest] = ctx.args;
    if (sub === "status") return status(ctx, rest);
    if (sub === "sync") return sync(ctx, rest);
    if (sub === "search") return search(ctx, rest);
    if (sub === "grep") return grep(ctx, rest);
    if (sub === "read") return read(ctx, rest);
    if (sub === "wait") return sessionsWait(ctx, rest);
    if (sub === "forget") return forget(ctx, rest);
    if (sub === undefined)
      throw new UsageError("sessions needs a subcommand: status, sync, search, grep, read, wait or forget");
    throw new UsageError(
      `unknown subcommand '${displayField(sub)}'; use status, sync, search, grep, read, wait or forget`,
    );
  },
};

/**
 * Whether what a command prints reaches a terminal: stdout is one (isOutTTY), also with stdin redirected; a HostTty
 * without isOutTTY answers by isTTY. On a terminal the texts of entries show terminal controls as `?` (displayBody).
 */
function toTerminal(ctx: CommandContext): boolean {
  const tty = ctx.host.tty;
  return (tty?.isOutTTY?.() ?? tty?.isTTY()) === true;
}

/**
 * Opens the data directory, passes the handle to fn and closes it. Same as withStore in store-access.ts (a missing data
 * directory reports NotAStore and runCli returns 3), except that Host's clock is also passed to openStore.
 */
function withSessions<T>(ctx: CommandContext, fn: (store: Store) => T): T {
  const store = openStore({
    observers: ctx.observers,
    home: ctx.home,
    check: ctx.checksIntegrity,
    yieldCheck: false,
    now: () => ctx.host.now(),
    agents: ctx.agents,
  });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** `sessions status`: sessionStatus's result. Text has one line per harness; the last line is the last catch-up time. */
function status(ctx: CommandContext, args: readonly string[]): number {
  parseCommandArgs(args, {}, { min: 0, max: 0 });
  return withSessions(ctx, (store) => {
    const result = store.sessionStatus();
    writeResult(ctx, result, statusText(result));
    return EXIT.ok;
  });
}

/**
 * Text for status: `<harness>  <n> files, <n> sessions (<m> subagent), <n> entries; skipped <a> unknown, <b> bad, <c> huge lines`,
 * still reporting retained counts when a directory is missing; then the store size, rejected and forgotten counts and
 * the last catch-up time. Before any catch-up it prints a hint instead.
 */
function statusText(result: SessionStatus): string[] {
  if (!result.present) return ["the session index has not been built yet (run: agent-whisker sessions sync)"];
  const width = Math.max(...result.harnesses.map((h) => h.harness.length));
  const lines = result.harnesses.map((h) => {
    const name = `${h.harness.padEnd(width)} `;
    if (h.off === true) {
      const span =
        h.firstMs === null || h.lastMs === null
          ? ""
          : `, ${isoTime(h.firstMs).slice(0, 10)} to ${isoTime(h.lastMs).slice(0, 10)}`;
      return `${name}off (${AGENTS_ENV}): ${counted(h.sessions, "session")} kept${span}, not shown`;
    }
    const source = h.present === false ? `no directory at ${displayField(h.root ?? "")}` : counted(h.files, "file");
    const sub = h.subagents > 0 ? ` (${h.subagents} subagent)` : "";
    const s = h.skipped;
    return `${name}${source}, ${counted(h.sessions, "session")}${sub}, ${counted(h.entries, "entry", "entries")}; skipped ${s.unknown} unknown, ${s.bad} bad, ${s.huge} huge lines; ${h.sourceGone} source gone`;
  });
  lines.push(
    `truth/sessions.db: ${result.bytes} bytes; ${result.rejected} rejected for fewer entries; ${result.forgotten} forgotten`,
  );
  lines.push(result.syncedMs === null ? "never synced" : `last synced ${isoTime(result.syncedMs)}`);
  return lines;
}

/** `sessions sync`: catches up now. Text is one line of totals, one line per missing directory, and the time taken. */
function sync(ctx: CommandContext, args: readonly string[]): number {
  parseCommandArgs(args, {}, { min: 0, max: 0 });
  const roots = sessionRoots(ctx.host.env, ctx.host.homeDir);
  return withSessions(ctx, (store) => {
    const started = ctx.host.now();
    const result: SyncSessionsResult = store.syncSessions(roots);
    const took = ctx.host.now() - started;
    const lines = [
      `synced ${counted(result.files, "file")}: ${result.parsed} parsed, ${result.unchanged} unchanged, ${result.removed} removed, in ${took} ms`,
      ...result.missing.map((harness) => `${harness}: no directory at ${displayField(roots[harness])}`),
      ...(result.off ?? []).map((harness) => `${harness}: off, not read`),
    ];
    writeResult(ctx, result, lines);
    return EXIT.ok;
  });
}

/**
 * `sessions search [<query>…]`: searches when queries are given, otherwise lists sessions; --file keeps either to the
 * sessions that name that file in an entry of any role (core's file).
 */
function search(ctx: CommandContext, args: readonly string[]): number {
  const { values, positionals } = parseCommandArgs(args, SEARCH_OPTIONS, { min: 0, max: Number.POSITIVE_INFINITY });
  if (positionals.length > SESSION_MAX_QUERIES) {
    throw new UsageError(`sessions search takes at most ${SESSION_MAX_QUERIES} queries, got ${positionals.length}`);
  }
  const limit = integerOption(values.limit, "limit");
  const filters = filterQuery(values, ctx.cwd);
  return withSessions(ctx, (store) => {
    const result = store.searchSessions({
      ...(positionals.length && values.role === undefined ? { role: "dialogue" as const } : {}),
      ...filters,
      queries: positionals,
      ...(values.group === undefined ? {} : { group: values.group as "session" }),
      ...(limit === undefined ? {} : { limit }),
      ...(values.file === undefined ? {} : { file: values.file }),
    });
    const titled =
      result.mode === "sessions" || result.titled === undefined ? {} : { titled: result.titled.map(sessionJson) };
    const shaped =
      result.mode === "sessions"
        ? { ...result, sessions: result.sessions.map(sessionJson) }
        : result.mode === "groups"
          ? { ...result, groups: result.groups.map(sessionJson), ...titled }
          : { ...result, hits: result.hits.map(sessionJson), ...titled };
    writeResult(ctx, shaped, searchText(result, ctx.cwd, toTerminal(ctx)));
    return EXIT.ok;
  });
}

/**
 * The query fields FILTER_OPTIONS give, the same for search and grep: --parent, --session, --harness (harnessOption),
 * --cwd-prefix as cwd, --since, --until, --role (checked by core), --no-subagents as subagents: false and --project as
 * projectCwd, the working directory cwd. Throws UsageError for an unknown --harness.
 */
function filterQuery(
  values: ParsedArgs<typeof FILTER_OPTIONS>["values"],
  cwd: string,
): Pick<
  SessionSearchQuery,
  "parent" | "session" | "harness" | "cwd" | "since" | "until" | "role" | "subagents" | "projectCwd"
> {
  const harness = harnessOption(values.harness);
  return {
    ...(values.parent === undefined ? {} : { parent: values.parent }),
    ...(values.session === undefined ? {} : { session: values.session }),
    ...(harness === undefined ? {} : { harness }),
    ...(values["cwd-prefix"] === undefined ? {} : { cwd: values["cwd-prefix"] }),
    ...(values.since === undefined ? {} : { since: values.since }),
    ...(values.until === undefined ? {} : { until: values.until }),
    ...(values.role === undefined || values.role === "all"
      ? {}
      : { role: values.role as NonNullable<SessionSearchQuery["role"]> }),
    ...(values["no-subagents"] ? { subagents: false } : {}),
    ...(values.project ? { projectCwd: cwd } : {}),
  };
}

/**
 * `sessions grep [options] <pattern>`: every retained entry whose text the pattern matches (store.grepSessions), with
 * the pattern options of grep (-m per session, -l and -c listing sessions) and search's filters; core searches every
 * role and subagent sessions unless --role or --no-subagents says otherwise.
 */
function grep(ctx: CommandContext, args: readonly string[]): number {
  const { values, positionals } = parsePatternArgs(args, GREP_OPTIONS, { min: 0, max: 1 });
  const { pattern, query, mode, limit, perGroup } = patternArguments(values, positionals, 0, "sessions grep");
  const filters = filterQuery(values, ctx.cwd);
  return withSessions(ctx, (store) => {
    const result = store.grepSessions({
      pattern,
      ...query,
      ...filters,
      ...(mode === "lines" ? {} : { list: "sessions" }),
      ...(limit === undefined ? {} : { limit }),
      ...(perGroup === undefined ? {} : { perSession: perGroup }),
    } satisfies SessionGrepQuery);
    writeResult(ctx, result, grepText(result, mode, limit ?? GREP_DEFAULT_LIMIT, ctx.cwd, ctx.host.homeDir));
    return EXIT.ok;
  });
}

/**
 * Text for grep. A block per listed session, blocks separated by an empty line: the session's line
 * (`<session id>  <program>[ (subagent)]  <local date of its last entry>  <working directory>  "<title>"`, the
 * directory with `~` for the home directory), then each matching entry listed as `<at>: <who>: <text>`, who being its
 * role and core's origin as search and read show them (who). With -l
 * (files) the session lines alone, one per line; with -c (count) each followed by two spaces and its count of matching
 * entries. Then an empty line, note lines for a --project no project matched and a --harness that is off (scopeLines),
 * and the counts: `<n> entries in <m> sessions (<k> entries of <s> sessions searched)`, going on `; <r> shown` when
 * fewer entries are listed than counted, or `; <d> sessions shown` with -l and -c, with the advice to raise --limit or
 * narrow the search when limit (the limit the query ran with) was reached. No match prints the notes and
 * `no matches in <k> entries of <s> sessions`. Pure.
 */
function grepText(result: SessionGrepResult, mode: GrepMode, limit: number, cwd: string, homeDir: string): string[] {
  const searched = `${counted(result.searched, "entry", "entries")} of ${counted(result.searchedSessions, "session")}`;
  const notes = scopeLines(result, cwd);
  if (result.matched === 0) return [...notes, `no matches in ${searched}`];
  const lines: string[] = [];
  for (const [index, s] of result.sessions.entries()) {
    if (mode === "lines" && index > 0) lines.push("");
    const name = HARNESSES.find((id) => id === s.harness);
    const head = [
      s.session,
      `${name === undefined ? displayField(s.harness) : HARNESS_NAMES[name]}${s.subagent ? " (subagent)" : ""}`,
      localDate(s.lastMs),
      displayField(homeForm(s.cwd, homeDir)),
      `"${displayField(s.title)}"`,
    ].join("  ");
    lines.push(mode === "count" ? `${head}  ${s.entries}` : head);
    for (const match of s.matches) lines.push(`${match.at}: ${who(match)}: ${displayField(match.text)}`);
  }
  let last = `${counted(result.entries, "entry", "entries")} in ${counted(result.matched, "session")} (${searched} searched)`;
  const advice = ": raise --limit, or narrow with --session, --harness, --cwd-prefix, --since, --until or --role";
  if (mode === "lines" && result.returned < result.entries)
    last += `; ${result.returned} shown${result.returned >= limit ? advice : ""}`;
  if (mode !== "lines" && result.sessions.length < result.matched)
    last += `; ${counted(result.sessions.length, "session")} shown${advice}`;
  return [...lines, ...(lines.length === 0 ? [] : [""]), ...notes, last];
}

/**
 * The note lines of a search or grep on its filters: with --project where no registered project matches cwd, that the
 * sessions recorded in it or below it were searched (noProject); with a --harness that is off, that its sessions are
 * not searched (off).
 */
function scopeLines(result: { noProject?: true; off?: Harness }, cwd: string): string[] {
  return [
    ...(result.noProject
      ? [`note: no registered project matches ${displayField(cwd)}; searched the sessions recorded in it or below it`]
      : []),
    ...(result.off === undefined
      ? []
      : [
          `note: ${HARNESS_NAMES[result.off]} is off for agent-whisker on this machine (${AGENTS_ENV}), so its sessions are not searched`,
        ]),
  ];
}

/** dir with `~` in place of homeDir when it is homeDir or lies under it, else as it is. Pure. */
function homeForm(dir: string, homeDir: string): string {
  if (dir === homeDir) return "~";
  const under = ["/", "\\"].some((separator) => dir.startsWith(`${homeDir}${separator}`));
  return under ? `~${dir.slice(homeDir.length)}` : dir;
}

/** Milliseconds as the local calendar date `YYYY-MM-DD`. Pure apart from the time zone. */
function localDate(ms: number): string {
  const date = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** Output carries subagent only for subagents; core still keeps the boolean field for its callers. */
function sessionJson<T extends { subagent: boolean }>(value: T): Omit<T, "subagent"> & { subagent?: true } {
  const { subagent, ...rest } = value;
  return { ...rest, ...(subagent ? { subagent: true as const } : {}) };
}

/**
 * Text for search. When searching, one paragraph per hit with a blank line between:
 *
 *     [1] pi 2026-04-02T12:00:05.000Z /Users/me/garden/compost
 *         user, entry 0: agent-whisker sessions read pi-… --at 0
 *     How often should I turn the compost heap? (excerpt)
 *
 * A hit on a task notification reads `user (task-notification), entry …` (who), on a program's summary `assistant
 * (summary), entry …`, on a kept failed tool result `result (error), entry …`, and when core names the subagent
 * session it reports, a `    child: <session id>` line follows its excerpt. The title line ends with the session's
 * span and size, the entry line with `(excerpt of <n> characters)` when the excerpt shows part of the entry, and a
 * partial hit has a `    holds only: <words>` line after its excerpt. A session whose title alone holds every word of a
 * query follows as `[title] <harness> <cwd>`, its title and span, and the command that reads it. Note lines after the
 * hits name the hits a larger --limit adds, the entries read of a session beyond the three shown (with the --session
 * that searches it), and CJK-only queries that matched scattered characters.
 * When listing, one line per session: `<session id>  <harness>  <last entry time>  <n> entries  <cwd>  <title>`, with
 * `(subagent) ` before a subagent session's title, then `    recent: <text>` when core gave the start of the session's
 * latest request (recent: its title does not begin with it).
 * A listing given --role has a note line saying it ignored --role. With --project where no project is registered, a
 * note line says the sessions recorded in cwd (the working directory) or below it were searched. The last line says
 * how far the index has caught up, or how to build it if it has never been built. On an interactive terminal (tty) an
 * excerpt shows terminal controls and BiDi overrides as `?` (displayBody).
 */
function searchText(result: SessionSearchResult, cwd: string, tty: boolean): string[] {
  const lines: string[] = [];
  if (result.mode === "hits") {
    if (result.hits.length === 0 && result.titled === undefined) lines.push("no results");
    result.hits.forEach((hit, index) => {
      if (index > 0) lines.push("");
      lines.push(
        `[${index + 1}] ${hit.harness} ${isoTime(hit.timeMs)} ${displayField(hit.cwd)}${hit.subagent ? " (subagent)" : ""}${hit.sourceGone ? " (source gone)" : ""}`,
        `    ${displayField(hit.title)} ${span(hit)}`,
        ...hitLines(hit, hit.session, tty),
      );
      if (hit.child !== undefined) lines.push(`    child: ${hit.child}`);
      if (hit.parent !== undefined) lines.push(`    parent: ${hit.parent}`);
    });
  } else if (result.mode === "groups") {
    if (result.groups.length === 0 && result.titled === undefined) lines.push("no results");
    result.groups.forEach((group, index) => {
      if (index > 0) lines.push("");
      lines.push(
        `[${index + 1}] ${displayField(group.title)} — ${group.harness} ${displayField(group.cwd)}${group.subagent ? " (subagent)" : ""}${group.sourceGone ? " (source gone)" : ""} ${span(group)}`,
      );
      if (group.parent !== undefined) lines.push(`    parent: ${group.parent}`);
      for (const hit of group.hits) {
        lines.push(...hitLines(hit, group.session, tty));
        if (hit.child !== undefined) lines.push(`    child: ${hit.child}`);
      }
    });
  } else {
    if (result.sessions.length === 0) lines.push("no sessions");
    for (const s of result.sessions) {
      lines.push(
        [
          s.session,
          s.harness,
          isoTime(s.lastMs),
          counted(s.entries, "entry", "entries"),
          displayField(s.cwd),
          `${s.subagent ? "(subagent) " : ""}${displayField(s.title)}${s.sourceGone ? " (source gone)" : ""}`,
          ...(s.parent === undefined ? [] : [`parent: ${s.parent}`]),
        ].join("  "),
      );
      if (s.recent !== undefined) lines.push(`    recent: ${displayField(s.recent)}`);
    }
  }
  if (result.mode !== "sessions") {
    for (const s of result.titled ?? []) {
      if (lines.length > 0) lines.push("");
      lines.push(
        `[title] ${s.harness} ${displayField(s.cwd)}${s.subagent ? " (subagent)" : ""}${s.sourceGone ? " (source gone)" : ""}`,
        `    ${displayField(s.title)} ${span(s)}`,
        `    the title holds every word of a query: agent-whisker sessions read ${s.session}`,
      );
    }
    for (const [session, n] of Object.entries(result.capped ?? {}))
      lines.push(`note: ${counted(n, "more hit")} in ${session} than shown: --session ${session}`);
    if (result.more !== undefined) lines.push(`note: ${counted(result.more, "more hit")}: raise --limit`);
    if (result.weakCjk !== undefined)
      lines.push(
        `note: queries [${result.weakCjk.join(", ")}] matched few of their CJK words in these hits; if the sessions are mostly in another language, add keyword queries in that language`,
      );
  }
  // The CLI has no session --after, so a listing's --role is all core can ignore here.
  if (result.ignored?.includes("role")) {
    lines.push("note: ignored --role: a listing has no entries to filter; --role filters the entries of a search");
  }
  lines.push(...scopeLines(result, cwd));
  lines.push(
    result.syncedMs === null
      ? "note: the session index has not been built yet (run: agent-whisker sessions sync)"
      : `note: the session index was last synced ${isoTime(result.syncedMs)}`,
  );
  return lines;
}

/** A session's span and size as search text shows it: `(<first> to <last>, <n> entries)`. */
function span(session: { firstMs: number; lastMs: number; entries: number }): string {
  return `(${isoTime(session.firstMs)} to ${isoTime(session.lastMs)}, ${counted(session.entries, "entry", "entries")})`;
}

/**
 * A hit's lines below its session: the entry line with the read command (and the entry's length when the excerpt
 * shows part of it), the excerpt (displayBody on a terminal, tty), and for a partial hit the words it holds.
 */
function hitLines(
  hit: { role: string; origin?: string; at: number; excerpt: string; matched?: string[]; chars?: number },
  session: string,
  tty: boolean,
): string[] {
  return [
    `    ${who(hit)}, entry ${hit.at}: agent-whisker sessions read ${session} --at ${hit.at}${hit.chars === undefined ? "" : ` (excerpt of ${counted(hit.chars, "character")})`}`,
    displayBody(hit.excerpt, tty),
    ...(hit.matched === undefined
      ? []
      : [`    holds only: ${hit.matched.length === 0 ? "part of a word" : hit.matched.join(", ")}`]),
  ];
}

/**
 * An entry's role as text shows it, followed in parentheses by core's origin when it has one (a notice, an agent's
 * message, an interrupt marker, a program's summary), else by `error` on a failed result.
 */
function who(entry: { role: string; origin?: string; error?: true }): string {
  const mark = entry.origin ?? (entry.error ? "error" : undefined);
  return mark === undefined ? entry.role : `${entry.role} (${mark})`;
}

/** `sessions read <session>`: reads a range of entries, or the last --tail entries, in file order. */
function read(ctx: CommandContext, args: readonly string[]): number {
  const { values, positionals } = parseCommandArgs(args, READ_OPTIONS, { min: 1, max: 1 });
  const at = integerOption(values.at, "at");
  const from = integerOption(values.from, "from");
  const tail = integerOption(values.tail, "tail");
  const before = integerOption(values.before, "before");
  const after = integerOption(values.after, "after");
  return withSessions(ctx, (store) => {
    const result = store.readSession({
      session: positionals[0] ?? "",
      ...(at === undefined ? {} : { at }),
      ...(from === undefined ? {} : { from }),
      ...(tail === undefined ? {} : { tail }),
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
      ...(values.results === true ? { results: true } : {}),
    });
    // A --tail that core ignored (--from or --at came first) did not shape the read, so it shapes no command either.
    const used = result.ignored?.includes("tail") ? undefined : tail;
    // The --at or --from core moved: --from when it was given, since it comes first.
    const moved = from === undefined ? `--at ${at}` : `--from ${from}`;
    writeResult(ctx, sessionJson(result), readText(result, used, moved, toTerminal(ctx)));
    return EXIT.ok;
  });
}

/** read's note line for an answer core could not refresh (its notRefreshed). */
const NOT_REFRESHED_LINE =
  "note: not refreshed: another process was writing the retained sessions; showing the retained copy, and a later read includes the newest entries";

/** The budget read leaves at core's default, as its note lines name it: "24 KB". */
const READ_BUDGET = `${SESSION_READ_DEFAULT_BYTES / 1024} KB`;

/**
 * Text for read: the first line gives the session id, harness, working directory, title and the range shown; each
 * entry has a header `[<index>] <who> <time>` (who; a task notification's adds `  child: <session id>` when core names
 * the subagent session it reports) followed by its original text; tool results appear after their own call as
 * `result: <beginning>` indented two spaces (newlines become spaces), `result (error): …` when the source marks the
 * result as an error, except a result kept as an entry, which has the header `[<index>] result (error) <time>` of an
 * entry (who). Right after the first line, a note line names the options core ignored, another the entry read
 * for an --at or --from past the last one (core's movedTo), another that the session was not refreshed because another
 * process was writing (core's notRefreshed: NOT_REFRESHED_LINE), and another says when --at named a hidden entry (core's
 * hiddenAt). A text the budget shortened is followed by `(cut; <bytes> bytes in all)` (cutMark), on its own line after
 * an entry; one cut when the session was kept, by `(cut when it was kept)`; with --results, a tool entry whose step its
 * program has since reduced (core's reduced), by a line saying so. At the budget a note line says which command
 * reads the entries left out just before from
 * (for a tail, tail being the --tail count when core read by it, exactly those: that window counts every ordinal, as
 * --before does, so a hidden harness marker among them shows one entry fewer), and the last line where to
 * continue after the entries shown. On an interactive terminal (tty) the texts of entries and results show terminal
 * controls and BiDi overrides as `?` (displayBody), newlines and tabs kept.
 */
function readText(result: SessionReadResult, tail: number | undefined, moved: string, tty: boolean): string[] {
  const lines = [
    `${result.session}  ${result.harness}  ${displayField(result.cwd)}  ${displayField(result.title)}${result.subagent ? " (subagent)" : ""}${result.parent === undefined ? "" : `  parent: ${result.parent}`}  (entries ${result.from}-${result.to} of ${result.entries})`,
  ];
  if (result.ignored !== undefined) {
    const options = result.ignored.map((field) => `--${field}`);
    const reasons = [...new Set(result.ignored.map((field) => READ_IGNORED_BECAUSE[field] ?? READ_LOCATOR_RULE))];
    lines.push(`note: ignored ${listOf(options)}: ${reasons.join("; ")}`);
  }
  if (result.movedTo !== undefined) lines.push(`note: ${moved} is past the last entry; ${result.movedTo} was used`);
  if (result.notRefreshed) lines.push(NOT_REFRESHED_LINE);
  if (result.hiddenAt !== undefined) {
    lines.push(`note: entry ${result.hiddenAt} is not shown (a harness marker); showing the nearest shown entries`);
  }
  if (result.resultsUnavailable !== undefined) lines.push(`note: ${result.resultsUnavailable}`);
  else if (result.sourceGone) lines.push("note: the source file is gone; showing kept dialogue");
  for (const item of result.items) {
    if (item.role === "result" && item.at === null) {
      lines.push(
        `  result${item.error ? " (error)" : ""}: ${displayBody(item.text.replace(/\s*\n\s*/g, " "), tty)}${item.cut === false ? "" : ` ${cutMark(item)}`}`,
      );
      continue;
    }
    lines.push(
      `[${item.at}] ${who(item)} ${isoTime(item.timeMs)}${item.child === undefined ? "" : `  child: ${item.child}`}`,
      displayBody(item.text.endsWith("\n") ? item.text.slice(0, -1) : item.text, tty),
    );
    if (item.cut !== false) lines.push(cutMark(item));
    if (item.reduced)
      lines.push("(its program has reduced this step: the source no longer holds its arguments or output)");
  }
  if (result.leftOut.before) {
    // A tail left out tail minus the entries shown, all before from; no more than from of them exist. Around --at,
    // the entries left out are the nearest ones before from, so reading from from - 1 backwards gets them first.
    const left =
      tail === undefined ? null : Math.min(tail - result.items.filter((item) => item.at !== null).length, result.from);
    lines.push(
      `note: stopped at ${READ_BUDGET}; earlier entries were left out; read them with: agent-whisker sessions read ${result.session} --at ${result.from - 1}${left === null ? "" : ` --before ${left - 1}`} --after 0`,
    );
  }
  if (result.leftOut.after && result.next !== null) {
    lines.push(
      `note: stopped at ${READ_BUDGET}; read on with: agent-whisker sessions read ${result.session} --from ${result.next}`,
    );
  }
  return lines;
}

/** How a shortened text says so: its size in all when the budget cut it, or that it was cut when the session was kept. */
function cutMark(item: SessionItem): string {
  return item.cut === "retained" ? "(cut when it was kept)" : `(cut; ${item.bytes} bytes in all)`;
}

/**
 * Deletes a retained session, with the subagent sessions linked to it, and remembers their ids, or undoes a forget and
 * says whether the next sync can retain it again. A forget prints `forgot <id>`, followed by ` and <n> subagent
 * session(s) with it` when there were any (--json lists their ids under subagents).
 */
function forget(ctx: CommandContext, args: readonly string[]): number {
  const { values, positionals } = parseCommandArgs(args, { undo: { type: "boolean" } }, { min: 1, max: 1 });
  return withSessions(ctx, (store) => {
    const result = store.forgetSession(positionals[0] ?? "", values.undo === true);
    const children = result.subagents?.length ?? 0;
    const text =
      result.already === "forgotten"
        ? `already forgot ${result.session}`
        : result.already === "not-forgotten"
          ? `no forget marker for ${displayField(result.session)}; nothing to undo`
          : result.sourcePresent === undefined
            ? `forgot ${result.session}${children === 0 ? "" : ` and ${children} subagent session${children === 1 ? "" : "s"} with it`}`
            : `undid forget for ${result.session}; ${
                result.sourcePresent
                  ? "the source file can be collected on the next sync"
                  : "the source file is gone, so the session cannot be collected again"
              }`;
    writeResult(ctx, result, [text]);
    return EXIT.ok;
  });
}
