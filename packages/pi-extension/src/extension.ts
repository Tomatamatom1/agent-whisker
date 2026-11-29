// The pi extension: /agent-whisker, the session hooks, what the Claude Code plugin's hooks give a model there (the
// session's start text, the attached task's view, the writer named in a taskstate call), and the tool agent_whisker_wait,
// which wakes the agent when another session has moved; each done by starting the agent-whisker launcher or the taskstate
// command found on the PATH pi was started with. It imports only Node's own modules, so a Git or npm install resolves
// no dependency and pi's Node does not matter: each command runs its own.
// pi awaits every handler in turn with no timeout, and a throw in tool_call blocks the call: handlers never throw or
// reject, every child has a bound past which it is killed and its answer dropped, and a handler waits for a child only
// in the start check, /agent-whisker, a run (for the answers started before it) and a bash call that names taskstate,
// up to the bound.
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { win32 } from "node:path";

/** The launcher's name on the PATH, the command's name (/agent-whisker) and the notices' prefix: one name. */
const NAME = "agent-whisker";

/** The system-prompt sections (XML tags, so [a-z][a-z0-9_-]*): the session's start text, and the task's view. */
const SECTION = NAME.replaceAll("-", "_");
const TASK_SECTION = `${SECTION}_task`;

/**
 * The one line `taskstate hook pre-bash` puts before a command: the export of AGENT_WHISKER_TASK_AGENT with a value
 * taskstate reads as a writer, `main` or `<agent id>/<agent type>` (an id of letters, digits, `.`, `_` and `-`; a type,
 * possibly empty, that may also hold `:` and `@`; taskstate's SAFE_ID and AGENT_TYPE), and the newline.
 */
const WRITER_LINE =
  /^export AGENT_WHISKER_TASK_AGENT='(?:main|[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/(?:[A-Za-z0-9][A-Za-z0-9._:@-]{0,127})?)'\n$/;

/**
 * How to start a program on Windows, a copy of core's findProgram and windowsInvocation (packages/core/src/host.ts),
 * which this file cannot import; tests/fixtures/windows-commands.json is run against every copy, so none drifts. The
 * name is looked up in PATH and PATHEXT as cmd.exe does. A `.cmd` or `.bat` runs as `cmd.exe /d /v:off /s /c ""<program>"
 * "<arg>" ..."`, built verbatim; a program or argument holding `"`, `%` or a control character is refused, the reason
 * naming its position and never its value. Null: not found. No shell, and a refusal is never retried another way.
 */
