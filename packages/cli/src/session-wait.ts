// `agent-whisker sessions wait`: a one-shot wait that a reviewing or orchestrating agent runs as a background command of
// its host, which wakes the agent when the command ends; it ends with one pointer line.
// A known session is followed through its source file and the row's reader, read-only and in memory (core's
// followSessionFile), with no store open while it waits; a new session is looked for in the store's listing, which
// only the background service brings up to date. It never syncs, refreshes a session, nudges the service or writes a
// file; its store opens write what every store open writes.
// It touches process signals directly, as `service run` does: Host has none. SIGTERM and SIGINT end it between polls
// with nothing on stdout, since a host stops a background task, and an orchestrator will stop a wait, by a signal.
import {
  AGENTS_ENV,
  followSessionFile,
  HARNESS_NAMES,
  HARNESSES,
  type Harness,
  type SessionSearchResult,
  sessionRoots,
} from "@agent-whisker/core";
import { serviceStatus } from "@agent-whisker/service";
import {
  CliError,
  type CommandContext,
  counted,
  displayField,
  harnessOption,
  integerOption,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "./command.ts";
import { isOff } from "./install/agents.ts";
import { cut } from "./pointer.ts";
import { withStore } from "./store-access.ts";

/** How often a known session's file version is taken, and how often the listing is read for a new session. */
const POLL_MS = 1_000;
const NEW_POLL_MS = 5_000;

/** The default timeout and its greatest value, the longest a headless Claude Code run waits for a background command. */
const DEFAULT_TIMEOUT_S = 600;
const MAX_TIMEOUT_S = 7_200;

/** A new session's first entry may be this much older than the wait's start, so the run it waits for may start first. */
const NEW_SLACK_MS = 60_000;

/** Exit codes: done, and at the timeout the one timeout(1) uses. */
const DONE = 0;
const TIMED_OUT = 124;

/** Exit codes after the signals that stop a wait: 128 and the signal's number, as a shell reports them. */
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 } as const;

/** New sessions named one per line; the rest are counted in one more line. */
const NAMED = 3;

/** The listing reads every main session in scope; core needs a limit. */
const ALL = 1_000_000;

const WAIT_OPTIONS = {
  from: { type: "string" },
  quiet: { type: "string" },
  timeout: { type: "string" },
  new: { type: "boolean" },
  harness: { type: "string" },
} as const;

/** The usage lines of `sessions wait`, for the sessions command's usage. */
export const WAIT_USAGE = [
  "agent-whisker sessions wait <session> [--from <n>] [--quiet <seconds>] [--timeout <seconds>]",
  "agent-whisker sessions wait --new [--harness <name>] [--timeout <seconds>]",
];

/** How a wait ended when no signal stopped it: its exit code, its line or lines, and the --json object. */
type Answer = { code: number; lines: string[]; json: Record<string, unknown> };

/**
 * Runs `sessions wait` with the arguments after `wait` and writes its answer (writeResult: the lines, or with --json
 * the object). Returns 0 when what it waited for happened, 124 at the timeout, and 130 or 143 after SIGINT or SIGTERM,
 * having written nothing. Throws UsageError for arguments that fit neither form; core's StoreError (NotAStore → 3,
 * NoSuchSession for a session the store does not hold or cannot tell from another, as session_read refuses it, …);
 * CliError NoSource (no file of the session under its root), SourceGone (the file removed during the wait),
 * NewerSource (a session of a source this code does not read), NoSessionIndex, and ServiceNotRunning (--new).
 */
export async function sessionsWait(ctx: CommandContext, args: readonly string[]): Promise<number> {
  const { values, positionals } = parseCommandArgs(args, WAIT_OPTIONS, { min: 0, max: 1 });
  const session = positionals[0];
  const from = integerOption(values.from, "from");
  const quiet = integerOption(values.quiet, "quiet");
  const timeout = integerOption(values.timeout, "timeout") ?? DEFAULT_TIMEOUT_S;
  if (timeout < 1 || timeout > MAX_TIMEOUT_S) throw new UsageError(`--timeout must be 1 to ${MAX_TIMEOUT_S} seconds`);
  if (quiet !== undefined && quiet < 1) throw new UsageError("--quiet must be at least 1 second");
  let wait: (signal: AbortSignal) => Promise<Answer | null>;
  if (values.new === true) {
    if (session !== undefined || from !== undefined || quiet !== undefined)
      throw new UsageError("--new waits for a session that is not there yet: give no session, --from or --quiet");
    const harness = harnessOption(values.harness);
    if (harness !== undefined && isOff(ctx.agents, harness)) {
      throw new UsageError(
        `--harness ${harness}: ${HARNESS_NAMES[harness]} is off for agent-whisker on this machine (${AGENTS_ENV})`,
      );
    }
    wait = (signal) => waitNew(ctx, harness, timeout, signal);
  } else {
    if (session === undefined) throw new UsageError("wait needs a session, or --new");
    if (values.harness !== undefined) throw new UsageError("--harness goes with --new");
    wait = (signal) => waitSession(ctx, session, from, quiet, timeout, signal);
  }
  // Listeners go on before the wait starts; a signal during a synchronous store open is seen at the next pause.
  const controller = new AbortController();
  let stoppedBy: keyof typeof SIGNAL_EXIT | null = null;
  const onTerm = (): void => {
    stoppedBy ??= "SIGTERM";
    controller.abort();
  };
  const onInt = (): void => {
    stoppedBy ??= "SIGINT";
    controller.abort();
  };
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  try {
    const answer = await wait(controller.signal);
    if (answer === null || stoppedBy !== null) return SIGNAL_EXIT[stoppedBy ?? "SIGTERM"];
    writeResult(ctx, answer.json, answer.lines);
    return answer.code;
  } finally {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
  }
}

