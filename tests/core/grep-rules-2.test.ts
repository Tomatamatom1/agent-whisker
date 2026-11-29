// Regression tests for further matching rules of the exact searches, store.grep over documents and store.grepSessions
// over retained sessions: brackets that close no class, a pattern checked as written before `-w` wraps it, `^` after
// a page break, matches that begin in the trailing whitespace of a counted line, escapes the `u` flag refuses, word
// boundaries `\<` and `\>`, smart case and the letters of escapes, whitespace-only matches, and braces.
// Each expected value is computed from the fixture text, never from grep's own output.
// Fixtures are made-up notes, a made-up paged "PDF" and made-up sessions in temporary directories.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { GrepDocument, GrepMatch, GrepQuery, GrepResult } from "../../packages/core/src/grep.ts";
import { agentsSetting, openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { type MadeUp, writeClaude } from "../helpers/session-writers.ts";
import { ingestPdf, ingestScoped, setupSearch } from "./search-helpers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

/** grep over the user scope at the open tier. */
function grep(store: Store, pattern: string, extra: Partial<GrepQuery> = {}): GrepResult {
  return store.grep({ scopes: ["user"], maxTier: "open", pattern, ...extra });
}

/** The matches of the only document of a result. */
function matchesOf(result: GrepResult): GrepMatch[] {
  assert.ok(result.documents.length <= 1, JSON.stringify(result));
  return (result.documents[0] as GrepDocument | undefined)?.matches ?? [];
}

/** The only match of a result with one document and one match. */
function only(result: GrepResult): GrepMatch {
  const matches = matchesOf(result);
  assert.equal(matches.length, 1, JSON.stringify(result));
  return matches[0] as GrepMatch;
}

/** The text a match's byte range holds. */
const sliceOf = (text: string, m: { start: number; end: number }): string =>
  Buffer.from(text).subarray(m.start, m.end).toString();

// --- sessions fixture ------------------------------------------------------------------------------------------------

const SESSION_ID = "1a000000-0000-4000-8000-0000000000bb";
type Step = MadeUp["steps"][number];
const say = (n: number, text: string): Step => ({
  time: `2026-04-01T10:0${n}:00.000Z`,
  say: n % 2 === 0 ? "assistant" : "user",
  text,
});

/** A store whose retained sessions hold one session with the given message texts. */
function sessionsWith(t: TestContext, texts: readonly string[]): Store {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    antigravity: join(root, "agents", "antigravity"),
    dsh: join(root, "agents", "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  const home = newStore(root);
  writeClaude(roots, { id: SESSION_ID, cwd: "/made/up/orchard", steps: texts.map((text, n) => say(n + 1, text)) });
  const setting = agentsSetting("claude");
  const store = openStore({
    home,
    now: () => Date.UTC(2026, 4, 1),
    yieldCheck: false,
    ...(setting.ok ? { agents: setting } : {}),
  });
  t.after(() => store.close());
  store.syncSessions(roots);
  return store;
}

/** The lines of a document's matches, for the one document of the result. */
const linesOf = (result: GrepResult): number[] => matchesOf(result).map((m) => m.line);

// 1. a ] that closes no class is a character; a hyphen next to a class escape is a hyphen -------------------------------

test("a ] that closes no class is a character to find (documents)", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "see arr[0] here\nmark [x] done\nplain\n";
  ingestScoped(store, dir, "brackets", text);
  assert.equal(sliceOf(text, only(grep(store, "arr\\[0]"))), "arr[0]");
  assert.equal(sliceOf(text, only(grep(store, "\\[x]"))), "[x]");
});

test("a ] that closes no class is a character to find (sessions)", (t) => {
  const store = sessionsWith(t, ["see arr[0] here", "mark [x] done", "plain"]);
  assert.equal(store.grepSessions({ pattern: "arr\\[0]" }).entries, 1);
  assert.equal(store.grepSessions({ pattern: "\\[x]" }).entries, 1);
});

test("a hyphen next to a class escape inside a class is a hyphen (documents)", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "a-b.c\n";
  ingestScoped(store, dir, "hyphen", text);
  assert.equal(sliceOf(text, only(grep(store, "[\\w-.]+"))), "a-b.c");
});

test("a hyphen next to a class escape inside a class is a hyphen (sessions)", (t) => {
  const store = sessionsWith(t, ["a-b.c", "a b"]);
  assert.equal(store.grepSessions({ pattern: "^[\\w-.]+$" }).entries, 1);
});

// 2. a pattern is checked as written before word wraps it -----------------------------------------------------------------