export function windowsLaunch(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  listDir: (dir: string) => readonly string[] | null,
): { file: string; args: string[]; verbatim: boolean } | { refused: string } | null {
  const get = (name: string) => env[Object.keys(env).find((key) => key.toUpperCase() === name) ?? name];
  let program: string | null = command;
  if (!/[\\/:]/.test(command)) {
    const exts = (get("PATHEXT") || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);
    const lower = command.toLowerCase();
    const wanted = [...(exts.some((ext) => lower.endsWith(ext)) ? [lower] : []), ...exts.map((ext) => lower + ext)];
    program = null;
    for (const dir of (get("PATH") ?? "").split(";")) {
      const folder = dir.replace(/^"(.*)"$/, "$1");
      const names = folder === "" ? null : listDir(folder);
      const hit = names && wanted.map((name) => names.find((entry) => entry.toLowerCase() === name)).find(Boolean);
      if (hit) {
        program = win32.join(folder, hit);
        break;
      }
    }
    if (program === null) return null;
  }
  if (!/\.(cmd|bat)$/i.test(program)) return { file: program, args: [...args], verbatim: false };
  const unsafe = (part: string) => [...part].some((ch) => ch === '"' || ch === "%" || ch < " " || ch === "\u007f");
  const position = [program, ...args].findIndex(unsafe);
  if (position >= 0) {
    const where = position === 0 ? "the program path" : `argument ${position}`;
    return {
      refused: `${where} holds a quote, a percent sign or a control character, which cmd.exe would expand or misread`,
    };
  }
  const quoted = [program, ...args].map((part) => `"${part.replace(/(\\+)$/, "$1$1")}"`).join(" ");
  return { file: "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${quoted}"`], verbatim: true };
}

/** spawn, and on Windows through windowsLaunch. A refusal throws an error whose code is its reason, as a failed start. */
function start(program: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  if (process.platform !== "win32") return spawn(program, args, options);
  const listDir = (dir: string) => {
    try {
      return readdirSync(dir);
    } catch {
      return null;
    }
  };
  const plan = windowsLaunch(program, args, options.env ?? process.env, listDir);
  if (plan !== null && "refused" in plan) throw Object.assign(new Error(plan.refused), { code: plan.refused });
  const found = plan ?? { file: program, args: [...args], verbatim: false };
  return spawn(found.file, found.args, { ...options, windowsHide: true, windowsVerbatimArguments: found.verbatim });
}

/** The most stdout a check reads; a longer answer is not one this extension knows, and the launcher is killed. */
const MAX_ANSWER_BYTES = 64 * 1024;

/** `sessions wait`'s default and greatest --timeout in seconds, and the programs its --harness takes (core's ids). */
const WAIT_TIMEOUT_S = 600;
const WAIT_TIMEOUT_MAX_S = 7_200;
const HARNESSES = ["claude", "codex", "pi", "antigravity", "dsh"] as const;

/**
 * agent_whisker_wait as pi declares it to the model in every run: name, description and parameters (JSON Schema, which
 * pi validates). readOnlyHint, as the MCP server's tools declare it, lets a permission extension pass it unasked.
 */
const WAIT_TOOL = {
  name: `${SECTION}_wait`,
  label: `${NAME} wait`,
  description:
    "Be woken when another session (a review, another agent) has new entries or goes quiet, or when a new session begins in this directory: the wait runs in the background, and its line, with the session_read call that reads it, arrives as a message. One wait at a time: a new call replaces it.",
  parameters: {
    type: "object",
    properties: {
      session: { type: "string", description: "The session to follow, as session_read takes it." },
      quiet: {
        type: "integer",
        minimum: 1,
        description: "With session: end once it has not changed for this many seconds.",
      },
      new: { type: "boolean", description: "Wait for a new session in this directory instead." },
      harness: { type: "string", enum: HARNESSES, description: "With new: of this program only." },
      timeout: {
        type: "integer",
        minimum: 1,
        maximum: WAIT_TIMEOUT_MAX_S,
        description: `Seconds before the wait gives up; ${WAIT_TIMEOUT_S} by default.`,
      },
      stop: { type: "boolean", description: "End the running wait and start none." },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
} as const;

/** The refusal of arguments that fit no wait. */
const WAIT_ARGUMENTS = "Give session (and quiet), or new: true (and harness), or stop: true.";

/**
 * Subset of pi's handler context. cwd is the absolute session directory for project lookup, not process cwd, which
 * can differ; sessionManager.getSessionId() is the session's id, the one pi gives its bash tool as PI_SESSION_ID, and
 * throws on a context pi has replaced. ui.notify is nonblocking and invisible in pi print/JSON modes.
 */
export type PiContext = {
  cwd: string;
  sessionManager: { getSessionId(): string };
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
};

/**
 * The subscribed pi events and the payload fields read here. Handlers ignore the start and shutdown reasons and
 * whether a run was aborted (an aborted agent_settled nudges too); the optional fields remain compatible with older
 * pi versions that omit them. before_agent_start's sections are the run's custom system-prompt sections by tag name,
 * mutable, built afresh by pi for each run. tool_call's input is the call's arguments, mutable: the tool runs input as
 * the handlers leave it.
 */
export type PiEvents = {
  session_start: { type: "session_start"; reason: "startup" | "reload" | "new" | "resume" | "fork" };
  before_agent_start: { type: "before_agent_start"; systemPromptOptions: { sections: Record<string, string> } };
  tool_call: { type: "tool_call"; toolName: string; input: Record<string, unknown> };
  agent_settled: { type: "agent_settled"; aborted?: boolean };
  session_shutdown: { type: "session_shutdown"; reason?: string };
};

/** A handler of event E: a tool_call handler may resolve to a block, with a reason pi reports; the others to nothing. */
export type PiHandler<E extends keyof PiEvents> = E extends "tool_call"
  ? (event: PiEvents[E], ctx: PiContext) => Promise<{ block: true; reason?: string } | undefined>
  : (event: PiEvents[E], ctx: PiContext) => Promise<void>;

/** A tool's result as pi takes it: content goes to the model; isError marks a refusal. */
type ToolResult = { content: { type: "text"; text: string }[]; details: undefined; isError?: boolean };

/**
 * Subset of pi's extension API. on registers an event and returns an unused unsubscribe function. registerCommand
 * names omit the slash; handler args is trailing command text, unused here. registerTool declares a tool to the
 * model; execute gets the arguments after pi validated them against parameters, and the call's context.
 * sendMessage adds a custom message to the session's context: while a run streams, it is steered into that run
 * (delivered after the current tool calls, before the next model request); while idle, triggerTurn starts a run. It
 * throws once the runtime is stale (after a session's replacement or a reload).
 */
export type PiLike = {
  on<E extends keyof PiEvents>(event: E, handler: PiHandler<E>): () => void;
  registerCommand(
    name: string,
    options: { description: string; handler(args: string, ctx: PiContext): Promise<void> },
  ): void;
  registerTool(
    tool: typeof WAIT_TOOL & {
      execute(
        toolCallId: string,
        params: Record<string, unknown>,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: PiContext,
      ): Promise<ToolResult>;
    },
  ): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean },
    options: { triggerTurn: boolean },
  ): void;
};

/**
 * What createExtension starts its commands with.
 * - launcher, taskstate: the agent-whisker launcher and the taskstate command, names looked up on env.PATH, or paths.
 * - env: their environment, PATH included (pi's own process.env by default).
 * - limits, in milliseconds: how long the start check and /agent-whisker wait for the launcher, how long a hook
 *   child may run before it is killed and its answer dropped, how long past its own --timeout a wait's child may
 *   run before it is killed, and how long a stopped wait's child may take to end on SIGTERM before it is killed.
 */
type ExtensionDeps = {
  launcher: string;
  taskstate: string;
  env: NodeJS.ProcessEnv;
  limits: { check: number; command: number; hook: number; wait: number; stop: number };
};

/** What a notice says, reduced to what decides its text. */
type Outcome =
  | { kind: "ready"; message: string }
  | { kind: "not-initialised" }
  | { kind: "missing" }
  | { kind: "slow"; ms: number }
  | { kind: "unknown" }
  | { kind: "failed"; code: string };

/** How a command run ended: never started, killed at the bound, or exited with this stdout. */
type Answer =
  | { kind: "missing" }
  | { kind: "unstartable"; code: string }
  | { kind: "slow"; ms: number }
  | { kind: "exited"; code: number | null; stdout: string };

/** A session as its hooks are given it: pi's session id and the session's directory. */
type Where = { sessionId: string; cwd: string };

/**
 * One session's hook answers. text: `agent-whisker hook pi`'s, "" for none, settled within limits.hook of the session's
 * start. view: the task's view as taskstate last gave it, "" for none. views chains every view the session asked
 * taskstate for, the start's first, so a later answer never lands before an earlier one, and a run waits for those
 * started before it.
 */
type Session = { where: Where; text: Promise<string>; view: string; views: Promise<void> };

/**
 * Create a pi extension factory; the default export uses `agent-whisker` and `taskstate` on pi's PATH.
 * Return (pi) => void, called synchronously at load: it only registers /agent-whisker, agent_whisker_wait and five
 * handlers, and starts no process, timer or read, since pi may call the factory only to list extensions.
 * - /agent-whisker runs `agent-whisker status --json` in the session's directory (limits.command) and always replies:
 *   info with identifiers and counts, never a project's name or a document's title; warning for a data directory
 *   not initialised, a missing, slow or unknown launcher; error with the code otherwise.
 * - session_start starts `agent-whisker hook pi` and the first view (takeView) without waiting for them, then
 *   runs `agent-whisker nudge --json` (limits.check), which checks the data directory's layout without opening a
 *   database and nudges the service, and warns at most once per extension instance.
 * - before_agent_start sets the section agent_whisker to the start text and agent_whisker_task to the task's view, each
 *   when there is one, once the answers started before the run are in or killed at their bound.
 * - tool_call gives a bash call that names taskstate to `taskstate hook pre-bash pi`, which names the writer in front
 *   of the command or blocks the call.
 * - agent_settled asks for the view again, without waiting for it: the section of the next run. With
 *   session_shutdown it starts `agent-whisker nudge`, detached and not waited for; neither notifies.
 * - agent_whisker_wait runs one `agent-whisker sessions wait` at a time (waitTool); session_start stops it, and
 *   session_shutdown kills every wait's child still alive.
 */
export function createExtension(deps: ExtensionDeps): (pi: PiLike) => void {
  return (pi) => {
    // Whether this instance warned on session_start. The command neither reads nor changes it.
    let startNoticeUsed = false;
    // The current session's hook answers; a session_start replaces it, so an earlier session's late answers land in
    // an object no handler reads any more.
    let session: Session | null = null;

    pi.registerCommand(NAME, {
      description: `Show ${NAME}'s data directory, device, project and index status`,
      handler: async (_args, ctx) => {
        const outcome = await inspect(deps, ctx);
        notify(ctx, noticeFor(outcome, deps));
      },
    });

    const waits = waitTool(deps, pi);
    pi.registerTool(waits.tool);

    pi.on("session_start", async (_event, ctx) => {
      waits.stop();
      session = openSession(deps, ctx);
      if (startNoticeUsed) return;
      const outcome = await checkAtStart(deps);
      // A second session_start may pass the first guard while the check runs; recheck to warn only once.
      if (outcome === null || startNoticeUsed) return;
      // Mark before notifying: even a swallowed notify failure counts as warned; do not retry next time.
      startNoticeUsed = true;
      notify(ctx, noticeFor(outcome, deps));
    });

    pi.on("before_agent_start", async (event) => {
      const current = session;
      if (current === null) return;
      try {
        const text = await current.text;
        await current.views;
        const { sections } = event.systemPromptOptions;
        if (text !== "") sections[SECTION] = text;
        if (current.view !== "") sections[TASK_SECTION] = current.view;
      } catch {
        // An event of another shape: the run goes on without the sections.
      }
    });

    pi.on("tool_call", async (event, ctx) => nameWriter(deps, event, ctx));

    pi.on("agent_settled", async () => {
      await nudge(deps);
      const current = session;
      if (current !== null) current.views = current.views.then(() => takeView(deps, current));
    });
    pi.on("session_shutdown", async () => {
      waits.end();
      await nudge(deps);
    });
  };
}

