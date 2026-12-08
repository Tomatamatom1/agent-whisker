// Pattern rules shared by store.grep and store.grepSessions, so a pattern finds the same text in a document and in a
// session.
//
// Always compiled with `u`, so a character is a character and byte ranges are exact. The source is read once into
// tokens (lex) and written once from them (emit). A space stands for any run of whitespace, line breaks included,
// because extracted PDF text breaks its lines where the page did. Nothing in the text is normalised: a word the
// extractor split, hyphenated or wrote with a ligature matches only as the text holds it.
import { invalidArgument } from "./errors.ts";

const GREP_MAX_PATTERN_BYTES = 1024;

/** A matching line is cut around the match, so the match is always in what is returned. */
const GREP_LINE_BYTES = 240;

/** ignoreCase wins over an inline `i`; with neither, smart case. */
export function checkPattern(fields: Readonly<Record<string, unknown>>): RegExp {
  const pattern = fields.pattern;
  const form = `pattern must be a non-empty string of at most ${GREP_MAX_PATTERN_BYTES} UTF-8 bytes`;
  if (
    typeof pattern !== "string" ||
    !pattern.trim() ||
    pattern.includes("\0") ||
    !pattern.isWellFormed() ||
    Buffer.byteLength(pattern) > GREP_MAX_PATTERN_BYTES
  )
    throw invalidArgument(form);
  const fixed = checkFlag(fields.fixed, "fixed");
  const word = checkFlag(fields.word, "word");
  const given = fields.ignoreCase === undefined ? undefined : checkFlag(fields.ignoreCase, "ignoreCase");
  const inline = fixed ? { rest: pattern, ignoreCase: undefined, dotAll: false } : inlineFlags(pattern);
  if (!inline.rest.trim()) throw invalidArgument(form);
  const tokens = lex(inline.rest, fixed);
  const ignoreCase = given ?? inline.ignoreCase ?? !hasUppercase(tokens);
  return compilePattern(emit(tokens), ignoreCase, inline.dotAll, word);
}

/**
 * Ignore case exactly when the pattern holds no uppercase letter to match. In an expression the letters of an escape
 * (`\S`, `\P{L}`, `\k<Name>`) and of a group's name do not count.
 */
export function smartCase(pattern: string, fixed: boolean): boolean {
  return !hasUppercase(lex(pattern, fixed));
}

function checkFlag(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw invalidArgument(`${name} must be true or false`);
  return value;
}

const INLINE_FLAGS = /^\(\?([A-Za-z]*)(?:-([A-Za-z]*))?\)/u;

/**
 * A leading inline flag group, as ripgrep, PCRE and Python read it. `m` changes nothing, since `^` and `$` always
 * match at each line. A scoped group (`(?i:…)`) or one further on is left to the engine.
 */
function inlineFlags(pattern: string): { rest: string; ignoreCase: boolean | undefined; dotAll: boolean } {
  const group = INLINE_FLAGS.exec(pattern);
  const on = group?.[1] ?? "";
  const off = group?.[2] ?? "";
  if (group === null || on + off === "") return { rest: pattern, ignoreCase: undefined, dotAll: false };
  let ignoreCase: boolean | undefined;
  let dotAll = false;
  for (const [letters, value] of [
    [on, true],
    [off, false],
  ] as const) {
    for (const letter of letters) {
      if (letter === "i") ignoreCase = value;
      else if (letter === "s") dotAll = value;
      else if (letter !== "m")
        throw invalidArgument(
          `the inline flag ${letter} in ${group[0]} is not accepted: a pattern may start with the flags i (ignore case), s (. matches a line break) and m (always on), as (?i), (?-i) or (?is)`,
        );
    }
  }
  return { rest: pattern.slice(group[0].length), ignoreCase, dotAll };
}

const WORD_CHARACTER = "[\\p{L}\\p{N}_]";

/** The source is compiled on its own first, so `a)|(b` is refused even though it would compile inside word's group. */
function compilePattern(source: string, ignoreCase: boolean, dotAll: boolean, word: boolean): RegExp {
  const flags = `gmu${ignoreCase ? "i" : ""}${dotAll ? "s" : ""}`;
  let regex: RegExp;
  try {
    regex = new RegExp(source, flags);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw invalidArgument(
      `pattern is not a regular expression (${why}); pass fixed to search for it as a fixed string`,
    );
  }
  return word ? new RegExp(`(?<!${WORD_CHARACTER})(?:${source})(?!${WORD_CHARACTER})`, flags) : regex;
}

type Member = { kind: "char" | "escape"; text: string };

