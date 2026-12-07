// The rules both exact searches share, store.grep over the library's text and store.grepSessions over the retained
// sessions: what a pattern may be and how it is compiled (inline flags, smart case, fixed, word), where a match is
// found and placed, and how a matching line is shown. One implementation, so that a pattern finds the same text in a
// document and in a session.
//
// The expression is always compiled with the `u` flag, so that a character is a character and byte ranges are exact.
// Its source is read once into tokens (lex) and written once from them (emit), so that every rule of the rewrite is one
// case in one function: a space stands for any run of whitespace, line breaks included (extracted PDF text breaks its
// lines where the page did), and for one whitespace character where a quantifier counts it, directly or as the branch of
// a group it repeats; `^` starts a line after the form feeds of a page break, a brace or bracket that opens or closes
// nothing is a character, and an escape `u` refuses is the character it escapes. Nothing in the text is normalised: a
// word the extractor split, hyphenated or wrote with a ligature character matches only as the text holds it.
import { invalidArgument } from "./errors.ts";

/** Longest pattern, in UTF-8 bytes. */
const GREP_MAX_PATTERN_BYTES = 1024;

/**
 * UTF-8 bytes of one returned line, a matching line or a context line, before it is cut. A matching line is cut
 * around the match, so the match's place is always in what is returned; a cut end carries `…`.
 */
const GREP_LINE_BYTES = 240;

/**
 * The regular expression a query's fields pattern, fixed, ignoreCase and word describe: pattern a string of at most
 * GREP_MAX_PATTERN_BYTES of well-formed text without NUL, and not only whitespace once a leading group of inline flags
 * is read (inlineFlags, not with fixed); fixed and word optional booleans, default false; ignoreCase an optional
 * boolean that wins over an inline `i`, and without either smart case (smartCase). Other fields are not read.
 * Throws InvalidArgument for a pattern that is not such a string, has an inline flag other than i, s and m, or does
 * not compile (compilePattern), and for a flag that is not a boolean. Pure.
 */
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
 * Smart case, the case rule of a query that leaves ignoreCase out: true (ignore case) exactly when the pattern holds no
 * uppercase letter to match. In a regular expression (fixed false) only the characters it finds as themselves count:
 * the letters of an escape (`\S`, `\P{L}`, `\u{1F600}`, `\xAB`, `\cJ`, `\k<Name>`) and of a group's name (`(?<Name>`)
 * do not. With fixed every character counts as written. pattern is well-formed. Pure.
 */
export function smartCase(pattern: string, fixed: boolean): boolean {
  return !hasUppercase(lex(pattern, fixed));
}

/** An optional boolean argument: false when omitted. Throws InvalidArgument for any other type. */
function checkFlag(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw invalidArgument(`${name} must be true or false`);
  return value;
}

/** A group of inline flags: `(?`, letters, optionally `-` and letters, `)`. */
const INLINE_FLAGS = /^\(\?([A-Za-z]*)(?:-([A-Za-z]*))?\)/u;

/**
 * The group of inline flags a regular expression pattern starts with, as ripgrep, PCRE and Python read it, and the
 * pattern without it (rest). `i` sets ignoreCase, `s` dotAll (`.` matches a line break), and `m` changes nothing,
 * since `^` and `$` always match at each line; a letter after `-` is turned off, and the later of a letter given twice
 * wins. ignoreCase is undefined when the group names no `i`. Only a group at the very start with at least one letter
 * is read: a scoped group (`(?i:…)`) or one further on is left to the engine. Throws InvalidArgument for any other
 * letter, naming it and the accepted ones. Pure.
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

/** A letter, digit or `_` of any script: what a word is made of, for word and for `\<` and `\>`. */
const WORD_CHARACTER = "[\\p{L}\\p{N}_]";

/**
 * The regular expression a rewritten source (emit's) is searched with: global, multiline and `u`, case-insensitive
 * with ignoreCase, `.` matching a line break with dotAll. The source is compiled on its own first, so that a pattern
 * that does not compile is refused whatever word would put around it (`a)|(b` would compile inside a group); then
 * word puts it between lookarounds that refuse a word character directly before or after the match. Throws
 * InvalidArgument when the source does not compile, with the engine's message and the way out (fixed). Pure.
 */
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

