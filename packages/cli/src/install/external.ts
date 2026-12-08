// Queries external commands, versions and repository paths for install and doctor, and describes command failures.
// External commands run through Host with a deadline; checks are read-only, and the caller explicitly chooses when
// actions run.
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { envValue, findProgram, type Host, isPlainObject } from "@agent-whisker/core";

/**
 * The MCP server's name in every client and in Magpie. Renaming the project changes this and LAUNCHER_NAME; every
 * command and message install and doctor give is built from the two.
 */
export const SERVER_NAME = "agent-whisker";

export { isWantedNode, WANTED_NODE_TEXT } from "../node-version.ts";

/** The launcher's file name, in `<home>/.local/bin`, and the command name messages tell a person to run. */
export const LAUNCHER_NAME = "agent-whisker";

/** Deadline for an ordinary external check. */
export const CHECK_TIMEOUT_MS = 10_000;
export const COLD_CHECK_TIMEOUT_MS = 120_000;

/**
 * Deadline for each external command in an install action: 60 seconds. Not specified elsewhere: actions run only
 * when a person names them and change the environment (a client writes its configuration, magpie writes the entry
 * into every agent's configuration, pi reads and writes settings), so they are slower than checks; but they cannot
 * wait forever either (experiments must be bounded). An action that times out makes the step failed, with the message
 * naming the command.
 */
export const ACTION_TIMEOUT_MS = 60_000;

/**
 * Where install and doctor make their temporary folders. On POSIX: host.env.TMPDIR when absolute, otherwise /tmp. On
 * Windows: TEMP, then TMP, their names read in any case (envValue: Windows' names are not case-sensitive, a copy of
 * the environment is), then host.env.TMPDIR, the first that is absolute (win32.isAbsolute). /tmp is not the Windows
 * fallback, since there it is \tmp on whatever drive is current: with none of the three, throws StepFailure (no
 * commands) naming them, which fails the step or doctor row that needed the folder. A relative value is never used:
 * there is no telling what it is relative to. Reads only host.env and host.platform.
 */
export function tempBase(host: Pick<Host, "env" | "platform">): string {
  if (host.platform !== "win32") {
    const value = host.env.TMPDIR;
    return value !== undefined && value !== "" && isAbsolute(value) ? value : "/tmp";
  }
  for (const value of [envValue(host.env, "TEMP"), envValue(host.env, "TMP"), host.env.TMPDIR]) {
    if (value !== undefined && win32.isAbsolute(value)) return value;
  }
  throw new StepFailure(
    "TEMP, TMP and TMPDIR name no absolute folder, so there is nowhere to make a temporary folder; set TEMP to one, as Windows does for every user",
    [],
  );
}

// ---------------------------------------------------------------------------
// Repository paths (last segment: computed from the source file's location, not through Host)
// ---------------------------------------------------------------------------

/** The repository root: this file is under packages/cli/src/install/, four levels down. */
export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");

/**
 * The entry point the launcher execs: `<repository absolute path>/packages/cli/src/main.ts` in a checkout, and `main.js`
 * in the npm package, whose modules are JavaScript (Node refuses TypeScript under node_modules): main has the extension
 * of the module running, this one.
 */
export const LAUNCHER_ENTRY = join(REPO_ROOT, "packages", "cli", "src", `main${extname(import.meta.filename)}`);

/** The pi package the `pi-package` step installs. */
export const PI_EXTENSION_DIR = join(REPO_ROOT, "packages", "pi-extension");

/** The herdr plugin the `herdr-plugin` step links. */
export const HERDR_PLUGIN_DIR = join(REPO_ROOT, "packages", "herdr-plugin");

/**
 * Default source of the three Herdr app mod files: this repository's packages/herdr-plugin/app-mod/.
 * runCli's options.appModDir can replace it (tests). If the directory is missing or lacks files, the herdr-mod step
 * refuses (install/herdr-mod.ts).
 */
export const APP_MOD_DIR = join(HERDR_PLUGIN_DIR, "app-mod");

/**
 * The launcher location: `<home>/.local/bin/<LAUNCHER_NAME>`; on Windows its settings file, `<LAUNCHER_NAME>.mjs`, the
 * file the MCP entries and the service run and the first of the launcher's three files (wrapper.ts).
 * packages/service's launchAgentPaths computes the same path for the plist (the service package cannot import the
 * CLI), so a rename changes both.
 */
