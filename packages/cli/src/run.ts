// Parses global options, selects the command, builds its context, and owns help and error output.
// Commands reach the environment only through the injected Host; unknown commands and options are usage errors.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { type Host, initCreatesStore, type OpenStoreOptions, resolveHome, StoreError } from "@agent-whisker/core";
import {
  type Command,
  type CommandContext,
  displayField,
  EXIT,
  errorJson,
  errorLine,
  exitCodeOf,
  UsageError,
} from "./command.ts";
import { commands } from "./commands/index.ts";
import { nudgeCommand } from "./commands/nudge.ts";
import { versionCommand } from "./commands/version.ts";
import { APP_MOD_DIR } from "./install/external.ts";
import { type KeyStore, keyStoreFor, rerankKeyReader } from "./keystore.ts";
import { agentsInForce } from "./launcher.ts";

/**
 * Options for runCli, all meant for tests:
 * - keyStore: when given (null included), used instead of keyStoreFor(host), so a test can use a fake or simulate a
 *   platform without one.
 * - appModDir: when given (an absolute path), used instead of this repository's packages/herdr-plugin/app-mod/ as the
 *   source of the three Herdr app mod files; tests pass three made-up files in a temporary directory.
 * - observers: passed explicitly to the store handle the command opens; omitted means none. Adds no command-line
 *   option and does not change CLI output.
 */
export type RunCliOptions = {
  keyStore?: KeyStore | null;
  appModDir?: string;
  observers?: OpenStoreOptions["observers"];
};

/** The overall usage printed without a command or on a usage error. */
const GENERAL_USAGE = "agent-whisker <command> [<args>] [--json] [--cwd <dir>]";