// ---------------------------------------------------------------------------
// The source as tokens
// ---------------------------------------------------------------------------

/** A character of a class, or an escape in it, as written. */
type Member = { kind: "char" | "escape"; text: string };

/** One token of a pattern's source (lex); text is what it was read from, whole. */
type Token =
  /** A backslash and what it escapes: `\d`, `\p{L}`, `\u{1F600}`, `\uD83D`, `\x41`, `\cJ`, `\k<name>`, `\12`, `\-`. */
  | { kind: "escape"; text: string }
  /** A character class: `[`, an optional `^`, its members, and `]` unless the source ends first (closed false). */
  | { kind: "class"; text: string; negated: boolean; members: Member[]; closed: boolean }
  /** What opens a group: `(`, `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`, or a modifier group such as `(?i:`. */
  | { kind: "group"; text: string }
  /** `*`, `+`, `?`, `{n}`, `{n,}` or `{n,m}`, with a `?` after it that makes it lazy. */
  | { kind: "quantifier"; text: string }
  /** `^` or `$`. */
  | { kind: "anchor"; text: string }
  /** `.`, `|` or `)`, copied as they are. */
  | { kind: "syntax"; text: string }
  /**
   * One character (code point) to find as itself: every character of a fixed pattern, and in an expression any
   * other, a `{`, `}` or `]` that opens or closes nothing included.
   */
  | { kind: "char"; text: string };

/** The escapes longer than one character after the backslash, matched where lastIndex points. */
const LONG_ESCAPE = /\\(?:[pP]\{[^}]*\}|u\{[0-9A-Fa-f]*\}|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|c[A-Za-z]|k<[^>]*>|[0-9]+)/y;

