// Defines the command contract plus the shared argument parsing, output and error description.
// Usage errors and execution failures get different exit codes; human-facing fields escape control characters while
// JSON keeps the original values.
import { parseArgs } from "node:util";
import {
  type AgentsSetting,
  HARNESSES,
  type Harness,
  type Host,
  type OpenStoreOptions,
  oneLine,
  StoreError,
} from "@agent-whisker/core";
import { ServiceError } from "@agent-whisker/service";
import type { KeyStore } from "./keystore.ts";

/**
 * Exit codes: 0 success; 1 failure; 2 usage error (unknown command or option, missing argument); 3 data directory not
 * initialised. An `as const` object rather than an enum, since only erasable syntax is allowed.
 */
export const EXIT = { ok: 0, failure: 1, usage: 2, notInitialised: 3 } as const;

/**
 * The version of every --json line, its first key. Adding a field keeps it; it is bumped only when an existing field
 * changes meaning.
 */
const JSON_SCHEMA = 1;

/**
 * What a command receives when it runs. runCli builds it and passes it to Command.run; commands never fetch the
 * environment themselves.
 *
 * - host: the only channel to the outside environment (core's Host). Output goes only through host.out and host.err;
 *   other programs run only through host.run.
 * - home: the data directory, as computed by resolveHome(host.env, host.homeDir). It may not exist: commands that need
 *   it open it anyway, openStore reports NotAStore, and runCli turns that into exit code 3.
 * - cwd: the --cwd directory (a relative path resolved against host.cwd), or host.cwd. Absolute, not guaranteed to
 *   exist, symlinks not resolved.
 * - json: whether --json was given. When true the result is written to stdout as one JSON line.
 * - args: the arguments after the command name, with global options (--json, --cwd <dir>, --help) removed. `--` and
 *   everything after it are kept as is.
 * - keyStore: where the rerank key is kept. runCli's options.keyStore when given (tests), otherwise keyStoreFor(host);
 *   null when the platform has none.
 * - checksIntegrity: the running command's Command.checksIntegrity, copied by runCli. withStore passes it to openStore
 *   as check. It lives in the context rather than withStore looking up the command table, so the declaration exists
 *   only on the command object and the code opening the store need not know which command it is in.
 * - appModDir: the directory (absolute) holding the three Herdr app mod files. runCli's options.appModDir when given
 *   (tests pass three made-up files in a temporary directory), otherwise this repository's
 *   packages/herdr-plugin/app-mod/. Used by install's herdr-mod step and doctor's herdr-mod check only. It says where
 *   the code is, not anything about the environment, so it bypasses Host and environment variables.
 * - observers: handle observers passed down unchanged from runCli's options.observers; withStore hands them to
 *   openStore, and omitted means none.
 */
export type CommandContext = {
  /** Per-operation observers passed in by an embedding caller. */
  observers?: OpenStoreOptions["observers"];
  host: Host;
  home: string; // resolveHome(host.env, host.homeDir)
  cwd: string; // the --cwd value, or host.cwd
  json: boolean; // --json
  args: readonly string[]; // arguments after the command name, global options removed
  keyStore: KeyStore | null; // null when the platform has no key store
  checksIntegrity: boolean; // this command's Command.checksIntegrity
  appModDir: string; // source directory of the Herdr app mod files
  // The agent list in force (launcher.ts's agentsInForce): what every store open and install step goes by, and
  // whether it came from the environment, the launcher's own line, or nowhere (every program).
  agents: AgentsSetting;
  agentsFrom: "environment" | "launcher" | null;
};