export function wrapperPathOf(host: Host): string {
  return join(host.homeDir, ".local", "bin", host.platform === "win32" ? `${LAUNCHER_NAME}.mjs` : LAUNCHER_NAME);
}

/** The task-state folder's default place under the home directory, the one taskstate uses (its own copy, in bin/). */
const TASK_HOME_PARTS = [".local", "state", "agent-whisker-task"];

/** The default task-state folder as install's Codex lines name it, under `~` (Codex's writable_roots). */
const TASK_HOME_SHOWN = `~/${TASK_HOME_PARTS.join("/")}`;

/**
 * The task-state folder taskstate uses on host: AGENT_WHISKER_TASK_HOME when it is an absolute path, otherwise
 * `<home>/.local/state/agent-whisker-task`. An empty value is unset, and a relative one (`~/x` too: no shell expands it
 * here) is ignored as taskstate ignores it: each process would take it against its own working directory, and the hooks
 * run in the session's project. taskstate's own copy of the rule is held equal by tests/cli/install-units.test.ts. Pure.
 */
export function taskHomeOf(host: Pick<Host, "env" | "homeDir">): string {
  const given = host.env.AGENT_WHISKER_TASK_HOME;
  return given !== undefined && given !== "" && isAbsolute(given) ? given : join(host.homeDir, ...TASK_HOME_PARTS);
}

/**
 * The task-state folder in force (taskHomeOf) as a message names it: under `~` when it is the default, as Codex's
 * writable_roots takes it, else the absolute path. Pure.
 */
export function taskHomeShown(host: Pick<Host, "env" | "homeDir">): string {
  const home = taskHomeOf(host);
  return home === join(host.homeDir, ...TASK_HOME_PARTS) ? TASK_HOME_SHOWN : home;
}

// ---------------------------------------------------------------------------
// Running commands
// ---------------------------------------------------------------------------

/**
 * An external command's answer:
 * - answered: the command finished; code is its exit code (0 to 255, never 127).
 * - silent: no answer. Killed for a timeout or excess output (host.run's code is null; started true), or failed to
 *   start (127; started false). why is a sentence naming the whole command.
 */
export type Answer =
  | { kind: "answered"; code: number; stdout: string; stderr: string }
  | { kind: "silent"; why: string; started: boolean };

/**
 * Runs argv through host.run (the first element is the program; no shell) with deadline timeoutMs, in cwd when given
 * (otherwise this process's working directory). Does not throw (host.run itself does not). 127 counts as "failed to
 * start": Host's convention is code 127 when a command is not found. The login-shell probes turn a missing inner
 * command into exit 1 so it is not mistaken for a missing shell.
 */
export function ask(
  host: Host & { coldCheckMs?: number },
  argv: readonly string[],
  timeoutMs: number,
  cwd?: string,
  shown = argv,
): Answer {
  if (timeoutMs === COLD_CHECK_TIMEOUT_MS) timeoutMs = host.coldCheckMs ?? timeoutMs;
  const [command, ...args] = argv;
  if (command === undefined) throw new Error("ask needs a command");
  const result = host.run(command, args, cwd === undefined ? { timeoutMs } : { timeoutMs, cwd });
  return commandAnswer(result, shown, timeoutMs);
}

export function commandAnswer(result: ReturnType<Host["run"]>, shown: readonly string[], timeoutMs: number): Answer {
  if (result.code === null) {
    return { kind: "silent", why: `${shellLine(shown)} did not finish within ${timeoutMs / 1000} s`, started: true };
  }
  if (result.code === 127) {
    // Only core's Windows rule says why a call never started (stderr of a refused `.cmd` call); it is never retried.
    const reason = result.stderr
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim();
    return {
      kind: "silent",
      why: `${shellLine(shown)} could not start${reason === undefined ? "" : `: ${reason}`}`,
      started: false,
    };
  }
  return { kind: "answered", code: result.code, stdout: result.stdout, stderr: result.stderr };
}

