// It imports only Node's own modules, so a Git or npm install resolves no dependency and pi's Node does not matter.
// pi awaits every handler in turn with no timeout, and a throw in tool_call blocks the call: handlers never throw or
// reject, and every child has a bound past which it is killed and its answer dropped.
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

const NAME = "agent-whisker";

/** System-prompt sections are XML tags, so [a-z][a-z0-9_-]*. */
const SECTION = NAME.replaceAll("-", "_");
const TASK_SECTION = `${SECTION}_task`;

/** Matches taskstate's SAFE_ID and AGENT_TYPE. */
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

/** A refusal throws an error whose code is its reason, as a failed start. */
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

/** A longer answer is not one this extension knows. */
const MAX_ANSWER_BYTES = 64 * 1024;

const WAIT_TIMEOUT_S = 600;
const WAIT_TIMEOUT_MAX_S = 7_200;
const HARNESSES = ["claude", "codex", "pi", "antigravity", "dsh"] as const;

/** readOnlyHint, as the MCP server's tools declare it, lets a permission extension pass it unasked. */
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

const WAIT_ARGUMENTS = "Give session (and quiet), or new: true (and harness), or stop: true.";

/**
 * cwd is the session directory, not process cwd, which can differ. sessionManager.getSessionId() throws on a context pi
 * has replaced. ui.notify is invisible in pi print/JSON modes.
 */
export type PiContext = {
  cwd: string;
  sessionManager: { getSessionId(): string };
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
};

/**
 * The optional fields keep older pi versions, which omit them, compatible. before_agent_start's sections are built
 * afresh by pi for each run; tool_call's input is mutable, and the tool runs input as the handlers leave it.
 */
export type PiEvents = {
  session_start: { type: "session_start"; reason: "startup" | "reload" | "new" | "resume" | "fork" };
  before_agent_start: { type: "before_agent_start"; systemPromptOptions: { sections: Record<string, string> } };
  tool_call: { type: "tool_call"; toolName: string; input: Record<string, unknown> };
  agent_settled: { type: "agent_settled"; aborted?: boolean };
  session_shutdown: { type: "session_shutdown"; reason?: string };
};

export type PiHandler<E extends keyof PiEvents> = E extends "tool_call"
  ? (event: PiEvents[E], ctx: PiContext) => Promise<{ block: true; reason?: string } | undefined>
  : (event: PiEvents[E], ctx: PiContext) => Promise<void>;

type ToolResult = { content: { type: "text"; text: string }[]; details: undefined; isError?: boolean };

/**
 * sendMessage, while a run streams, is steered into that run (after the current tool calls, before the next model
 * request); while idle, triggerTurn starts a run. It throws once the runtime is stale (a session's replacement or a
 * reload).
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

type ExtensionDeps = {
  launcher: string;
  taskstate: string;
  env: NodeJS.ProcessEnv;
  limits: { check: number; command: number; hook: number; wait: number; stop: number };
};

type Outcome =
  | { kind: "ready"; message: string }
  | { kind: "not-initialised" }
  | { kind: "missing" }
  | { kind: "slow"; ms: number }
  | { kind: "unknown" }
  | { kind: "failed"; code: string };

type Answer =
  | { kind: "missing" }
  | { kind: "unstartable"; code: string }
  | { kind: "slow"; ms: number }
  | { kind: "exited"; code: number | null; stdout: string };

type Where = { sessionId: string; cwd: string };

type ViewSource = { log: string; binding: string; task: string | null; auto: boolean };
type Session = { where: Where; text: Promise<string>; view: string; views: Promise<void>; source?: ViewSource };

/**
 * The factory only registers, and starts no process, timer or read, since pi may call it only to list extensions.
 * /agent-whisker replies with identifiers and counts, never a project's name or a document's title.
 */
export function createExtension(options: Partial<ExtensionDeps> = {}): (pi: PiLike) => void {
  const deps: ExtensionDeps = {
    launcher: NAME,
    taskstate: "taskstate",
    env: process.env,
    limits: { check: 5_000, command: 10_000, hook: 5_000, wait: 30_000, stop: 5_000 },
    ...options,
  };
  return (pi) => {
    let startNoticeUsed = false;
    // A session_start replaces it, so an earlier session's late answers land in an object no handler reads any more.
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
      // A second session_start may pass the first guard while the check runs.
      if (outcome === null || startNoticeUsed) return;
      // Before notifying: even a swallowed notify failure counts as warned.
      startNoticeUsed = true;
      notify(ctx, noticeFor(outcome, deps));
    });

    pi.on("before_agent_start", async (event) => {
      const current = session;
      if (current === null) return;
      try {
        const text = await current.text;
        current.views = current.views.then(() => takeView(deps, current, "prompt"));
        await current.views;
        if (current !== session) return;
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
      if (current !== null) current.views = current.views.then(() => takeView(deps, current, "settled"));
    });
    pi.on("session_shutdown", async () => {
      waits.end();
      await nudge(deps);
    });
  };
}

/** stop(false) sends SIGTERM, and SIGKILL limits.stop later if the child is still alive. */
type Wait = { what: string; stop(now: boolean): void };

/**
 * A stopped wait sends nothing. end() kills every child not yet closed: pi may exit as soon as session_shutdown returns,
 * and the unref'd grace timers die with it, so SIGKILL sent before the return is what keeps a child from outliving pi. A
 * pi that ends without session_shutdown leaves the child to its own --timeout, with nobody reading its answer.
 */
