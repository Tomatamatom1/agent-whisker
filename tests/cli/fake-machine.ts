// The "fake machine": gives the install and doctor tests (tests/cli/install.test.ts, doctor.test.ts) a machine that
// never touches the real environment. Not a test file itself.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep, win32 } from "node:path";
import type { TestContext } from "node:test";
import cliManifest from "../../packages/cli/package.json" with { type: "json" };
import type { RunCliOptions } from "../../packages/cli/src/index.ts";
import { windowsInvocation } from "../../packages/core/src/host.ts";
import type { FakeCall, FakeHost, FakeHostOptions } from "../helpers/fake-host.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { type CliResult, cli, tempRoot } from "./cli-helpers.ts";

/**
 * The nine programs on the fake machine: the five agent programs install registers the MCP server with (claude,
 * codex, pi, agy, dsh), magpie, herdr for the Herdr TUI, herdr-app for the Herdr app and hc from herdr-core (the two
 * Herdrs are unrelated programs). None is required. dsh is there only when a test names it, so
 * the four other clients' tests keep the machines they were written for.
 */
export const FRAMEWORKS = ["claude", "codex", "pi", "agy", "dsh", "magpie", "herdr", "herdr-app", "hc"] as const;
export type Framework = (typeof FRAMEWORKS)[number];

/** Options for a machine that has only the named programs of FRAMEWORKS (no Magpie, no Herdr unless named). */
export function onlyPrograms(...names: Framework[]): MachineOptions {
  return { frameworks: Object.fromEntries(FRAMEWORKS.map((name) => [name, names.includes(name)])) };
}

/** An MCP server entry as a client holds it: the command and its arguments. */
export type ClientEntry = { command: string; args: string[] };

/** Where the fake pi and the fake agy keep their MCP servers (the files pi and Antigravity document). */
export function piMcpFile(homeDir: string): string {
  return join(homeDir, ".pi", "agent", "mcp.json");
}
export function agyMcpFile(homeDir: string): string {
  return join(homeDir, ".gemini", "config", "mcp_config.json");
}

/** A server as agy keeps it in mcp_config.json: a stdio command and arguments, or an http serverUrl, and disabled. */
export type AgyServer = { command?: string; args?: string[]; serverUrl?: string; disabled?: boolean };

/**
 * What agy 1.5.18 prints for `agy mcp list` (observed with a made-up HOME): `No MCP servers configured.` when there is
 * no server; otherwise a header and one line per server sorted by name, each column but the last padded with spaces to
 * its widest cell, counted in characters, plus two; TYPE is http for a serverUrl, STATUS disabled for `disabled: true`,
 * and COMMAND/URL the URL or the command and its arguments joined by spaces.
 */
export function agyListText(servers: Record<string, AgyServer>): string {
  const names = Object.keys(servers).sort();
  if (names.length === 0) return "No MCP servers configured.\n";
  const rows = [
    ["NAME", "TYPE", "STATUS", "COMMAND/URL"],
    ...names.map((name) => {
      const server = servers[name] ?? {};
      const url = server.serverUrl;
      const shown = url ?? [server.command ?? "", ...(server.args ?? [])].join(" ");
      return [name, url === undefined ? "stdio" : "http", server.disabled === true ? "disabled" : "enabled", shown];
    }),
  ];
  const length = (cell: string) => Array.from(cell).length;
  const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => length(row[column] ?? ""))) + 2);
  const line = (row: string[]) =>
    row.map((cell, column) => cell + " ".repeat(column < 3 ? (widths[column] ?? 0) - length(cell) : 0)).join("");
  return `${rows.map(line).join("\n")}\n`;
}