type Token =
  | { kind: "escape"; text: string }
  | { kind: "class"; text: string; negated: boolean; members: Member[]; closed: boolean }
  | { kind: "group"; text: string }
  | { kind: "quantifier"; text: string }
  | { kind: "anchor"; text: string }
  | { kind: "syntax"; text: string }
  /** Also a `{`, `}` or `]` that opens or closes nothing. */
  | { kind: "char"; text: string };

const LONG_ESCAPE = /\\(?:[pP]\{[^}]*\}|u\{[0-9A-Fa-f]*\}|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|c[A-Za-z]|k<[^>]*>|[0-9]+)/y;

const GROUP_OPENER = /\((?:\?(?::|=|!|<=|<!|<[^>]*>|[A-Za-z]*(?:-[A-Za-z]*)?:))?/y;

const BRACED_QUANTIFIER = /\{[0-9]+(?:,[0-9]*)?\}/y;

/**
 * Reads an expression as `u` does, closely enough to rewrite it (`[]` is empty, as in JavaScript). Checks nothing:
 * what the engine refuses stays in the tokens for it to refuse.
 */
function lex(source: string, fixed: boolean): Token[] {
  const tokens: Token[] = [];
  for (let at = 0; at < source.length; ) {
    const token = fixed ? { kind: "char" as const, text: charAt(source, at) } : tokenAt(source, at);
    tokens.push(token);
    at += token.text.length;
  }
  return tokens;
}

function tokenAt(source: string, at: number): Token {
  const unit = source[at];
  if (unit === "\\") return { kind: "escape", text: escapeAt(source, at) };
  if (unit === "[") return classAt(source, at);
  if (unit === "(") {
    GROUP_OPENER.lastIndex = at;
    return { kind: "group", text: GROUP_OPENER.exec(source)?.[0] ?? "(" };
  }
  if (unit === "*" || unit === "+" || unit === "?") return quantifierAt(source, at, at + 1);
  if (unit === "{") {
    BRACED_QUANTIFIER.lastIndex = at;
    const braced = BRACED_QUANTIFIER.exec(source);
    if (braced !== null) return quantifierAt(source, at, at + braced[0].length);
  }
  if (unit === "^" || unit === "$") return { kind: "anchor", text: unit };
  if (unit === "." || unit === "|" || unit === ")") return { kind: "syntax", text: unit };
  return { kind: "char", text: charAt(source, at) };
}

function quantifierAt(source: string, at: number, end: number): Token {
  return { kind: "quantifier", text: source.slice(at, source[end] === "?" ? end + 1 : end) };
}

function escapeAt(source: string, at: number): string {
  LONG_ESCAPE.lastIndex = at;
  return LONG_ESCAPE.exec(source)?.[0] ?? `\\${charAt(source, at + 1)}`;
}

function classAt(source: string, at: number): Token {
  let end = at + 1;
  const negated = source[end] === "^";
  if (negated) end++;
  const members: Member[] = [];
  while (end < source.length && source[end] !== "]") {
    const member: Member =
      source[end] === "\\"
        ? { kind: "escape", text: escapeAt(source, end) }
        : { kind: "char", text: charAt(source, end) };
    members.push(member);
    end += member.text.length;
  }
  const closed = end < source.length;
  return { kind: "class", text: source.slice(at, closed ? end + 1 : end), negated, members, closed };
}

function charAt(source: string, at: number): string {
  const point = source.codePointAt(at);
  return point === undefined ? "" : String.fromCodePoint(point);
}

/** `^` starts a line after the form feeds of a page break. */
const LINE_START = "(?<=^\\f*)(?!\\f)";

const WORD_START = `(?<!${WORD_CHARACTER})(?=${WORD_CHARACTER})`;

const WORD_END = `(?<=${WORD_CHARACTER})(?!${WORD_CHARACTER})`;

const SYNTAX_CHARACTERS: ReadonlySet<string> = new Set("\\^$.*+?()[]{}|");

/** Names a set, so it cannot end a range. */
const CLASS_ESCAPE = /^\\(?:[dDsSwW]|[pP]\{.*\})$/su;

/**
 * A run of spaces becomes `\s+`, but `\s` where a quantifier counts it: before a quantifier its last space keeps it,
 * and as a whole branch of a repeating group the run becomes one `\s` (repeatedBranchSpaces). A `-` next to a class
 * escape becomes `\-`, since `u` refuses a range that ends in a set.
 */
function emit(tokens: readonly Token[]): string {
  const singleBranch = repeatedBranchSpaces(tokens);
  let out = "";
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at] as Token;
    if (token.kind === "char" && token.text === " ") {
      let last = at;
      while (tokens[last + 1]?.kind === "char" && tokens[last + 1]?.text === " ") last++;
      out += singleBranch.has(at)
        ? "\\s"
        : tokens[last + 1]?.kind === "quantifier"
          ? `${last > at ? "\\s+" : ""}\\s`
          : "\\s+";
      at = last;
    } else if (token.kind === "char") out += SYNTAX_CHARACTERS.has(token.text) ? `\\${token.text}` : token.text;
    else if (token.kind === "escape") out += escapeSource(token.text, false);
    else if (token.kind === "class") out += classSource(token);
    else if (token.kind === "anchor") out += token.text === "^" ? LINE_START : token.text;
    else out += token.text;
  }
  return out;
}

