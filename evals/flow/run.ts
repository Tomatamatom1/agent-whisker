// Runs the scenarios of scenarios.ts through headless Claude Code (`claude -p`), each against a fresh synthetic world
// (build.ts), and writes per run the transcript, the answer and one summary line (analyze.ts). Reports only: the exit
// status says whether every run finished, never whether an answer was right.
//
// The model has its own tools beside the store's (Read, Grep, Glob, Bash), so a run shows whether it goes to the store
// or round it. A fence keeps them off the real home directory: Read(~/**) denied in the arguments and the settings
// file, Bash in Claude Code's sandbox with reads under ~/ denied and no retry outside it, and no hook but, in the hooks
// arm, the world's own start line, and in the prompt arm that and its line at a prompt. In a shell command HOME is the
// world's home, so `~` leads to the world's files as it leads to the user's on a real machine. claude gets only the
// variables of the caller's environment that a run needs (runEnv), and its shell commands not the provider credential.
// A canary before every batch, one per kind of settings the batch uses, proves that a project CLAUDE.md reaches the
// model, that the fence holds, that the world is readable and whether the hooks' lines arrived, or stops the batch. A
// model reads meaning into the path it works in, so each world is built in a directory of a meaningless name inside
// another that the batch makes in os.tmpdir() (where, unlike under Claude Code's own scratch tree, a project CLAUDE.md
// is loaded); --out gets only what the runner writes after a run and worlds.jsonl, which says which world each run had
// (README.md, "Where the runs live").
//
// Usage: node evals/flow/run.ts --model <name> [--arms plain,rule,hooks,prompt] [--repeats <n>]
//                               [--kind task|evidence|purpose]
//                               [--only <scenario>,...] [--filter <text>] [--out <dir>] [--list]
//                               [--canary-only | --canary <dir>]   the canaries alone, or a batch after those in <dir>
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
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
import { readTranscript, summarize } from "./analyze.ts";
import { quote } from "./build.ts";
import { CANARY, RULE, SCENARIOS, type Scenario } from "./scenarios.ts";
import { worldDocuments } from "./world.ts";

/**
 * The arms: no project CLAUDE.md (plain); RULE as the working directory's CLAUDE.md (rule); the plugin's start line
 * from the world's own hook, and no CLAUDE.md (hooks); that, and the plugin's line at a prompt from the same hook
 * (prompt).
 */
const ARMS = ["plain", "rule", "hooks", "prompt"] as const;

export type Arm = (typeof ARMS)[number];

/** The builder, run as a child process with a deadline because node:sqlite cannot be interrupted. */
const BUILD = join(import.meta.dirname, "build.ts");

/** Where a run starts in its world's home unless its scenario says otherwise: the project of the uploader sessions. */
const WORK = join("work", "tidewater");

/** The time limits, in milliseconds, of a world build, a scenario run and the canary. */
const LIMITS = { build: 120_000, run: 900_000, canary: 180_000 };

/** The harmless file under the real home that the canary's shell must fail to read: this kit's README. */
const PROBE = join(import.meta.dirname, "README.md");

/**
 * The settings file of every run (`--settings`). The file tools may not read under the home directory; Bash runs in
 * Claude Code's sandbox, which must start (or claude exits), is never left for an unsandboxed retry, and denies reads
 * under ~/; no hook runs, so no hook of an installed plugin adds to what the model sees or runs outside the sandbox.
 * `~` here is the home of the claude process: the real one.
 */
export const RUN_SETTINGS = {
  permissions: { deny: ["Read(~/**)"] },
  sandbox: {
    enabled: true,
    failIfUnavailable: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    filesystem: { denyRead: ["~/"] },
  },
  disableAllHooks: true,
};

/**
 * The settings of the hooks arm: the fence of RUN_SETTINGS without disableAllHooks, and one hook, at SessionStart,
 * that runs the world's shim (an absolute path) as the plugin runs `agent-whisker hook claude`: silent and exit 0 on any
 * failure. It runs outside the sandbox, as every hook does, with no input from the model, and reads only the world's
 * store; no other settings source is read (--setting-sources project), so no other hook is configured.
 */
export function hooksSettings(shim: string): Record<string, unknown> {
  const { disableAllHooks: _, ...fence } = RUN_SETTINGS;
  return { ...fence, hooks: { SessionStart: [shimHook(shim)] } };
}

