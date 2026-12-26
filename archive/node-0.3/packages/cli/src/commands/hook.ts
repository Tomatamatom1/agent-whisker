// `agent-whisker hook <host>` prints what the host adds to the model's context.
// - Nothing on stdout or stderr and exit 0 whenever there is nothing to say or anything fails: a hook never breaks or
//   slows its host. Only a usage error (checked before stdin is read) exits 2. One exception: at a session's start, a
//   data directory that is not initialised gets a notice the person sees and the model does not.
// - It reads process.stdin directly, as mcp does: Host cannot read stdin.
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
  pointer,
  promptLines,
  promptPointer,
  remember,
  saidIn,
} from "../pointer.ts";
import { withStore } from "../store-access.ts";

const INPUT_MS = 2_000;
const INPUT_BYTES = 16 * 1024 * 1024;

/** `off` is also tested by the plugin's shell line before node starts. */
const PROMPT_POINTER_ENV = "AGENT_WHISKER_PROMPT_POINTER";

/** Its whole time is the user's wait before the model sees the prompt. */
const PROMPT_BUDGET_MS = 1000;
const PROMPT_BUDGET_RANGE = { min: 50, max: 5000 } as const;

export function promptBudget(value: string | undefined): number | null {
  const given = (value ?? "").trim();
  if (given.toLowerCase() === "off") return null;
  const ms = /^[0-9]{1,5}$/.test(given) ? Number(given) : Number.NaN;
  return ms >= PROMPT_BUDGET_RANGE.min && ms <= PROMPT_BUDGET_RANGE.max ? ms : PROMPT_BUDGET_MS;
}

/** output gives "" (say nothing) when no earlier main session is in scope or there is no usable session index. */
type Adapter = {
  ask(input: Record<string, unknown>): Omit<PointerAsk, "harness"> | null;
  output(input: Record<string, unknown>, lines: readonly string[]): string;
  uninitialised?: (text: string) => string;
};

const LISTING = JSON.stringify({ project: true });

const NOT_INITIALISED = `${SERVER_NAME}: the data directory is not initialised; run: ${LAUNCHER_NAME} init`;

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
 * Codex and pi show the server's instructions only in part, so they get the lines every program is told. The lines
 * hold without a session index, so they are given before the first session sync too.
 */
function unitText(lines: readonly string[]): string {
  return `${[...UNIT_LINES, ...lines].join("\n")}\n`;
}

/**
 * Claude Code (https://code.claude.com/docs/en/hooks): additionalContext reaches the model at each of these events.
 * Which subagent types get the line is the plugin's matcher. At a subagent's start and at a prompt the call uses the
 * full name Claude Code gives a server registered as SERVER_NAME: the only name a subagent holding deferred tools has
 * for it. Registered under another name or reached through a gateway, a model holds no tool of that name.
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
 * Codex: SessionStart runs again after a compaction. Plain stdout becomes a developer message; stdout that looks like
 * JSON would be read as Codex's hook answer, which this text never is (unitText starts with the server's name). A
 * subagent's start is not answered: a Codex child inherits its parent's history, start text included. The tool's full
 * name turns every character other than a letter, a digit or `_` into `_` (observed:
 * `mcp__agent_whisker__session_search`).
 */
const CODEX: Adapter = {
  ask: (input) => snakeAsk(input, { SessionStart: "start" }, () => `${CLIENT.codex.tools}session_search ${LISTING}`),
  output: (_input, lines) => unitText(lines),
  // A JSON answer's systemMessage is shown to the person as a warning; only plain stdout and additionalContext reach the
  // model, and this answer has neither (https://learn.chatgpt.com/docs/hooks; rust-v0.172.0
  // codex-rs/hooks/src/events/session_start.rs).
  uninitialised: (text) => `${JSON.stringify({ systemMessage: text })}\n`,
};

const PI: Adapter = {
  ask: (input) => snakeAsk(input, { SessionStart: "start" }, () => `${CLIENT.pi.tools}session_search ${LISTING}`),
  output: (_input, lines) => unitText(lines),
};

/**
 * Antigravity (agy): the plugin's always-on rule file gives the lines every program is told, so none is repeated here.
 * agy lists the server's tools by name only, so the call is spelled for its generic `call_mcp_tool`.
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
 * dsh (DeepSeek Harness): its model has the server's instructions in full, so the start line alone goes out. The call
 * passes the session's directory, not `project: true`: dsh starts one server per process in the process's directory,
 * so a Web or desktop host's server, which runs sessions of many directories, would answer for its own directory.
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

const HOSTS: Readonly<Record<Harness, Adapter>> = Object.freeze({
  claude: CLAUDE,
  codex: CODEX,
  pi: PI,
  antigravity: ANTIGRAVITY,
  dsh: DSH,
});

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

/** A state that cannot be written is passed over and the line still given. */
function answerPrompt(ctx: CommandContext, adapter: Adapter, input: Record<string, unknown>, ask: PointerAsk): void {
  const budget = promptBudget(ctx.host.env[PROMPT_POINTER_ENV]);
  if (budget === null) return;
  const said = saidIn(ctx.home, ask);
  if (said.length >= promptLines(ask.prompt ?? "")) return;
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
 * A layout that fails otherwise counts as initialised, and the open that follows decides.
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

/** On overrun the stream is destroyed, so the process can exit. Never rejects. */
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