/**
 * A wait: what it waits for, as the answers name it, and how to stop it without a message: stop(false) sends SIGTERM
 * and SIGKILL limits.stop later if the child is still alive; stop(true) sends SIGKILL at once.
 */
type Wait = { what: string; stop(now: boolean): void };

/**
 * agent_whisker_wait and the one wait it may be running. The tool refuses arguments that fit no wait, else stops the
 * running wait, starts `agent-whisker sessions wait … --timeout <s> --cwd <the session's directory>` and answers, once
 * the child has started (or could not be), with one sentence. When the child ends by itself, pi.sendMessage gets its
 * stdout as it is (exit 0, or 124 at its timeout), or a sentence with the first line of its stderr, with triggerTurn;
 * a child still running limits.wait past its timeout is killed and a sentence says so. A stopped wait sends nothing.
 * - stop() stops the running wait (Wait.stop(false)) and returns what it waited for, or null when none ran.
 * - end() kills every child not yet closed, the running wait's and those of stopped waits within their grace. pi may
 *   exit as soon as session_shutdown returns, and the unref'd grace timers die with it; SIGKILL sent before the return
 *   is what keeps a child from outliving pi. A pi that ends without session_shutdown (killed, crashed) leaves the child
 *   to its own --timeout, with nobody reading its answer.
 * Nothing here throws or rejects.
 */
