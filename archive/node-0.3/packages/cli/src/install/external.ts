import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { envValue, findProgram, type Host, isPlainObject } from "@agent-whisker/core";

/** Every command and message install and doctor give is built from this and LAUNCHER_NAME. */
export const SERVER_NAME = "agent-whisker";

export { isWantedNode, WANTED_NODE_TEXT } from "../node-version.ts";

export const LAUNCHER_NAME = "agent-whisker";

export const CHECK_TIMEOUT_MS = 10_000;
export const COLD_CHECK_TIMEOUT_MS = 120_000;

/**
 * Actions change the environment (magpie writes the entry into every agent's configuration, pi reads and writes
 * settings), so they are slower than checks, but they cannot wait forever either.
 */
export const ACTION_TIMEOUT_MS = 60_000;

/**
 * /tmp is not the Windows fallback, since there it is \tmp on whatever drive is current. A relative value is never
 * used: there is no telling what it is relative to.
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

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");

/** In the npm package the modules are JavaScript, since Node refuses TypeScript under node_modules. */
export const LAUNCHER_ENTRY = join(REPO_ROOT, "packages", "cli", "src", `main${extname(import.meta.filename)}`);

export const PI_EXTENSION_DIR = join(REPO_ROOT, "packages", "pi-extension");

export const HERDR_PLUGIN_DIR = join(REPO_ROOT, "packages", "herdr-plugin");

export const APP_MOD_DIR = join(HERDR_PLUGIN_DIR, "app-mod");

/**
 * On Windows it is the launcher's settings file, `<LAUNCHER_NAME>.mjs`. packages/service's launchAgentPaths computes
 * the same path (the service package cannot import the CLI), so a rename changes both.
 */
export function wrapperPathOf(host: Host): string {
  return join(host.homeDir, ".local", "bin", host.platform === "win32" ? `${LAUNCHER_NAME}.mjs` : LAUNCHER_NAME);
}

/** taskstate keeps its own copy, in bin/. */
const TASK_HOME_PARTS = [".local", "state", "agent-whisker-task"];

/** Codex's writable_roots takes it under `~`. */
const TASK_HOME_SHOWN = `~/${TASK_HOME_PARTS.join("/")}`;

/**
 * A relative value (`~/x` too: no shell expands it here) is ignored as taskstate ignores it: each process would take it
 * against its own working directory, and the hooks run in the session's project. tests/cli/install-units.test.ts holds
 * taskstate's copy of the rule equal.
 */
export function taskHomeOf(host: Pick<Host, "env" | "homeDir">): string {
  const given = host.env.AGENT_WHISKER_TASK_HOME;
  return given !== undefined && given !== "" && isAbsolute(given) ? given : join(host.homeDir, ...TASK_HOME_PARTS);
}

export function taskHomeShown(host: Pick<Host, "env" | "homeDir">): string {
  const home = taskHomeOf(host);
  return home === join(host.homeDir, ...TASK_HOME_PARTS) ? TASK_HOME_SHOWN : home;
}

/** silent: killed for a timeout or excess output (code null), or failed to start (127). */
export type Answer =
  | { kind: "answered"; code: number; stdout: string; stderr: string }
  | { kind: "silent"; why: string; started: boolean };

/**
 * 127 counts as "failed to start": Host's convention when a command is not found. The login-shell probes turn a missing
 * inner command into exit 1 so it is not mistaken for a missing shell.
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

export function exitedText(argv: readonly string[], answer: { code: number; stderr: string }): string {
  const first = (answer.stderr.split("\n").find((part) => part.trim() !== "") ?? "").trim().slice(0, 200);
  return `${shellLine(argv)} exited with ${answer.code}${first === "" ? "" : `: ${first}`}`;
}

export function unrecognised(argv: readonly string[]): string {
  return `unrecognised output from ${shellLine(argv)}`;
}

export class StepFailure extends Error {
  readonly commands: string[][];

  constructor(detail: string, commands: readonly (readonly string[])[]) {
    super(detail);
    this.name = "StepFailure";
    this.commands = commands.map((command) => [...command]);
  }
}

/**
 * A sentence means a command that exited 0 did not really succeed. runCommands is shared by every program install runs
 * and knows no program's rules, so the caller supplies them.
 */
export type OutputCheck = (argv: readonly string[], stdout: string) => string | null;