/** Writes an `mcpServers` file (pi's or Antigravity's) holding the given entries, two-space indented. */
export function writeMcpFile(path: string, servers: Record<string, unknown>): void {
  fakeFile(path, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`);
}

/** The `agent-whisker` entry of an `mcpServers` file, or null when the file or the entry is absent. */
export function mcpFileEntry(path: string): unknown {
  if (!existsSync(path)) return null;
  const value = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> };
  return value.mcpServers?.["agent-whisker"] ?? null;
}

export const PYTHON = process.platform === "win32" ? "python" : "python3";
export const CONVERTERS = ["pdftotext", "qpdf", "pandoc", PYTHON, "tesseract", "pdftoppm"] as const;
export type Converter = (typeof CONVERTERS)[number];

/** The three mod files (the mod-files section of the supplementary specification). */
export const MOD_FILES = ["main.js", "mod.json", "status.js"] as const;

/** Marker on the first line of main.js: install uses it to tell whether `mods/agent-whisker` was written by itself (the target rules of the supplementary specification). The test keeps its own copy. */
export const MOD_MARKER = "// agent-whisker mod for the Herdr app";

/** When main.js contains this marker the fake herdr-app check fails (see the file header). A real mod never contains this string. */
export const FAKE_CHECK_REJECTS = "FAKE_CHECK_REJECTS";

/**
 * The three made-up mod files: shaped as the supplementary specification describes (the marker on main.js's first
 * line, mod.json as that JSON) with fake contents, only for install to copy and for the fake herdr-app check to read.
 * They are not the real app mod files.
 */
export const FAKE_MOD: Readonly<Record<(typeof MOD_FILES)[number], string>> = {
  "main.js": `${MOD_MARKER}\n// a made-up mod for the install tests\nexport default class Fake {}\n`,
  "mod.json":
    '{ "place": "none", "title": "agent-whisker", "overlay": { "kind": "dialog", "width": 560, "height": 360 } }\n',
  "status.js": "// made up for the install tests\nexport const SAMPLE = {};\n",
};

/** The three paths in this repository that install uses. The test computes them from the test file's location without calling production code. */
const REPO = realpathSync(join(import.meta.dirname, "..", ".."));
export const PI_EXTENSION_DIR = join(REPO, "packages", "pi-extension");
export const HERDR_PLUGIN_DIR = join(REPO, "packages", "herdr-plugin");
export const MAIN_TS = join(REPO, "packages", "cli", "src", "main.ts");
/** This checkout, the marketplace install adds for the Claude Code plugin, and the plugin's folder in it. */
export const REPO_DIR = REPO;
export const CLAUDE_PLUGIN_DIR = join(REPO, "packages", "claude-plugin");

/** A Claude Code plugin install as `claude plugin list --json` shows it (the fields install reads). */
export type ClaudePlugin = {
  id: string;
  scope: string;
  enabled: boolean;
  readFromFolder?: string;
  installPath?: string;
};

/** This checkout's Antigravity plugin folder, which the antigravity-plugin step installs. */
export const ANTIGRAVITY_PLUGIN_DIR = join(REPO, "packages", "antigravity-plugin");

/** A Codex marketplace as `codex plugin marketplace list --json` lists it: its name and the local folder it is from. */
export type CodexMarketplace = { name: string; source: string };

/**
 * A Codex plugin install as `codex plugin list --json` lists it (the fields install reads): its id, the version of its
 * copy in Codex's cache, whether it is enabled, the folder it was copied from and its marketplace's folder.
 */
export type CodexPlugin = { id: string; version: string; enabled: boolean; path: string; marketplace: string };

/**
 * A plugin as `agy plugin list --json` lists it; its files are the folder `<home>/.gemini/config/plugins/<name>`, which
 * the fake `agy plugin install` copies, as the real one does. source is `antigravity` for a native plugin and
 * `claude-code` for one agy converted from a Claude Code plugin (observed on agy 1.5.18).
 */
export type AgyPlugin = { name: string; version: string; enabled: boolean; source: string };

/** Where the fake agy, as the real one, keeps an installed plugin's copy. */
export function agyPluginDir(homeDir: string, name: string): string {
  return join(homeDir, ".gemini", "config", "plugins", name);
}

/** The agent-whisker entry in magpie (only the fields the tests care about; other fields are dropped on show per omitempty). */
export type MagpieEntry = { command: string; args: string[]; agents: string[]; local: boolean; hub: string };

/** One installed herdr plugin. */
export type HerdrPlugin = { id: string; root: string; enabled: boolean };

/** State of the fake machine. Tests may change it directly to set up the situation they want. */
export type MachineState = {
  /** node in the login shell: path and version; null means not found. */
  loginNode: { path: string; version: string } | null;
  /** Path of each node executable → the version its `--version` reports (without v). Paths not in the table exit with 127. */
  nodes: Map<string, string>;
  /** The six programs: path and version found in the login shell; null means not found. */
  frameworks: Record<Framework, { path: string; version: string } | null>;
  /** Converter versions; null means absent. */
  converters: Record<Converter, string | null>;
  /** Path found by `command -v agent-whisker` in a non-interactive, non-login shell (commands started over SSH); null means not found. */
  sshAgentWhisker: string | null;
  /** The agent-whisker entry in magpie; null means none. */
  magpie: MagpieEntry | null;
  /** Claude Code's user-scope agent-whisker entry (`~/.claude.json`); null means none. */
  claude: ClientEntry | null;
  /** Claude Code's local-scope agent-whisker entries: project directory → entry, shown by a `get` run in that directory. */
  claudeLocal: Map<string, ClientEntry>;
  /** The Issue line of Claude Code's health check for the entry `get` shows; null means it connects. */
  claudeIssue: string | null;
  /** Claude Code's installs whose id starts with `agent-whisker@`, as `claude plugin list --json` lists them. */
  claudePlugins: ClaudePlugin[];
  /** The folder Claude Code's `agent-whisker` marketplace was added from; null means it has none. */
  claudeMarketplace: string | null;
  /** Codex's agent-whisker entry (`~/.codex/config.toml`); null means none. */
  codex: ClientEntry | null;
  /**
   * Whether that entry is enabled (`enabled = false` in config.toml switches it off; `codex mcp get --json` says so); a
   * string stands for an answer whose `enabled` is of another type.
   */
  codexEnabled: boolean | string;
  /** Codex's plugin marketplaces and plugin installs (`codex plugin marketplace list`, `codex plugin list`). */
  codexMarketplaces: CodexMarketplace[];
  codexPlugins: CodexPlugin[];
  /** agy's installed plugins (`agy plugin list --json`); each one's files are at agyPluginDir. */
  agyPlugins: AgyPlugin[];
  /**
   * The packages pi has at user level: an absolute path, installed by `pi install <path>` and listed by its path
   * relative to pi's agent directory, or a source of another kind (`git:…`, `npm:…`) with the path pi has it at.
   */
  piPackages: (string | { source: string; path: string })[];
  /** Status text of herdr's pi integration. */
  herdrPi: string;
  /** Plugins herdr has installed. */
  herdrPlugins: HerdrPlugin[];
  /** Whether launchd has dev.agent-whisker.service. */
  loaded: boolean;
  /**
   * Problem lines appended to stdout after every successful magpie command that changes an entry (add, local, router,
   * agents), one per item (no newline; colour codes allowed). Real magpie prints
   * `<amber !> <agent> <grey what:> <reason>` (printLibraryResult) and still exits with 0. Empty by default.
   */
  magpieProblems: string[];
  /**
   * Every `herdr-app check <folder>` call (including ones pre-empted by failNext): the folder path and the contents of
   * the three mod files inside it at that moment (null when absent). Tests use it to verify that the check sees exactly
   * the bytes of the source directory and that the checked folder is under TMPDIR.
   */
  appChecks: { dir: string; files: Record<string, string | null> }[];
  /**
   * Whether the PATH of the process under test finds the programs by their bare names (yes by default). With false, a
   * bare name exits 127, as a command systemHost cannot find; the path the login shell found still runs the program.
   */
  onPath: boolean;
  /**
   * Whether the login shell's PATH holds ~/.local/bin (yes by default): `command -v agent-whisker` there then finds the
   * launcher once it exists; with false, it finds nothing, as on a new macOS account.
   */
  localBinOnPath: boolean;
  /**
   * Another agent-whisker the login shell finds before the launcher (npm's link in a folder earlier on the PATH); null
   * means none.
   */
  otherAgentWhisker: string | null;
};

/** One injected failure: the first matching command (state-changing or not) is not executed and gets this result instead. Removed after one use. */
type Injected = { match: (line: string) => boolean; result: { code: number | null; stdout?: string; stderr?: string } };

/** Parameters of fakeMachine. */
export type MachineOptions = {
  /** node in the login shell: 26 (26.13.1, the default), 24 (24.18.0) or none. */
  loginNode?: "26" | "24" | null;
  /** Which programs are present (default: all but dsh, a machine with every other one installed; dsh when named). */
  frameworks?: Partial<Record<Framework, boolean>>;
  /** Which converter programs are present (all by default, a machine with every converter installed). */
  converters?: Partial<Record<Converter, boolean>>;
  /** Whether the Herdr app's own directory `<home>/.config/herdr-app` exists (yes by default: the app has been opened once). */
  appHome?: boolean;
};

/** The fake machine. */
export type FakeMachine = {
  /** The test's temporary root directory (under the system temp directory, removed when the test ends). */
  root: string;
  /** Temporary home directory: root/home. */
  homeDir: string;
  /** Where the machine's "installed programs" live: root/sys. Code under test must not write here. */
  sys: string;
  /** Paths of the two node executables (files under sys, never actually run: fakeHost does not start processes). */
  node26: string;
  node24: string;
  /** Default Herdr app directory: homeDir/.config/herdr-app (absent when appHome is false). */
  appHome: string;
  /** Where the mod is installed: appHome/mods/agent-whisker. */
  modTarget: string;
  /** The made-up mod source directory: root/mod-source, holding the three FAKE_MOD files. */
  modSource: string;
  /** TMPDIR of the fake host: root/tmp. */
  tmp: string;
  state: MachineState;
  /** Every state-changing command line (command and arguments joined by spaces), in call order. */
  mutations: string[];
  /** Command lines the fake machine does not recognise. */
  unknown: string[];
  /** Creates a fakeHost attached to this machine. Defaults: home homeDir, execPath node26, nodeVersion 26.13.1,
   *  AGENT_WHISKER_KEYSTORE in env pointing at .keys under home (the file implementation, so the private key also stays
   *  in the temporary home), TMPDIR tmp. Values in options override these (env is merged: a given env still carries these
   *  two entries unless explicitly overridden). The host is recorded in cliOptionsOf's table, so install and doctor run
   *  through it use modSource as the mod source directory. */
  host(options?: Partial<FakeHostOptions>): FakeHost;
  /** The next command matching match gets result and is not executed. */
  failNext(match: (line: string) => boolean, result: Injected["result"]): void;
};

/** User id used by launchctl on the fake machine. */
export const UID = "501";

/**
 * Why a test of install, or of doctor's macOS rows, is skipped on Windows: install is macOS only for now, and the
 * made-up macOS machine keeps its files in this machine's temporary directory, whose Windows paths are not what a
 * macOS login shell prints.
 */
export const MADE_UP_MACOS =
  process.platform === "win32" &&
  "install is macOS only for now, and this test's made-up macOS machine has Windows paths here, which a macOS login shell never prints";

/** A made-up "home directory" that only appears in fake output (herdr's integration path, pi's config directory). Unrelated to the test's temp directory. */
const FIXTURE_HOME = "/Users/fixture";

/**
 * Host created by each fake machine → the options runCli should get when the CLI runs through it (the mod source
 * directory). A WeakMap, so the entry goes away when the host is collected. Why tests do not pass it themselves: the
 * install and doctor tests have dozens of `installJson(host, …)` calls, and all of them should use this machine's
 * made-up source directory rather than the repository's, whose presence varies between checkouts and must not change
 * the results.
 */
const HOST_OPTIONS = new WeakMap<FakeHost, RunCliOptions>();

/** Options to pass when the CLI runs on a fake machine's host (see HOST_OPTIONS); an empty object for hosts not created by a fake machine. */
export function cliOptionsOf(host: FakeHost): RunCliOptions {
  return HOST_OPTIONS.get(host) ?? {};
}

/** Runs the CLI once on a fake machine's host with cliOptionsOf(host); values in options override it. */
export function machineCli(host: FakeHost, argv: readonly string[], options: RunCliOptions = {}): Promise<CliResult> {
  return cli(host, argv, { ...cliOptionsOf(host), ...options });
}

/** Creates a fake machine. The frameworks are "installed" (their commands are found) but nothing of agent-whisker is installed: this is the "empty machine" the specification describes. */
export function fakeMachine(t: TestContext, options: MachineOptions = {}): FakeMachine {
  const root = tempRoot(t);
  const homeDir = join(root, "home");
  const sys = join(root, "sys");
  mkdirSync(homeDir, { recursive: true });
  const node26 = fakeFile(join(sys, "node-26", "bin", "node"), "fake node 26\n");
  const node24 = fakeFile(join(sys, "node-24", "bin", "node"), "fake node 24\n");
  // pi links to a node script outside any npm package, so doctor runs `pi --version`.
  fakeFile(join(sys, "lib", "pi", "cli.js"), "#!/usr/bin/env node\n// fake pi\n");
  mkdirSync(join(sys, "bin"), { recursive: true });
  symlinkSync(join("..", "lib", "pi", "cli.js"), join(sys, "bin", "pi"));
  for (const name of FRAMEWORKS.filter((entry) => entry !== "pi")) fakeFile(join(sys, "bin", name), "#!/bin/sh\n");
  const appHome = join(homeDir, ".config", "herdr-app");
  if (options.appHome ?? true) mkdirSync(appHome, { recursive: true });
  const modSource = join(root, "mod-source");
  for (const name of MOD_FILES) fakeFile(join(modSource, name), FAKE_MOD[name]);
  const tmp = join(root, "tmp");
  mkdirSync(tmp);

  const versions: Record<Framework, string> = {
    claude: "2.1.332",
    codex: "0.172.0",
    pi: "7.1.2",
    agy: "1.5.18",
    dsh: "0.2.2-rc.5",
    magpie: "0.2.17",
    herdr: "3.4.5",
    "herdr-app": "0.1.16",
    hc: "0.1.21",
  };
  const frameworks = {} as MachineState["frameworks"];
  for (const name of FRAMEWORKS) {
    const present = options.frameworks?.[name] ?? name !== "dsh";
    frameworks[name] = present ? { path: join(sys, "bin", name), version: versions[name] } : null;
  }
  const converterVersions: Record<Converter, string> = {
    pdftotext: "26.03.0",
    qpdf: "12.4.0",
    pandoc: "3.10.2",
    python: "3.12.0",
    python3: "3.12.0",
    tesseract: "5.5.3",
    pdftoppm: "26.03.0",
  };
  const converters = {} as MachineState["converters"];
  for (const name of CONVERTERS)
    converters[name] = (options.converters?.[name] ?? true) ? converterVersions[name] : null;
  const loginNode = options.loginNode === undefined ? "26" : options.loginNode;
  const state: MachineState = {
    loginNode:
      loginNode === null
        ? null
        : loginNode === "26"
          ? { path: node26, version: "26.13.1" }
          : { path: node24, version: "24.18.0" },
    nodes: new Map([
      [node26, "26.13.1"],
      [node24, "24.18.0"],
    ]),
    frameworks,
    converters,
    sshAgentWhisker: null,
    magpie: null,
    claude: null,
    claudeLocal: new Map(),
    claudeIssue: null,
    claudePlugins: [],
    claudeMarketplace: null,
    codex: null,
    codexEnabled: true,
    codexMarketplaces: [],
    codexPlugins: [],
    agyPlugins: [],
    piPackages: [],
    herdrPi: "not installed",
    herdrPlugins: [],
    loaded: false,
    magpieProblems: [],
    appChecks: [],
    onPath: true,
    localBinOnPath: true,
    otherAgentWhisker: null,
  };
  const mutations: string[] = [];
  const unknown: string[] = [];
  const injected: Injected[] = [];

  const answer = (asked: FakeCall): { code?: number | null; stdout?: string; stderr?: string } => {
    if (!state.onPath && (FRAMEWORKS as readonly string[]).includes(asked.command)) return { code: 127 };
    // A program run at the path the login shell found for it is that program.
    const named = FRAMEWORKS.find((name) => state.frameworks[name]?.path === asked.command);
    const call = named === undefined ? asked : { ...asked, command: named };
    const line = [call.command, ...call.args].join(" ");
    const asLine = [asked.command, ...asked.args].join(" ");
    const failure = injected.findIndex((entry) => entry.match(line) || entry.match(asLine));
    const mutating = isMutating(call);
    if (mutating) mutations.push(line);
    if (call.command === "herdr-app" && call.args[0] === "check")
      state.appChecks.push(appCheckRecord(call.args[1] ?? ""));
    if (failure >= 0) {
      const [entry] = injected.splice(failure, 1);
      return entry?.result ?? { code: 1 };
    }
    const probe = /^printf '\\nagent-whisker:lookup\\n'; (.+) \|\| exit 1$/.exec(call.args[1] ?? "");
    if (probe?.[1] && (call.args[0] === "-lc" || call.args[0] === "-c")) {
      const result = respond(state, { ...call, args: [call.args[0], probe[1]] }, homeDir);
      if (result) return { ...result, stdout: `Welcome back\nagent-whisker:lookup\n${result.stdout ?? ""}` };
    }
    const result = respond(state, call, homeDir);
    // The entry-changing magpie command succeeded: like real magpie, problem lines go to stdout and the exit code is
    // unchanged (see MachineState.magpieProblems).
    if (result !== undefined && mutating && call.command === "magpie" && (result.code ?? 0) === 0) {
      const problems = state.magpieProblems.map((problem) => `${problem}\n`).join("");
      return { ...result, stdout: `${result.stdout ?? ""}${problems}` };
    }
    if (result === undefined) {
      unknown.push(line);
      return { code: 127 };
    }
    return result;
  };

  return {
    root,
    homeDir,
    sys,
    node26,
    node24,
    appHome,
    modTarget: join(appHome, "mods", "agent-whisker"),
    modSource,
    tmp,
    state,
    mutations,
    unknown,
    host(overrides = {}) {
      const made = fakeHost({
        homeDir,
        execPath: node26,
        nodeVersion: "26.13.1",
        ...overrides,
        env: { AGENT_WHISKER_KEYSTORE: `file:${join(homeDir, ".keys")}`, TMPDIR: tmp, ...(overrides.env ?? {}) },
        fallback: answer,
      });
      HOST_OPTIONS.set(made, { appModDir: modSource });
      return made;
    },
    failNext(match, result) {
      injected.push({ match, result });
    },
  };
}

/** Whether a command changes machine state (code under test may call these only after --apply names the step). */
function isMutating(call: FakeCall): boolean {
  const [a, b, c] = call.args;
  if (call.command === "herdr") return (a === "integration" && b !== "status") || (a === "plugin" && b !== "list");
  if (call.command === "pi") return a !== "list" && a !== "--version";
  if (call.command === "claude") {
    return !(a === "--version" || (a === "mcp" && b === "get") || (a === "plugin" && b === "list"));
  }
  if (call.command === "codex") {
    const lists = b === "list" || (b === "marketplace" && c === "list");
    return !(a === "--version" || (a === "mcp" && (b === "get" || b === "list")) || (a === "plugin" && lists));
  }
  if (call.command === "agy") return !(a === "--version" || ((a === "mcp" || a === "plugin") && b === "list"));
  // install and doctor run no dsh command but its version query: dsh is read through its files.
  if (call.command === "dsh") return a !== "--version";
  if (call.command === "magpie") return !(a === "library" && b === "mcp" && c === "show") && a !== "--version";
  if (call.command === "/bin/launchctl") return a !== "print";
  if (call.command === "/usr/bin/security") return true;
  // herdr-app check writes gpui-kit.d.ts and jsconfig.json into the checked folder (as the supplementary specification
  // describes).
  if (call.command === "herdr-app") return a === "check";
  return false;
}

/** What one herdr-app check saw: the folder and the contents of the three mod files in it (null when absent or unreadable). Recorded before answering, unaffected by failNext. */
function appCheckRecord(dir: string): { dir: string; files: Record<string, string | null> } {
  const files: Record<string, string | null> = {};
  for (const name of MOD_FILES) {
    try {
      files[name] = readFileSync(join(dir, name), "utf8");
    } catch {
      files[name] = null;
    }
  }
  return { dir, files };
}

/**
 * The fake `herdr-app check <dir>` (see the file header): first writes gpui-kit.d.ts and jsconfig.json into the folder
 * like the real one (when the folder exists), then judges it. It fails when the folder is missing or not a folder,
 * main.js is missing, mod.json is not JSON, or main.js contains FAKE_CHECK_REJECTS.
 */
function fakeAppCheck(dir: string): { code: number; stdout: string; stderr: string } {
  const isDir = existsSync(dir) && lstatSync(dir).isDirectory();
  if (isDir) {
    writeFileSync(join(dir, "gpui-kit.d.ts"), "// written by the fake herdr-app check\n");
    writeFileSync(join(dir, "jsconfig.json"), '{ "compilerOptions": {} }\n');
  }
  const read = (name: string): string | null => {
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch {
      return null;
    }
  };
  let problem: string | null = null;
  const main = isDir ? read("main.js") : null;
  const modJson = isDir ? read("mod.json") : null;
  if (!isDir) problem = `${dir} is not a folder`;
  else if (main === null) problem = "main.js: not found";
  else if (main.includes(FAKE_CHECK_REJECTS))
    problem = "main.js:3: render() threw: the fake herdr-app rejects this mod";
  else if (modJson !== null && !isJson(modJson)) problem = "mod.json: not valid JSON";
  if (problem !== null) return { code: 1, stdout: `check failed: ${dir}\n`, stderr: `error: ${problem}\n` };
  return { code: 0, stdout: `check passed: ${dir}\n`, stderr: "" };
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Answers a command according to machine state; returns undefined when unrecognised. State-changing commands update state here. */
function respond(
  state: MachineState,
  call: FakeCall,
  homeDir: string,
): { code?: number | null; stdout?: string; stderr?: string } | undefined {
  const { command, args } = call;
  const words = args.join(" ");
  // A framework that is not installed cannot start by name: 127 (the same answer systemHost gives for a command it
  // cannot find). This is a recognised command, so it is not recorded in unknown.
  if ((FRAMEWORKS as readonly string[]).includes(command) && state.frameworks[command as Framework] === null) {
    return { code: 127 };
  }

  // Login shell and non-login shell.
  if (["/bin/zsh", "/bin/bash", "/bin/sh"].includes(command) && args.length === 2) {
    const [flag, script] = args;
    if (flag === "-lc" && script === "command -v node && node -v") {
      return state.loginNode === null
        ? { code: 1 }
        : { stdout: `${state.loginNode.path}\nv${state.loginNode.version}\n` };
    }
    const lookup = /^command -v ([a-z-]+)$/.exec(script ?? "");
    if (flag === "-lc" && lookup !== null && (FRAMEWORKS as readonly string[]).includes(lookup[1] ?? "")) {
      const found = state.frameworks[lookup[1] as Framework];
      return found === null ? { code: 1 } : { stdout: `${found.path}\n` };
    }
    if (flag === "-c" && script === "command -v agent-whisker") {
      return state.sshAgentWhisker === null ? { code: 1 } : { stdout: `${state.sshAgentWhisker}\n` };
    }
    if (flag === "-lc" && script === "command -v agent-whisker") {
      if (state.otherAgentWhisker !== null) return { stdout: `${state.otherAgentWhisker}\n` };
      const launcher = launcherOf(homeDir);
      return state.localBinOnPath && existsSync(launcher) ? { stdout: `${launcher}\n` } : { code: 1 };
    }
    return undefined;
  }

  // Converters: looked up via PATH, 127 when absent; when present only the version query form is
  // recognised.
  if ((CONVERTERS as readonly string[]).includes(command)) {
    const version = state.converters[command as Converter];
    if (version === null) return { code: 127 };
    if (command === PYTHON && words === "--version") return { stdout: `Python ${version}\n` };
    if (command === "tesseract" && words === "--version") return { stdout: `tesseract ${version}\n` };
    if (command === "pdftoppm" && words === "-v") return { stderr: `pdftoppm version ${version}\n` };
    if (command === "pdftotext" && words === "-v") {
      return {
        stderr: `pdftotext version ${version}\nCopyright 2005-2026 The Poppler Developers - http://poppler.freedesktop.org\nCopyright 1996-2011, 2022 Glyph & Cog, LLC\n`,
      };
    }
    if (command === "qpdf" && words === "--version") {
      return { stdout: `qpdf version ${version}\nRun qpdf --copyright to see copyright and license information.\n` };
    }
    if (command === "pandoc" && words === "--version") {
      return { stdout: `pandoc ${version}\nFeatures: +server +lua\nScripting engine: Lua 5.4\n` };
    }
    return undefined;
  }

  // --version of each program.
  if (words === "--version") {
    const version = state.nodes.get(command);
    if (version !== undefined) return { stdout: `v${version}\n` };
    for (const name of FRAMEWORKS) {
      const found = state.frameworks[name];
      if (found !== null && name === command) {
        // The first line as each program's --version prints it: Claude Code `<version> (Claude Code)`, Codex
        // `codex-cli <version>`, pi and agy the version alone, the others `<name> <version>`.
        const first = {
          claude: `${found.version} (Claude Code)`,
          codex: `codex-cli ${found.version}`,
          pi: found.version,
          agy: found.version,
          dsh: found.version,
        }[name as string];
        return { stdout: `${first ?? `${name} ${found.version}`}\n` };
      }
    }
    return undefined;
  }

  if (command === "herdr") {
    if (words === "integration status") {
      const lines = [
        `pi: ${state.herdrPi} (${FIXTURE_HOME}/.pi/agent/extensions/herdr-agent-state.ts)`,
        `claude: current (v9) (${FIXTURE_HOME}/.claude/hooks/herdr-agent-state.sh)`,
        `codex: not installed (${FIXTURE_HOME}/.codex/herdr-agent-state.sh)`,
      ];
      return { stdout: `${lines.join("\n")}\n` };
    }
    if (words === "integration install pi") {
      state.herdrPi = "current (v9)";
      return { stdout: "installed pi integration\n" };
    }
    if (words === "plugin list") {
      if (state.herdrPlugins.length === 0) return { stdout: "No plugins installed.\n" };
      const n = state.herdrPlugins.length;
      const lines = [`${n} plugin${n === 1 ? "" : "s"} installed:`];
      for (const plugin of state.herdrPlugins) {
        lines.push(`- ${plugin.id} (${plugin.id}) ${plugin.enabled ? "enabled" : "disabled"} [local:${plugin.root}]`);
        lines.push(`  config: ${FIXTURE_HOME}/.config/herdr/plugins/${plugin.id}`);
      }
      return { stdout: `${lines.join("\n")}\n` };
    }
    if (args[0] === "plugin" && args[1] === "link" && args.length === 3) {
      const root = args[2] ?? "";
      const manifest = join(root, "herdr-plugin.toml");
      if (!existsSync(manifest)) return { code: 1, stderr: `no herdr-plugin.toml in ${root}\n` };
      const herdrVersion = state.frameworks.herdr?.version ?? "0.0.0";
      const checked = checkHerdrManifest(readFileSync(manifest, "utf8"), herdrVersion);
      if ("error" in checked) return { code: 1, stderr: `${checked.error}\n` };
      state.herdrPlugins.push({ id: checked.id, root, enabled: true });
      return { stdout: `linked ${checked.id}\n` };
    }
    // `herdr plugin unlink <id>` with Herdr's server running; herdr 0.9.0 was seen only without one, when it exits 1
    // with `server_not_running` on stderr (a test gives that answer through failNext), so this success line is made up.
    if (args[0] === "plugin" && args[1] === "unlink" && args.length === 3) {
      const id = args[2] ?? "";
      if (!state.herdrPlugins.some((plugin) => plugin.id === id)) return { code: 1, stderr: `no plugin ${id}\n` };
      state.herdrPlugins = state.herdrPlugins.filter((plugin) => plugin.id !== id);
      return { stdout: `unlinked ${id}\n` };
    }
    return undefined;
  }

  // Only the forms with --no-approve are recognised (see the file header): bare `pi list` and `pi install <path>`
  // fall through to the final undefined as unrecognised commands.
  if (command === "pi") {
    if (words === "list --no-approve") {
      if (state.piPackages.length === 0) return { stdout: "No packages installed.\n" };
      const agentDir = join(homeDir, ".pi", "agent");
      const lines = ["User packages:"];
      for (const entry of state.piPackages) {
        if (typeof entry === "string") lines.push(`  ${relative(agentDir, entry)}`, `    ${entry}`);
        else lines.push(`  ${entry.source}`, `    ${entry.path}`);
      }
      return { stdout: `${lines.join("\n")}\n` };
    }
    if (args[0] === "install" && args.length === 3 && args[2] === "--no-approve") {
      const path = args[1] ?? "";
      if (!state.piPackages.includes(path)) state.piPackages.push(path);
      return { stdout: `Installed ${path}\n` };
    }
    // `pi remove <path> --no-approve`, as pi 1.6.1 answered it in a made-up home.
    if (args[0] === "remove" && args.length === 3 && args[2] === "--no-approve") {
      const path = args[1] ?? "";
      if (!state.piPackages.includes(path)) return { code: 1, stderr: `No matching package found for ${path}\n` };
      state.piPackages = state.piPackages.filter((entry) => entry !== path);
      return { stdout: `Removing ${path}...\nRemoved ${path}\n` };
    }
    const added = stdioAdd(args, ["mcp", "add", "agent-whisker"]);
    if (added !== null) {
      const path = piMcpFile(homeDir);
      const result = addToMcpFile(path, added);
      if ("error" in result) return { code: 1, stderr: `Could not update ${path}: ${result.error}\n` };
      const verb = result.replaced ? "Replaced" : "Added";
      return { stdout: `${verb} global MCP server "agent-whisker" in ${path}.\nCheck it with: pi mcp list\n` };
    }
    if (words === "mcp remove agent-whisker") {
      const path = piMcpFile(homeDir);
      if (!removeFromMcpFile(path)) {
        return { code: 1, stderr: `No global MCP server named "agent-whisker" in ${path}.\n` };
      }
      return { stdout: `Removed global MCP server "agent-whisker" from ${path}.\n` };
    }
    return undefined;
  }

  // Claude Code: `get` shows the local-scope entry of the directory it runs in before the user-scope one, and prints
  // the lines observed with a made-up home; `add --scope user` refuses a name it already has.
  if (command === "claude") {
    // `claude plugin list --json` and `claude plugin install <name> --marketplace <folder> --scope user` as Claude Code
    // 2.1.332 answered them with a made-up CLAUDE_CONFIG_DIR: a builtin
    // plugin is always listed; a marketplace already added from another folder is refused on stderr with exit 1.
    if (words === "plugin list --json") {
      const builtin = { id: "cc-plugin-privacy@builtin", version: "unknown", scope: "user", enabled: true };
      const rows = state.claudePlugins.map((row) => ({
        version: "0.5.0",
        ...row,
        installedAt: "2026-01-01T00:00:00.000Z",
      }));
      return { stdout: `${JSON.stringify([...rows, builtin], null, 2)}\n` };
    }
    const [verb, sub, name, flag, folder, scopeFlag, scope] = args;
    if (
      verb === "plugin" &&
      sub === "install" &&
      name === "agent-whisker" &&
      flag === "--marketplace" &&
      scopeFlag === "--scope" &&
      args.length === 7 &&
      folder !== undefined
    ) {
      if (state.claudeMarketplace !== null && state.claudeMarketplace !== folder) {
        return {
          code: 1,
          stdout: "Adding marketplace…\n",
          stderr: `✘ Failed to add marketplace: Marketplace "agent-whisker" is already added from a different source (dir:${state.claudeMarketplace}). To use this source instead, remove that marketplace first with /plugin marketplace remove agent-whisker.\n`,
        };
      }
      state.claudeMarketplace = folder;
      const id = "agent-whisker@agent-whisker";
      if (state.claudePlugins.some((row) => row.id === id && row.scope === scope)) {
        return {
          stdout: `Marketplace 'agent-whisker' is already added\nPlugin "${id}" is already installed (scope: ${scope})\n`,
        };
      }
      state.claudePlugins.push({
        id,
        scope: scope ?? "user",
        enabled: true,
        readFromFolder: join(folder, "packages", "claude-plugin"),
      });
      return { stdout: `Adding marketplace…\n✔ Successfully installed plugin: ${id} (scope: ${scope})\n` };
    }
    // As Claude Code 2.1.332 answered it in a made-up home: removing the marketplace uninstalls its plugins too.
    if (words === "plugin marketplace remove agent-whisker") {
      if (state.claudeMarketplace === null) {
        return { code: 1, stderr: "✘ Failed to remove marketplace: Marketplace 'agent-whisker' not found\n" };
      }
      state.claudeMarketplace = null;
      const gone = state.claudePlugins.filter((row) => row.id.endsWith("@agent-whisker"));
      state.claudePlugins = state.claudePlugins.filter((row) => !gone.includes(row));
      const also = gone.map((row) => `  ${row.id}\n`).join("");
      return {
        stdout: `✔ Successfully removed marketplace: agent-whisker\n${gone.length === 0 ? "" : `Also uninstalled ${gone.length} plugin from this marketplace:\n${also}`}`,
      };
    }
    if (words === "mcp get agent-whisker") {
      const local = call.cwd === undefined ? undefined : state.claudeLocal.get(call.cwd);
      const entry = local ?? state.claude;
      if (entry === null) {
        return { code: 1, stderr: 'No MCP server named "agent-whisker". Run `claude mcp add` to add one.\n' };
      }
      const scope =
        local === undefined
          ? "User config (available in all your projects)"
          : "Local config (private to you in this project)";
      const status =
        state.claudeIssue === null
          ? // what Claude Code answers in the new empty folder the check runs in
            ["  Status: - Not checked (folder not trusted; run `claude` here)"]
          : ["  Status: ✘ Failed to connect", `  Issue: ${state.claudeIssue}`];
      const lines = [
        "agent-whisker:",
        `  Scope: ${scope}`,
        ...status,
        "  Type: stdio",
        `  Command: ${entry.command}`,
        `  Args: ${entry.args.join(" ")}`,
        "  Environment:",
        "",
        `To remove this server, run: claude mcp remove agent-whisker -s ${local === undefined ? "user" : "local"}`,
      ];
      return { stdout: `${lines.join("\n")}\n` };
    }
    const added = stdioAdd(args, ["mcp", "add", "--scope", "user", "agent-whisker"]);
    if (added !== null) {
      if (state.claude !== null) return { code: 1, stderr: "MCP server agent-whisker already exists in user config\n" };
      state.claude = added;
      return {
        stdout: `Added stdio MCP server agent-whisker with command: ${[added.command, ...added.args].join(" ")} to user config\nFile modified: ${FIXTURE_HOME}/.claude.json\n`,
      };
    }
    if (words === "mcp remove --scope user agent-whisker") {
      if (state.claude === null)
        return { code: 1, stderr: "No user-scoped MCP server found with name: agent-whisker\n" };
      state.claude = null;
      return { stdout: "Removed MCP server agent-whisker from user config\n" };
    }
    return undefined;
  }

  // Codex: `get --json` as observed with a made-up CODEX_HOME; `add` replaces an entry of the same name silently.
  if (command === "codex") {
    if (args[0] === "plugin") return codexPlugin(state, args.slice(1), homeDir);
    if (words === "mcp get agent-whisker --json") {
      if (state.codex === null) return { code: 1, stderr: "Error: No MCP server named 'agent-whisker' found.\n" };
      const value = {
        name: "agent-whisker",
        enabled: state.codexEnabled,
        disabled_reason: null,
        transport: {
          type: "stdio",
          command: state.codex.command,
          args: state.codex.args,
          env: null,
          env_vars: [],
          cwd: null,
        },
        enabled_tools: null,
        disabled_tools: null,
        startup_timeout_sec: null,
        tool_timeout_sec: null,
      };
      return { stdout: `${JSON.stringify(value, null, 2)}\n` };
    }
    const added = stdioAdd(args, ["mcp", "add", "agent-whisker"]);
    if (added !== null) {
      state.codex = added;
      // The real `add` writes ~/.codex/config.toml; its directory is where Codex keeps its instruction file too.
      mkdirSync(join(homeDir, ".codex"), { recursive: true });
      return { stdout: "Added global MCP server 'agent-whisker'.\n" };
    }
    // Codex 0.172.0 exits 0 whether or not it had the entry.
    if (words === "mcp remove agent-whisker") {
      const had = state.codex !== null;
      state.codex = null;
      return {
        stdout: had ? "Removed global MCP server 'agent-whisker'.\n" : "No MCP server named 'agent-whisker' found.\n",
      };
    }
    return undefined;
  }

  // agy 1.5.18 as observed with a made-up HOME: `add` writes the
  // user-level mcp_config.json, replacing an entry of the same name, and refuses a file that is not JSON; `list` reads
  // that file and prints agyListText, or the same error.
  if (command === "agy") {
    if (args[0] === "plugin") return agyPlugin(state, args.slice(1), homeDir);
    const path = agyMcpFile(homeDir);
    const unparsable = (why: string) => ({
      code: 1,
      stderr: `Error: failed to parse ${path}: failed to parse JSON config: ${why}\n`,
    });
    if (words === "mcp list") {
      if (!existsSync(path)) return { stdout: agyListText({}) };
      try {
        const value = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, AgyServer> };
        return { stdout: agyListText(value.mcpServers ?? {}) };
      } catch (error) {
        return unparsable((error as Error).message);
      }
    }
    const added = stdioAdd(args, ["mcp", "add", "agent-whisker"]);
    if (added !== null) {
      const result = addToMcpFile(path, added, { disabled: false });
      if ("error" in result) return unparsable(result.error);
      return { stdout: `Added MCP server "agent-whisker" (stdio)\n` };
    }
    if (words === "mcp remove agent-whisker") {
      if (!removeFromMcpFile(path)) return { code: 1, stderr: 'Error: MCP server "agent-whisker" not found\n' };
      return { stdout: 'Removed MCP server "agent-whisker"\n' };
    }
    return undefined;
  }

  if (command === "magpie" && args[0] === "library" && args[1] === "mcp") {
    const [, , verb, name, ...rest] = args;
    if (name !== "agent-whisker") return undefined;
    const missing = { code: 1, stderr: "magpie: no server called agent-whisker\n" };
    if (verb === "show" && rest.length === 0) {
      return state.magpie === null ? missing : { stdout: `${showJson(state.magpie)}\n` };
    }
    if (verb === "add") {
      if (state.magpie !== null) return { code: 1, stderr: "magpie: agent-whisker is already in the library\n" };
      // Mirrors SplitServerWords in Magpie's internal/library/mcp_options.go: --local and agents=… are settings,
      // everything else is the command.
      const cmd: string[] = [];
      let local = false;
      let agents: string[] = [];
      for (const word of rest) {
        if (word === "--local") local = true;
        else if (word.startsWith("agents=")) agents = word.slice("agents=".length).split(",").filter(Boolean);
        else cmd.push(word);
      }
      const [program, ...programArgs] = cmd;
      if (program === undefined) return { code: 1, stderr: "magpie: a URL or a command is needed\n" };
      state.magpie = { command: program, args: programArgs, agents, local, hub: "" };
      return { stdout: "✓ written into pi, claude, codex\n" };
    }
    if (state.magpie === null) return missing;
    if (verb === "local" && rest.length === 1 && rest[0] === "on") {
      state.magpie.local = true;
      return { stdout: "✓ agent-whisker is kept to this computer\n" };
    }
    if (verb === "router" && rest.length === 1 && rest[0] === "direct") {
      state.magpie.hub = "direct";
      return { stdout: "✓ written into pi\n" };
    }
    if (verb === "agents" && rest.length === 1) {
      state.magpie.agents = (rest[0] ?? "").split(",").filter(Boolean).sort();
      return { stdout: "✓ written into pi\n" };
    }
    if (verb === "rm" && rest.length === 0) {
      state.magpie = null;
      return { stdout: "✓ removed\n" };
    }
    return undefined;
  }

  if (command === "herdr-app" && args[0] === "check" && args.length === 2) return fakeAppCheck(args[1] ?? "");

  if (command === "/usr/bin/id" && words === "-u") return { stdout: `${UID}\n` };
  if (command === "/bin/launchctl") {
    const target = `gui/${UID}/dev.agent-whisker.service`;
    if (words === `print ${target}`) return { code: state.loaded ? 0 : 113 };
    if (args[0] === "bootstrap" && args[1] === `gui/${UID}` && args.length === 3) {
      if (!existsSync(args[2] ?? "")) return { code: 5, stderr: "Bootstrap failed: 5: Input/output error\n" };
      state.loaded = true;
      return {};
    }
    if (words === `bootout ${target}`) {
      state.loaded = false;
      return {};
    }
    // A restart of a loaded service: the new process writes its state file again, with its own start time and the
    // version of the code it runs, this checkout's.
    if (words === `kickstart -k ${target}` && state.loaded) {
      const file = join(homeDir, ".agent-whisker", "run", "service.json");
      if (existsSync(file)) {
        const old = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        const version = cliManifest.version;
        writeFileSync(file, `${JSON.stringify({ ...old, startedMs: Date.now() + 1000, version })}\n`);
      }
      return {};
    }
    return undefined;
  }
  return undefined;
}

/**
 * `codex plugin …` as Codex 0.172.0 answered it with a made-up CODEX_HOME, the network denied (none of these reached for
 * it): `marketplace list --json`, `marketplace add <folder>` (the marketplace's name from the folder's
 * `.claude-plugin/marketplace.json`; a second add from the same folder says so and exits 0, one from another folder is
 * refused with exit 1), `list --json` (the installed plugins only, each with the version of its copy), and
 * `add <plugin>@<marketplace>` (copies the plugin at its Codex manifest's version, replacing an earlier copy, and turns
 * it on, also when it was off). The cache folder printed is the one Codex names.
 */
function codexPlugin(
  state: MachineState,
  args: readonly string[],
  homeDir: string,
): { code?: number; stdout?: string; stderr?: string } | undefined {
  const words = args.join(" ");
  if (words === "marketplace list --json") {
    const marketplaces = state.codexMarketplaces.map((market) => ({
      name: market.name,
      root: market.source,
      marketplaceSource: { sourceType: "local", source: market.source },
    }));
    return { stdout: `${JSON.stringify({ marketplaces }, null, 2)}\n` };
  }
  if (args[0] === "marketplace" && args[1] === "add" && args.length === 3) {
    const folder = args[2] ?? "";
    const manifest = join(folder, ".claude-plugin", "marketplace.json");
    if (!existsSync(manifest)) return { code: 1, stderr: `Error: no marketplace found in ${folder}\n` };
    const name = (JSON.parse(readFileSync(manifest, "utf8")) as { name: string }).name;
    const added = state.codexMarketplaces.find((market) => market.name === name);
    const root = `Installed marketplace root: ${folder}\n`;
    if (added?.source === folder)
      return { stdout: `Marketplace \`${name}\` is already added from ${folder}.\n${root}` };
    if (added !== undefined) {
      return {
        code: 1,
        stderr: `Error: marketplace '${name}' is already added from a different source; remove it before adding this source\n`,
      };
    }
    state.codexMarketplaces.push({ name, source: folder });
    return { stdout: `Added marketplace \`${name}\` from ${folder}.\n${root}` };
  }
  const local = words === "list --json --marketplace agent-whisker";
  if (words === "list --json" || local) {
    const installed = state.codexPlugins
      .filter(({ id }) => !local || id.endsWith("@agent-whisker"))
      .map((plugin) => {
        const [name = "", marketplaceName = ""] = plugin.id.split("@");
        return {
          pluginId: plugin.id,
          name,
          marketplaceName,
          version: plugin.version,
          installed: true,
          enabled: plugin.enabled,
          source: { source: "local", path: plugin.path },
          marketplaceSource: { sourceType: "local", source: plugin.marketplace },
          installPolicy: "AVAILABLE",
          authPolicy: "ON_INSTALL",
        };
      });
    return { stdout: `${JSON.stringify({ installed, available: [] }, null, 2)}\n` };
  }
  if (args[0] === "add" && args.length === 2) {
    const id = args[1] ?? "";
    const [name = "", marketName = ""] = id.split("@");
    const market = state.codexMarketplaces.find((entry) => entry.name === marketName);
    const missing = { code: 1, stderr: `Error: plugin \`${name}\` was not found in marketplace \`${marketName}\`\n` };
    if (market === undefined) return missing;
    const listed = JSON.parse(readFileSync(join(market.source, ".claude-plugin", "marketplace.json"), "utf8")) as {
      plugins: { name: string; source: string }[];
    };
    const entry = listed.plugins.find((plugin) => plugin.name === name);
    if (entry === undefined) return missing;
    const path = join(market.source, entry.source);
    const version = (
      JSON.parse(readFileSync(join(path, ".codex-plugin", "plugin.json"), "utf8")) as { version: string }
    ).version;
    state.codexPlugins = state.codexPlugins.filter((plugin) => plugin.id !== id);
    state.codexPlugins.push({ id, version, enabled: true, path, marketplace: market.source });
    const cache = join(homeDir, ".codex", "plugins", "cache", marketName, name, version);
    return {
      stdout: `Added plugin \`${name}\` from marketplace \`${marketName}\`.\nInstalled plugin root: ${cache}\n`,
    };
  }
  // `remove <plugin>@<marketplace>` and `marketplace remove <name>` as Codex 0.172.0 answered them; what either says
  // for one that is not there was not seen, so that answer is made up.
  if (args[0] === "remove" && args.length === 2) {
    const id = args[1] ?? "";
    const [name = "", marketName = ""] = id.split("@");
    if (!state.codexPlugins.some((plugin) => plugin.id === id)) {
      return { code: 1, stderr: `Error: plugin \`${name}\` is not installed\n` };
    }
    state.codexPlugins = state.codexPlugins.filter((plugin) => plugin.id !== id);
    return { stdout: `Removed plugin \`${name}\` from marketplace \`${marketName}\`.\n` };
  }
  if (args[0] === "marketplace" && args[1] === "remove" && args.length === 3) {
    const name = args[2] ?? "";
    if (!state.codexMarketplaces.some((market) => market.name === name)) {
      return { code: 1, stderr: `Error: marketplace \`${name}\` is not configured\n` };
    }
    state.codexMarketplaces = state.codexMarketplaces.filter((market) => market.name !== name);
    return { stdout: `Removed marketplace \`${name}\`.\n` };
  }
  return undefined;
}

/**
 * `agy plugin list --json` and `agy plugin install <folder>` as agy 1.5.18 answered them with a made-up HOME, the
 * network denied: the list is a JSON array, `[]` when empty; install copies the folder to agyPluginDir under the name
 * in its plugin.json, replacing an earlier copy ("(replaced existing installation)") and keeping it disabled when it
 * was; the list then shows that name, its version, enabled, `antigravity` and the copy's path.
 */
function agyPlugin(
  state: MachineState,
  args: readonly string[],
  homeDir: string,
): { code?: number; stdout?: string; stderr?: string } | undefined {
  if (args.join(" ") === "list --json") {
    const rows = state.agyPlugins.map((plugin) => ({
      name: plugin.name,
      enabled: plugin.enabled,
      version: plugin.version,
      source: plugin.source,
      path: agyPluginDir(homeDir, plugin.name),
    }));
    return { stdout: `${JSON.stringify(rows, null, 2)}\n` };
  }
  if (args[0] === "install" && args.length === 2) {
    const folder = args[1] ?? "";
    const manifest = join(folder, "plugin.json");
    if (!existsSync(manifest)) return { code: 1, stderr: `Error: install target must be a directory: ${folder}\n` };
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8")) as { name: string; version: string };
    const before = state.agyPlugins.find((plugin) => plugin.name === name);
    const target = agyPluginDir(homeDir, name);
    rmSync(target, { recursive: true, force: true });
    cpSync(folder, target, { recursive: true });
    state.agyPlugins = state.agyPlugins.filter((plugin) => plugin.name !== name);
    state.agyPlugins.push({ name, version, enabled: before?.enabled ?? true, source: "antigravity" });
    const replaced = before === undefined ? "" : " (replaced existing installation)";
    return { stdout: `  [ok]    ${name}\n          Installed to ${target}${replaced}\n` };
  }
  // agy 1.5.18 says this, exit 0, for any name, one it does not have included.
  if (args[0] === "uninstall" && args.length === 2) {
    const name = args[1] ?? "";
    rmSync(agyPluginDir(homeDir, name), { recursive: true, force: true });
    state.agyPlugins = state.agyPlugins.filter((plugin) => plugin.name !== name);
    return { stdout: `Uninstalled plugin "${name}"\n` };
  }
  return undefined;
}

/**
 * Output of `magpie library mcp show`: Go's json.MarshalIndent(s.Server, "", "  "). Field order and omitempty follow
 * Magpie's internal/library/mcp.go: name, transport, command, args (omitted when empty), agents (always),
 * local (omitted when false), hub (omitted when empty). JSON.stringify with two-space indentation matches MarshalIndent.
 */
function showJson(entry: MagpieEntry): string {
  const value: Record<string, unknown> = { name: "agent-whisker", transport: "stdio", command: entry.command };
  if (entry.args.length > 0) value.args = entry.args;
  value.agents = entry.agents;
  if (entry.local) value.local = true;
  if (entry.hub !== "") value.hub = entry.hub;
  return JSON.stringify(value, null, 2);
}

/**
 * Top-level `key = "value"` lines of a herdr plugin manifest (before the first line starting with `[`), in order.
 * Only lines whose value is a single double-quoted string are recognised (as `id`, `name`, `version` and
 * `min_herdr_version` are written), optionally followed by a `#` comment; other lines such as arrays are skipped. The
 * repository has no TOML parser and does not add a dependency for one: recognising this manifest's forms line by line
 * is enough. The line count is capped and the loop is bounded. Used by the fake herdr's `plugin link` and by the
 * install.test.ts tests that read the real manifest.
 */
export function manifestTopLines(text: string): { key: string; value: string }[] {
  const lines = text.split("\n");
  assert.ok(lines.length <= 4096, "a plugin manifest is not this long");
  const out: { key: string; value: string }[] = [];
  for (const line of lines) {
    const body = line.trim();
    if (body.startsWith("[")) break;
    const pair = /^([A-Za-z0-9_]+)\s*=\s*"([^"\\]*)"\s*(?:#.*)?$/.exec(body);
    if (pair !== null) out.push({ key: pair[1] ?? "", value: pair[2] ?? "" });
  }
  return out;
}