/**
 * The runs of spaces that are a whole branch of a repeating group, directly or through nested groups (`(( ))+`,
 * `(?:( )|\t)+?`). There `\s+` would nest one unbounded quantifier in another, and a run of whitespace with no match
 * after it would be split every way there is before the search moved on (seconds for a few dozen spaces, doubling with
 * each). With `\s` a run is read one way only; an unbounded repeat matches the same text as before, and a bounded one
 * counts whitespace characters as ` {2}` does.
 */
function repeatedBranchSpaces(tokens: readonly Token[]): Set<number> {
  const groups = new Map<number, { bars: number[]; close: number }>();
  const open: { at: number; bars: number[] }[] = [];
  for (const [at, token] of tokens.entries()) {
    if (token.kind === "group") open.push({ at, bars: [] });
    else if (token.kind === "syntax" && token.text === "|") open.at(-1)?.bars.push(at);
    else if (token.kind === "syntax" && token.text === ")") {
      const group = open.pop();
      if (group !== undefined) groups.set(group.at, { bars: group.bars, close: at });
    }
  }
  const repeating = new Set([...groups].filter(([, { close }]) => repeatsMore(tokens[close + 1])).map(([at]) => at));
  const out = new Set<number>();
  // A group opens before the groups inside it, so in this order it is settled before its branches pass it on.
  for (const at of [...groups.keys()].sort((a, b) => a - b)) {
    const group = groups.get(at);
    if (group === undefined || !repeating.has(at)) continue;
    const bounds = [at, ...group.bars, group.close];
    for (let b = 0; b + 1 < bounds.length; b++) {
      const start = (bounds[b] ?? 0) + 1;
      const end = bounds[b + 1] ?? 0;
      if (start >= end) continue;
      if (tokens.slice(start, end).every((token) => token.kind === "char" && token.text === " ")) out.add(start);
      else for (const inner of branchGroups(tokens, groups, start, end)) repeating.add(inner);
    }
  }
  return out;
}

/** The groups a branch is made of, or none when it holds anything else. */
function branchGroups(
  tokens: readonly Token[],
  groups: ReadonlyMap<number, { close: number }>,
  start: number,
  end: number,
): number[] {
  const found: number[] = [];
  for (let at = start; at < end; ) {
    const close = groups.get(at)?.close;
    if (close === undefined || close >= end) return [];
    found.push(at);
    at = tokens[close + 1]?.kind === "quantifier" && close + 1 < end ? close + 2 : close + 1;
  }
  return found;
}

function repeatsMore(token: Token | undefined): boolean {
  if (token?.kind !== "quantifier") return false;
  const greedy = token.text.length > 1 && token.text.endsWith("?") ? token.text.slice(0, -1) : token.text;
  if (greedy === "*" || greedy === "+") return true;
  const braced = /^\{([0-9]+)(?:,([0-9]*))?\}$/u.exec(greedy);
  if (braced === null) return false;
  const most = braced[2] ?? braced[1] ?? "";
  return most === "" || Number(most) >= 2;
}

function classSource(token: Extract<Token, { kind: "class" }>): string {
  const { members } = token;
  const isClassEscape = (member: Member | undefined): boolean =>
    member?.kind === "escape" && CLASS_ESCAPE.test(member.text);
  let out = token.negated ? "[^" : "[";
  for (const [at, member] of members.entries()) {
    if (member.kind === "escape") out += escapeSource(member.text, true);
    else if (member.text === "-" && (isClassEscape(members[at - 1]) || isClassEscape(members[at + 1]))) out += "\\-";
    else out += member.text;
  }
  return token.closed ? `${out}]` : out;
}

/**
 * An escape that `u` refuses is what a pattern written for another dialect means by it: that character, written as
 * `\xHH` or `\u{…}` so it can never be syntax (`x{1\,3}` stays the text `x{1,3}`, not a quantifier).
 */
