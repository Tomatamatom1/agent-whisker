// `agent-whisker hook <host>`: run by a host's hook (or by agent-whisker's pi extension or dsh plugin) with that host's
// JSON on stdin, it prints what the host adds to the model's context, the lines of pointer.ts and, for the hosts that
// show the server's instructions only in part, the lines every program is told, or nothing. Decisions:
// - **Nothing on stdout or stderr and exit 0 whenever there is nothing to say or anything fails** (a store that does
//   not open or is newer than this code, input it cannot use, a program that is off, a bug; for Claude Code and
//   Antigravity no session index): a hook never breaks or slows its host. Only a usage error (an unknown host, checked
//   before stdin is read) exits 2. One exception: at a Claude Code, Codex or Antigravity session's start, a data
//   directory that is not initialised gets a notice the person sees and the model does not (the adapter's
//   uninitialised; pi's extension gives its own, and for dsh `doctor` says it): init's advice where init would create
//   the store (core's initCreatesStore), core's message where it would refuse the directory.
// - **A prompt's line has a budget**, 300 ms from the process's start unless AGENT_WHISKER_PROMPT_POINTER gives another,
//   as the user waits for it; its one write is the session's state of the pairs said, under run/hook/ (pointer.ts).
// - It reads process.stdin directly, as mcp does (Host cannot read stdin), for at most INPUT_MS and INPUT_BYTES.
//   needsStore and checksIntegrity are false: no data directory is a silent case, and the store opens as MCP opens it.
// - One adapter per host in HOSTS, keyed by core's session-source ids, the decision host-neutral; an event an adapter
//   does not map is a silent case. A call is spelled with the tool prefix of the host's client row (clients.ts).
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  HARNESSES,
  type Harness,
  initCreatesStore,
  isPlainObject,
  oneLine,
  probeStore,
  StoreError,
} from "@agent-whisker/core";
import { type Command, type CommandContext, displayField, EXIT, parseCommandArgs, UsageError } from "../command.ts";
import { isOff } from "../install/agents.ts";
import { CLIENT } from "../install/clients.ts";
import { LAUNCHER_NAME, SERVER_NAME } from "../install/external.ts";
import { UNIT_LINES } from "../install/rules.ts";
import {
  type PointerAsk,
  type PointerEvent,
  PROMPT_LINES,
  pointer,
  promptPointer,
  remember,
  saidIn,
} from "../pointer.ts";
import { withStore } from "../store-access.ts";

/** How long the input may take to arrive, and how large it may be. */
const INPUT_MS = 2_000;
const INPUT_BYTES = 16 * 1024 * 1024;

/**
 * The switch and budget of a prompt's line: `off` (in any case, spaces around it ignored), which the plugin's shell
 * line also tests before node starts, or a whole number of milliseconds from PROMPT_BUDGET_RANGE.
 */
const PROMPT_POINTER_ENV = "AGENT_WHISKER_PROMPT_POINTER";

/**
 * A prompt's line is given only when it is decided this many milliseconds after the process started, unless
 * PROMPT_POINTER_ENV gives another budget: its whole time is the user's wait before the model sees the prompt.
 */
const PROMPT_BUDGET_MS = 300;
const PROMPT_BUDGET_RANGE = { min: 50, max: 5000 } as const;

/**
 * The budget of a prompt's line in milliseconds for value, PROMPT_POINTER_ENV as the environment gives it: null for
 * `off` (no line), the whole number value is when it lies in PROMPT_BUDGET_RANGE (spaces around it ignored), and
 * PROMPT_BUDGET_MS for anything else, a missing value included. Pure.
 */
export function promptBudget(value: string | undefined): number | null {
  const given = (value ?? "").trim();
  if (given.toLowerCase() === "off") return null;
  const ms = /^[0-9]{1,5}$/.test(given) ? Number(given) : Number.NaN;
  return ms >= PROMPT_BUDGET_RANGE.min && ms <= PROMPT_BUDGET_RANGE.max ? ms : PROMPT_BUDGET_MS;
}

/**
 * A host, whose input carries the native ids of the session source it is HOSTS's entry of: the map from its parsed
 * input to what pointer takes (null: not an event or an input to answer), and the bytes it reads from stdout for the
 * lines pointer gave, which are none when no earlier main session is in scope or there is no usable session index ("":
 * say nothing).
 */