/** Global options, accepted by every command. */
const GLOBAL_OPTIONS = {
  json: { type: "boolean" },
  cwd: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/**
 * Runs the command line once.
 *
 * Parameters:
 * - argv: command-line arguments without the node and script paths (main.ts passes process.argv.slice(2)).
 * - host: the only channel to the outside environment. Output goes only through host.out and host.err.
 * - options.keyStore: see RunCliOptions.
 * - options.observers: handle observers for this embedded call; see RunCliOptions.
 * Returns the exit code: 0 success; 1 failure; 2 usage error; 3 data directory not initialised. Never throws: every
 * error becomes one line on stderr and an exit code, and with --json also errorJson's line on stdout.
 * Side effects: the command's own; writes to host.out and host.err. Never calls process.exit() (the entry point only
 * sets process.exitCode).
 *
 * Steps:
 * 1. Recognise global options and the command name (splitArguments). An unknown option before the command name,
 *    --cwd without a value or --json with one is a usage error.
 * 2. No command name, or `help`: print help and return 0 (`help <command>` prints that command's usage). An unknown
 *    command is a usage error.
 * 3. With --help: print the command's description and usage and return 0 without running it.
 * 4. Build the CommandContext: home = resolveHome(host.env, host.homeDir) (a relative AGENT_WHISKER_HOME reports
 *    InvalidEvent and returns 1); cwd = --cwd resolved against host.cwd, or host.cwd; keyStore = options.keyStore or
 *    keyStoreFor(host); host = a copy of host whose rerankKey reads the rerank key from that key store once, a failed
 *    read again after a minute, and gives it only for the address it was kept for (rerankKeyReader), for the searches
 *    and the doctor probe of this call, an MCP server's included; checksIntegrity copied from the command's
 *    declaration; appModDir = options.appModDir or APP_MOD_DIR.
 * 5. Run the command and return its exit code; errors it throws go through errorLine and exitCodeOf.
 */
export async function runCli(argv: readonly string[], host: Host, options: RunCliOptions = {}): Promise<number> {
  let command: Command | undefined;
  let home: string | undefined;
  let json = jsonAsked(argv);
  try {
    const split = splitArguments(argv);
    json = split.json;
    if (split.name === undefined || split.name === "help") {
      host.out(split.name === "help" ? helpFor(split.args) : generalHelp());
      return EXIT.ok;
    }
    const name = split.name;
    command = commands.find((candidate) => candidate.name === name);
    if (command === undefined) throw new UsageError(`unknown command '${displayField(name)}'`);
    if (split.help) {
      host.out(commandHelp(command));
      return EXIT.ok;
    }
    if (name === "version" || name === "nudge") {
      const standalone = name === "version" ? versionCommand : nudgeCommand;
      return standalone.run({ args: split.args, host, json: split.json });
    }
    const keyStore = Object.hasOwn(options, "keyStore") ? (options.keyStore ?? null) : keyStoreFor(host);
    const agents = agentsInForce(host);
    home = resolveHome(host.env, host.homeDir);
    const ctx: CommandContext = {
      host: Object.freeze({ ...host, rerankKey: rerankKeyReader(keyStore, () => host.now()) }),
      observers: options.observers,
      home,
      cwd: split.cwd === undefined ? host.cwd : resolve(host.cwd, split.cwd),
      json: split.json,
      args: split.args,
      keyStore,
      checksIntegrity: command.checksIntegrity,
      appModDir: options.appModDir ?? APP_MOD_DIR,
      agents: agents.setting,
      agentsFrom: agents.from,
    };
    return await command.run(ctx);
  } catch (error) {
    if (json) host.out(errorJson(error, command?.name));
    host.err(errorLine(error, undefined, command?.name));
    if (error instanceof UsageError) host.err(usageBlock(command));
    else if (initRemedies(error, home)) host.err("run: agent-whisker init\n");
    return exitCodeOf(error);
  }
}

/**
 * Whether `agent-whisker init` is the remedy for error: a NotAStore when init would create a store in the data
 * directory home (core's initCreatesStore: it does not exist, or is an empty directory). Not for any other NotAStore,
 * each about a directory init refuses: a store of an earlier format (its message says it is converted once), one
 * without store.lock or truth/, a store.lock or journal.db that is not this store's, a directory holding other files;
 * core's message on the line before is then the whole answer. home undefined (resolveHome threw) gives false. MCP's
 * storeErrorResult keeps the same rule. Reads the directory only (initCreatesStore).
 */
function initRemedies(error: unknown, home: string | undefined): boolean {
  if (!(error instanceof StoreError) || error.code !== "NotAStore" || home === undefined) return false;
  return initCreatesStore(home);
}

/**
 * Whether argv asks for --json, for an error splitArguments throws before it can say: a bare `--json` before any `--`.
 */
function jsonAsked(argv: readonly string[]): boolean {
  if (!Array.isArray(argv)) return false;
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).includes("--json");
}

/** splitArguments' result: the command name (undefined when absent), the arguments for the command, and the three global options. */
type SplitArguments = {
  name: string | undefined;
  args: string[];
  json: boolean;
  cwd: string | undefined;
  help: boolean;
};

/**
 * Recognises global options and the command name. The command name is the first positional argument (one after `--`
 * counts too); args are the arguments after it with global options removed, `--` kept as is.
 * A global option given several times: --json and --help are still true, --cwd takes the last value.
 * Throws UsageError when argv is not an array of strings; another option or `--` precedes the command name; --json or
 * --help has a value; --cwd has no value, an empty value, or would take a following argument starting with `-`
 * (write `--cwd=-x` instead).
 */