/** Three numeric `major.minor.patch` parts (Version::parse in Herdr's src/update.rs: an optional leading v is stripped, exactly three parts). */
function herdrVersionOf(text: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Manifest validation the fake herdr performs before linking a plugin, mirroring Herdr's
 * load_plugin_manifest: the top level must have id, name and version (missing ones are serde's parse error
 * `plugin_manifest_parse_failed`); a missing min_herdr_version or one that is not `major.minor.patch` is
 * `invalid_plugin_min_herdr_version`; one newer than the running herdr (herdrVersion) is
 * `plugin_requires_newer_herdr`. Returns the plugin id on success. Only the forms manifestTopLines recognises are
 * supported.
 */
function checkHerdrManifest(text: string, herdrVersion: string): { id: string } | { error: string } {
  const top = new Map(manifestTopLines(text).map((entry) => [entry.key, entry.value]));
  for (const key of ["id", "name", "version"]) {
    if (!top.has(key)) return { error: `plugin_manifest_parse_failed: missing field \`${key}\`` };
  }
  const wanted = top.get("min_herdr_version");
  if (wanted === undefined || wanted.trim() === "") {
    return { error: "invalid_plugin_min_herdr_version: plugin min_herdr_version is required" };
  }
  const required = herdrVersionOf(wanted);
  if (required === null) {
    return {
      error: "invalid_plugin_min_herdr_version: plugin min_herdr_version must be a semantic version like 0.9.5",
    };
  }
  const current = herdrVersionOf(herdrVersion) ?? [0, 0, 0];
  const newer = required.findIndex((part, index) => part !== current[index]);
  if (newer >= 0 && (required[newer] ?? 0) > (current[newer] ?? 0)) {
    return { error: `plugin_requires_newer_herdr: plugin requires Herdr ${required.join(".")} or newer` };
  }
  return { id: top.get("id") ?? "" };
}

/**
 * The entry of a stdio add command shaped `<prefix…> -- <command> [args…]`; null when args has another shape (the
 * command is then not one the fake machine knows).
 */
function stdioAdd(args: readonly string[], prefix: readonly string[]): ClientEntry | null {
  if (args.length < prefix.length + 2 || prefix.some((word, index) => args[index] !== word)) return null;
  if (args[prefix.length] !== "--") return null;
  const [command, ...rest] = args.slice(prefix.length + 1);
  return command === undefined ? null : { command, args: rest };
}

/**
 * Sets the agent-whisker entry of an `mcpServers` file as pi and agy do, keeping the other entries, with extra fields
 * (agy writes `disabled: false`); refuses a file that is not JSON.
 */
function addToMcpFile(
  path: string,
  entry: ClientEntry,
  extra: Record<string, unknown> = {},
): { replaced: boolean } | { error: string } {
  let value: { mcpServers?: Record<string, unknown> } = {};
  if (existsSync(path)) {
    try {
      value = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      return { error: String((error as Error).message) };
    }
  }
  const servers = value.mcpServers ?? {};
  const replaced = "agent-whisker" in servers;
  servers["agent-whisker"] = { command: entry.command, args: entry.args, ...extra };
  value.mcpServers = servers;
  fakeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  return { replaced };
}

/**
 * Takes the agent-whisker entry out of an `mcpServers` file, writing the rest again as pi and agy do (both left
 * `{ "mcpServers": {} }` after their remove in a made-up home); false when the file or the entry is absent.
 */
function removeFromMcpFile(path: string): boolean {
  if (!existsSync(path)) return false;
  const value = JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> };
  if (value.mcpServers === undefined || !("agent-whisker" in value.mcpServers)) return false;
  delete value.mcpServers["agent-whisker"];
  fakeFile(path, `${JSON.stringify(value, null, 2)}\n`);
  return true;
}