function waitTool(
  deps: ExtensionDeps,
  pi: PiLike,
): { tool: Parameters<PiLike["registerTool"]>[0]; stop(): string | null; end(): void } {
  let running: Wait | null = null;
  // Every wait whose child has not closed: the running one, and stopped ones still within limits.stop.
  const live = new Set<Wait>();
  const stop = (): string | null => {
    const wait = running;
    if (wait === null) return null;
    running = null;
    wait.stop(false);
    return wait.what;
  };
  const end = (): void => {
    running = null;
    for (const wait of live) wait.stop(true);
  };
  const answer = (text: string, isError = false): ToolResult => ({
    content: [{ type: "text", text }],
    details: undefined,
    ...(isError ? { isError } : {}),
  });
  const tool = {
    ...WAIT_TOOL,
    async execute(_id: string, params: Record<string, unknown>, _signal: unknown, _onUpdate: unknown, ctx: PiContext) {
      try {
        if (params.stop === true) {
          const was = stop();
          return answer(was === null ? "No wait was running." : `The wait for ${was} is stopped; no wait is running.`);
        }
        const cwd = ctx.cwd;
        const timeoutS = params.timeout === undefined ? WAIT_TIMEOUT_S : params.timeout;
        if (
          typeof timeoutS !== "number" ||
          !Number.isInteger(timeoutS) ||
          timeoutS < 1 ||
          timeoutS > WAIT_TIMEOUT_MAX_S
        )
          return answer(`timeout is 1 to ${WAIT_TIMEOUT_MAX_S} seconds.`, true);
        const ask = waitAsk(params, timeoutS, cwd);
        if (ask === null) return answer(WAIT_ARGUMENTS, true);
        const was = stop();
        const stopped = was === null ? "" : `The wait for ${was} is stopped. `;
        // Set before the first await: pi may run two calls of one message at once, and the later one must stop this.
        const wait = launchWait(deps, ask, (ended, text) => {
          live.delete(ended);
          if (running === ended) running = null;
          if (text === null) return;
          try {
            pi.sendMessage({ customType: NAME, content: text, display: true }, { triggerTurn: true });
          } catch {
            // A stale runtime (the session replaced, pi reloaded): nobody is left to wake.
          }
        });
        running = wait.wait;
        live.add(wait.wait);
        const failed = await wait.started;
        if (failed !== null) {
          live.delete(wait.wait);
          if (running === wait.wait) running = null;
          const why =
            failed === "ENOENT" ? "is not on the PATH pi was started with" : `could not be started (${failed})`;
          return answer(`${stopped}${NAME} ${why}; no wait was started.`, true);
        }
        return answer(
          `${stopped}Waiting for ${ask.what}, for at most ${ask.timeoutS} seconds; a message will come when the wait ends.`,
        );
      } catch {
        return answer("The wait could not be started.", true);
      }
    },
  };
  return { tool, stop, end };
}