for (const pattern of ["arr[", "a)|(b"]) {
  test(`word: ${JSON.stringify(pattern)} is InvalidArgument as without word (documents)`, (t) => {
    const { dir, store } = setupSearch(t);
    ingestScoped(store, dir, "wrap", "array\nab\n");
    throwsStoreError(() => grep(store, pattern), "InvalidArgument");
    throwsStoreError(() => grep(store, pattern, { word: true }), "InvalidArgument");
  });

  test(`word: ${JSON.stringify(pattern)} is InvalidArgument as without word (sessions)`, (t) => {
    const store = sessionsWith(t, ["array", "ab"]);
    throwsStoreError(() => store.grepSessions({ pattern }), "InvalidArgument");
    throwsStoreError(() => store.grepSessions({ pattern, word: true }), "InvalidArgument");
  });
}

// 3. ^ begins a line after a page break and nowhere else -------------------------------------------------------------------

const PAGED = "end\n\fTitle two\n";

test("^ with a lookahead does not report a line of the next page whose text the lookahead excludes", (t) => {
  const { dir, store } = setupSearch(t);
  ingestPdf(store, dir, "paged", PAGED);
  const result = grep(store, "^(?!Title).", { ignoreCase: false });
  assert.deepEqual(
    matchesOf(result).map((m) => m.page),
    [1],
    JSON.stringify(result),
  );
});

test("^. reports the first line of page 2 with its page, a byte range from the T, and its text", (t) => {
  const { dir, store } = setupSearch(t);
  ingestPdf(store, dir, "paged", PAGED);
  const result = grep(store, "^.");
  const second = matchesOf(result).find((m) => m.page === 2);
  assert.ok(second, JSON.stringify(result));
  assert.equal(second.start, Buffer.byteLength(PAGED.slice(0, PAGED.indexOf("T"))));
  assert.equal(sliceOf(PAGED, second), "T");
  assert.equal(second.text, "Title two");
});

test("^[^a-z] matches the T of the next page, not the form feed", (t) => {
  const { dir, store } = setupSearch(t);
  ingestPdf(store, dir, "paged", PAGED);
  const second = only(grep(store, "^[^a-z]", { ignoreCase: false }));
  assert.equal(second.page, 2);
  assert.equal(second.start, Buffer.byteLength(PAGED.slice(0, PAGED.indexOf("T"))));
  assert.equal(sliceOf(PAGED, second), "T");
  assert.equal(second.text, "Title two");
});

// 4. a match that begins in the trailing whitespace of a counted line is counted on the next line --------------------------

test("a match that begins in the trailing whitespace of a counted line counts on the next line (documents)", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "trailing", "a  c \ncc");
  const result = grep(store, " {2}c");
  assert.deepEqual(linesOf(result), [1, 2], JSON.stringify(result));
  assert.equal(result.lines, 2);
});

test("a match that begins in the trailing whitespace of a counted line: the entry is found", (t) => {
  const store = sessionsWith(t, ["a  c \ncc"]);
  const answer = store.grepSessions({ pattern: " {2}c" });
  assert.equal(answer.entries, 1);
});

// 5. an escape the u flag refuses is that character, never syntax ---------------------------------------------------------

test("x{1\\,3} finds the text x{1,3} and not xx (documents)", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "x{1,3}\nxx\n";
  ingestScoped(store, dir, "comma", text);
  const found = grep(store, "x{1\\,3}");
  assert.deepEqual(linesOf(found), [1], JSON.stringify(found));
  assert.equal(sliceOf(text, only(found)), "x{1,3}");
});

test("x{1\\,3} finds the text x{1,3} and not xx (sessions)", (t) => {
  const store = sessionsWith(t, ["x{1,3}", "xx"]);
  assert.equal(store.grepSessions({ pattern: "x{1\\,3}" }).entries, 1);
});

for (const [pattern, text, wanted] of [
  ["\\-", "a-b\n", "-"],
  ["\\#", "a#b\n", "#"],
  ['\\"', 'say "hi"\n', '"'],
  ["(\\-)", "a-b\n", "-"],
  ["(?:\\#|\\@)", "a#b\n", "#"],
  ['(\\")', 'say "hi"\n', '"'],
  ["x|\\-", "a-b\n", "-"],
] as const) {
  test(`${JSON.stringify(pattern)} finds ${JSON.stringify(wanted)}, also first in a pattern or inside a group`, (t) => {
    const { dir, store } = setupSearch(t);
    ingestScoped(store, dir, "esc", text);
    assert.equal(sliceOf(text, only(grep(store, pattern))), wanted);
    const session = sessionsWith(t, [text.trim()]);
    assert.equal(session.grepSessions({ pattern }).entries, 1);
  });
}