/** Message for a command ending with a non-zero exit code: the whole command, the exit code, and the first stderr line (cut to 200 characters). */
export function exitedText(argv: readonly string[], answer: { code: number; stderr: string }): string {
  const first = (answer.stderr.split("\n").find((part) => part.trim() !== "") ?? "").trim().slice(0, 200);
  return `${shellLine(argv)} exited with ${answer.code}${first === "" ? "" : `: ${first}`}`;
}

/** Message when a command's output is not recognised (it says the output of <command> was not recognised). */
export function unrecognised(argv: readonly string[]): string {
  return `unrecognised output from ${shellLine(argv)}`;
}

/**
 * An action command failed: detail is the human-readable message, commands are the commands run up to and including
 * the failure. steps.ts catches it, records the step as failed, and puts commands as is into the --json result.
 */
export class StepFailure extends Error {
  readonly commands: string[][];

  constructor(detail: string, commands: readonly (readonly string[])[]) {
    super(detail);
    this.name = "StepFailure";
    this.commands = commands.map((command) => [...command]);
  }
}

/**
 * After an action command exits 0, looks at its stdout again: null means it succeeded; a sentence means it did not
 * really succeed, and that sentence becomes the step's message. The caller supplies which program's commands may
 * "exit 0 without succeeding" and how to tell (mcp.ts supplies magpie's distribution failures); runCommands is shared
 * by every program install runs and knows no program's rules. Pure computation, must have no side effects.
 */
export type OutputCheck = (argv: readonly string[], stdout: string) => string | null;

/**
 * Runs a list of action commands in order (they change the environment: call only from install actions, after a
 * person names the step), each with deadline ACTION_TIMEOUT_MS.
 * ran is the commands already run in this step: each command is recorded before it runs, so on failure ran includes
 * the failing one. Returns ran.
 * check (optional): asked with the stdout of each command that exits 0; see OutputCheck. cwd (optional): the working
 * directory of every command.
 * Throws StepFailure when a command times out, fails to start, exits non-zero, or check says it did not succeed. Later
 * commands do not run (the action is checked again afterwards; the next install's check sees any state a partial
 * failure left behind and carries on).
 */
export function runCommands(
  host: Host,
  plan: readonly (readonly string[])[],
  ran: string[][] = [],
  check?: OutputCheck,
  cwd?: string,
): string[][] {
  for (const argv of plan) {
    ran.push([...argv]);
    const answer = ask(host, argv, ACTION_TIMEOUT_MS, cwd);
    if (answer.kind === "silent") throw new StepFailure(answer.why, ran);
    if (answer.code !== 0) throw new StepFailure(exitedText(argv, answer), ran);
    const failed = check?.(argv, answer.stdout) ?? null;
    if (failed !== null) throw new StepFailure(failed, ran);
  }
  return ran;
}

/**
 * Writes a command as one line that can be pasted into a shell: words made only of `A-Z a-z 0-9 _ @ % + = : , . / -`
 * stay as is, others are single-quoted (a single quote itself becomes `'\''`). Only for human-readable messages;
 * --json's commands are argument arrays and skip this.
 */
