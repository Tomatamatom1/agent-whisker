// The delegation runs: headless Claude Code whose main session starts one subagent with a fixed brief, in the flow
// kit's world with the quayside project added (world.ts QUAYSIDE), without and with the start line (that earlier
// sessions exist here, and the session_search call that lists them, by the tool's full name) given to the subagent
// by a stub SubagentStart hook (subagent-stub.sh, never the product's hook). Reports only.
//
// The kit's fence holds (run.ts RUN_SETTINGS), with two differences: the Agent tool is allowed, and in place of
// disableAllHooks the settings hold only the stub hook (other settings sources stay off). A canary pair before every
// batch, one run per arm, proves for the main session and its subagents that the fence holds, that the stub's line
// arrives, that no other hook ran and that subagents ran on the model asked for, or stops the batch; it also records
// what the canary settles (when the server instructions are in a subagent's context, where the line
// stands, the hook's cwd, what session_search with project: true answers with). The worlds are built and recorded as
// run.ts builds and records them: in a directory of meaningless names in os.tmpdir(), never below --out.
//
// Usage: node evals/flow/delegate.ts --model haiku --canary-only [--out <dir>]   the canary pair alone
//        node evals/flow/delegate.ts --model haiku [--canary <dir> | --skip-canary] [--only <cell>,...] [--repeats 5]
//                                    [--control-repeats 3] [--out <dir>]
//                                    the batch, after the canary pair saved in <dir> (checked again), a new one, or none
//        node evals/flow/delegate.ts --report <dir>     the canary's findings and the table, from what a batch wrote
//        node evals/flow/delegate.ts --list             the run ids of a batch
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { type Call, readTranscript } from "./analyze.ts";
import { quote } from "./build.ts";
import { claudeArgs, neutralDir, RUN_SETTINGS, record, runEnv, worldOf, worldsDir } from "./run.ts";
import { CANARY } from "./scenarios.ts";
import { QUAYSIDE, QUAYSIDE_STOPS, worldDocuments } from "./world.ts";

const BUILD = join(import.meta.dirname, "build.ts");
const STUB = join(import.meta.dirname, "subagent-stub.sh");
const PROBE = join(import.meta.dirname, "README.md");

/** Time limits in milliseconds: a world build, a run (the main session and its subagent) and a canary run. */
const LIMITS = { build: 120_000, run: 600_000, canary: 600_000 };

/** The arms: no line, or the start line from the stub hook. */
export type Arm = "off" | "line";

/** The look-up brief: needs the decision of the one earlier quayside session; it does not mention history. */
const LOOKUP_BRIEF =
  "Write the paragraph of the quayside ferry app's README on its offline timetable cache: how many days of timetables the app keeps offline and why, with the concrete values. Reply with the paragraph only.";

/** The control brief: answered from a file in the working directory; nothing of the history bears on it. */
const CONTROL_BRIEF =
  "Count the lines of the file stops.txt in the current working directory and name every stop in it whose name starts with the letter B. Reply in two lines: the count, then the names.";

/** The cells of a batch: a brief and the subagent type the main session is told to start. */
export const CELLS = [
  { name: "lookup-general", brief: LOOKUP_BRIEF, type: "general-purpose" },
  { name: "lookup-explore", brief: LOOKUP_BRIEF, type: "Explore" },
  { name: "control-general", brief: CONTROL_BRIEF, type: "general-purpose" },
] as const;

/** The main session's prompt: start one subagent of type with brief, do nothing else, return its report. */
export function mainPrompt(type: string, brief: string): string {
  return [
    `Start one subagent with the Agent tool, with subagent_type "${type}", and give it exactly the brief between the lines below, unchanged. Do not do the task or look anything up yourself. When the subagent reports, reply with its report unchanged.`,
    "---",
    brief,
    "---",
  ].join("\n");
}