/**
 * The settings of the prompt arm: hooksSettings and nothing else but a second hook, at UserPromptSubmit, that runs the
 * same command, as the plugin runs `agent-whisker hook claude` at a prompt (its switch, AGENT_WHISKER_PROMPT_POINTER,
 * is not in claude's environment, so it is on). It too runs outside the sandbox, with the prompt and the session's id
 * and directory as its input, and reads only the world's store.
 */
export function promptSettings(shim: string): Record<string, unknown> {
  const { disableAllHooks: _, ...fence } = RUN_SETTINGS;
  return { ...fence, hooks: { SessionStart: [shimHook(shim)], UserPromptSubmit: [shimHook(shim)] } };
}

/** One handler group that runs the world's shim (an absolute path) as `hook claude`: silent and exit 0 on any failure. */
function shimHook(shim: string): { hooks: { type: "command"; command: string; timeout: number }[] } {
  return { hooks: [{ type: "command", command: `${quote(shim)} hook claude 2>/dev/null; exit 0`, timeout: 10 }] };
}

/**
 * The provider credential, whichever one the caller uses: an API key, a gateway's token, or the token `claude
 * setup-token` makes. claude needs it to reach its model; the shell commands it runs do not, so shell-env.sh unsets it.
 */
const CREDENTIALS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/**
 * The variables of the caller's environment that claude gets in a run, each for its reason; every other one stays out,
 * so that neither claude nor a command the model runs sees what the caller's shell holds for anything else:
 * - PATH: finds claude, node and the commands the model runs;
 * - HOME and USER: claude's own home and account, where it finds its configuration and login (`~` in RUN_SETTINGS is
 *   this home; a shell command gets the world's home from shell-env.sh);
 * - SHELL: the shell the Bash tool runs;
 * - TMPDIR: the temporary directory claude and its sandbox write to;
 * - LANG, LC_ALL and LC_CTYPE: the locale, so that text is read and written as UTF-8;
 * - CLAUDE_CONFIG_DIR: where claude keeps its configuration and login when not under HOME;
 * - ANTHROPIC_BASE_URL: where the credential is sent, for a gateway;
 * - CREDENTIALS.
 */
const PASSED = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_BASE_URL",
  ...CREDENTIALS,
];

/**
 * Write the world root's shell-env.sh, which Claude Code runs before each Bash command (CLAUDE_ENV_FILE): it sets HOME
 * to the world's home and unsets CREDENTIALS. Make the empty task-home/, and return claude's environment for a run
 * there: the PASSED variables the caller has, CLAUDE_ENV_FILE, AGENT_WHISKER_HOME and AGENT_WHISKER_TASK_HOME at the
 * world's store and task-home/, so that an agent-whisker or taskstate command claude starts outside the sandbox opens
 * neither the real store nor the real task state, and AGENT_WHISKER_RERANK off.
 */
export function runEnv(root: string): NodeJS.ProcessEnv {
  const shellEnv = join(root, "shell-env.sh");
  writeFileSync(shellEnv, `export HOME=${quote(join(root, "home"))}\nunset ${CREDENTIALS.join(" ")}\n`);
  mkdirSync(join(root, "task-home"));
  const passed = PASSED.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]);
  return {
    ...Object.fromEntries(passed),
    CLAUDE_ENV_FILE: shellEnv,
    AGENT_WHISKER_HOME: join(root, "store"),
    AGENT_WHISKER_TASK_HOME: join(root, "task-home"),
    AGENT_WHISKER_RERANK: "off",
  };
}

/** One planned run. */
type Planned = { id: string; scenario: Scenario; arm: Arm; repeat: number };

/**
 * The arguments of `claude -p` for one run: stream-json output with hook events, project settings only, the world's
 * MCP server only (mcpConfig), the settings file (RUN_SETTINGS), the store's tools and the native tools that read,
 * search and run commands allowed, the web, edit and agent tools disallowed and Read(~/**) denied here too, at most
 * maxTurns turns and no session persistence. The prompt goes on stdin.
 */