/**
 * A command.
 *
 * - name: the command name, e.g. "project". Matches `[a-z][a-z0-9-]*` and is unique in the table. Subcommands
 *   (project add) are split out of args by the command itself.
 * - summary: a one-line description listed in help. English, without a trailing period.
 * - usage: one or more lines separated by `\n`. **Conventions** (the CLI tests build arguments from them, so every new
 *   command must follow them): each line starts with `agent-whisker <name>`; `<x>` is a required positional argument
 *   and `<x>…` one or more; everything in `[…]` is optional; a bare literal word is a subcommand, `--x` outside `[…]`
 *   an option the form requires, and `a|b` a choice. No spaces inside angle brackets.
 * - needsStore: the command needs an initialised data directory. Only a declaration: nothing checks initialisation
 *   separately; the command opens the store, openStore reports NotAStore and runCli returns 3. Tests use it to know
 *   which commands must return 3 on an uninitialised data directory. A needsStore command therefore **opens the data
 *   directory right after checking usage**, before reading other files or running other programs, so argument content
 *   (whether a file exists, say) cannot mask 3 with another exit code.
 * - checksIntegrity: whether opening the data directory runs PRAGMA quick_check. True only for commands that append
 *   journal events (init, ingest, project) and for doctor; false for the rest. Why: with a 70 MB index.db, quick_check
 *   cost each read command 0.45 s, and the cost grows with the store. Journal writers keep the check so they never
 *   append to a damaged journal, and they do not touch index.db; doctor keeps it because checking integrity is its
 *   job. index.db is derived; if damaged, index repair rebuilds it with the rest of derived/.
 *   Only a declaration: runCli copies it into CommandContext.checksIntegrity and withStore passes it as check. Commands
 *   that open the store themselves (init, doctor, status) state in their own files that the check they pass matches.
 * - run(ctx): runs the command and returns an exit code (a value from EXIT). A usage error throws UsageError; core
 *   errors (StoreError) and failures the command detects (CliError) propagate to runCli, which writes the error line
 *   and picks the exit code. A command may also write its own error lines and return 1 (as ingest does per file).
 */
export type Command = {
  name: string; // e.g. "project"; subcommands are split by the command
  summary: string; // one-line description listed in help
  help?: string;
  usage: string; // usage, one or more lines
  needsStore: boolean; // the command needs an initialised data directory
  checksIntegrity: boolean; // run quick_check on open (init, ingest, project and doctor only)
  run(ctx: CommandContext): number | Promise<number>; // returns the exit code
};

/**
 * A usage error: an unknown option, a missing argument, a malformed value, or options that cannot be combined.
 * runCli catches it, writes `error: Usage: <message>` and the command's usage to stderr, and returns 2. message is
 * one English sentence without newlines.
 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * A failure the command itself detects (neither a StoreError thrown by core nor a bug), exit code 1. runCli writes
 * `error: <code>: <message>`.
 *
 * Why a separate class: StoreError writes its own code and any other exception is written as Internal. Failures the
 * CLI finds itself (no key store on this platform, a key store that fails, an ingested file outside every project, …)
 * would read as a program error if written as Internal, so each gets a short code of its own. Codes in use:
 * NoKeyStore, KeyStore (the rerank key; see keystore.ts), NotEmpty (init); NotFound, NoProject, TooManyFiles, TooDeep,
 * Symlink (ingest); NotAvailable (install). Codes are PascalCase English words.
 */
export class CliError extends Error {
  /** The error code written into the error line. */
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}

/**
 * An error as a person or a --json caller sees it: describeError's code and message, the message with the command's
 * own option names (grep's -A/-B and -F, sessions' --cwd-prefix and --role) in place of core's parameter names, after
 * prefix when one is given (ingest names the file with it). No side effects.
 */
function shownError(error: unknown, prefix?: string, command?: string): { code: string; message: string } {
  const { code, message: original } = describeError(error);
  let message = original;
  if (code === "InvalidArgument") {
    if (command === "grep" || command === "sessions")
      message = message.replace("; pass fixed to search", "; pass -F to search");
    if (command === "grep")
      message = message
        .replace(/^after must /, "-A/--after-context must ")
        .replace(/^before must /, "-B/--before-context must ");
    if (command === "sessions")
      message = message
        .replace(/^cwd must /, "--cwd-prefix must ")
        .replace(
          /^role must be dialogue, user, assistant or tool$/,
          "--role must be dialogue, user, assistant, tool or all",
        );
  }
  return { code, message: prefix === undefined ? message : `${prefix}: ${message}` };
}