/**
 * Waits on one session, named as session_read takes it, until it holds more entries than base (--from, else the count
 * the store lists for it now), or with quietS until its file has not changed for that many seconds, or until timeoutS.
 * Resolves the session with one listing (no refresh) and finds its file under the row's root from this process's
 * environment; then takes the file's version every POLL_MS and, waiting for entries, counts them after each change.
 * Returns the answer, or null once signal aborted. Throws as sessionsWait says.
 */
async function waitSession(
  ctx: CommandContext,
  name: string,
  from: number | undefined,
  quietS: number | undefined,
  timeoutS: number,
  signal: AbortSignal,
): Promise<Answer | null> {
  const startedMs = ctx.host.now();
  const listed = withStore(ctx, (store) => {
    const found = store.searchSessions({ session: name, limit: 1 });
    return found.mode === "sessions" ? found.sessions[0] : undefined;
  });
  if (listed === undefined) throw noIndex();
  const harness = HARNESSES.find((id) => id === listed.harness);
  if (harness === undefined) {
    throw new CliError(
      "NewerSource",
      `session ${listed.session} was collected by a newer agent-whisker from a source this code does not read`,
    );
  }
  const root = sessionRoots(ctx.host.env, ctx.host.homeDir)[harness];
  const file = followSessionFile(harness, root, listed.session, () => ctx.host.now());
  if (file === null) {
    throw new CliError(
      "NoSource",
      `no file of session ${listed.session} under ${displayField(root)}, the ${HARNESS_NAMES[harness]} directory this environment names`,
    );
  }
  const gone = () =>
    new CliError("SourceGone", `the file of session ${listed.session} is gone: ${displayField(file.path)}`);
  const base = from ?? listed.entries;
  const deadline = startedMs + timeoutS * 1000;
  let version = file.version();
  if (version === null) throw gone();
  let count = file.entries();
  // Waiting for quiet, entries are counted once, at the end; this says whether the file changed since they were.
  let stale = false;
  for (;;) {
    const now = ctx.host.now();
    const unchangedMs = now - version.mtimeUs / 1000;
    const quiet = quietS !== undefined && unchangedMs >= quietS * 1000;
    const grew = quietS === undefined && count !== null && count > base;
    if (grew || quiet || now >= deadline) {
      if (stale || count === null) count = file.entries() ?? count;
      return sessionAnswer({
        done: grew || quiet,
        quiet: quietS !== undefined,
        session: listed.session,
        harness,
        title: listed.title,
        base,
        entries: count ?? base,
        unchangedS: Math.floor(unchangedMs / 1000),
        waitedS: Math.round((now - startedMs) / 1000),
        timeoutS,
      });
    }
    if (!(await pause(Math.min(POLL_MS, deadline - now), signal))) return null;
    const next = file.version();
    if (next === null) throw gone();
    if (next.size !== version.size || next.mtimeUs !== version.mtimeUs || count === null) {
      version = next;
      if (quietS === undefined) count = file.entries();
      else stale = true;
    }
  }
}

/** What a session wait knew when it ended. */
type SessionEnd = {
  done: boolean;
  quiet: boolean;
  session: string;
  harness: Harness;
  title: string;
  base: number;
  entries: number;
  unchangedS: number;
  waitedS: number;
  timeoutS: number;
};

/** The line and object of a session wait that ended. */
function sessionAnswer(end: SessionEnd): Answer {
  const who = `the ${HARNESS_NAMES[end.harness]} session ${shownTitle(end.title)}`;
  const added = end.entries - end.base;
  const read =
    added > 0
      ? `session_read ${JSON.stringify({ session: end.session, from: end.base })} reads ${added === 1 ? "it" : "them"}.`
      : `session_read ${JSON.stringify({ session: end.session, tail: 1 })} reads its last.`;
  const since =
    added > 0
      ? `${counted(added, "new entry", "new entries")} since this wait began (${end.base} → ${end.entries})`
      : `no new entry since this wait began (${counted(end.entries, "entry", "entries")})`;
  let line: string;
  if (!end.quiet) {
    line = end.done
      ? `agent-whisker: ${who} has ${counted(added, "new entry", "new entries")} (${end.base} → ${end.entries}); ${read}`
      : `agent-whisker: ${who} has no new entry after ${counted(end.timeoutS, "second")} of waiting (${counted(end.entries, "entry", "entries")}); ${read}`;
  } else {
    line = end.done
      ? `agent-whisker: ${who} has not changed for ${counted(end.unchangedS, "second")} and has ${since}; ${read}`
      : `agent-whisker: ${who} was still changing after ${counted(end.timeoutS, "second")} of waiting and has ${since}; ${read}`;
  }
  return {
    code: end.done ? DONE : TIMED_OUT,
    lines: [line],
    json: {
      result: end.done ? (end.quiet ? "quiet" : "entries") : "timeout",
      waited: end.waitedS,
      session: end.session,
      harness: end.harness,
      title: end.title,
      from: end.base,
      entries: end.entries,
      ...(end.quiet ? { unchanged: end.unchangedS } : {}),
    },
  };
}