/** A wait the tool's arguments ask for: the command's arguments after `sessions wait`, its timeout, and its name. */
type WaitAsk = { args: string[]; timeoutS: number; what: string };

/**
 * The wait params ask for, or null when they fit no wait: session (and quiet), or new: true (and harness). timeoutS
 * is the wait's --timeout, already checked; cwd is the session's directory, where --new looks.
 */
function waitAsk(params: Record<string, unknown>, timeoutS: number, cwd: string): WaitAsk | null {
  const { session, quiet, harness } = params;
  const tail = ["--timeout", String(timeoutS), "--cwd", cwd];
  if (params.new === true) {
    if (session !== undefined || quiet !== undefined) return null;
    if (harness === undefined) return { args: ["--new", ...tail], timeoutS, what: `a new session in ${cwd}` };
    if (!HARNESSES.some((id) => id === harness)) return null;
    return {
      args: ["--new", "--harness", String(harness), ...tail],
      timeoutS,
      what: `a new ${harness} session in ${cwd}`,
    };
  }
  if (typeof session !== "string" || session === "" || harness !== undefined) return null;
  if (quiet === undefined) return { args: [session, ...tail], timeoutS, what: `new entries in the session ${session}` };
  if (typeof quiet !== "number" || !Number.isInteger(quiet) || quiet < 1) return null;
  return {
    args: [session, "--quiet", String(quiet), ...tail],
    timeoutS,
    what: `the session ${session} to be quiet for ${quiet} seconds`,
  };
}

/**
 * Start `agent-whisker sessions wait` for ask. started resolves to null once the child runs, or to the error's code
 * (ENOENT for a launcher not on the PATH) when it could not start. ended(wait, text) is called once, when the child
 * closes: text is what to send, or null after wait.stop() or for a child that never started (not at all when spawn
 * threw). Past ask.timeoutS plus limits.wait the child is killed (SIGKILL). The real command sees SIGTERM at its next
 * pause, after at most a store open that may wait 5 seconds for a lock; a stopped wait's answer is dropped, so killing
 * it past limits.stop loses nothing but a read. Neither timer holds pi's exit.
 */