function waitTool(
  deps: ExtensionDeps,
  pi: PiLike,
): { tool: Parameters<PiLike["registerTool"]>[0]; stop(): string | null; end(): void } {
  let running: Wait | null = null;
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

type WaitAsk = { args: string[]; timeoutS: number; what: string };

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
 * The real command sees SIGTERM at its next pause, after at most a store open that may wait 5 seconds for a lock; a
 * stopped wait's answer is dropped, so killing it past limits.stop loses nothing but a read. Neither timer holds pi's
 * exit.
 */
function launchWait(
  deps: ExtensionDeps,
  ask: WaitAsk,
  ended: (wait: Wait, text: string | null) => void,
): { wait: Wait; started: Promise<string | null> } {
  const boundMs = ask.timeoutS * 1000 + deps.limits.wait;
  let child: ChildProcess | null = null;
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

function openSession(deps: ExtensionDeps, ctx: PiContext): Session | null {
  const where = whereOf(ctx);
  if (where === null) return null;
  const text = hookOut(deps, deps.launcher, ["hook", "pi"], hookInput("SessionStart", where)).then((out) =>
    out.trimEnd(),
  );
  const session: Session = { where, text, view: "", views: Promise.resolve() };
  session.views = takeView(deps, session, "start");
  return session;
}

function fileStamp(file: string, maxBytes = Number.POSITIVE_INFINITY): string {
  const s = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!s?.isFile() || s.size > maxBytes) return "";
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

function viewSource({ env }: ExtensionDeps, session: Session): ViewSource | undefined {
  const id = session.where.sessionId;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return;
  try {
    const given = env.AGENT_WHISKER_TASK_HOME ?? "";
    const user = env[process.platform === "win32" ? "USERPROFILE" : "HOME"];
    const home = isAbsolute(given) ? given : join(user || homedir(), ".local", "state", "agent-whisker-task");
    const log = join(home, "state.jsonl");
    const file = join(home, "sessions", `${id}.json`);
    const state = `${log}:${fileStamp(log)}`;
    const binding = fileStamp(file, MAX_ANSWER_BYTES);
    if (session.source?.log === state && session.source.binding === binding) return session.source;
    const data = binding && parseLine(readFileSync(file, "utf8"));
    const task = isRecord(data) && typeof data.task === "string" ? data.task : null;
    return { log: state, binding, task, auto: isRecord(data) && data.auto === true };
  } catch {
    return;
  }
}

async function takeView(
  deps: ExtensionDeps,
  session: Session,
  phase: "start" | "settled" | "prompt" | "retry",
  ms = deps.limits.hook,
): Promise<void> {
  if (deps.env.AGENT_WHISKER_TASK_STATE !== "on") return;
  const before = viewSource(deps, session);
  if (phase === "prompt" && (!before || before === session.source)) return;
  const input = hookInput("SessionStart", session.where, phase === "start" ? {} : { taskstate_refresh: true });
  const deadline = performance.now() + ms;
  const answer = await run(deps.taskstate, ["hook", "session-start", "pi"], { env: deps.env, input, ms });
  // A missing hook at startup must not hold the first prompt twice.
  if (answer.kind !== "exited" || answer.code !== 0) {
    if (phase === "start" && before) session.source = before;
    return;
  }
  if (before) session.source = before;
  const view = hookAnswer(answer.stdout)?.additionalContext;
  session.view = typeof view === "string" ? view : "";
  const after = viewSource(deps, session);
  if (!before || !after || before === after) return;
  // The hook rewrites its binding, sometimes adopting a task. A concurrent journal write or explicit attach still counts.
  if (before.log === after.log && (before.task === after.task || after.auto || (!after.task && !session.view))) {
    session.source = after;
  } else if (phase === "prompt") {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining > 0) await takeView(deps, session, "retry", remaining);
  }
}

/** Never rejects: pi blocks a call whose handler throws. */
async function nameWriter(
  deps: ExtensionDeps,
  event: PiEvents["tool_call"],
  ctx: PiContext,
): ReturnType<PiHandler<"tool_call">> {
  try {
    if (deps.env.AGENT_WHISKER_TASK_STATE !== "on" || event.toolName !== "bash") return undefined;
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

/** A replaced context throws. */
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

function hookInput(event: string, where: Where, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ hook_event_name: event, session_id: where.sessionId, cwd: where.cwd, ...extra });
}

async function hookOut(deps: ExtensionDeps, program: string, args: readonly string[], input: string): Promise<string> {
  const answer = await run(program, args, { env: deps.env, input, ms: deps.limits.hook });
  return answer.kind === "exited" && answer.code === 0 ? answer.stdout : "";
}

function hookAnswer(stdout: string): Record<string, unknown> | null {
  const value = parseLine(stdout);
  return isRecord(value) && isRecord(value.hookSpecificOutput) ? value.hookSpecificOutput : null;
}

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

/** Losing a nudge costs nothing: the service runs a pass every 60 seconds. */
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

/** Never rejects; a child that stops reading its stdin is ignored. */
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

function startFailure(error: unknown): Answer {
  const code = errorCode(error);
  return code === "ENOENT" ? { kind: "missing" } : { kind: "unstartable", code };
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "SpawnFailed";
}

function unanswered(answer: Exclude<Answer, { kind: "exited" }>): Outcome {
  if (answer.kind === "missing") return { kind: "missing" };
  if (answer.kind === "slow") return { kind: "slow", ms: answer.ms };
  return { kind: "failed", code: answer.code };
}

/**
 * 2 is the CLI's usage error, what a launcher of another release or another program answers, so the fix is a matching
 * release.
 */
function exitOutcome(code: number | null): Outcome {
  if (code === 2) return { kind: "unknown" };
  return { kind: "failed", code: code === null ? "killed" : `exit ${code}` };
}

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

function notify(ctx: PiContext, notice: { message: string; type: "info" | "warning" | "error" }): void {
  try {
    ctx.ui.notify(notice.message, notice.type);
  } catch {
    // UI failures have no alternate reporting channel.
  }
}

export default createExtension();