/** Writes a file (creating parent directories) and returns its path. */
function fakeFile(path: string, content: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** The file each program has on the Windows twin: Claude Code's and agy's are `.exe`, the npm-installed ones `.cmd` shims. */
const WINDOWS_FILES: Record<Framework, string> = {
  claude: "claude.exe",
  codex: "codex.cmd",
  pi: "pi.cmd",
  agy: "agy.exe",
  dsh: "dsh.cmd",
  magpie: "magpie.cmd",
  herdr: "herdr.exe",
  "herdr-app": "herdr-app.exe",
  hc: "hc.exe",
};

/**
 * The Windows twin of the made-up machine: the same machine, its programs found as a Windows host finds them, by core's
 * lookup of a PATH folder (`sys/winbin`, the only folder on PATH) and PATHEXT, each as the file in WINDOWS_FILES, at
 * the path win32.join gives it (a backslash path on every platform, which only the fake machine's command table reads)
 * and its node as `sys/winbin/node.exe`, the host's execPath. The platform is win32, so install and doctor take their
 * Windows paths; nothing is registered, nothing reads the registry. overrides: as FakeMachine.host (env is merged).
 */
export function windowsHost(machine: FakeMachine, overrides: Partial<FakeHostOptions> = {}): FakeHost {
  const bin = join(machine.sys, "winbin");
  const node = fakeFile(join(bin, "node.exe"), "fake node.exe\n");
  machine.state.nodes.set(node, "26.13.1");
  machine.state.nodes.set(win32.join(bin, "node.exe"), "26.13.1");
  for (const name of FRAMEWORKS) {
    const present = machine.state.frameworks[name];
    if (present === null) continue;
    fakeFile(join(bin, WINDOWS_FILES[name]), "fake program\n");
    present.path = win32.join(bin, WINDOWS_FILES[name]);
  }
  const made = machine.host({
    platform: "win32",
    execPath: node,
    ...overrides,
    env: { PATH: bin, ...(overrides.env ?? {}) },
  });
  // A real Windows host starts a `.cmd` through core's rule, which refuses some arguments before anything runs (code
  // 127 and the reason on stderr); the twin applies the same rule, then answers as the machine does.
  const answer = made.run;
  return Object.assign(made, {
    run: (...call: Parameters<typeof answer>) => {
      const [command, args] = call;
      const plan = windowsInvocation(command, args, { platform: "win32", env: made.env });
      if (plan === null || !("refused" in plan)) return answer(...call);
      made.calls.push({ command, args: [...args] });
      return { code: 127, stdout: "", stderr: plan.refused };
    },
  });
}

// ---------------------------------------------------------------------------
// Running commands and reading results
// ---------------------------------------------------------------------------

/** One step in install --json. */
export type StepJson = { id: string; status: string; detail: string; commands: string[][] };

/**
 * Runs `install … --json` once and returns the exit code and every step (as an object keyed by id, plus the raw
 * array). stderr must be empty. runCli's options are cliOptionsOf(host) (this fake machine's made-up mod source
 * directory) plus options.
 */
export async function installJson(
  host: FakeHost,
  args: readonly string[],
  options?: RunCliOptions,
): Promise<{ code: number; steps: StepJson[]; byId: Record<string, StepJson>; notes: string[]; result: CliResult }> {
  const result = await machineCli(host, ["install", ...args, "--json"], options);
  assert.equal(result.stderr, "", `install ${args.join(" ")} wrote to standard error: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout) as { steps: StepJson[]; notes?: string[] };
  // `schema` comes first; `rule` (the rule block's text and size) follows `steps` while a rules step still has the
  // block to add; `notes` (what stays, and how to delete it) follows them in a removal of the launchers or the data
  // directory's step.
  assert.ok(
    ["schema,steps", "schema,steps,rule", "schema,steps,notes"].includes(Object.keys(parsed).join(",")),
    Object.keys(parsed).join(","),
  );
  const byId: Record<string, StepJson> = {};
  for (const step of parsed.steps) {
    assert.deepEqual(Object.keys(step), ["id", "status", "detail", "commands"], `the shape of step ${step.id}`);
    byId[step.id] = step;
  }
  return { code: result.code, steps: parsed.steps, byId, notes: parsed.notes ?? [], result };
}

/** Each step's status, keyed by id. */
export function statuses(steps: readonly StepJson[]): Record<string, string> {
  return Object.fromEntries(steps.map((step) => [step.id, step.status]));
}

/** The four per-client MCP steps of the clients with a command, in the order of install's CLIENTS rows. */
export const MCP_STEPS = ["mcp-claude", "mcp-codex", "mcp-pi", "mcp-antigravity"] as const;

/** The five rules steps, in the order of install's CLIENTS rows. */
export const RULE_STEPS = ["rules-claude", "rules-codex", "rules-pi", "rules-antigravity", "rules-dsh"] as const;

/** The steps that install each program's own unit after the MCP steps. */
export const UNIT_STEPS = ["claude-plugin", "codex-plugin", "antigravity-plugin", "dsh-plugin", "dsh-skill"] as const;

/**
 * The twenty-five steps in order: sessions after frameworks, the five MCP steps after pi-package (dsh's last), then
 * the units of Claude Code, Codex, Antigravity and dsh, the five rules steps, herdr-mod after herdr-plugin and before
 * service.
 */
export const STEP_IDS = [
  "node",
  "frameworks",
  "sessions",
  "wrapper",
  "init",
  "herdr-pi",
  "pi-package",
  ...MCP_STEPS,
  "mcp-dsh",
  ...UNIT_STEPS,
  ...RULE_STEPS,
  "herdr-plugin",
  "herdr-mod",
  "service",
] as const;

/** The launcher on a fake machine. */
export function launcherOf(homeDir: string): string {
  return join(homeDir, ".local", "bin", "agent-whisker");
}

/** The taskstate launcher the wrapper step writes beside it. */
export function taskstateOf(homeDir: string): string {
  return join(homeDir, ".local", "bin", "taskstate");
}

/** The taskstate launcher's text as the specification gives it (the test's own copy, not production's). */
export function taskstateText(node: string): string {
  const bin = join(REPO, "packages", "claude-plugin", "bin", "taskstate");
  return `#!/bin/sh\n# taskstate of agent-whisker, written by agent-whisker install\nexec "${node}" "${bin}" "$@"\n`;
}

/** Each client's add command as install runs it (the test's own copy, not production's). */
export function clientAdds(launcher: string): Record<(typeof MCP_STEPS)[number], string[]> {
  return {
    "mcp-claude": ["claude", "mcp", "add", "--scope", "user", "agent-whisker", "--", launcher, "mcp"],
    "mcp-codex": ["codex", "mcp", "add", "agent-whisker", "--", launcher, "mcp"],
    "mcp-pi": ["pi", "mcp", "add", "agent-whisker", "--", launcher, "mcp"],
    "mcp-antigravity": ["agy", "mcp", "add", "agent-whisker", "--", launcher, "mcp"],
  };
}

/** Each client's remove command as install's messages give it. */
export const CLIENT_REMOVES: Record<(typeof MCP_STEPS)[number], string> = {
  "mcp-claude": "claude mcp remove --scope user agent-whisker",
  "mcp-codex": "codex mcp remove agent-whisker",
  "mcp-pi": "pi mcp remove agent-whisker",
  "mcp-antigravity": "agy mcp remove agent-whisker",
};

// ---------------------------------------------------------------------------
// File system snapshots
// ---------------------------------------------------------------------------

/** Depth and entry limits for snapshots. */
const TREE_MAX_DEPTH = 32;
const TREE_MAX_ENTRIES = 100_000;

/**
 * State of a directory tree: keys are paths relative to dir (separated by `/`), values are `dir <mode>`,
 * `link <target>` or `file <sha256> <mode> <mtime>`. Directory modification times are not recorded: opening a SQLite
 * database creates and then deletes the -wal and -shm helper files in its directory, which changes the directory's
 * mtime although no file inside changed (measured: opening an initialized data directory, reading identity and index
 * status, and closing changed only the mtimes of truth/ and derived/). An empty Map when dir does not exist.
 */
export function treeState(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  const walk = (current: string, depth: number): void => {
    assert.ok(depth <= TREE_MAX_DEPTH, `treeState: ${current} is too deep`);
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      assert.ok(out.size < TREE_MAX_ENTRIES, "treeState: too many entries");
      const path = join(current, entry.name);
      const key = relative(dir, path).split(sep).join("/");
      const stats = lstatSync(path);
      if (entry.isSymbolicLink()) out.set(key, `link ${readlinkSync(path)}`);
      else if (entry.isDirectory()) {
        out.set(key, `dir ${(stats.mode & 0o777).toString(8)}`);
        walk(path, depth + 1);
      } else {
        const hash = createHash("sha256").update(readFileSync(path)).digest("hex");
        out.set(key, `file ${hash} ${(stats.mode & 0o777).toString(8)} ${stats.mtimeMs}`);
      }
    }
  };
  walk(dir, 0);
  return out;
}

/** Paths (relative) added, removed or changed between two snapshots, sorted. */
export function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((key) => before.get(key) !== after.get(key)).sort();
}