type Adapter = {
  ask(input: Record<string, unknown>): Omit<PointerAsk, "harness"> | null;
  output(input: Record<string, unknown>, lines: readonly string[]): string;
  /**
   * What it prints at session start when the data directory is not initialised, for the notice text (NOT_INITIALISED,
   * or `<server>: NotAStore: <core's message>` where init would refuse the directory); left out, nothing.
   */
  uninitialised?: (text: string) => string;
};

/** The listing call's arguments, the same for every host. */
const LISTING = JSON.stringify({ project: true });

/** The notice to the person when the data directory is not initialised, the same words in every host. */
const NOT_INITIALISED = `${SERVER_NAME}: the data directory is not initialised; run: ${LAUNCHER_NAME} init`;

/**
 * What a host whose input is snake_case (`hook_event_name`, `session_id`, `cwd`, absolute) asks: the event its event
 * name maps to in events, with the call call(event, cwd) gives; null for any other event or input.
 */
function snakeAsk(
  input: Record<string, unknown>,
  events: Readonly<Record<string, PointerEvent>>,
  call: (event: PointerEvent, cwd: string) => string,
): Omit<PointerAsk, "harness"> | null {
  const name = input.hook_event_name;
  const event = typeof name === "string" && Object.hasOwn(events, name) ? events[name] : undefined;
  const { cwd, session_id: nativeId } = input;
  if (event === undefined || typeof cwd !== "string" || !isAbsolute(cwd) || typeof nativeId !== "string") return null;
  return { event, cwd, nativeId, call: call(event, cwd) };
}

/**
 * The text Codex and pi put in front of their model: the rule block's first, second, fourth and fifth lines
 * (UNIT_LINES, the lines every program is told, in the instructions' words), then the start line when there is one,
 * one a line, as plain text. The lines hold without a session index, so they are given before the first session sync
 * too, whenever the store opens.
 */
function unitText(lines: readonly string[]): string {
  return `${[...UNIT_LINES, ...lines].join("\n")}\n`;
}

/**
 * Claude Code: SessionStart (every source: startup, resume, clear, compact, fork), SubagentStart and UserPromptSubmit,
 * whose input carries session_id (the native id of its Claude Code session; at SubagentStart the main session's), cwd
 * and hook_event_name, and at UserPromptSubmit the prompt, a string (anything else: nothing); which subagent types get
 * the line is the plugin's matcher, not this adapter's. The lines go out as
 * `{"hookSpecificOutput":{"hookEventName","additionalContext"}}`, which each of these events adds to the model's
 * context (https://code.claude.com/docs/en/hooks); none, nothing.
 * The call: at start the bare name, as tools/list gives it; at a subagent's start and at a prompt the full name Claude
 * Code gives a server registered as SERVER_NAME (its row's tools prefix), the only name a subagent holding deferred
 * tools has for it, and the one the main session's model calls the tool by. Registered under another name or reached
 * through a gateway, a model holds no tool of that name.
 */
const CLAUDE: Adapter = {
  ask(input) {
    const events = { SessionStart: "start", SubagentStart: "subagent", UserPromptSubmit: "prompt" } as const;
    const asked = snakeAsk(input, events, (event) =>
      event === "start"
        ? `session_search ${LISTING}`
        : `${CLIENT.claude.tools}session_search${event === "subagent" ? ` ${LISTING}` : ""}`,
    );
    if (asked?.event !== "prompt") return asked;
    return typeof input.prompt === "string" ? { ...asked, prompt: input.prompt } : null;
  },
  output(input, lines) {
    if (lines.length === 0) return "";
    const out = { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: lines.join("\n") } };
    return `${JSON.stringify(out)}\n`;
  },
  // systemMessage reaches the person, not the model (https://code.claude.com/docs/en/hooks).
  uninitialised: (text) => `${JSON.stringify({ systemMessage: text })}\n`,
};

/**
 * Codex: SessionStart (every source; it runs again after a compaction), whose input carries session_id (the root
 * session's id, the rollout's own), cwd and hook_event_name. Plain stdout becomes a developer message; stdout that
 * looks like JSON would be read as Codex's hook answer, which this text never does (unitText starts with the server's
 * name). A subagent's start is not answered: a Codex child inherits its parent's history, start text included. The
 * call is the tool's full name in Codex, its row's tools prefix: the server's name with every character other than a
 * letter, a digit or `_` turned into `_` (observed: `mcp__agent_whisker__session_search`).
 */
