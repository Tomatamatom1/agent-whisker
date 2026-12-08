// How an answer shows a kept tool call. A call is kept as its name and its arguments as JSON (session-files.ts
// toolCall), and an answer is JSON again, so each quote would reach a caller as \\\" and each newline as \\n. An answer
// shows the arguments as the characters they carry instead. The kept text may be cut anywhere, so it is read as far as
// it goes, never parsed whole.

/** A kept call: its name, one space, and JSON arguments that open with an object or an array. */
const CALL_HEAD = /^\S+ (?=[{[])/u;

/** What may stand outside a JSON string, besides the structural characters: whitespace, a number, a literal. */
const BARE = /\s+|-?[0-9][0-9.eE+-]*|true|false|null/uy;

/** A JSON string's run of characters without an escape or its closing quote. */
const PLAIN = /[^"\\]+/uy;

const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/**
 * The text of a kept tool call as an answer shows it: its name, then its arguments with every string as its own
 * characters, without quotes or escapes; the pairs of a top-level object as `key: value` joined by ` · `, nested
 * objects and arrays in their braces and brackets with `, ` between items. A call cut when it was kept shows what it
 * holds, an escape cut short left out. Any other text, a call whose arguments are not JSON included, is returned as it
 * is. Pure.
 */
export function shownCall(text: string): string {
  const head = CALL_HEAD.exec(text);
  if (head === null) return text;
  const parts = [head[0]];
  const open: string[] = [];
  let closed = false;
  let at = head[0].length;
  while (at < text.length) {
    const c = text[at] as string;
    if (closed && !/\s/u.test(c)) return text;
    if (c === '"') {
      const read = jsonString(text, at + 1);
      if (read === null) return text;
      parts.push(read.value);
      at = read.end;
      continue;
    }
    at++;
    if (c === "{" || c === "[") {
      if (open.length > 0 || c === "[") parts.push(c);
      open.push(c);
    } else if (c === "}" || c === "]") {
      if (open.pop() !== (c === "}" ? "{" : "[")) return text;
      if (open.length > 0 || c === "]") parts.push(c);
      closed = open.length === 0;
    } else if (c === ":") parts.push(": ");
    else if (c === ",") parts.push(open.length === 1 && open[0] === "{" ? " · " : ", ");
    else {
      BARE.lastIndex = at - 1;
      const bare = BARE.exec(text);
      if (bare === null) return text;
      if (!/^\s/u.test(bare[0])) parts.push(bare[0]);
      at = BARE.lastIndex;
    }
  }
  return parts.join("");
}

/**
 * The characters of the JSON string whose body starts at from, and where its closing quote ends; at the end of text
 * when it was cut there, without an escape cut short. null for an escape JSON has not.
 */
function jsonString(text: string, from: number): { value: string; end: number } | null {
  const value: string[] = [];
  let at = from;
  while (at < text.length) {
    PLAIN.lastIndex = at;
    const plain = PLAIN.exec(text);
    if (plain !== null) {
      value.push(plain[0]);
      at = PLAIN.lastIndex;
      continue;
    }
    if (text[at] === '"') return { value: value.join(""), end: at + 1 };
    const code = text[at + 1];
    if (code === undefined) break;
    if (code === "u") {
      const hex = text.slice(at + 2, at + 6);
      if (/^[0-9a-fA-F]{4}$/u.test(hex)) value.push(String.fromCharCode(Number.parseInt(hex, 16)));
      else if (at + 6 <= text.length || !/^[0-9a-fA-F]*$/u.test(hex)) return null;
      at += 6;
      continue;
    }
    const char = ESCAPES[code];
    if (char === undefined) return null;
    value.push(char);
    at += 2;
  }
  return { value: value.join(""), end: text.length };
}