/**
 * An error's line on stderr, `error: <code>: <message>` (shownError's) with a trailing newline. Newlines in the message
 * become spaces so it stays one line; other control characters become `?` (displayField), since messages may carry
 * file names, arguments and other outside text. No side effects.
 */
export function errorLine(error: unknown, prefix?: string, command?: string): string {
  const { code, message } = shownError(error, prefix, command);
  return `error: ${code}: ${displayField(oneLine(message))}\n`;
}

/**
 * The --json line of a failed command, `{"schema":1,"error":{"code","message"}}` (shownError's, the message as is).
 * runCli writes it to stdout, where a --json caller reads every answer. No side effects.
 */
export function errorJson(error: unknown, command?: string): string {
  return `${JSON.stringify({ schema: JSON_SCHEMA, error: shownError(error, undefined, command) })}\n`;
}

/**
 * An error's exit code: 2 for UsageError; 3 for a StoreError with code NotAStore; 1 for everything else.
 */
export function exitCodeOf(error: unknown): number {
  if (error instanceof UsageError) return EXIT.usage;
  if (error instanceof StoreError && error.code === "NotAStore") return EXIT.notInitialised;
  return EXIT.failure;
}

/**
 * An error's code and message (what errorLine writes, and what ingest's --json puts in a failed item): `Usage` for
 * UsageError; their own code for StoreError, ServiceError and CliError; `Internal` for any other Error; `Internal`
 * plus its string conversion for a non-Error value. The message is unchanged, newlines included. No side effects.
 */
export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof UsageError) return { code: "Usage", message: error.message };
  if (error instanceof StoreError || error instanceof ServiceError) return { code: error.code, message: error.message };
  if (error instanceof CliError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: "Internal", message: error.message };
  return { code: "Internal", message: String(error) };
}

/**
 * A field in a human-facing line (title, source, name) with control characters (C0, DEL, C1) replaced by `?`.
 * Why: titles and sources come from file content and other devices, and terminal escape sequences printed as is would
 * change the terminal's state. --json skips this (JSON escapes them itself), and so does the body `read` prints (it is
 * source text the user wants to read, shown as is, as with cat).
 */
export function displayField(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control and BiDi override characters are what it looks for.
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");
}

/**
 * A body of text a command prints for a person to read (a search hit's text, a session excerpt or entry): as it is
 * when tty is false, so piped output and files get the bytes the store holds; on an interactive terminal (tty true)
 * with the characters displayField replaces, other than a newline and a tab, replaced by `?`, so a text cannot clear
 * the screen, write the clipboard (OSC 52), move the cursor or reorder what follows it (BiDi overrides). --json and the
 * body `read` prints never go through it. No side effects.
 */
export function displayBody(text: string, tty: boolean): string {
  if (!tty) return text;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal controls and BiDi overrides are what it filters.
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");
}