/**
 * Each command is recorded in ran before it runs, so on failure ran includes the failing one. Later commands do not
 * run; the next install's check sees any state a partial failure left behind.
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

/** Only for human-readable messages; --json's commands are argument arrays. */
export function shellLine(argv: readonly string[]): string {
  return argv
    .map((word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`))
    .join(" ");
}

function nonEmptyLines(text: string): string[] {
  return text
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * The programs read here do not colour output off a terminal, but FORCE_COLOR and the like can make them colour anyway.
 */
export function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC-prefixed escape sequences are exactly what it removes.
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

/** The `node` row of the step table shows it verbatim. */
export const LOGIN_NODE_SCRIPT = "command -v node && node -v";

/** The fallback is /bin/zsh on macOS, where it is the login shell's default, /bin/sh elsewhere. */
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

/** unknown is not missing: steps using it fail their check and do not run the action. */
export type Lookup = { kind: "found"; path: string } | { kind: "missing" } | { kind: "unknown"; why: string };

export const HERDR_TUI = "herdr";

/** The window is Herdr.app, a program separate from the TUI. */
export const HERDR_APP = "herdr-app";

/** Their commands' names would not tell them apart in "is not installed" lines. */
export const HERDR_TUI_NAME = "Herdr TUI";
export const HERDR_APP_NAME = "the Herdr app";

/** Takes part in no decision; doctor only reports its version. */
export const HERDR_CORE = "hc";

/**
 * Asked once per name, so within one install a step cannot say a program is present while another says it is not.
 * Each install and each doctor makes a new one.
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
 * A step that reports a program found runs that copy, not what this process's PATH finds under the name (another
 * copy, or none).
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
 * name must be hard-coded by the caller (`[a-z-]+`), never outside text. Exit 0 with one line may not be an absolute
 * path (a shell function). On Windows there is no login shell: core's findProgram looks the name up on PATH and
 * PATHEXT, never unknown.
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

export type NodeInfo = { path: string; version: string };

export type LoginNode = { kind: "found"; node: NodeInfo } | { kind: "missing" } | { kind: "unknown"; why: string };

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

/** Read-only: `node --version` runs no script. */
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

export const HERDR_INTEGRATION_STATUS: readonly string[] = ["herdr", "integration", "status"];

/** An unknown status is null, not guessed. */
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

export const HERDR_PLUGIN_LIST: readonly string[] = ["herdr", "plugin", "list"];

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
 * In pi's package-manager CLI, package commands first call createCommandSettingsManager; with no trust option and
 * project resources to trust in the current directory, it loads and runs installed extensions, installs missing
 * packages, and may persist the trust decision. `--no-approve` cuts that path; what remains is only the lock file pi
 * creates when reading settings. install's working directory is wherever a person runs it, so relying on "no .pi/ in
 * the current directory" is not an option.
 */
export const PI_NO_APPROVE = "--no-approve";

export const PI_PROGRAM = "pi";

const PI_LIST: readonly string[] = [PI_PROGRAM, "list", PI_NO_APPROVE];

type PiPackage = { source: string; path: string | null };

/**
 * Only user level counts: `pi install <path>` without -l installs at user level, and the project section varies with
 * pi's working directory.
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
 * "older": the root package with a `pi` field whose `extensions` holds the root's entry but is not the same field, as
 * a Git copy from before the field named the skills.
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

export type PiPackageLook =
  | { kind: "none" }
  | { kind: "ours" }
  | { kind: "copy"; source: string }
  | { kind: "older"; source: string }
  | { kind: "twice"; sources: string[]; remove: string[]; ours: boolean }
  | { kind: "unknown"; why: string };

/** twice: pi loads each copy, so remove holds the commands that take out all but one. */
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
 * On Windows `c:\users\me\plugin` and `\\?\C:\Users\me\plugin\` are one folder. windows defaults to whether node:fs
 * works on a Windows file system here.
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

/** false for a version that does not begin with a number, so that nothing unreadable counts as older. */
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

const THREE_PARTS = /^\d+\.\d+\.\d+$/;

/** false for any other form, so that nothing unreadable, and no prerelease, counts as older. */
export function olderVersion(version: string, than: string): boolean {
  return THREE_PARTS.test(version) && THREE_PARTS.test(than) && olderThan(version, than);
}

/** A checkout without its own manifest cannot install that unit. */
export function manifestVersion(path: string): string {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isPlainObject(value) || typeof value.version !== "string") throw new Error(`${path} names no version`);
  return value.version;
}