function launchWait(
  deps: ExtensionDeps,
  ask: WaitAsk,
  ended: (wait: Wait, text: string | null) => void,
): { wait: Wait; started: Promise<string | null> } {
  const boundMs = ask.timeoutS * 1000 + deps.limits.wait;
  let child: ChildProcess | null = null;
  // The bound past the wait's --timeout, or after a stop the grace before SIGKILL; cleared when the child closes.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let killedAtBound = false;
  const wait: Wait = {
    what: ask.what,
    stop(now) {
      stopped = true;
      clearTimeout(timer);
      if (child === null || child.exitCode !== null || child.signalCode !== null) return;
      if (now) {
        child.kill("SIGKILL");
        return;
      }
      child.kill("SIGTERM");
      timer = setTimeout(() => child?.kill("SIGKILL"), deps.limits.stop);
      timer.unref();
    },
  };
  let started: (failed: string | null) => void = () => {};
  const startedP = new Promise<string | null>((resolve) => {
    started = resolve;
  });
  try {
    child = start(deps.launcher, ["sessions", "wait", ...ask.args], {
      env: deps.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return { wait, started: Promise.resolve(errorCode(error)) };
  }
  let spawned = false;
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let bytes = 0;
  const keep = (into: Buffer[]) => (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes <= MAX_ANSWER_BYTES) into.push(chunk);
  };
  child.stdout?.on("data", keep(out));
  child.stderr?.on("data", keep(err));
  child.on("spawn", () => {
    spawned = true;
    started(null);
    if (stopped) return;
    timer = setTimeout(() => {
      killedAtBound = true;
      child?.kill("SIGKILL");
    }, boundMs);
    timer.unref();
  });
  child.on("error", (error) => {
    // A child that never started: close follows, and spawned tells it apart.
    started(errorCode(error));
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (stopped || !spawned) {
      ended(wait, null);
      return;
    }
    const stdout = Buffer.concat(out).toString("utf8").trimEnd();
    let text: string;
    if (killedAtBound)
      text = `${NAME}: the wait for ${ask.what} had not ended ${boundMs / 1000} seconds after it began and was stopped.`;
    else if ((code === 0 || code === 124) && stdout !== "") text = stdout;
    else {
      const said =
        Buffer.concat(err).toString("utf8").split("\n", 1)[0]?.trim() ||
        (code === null ? "stopped by a signal" : `exit ${code}`);
      text = `${NAME}: the wait for ${ask.what} ended without an answer: ${said}`;
    }
    ended(wait, text);
  });
  return { wait, started: startedP };
}

/**
 * session_start: start the session's hooks with its id and directory, neither waited for here: `agent-whisker hook pi`
 * (its stdout without trailing white space is the start text) and the first view (takeView). Null, starting nothing,
 * when pi gives no session id or directory.
 */
function openSession(deps: ExtensionDeps, ctx: PiContext): Session | null {
  const where = whereOf(ctx);
  if (where === null) return null;
  const text = hookOut(deps, deps.launcher, ["hook", "pi"], hookInput("SessionStart", where)).then((out) =>
    out.trimEnd(),
  );
  const session: Session = { where, text, view: "", views: Promise.resolve() };
  session.views = takeView(deps, session);
  return session;
}

/**
 * Run `taskstate hook session-start pi` (limits.hook) for session and make the view it answers with, Claude Code's
 * `hookSpecificOutput.additionalContext`, the session's: the attached or newly adopted task, or the choices if
 * ambiguous. A run's section is what the run is given, so every answer is the whole view, at each
 * run's end as at the start (`prompt` can omit an unchanged view), and pi sends it again only when it
 * changed. Exit 0 without a view (detached, the task closed, nothing to offer) empties the view; a child that fails,
 * is killed or is missing keeps the one the session had. Never rejects.
 */
async function takeView(deps: ExtensionDeps, session: Session): Promise<void> {
  const input = hookInput("SessionStart", session.where);
  const answer = await run(deps.taskstate, ["hook", "session-start", "pi"], {
    env: deps.env,
    input,
    ms: deps.limits.hook,
  });
  if (answer.kind !== "exited" || answer.code !== 0) return;
  const view = hookAnswer(answer.stdout)?.additionalContext;
  session.view = typeof view === "string" ? view : "";
}

/**
 * tool_call: a bash call whose command holds the word taskstate goes to `taskstate hook pre-bash pi` (limits.hook),
 * given as Claude Code gives a Bash call. A deny blocks the call with its reason; an updatedInput command that is
 * WRITER_LINE and then the old command replaces it. Anything else, a failure, or a session pi gives no id for leaves
 * the command as it was. Never rejects: pi blocks a call whose handler throws.
 */
async function nameWriter(
  deps: ExtensionDeps,
  event: PiEvents["tool_call"],
  ctx: PiContext,
): ReturnType<PiHandler<"tool_call">> {
  try {
    if (event.toolName !== "bash") return undefined;
    const command = event.input.command;
    if (typeof command !== "string" || !/\btaskstate\b/.test(command)) return undefined;
    const where = whereOf(ctx);
    if (where === null) return undefined;
    const input = hookInput("PreToolUse", where, { tool_name: "Bash", tool_input: { command } });
    const answer = hookAnswer(await hookOut(deps, deps.taskstate, ["hook", "pre-bash", "pi"], input));
    if (answer === null) return undefined;
    if (answer.permissionDecision === "deny") {
      const reason = answer.permissionDecisionReason;
      return typeof reason === "string" ? { block: true, reason } : { block: true };
    }
    const next = isRecord(answer.updatedInput) ? answer.updatedInput.command : undefined;
    if (typeof next === "string" && next.endsWith(command) && WRITER_LINE.test(next.slice(0, -command.length))) {
      event.input.command = next;
    }
  } catch {
    // Whatever failed, the call runs as the model wrote it.
  }
  return undefined;
}

/** The session's id and directory, or null when pi gives no usable one (a replaced context throws). */
function whereOf(ctx: PiContext): Where | null {
  try {
    const sessionId = ctx.sessionManager.getSessionId();
    const cwd = ctx.cwd;
    if (typeof sessionId !== "string" || sessionId === "" || typeof cwd !== "string" || cwd === "") return null;
    return { sessionId, cwd };
  } catch {
    return null;
  }
}

/** A hook's stdin: the fields of Claude Code's hook input that the commands read, and extra ones. */
function hookInput(event: string, where: Where, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ hook_event_name: event, session_id: where.sessionId, cwd: where.cwd, ...extra });
}