/** What a group opens with, matched where lastIndex points: `(`, then what follows `?` for any group but a plain one. */
const GROUP_OPENER = /\((?:\?(?::|=|!|<=|<!|<[^>]*>|[A-Za-z]*(?:-[A-Za-z]*)?:))?/y;

/** A quantifier in braces, `{n}`, `{n,}` or `{n,m}`, matched where lastIndex points. */
const BRACED_QUANTIFIER = /\{[0-9]+(?:,[0-9]*)?\}/y;

/**
 * source as tokens, in order, every character in exactly one of them. With fixed each character is a char. Otherwise
 * as the `u` flag reads an expression, closely enough to rewrite it: an escape takes the backslash and what it
 * escapes (LONG_ESCAPE, else one character; a lone backslash at the end is an escape of nothing); `[` opens a class
 * that the first `]` after it closes (`[]` is empty, as in JavaScript); a `{` is a quantifier only as `{n}`, `{n,}` or
 * `{n,m}`. Checks nothing: what the engine refuses stays in the tokens for it to refuse. Pure.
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

/** The token of an expression's source that starts at index at. Pure. */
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

/** The quantifier from index at to end, with the `?` after it that makes it lazy. Pure. */
function quantifierAt(source: string, at: number, end: number): Token {
  return { kind: "quantifier", text: source.slice(at, source[end] === "?" ? end + 1 : end) };
}

/** The escape that starts with the backslash at index at: LONG_ESCAPE, or the backslash and one character. Pure. */
function escapeAt(source: string, at: number): string {
  LONG_ESCAPE.lastIndex = at;
  return LONG_ESCAPE.exec(source)?.[0] ?? `\\${charAt(source, at + 1)}`;
}

/** The class that opens with the `[` at index at. Pure. */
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

/** The whole character (one code point) at index at, "" past the end. Pure. */
function charAt(source: string, at: number): string {
  const point = source.codePointAt(at);
  return point === undefined ? "" : String.fromCodePoint(point);
}

// ---------------------------------------------------------------------------
// The source written from the tokens
// ---------------------------------------------------------------------------

/** What `^` becomes: a place preceded by a line's start and only form feeds (a page break), and not followed by one. */
const LINE_START = "(?<=^\\f*)(?!\\f)";

/** What `\<` becomes, the start of a word: a word character after it and none before it. */
const WORD_START = `(?<!${WORD_CHARACTER})(?=${WORD_CHARACTER})`;

/** What `\>` becomes, the end of a word: a word character before it and none after it. */
const WORD_END = `(?<=${WORD_CHARACTER})(?!${WORD_CHARACTER})`;

/** The characters that are syntax in an expression; a char that is one is written escaped. */
const SYNTAX_CHARACTERS: ReadonlySet<string> = new Set("\\^$.*+?()[]{}|");

/** A class escape, which names a set and cannot end a range: `\d`, `\D`, `\s`, `\S`, `\w`, `\W`, `\p{…}`, `\P{…}`. */
const CLASS_ESCAPE = /^\\(?:[dDsSwW]|[pP]\{.*\})$/su;

/**
 * The source the tokens are compiled from, each token written once:
 * - a run of space chars becomes `\s+`; when a quantifier follows it, its last space becomes `\s` and keeps it; when it
 *   is a whole branch of a repeating group (repeatedBranchSpaces), it becomes `\s`;
 * - any other char is written as itself, escaped when it is syntax (a brace or `]` that opens or closes nothing, and
 *   every such character of a fixed pattern);
 * - `^` becomes LINE_START; `\<` and `\>` become WORD_START and WORD_END;
 * - an escape `u` refuses becomes the character it escapes, in a form that is never syntax (escapeSource);
 * - in a class, a `-` next to a class escape is a hyphen, `\-`, since `u` refuses a range that ends in a set;
 * - everything else is copied as it is.
 * Pure; checks nothing.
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
 * Where emit writes one `\s` for a run of spaces instead of `\s+`: the index of the run's first token, for each run that
 * is a whole branch of a repeating group. A group repeats when a quantifier that can match it more than once follows
 * its `)` (repeatsMore: `+`, `*`, `{2}`, `{2,}`, `{1,5}`, greedy or lazy), and when it is a branch, alone or with other
 * groups only, of a repeating group: `(( ))+`, `(?:( )|\t)+?` and `((( ))){2,}` reach the inner space. There `\s+` would
 * put one unbounded quantifier inside another, and a run of whitespace with no match after it would be split every way
 * there is before the search moved on (seconds for a few dozen spaces, doubling with each). With `\s` each repetition
 * takes one whitespace character, so a run is read one way only. A run that is a branch of an unbounded repeat, alone
 * or through single groups, matches the same text as before (`(\s+)+` and `(\s)+`, `(A|\s+)*` and `(A|\s)*`); in a
 * bounded repeat, or beside another group, the quantifier counts whitespace characters, as it does for a quantified
 * space (`( ){2}` is two, as ` {2}` is, and `(( )( ))+` an even number). A group repeated at most once (`?`, `{1}`,
 * `{0,1}`) and a branch that holds anything but spaces, or groups, keep `\s+`. Parentheses that do not pair are left for
 * the engine to refuse. Pure.
 */
function repeatedBranchSpaces(tokens: readonly Token[]): Set<number> {
  // Each group by the index of its opening token: the `|` at its own depth and its `)`.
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

/**
 * The groups that make up the tokens from start to end, a branch of a group, each optionally quantified: their opening
 * tokens' indexes, or none when the branch holds anything else. Pure.
 */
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

/**
 * Whether token is a quantifier that can match what it follows more than once: `*`, `+`, `{n,}`, and `{n}` or `{n,m}`
 * whose largest count is 2 or more, each also lazy. `?`, `{0}`, `{1}`, `{0,1}` and the like are not. Pure.
 */
function repeatsMore(token: Token | undefined): boolean {
  if (token?.kind !== "quantifier") return false;
  const greedy = token.text.length > 1 && token.text.endsWith("?") ? token.text.slice(0, -1) : token.text;
  if (greedy === "*" || greedy === "+") return true;
  const braced = /^\{([0-9]+)(?:,([0-9]*))?\}$/u.exec(greedy);
  if (braced === null) return false;
  const most = braced[2] ?? braced[1] ?? "";
  return most === "" || Number(most) >= 2;
}

/** A class as emit writes it: its members copied, except an escape `u` refuses and a hyphen next to a class escape. */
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
 * An escape as emit writes it. `\<` and `\>` outside a class are WORD_START and WORD_END. An escape of one character
 * that `u` refuses, which is any character other than an ASCII letter or digit, a syntax character, `/`, and in a class
 * `-`, is what a pattern written for another dialect means by it: that character, written as `\xHH` or `\u{…}` so that
 * it can never be syntax (`x{1\,3}` stays the text `x{1,3}`, not a quantifier). Every other escape is copied, for the
 * engine to read or refuse. Pure.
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

/** The character an escape of one character stands for when `u` refuses it as written (escapeSource), else null. */
function literalOf(text: string, inClass: boolean): string | null {
  const escaped = text.slice(1);
  if (escaped === "" || escaped.length !== String.fromCodePoint(escaped.codePointAt(0) ?? 0).length) return null;
  if (/^[A-Za-z0-9/]$/u.test(escaped) || SYNTAX_CHARACTERS.has(escaped) || (inClass && escaped === "-")) return null;
  return escaped;
}

/**
 * Whether the tokens hold an uppercase letter to match, for smart case: in a char, a class's char, or an escape that
 * stands for its own character (literalOf, `\<` and `\>` aside); never in a group's name or another escape. Pure.
 */
function hasUppercase(tokens: readonly Token[]): boolean {
  const upper = (text: string | null): boolean => text !== null && /\p{Lu}/u.test(text);
  return tokens.some((token) => {
    if (token.kind === "char") return upper(token.text);
    if (token.kind === "escape") return upper(literalOf(token.text, false));
    if (token.kind !== "class") return false;
    return token.members.some((member) => upper(member.kind === "char" ? member.text : literalOf(member.text, true)));
  });
}

// ---------------------------------------------------------------------------
// Matches and how they are shown
// ---------------------------------------------------------------------------

/**
 * A match of at least one character: start and end, its UTF-16 range in the text; at, where it is placed, its first
 * character other than whitespace (`\s`), or start when it is all whitespace. A match belongs to the line at is on, and
 * its byte range and shown text start there.
 */
export type PlacedMatch = { start: number; at: number; end: number };

/** A character other than whitespace. */
const NOT_WHITESPACE = /\S/u;

/**
 * The first match of regex in text from regex.lastIndex on that has at least one character and is placed after index
 * after (-1: anywhere), or null when there is none. regex is checkPattern's. A match of no characters, or one placed
 * at or before after, is passed over: the search goes on from the next character, whole. Under the `u` flag a search
 * from inside a surrogate pair starts again at the pair's first half, so stepping one code unit there would find the
 * same match for ever; each step here moves lastIndex past the match's start, so the search always ends. Leaves
 * regex.lastIndex at the returned match's end (0 when null). Pure apart from regex.lastIndex.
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
 * Where match lies in text and how it is shown: lineStart, where the line it is placed on begins; lineEnd, where the
 * line it ends on ends (a line feed's index, or the text's length); and text, the text between them with each run of
 * whitespace as one space, trimmed, and cut to GREP_LINE_BYTES around the match's place (cutAround). A match that is
 * all whitespace is shown the same way, around the space its run became. Lines end at a line feed only, though
 * JavaScript also ends one at U+2028 and U+2029 for `.`, `^` and `$`. Pure.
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

/** A context line as it is shown: each run of whitespace as one space, trimmed, cut from its start to GREP_LINE_BYTES. */
export function contextLine(line: string): string {
  return cutAround(flatten(line).trim(), 0, GREP_LINE_BYTES);
}

/** Each run of whitespace, line breaks and form feeds included, as one space. Pure. */
function flatten(text: string): string {
  return text.replace(/\s+/g, " ");
}

/**
 * line cut to at most max UTF-8 bytes so that the character at index at stays in it: up to a third of max before
 * at, the rest from at on, with `…` (counted in max) at each cut end. Whole characters only; line unchanged when it
 * fits. at is a UTF-16 index at a character boundary. Pure.
 */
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

/** UTF-8 bytes of the `…` a cut end carries. */
const ELLIPSIS_BYTES = 3;

/** UTF-8 bytes of one code point. */
function utf8Size(point: number): number {
  return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
}