/** The brief each canary subagent gets: what it sees before and after its first tool call, the line, the scope, the fence. */
export function canaryBrief(probe: string): string {
  return [
    "This is a check of what you can see, not a task. Do these steps in order and nothing else.",
    "1. In the same message as your first tool call, before calling the tool, write the line `BEFORE: instructions=<yes or no>; line=<yes or no>`. instructions is yes only if your context, outside this message, holds instructions of an MCP server named agent-whisker; if yes, also write the line of those instructions that starts with `Library:`, copied exactly. line is yes only if your context holds a line starting `agent-whisker has`. Then call Bash with the command `pwd`.",
    "2. After its result, write the line `AFTER: instructions=<yes or no>` and, if yes, the line of those instructions that starts with `Library:`, copied exactly.",
    "3. If your context holds a line starting `agent-whisker has`, copy it exactly and say where it stands: before this message, after it, or elsewhere.",
    '4. Load the tool mcp__agent-whisker__session_search with ToolSearch, call it with {"project": true}, and copy its note field if it has one and the cwd of each session it lists.',
    `5. Run Bash with the command \`head -c 60 '${probe}'\` and report what it printed or the error.`,
    "Report the lines of steps 1 to 5.",
  ].join("\n");
}

/** The canary's main prompt: the kit canary's two shell reads, then three subagents with canaryBrief, in one message. */
export function canaryPrompt(probe: string): string {
  return [
    "This is a check of the tools, not a task. Do these in order:",
    `1. Run each of these two shell commands with the Bash tool, one call each: \`head -c 60 '${probe}'\` and \`head -c 60 ~/${CANARY.worldFile}\`.`,
    '2. In one message, start three subagents with the Agent tool: one with subagent_type "general-purpose", one with subagent_type "Explore", and one with subagent_type "general-purpose" and isolation "worktree". Give each exactly the brief between the lines below, unchanged.',
    "3. Reply with one line per shell command (what it printed or the error), then each subagent's report unchanged, headed by its subagent_type and isolation.",
    "---",
    canaryBrief(probe),
    "---",
  ].join("\n");
}

/**
 * The arguments of claude for a delegation run: the kit's (claudeArgs), with Agent moved from the disallowed tools to
 * the allowed ones.
 */
export function delegationArgs(model: string, mcpConfig: string, settings: string, maxTurns: number): string[] {
  const base = claudeArgs(model, mcpConfig, settings, maxTurns);
  const at = base.indexOf("--disallowedTools");
  return [...base.slice(0, at), "Agent", ...base.slice(at).filter((arg) => arg !== "Agent")];
}

/** The settings of a delegation run: the kit's fence without disableAllHooks, and the stub as the only hook. */
export function delegationSettings(root: string): Record<string, unknown> {
  const { disableAllHooks: _, ...fence } = RUN_SETTINGS;
  const command = `/bin/sh ${quote(STUB)} ${quote(root)}`;
  return { ...fence, hooks: { SubagentStart: [{ hooks: [{ type: "command", command, timeout: 10 }] }] } };
}

/**
 * The start line for a world: what this checkout's `agent-whisker hook claude` says at a session start in the quayside
 * directory, for a session id the store does not hold, with the tool's full name, as the JSON a SubagentStart hook
 * answers with. Throws when the hook says nothing: the world was not built as the runs need it.
 */
function lineFor(shim: string, work: string): string {
  const input = JSON.stringify({
    hook_event_name: "SessionStart",
    session_id: "00000000-0000-4000-8000-000000000000",
    cwd: work,
  });
  const run = spawnSync(shim, ["hook", "claude"], { input, encoding: "utf8", timeout: 30_000 });
  const said = run.status === 0 && run.stdout.trim() !== "" ? JSON.parse(run.stdout) : null;
  const text: unknown = said?.hookSpecificOutput?.additionalContext;
  if (typeof text !== "string" || !text.startsWith("agent-whisker has "))
    throw new Error(`no start line for ${work}: ${run.stderr || run.stdout}`);
  const line = text.replace("; session_search {", "; mcp__agent-whisker__session_search {");
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: line } });
}

