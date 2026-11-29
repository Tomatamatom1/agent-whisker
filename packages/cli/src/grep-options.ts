// The options `grep` and `sessions grep` share, in one place: the pattern and how it matches (-F, -i, -s, -w, -e), what
// is listed (-l, -c, -m, --limit), and the options grep and rg callers type by habit, accepted and ignored (-n, -H, -r,
// -R, -S, --no-heading, --heading). Core owns the rules (smart case when neither -i nor -s is given, the pattern's
// checks); this module parses the arguments, maps the options onto the query and refuses, as usage errors, options that
// contradict each other or are given twice.
//
// Global options (--json, --cwd, --help) are taken from the command line before a command sees it, so a pattern that is
// one of them cannot follow -e as a separate word: it is written --regexp=<pattern>.
import { parseArgs } from "node:util";
import { integerOption, type OptionSpec, type ParsedArgs, parseCommandArgs, UsageError } from "./command.ts";

/** The shared options, keyed by long name; each command adds its own beside them. */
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

/** What the text output lists: each match (lines), the documents or sessions alone (files), or each with its count. */
export type GrepMode = "lines" | "files" | "count";

/** What the shared options say, checked. */
type PatternArguments = {
  pattern: string;
  /** The positional arguments after the pattern, or all of them when -e gave it. */
  rest: string[];
  /**
   * The query's fields: fixed and word only when set; ignoreCase true for -i and false for -s, and absent without
   * either, so that core applies smart case.
   */
  query: { fixed?: true; ignoreCase?: boolean; word?: true };
  mode: GrepMode;
  /** --limit: what is listed, lines or entries, or with -l and -c documents or sessions; undefined: core's default. */
  limit: number | undefined;
  /** -m: matching lines per document or entries per session; undefined: no bound but the limit. */
  perGroup: number | undefined;
};

/**
 * Parse the arguments of a command that takes the shared options: args (ctx.args, global options already removed) as
 * parseCommandArgs parses them with options and positionals, each `-e <pattern>` or `--regexp <pattern>` first written
 * as `--regexp=<pattern>` (attachPatternArguments). Throws UsageError as parseCommandArgs does, and when the pattern is
 * given with -e or --regexp more than once. Pure.
 */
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

/**
 * Read the shared options of a command's parsed arguments. values and positionals come from parsePatternArgs; after
 * is how many positional arguments may follow the pattern (grep's path: 1). command names the command in the usage
 * error for a missing pattern.
 * Throws UsageError for no pattern, a pattern given with -e and as an argument (more than after positionals beside
 * -e), -i with -s, -l with -c, and -m or --limit that is not a non-negative integer (integerOption). Pure.
 */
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
 * args with each `-e <pattern>` or `--regexp <pattern>` written as `--regexp=<pattern>`: parseArgs refuses a value that
 * starts with `-` after a separate word, and a pattern for -e is exactly where that happens. Words after `--` are left
 * alone. Pure.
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