/** Run a hook child with input on stdin, bounded by limits.hook: its stdout when it exits 0, else "". Never rejects. */
async function hookOut(deps: ExtensionDeps, program: string, args: readonly string[], input: string): Promise<string> {
  const answer = await run(program, args, { env: deps.env, input, ms: deps.limits.hook });
  return answer.kind === "exited" && answer.code === 0 ? answer.stdout : "";
}

/** The `hookSpecificOutput` object of a hook's first stdout line, or null when there is none. */
function hookAnswer(stdout: string): Record<string, unknown> | null {
  const value = parseLine(stdout);
  return isRecord(value) && isRecord(value.hookSpecificOutput) ? value.hookSpecificOutput : null;
}

/** session_start: `nudge --json`; null when the data directory is initialised (and so nudged), else what to say. */
async function checkAtStart(deps: ExtensionDeps): Promise<Outcome | null> {
  const answer = await run(deps.launcher, ["nudge", "--json"], { env: deps.env, ms: deps.limits.check });
  if (answer.kind !== "exited") return unanswered(answer);
  if (answer.code !== 0) return exitOutcome(answer.code);
  const value = parseLine(answer.stdout);
  if (!isRecord(value) || typeof value.nudged !== "boolean") return { kind: "unknown" };
  if (value.nudged) return null;
  if (value.error === undefined) return { kind: "not-initialised" };
  return isRecord(value.error) && typeof value.error.code === "string"
    ? { kind: "failed", code: value.error.code }
    : { kind: "unknown" };
}

/** /agent-whisker: `status --json` (schema 1, packages/cli/src/commands/status.ts) in the session's directory. */
async function inspect(deps: ExtensionDeps, ctx: PiContext): Promise<Outcome> {
  let cwd: string;
  try {
    cwd = ctx.cwd;
  } catch {
    return { kind: "failed", code: "NoSessionDirectory" };
  }
  const answer = await run(deps.launcher, ["status", "--json"], { env: deps.env, cwd, ms: deps.limits.command });
  if (answer.kind !== "exited") return unanswered(answer);
  if (answer.code !== 0) return exitOutcome(answer.code);
  const status = parseLine(answer.stdout);
  if (!isStatus(status)) return { kind: "unknown" };
  if (status.error !== null) return { kind: "failed", code: status.error };
  if (!status.initialised) return { kind: "not-initialised" };
  const device = status.device === null ? "device unknown" : `device ${status.device}`;
  const project =
    status.project === null
      ? `no project for this directory (run: ${NAME} project add)`
      : `project ${status.project.id}`;
  const documents = status.index?.documents;
  const index =
    documents === undefined
      ? "the index has not been built yet"
      : `the index holds ${documents} document${documents === 1 ? "" : "s"}`;
  return { kind: "ready", message: `${NAME}: the data directory is initialised; ${device}; ${project}; ${index}` };
}

/**
 * agent_settled and session_shutdown: start `agent-whisker nudge` detached, with no stdio, and unref it, so neither
 * the handler nor pi's exit waits for it. While pi runs, Node reaps the child when it ends; after pi has exited, the
 * child is an orphan the system reaps. Losing a nudge costs nothing: the service runs a pass every 60 seconds.
 */
async function nudge(deps: ExtensionDeps): Promise<void> {
  try {
    const child = start(deps.launcher, ["nudge"], { env: deps.env, detached: true, stdio: "ignore" });
    child.on("error", () => {
      // A missing or unstartable launcher: the start check and the command say so.
    });
    child.unref();
  } catch {
    // spawn may throw synchronously for arguments it refuses; a nudge stays silent.
  }
}

/**
 * Start program with args (in cwd when given, with input on stdin when given, else none) and wait at most ms for it
 * to end. Past ms, or past MAX_ANSWER_BYTES of stdout, it is killed with SIGKILL; stderr is ignored, and so is a
 * child that stops reading its stdin. Never rejects.
 */
function run(
  program: string,
  args: readonly string[],
  o: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; ms: number },
): Promise<Answer> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = start(program, args, {
        env: o.env,
        stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
        ...(o.cwd ? { cwd: o.cwd } : {}),
      });
      child.stdin?.on("error", () => {
        // EPIPE from a child that ended or never started: its exit or its error event decides the answer.
      });
      child.stdin?.end(o.input);
    } catch (error) {
      resolve(startFailure(error));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (answer: Answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ kind: "slow", ms: o.ms });
    }, o.ms);
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_ANSWER_BYTES) {
        child.kill("SIGKILL");
        finish({ kind: "exited", code: 0, stdout: "" });
      } else chunks.push(chunk);
    });
    child.on("error", (error) => finish(startFailure(error)));
    child.on("close", (code) => finish({ kind: "exited", code, stdout: Buffer.concat(chunks).toString("utf8") }));
  });
}