/** `<n> <one>` or `<n> <many>`, many defaulting to one with an `s` (`1 line`, `2 lines`). No side effects. */
export function counted(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Items as a sentence lists them: "a", "a and b", "a, b and c"; "" for none. No side effects. */
export function listOf(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * Writes a command's result: when ctx.json is true, `{ schema: JSON_SCHEMA, ...value }` as one JSON line (no
 * whitespace) to stdout; otherwise each line of text plus a newline to stdout. An empty text array writes nothing.
 * Side effects: host.out only.
 */
export function writeResult(
  ctx: Pick<CommandContext, "host" | "json">,
  value: Readonly<Record<string, unknown>> | null,
  text: readonly string[],
): void {
  if (ctx.json) {
    ctx.host.out(`${JSON.stringify({ schema: JSON_SCHEMA, ...value })}\n`);
    return;
  }
  if (text.length > 0) ctx.host.out(text.map((line) => `${line}\n`).join(""));
}

/**
 * An option parseCommandArgs accepts: string or boolean only, with no `multiple` and no defaults (commands fill in
 * defaults themselves). `short` is an optional one-character alias (`-A`, or `-A2`, or `-A 2` for a string option),
 * which parseArgs reports under the long name.
 */
export type OptionSpec = { type: "string" | "boolean"; short?: string };

/**
 * parseCommandArgs' result: the value of each given option (a string for string options, true for boolean ones) and
 * the positional arguments. Options not given are absent from values.
 */
export type ParsedArgs<T extends Record<string, OptionSpec>> = {
  values: { [K in keyof T]?: T[K]["type"] extends "boolean" ? boolean : string };
  positionals: string[];
};

/**
 * Parses a command's arguments with node:util's parseArgs. Strict: an unknown option, a string option without a
 * value, or a boolean option with one is a usage error.
 *
 * Parameters:
 * - args: ctx.args (global options already removed).
 * - options: the options this command accepts, keyed by long name without `--`, each with its optional one-character
 *   short alias.
 * - positionals: minimum and maximum number of positional arguments (the maximum may be Infinity). Everything after
 *   `--` counts as positional.
 * Returns ParsedArgs. A string option given several times takes the last value (parseArgs' behaviour).
 * Throws UsageError for errors parseArgs reports (with its own wording) and for too few or too many positional
 * arguments; nothing else. No side effects.
 *
 * A string option whose value starts with `-` must be written `--title=-x`: in strict mode parseArgs treats
 * `--title -x` as a usage error (missing value) rather than swallowing the next option as the value.
 */
export function parseCommandArgs<T extends Record<string, OptionSpec>>(
  args: readonly string[],
  options: T,
  positionals: { min: number; max: number },
): ParsedArgs<T> {
  let parsed: { values: Record<string, string | boolean | undefined>; positionals: string[] };
  try {
    parsed = parseArgs({ args: [...args], options, strict: true, allowPositionals: true }) as typeof parsed;
  } catch (error) {
    if (isParseArgsError(error)) throw new UsageError(error.message);
    throw error;
  }
  const count = parsed.positionals.length;
  if (count < positionals.min) {
    throw new UsageError(positionals.min === 1 ? "an argument is missing" : `at least ${positionals.min} arguments`);
  }
  if (count > positionals.max) {
    const extra = parsed.positionals[positionals.max] ?? "";
    throw new UsageError(`unexpected argument '${displayField(extra)}'`);
  }
  // parseArgs' values has a null prototype and holds only the options given.
  return { values: { ...parsed.values } as ParsedArgs<T>["values"], positionals: parsed.positionals };
}

/** An error reported by parseArgs: a TypeError whose code starts with ERR_PARSE_ARGS_ (Node 26's node:util). */
function isParseArgsError(error: unknown): error is Error {
  const code = (error as { code?: unknown } | null)?.code;
  return error instanceof TypeError && typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_");
}

/**
 * The value of an integer option: a decimal digit string (0-9 only, leading zeros allowed) converted to a number;
 * undefined when not given. Ranges are not checked here but by core (e.g. catalog limit's minimum of 1), which reports
 * InvalidArgument with the same rule and wording as the other entry point (MCP).
 * Throws UsageError for a non-digit string (negative, decimal, empty, `1e3`) or a value beyond the safe integers.
 */
export function integerOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]{1,16}$/.test(value)) throw new UsageError(`--${name} must be a non-negative integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new UsageError(`--${name} is too large`);
  return number;
}

/**
 * The --harness value of the sessions commands: one of core's HARNESSES, or undefined when not given. Throws
 * UsageError for anything else, naming every harness and the value given (displayField).
 */
export function harnessOption(value: string | undefined): Harness | undefined {
  const harness = HARNESSES.find((id) => id === value);
  if (value === undefined || harness !== undefined) return harness;
  throw new UsageError(`--harness must be one of ${HARNESSES.join(", ")}, got '${displayField(value)}'`);
}

/**
 * Why a file could not be read or written, as a message gives it in parentheses: the error's code when it is an Error
 * with a string code (every node:fs error: ENOENT, EACCES, EISDIR, …), `error` otherwise, so no foreign message text
 * reaches the line. Pure.
 */
export function errnoText(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error";
}

/**
 * Returns error as `code: message` text, neither escaped nor truncated; classified as in describeError. Does not
 * throw; no side effects.
 */
export function errorText(error: unknown): string {
  const { code, message } = describeError(error);
  return `${code}: ${message}`;
}