/**
 * Asserts that every path changed under root this time is under allowed (prefixes relative to root): code under test
 * writes only to the temporary home (and any custom data directory the test names) and never touches sys/, the
 * machine's "installed programs" (no file is written outside the temporary home).
 */
export function assertChangesWithin(
  before: Map<string, string>,
  after: Map<string, string>,
  allowed: readonly string[],
  what: string,
): void {
  for (const path of changedPaths(before, after)) {
    assert.ok(
      allowed.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)),
      `${what} changed ${path}, outside ${allowed.join(", ")}`,
    );
  }
}

/** The three paths install would write in the real environment (none should exist before acceptance on the real machine; the test only checks existence and never reads contents). */
const REAL_PATHS = [
  join(homedir(), ".agent-whisker"),
  join(homedir(), ".local", "bin", "agent-whisker"),
  join(homedir(), "Library", "LaunchAgents", "dev.agent-whisker.service.plist"),
];

/**
 * Records whether those three real-environment paths exist and asserts at the end of the test that this has not
 * changed: however wrong a test goes, it never installs anything into the real home. Only calls existsSync and never
 * reads contents (tests must not reach the real home; this is an extra safeguard).
 */
export function guardRealEnvironment(t: TestContext): void {
  const before = REAL_PATHS.map((path) => existsSync(path));
  t.after(() => {
    assert.deepEqual(
      REAL_PATHS.map((path) => existsSync(path)),
      before,
      "a test created or removed something in the real home directory",
    );
  });
}

/** Asserts that the fake machine received no command it does not recognise (in particular no unrecognised state-changing command). */
export function assertKnownCommandsOnly(machine: FakeMachine): void {
  assert.deepEqual(machine.unknown, [], "the fake machine was sent commands it does not know");
}