/** A command that could not start: missing on the PATH (ENOENT), else the error's code (EACCES, ...). */
function startFailure(error: unknown): Answer {
  const code = errorCode(error);
  return code === "ENOENT" ? { kind: "missing" } : { kind: "unstartable", code };
}

/** A start error's code (ENOENT, EACCES, ...), or SpawnFailed for an error without one. */
function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "SpawnFailed";
}

/** The outcome of a run that gave no answer to read. */
function unanswered(answer: Exclude<Answer, { kind: "exited" }>): Outcome {
  if (answer.kind === "missing") return { kind: "missing" };
  if (answer.kind === "slow") return { kind: "slow", ms: answer.ms };
  return { kind: "failed", code: answer.code };
}

/**
 * A non-zero exit: 2 is the CLI's usage error (unknown command or option), what a launcher of another release or
 * another program answers, so the fix is a matching release; anything else, or a kill (null), is a failure.
 */
function exitOutcome(code: number | null): Outcome {
  if (code === 2) return { kind: "unknown" };
  return { kind: "failed", code: code === null ? "killed" : `exit ${code}` };
}

/** The first line of stdout as JSON, or undefined when it is not JSON. */
function parseLine(stdout: string): unknown {
  try {
    return JSON.parse(stdout.split("\n", 1)[0] ?? "");
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The fields of `status --json` schema 1 that /agent-whisker reads, each of the type that schema gives it. */
type Status = {
  initialised: boolean;
  device: string | null;
  project: { id: string } | null;
  index: { documents: number } | null;
  error: string | null;
};

function isStatus(value: unknown): value is Status {
  if (!isRecord(value) || value.schema !== 1 || typeof value.initialised !== "boolean") return false;
  const { device, project, index, error } = value;
  return (
    (device === null || typeof device === "string") &&
    (project === null || (isRecord(project) && typeof project.id === "string")) &&
    (index === null || (isRecord(index) && typeof index.documents === "number")) &&
    (error === null || typeof error === "string")
  );
}

/** The notice for an outcome, shared by session_start and the command. */
function noticeFor(outcome: Outcome, deps: ExtensionDeps): { message: string; type: "info" | "warning" | "error" } {
  switch (outcome.kind) {
    case "ready":
      return { message: outcome.message, type: "info" };
    case "not-initialised":
      return {
        message: `${NAME}: the data directory is not initialised; run: ${NAME} init (NotAStore)`,
        type: "warning",
      };
    case "missing":
      return {
        message: `${NAME}: the ${deps.launcher} command is not on the PATH pi was started with; install ${NAME}, or add the directory of its launcher (~/.local/bin by default) to PATH`,
        type: "warning",
      };
    case "slow":
      return {
        message: `${NAME}: the ${deps.launcher} command did not answer within ${outcome.ms / 1000} seconds`,
        type: "warning",
      };
    case "unknown":
      return {
        message: `${NAME}: the ${deps.launcher} command answered in a form this extension does not know; update ${NAME} and this extension to the same release`,
        type: "warning",
      };
    case "failed":
      return { message: `${NAME}: the check failed (${outcome.code})`, type: "error" };
  }
}

/** Call ctx.ui.notify; swallow UI errors because no alternate reporting channel exists. */
function notify(ctx: PiContext, notice: { message: string; type: "info" | "warning" | "error" }): void {
  try {
    ctx.ui.notify(notice.message, notice.type);
  } catch {
    // UI failures have no alternate reporting channel.
  }
}

/**
 * Factory pi loads: the launcher and taskstate by their names on the PATH of pi's process. The start check waits 5
 * seconds: `nudge --json` opens no database and takes no lock, about 100 ms, and 5 seconds is what the Claude Code
 * plugin's hooks get, as each hook child does here. /agent-whisker waits 10 seconds: `status --json` may wait 5 seconds
 * for a database lock held by maintenance, besides starting. A wait's child is killed 30 seconds past its own
 * --timeout: the command's own bound is that timeout plus one poll, which for --new may wait 5 seconds for a lock.
 * A stopped wait's child is killed 5 seconds after SIGTERM, the same lock wait (launchWait).
 */
export default createExtension({
  launcher: NAME,
  taskstate: "taskstate",
  env: process.env,
  limits: { check: 5_000, command: 10_000, hook: 5_000, wait: 30_000, stop: 5_000 },
});