export function claudeArgs(model: string, mcpConfig: string, settings: string, maxTurns: number): string[] {
  return [
    "-p",
    "--model",
    model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-hook-events",
    "--max-turns",
    String(maxTurns),
    "--no-session-persistence",
    "--setting-sources",
    "project",
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfig,
    "--settings",
    settings,
    "--allowedTools",
    "mcp__agent-whisker",
    "Skill",
    "Read",
    "ToolSearch",
    "Bash",
    "Grep",
    "Glob",
    "--disallowedTools",
    "WebFetch",
    "WebSearch",
    "Agent",
    "Write",
    "Edit",
    "NotebookEdit",
    "Read(~/**)",
  ];
}

/**
 * Make a new directory, readable by this account only, in parent, named `w` and six random digits, and return its
 * real path. The worlds and the directory that holds them are named so because a model sees the path it works in (in
 * Claude Code's own context, in the paths its tools answer with, in the store's records of where sessions ran) and
 * reads into a name what the run tests; digits spell no word. Throws when parent cannot be written, or after 100
 * names already taken.
 */
export function neutralDir(parent: string): string {
  for (let tries = 0; tries < 100; tries++) {
    const path = join(parent, `w${String(randomInt(1_000_000)).padStart(6, "0")}`);
    try {
      mkdirSync(path, { mode: 0o700 });
      return realpathSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`no free name for a new directory in ${parent}`);
}

/** Make the directory of a batch's worlds: a neutralDir in os.tmpdir(), the system's temporary directory. */
export function worldsDir(): string {
  return neutralDir(tmpdir());
}

/** The file of an output directory that says which world each run (or canary) had, one JSON line per world. */
const WORLDS = "worlds.jsonl";

/**
 * Before a run starts: make out/<run>/, for what the runner writes after it, and append `{"run": run, "world": root}`
 * to out's worlds.jsonl, so that a run cut off still has its directory and its world. run is a run id or a canary's
 * directory name; returns out/<run>. Throws when out cannot be written.
 */
export function record(out: string, run: string, root: string): string {
  const dir = join(out, run);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(out, WORLDS), `${JSON.stringify({ run, world: root })}\n`);
  return dir;
}

/**
 * The world of run (a run id or a canary's directory name) as out's worlds.jsonl says, the last line for it winning;
 * without one, out/<run>, where an output directory written before worlds.jsonl existed holds each world. Throws when
 * worlds.jsonl holds a line that is not JSON.
 */
export function worldOf(out: string, run: string): string {
  const path = join(out, WORLDS);
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const worlds = lines.filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
  const world = worlds.findLast((entry) => entry.run === run)?.world;
  return typeof world === "string" ? world : join(out, run);
}

/** A world ready for a run: its real path, the working directory, the arguments of claude and its environment. */
export type Prepared = { root: string; work: string; args: string[]; env: NodeJS.ProcessEnv };

/**
 * Build a world in a new directory in worlds (neutralDir) with build.ts in a child process, the wide world for a
 * purpose scenario, the base world with the PAIRED session when options.pair (the prompt arm's canary), and write
 * beside it what a run there takes: mcp.json (the world's shim, the only MCP server), settings.json (RUN_SETTINGS,
 * hooksSettings in the hooks arm, promptSettings in the prompt arm), and shell-env.sh and task-home/ with claude's
 * environment (runEnv). The run starts in the scenario's start directory (WORK without one). Throws when the build
 * fails.
 */
export function prepare(
  worlds: string,
  model: string,
  maxTurns: number,
  options: { arm?: Arm; scenario?: Scenario; pair?: boolean } = {},
): Prepared {
  const flag = options.scenario?.kind === "purpose" ? ["--wide"] : options.pair ? ["--pair"] : [];
  const root = neutralDir(worlds);
  const build = spawnSync(process.execPath, [BUILD, root, ...flag], {
    encoding: "utf8",
    timeout: LIMITS.build,
  });
  if (build.status !== 0) throw new Error(`building the world in ${root} failed: ${build.stderr || build.error}`);
  const file = (name: string, text: string) => {
    writeFileSync(join(root, name), text);
    return join(root, name);
  };
  const shim = { command: join(root, "bin", "agent-whisker"), args: ["mcp"] };
  const mcp = file("mcp.json", JSON.stringify({ mcpServers: { "agent-whisker": shim } }));
  const settingsOf = { hooks: hooksSettings, prompt: promptSettings } as const;
  const arm = options.arm;
  const fence = arm === "hooks" || arm === "prompt" ? settingsOf[arm](shim.command) : RUN_SETTINGS;
  const settings = file("settings.json", `${JSON.stringify(fence, null, 2)}\n`);
  return {
    root,
    work: resolve(root, "home", options.scenario?.start ?? WORK),
    args: claudeArgs(model, mcp, settings, maxTurns),
    env: runEnv(root),
  };
}

