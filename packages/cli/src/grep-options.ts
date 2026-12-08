// Core owns the matching rules (smart case, the pattern's checks); this module maps the options onto the query.
//
// Global options (--json, --cwd, --help) are taken from the command line before a command sees it, so a pattern that is
// one of them cannot follow -e as a separate word: it is written --regexp=<pattern>.
import { parseArgs } from "node:util";
import { integerOption, type OptionSpec, type ParsedArgs, parseCommandArgs, UsageError } from "./command.ts";

export const PATTERN_OPTIONS = {
  "fixed-strings": { type: "boolean", short: "F" },
  "ignore-case": { type: "boolean", short: "i" },
  "case-sensitive": { type: "boolean", short: "s" },
  "word-regexp": { type: "boolean", short: "w" },
  regexp: { type: "string", short: "e" },
  "files-with-matches": { type: "boolean", short: "l" },
  count: { type: "boolean", short: "c" },
  "max-count": { type: "string", short: "m" },
  limit: { type: "string" },
  // Accepted and ignored: what grep and rg callers type by habit. `R` has no long form of its own, so it is also
  // accepted as `--R`.
  "line-number": { type: "boolean", short: "n" },
  "with-filename": { type: "boolean", short: "H" },
  recursive: { type: "boolean", short: "r" },
  R: { type: "boolean", short: "R" },
  "smart-case": { type: "boolean", short: "S" },
  "no-heading": { type: "boolean" },
  heading: { type: "boolean" },
} as const;

export type GrepMode = "lines" | "files" | "count";

type PatternArguments = {
  pattern: string;
  rest: string[];
  /** ignoreCase is absent without -i or -s, so that core applies smart case. */
  query: { fixed?: true; ignoreCase?: boolean; word?: true };
  mode: GrepMode;
  limit: number | undefined;
  perGroup: number | undefined;
};

export function parsePatternArgs<T extends Record<string, OptionSpec>>(
  args: readonly string[],
  options: T,
  positionals: { min: number; max: number },
): ParsedArgs<T> {
  const attached = attachPatternArguments(args);
  const parsed = parseCommandArgs(attached, options, positionals);
  // parseArgs keeps only the last value of an option given twice; its tokens show every one.
  const { tokens } = parseArgs({ args: attached, options, strict: false, allowPositionals: true, tokens: true });
  if (tokens.filter((token) => token.kind === "option" && token.name === "regexp").length > 1)
    throw new UsageError("give the pattern with -e once");
  return parsed;
}

export function patternArguments(
  values: ParsedArgs<typeof PATTERN_OPTIONS>["values"],
  positionals: readonly string[],
  after: number,
  command: string,
): PatternArguments {
  const given = values.regexp;
  if (given !== undefined && positionals.length > after)
    throw new UsageError("the pattern is given with -e and as an argument");
  const pattern = given ?? positionals[0];
  if (pattern === undefined) throw new UsageError(`${command} needs a pattern`);
  if (values["ignore-case"] === true && values["case-sensitive"] === true)
    throw new UsageError("-i and -s cannot be combined");
  if (values["files-with-matches"] === true && values.count === true)
    throw new UsageError("-l and -c cannot be combined");
  const limit = integerOption(values.limit, "limit");
  const perGroup = integerOption(values["max-count"], "max-count");
  const ignoreCase = values["ignore-case"] === true ? true : values["case-sensitive"] === true ? false : undefined;
  return {
    pattern,
    rest: given === undefined ? positionals.slice(1) : [...positionals],
    query: {
      ...(values["fixed-strings"] === true ? { fixed: true as const } : {}),
      ...(ignoreCase === undefined ? {} : { ignoreCase }),
      ...(values["word-regexp"] === true ? { word: true as const } : {}),
    },
    mode: values["files-with-matches"] === true ? "files" : values.count === true ? "count" : "lines",
    limit,
    perGroup,
  };
}

/**
 * parseArgs refuses a value that starts with `-` after a separate word, and a pattern for -e is exactly where that
 * happens.
 */
function attachPatternArguments(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const word = args[at] ?? "";
    if (word === "--") {
      out.push(...args.slice(at));
      break;
    }
    const next = args[at + 1];
    if ((word === "-e" || word === "--regexp") && next !== undefined) {
      out.push(`--regexp=${next}`);
      at++;
    } else out.push(word);
  }
  return out;
}
