// Commands reach the environment only through the injected Host.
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

/** For tests. observers adds no command-line option and does not change CLI output. */
export type RunCliOptions = {
  keyStore?: KeyStore | null;
  appModDir?: string;
  observers?: OpenStoreOptions["observers"];
};

const GENERAL_USAGE = "agent-whisker <command> [<args>] [--json] [--cwd <dir>]";

const GLOBAL_OPTIONS = {
  json: { type: "boolean" },
  cwd: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/**
 * Never throws: every error becomes one line on stderr and an exit code, and with --json also errorJson's line on
 * stdout. Never calls process.exit(): the entry point only sets process.exitCode.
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
 * Not for any other NotAStore, each about a directory init refuses; core's message on the line before is then the whole
 * answer. MCP's storeErrorResult keeps the same rule.
 */
function initRemedies(error: unknown, home: string | undefined): boolean {
  if (!(error instanceof StoreError) || error.code !== "NotAStore" || home === undefined) return false;
  return initCreatesStore(home);
}

/** For an error splitArguments throws before it can say. */
function jsonAsked(argv: readonly string[]): boolean {
  if (!Array.isArray(argv)) return false;
  const end = argv.indexOf("--");
  return (end === -1 ? argv : argv.slice(0, end)).includes("--json");
}

type SplitArguments = {
  name: string | undefined;
  args: string[];
  json: boolean;
  cwd: string | undefined;
  help: boolean;
};

/** A --cwd value starting with `-` must be written `--cwd=-x`. */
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

function helpFor(args: readonly string[]): string {
  if (args.length === 0) return generalHelp();
  const [name] = args;
  const command = args.length === 1 ? commands.find((candidate) => candidate.name === name) : undefined;
  if (command === undefined && args.length === 1 && name && !name.startsWith("-"))
    throw new UsageError(`unknown command '${displayField(name)}'`);
  if (command === undefined) throw new UsageError(`help takes one command name, got '${displayField(args.join(" "))}'`);
  return commandHelp(command);
}

function commandHelp(command: Command): string {
  return `${command.summary}\n\n${usageBlock(command)}${command.help ? `${command.help}\n` : ""}options for every command: --json, --cwd <dir>, --help\n`;
}

function usageBlock(command: Command | undefined): string {
  if (command === undefined) return `usage: ${GENERAL_USAGE}\nrun: agent-whisker help\n`;
  return command.usage
    .split("\n")
    .map((line, index) => `${index === 0 ? "usage: " : "       "}${line}\n`)
    .join("");
}