function escapeSource(text: string, inClass: boolean): string {
  const escaped = literalOf(text, inClass);
  if (escaped === null) return text;
  if (!inClass && escaped === "<") return WORD_START;
  if (!inClass && escaped === ">") return WORD_END;
  const point = escaped.codePointAt(0) ?? 0;
  const hex = point.toString(16).toUpperCase();
  return point <= 0xff ? `\\x${hex.padStart(2, "0")}` : `\\u{${hex}}`;
}

/** The character a one-character escape stands for when `u` refuses it as written, else null. */
function literalOf(text: string, inClass: boolean): string | null {
  const escaped = text.slice(1);
  if (escaped === "" || escaped.length !== String.fromCodePoint(escaped.codePointAt(0) ?? 0).length) return null;
  if (/^[A-Za-z0-9/]$/u.test(escaped) || SYNTAX_CHARACTERS.has(escaped) || (inClass && escaped === "-")) return null;
  return escaped;
}

function hasUppercase(tokens: readonly Token[]): boolean {
  const upper = (text: string | null): boolean => text !== null && /\p{Lu}/u.test(text);
  return tokens.some((token) => {
    if (token.kind === "char") return upper(token.text);
    if (token.kind === "escape") return upper(literalOf(token.text, false));
    if (token.kind !== "class") return false;
    return token.members.some((member) => upper(member.kind === "char" ? member.text : literalOf(member.text, true)));
  });
}

/**
 * at is the match's first non-whitespace character (start when it is all whitespace). A match belongs to the line at
 * is on, and its byte range and shown text start there.
 */
export type PlacedMatch = { start: number; at: number; end: number };

const NOT_WHITESPACE = /\S/u;

/**
 * Skips empty matches and those placed at or before after. Under `u` a search from inside a surrogate pair restarts
 * at the pair's first half, so stepping one code unit there would find the same match for ever; each step here moves
 * past a whole character.
 */
export function nextMatch(regex: RegExp, text: string, after = -1): PlacedMatch | null {
  for (let found = regex.exec(text); found !== null; found = regex.exec(text)) {
    const start = found.index;
    const lead = found[0].search(NOT_WHITESPACE);
    const at = start + (lead === -1 ? 0 : lead);
    if (found[0] !== "" && at > after) return { start, at, end: start + found[0].length };
    regex.lastIndex = start + ((text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
  }
  return null;
}

/**
 * From the start of the line the match is placed on to the end of the line it ends on. Lines end at a line feed only,
 * though JavaScript also ends one at U+2028 and U+2029 for `.`, `^` and `$`.
 */
export function showMatch(text: string, match: PlacedMatch): { lineStart: number; lineEnd: number; text: string } {
  const lineStart = match.at === 0 ? 0 : text.lastIndexOf("\n", match.at - 1) + 1;
  const feed = text.indexOf("\n", match.end - 1);
  const lineEnd = feed === -1 ? text.length : feed;
  const shown = flatten(text.slice(lineStart, lineEnd)).trim();
  // The place in shown: after what comes before it, one back when that ends in the space the match's own whitespace
  // joins (only a match that is all whitespace has whitespace at its place).
  const lead = flatten(text.slice(lineStart, match.at)).trimStart();
  const joined = lead.endsWith(" ") && /\s/u.test(text.charAt(match.at));
  const place = Math.min(lead.length - (joined ? 1 : 0), shown.length);
  return { lineStart, lineEnd, text: cutAround(shown, place, GREP_LINE_BYTES) };
}

export function contextLine(line: string): string {
  return cutAround(flatten(line).trim(), 0, GREP_LINE_BYTES);
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ");
}

/** Up to a third of max before at, the rest from at on; each `…` counts in max. */
function cutAround(line: string, at: number, max: number): string {
  if (line.length * 3 <= max || Buffer.byteLength(line) <= max) return line;
  let from = at;
  for (let room = Math.floor(max / 3); from > 0; ) {
    const low = line.charCodeAt(from - 1);
    const pair = from > 1 && low >= 0xdc00 && low <= 0xdfff;
    const previous = pair ? from - 2 : from - 1;
    const size = utf8Size(line.codePointAt(previous) ?? 0);
    if (size > room) break;
    room -= size;
    from = previous;
  }
  let to = from;
  for (let room = max - (from > 0 ? ELLIPSIS_BYTES : 0) - ELLIPSIS_BYTES; to < line.length; ) {
    const point = line.codePointAt(to) ?? 0;
    const size = utf8Size(point);
    if (size > room) break;
    room -= size;
    to += point > 0xffff ? 2 : 1;
  }
  return `${from > 0 ? "…" : ""}${line.slice(from, to)}${to < line.length ? "…" : ""}`;
}

const ELLIPSIS_BYTES = 3;

function utf8Size(point: number): number {
  return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
}