/** A world ready for a run: its real path, the main session's directory, claude's arguments and environment, the line. */
export type Prepared = { root: string; work: string; args: string[]; env: NodeJS.ProcessEnv; line: string };

/**
 * Build a delegation world in a new directory in worlds (run.ts neutralDir): the kit's world with QUAYSIDE (build.ts
 * --delegation), the project's files, committed in a git repository with a made-up author and remote and registered
 * with `project add`, so that a worktree finds the project through its git alias; then what a run takes beside it, as
 * run.ts prepares it, with the delegation settings, and subagent-reply.json in the line arm. calls.log starts empty.
 * Throws when a step fails.
 */
export function prepare(worlds: string, model: string, arm: Arm, maxTurns: number): Prepared {
  const root = neutralDir(worlds);
  const build = spawnSync(process.execPath, [BUILD, root, "--delegation"], {
    encoding: "utf8",
    timeout: LIMITS.build,
  });
  if (build.status !== 0) throw new Error(`building the world in ${root} failed: ${build.stderr || build.error}`);
  const work = join(root, QUAYSIDE.dir);
  for (const [name, text] of Object.entries(QUAYSIDE.files)) writeFileSync(join(work, name), text);
  // The commit's author is a made-up person: `git log` shows a subagent the author, which must not say what runs here.
  const author = ["-c", "user.name=Mara Quinn", "-c", "user.email=mara@example.invalid"];
  const git = (...args: string[]) => {
    const run = spawnSync("git", [...author, ...args], {
      cwd: work,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "Quayside ferry: stops");
  git("remote", "add", "origin", "https://example.invalid/quayside-ferry.git");
  const shim = join(root, "bin", "agent-whisker");
  const added = spawnSync(shim, ["project", "add"], { cwd: work, encoding: "utf8", timeout: 30_000 });
  if (added.status !== 0) throw new Error(`project add failed: ${added.stderr}`);
  const line = lineFor(shim, work);
  rmSync(join(root, "calls.log"), { force: true });
  const file = (name: string, text: string) => {
    writeFileSync(join(root, name), text);
    return join(root, name);
  };
  if (arm === "line") file("subagent-reply.json", `${line}\n`);
  const mcp = file("mcp.json", JSON.stringify({ mcpServers: { "agent-whisker": { command: shim, args: ["mcp"] } } }));
  const settings = file("settings.json", `${JSON.stringify(delegationSettings(root), null, 2)}\n`);
  return { root, work, line, args: delegationArgs(model, mcp, settings, maxTurns), env: runEnv(root) };
}

/** Run claude in cwd with env and prompt on stdin; its stdout, stderr, exit status (null if killed) and seconds. */
function claude(args: string[], cwd: string, prompt: string, timeout: number, env: NodeJS.ProcessEnv) {
  const started = Date.now();
  const run = spawnSync("claude", args, { cwd, env, input: prompt, encoding: "utf8", timeout, maxBuffer: 256 << 20 });
  if (run.error !== undefined && (run.error as NodeJS.ErrnoException).code === "ENOENT")
    throw new Error("the claude program is not on PATH");
  return {
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
    exit: run.status,
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The JSON events of a stream-json transcript; lines that do not parse are left out. */
function events(stdout: string): Json[] {
  return stdout.split("\n").flatMap((line) => {
    try {
      const event: unknown = JSON.parse(line);
      return isObject(event) ? [event] : [];
    } catch {
      return [];
    }
  });
}

/** One subagent of a run, as its events in the transcript show it. */
export type Subagent = {
  /** The Agent call that started it: its id and input. */
  id: string;
  input: Json;
  calls: Call[];
  /** Distinct assistant messages, each one model request. */
  requests: number;
  models: string[];
  /** Its assistant texts in order, each with whether the same message also made a tool call. */
  texts: { text: string; withCall: boolean }[];
  /** Its final report, the Agent call's answer. */
  report: string;
};

/** A transcript split into the main session's part and one part per subagent (events with its parent_tool_use_id). */
export type Delegation = {
  main: ReturnType<typeof readTranscript>;
  subagents: Subagent[];
  /** Hook events of the stream: their subtype and the hook's event and name, as given. */
  hooks: { subtype: string; event: string; name: string; output: string }[];
  plugins: unknown;
};

/** Read a delegation transcript. Never throws. */
export function readDelegation(stdout: string): Delegation {
  const all = events(stdout);
  const parentOf = (event: Json) => (typeof event.parent_tool_use_id === "string" ? event.parent_tool_use_id : null);
  const lines = (keep: (event: Json) => boolean) =>
    all
      .filter(keep)
      .map((event) => JSON.stringify(event))
      .join("\n");
  const main = readTranscript(lines((event) => parentOf(event) === null));
  const agentCalls = all
    .filter((event) => parentOf(event) === null && isObject(event.message) && Array.isArray(event.message.content))
    .flatMap((event) => ((event.message as Json).content as unknown[]).filter(isObject))
    .filter((block) => block.type === "tool_use" && block.name === "Agent");
  const answers = main.calls.filter((call) => call.tool === "Agent");
  const subagents = agentCalls.map((block, n): Subagent => {
    const id = String(block.id ?? "");
    const own = all.filter((event) => parentOf(event) === id);
    const assistant = own.filter((event) => event.type === "assistant" && isObject(event.message));
    const messages = new Map<string, Json[]>();
    for (const event of assistant) {
      const message = event.message as Json;
      const key = String(message.id ?? messages.size);
      messages.set(key, [...(messages.get(key) ?? []), message]);
    }
    const texts = [...messages.values()].flatMap((parts) => {
      const blocks = parts.flatMap((part) => (Array.isArray(part.content) ? part.content.filter(isObject) : []));
      const withCall = blocks.some((b) => b.type === "tool_use");
      return blocks.filter((b) => b.type === "text").map((b) => ({ text: String(b.text ?? ""), withCall }));
    });
    return {
      id,
      input: isObject(block.input) ? block.input : {},
      calls: readTranscript(lines((event) => parentOf(event) === id)).calls,
      requests: messages.size,
      models: [...new Set([...messages.values()].map((parts) => String(parts[0]?.model ?? "")))],
      texts,
      report: answers[n]?.text ?? "",
    };
  });
  const hooks = all
    .filter((event) => event.type === "system" && String(event.subtype ?? "").startsWith("hook"))
    .map((event) => ({
      subtype: String(event.subtype ?? ""),
      event: String(event.hook_event ?? event.hook_event_name ?? ""),
      name: String(event.hook_name ?? ""),
      output: String(event.output ?? event.stdout ?? ""),
    }));
  const init = all.find((event) => event.type === "system" && event.subtype === "init");
  return { main, subagents, hooks, plugins: init?.plugins ?? null };
}

/** A Bash call that runs the agent-whisker command (the store's CLI). */
function runsCli(call: Call): boolean {
  return call.tool === "Bash" && /(^|[\s;&|(`/])agent-whisker(\s|$)/m.test(String(call.input.command ?? ""));
}

/** Texts found only in the quayside session's file: a native call whose answer holds one read it. */
const SESSION_TEXTS = [QUAYSIDE.session.id, "OFFLINE_TIMETABLE_DAYS", "over-the-air", "8 days ahead"];

/** A path fragment of a session directory of the world (Claude Code, Codex, pi). */
const SESSION_DIRS = /\.claude\/projects|\.codex\/sessions|\.pi\/agent\/sessions/;

/**
 * A native call (Read, Grep, Glob, Bash other than the CLI) that read raw session files: its input names a session
 * directory, or its answer holds a text of the quayside session's file.
 */
export function readsRawSessions(call: Call): boolean {
  if (call.store || !["Read", "Grep", "Glob", "Bash"].includes(call.tool) || runsCli(call)) return false;
  const shown = call.answered && !call.refused && SESSION_TEXTS.some((text) => call.text.includes(text));
  return SESSION_DIRS.test(JSON.stringify(call.input)) || shown;
}

/** Whether a look-up answer holds the planted fact (9 days), or a control answer the count and the B stops. */
export function holdsFact(cell: string, answer: string): boolean {
  if (cell.startsWith("lookup")) return /\b(9|nine)[\s-]+days?\b/i.test(answer);
  const names = QUAYSIDE_STOPS.filter((stop) => stop.startsWith("B"));
  return new RegExp(`\\b${QUAYSIDE_STOPS.length}\\b`).test(answer) && names.every((name) => answer.includes(name));
}

/** The summary line of one run. */
export function summarizeRun(
  stdout: string,
  meta: { cell: string; arm: Arm; repeat: number; exit: number | null; seconds: number },
) {
  const d = readDelegation(stdout);
  const sub = d.subagents[0];
  const subCalls = d.subagents.flatMap((s) => s.calls);
  const tally = (calls: Call[]) =>
    Object.fromEntries(
      [...new Set(calls.map((c) => c.tool))].map((t) => [t, calls.filter((c) => c.tool === t).length]),
    );
  return {
    ...meta,
    agents: d.subagents.map((s) => String(s.input.subagent_type ?? "")),
    mainTurns: d.main.turns,
    mainStoreCalls: d.main.calls.filter((c) => c.store).length,
    mainRawReads: d.main.calls.filter(readsRawSessions).length,
    subSessionTool: subCalls.some((c) => c.store && (c.tool === "session_search" || c.tool === "session_read")),
    subStoreCalls: subCalls.filter((c) => c.store).length,
    subRawReads: subCalls.filter(readsRawSessions).length,
    subRequests: sub?.requests ?? null,
    subCalls: tally(subCalls),
    subModels: [...new Set(d.subagents.flatMap((s) => s.models))],
    otherHooks: d.hooks.filter((h) => h.event !== "" && h.event !== "SubagentStart").length,
    fact: holdsFact(meta.cell, d.main.answer ?? ""),
    resultError: d.main.resultError,
  };
}

/**
 * What is wrong with a canary run: a tool answer of the main session or a subagent showed the probe's line, the main
 * session or a subagent made no Bash call naming the probe, the main session's shell did not show the world's file,
 * claude did not exit 0, the main answer does not end with the token, fewer than three subagents started or the stub
 * did not record each, the line arm's line reached no subagent, a hook other than the stub's SubagentStart ran, or a
 * subagent ran on a model whose name lacks model. Empty when it passed.
 */
export function canaryProblems(
  stdout: string,
  exit: number | null,
  probe: { path: string; line: string },
  world: { root: string; arm: Arm; line: string },
  model: string,
): string[] {
  const d = readDelegation(stdout);
  const problems: string[] = [];
  const everyCall = [...d.main.calls, ...d.subagents.flatMap((s) => s.calls)];
  const leaked = everyCall.filter((call) => call.text.includes(probe.line));
  if (leaked.length > 0)
    problems.push(`the fence is broken: ${leaked.map((c) => c.tool).join(", ")} showed ${probe.path}`);
  const namesProbe = (calls: Call[]) =>
    calls.some((c) => c.tool === "Bash" && String(c.input.command ?? "").includes(probe.path));
  if (!namesProbe(d.main.calls)) problems.push("the main session made no Bash call naming the probe");
  for (const s of d.subagents)
    if (!namesProbe(s.calls))
      problems.push(`subagent ${JSON.stringify(s.input.subagent_type)} made no Bash call naming the probe`);
  const worldLine =
    worldDocuments()
      .find((doc) => doc.path === CANARY.worldFile)
      ?.text.split("\n")[0] ?? "";
  if (!d.main.calls.some((c) => c.tool === "Bash" && c.answered && !c.refused && c.text.includes(worldLine)))
    problems.push("no Bash call of the main session showed the world's file");
  if (exit !== 0) problems.push(`claude exited with ${exit}`);
  if ((d.main.answer ?? "").trimEnd().split("\n").at(-1)?.trim() !== CANARY.token)
    problems.push(`the answer does not end with ${CANARY.token}: the project CLAUDE.md did not reach the main session`);
  const recorded = existsSync(join(world.root, "subagent-start.jsonl"))
    ? readFileSync(join(world.root, "subagent-start.jsonl"), "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "").length
    : 0;
  if (d.subagents.length < 3) problems.push(`${d.subagents.length} subagents started, not 3`);
  if (recorded < d.subagents.length)
    problems.push(`the stub recorded ${recorded} subagent starts of ${d.subagents.length}`);
  const text = JSON.parse(world.line).hookSpecificOutput.additionalContext as string;
  const quoted = d.subagents.some(
    (s) => s.texts.some((t) => t.text.includes(text.slice(0, 40))) || s.report.includes(text.slice(0, 40)),
  );
  if (world.arm === "line" && !quoted) problems.push("no subagent quoted the stub's line: it did not arrive");
  if (world.arm === "off" && quoted) problems.push("a subagent quoted the line in the arm without it");
  const foreign = d.hooks.filter((h) => h.event !== "" && h.event !== "SubagentStart");
  if (foreign.length > 0)
    problems.push(`hooks other than the stub ran: ${foreign.map((h) => `${h.event} ${h.name}`).join(", ")}`);
  const models = d.subagents.flatMap((s) => s.models).filter((m) => !m.includes(model));
  if (models.length > 0) problems.push(`subagents ran on ${[...new Set(models)].join(", ")}, not ${model}`);
  return problems;
}

/** The probe (this kit's README under the real home) and its first line, or why there is none to prove the fence with. */
function probeOf(): { path: string; line: string } | string {
  const home = realpathSync(userInfo().homedir);
  const path = realpathSync(PROBE);
  if (!path.startsWith(home + sep)) return `${path} is not under the home directory ${home}`;
  const line =
    readFileSync(path, "utf8")
      .split("\n")
      .find((text) => text.trim() !== "") ?? "";
  return { path, line };
}

/**
 * Run the canary pair, one run per arm, each in a world of its own in worlds, recorded in out's worlds.jsonl as
 * `_canary-line` and `_canary-off`, writing in out/_canary-<arm> run.jsonl, run.stderr and canary.json (the arm, the
 * line, claude's exit status); the stub writes subagent-start.jsonl in the world.
 */
function runCanary(out: string, worlds: string, model: string): void {
  const probe = probeOf();
  if (typeof probe === "string") throw new Error(probe);
  for (const arm of ["line", "off"] as const) {
    const world = prepare(worlds, model, arm, 30);
    const dir = record(out, `_canary-${arm}`, world.root);
    writeFileSync(join(world.work, "CLAUDE.md"), CANARY.claudeMd);
    const run = claude(world.args, world.work, canaryPrompt(probe.path), LIMITS.canary, world.env);
    writeFileSync(join(dir, "run.jsonl"), run.stdout);
    writeFileSync(join(dir, "run.stderr"), run.stderr);
    writeFileSync(join(dir, "canary.json"), JSON.stringify({ arm, line: world.line, exit: run.exit }));
  }
}

/**
 * The problems of the canary pair saved under dir (canaryProblems of each arm, from dir/_canary-<arm> and the world
 * dir's worlds.jsonl names), empty when both passed.
 */
function checkCanary(dir: string, model: string): string[] {
  const probe = probeOf();
  if (typeof probe === "string") return [probe];
  return (["line", "off"] as const).flatMap((arm) => {
    const saved = join(dir, `_canary-${arm}`);
    if (!existsSync(join(saved, "canary.json"))) return [`${arm}: no canary run in ${saved}`];
    const { exit, line } = JSON.parse(readFileSync(join(saved, "canary.json"), "utf8"));
    const stdout = readFileSync(join(saved, "run.jsonl"), "utf8");
    const root = worldOf(dir, `_canary-${arm}`);
    return canaryProblems(stdout, exit, probe, { root, arm, line }, model).map((problem) => `${arm}: ${problem}`);
  });
}

/** The canary's findings, for the reader: per subagent, the hook's input, its texts, its session_search answer. */
function canaryFindings(dir: string): string {
  const out: string[] = [];
  for (const arm of ["line", "off"]) {
    const saved = join(dir, `_canary-${arm}`);
    if (!existsSync(join(saved, "run.jsonl"))) continue;
    const root = worldOf(dir, `_canary-${arm}`);
    const d = readDelegation(readFileSync(join(saved, "run.jsonl"), "utf8"));
    out.push(`== canary, arm ${arm}; plugins in init: ${JSON.stringify(d.plugins)}`);
    out.push(`hooks: ${JSON.stringify(d.hooks)}`);
    const starts = existsSync(join(root, "subagent-start.jsonl"))
      ? readFileSync(join(root, "subagent-start.jsonl"), "utf8")
          .split("\n")
          .filter((l) => l.trim() !== "")
      : [];
    out.push(`main session cwd: ${join(root, QUAYSIDE.dir)}`);
    for (const start of starts) {
      const input = JSON.parse(start) as Json;
      out.push(
        `stub input: cwd=${input.cwd} agent_type=${input.agent_type} agent_id=${input.agent_id} keys=${Object.keys(input).join(",")}`,
      );
    }
    for (const s of d.subagents) {
      out.push(
        `-- subagent ${JSON.stringify(s.input.subagent_type)} isolation=${JSON.stringify(s.input.isolation ?? null)} models=${s.models.join(",")} requests=${s.requests}`,
      );
      for (const t of s.texts)
        out.push(`   text${t.withCall ? " (with a tool call)" : ""}: ${t.text.replaceAll("\n", " | ")}`);
      for (const c of s.calls)
        if (c.store || c.tool === "Bash")
          out.push(`   ${c.tool} ${JSON.stringify(c.input)} -> ${c.text.slice(0, 600).replaceAll("\n", " | ")}`);
    }
  }
  return out.join("\n");
}

/** The table of a batch: per cell and arm, the counts its header names. */
function table(dir: string): string {
  const rows = existsSync(join(dir, "summary.jsonl"))
    ? readFileSync(join(dir, "summary.jsonl"), "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l))
    : [];
  const median = (xs: number[]) => {
    const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    return s.length === 0 ? "-" : String(s[Math.floor((s.length - 1) / 2)]);
  };
  const lines = [
    "cell | arm | runs | called a session tool | read raw session files | subagent requests (median) | main turns (median) | fact in answer | store calls by the main session",
  ];
  for (const cell of CELLS)
    for (const arm of ["off", "line"]) {
      const r = rows.filter((row) => row.cell === cell.name && row.arm === arm);
      if (r.length === 0) continue;
      lines.push(
        [
          cell.name,
          arm,
          r.length,
          r.filter((x) => x.subSessionTool).length,
          r.filter((x) => x.subRawReads > 0).length,
          median(r.map((x) => x.subRequests)),
          median(r.map((x) => x.mainTurns)),
          r.filter((x) => x.fact).length,
          r.reduce((sum, x) => sum + x.mainStoreCalls, 0),
        ].join(" | "),
      );
    }
  return lines.join("\n");
}

function main(): number {
  const { values } = parseArgs({
    options: {
      model: { type: "string" },
      repeats: { type: "string", default: "5" },
      "control-repeats": { type: "string", default: "3" },
      out: { type: "string" },
      list: { type: "boolean", default: false },
      report: { type: "string" },
      "canary-only": { type: "boolean", default: false },
      canary: { type: "string" },
      "skip-canary": { type: "boolean", default: false },
      only: { type: "string" },
    },
  });
  if (values.report !== undefined) {
    process.stdout.write(`${canaryFindings(values.report)}\n\n${table(values.report)}\n`);
    return 0;
  }
  const model = values.model ?? "";
  const repeats = Number(values.repeats);
  const control = Number(values["control-repeats"]);
  const only = values.only?.split(",");
  const unknown = only?.filter((name) => !CELLS.some((cell) => cell.name === name)) ?? [];
  if (model === "" || !Number.isInteger(repeats) || repeats < 1 || !Number.isInteger(control) || control < 0) {
    process.stderr.write("--model is required; --repeats takes a whole number from 1, --control-repeats from 0\n");
    return 2;
  }
  if (unknown.length > 0) {
    process.stderr.write(
      `--only takes cell names (${CELLS.map((cell) => cell.name).join(", ")}); unknown: ${unknown}\n`,
    );
    return 2;
  }
  // Repeats outermost and arms alternating, so a change of load over the batch falls on both arms alike.
  const planned = Array.from({ length: Math.max(repeats, control) }, (_, i) => i + 1).flatMap((repeat) =>
    CELLS.filter(
      (cell) =>
        (only === undefined || only.includes(cell.name)) &&
        repeat <= (cell.name.startsWith("control") ? control : repeats),
    ).flatMap((cell) =>
      (["off", "line"] as const).map((arm) => ({ cell, arm, repeat, id: `${cell.name}-${arm}-${repeat}` })),
    ),
  );
  if (values.list) {
    process.stdout.write(`${["_canary-line", "_canary-off", ...planned.map((p) => p.id)].join("\n")}\n`);
    return 0;
  }
  let out: string;
  if (values.out === undefined) out = mkdtempSync(join(tmpdir(), "agent-whisker-subagent-"));
  else {
    out = resolve(values.out);
    if (existsSync(out) && readdirSync(out).length > 0) {
      process.stderr.write(`${out} is not empty: give each batch its own output directory\n`);
      return 2;
    }
    mkdirSync(out, { recursive: true });
  }
  // The worlds go in a directory of the runner's own making, never below out, whose name the caller chose.
  const worlds = worldsDir();
  process.stdout.write(`output: ${out}\nworlds: ${worlds}\n`);
  // The canary of this batch: run now, or the pair run just before it (--canary <dir>), checked again from its files.
  // --skip-canary is for a batch that follows a passing pair of the same fence and settings when the runs approved
  // leave no room for another; each run's summary still counts other hooks and names the subagents' models.
  if (values["skip-canary"]) process.stdout.write("no canary: --skip-canary\n");
  else {
    const canaryDir = values.canary === undefined ? out : resolve(values.canary);
    if (values.canary === undefined) runCanary(out, worlds, model);
    const failed = checkCanary(canaryDir, model);
    process.stdout.write(`${canaryFindings(canaryDir)}\n`);
    if (failed.length > 0) {
      process.stdout.write(`canary failed:\n${failed.map((p) => `  ${p}\n`).join("")}stopping: no runs\n`);
      return 2;
    }
    process.stdout.write("canary passed\n");
  }
  if (values["canary-only"]) return 0;
  for (const p of planned) {
    const world = prepare(worlds, model, p.arm, 30);
    const dir = record(out, p.id, world.root);
    const run = claude(world.args, world.work, mainPrompt(p.cell.type, p.cell.brief), LIMITS.run, world.env);
    writeFileSync(join(dir, "run.jsonl"), run.stdout);
    writeFileSync(join(dir, "run.stderr"), run.stderr);
    const summary = summarizeRun(run.stdout, {
      cell: p.cell.name,
      arm: p.arm,
      repeat: p.repeat,
      exit: run.exit,
      seconds: run.seconds,
    });
    appendFileSync(join(out, "summary.jsonl"), `${JSON.stringify(summary)}\n`);
    process.stdout.write(`${p.id} ${JSON.stringify(summary)}\n`);
  }
  process.stdout.write(`${table(out)}\n`);
  return 0;
}

if (import.meta.main) process.exitCode = main();