/**
 * Waits until a main session appears in the scope session_search's project: true uses from ctx.cwd (of harness when
 * given) that the listing at the start did not hold and whose first entry is at most NEW_SLACK_MS older than the start,
 * or until timeoutS. Reads the listing (store open, list, close) at the start and every NEW_POLL_MS. Returns the
 * answer, or null once signal aborted. Throws as sessionsWait says; ServiceNotRunning after the first listing, so that
 * a missing data directory is still 3.
 * The lines that name a listing give session_search `cwd` set to ctx.cwd, not `project: true`, which answers for the
 * server's working directory, not the wait's: they differ where a host starts the server elsewhere (dsh's Web and
 * desktop hosts) or where that is not known (Antigravity), as the rule block's start sentence chose.
 */
async function waitNew(
  ctx: CommandContext,
  harness: Harness | undefined,
  timeoutS: number,
  signal: AbortSignal,
): Promise<Answer | null> {
  const startedMs = ctx.host.now();
  const since = new Date(startedMs - NEW_SLACK_MS).toISOString();
  const list = (): SessionSearchResult =>
    withStore(ctx, (store) =>
      store.searchSessions({
        projectCwd: ctx.cwd,
        subagents: false,
        since,
        limit: ALL,
        ...(harness === undefined ? {} : { harness }),
      }),
    );
  const first = list();
  if (first.mode !== "sessions" || first.syncedMs === null) throw noIndex();
  if (!serviceStatus(ctx.host).running) {
    throw new CliError(
      "ServiceNotRunning",
      "the background service is not running, so no new session reaches the store until a sync (agent-whisker service status shows it)",
    );
  }
  const where = first.noProject ? "in this directory" : "in this project";
  const listing = `session_search ${JSON.stringify({ cwd: ctx.cwd })}`;
  const seen = new Set(first.sessions.map((s) => s.session));
  const deadline = startedMs + timeoutS * 1000;
  for (;;) {
    const now = ctx.host.now();
    if (now >= deadline) {
      const program = harness === undefined ? "" : `${HARNESS_NAMES[harness]} `;
      return {
        code: TIMED_OUT,
        lines: [
          `agent-whisker: no new ${program}session ${where} after ${counted(timeoutS, "second")} of waiting; ${listing} lists the sessions there.`,
        ],
        json: { result: "timeout", waited: Math.round((now - startedMs) / 1000), sessions: [] },
      };
    }
    if (!(await pause(Math.min(NEW_POLL_MS, deadline - now), signal))) return null;
    const listed = list();
    if (listed.mode !== "sessions") continue;
    const fresh = listed.sessions.filter((s) => !seen.has(s.session) && s.firstMs >= startedMs - NEW_SLACK_MS);
    if (fresh.length === 0) continue;
    const lines = fresh.slice(0, NAMED).map((s) => {
      const agent = HARNESS_NAMES[s.harness as Harness] ?? s.harness;
      const reads = s.entries === 1 ? "it" : "them";
      return `agent-whisker: a new ${agent} session ${shownTitle(s.title)} ${where} has ${counted(s.entries, "entry", "entries")}; session_read ${JSON.stringify({ session: s.session, from: 0 })} reads ${reads}.`;
    });
    const rest = fresh.length - NAMED;
    if (rest > 0) {
      lines.push(
        `agent-whisker: ${counted(rest, "more new session")} ${where}; ${listing} lists them with the others, newest first.`,
      );
    }
    return {
      code: DONE,
      lines,
      json: {
        result: "new",
        waited: Math.round((ctx.host.now() - startedMs) / 1000),
        sessions: fresh.map((s) => ({ session: s.session, harness: s.harness, title: s.title, entries: s.entries })),
      },
    };
  }
}

/** The error for a store whose session index was never built. */
function noIndex(): CliError {
  return new CliError("NoSessionIndex", "the session index has not been built yet (run: agent-whisker sessions sync)");
}

/** A title as a pointer line shows it: cut and quoted as JSON, `(untitled)` when empty. */
function shownTitle(title: string): string {
  return title === "" ? "(untitled)" : JSON.stringify(cut(title));
}

/** Resolves true after ms, or false as soon as signal aborts (at once when it already has); clears its timer. */
function pause(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const done = (elapsed: boolean) => (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      resolve(elapsed);
    };
    const aborted = done(false);
    const timer = setTimeout(done(true), Math.max(0, ms));
    signal.addEventListener("abort", aborted, { once: true });
  });
}