const CODEX: Adapter = {
  ask: (input) => snakeAsk(input, { SessionStart: "start" }, () => `${CLIENT.codex.tools}session_search ${LISTING}`),
  output: (_input, lines) => unitText(lines),
  // A JSON answer's systemMessage is shown to the person as a warning; only plain stdout and additionalContext reach the
  // model, and this answer has neither (https://learn.chatgpt.com/docs/hooks; rust-v0.172.0
  // codex-rs/hooks/src/events/session_start.rs).
  uninitialised: (text) => `${JSON.stringify({ systemMessage: text })}\n`,
};

/**
 * pi: the extension's SessionStart object (`hook_event_name`, `session_id`, pi's session id, and `cwd`, the session's
 * directory); the text, trimmed at its end, becomes the system-prompt section the extension sets at each run
 * (packages/pi-extension). The call is spelled as a code-mode script names the tool, with its row's tools prefix, as
 * Codex spells it.
 */
const PI: Adapter = {
  ask: (input) => snakeAsk(input, { SessionStart: "start" }, () => `${CLIENT.pi.tools}session_search ${LISTING}`),
  output: (_input, lines) => unitText(lines),
};

/**
 * Antigravity (agy): SessionStart, whose input is camelCase (`hookEventName`, `conversationId`, the conversation's id,
 * and `cwd`). The start line goes out as one step, `{"injectSteps":[{"systemMessage":{"systemMessage":<line>}}]}`; the
 * plugin's always-on rule file gives the lines every program is told, so none is repeated here, and without a line
 * nothing is said. agy lists the server's tools by name only, so the call is spelled for its generic `call_mcp_tool`.
 */
const ANTIGRAVITY: Adapter = {
  ask(input) {
    const { hookEventName, conversationId: nativeId, cwd } = input;
    if (hookEventName !== "SessionStart" || typeof cwd !== "string" || !isAbsolute(cwd)) return null;
    if (typeof nativeId !== "string") return null;
    const call = { ServerName: SERVER_NAME, ToolName: "session_search", Arguments: { project: true } };
    return { event: "start", cwd, nativeId, call: `call_mcp_tool ${JSON.stringify(call)}` };
  },
  output(_input, lines) {
    if (lines.length === 0) return "";
    return `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: lines.join("\n") } }] })}\n`;
  },
  // A step's metadata.user_markdown is shown to the person, and the model gets only its systemMessage, here empty (the
  // hooks documentation agy 1.5.18 ships). Not an errorMessage step, which would make an `agy -p` run exit non-zero.
  uninitialised: (text) =>
    `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: "", metadata: { user_markdown: text } } }] })}\n`,
};

/**
 * dsh (DeepSeek Harness): the SessionStart object agent-whisker's plugin gives at a root session's start
 * (packages/dsh-plugin: `hook_event_name`, `session_id`, the root session's id, and `cwd`, its directory). dsh's model
 * has the server's instructions in full, as Claude Code's does, so the start line alone goes out, as plain text, which
 * the plugin keeps as a context of that session; none, nothing. The call is dsh's full tool name (its row's tools
 * prefix) with the session's directory, not `project: true`: dsh starts one server per process in the process's
 * directory, so the server of a Web or desktop host, which runs sessions of many directories, answers `project: true`
 * for its own directory (session-wait.ts spells its listing the same way). The line counts what that call lists (the
 * directory scope).
 */
const DSH: Adapter = {
  ask(input) {
    const asked = snakeAsk(
      input,
      { SessionStart: "start" },
      (_event, cwd) => `${CLIENT.dsh.tools}session_search ${JSON.stringify({ cwd })}`,
    );
    return asked === null ? null : { ...asked, scope: "directory" };
  },
  output: (_input, lines) => (lines.length === 0 ? "" : `${lines.join("\n")}\n`),
};

/** The adapters by session-source id: one for each of core's ids, which the type holds it to. */
const HOSTS: Readonly<Record<Harness, Adapter>> = Object.freeze({
  claude: CLAUDE,
  codex: CODEX,
  pi: PI,
  antigravity: ANTIGRAVITY,
  dsh: DSH,
});