function splitArguments(argv: readonly string[]): SplitArguments {
  if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string")) {
    throw new UsageError("the arguments must be strings");
  }
  const { tokens } = parseArgs({
    args: [...argv],
    options: GLOBAL_OPTIONS,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const consumed = new Set<number>();
  let nameIndex: number | undefined;
  let json = false;
  let help = false;
  let cwd: string | undefined;
  for (const token of tokens) {
    if (token.kind === "positional") {
      nameIndex ??= token.index;
      continue;
    }
    if (nameIndex === undefined && token.kind === "option" && ["--version", "-V"].includes(token.rawName)) {
      if (token.value !== undefined) throw new UsageError(`${token.rawName} takes no value`);
      nameIndex = token.index;
      continue;
    }
    if (token.kind !== "option" || !Object.hasOwn(GLOBAL_OPTIONS, token.name)) continue;
    if (token.name === "cwd") {
      const value = token.value;
      if (value === undefined || value === "") throw new UsageError("--cwd needs a directory");
      if (!token.inlineValue && value.startsWith("-")) {
        throw new UsageError(
          `--cwd needs a directory; to give one starting with '-', write --cwd=${displayField(value)}`,
        );
      }
      cwd = value;
      consumed.add(token.index);
      if (!token.inlineValue) consumed.add(token.index + 1);
      continue;
    }
    if (token.value !== undefined) throw new UsageError(`--${token.name} takes no value`);
    if (token.name === "json") json = true;
    else help = true;
    consumed.add(token.index);
  }
  const end = nameIndex ?? argv.length;
  for (let index = 0; index < end; index++) {
    if (!consumed.has(index))
      throw new UsageError(`unknown option '${displayField(argv[index] ?? "")}' before the command`);
  }
  if (nameIndex === undefined) return { name: undefined, args: [], json, cwd, help };
  const first = nameIndex + 1;
  const args = argv.slice(first).filter((_, offset) => !consumed.has(first + offset));
  return {
    name: argv[nameIndex] === "--version" || argv[nameIndex] === "-V" ? "version" : argv[nameIndex],
    args,
    json,
    cwd,
    help,
  };
}

/** The overall help, listing each command's summary in table order (by name). */
function generalHelp(): string {
  const width = Math.max(...commands.map((command) => command.name.length));
  const lines = [
    `usage: ${GENERAL_USAGE}`,
    "",
    "-V, --version: print the version of agent-whisker and Node",
    "commands:",
    ...commands.map((command) => `  ${command.name.padEnd(width)}  ${command.summary}`),
    "",
    "options for every command:",
    "  --json       print the result as one line of JSON",
    "  --cwd <dir>  use <dir> as the working directory",
    "  -h, --help   print the usage of the command",
    "",
    "The data directory is $AGENT_WHISKER_HOME, or ~/.agent-whisker when it is not set.",
    "Run agent-whisker help <command> for the usage of one command.",
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * `agent-whisker help [<command>]`: the overall help without an argument; with a known command name, that command's
 * description and usage.
 * Throws UsageError for more than one argument, an option, or an unknown command.
 */
function helpFor(args: readonly string[]): string {
  if (args.length === 0) return generalHelp();
  const [name] = args;
  const command = args.length === 1 ? commands.find((candidate) => candidate.name === name) : undefined;
  if (command === undefined && args.length === 1 && name && !name.startsWith("-"))
    throw new UsageError(`unknown command '${displayField(name)}'`);
  if (command === undefined) throw new UsageError(`help takes one command name, got '${displayField(args.join(" "))}'`);
  return commandHelp(command);
}

/** A command's description and usage, printed by `agent-whisker <name> --help` and `agent-whisker help <name>`. */
function commandHelp(command: Command): string {
  return `${command.summary}\n\n${usageBlock(command)}${command.help ? `${command.help}\n` : ""}options for every command: --json, --cwd <dir>, --help\n`;
}

/**
 * The usage printed after the error line on a usage error: the command's own, or the overall usage when the command
 * is unknown. Every line ends with a newline.
 */
function usageBlock(command: Command | undefined): string {
  if (command === undefined) return `usage: ${GENERAL_USAGE}\nrun: agent-whisker help\n`;
  return command.usage
    .split("\n")
    .map((line, index) => `${index === 0 ? "usage: " : "       "}${line}\n`)
    .join("");
}