// 6. \< and \> are the start and end of a word ----------------------------------------------------------------------------

test("\\<heron\\> finds a whole word and not the same letters inside a longer one (documents)", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "a heron flew\nherons\nsheron\n";
  ingestScoped(store, dir, "words", text);
  const found = grep(store, "\\<heron\\>");
  assert.deepEqual(linesOf(found), [1], JSON.stringify(found));
  assert.equal(sliceOf(text, only(found)), "heron");
});

test("\\<heron\\> finds a whole word and not the same letters inside a longer one (sessions)", (t) => {
  const store = sessionsWith(t, ["a heron flew", "herons", "sheron"]);
  assert.equal(store.grepSessions({ pattern: "\\<heron\\>" }).entries, 1);
});

// 7. smart case ignores the letters of escapes and group names ------------------------------------------------------------

for (const pattern of ["hello|\\u{1F600}", "hello\\xAB?", "(?<Name>hello)\\k<Name>?"]) {
  test(`smart case: ${JSON.stringify(pattern)} holds no letter to match and ignores case (documents)`, (t) => {
    const { dir, store } = setupSearch(t);
    ingestScoped(store, dir, "case", "HELLO there\n");
    assert.equal(grep(store, pattern).lines, 1);
  });

  test(`smart case: ${JSON.stringify(pattern)} holds no letter to match and ignores case (sessions)`, (t) => {
    const store = sessionsWith(t, ["HELLO there"]);
    assert.equal(store.grepSessions({ pattern }).entries, 1);
  });
}

test("with fixed the letters of an escape-looking text are letters: uppercase makes case matter", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "literal", "hello\\u{1F600}\nHELLO\\u{1F600}\nhello\\u{1f600}\nhello\\xAB\nhello\\xab\n");
  const unicode = grep(store, "hello\\u{1F600}", { fixed: true });
  assert.deepEqual(linesOf(unicode), [1], JSON.stringify(unicode));
  const hex = grep(store, "hello\\xAB", { fixed: true });
  assert.deepEqual(linesOf(hex), [4], JSON.stringify(hex));
  const lower = grep(store, "hello\\xab", { fixed: true });
  assert.deepEqual(linesOf(lower), [4, 5], "lowercase ignores case");
});

test("with fixed the letters of an escape-looking text are letters (sessions)", (t) => {
  const store = sessionsWith(t, ["hello\\xAB", "HELLO\\xAB", "hello\\xab"]);
  assert.equal(store.grepSessions({ pattern: "hello\\xAB", fixed: true }).entries, 1);
  assert.equal(store.grepSessions({ pattern: "hello\\xab", fixed: true }).entries, 3);
});

// 8. a match that is only whitespace --------------------------------------------------------------------------------------

test("a match that is only whitespace returns its line's text with whitespace collapsed and trimmed", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "tab", "foo \t bar\n");
  const match = only(grep(store, "\\t"));
  assert.equal(match.line, 1);
  assert.equal(match.text, "foo bar");
});

test("a match that is only whitespace in a session entry returns collapsed, trimmed text", (t) => {
  const store = sessionsWith(t, ["foo \t bar"]);
  assert.equal(store.grepSessions({ pattern: "\\t" }).sessions[0]?.matches[0]?.text, "foo bar");
});

// 9. braces without a space before them -----------------------------------------------------------------------------------

for (const [pattern, text] of [
  ["foo{", "foo{ bar\nfoo\n"],
  ["\\$" + "{x}", "echo $" + "{x} done\n$x\n"],
  ["a{x}", "see a{x} here\nax\n"],
  ["}", "end }\nplain\n"],
] as const) {
  test(`braces: ${JSON.stringify(pattern)} are characters to find (documents)`, (t) => {
    const { dir, store } = setupSearch(t);
    ingestScoped(store, dir, "braces", text);
    const found = grep(store, pattern);
    assert.deepEqual(linesOf(found), [1], JSON.stringify(found));
  });

  test(`braces: ${JSON.stringify(pattern)} are characters to find (sessions)`, (t) => {
    const store = sessionsWith(t, text.trimEnd().split("\n"));
    assert.equal(store.grepSessions({ pattern }).entries, 1);
  });
}

test("braces: dollar-brace-x written without a backslash compiles and is not an error", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "dollar", "echo $" + "{x} done\n");
  assert.doesNotThrow(() => grep(store, "$" + "{x}"));
});