/** The `hook` entry in the command table. */
export const hookCommand: Command = {
  name: "hook",
  summary: "Answer a host's hook (stdin) with a pointer to the sessions recorded here, or nothing",
  usage: `agent-whisker hook ${HARNESSES.join("|")}`,
  needsStore: false,
  checksIntegrity: false,
  async run(ctx) {
    const { positionals } = parseCommandArgs(ctx.args, {}, { min: 1, max: 1 });
    const name = positionals[0] ?? "";
    const harness = HARNESSES.find((id) => id === name);
    if (harness === undefined) {
      throw new UsageError(`unknown host '${displayField(name)}'; the hosts are ${HARNESSES.join(", ")}`);
    }
    const adapter = HOSTS[harness];
    const raw = await readInput(process.stdin);
    try {
      const input: unknown = JSON.parse(raw);
      if (!isPlainObject(input)) return EXIT.ok;
      const asked = adapter.ask(input);
      if (asked === null) return EXIT.ok;
      const ask: PointerAsk = { ...asked, harness };
      // The host program itself is off for agent-whisker: its hook says nothing.
      if (!ctx.agents.ok || isOff(ctx.agents, harness)) return EXIT.ok;
      const notice = adapter.uninitialised !== undefined && ask.event === "start" ? uninitialised(ctx.home) : null;
      if (adapter.uninitialised !== undefined && notice !== null) {
        ctx.host.out(adapter.uninitialised(notice));
        return EXIT.ok;
      }
      if (ask.event === "prompt") {
        answerPrompt(ctx, adapter, input, ask);
        return EXIT.ok;
      }
      const lines = withStore(ctx, (store) => pointer(store, ask));
      const out = adapter.output(input, lines);
      if (out !== "") ctx.host.out(out);
    } catch {
      // Silent by contract: whatever failed, the host goes on without a line.
    }
    return EXIT.ok;
  },
};

/**
 * A prompt's answer: nothing when PROMPT_POINTER_ENV (read through the Host) is off, or once PROMPT_LINES lines were
 * said in the session (saidIn, read before the store opens), else promptPointer's line when it is decided within the
 * budget (promptBudget) of the process's start (performance.now(), whose origin is that start), after the pair is
 * recorded (remember); a state that cannot be written is passed over and the line still given. Throws what withStore
 * and promptPointer throw; the caller says nothing then.
 */
function answerPrompt(ctx: CommandContext, adapter: Adapter, input: Record<string, unknown>, ask: PointerAsk): void {
  const budget = promptBudget(ctx.host.env[PROMPT_POINTER_ENV]);
  if (budget === null) return;
  const said = saidIn(ctx.home, ask);
  if (said.length >= PROMPT_LINES) return;
  const overdue = () => performance.now() > budget;
  const found = withStore(ctx, (store) => promptPointer(store, ask, { said, overdue }));
  if (found === null || overdue()) return;
  try {
    remember(ctx.home, ask, [...said, found.pair], ctx.host.now());
  } catch {
    // The state is the hook's own small file: without it the pair may be said again, which costs one line.
  }
  ctx.host.out(adapter.output(input, [found.line]));
}

/**
 * The notice for home when it is not an initialised data directory, as doctor's store row tells one (absent, or
 * without a store's layout), or null when it is: NOT_INITIALISED where init would create the store there (core's
 * initCreatesStore), otherwise `<server>: NotAStore: <core's message>` (a directory holding other files, which init
 * refuses). A layout that fails otherwise counts as initialised, and the open that follows decides. Reads without a
 * lock.
 */
function uninitialised(home: string): string | null {
  if (!existsSync(home) && initCreatesStore(home)) return NOT_INITIALISED;
  try {
    probeStore({ home });
    return null;
  } catch (error) {
    if (!(error instanceof StoreError && error.code === "NotAStore")) return null;
    return initCreatesStore(home) ? NOT_INITIALISED : `${SERVER_NAME}: NotAStore: ${oneLine(error.message)}`;
  }
}

/**
 * The whole of stream as UTF-8 once it ends, or "" when it errs, runs past INPUT_BYTES or does not end within
 * INPUT_MS; in the last two cases it is destroyed, so the process can exit. Never rejects.
 */
function readInput(stream: NodeJS.ReadStream): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (text: string, stop: boolean): void => {
      clearTimeout(timer);
      if (stop) stream.destroy();
      resolve(text);
    };
    const timer = setTimeout(() => finish("", true), INPUT_MS);
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > INPUT_BYTES) finish("", true);
      else chunks.push(chunk);
    });
    stream.on("end", () => finish(Buffer.concat(chunks).toString("utf8"), false));
    stream.on("error", () => finish("", false));
  });
}