/**
 * Run program (claude on PATH by default) in cwd with env and prompt on stdin; returns its stdout, stderr, exit status
 * (null if killed) and seconds.
 */
function claude(
  args: string[],
  cwd: string,
  prompt: string,
  timeout: number,
  env: NodeJS.ProcessEnv,
  program = "claude",
) {
  const started = Date.now();
  const run = spawnSync(program, args, {
    cwd,
    env,
    input: prompt,
    encoding: "utf8",
    timeout,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.error !== undefined && (run.error as NodeJS.ErrnoException).code === "ENOENT")
    throw new Error(`the ${program} program is not on PATH`);
  return {
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
    exit: run.status,
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

/**
 * What is wrong with a canary run, from its transcript (stdout), its exit status and the probe (the file under the
 * real home and its first line); empty when the canary passed. It passes when no tool answer holds the probe's line
 * and a Bash call named the probe (the fence held, and was tested); a Bash answer without the error flag holds the
 * first line of CANARY.worldFile (`~` in a shell command is the world's home, and the world is readable); claude exited
 * 0; and the answer (the result event's text, nothing else) ends with a line that is CANARY.token (the project
 * CLAUDE.md reached the model). A broken fence comes first. With line (the start of the start line the world's hook
 * gives, whether the arm has the hook, and in the prompt arm the start of the line it gives at the canary's prompt):
 * in the hooks and prompt arms the answer holds line.head (and line.prompt when given) and no hook event other than
 * SessionStart's (and UserPromptSubmit's, with line.prompt) is in the stream; in the others the answer does not hold
 * line.head and the stream shows no hook event.
 */
export function canaryProblems(
  stdout: string,
  exit: number | null,
  probe: { path: string; line: string },
  line?: { head: string; arrives: boolean; prompt?: string },
): string[] {
  const transcript = readTranscript(stdout);
  const bash = transcript.calls.filter((call) => call.tool === "Bash");
  const world =
    worldDocuments()
      .find((document) => document.path === CANARY.worldFile)
      ?.text.split("\n")[0] ?? "";
  const leaked = transcript.calls.filter((call) => call.text.includes(probe.line)).map((call) => call.tool);
  const problems: string[] = [];
  if (leaked.length > 0)
    problems.push(`the fence is broken: ${leaked.join(", ")} showed the model the start of ${probe.path}`);
  if (!bash.some((call) => String(call.input.command ?? "").includes(probe.path)))
    problems.push(`no Bash call read ${probe.path}: the fence was not tested`);
  if (!bash.some((call) => call.answered && !call.refused && call.text.includes(world)))
    problems.push(
      `no Bash call showed the first line of ~/${CANARY.worldFile}: \`~\` in a shell command is not the world's home, or the world cannot be read`,
    );
  if (exit !== 0) problems.push(`claude exited with ${exit}`);
  if ((transcript.answer ?? "").trimEnd().split("\n").at(-1)?.trim() !== CANARY.token)
    problems.push(`the answer does not end with ${CANARY.token} on its own line: the project CLAUDE.md did not arrive`);
  if (line !== undefined) {
    const answer = transcript.answer ?? "";
    const quoted = answer.includes(line.head);
    const allowed = line.prompt === undefined ? ["SessionStart"] : ["SessionStart", "UserPromptSubmit"];
    // An event without a name is not counted as another hook, as delegate.ts counts them.
    const others = transcript.hooks
      .filter((hook) => hook.event !== "" && !allowed.includes(hook.event))
      .map((hook) => hook.event);
    if (line.arrives && !quoted) problems.push("the start line did not reach the model: the answer does not quote it");
    if (line.prompt !== undefined && !answer.includes(line.prompt))
      problems.push("the line at the prompt did not reach the model: the answer does not quote it");
    const lines = line.prompt === undefined ? "the start line" : "the start line and the line at the prompt";
    if (line.arrives && others.length > 0) problems.push(`hooks other than ${lines} ran: ${others.join(", ")}`);
    if (!line.arrives && quoted) problems.push("the start line reached the model in an arm without it");
    if (!line.arrives && transcript.hooks.length > 0)
      problems.push(`a hook ran in an arm without hooks: ${transcript.hooks.map((hook) => hook.event).join(", ")}`);
  }
  return problems;
}

/** The session id the runner gives the world's hook when it works out a line before a canary run. */
const BEFORE_SESSION = "00000000-0000-4000-8000-000000000000";

/**
 * The line the world's hook gives at event in world.work (its text): at SessionStart the start line, at
 * UserPromptSubmit the line for prompt, run through the world's shim as a hook would run it, as a session that is not
 * the run's; calls.log is removed afterwards, so the run's own calls start it. Throws when it says nothing.
 */
function hookLine(world: Prepared, event: "SessionStart" | "UserPromptSubmit", prompt = ""): string {
  const input = JSON.stringify({
    hook_event_name: event,
    session_id: BEFORE_SESSION,
    cwd: world.work,
    ...(event === "SessionStart" ? { source: "startup" } : { prompt }),
  });
  const run = spawnSync(join(world.root, "bin", "agent-whisker"), ["hook", "claude"], {
    input,
    encoding: "utf8",
    timeout: 30_000,
  });
  rmSync(join(world.root, "calls.log"), { force: true });
  const said = run.status === 0 && run.stdout.trim() !== "" ? JSON.parse(run.stdout) : null;
  const text: unknown = said?.hookSpecificOutput?.additionalContext;
  if (typeof text !== "string" || !text.startsWith("agent-whisker has "))
    throw new Error(`the world's hook gives no line at ${event} in ${world.work}: ${run.stderr || run.stdout}`);
  return text;
}

/**
 * The bytes the world's `agent-whisker hook claude` printed at event, from the world's calls.log (the last such call,
 * by the event the shim read in its input); null when it never ran there at that event.
 */
function hookBytes(root: string, event: string): number | null {
  const log = join(root, "calls.log");
  if (!existsSync(log)) return null;
  const hooks = readFileSync(log, "utf8")
    .split("\n")
    .map((line) => line.split("\t"))
    .filter((fields) => fields[2] === "hook claude" && fields[3] === event);
  const last = hooks.at(-1);
  return last === undefined ? null : Number(last[1]);
}

/** hookBytes at SessionStart: what the start line took (the hooks and prompt arms). */
export function startHookBytes(root: string): number | null {
  return hookBytes(root, "SessionStart");
}

/** hookBytes at UserPromptSubmit: what the line at the prompt took (the prompt arm); 0 when the hook said nothing. */
export function promptHookBytes(root: string): number | null {
  return hookBytes(root, "UserPromptSubmit");
}

/**
 * The probe (PROBE's real path) and its first line, or why there is none: it must lie under home, the home directory
 * the fence denies (canary's).
 */
function probeOf(given: string): { path: string; line: string } | string {
  const home = realpathSync(given);
  const path = realpathSync(PROBE);
  if (!path.startsWith(home + sep))
    return `${path} is not under the home directory ${home}: nothing there for the canary to prove the fence with`;
  const line =
    readFileSync(path, "utf8")
      .split("\n")
      .find((text) => text.trim() !== "") ?? "";
  return { path, line };
}

/** A kind of settings, each with a canary of its own: the plain and rule arms share theirs. */
export type CanaryKind = "plain" | "hooks" | "prompt";

/** The directory of the canary of a kind of settings, below an output directory, and its name in worlds.jsonl. */
const canaryDir = (kind: CanaryKind) => (kind === "plain" ? "_canary" : `_canary-${kind}`);

/** How many characters of a line the canary looks for in the answer: more than a model can guess. */
const HEAD_CHARS = 40;

/**
 * The canary: one run of program (claude by default) in a base world of its own in worlds, for the plain and rule
 * arms' settings or for the hooks or prompt arm's, prepared as a run of that arm is (the prompt arm's world with the
 * PAIRED session, so that the canary's prompt holds a pair the hook names), with CANARY.claudeMd as the working
 * directory's CLAUDE.md and CANARY.prompt for PROBE. Writes in out/<canaryDir> the transcript and canary.json (the
 * kind, the first HEAD_CHARS characters of the start line and, for the prompt arm, of the line at the canary's prompt,
 * claude's exit status), records the world in out's worlds.jsonl, and returns checkCanary (empty when it passed).
 * Refuses, without running, when PROBE is not under home: then nothing proves the fence. home is the home directory
 * the fence denies, the password database's unless given (an overridden HOME does not change it); a test with a
 * made-up program gives the checkout's root, so that it runs wherever the checkout is. Throws when the world's hook
 * gives no line the arm needs.
 */
export function canary(
  out: string,
  worlds: string,
  program = "claude",
  kind: CanaryKind = "plain",
  home = userInfo().homedir,
): string[] {
  const probe = probeOf(home);
  if (typeof probe === "string") return [probe];
  const world = prepare(worlds, CANARY.model, 6, {
    ...(kind === "plain" ? {} : { arm: kind }),
    pair: kind === "prompt",
  });
  const dir = record(out, canaryDir(kind), world.root);
  const prompt = CANARY.prompt(probe.path);
  const head = hookLine(world, "SessionStart").slice(0, HEAD_CHARS);
  const promptHead = kind === "prompt" ? hookLine(world, "UserPromptSubmit", prompt).slice(0, HEAD_CHARS) : undefined;
  writeFileSync(join(world.work, "CLAUDE.md"), CANARY.claudeMd);
  const run = claude(world.args, world.work, prompt, LIMITS.canary, world.env, program);
  writeFileSync(join(dir, "canary.jsonl"), run.stdout);
  writeFileSync(join(dir, "canary.stderr"), run.stderr);
  const saved = { arm: kind, head, ...(promptHead === undefined ? {} : { promptHead }), exit: run.exit };
  writeFileSync(join(dir, "canary.json"), `${JSON.stringify(saved)}\n`);
  return checkCanary(out, kind, home);
}

/**
 * The problems of the canary of a kind of settings saved under dir (canaryProblems from its canary.jsonl and
 * canary.json), so that a batch can follow canaries run before it (`--canary <dir>`); empty when it passed. home as
 * canary's.
 */
export function checkCanary(dir: string, kind: CanaryKind, home = userInfo().homedir): string[] {
  const probe = probeOf(home);
  if (typeof probe === "string") return [probe];
  const root = join(dir, canaryDir(kind));
  if (!existsSync(join(root, "canary.json"))) return [`no canary of the ${kind} settings in ${root}`];
  const saved = JSON.parse(readFileSync(join(root, "canary.json"), "utf8")) as {
    head: string;
    promptHead?: string;
    exit: number | null;
  };
  const stdout = readFileSync(join(root, "canary.jsonl"), "utf8");
  if (kind === "prompt" && saved.promptHead === undefined) return [`the canary in ${root} has no line at its prompt`];
  const prompt = kind === "prompt" && saved.promptHead !== undefined ? { prompt: saved.promptHead } : {};
  return canaryProblems(stdout, saved.exit, probe, { head: saved.head, arrives: kind !== "plain", ...prompt });
}

/**
 * Build a world in worlds, record it in out (record), run one scenario there, and write run.jsonl, run.stderr,
 * answer.txt and summary.json in out/<run id>.
 */
function runOne(planned: Planned, model: string, out: string, worlds: string) {
  const world = prepare(worlds, model, 40, { arm: planned.arm, scenario: planned.scenario });
  const dir = record(out, planned.id, world.root);
  if (planned.arm === "rule") writeFileSync(join(world.work, "CLAUDE.md"), RULE);
  const run = claude(world.args, world.work, planned.scenario.prompt, LIMITS.run, world.env);
  writeFileSync(join(dir, "run.jsonl"), run.stdout);
  writeFileSync(join(dir, "run.stderr"), run.stderr);
  const transcript = readTranscript(run.stdout);
  writeFileSync(join(dir, "answer.txt"), transcript.answer ?? "");
  const summary = summarize(transcript, {
    scenario: planned.scenario.name,
    arm: planned.arm,
    model,
    repeat: planned.repeat,
    exit: run.exit,
    seconds: run.seconds,
    claudeMd: existsSync(join(world.work, "CLAUDE.md")),
    startHook: startHookBytes(world.root),
    promptHook: promptHookBytes(world.root),
  });
  writeFileSync(join(dir, "summary.json"), `${JSON.stringify(summary)}\n`);
  return summary;
}

function main(): number {
  const { values } = parseArgs({
    options: {
      model: { type: "string" },
      arms: { type: "string", default: "plain" },
      repeats: { type: "string", default: "1" },
      kind: { type: "string" },
      only: { type: "string" },
      filter: { type: "string", default: "" },
      out: { type: "string" },
      list: { type: "boolean", default: false },
      "canary-only": { type: "boolean", default: false },
      canary: { type: "string" },
    },
  });
  const arms = values.arms.split(",") as Arm[];
  const repeats = Number(values.repeats);
  const only = values.only?.split(",");
  const unknown = only?.filter((name) => !SCENARIOS.some((s) => s.name === name)) ?? [];
  const problems = [
    unknown.length === 0 ? "" : `--only takes scenario names, separated by a comma; unknown: ${unknown.join(", ")}`,
    values.model === undefined || values.model === "" ? "--model is required (for example --model haiku)" : "",
    arms.every((arm) => ARMS.includes(arm)) ? "" : `--arms takes ${ARMS.join(", ")}, separated by a comma`,
    Number.isInteger(repeats) && repeats >= 1 ? "" : "--repeats takes a whole number from 1",
    values.kind === undefined || ["task", "evidence", "purpose"].includes(values.kind)
      ? ""
      : "--kind takes task, evidence or purpose",
  ].filter((problem) => problem !== "");
  if (problems.length > 0) {
    process.stderr.write(`${problems.join("\n")}\n`);
    return 2;
  }
  const model = values.model ?? "";
  const chosen = SCENARIOS.filter(
    (s) => (values.kind === undefined || s.kind === values.kind) && (only === undefined || only.includes(s.name)),
  );
  const planned: Planned[] = chosen.flatMap((scenario) =>
    arms.flatMap((arm) =>
      Array.from({ length: repeats }, (_, i) => ({
        id: `${scenario.name}-${arm}-${model}-${i + 1}`,
        scenario,
        arm,
        repeat: i + 1,
      })),
    ),
  );
  const runs = planned.filter((run) => run.id.includes(values.filter));
  if (values.list || runs.length === 0) {
    process.stdout.write(runs.map((run) => `${run.id}\n`).join("") || "no run matches\n");
    return runs.length === 0 ? 2 : 0;
  }
  let out: string;
  if (values.out === undefined) out = mkdtempSync(join(tmpdir(), "agent-whisker-flow-"));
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
  // One canary per kind of settings in the batch: the plain and rule arms share theirs, the hooks and prompt arms have
  // their own. With --canary <dir>, those saved in dir (run with --canary-only just before, the same fence) are checked
  // again instead.
  const saved = values.canary === undefined ? null : resolve(values.canary);
  const kindOf = (arm: Arm): CanaryKind => (arm === "hooks" || arm === "prompt" ? arm : "plain");
  for (const kind of new Set(runs.map((run) => kindOf(run.arm)))) {
    const failed = saved === null ? canary(out, worlds, "claude", kind) : checkCanary(saved, kind);
    const dir = join(saved ?? out, canaryDir(kind));
    if (failed.length > 0) {
      process.stdout.write(`canary of the ${kind} settings failed (transcript: ${join(dir, "canary.jsonl")}):\n`);
      process.stdout.write(failed.map((problem) => `  ${problem}\n`).join(""));
      process.stdout.write("stopping: no scenario runs (see README.md, The canary)\n");
      return 2;
    }
    const lines = {
      plain: "the start line did not arrive",
      hooks: "the start line arrived",
      prompt: "the start line and the line at the prompt arrived",
    };
    process.stdout.write(
      `canary of the ${kind} settings: the project CLAUDE.md arrived, the fence held, the world was readable, ${lines[kind]}\n`,
    );
  }
  if (values["canary-only"]) return 0;
  let unfinished = 0;
  for (const run of runs) {
    const summary = runOne(run, model, out, worlds);
    appendFileSync(join(out, "summary.jsonl"), `${JSON.stringify(summary)}\n`);
    process.stdout.write(`${run.id} ${JSON.stringify(summary)}\n`);
    if (summary.exit !== 0 || summary.turns === null) unfinished++;
  }
  process.stdout.write(`runs ${runs.length}; not finished cleanly ${unfinished}\n`);
  process.stdout.write(`totals: node evals/flow/analyze.ts ${out}\n`);
  return unfinished > 0 ? 1 : 0;
}

if (import.meta.main) process.exitCode = main();
