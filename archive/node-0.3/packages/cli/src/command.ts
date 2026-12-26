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

/** An `as const` object rather than an enum, since only erasable syntax is allowed. */
export const EXIT = { ok: 0, failure: 1, usage: 2, notInitialised: 3 } as const;

/** Adding a field keeps it; bumped only when an existing field changes meaning. */
const JSON_SCHEMA = 1;

/**
 * Commands never fetch the environment themselves: everything outside comes through host.
 *
 * - home may not exist: a command that needs it opens it anyway, openStore reports NotAStore and runCli returns 3.
 * - cwd is absolute, not guaranteed to exist, symlinks not resolved.
 * - appModDir says where code is, not anything about the environment, so it bypasses Host.
 */
export type CommandContext = {
  observers?: OpenStoreOptions["observers"];
  host: Host;
  home: string; // resolveHome(host.env, host.homeDir)
  cwd: string; // the --cwd value, or host.cwd
  json: boolean;
  args: readonly string[]; // arguments after the command name, global options removed
  keyStore: KeyStore | null;
  checksIntegrity: boolean;
  appModDir: string; // source directory of the Herdr app mod files
  agents: AgentsSetting;
  agentsFrom: "environment" | "launcher" | null;
};

/**
 * - usage: the CLI tests build arguments from it, so every line follows these conventions: it starts with
 *   `agent-whisker <name>`; `<x>` is a required positional argument and `<x>…` one or more; `[…]` is optional; a bare
 *   word is a subcommand, `--x` outside `[…]` a required option, `a|b` a choice. No spaces inside angle brackets.
 * - needsStore: only a declaration, which tests read. Such a command opens the data directory right after checking
 *   usage, so argument content (whether a file exists, say) cannot mask exit code 3 with another.
 * - checksIntegrity: quick_check of the truth databases on open, only for journal writers (init, ingest, project) and
 *   doctor, because its cost grows with the store. Derived databases are never checked on open: they are repairable.
 */
export type Command = {
  name: string;
  summary: string;
  help?: string;
  usage: string;
  needsStore: boolean;
  checksIntegrity: boolean;
  run(ctx: CommandContext): number | Promise<number>;
};

/** message is one English sentence without newlines. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * A failure the CLI detects itself. Written as Internal it would read as a program error, so each gets a short
 * PascalCase code of its own.
 */
export class CliError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}

function shownError(error: unknown, prefix?: string, command?: string): { code: string; message: string } {
  const { code, message: original } = describeError(error);
  let message = original;
  if (code === "InvalidArgument") {
    if (command === "search") message = message.replace(/^rerankPool must /, "--rerank-pool must ");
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

/** Control characters are replaced, since messages may carry file names, arguments and other outside text. */
export function errorLine(error: unknown, prefix?: string, command?: string): string {
  const { code, message } = shownError(error, prefix, command);
  return `error: ${code}: ${displayField(oneLine(message))}\n`;
}

/** Written to stdout, where a --json caller reads every answer. */
export function errorJson(error: unknown, command?: string): string {
  return `${JSON.stringify({ schema: JSON_SCHEMA, error: shownError(error, undefined, command) })}\n`;
}

export function exitCodeOf(error: unknown): number {
  if (error instanceof UsageError) return EXIT.usage;
  if (error instanceof StoreError && error.code === "NotAStore") return EXIT.notInitialised;
  return EXIT.failure;
}

export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof UsageError) return { code: "Usage", message: error.message };
  if (error instanceof StoreError || error instanceof ServiceError) return { code: error.code, message: error.message };
  if (error instanceof CliError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: "Internal", message: error.message };
  return { code: "Internal", message: String(error) };
}

/**
 * Titles and sources come from file content and other devices, and terminal escape sequences printed as is would
 * change the terminal's state. --json skips this (JSON escapes them), and so does `read`'s body, shown as cat would.
 */
export function displayField(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control and BiDi override characters are what it looks for.
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");
}

/**
 * Unchanged when not a tty, so piped output gets the bytes the store holds. On a terminal a text must not clear the
 * screen, write the clipboard (OSC 52), move the cursor or reorder what follows it (BiDi overrides).
 */
export function displayBody(text: string, tty: boolean): string {
  if (!tty) return text;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal controls and BiDi overrides are what it filters.
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");
}

export function counted(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function listOf(items: readonly string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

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

export type OptionSpec = { type: "string" | "boolean"; short?: string };

export type ParsedArgs<T extends Record<string, OptionSpec>> = {
  values: { [K in keyof T]?: T[K]["type"] extends "boolean" ? boolean : string };
  positionals: string[];
};

/**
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

function isParseArgsError(error: unknown): error is Error {
  const code = (error as { code?: unknown } | null)?.code;
  return error instanceof TypeError && typeof code === "string" && code.startsWith("ERR_PARSE_ARGS_");
}

/** Ranges are checked by core, so MCP and the CLI report them with the same rule and wording. */
export function integerOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[0-9]{1,16}$/.test(value)) throw new UsageError(`--${name} must be a non-negative integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new UsageError(`--${name} is too large`);
  return number;
}

export function harnessOption(value: string | undefined): Harness | undefined {
  const harness = HARNESSES.find((id) => id === value);
  if (value === undefined || harness !== undefined) return harness;
  throw new UsageError(`--harness must be one of ${HARNESSES.join(", ")}, got '${displayField(value)}'`);
}

/** The errno code only, so no foreign message text reaches the line. */
export function errnoText(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error";
}

export function errorText(error: unknown): string {
  const { code, message } = describeError(error);
  return `${code}: ${message}`;
}