export function shellLine(argv: readonly string[]): string {
  return argv
    .map((word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`))
    .join(" ");
}

/** The non-blank lines of some output, trimmed at both ends. */
function nonEmptyLines(text: string): string[] {
  return text
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * Strips terminal colour escapes (CSI sequences). The programs read here do not colour output when stdout is not a
 * terminal (chalk checks isTTY), but environment variables such as FORCE_COLOR can make them colour anyway; stripping
 * changes no text and just keeps recognition independent of the caller's environment.
 */
export function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC-prefixed escape sequences are exactly what it removes.
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

// ---------------------------------------------------------------------------
// What is in the login shell (`node`, `frameworks`; doctor's frameworks, pi, and commands run over SSH)
// ---------------------------------------------------------------------------

/** The script that finds node and its version (the `node` row of the step table, verbatim). */
export const LOGIN_NODE_SCRIPT = "command -v node && node -v";

/** Chooses the check command in order: explicit override, a supported user shell, then the fallback: /bin/zsh on
 * macOS, where it is the login shell's default, /bin/sh elsewhere, which every POSIX system has. Pure computation, does
 * not throw, needs no lock or transaction.
 * host.env supplies AGENT_WHISKER_SHELL and SHELL; login picks -lc or -c, and script is the script handed to the shell.
 * Returns the program and argument array for host.run; the displayed command in messages is built from the same array. */
export function shellArgv(host: Pick<Host, "env" | "platform">, login: boolean, script: string): string[] {
  const configured = host.env.SHELL ?? "";
  const fallback = host.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  const shell =
    host.env.AGENT_WHISKER_SHELL || (["zsh", "bash", "sh"].includes(basename(configured)) ? configured : fallback);
  return [shell, login ? "-lc" : "-c", script];
}

const LOOKUP_MARKER = "agent-whisker:lookup";

function shellProbe(host: Host, argv: string[]): Answer {
  const script = `printf '\\n${LOOKUP_MARKER}\\n'; ${argv.at(-1)} || exit 1`;
  const answer = ask(host, [...argv.slice(0, -1), script], CHECK_TIMEOUT_MS, undefined, argv);
  if (answer.kind === "silent") return answer;
  const marker = `\n${LOOKUP_MARKER}\n`;
  const start = answer.stdout.lastIndexOf(marker);
  if (start < 0) return { kind: "silent", why: unrecognised(argv), started: true };
  return { ...answer, stdout: answer.stdout.slice(start + marker.length) };
}

export function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The result of looking up a command in the shell: found (the line found, usually an absolute path), missing (not
 * found), unknown (no answer or unrecognised; why is a sentence naming the whole command).
 * unknown is not missing: it means "don't know", and steps using it fail their check and do not run the action.
 */
export type Lookup = { kind: "found"; path: string } | { kind: "missing" } | { kind: "unknown"; why: string };

/** The Herdr TUI command (the original Herdr; the plugin and pi integration belong to it). */
export const HERDR_TUI = "herdr";

/** The Herdr app command (the window is Herdr.app, a program separate from the TUI). */
export const HERDR_APP = "herdr-app";

/**
 * How install's and remove's lines name the two Herdr programs where they say one is not installed (`<name> is not
 * installed; nothing to do`, `… nothing to remove`), since their commands' names would not tell them apart.
 */
export const HERDR_TUI_NAME = "Herdr TUI";
export const HERDR_APP_NAME = "the Herdr app";

/** The herdr-core command (takes part in no decision; doctor only reports its version). */
export const HERDR_CORE = "hc";

/**
 * `command -v` in the login shell, asked once per command: returns a function that hands back the first result
 * (unknown included) when the same name is asked again. Within one install, frameworks and every step gated on a
 * program share the same answers, and the recheck after an action does not ask again, so one step cannot say a
 * program is present while another says it is not. The cache lives only in this function object: each install (and
 * each doctor) makes a new one. Each real lookup is lookupCommand(host, name, true): read-only, deadline
 * CHECK_TIMEOUT_MS.
 */
export function lookupOnce(host: Host): (name: string) => Lookup {
  const seen = new Map<string, Lookup>();
  return (name) => {
    const known = seen.get(name);
    if (known !== undefined) return known;
    let found = lookupCommand(host, name, true);
    if (found.kind === "missing" && host.platform === "darwin" && name !== LAUNCHER_NAME) {
      const path = (host.env.PATH ?? "")
        .split(":")
        .filter(isAbsolute)
        .map((dir) => join(dir, name))
        .find(executable);
      if (path !== undefined) found = { kind: "found", path };
    }
    seen.set(name, found);
    return found;
  };
}

/**
 * host, but a command that is one of programs, by its bare name, runs at the absolute path lookup found for it in the
 * login shell: a step that reports a program found runs that copy, not what this process's PATH finds under the name
 * (another copy, or none). A name lookup did not find as an absolute path (missing, unknown, a shell function) runs as
 * given, and so does every other command. Calls lookup, which asks the login shell at most once per name.
 */
export function runFound(host: Host, lookup: (name: string) => Lookup, programs: readonly string[]): Host {
  return {
    ...host,
    run(command, args, options) {
      const found = programs.includes(command) ? lookup(command) : null;
      return host.run(found?.kind === "found" && isAbsolute(found.path) ? found.path : command, args, options);
    },
  };
}

/**
 * `command -v <name>` in the shell: with login true, a non-interactive login shell (`/bin/zsh -lc`, `frameworks`);
 * with false, a non-interactive non-login shell (`/bin/zsh -c`, doctor's "commands run over SSH"). name must be a
 * command name hard-coded by the caller (`[a-z-]+`), never outside text.
 * Recognition: exit 0 with exactly one line → found (the line as is; it may not be an absolute path, e.g. a shell
 * function); non-zero exit with no output → missing; anything else → unknown (unrecognised). No answer → unknown (the
 * message names the whole command). Deadline CHECK_TIMEOUT_MS. Read-only.
 * On Windows there is no login shell: core's findProgram looks the name up on host.env's PATH and PATHEXT (this
 * process's own, whatever login is), found or missing, never unknown.
 */
export function lookupCommand(host: Host, name: string, login: boolean): Lookup {
  if (!/^[a-z][a-z-]*$/.test(name)) throw new Error(`lookupCommand: ${name} is not a fixed command name`);
  if (host.platform === "win32") {
    const path = findProgram(name, { platform: host.platform, env: host.env });
    return path === null ? { kind: "missing" } : { kind: "found", path };
  }
  const argv = shellArgv(host, login, `command -v ${name}`);
  const answer = shellProbe(host, argv);
  if (answer.kind === "silent") return { kind: "unknown", why: answer.why };
  const lines = nonEmptyLines(answer.stdout);
  if (answer.code === 0 && lines.length === 1) return { kind: "found", path: lines[0] ?? "" };
  if (answer.code !== 0 && lines.length === 0) return { kind: "missing" };
  return { kind: "unknown", why: unrecognised(argv) };
}

/** A node: path and version (without `v`). */
export type NodeInfo = { path: string; version: string };

/** The node in the login shell: found (path and version), missing, unknown (why). */
export type LoginNode = { kind: "found"; node: NodeInfo } | { kind: "missing" } | { kind: "unknown"; why: string };

/**
 * Finds node and its version in a non-interactive login shell: `/bin/zsh -lc 'command -v node && node -v'` (the
 * `node` step). Recognition: exit 0, exactly two lines, the first an absolute path, the second
 * `v<digits>.<digits>.<digits>` (suffix allowed) → found; non-zero exit with no output → missing; anything else →
 * unknown (unrecognised); no answer → unknown. Deadline CHECK_TIMEOUT_MS. Read-only.
 * On Windows: the node lookupCommand finds and its `--version`.
 */
export function loginNode(host: Host): LoginNode {
  if (host.platform === "win32") {
    const found = lookupCommand(host, "node", true);
    if (found.kind !== "found") return found;
    const version = nodeVersionAt(host, found.path);
    return "why" in version
      ? { kind: "unknown", why: version.why }
      : { kind: "found", node: { path: found.path, version: version.version } };
  }
  const argv = shellArgv(host, true, LOGIN_NODE_SCRIPT);
  const answer = shellProbe(host, argv);
  if (answer.kind === "silent") return { kind: "unknown", why: answer.why };
  const lines = nonEmptyLines(answer.stdout);
  const version = /^v(\d+\.\d+\.\d+\S*)$/.exec(lines[1] ?? "");
  if (answer.code === 0 && lines.length === 2 && lines[0]?.startsWith("/") && version !== null) {
    return { kind: "found", node: { path: lines[0], version: version[1] ?? "" } };
  }
  if (answer.code !== 0 && lines.length === 0) return { kind: "missing" };
  return { kind: "unknown", why: unrecognised(argv) };
}

/**
 * The version a node executable reports: `<path> --version`, deadline CHECK_TIMEOUT_MS. Exit 0 with exactly one line
 * `v<digits>.<digits>.<digits>…` → { version } (without v); anything else → { why } (no answer, non-zero exit,
 * unrecognised). Read-only: `node --version` runs no script.
 */
export function nodeVersionAt(host: Host, path: string): { version: string } | { why: string } {
  if (samePath(path, host.execPath, host.platform === "win32")) return { version: host.nodeVersion };
  const argv = [path, "--version"];
  const answer = ask(host, argv, CHECK_TIMEOUT_MS);
  if (answer.kind === "silent") return { why: answer.why };
  if (answer.code !== 0) return { why: exitedText(argv, answer) };
  const lines = nonEmptyLines(answer.stdout);
  const match = /^v(\d+\.\d+\.\d+\S*)$/.exec(lines[0] ?? "");
  if (lines.length !== 1 || match === null) return { why: unrecognised(argv) };
  return { version: match[1] ?? "" };
}

// ---------------------------------------------------------------------------
// herdr and pi output
// ---------------------------------------------------------------------------

/** The whole `herdr integration status` command (the `herdr-pi` step). */
export const HERDR_INTEGRATION_STATUS: readonly string[] = ["herdr", "integration", "status"];

/**
 * Recognises the pi integration in `herdr integration status` output: installed is true only for status
 * `current (…)` (installed and current); `not installed`, `outdated (…)` and `needs repair (…)` are false
 * (`herdr integration install pi` installs or repairs it). state is the status text as is.
 * Returns null when unrecognised: no line starting with `pi: `, or a status not among these four (no guessing).
 */
export function piIntegration(stdout: string): { installed: boolean; state: string } | null {
  const line = nonEmptyLines(stripAnsi(stdout)).find((part) => part.startsWith("pi: "));
  if (line === undefined) return null;
  const rest = line.slice("pi: ".length);
  // The status is followed by ` (<path>)` and paths may contain parentheses, so match known status prefixes instead of
  // splitting at the last pair of parentheses.
  if (rest.startsWith("not installed (")) return { installed: false, state: "not installed" };
  for (const [prefix, installed] of [
    ["current (", true],
    ["outdated (", false],
    ["needs repair (", false],
  ] as const) {
    // These three statuses carry their own parentheses (`current (v9)`), so the status ends at the first `)`.
    if (rest.startsWith(prefix)) return { installed, state: rest.slice(0, rest.indexOf(")") + 1) };
  }
  return null;
}

/** The whole `herdr plugin list` command (the `herdr-plugin` step). */
export const HERDR_PLUGIN_LIST: readonly string[] = ["herdr", "plugin", "list"];

/**
 * Recognises installed plugin ids in `herdr plugin list` output: `No plugins installed.` is an empty array; when the
 * first line is `<n> plugin(s) installed:`, each line starting `- <id> (` is a plugin. Returns null when unrecognised.
 */
export function herdrPluginIds(stdout: string): string[] | null {
  const lines = nonEmptyLines(stripAnsi(stdout));
  if (lines.length === 1 && lines[0] === "No plugins installed.") return [];
  if (!/^\d+ plugins? installed:$/.test(lines[0] ?? "")) return null;
  const ids: string[] = [];
  for (const line of lines.slice(1)) {
    const match = /^- (\S+) \(/.exec(line);
    if (match !== null) ids.push(match[1] ?? "");
  }
  return ids;
}

/**
 * pi's option to ignore `.pi/` in the current directory, so checks change nothing. Both `pi list` and `pi install`
 * pass it.
 * Why: in pi's package-manager CLI, package commands first call createCommandSettingsManager; with no trust option
 * (projectTrustOverride undefined) and project resources to trust in the current directory, it loads and runs
 * installed extensions, installs missing packages, and may persist the trust decision. `--no-approve` (parsed there
 * as projectTrustOverride = false) cuts that path; what remains is only the lock file pi creates when reading
 * settings. install's working directory is wherever a person runs install, not ours to choose, so relying on "no
 * .pi/ in the current directory" is not an option.
 */
export const PI_NO_APPROVE = "--no-approve";

/** pi's command, looked up in the login shell (the `pi-package` step and pi's client row). */
export const PI_PROGRAM = "pi";

/** The whole `pi list --no-approve` command (the `pi-package` step; see PI_NO_APPROVE for why the option). */
const PI_LIST: readonly string[] = [PI_PROGRAM, "list", PI_NO_APPROVE];

/** One user-level package in `pi list` output: its source as pi prints it, and the path pi has it at, if printed. */
type PiPackage = { source: string; path: string | null };

/**
 * The user-level packages (the `User packages:` section) of `pi list` output, in order. pi prints each package's
 * source two spaces in, stripped here of a trailing ` (filtered)`, and the path it has the package at on the next line,
 * four spaces in, when it has one. Only user level counts: `pi install <path>` without -l installs at user level; the
 * project section varies with pi's working directory. `No packages installed.` is []. Neither that nor a
 * `User packages:` or `Project packages:` line: unrecognised, returns null.
 */
function piUserPackages(stdout: string): PiPackage[] | null {
  const lines = stripAnsi(stdout)
    .split("\n")
    .map((part) => part.trimEnd())
    .filter((part) => part.trim() !== "");
  if (lines.length === 1 && lines[0]?.trim() === "No packages installed.") return [];
  if (!lines.some((part) => part === "User packages:" || part === "Project packages:")) return null;
  const packages: PiPackage[] = [];
  let section = "";
  for (const line of lines) {
    if (!line.startsWith(" ")) {
      section = line;
      continue;
    }
    if (section !== "User packages:") continue;
    const last = packages.at(-1);
    if (line.startsWith("    ") && last !== undefined && last.path === null) last.path = line.trim();
    else packages.push({ source: line.trim().replace(/ \(filtered\)$/, ""), path: null });
  }
  return packages;
}

/**
 * Whether the package pi has at dir is this checkout's pi extension under any source, and of this checkout's layout:
 * - "current": its package.json names the extension's package (an npm install, or another checkout's
 *   packages/pi-extension), or this repository's root package with the same `pi` field (a Git install of the
 *   repository);
 * - "older": the root package's name with a `pi` field whose `extensions` holds the root's extension entry but that is
 *   not the same field, as a Git copy from before the field named the skills;
 * - null: not the extension; a missing, unreadable or malformed package.json neither.
 * Both are read from this checkout's manifests, so a rename changes nothing here.
 */
function piExtensionCopy(dir: string): "current" | "older" | null {
  const manifest = (path: string): Record<string, unknown> | null => {
    try {
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      return isPlainObject(value) ? value : null;
    } catch {
      return null;
    }
  };
  const found = manifest(join(dir, "package.json"));
  if (found === null || typeof found.name !== "string") return null;
  const extension = manifest(join(PI_EXTENSION_DIR, "package.json"));
  if (found.name === extension?.name) return "current";
  const root = manifest(join(REPO_ROOT, "package.json"));
  if (found.name !== root?.name || !isPlainObject(root.pi)) return null;
  if (isDeepStrictEqual(found.pi, root.pi)) return "current";
  const entries = (pi: unknown): unknown[] => (isPlainObject(pi) && Array.isArray(pi.extensions) ? pi.extensions : []);
  const [entry] = entries(root.pi);
  return entry !== undefined && entries(found.pi).includes(entry) ? "older" : null;
}

/** lookPiPackage's answer. */
export type PiPackageLook =
  | { kind: "none" }
  | { kind: "ours" }
  | { kind: "copy"; source: string }
  | { kind: "older"; source: string }
  | { kind: "twice"; sources: string[]; remove: string[]; ours: boolean }
  | { kind: "unknown"; why: string };

/**
 * What pi has of the extension, from PI_LIST, as the pi-package step and doctor's row on it word it:
 * - none: no copy; ours: this checkout's packages/pi-extension; copy: one from another source, of this layout; older:
 *   one from another source of an older layout (piExtensionCopy), which pi's own update command brings up;
 * - twice: two or more, which pi loads each; remove holds the pi commands that take out all but one, keeping this
 *   checkout's when it is one of them (ours), else the first (a local copy is removed by its path);
 * - unknown: the command failed or printed what is not read here (why).
 * Runs PI_LIST once; reads the package.json of each copy pi lists.
 */
export function lookPiPackage(host: Host): PiPackageLook {
  const answer = ask(host, PI_LIST, CHECK_TIMEOUT_MS);
  if (answer.kind === "silent") return { kind: "unknown", why: answer.why };
  if (answer.code !== 0) return { kind: "unknown", why: exitedText(PI_LIST, answer) };
  const packages = piUserPackages(answer.stdout);
  if (packages === null) return { kind: "unknown", why: unrecognised(PI_LIST) };
  const ours = (pkg: PiPackage) => pkg.source === PI_EXTENSION_DIR || pkg.path === PI_EXTENSION_DIR;
  const copies = packages.filter((pkg) => ours(pkg) || (pkg.path !== null && piExtensionCopy(pkg.path) !== null));
  const [only] = copies;
  if (only === undefined) return { kind: "none" };
  if (copies.length === 1) {
    if (ours(only)) return { kind: "ours" };
    const older = only.path !== null && piExtensionCopy(only.path) === "older";
    return { kind: older ? "older" : "copy", source: only.source };
  }
  // Keep this checkout's copy when it is one of them, else the first; a local copy is removed by its path.
  const keep = copies.find(ours) ?? only;
  const remove = copies
    .filter((pkg) => pkg !== keep)
    .map((pkg) =>
      shellLine([PI_PROGRAM, "remove", /^[a-z]+:/.test(pkg.source) ? pkg.source : (pkg.path ?? pkg.source)]),
    );
  return { kind: "twice", sources: copies.map((pkg) => pkg.source), remove, ours: copies.some(ours) };
}

/**
 * Whether two paths name one file or folder: equal as written, or by real path (realpathSync.native) when both
 * resolve. On Windows (windows; by default whether node:fs works on a Windows file system here) both are compared by
 * windowsPathKey: in any case, with either separator, and without the `\\?\` prefix a program may write a long path with,
 * so `c:\users\me\plugin` and `\\?\C:\Users\me\plugin\` are one folder. Elsewhere exactly, case and all.
 */
export function samePath(a: string, b: string, windows = process.platform === "win32"): boolean {
  const key = (path: string) => (windows ? windowsPathKey(path) : path);
  if (key(a) === key(b)) return true;
  try {
    return key(realpathSync.native(a)) === key(realpathSync.native(b));
  } catch {
    return false;
  }
}

/**
 * A Windows path as samePath and isLauncherPath compare it: the `\\?\` prefix taken off (`\\?\UNC\server\share` is
 * `\\server\share`), normalized (`/` to `\`, `.` and `..` resolved), without a trailing separator but at its root,
 * lowercased. Pure.
 */
export function windowsPathKey(path: string): string {
  const plain = path.replace(/^[\\/]{2}\?[\\/](?:UNC[\\/])?/iu, (prefix) => (prefix.length > 4 ? "\\\\" : ""));
  const normal = win32.normalize(plain);
  const root = win32.parse(normal).root;
  return (normal.length > root.length ? normal.replace(/\\+$/u, "") : normal).toLowerCase();
}

export function isLauncherPath(path: string, wrapper: string, windows: boolean): boolean {
  return windows
    ? windowsPathKey(path) === windowsPathKey(win32.join(win32.dirname(wrapper), `${LAUNCHER_NAME}.cmd`))
    : samePath(path, wrapper, false);
}

/**
 * Whether version begins with dotted numbers that compare lower than oldest's, part by part, a missing part counting
 * as 0 (`2.9.2.1` < `2.15`, `20.11.1` < `22`). false for a version that does not begin with a number, so that
 * nothing unreadable counts as older. Pure.
 */
export function olderThan(version: string, oldest: string): boolean {
  const leading = /^\d+(?:\.\d+)*/.exec(version)?.[0];
  if (leading === undefined) return false;
  const have = leading.split(".").map(Number);
  const need = oldest.split(".").map(Number);
  for (let i = 0; i < Math.max(have.length, need.length); i++) {
    const [a, b] = [have[i] ?? 0, need[i] ?? 0];
    if (a !== b) return a < b;
  }
  return false;
}

/** A version of exactly three dotted numbers, nothing before or after. */
const THREE_PARTS = /^\d+\.\d+\.\d+$/;

/**
 * Whether version (`<major>.<minor>.<patch>`, numbers only) is older than than (olderThan); false when either is
 * another form, so that nothing unreadable, and no prerelease, counts as older. Pure.
 */
export function olderVersion(version: string, than: string): boolean {
  return THREE_PARTS.test(version) && THREE_PARTS.test(than) && olderThan(version, than);
}

/**
 * The `version` of a JSON manifest at path (a plugin's plugin.json in this checkout). Throws when the file cannot be
 * read or holds no string version: a checkout without its own manifest cannot install that unit.
 */
export function manifestVersion(path: string): string {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isPlainObject(value) || typeof value.version !== "string") throw new Error(`${path} names no version`);
  return value.version;
}
