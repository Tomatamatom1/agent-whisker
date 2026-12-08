import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { GrepDocument, GrepMatch, GrepQuery, GrepResult } from "../../packages/core/src/grep.ts";
import { agentsSetting, openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { checkPattern } from "../../packages/core/src/pattern.ts";
import { type MadeUp, writeClaude } from "../helpers/session-writers.ts";
import { library, startServer } from "../mcp/mcp-helpers.ts";
import { ingestPdf, ingestScoped, setupSearch } from "./search-helpers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

const CORE = new URL("../../packages/core/src/index.ts", import.meta.url).href;

/** grep over the user scope at the open tier. */
function grep(store: Store, pattern: string, extra: Partial<GrepQuery> = {}): GrepResult {
  return store.grep({ scopes: ["user"], maxTier: "open", pattern, ...extra });
}

/** The only match of a result with one document and one match. */
function only(result: GrepResult): GrepMatch {
  assert.equal(result.documents.length, 1, JSON.stringify(result));
  const doc = result.documents[0] as GrepDocument;
  assert.equal(doc.matches.length, 1, JSON.stringify(doc));
  return doc.matches[0] as GrepMatch;
}

/** The text a match's byte range holds. */
const sliceOf = (text: string, m: { start: number; end: number }): string =>
  Buffer.from(text).subarray(m.start, m.end).toString();

/**
 * Runs a batch on one store under a kill deadline. A stuck matcher cannot hang the test runner.
 */
function inChild<T>(home: string, method: "grep" | "grepSessions", queries: Record<string, unknown>[]): T[] {
  const script = `
import { openStore } from ${JSON.stringify(CORE)};
const [home, method, queries] = JSON.parse(process.argv[1]);
const store = openStore({ home, yieldCheck: false });
try { process.stdout.write(JSON.stringify(queries.map(query => store[method](query)))); } finally { store.close(); }
`;
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", script, JSON.stringify([home, method, queries])],
    {
      env: { ...process.env, AGENT_WHISKER_RERANK: "off" },
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
    },
  );
  assert.equal(child.error, undefined, `${method} ${JSON.stringify(queries)}: ${child.error}`);
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as T[];
}

const USER_QUERY = { scopes: ["user"], maxTier: "open" };

// --- sessions fixture ------------------------------------------------------------------------------------------------

const SESSION_ID = "1a000000-0000-4000-8000-0000000000aa";
type Step = MadeUp["steps"][number];
const say = (n: number, text: string): Step => ({
  time: `2026-04-01T10:0${n}:00.000Z`,
  say: n % 2 === 0 ? "assistant" : "user",
  text,
});

/** A store whose retained sessions hold one session with the given message texts; returns it with its data directory. */
function sessionsWith(t: TestContext, texts: readonly string[]): { home: string; store: Store } {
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
  return { home, store };
}

// 1. no pattern makes the search stand still ------------------------------------------------------------------------------

test("empty document matches terminate and a real match after an emoji has the right byte range", (t) => {
  const { dir, home, store } = setupSearch(t);
  const text = "😀 hello 😀 world\n😀 needle here\nplain line\n";
  ingestScoped(store, dir, "emoji", text);
  const patterns = ["x*", "(foo)?", "^", "\\b", "(?:)", "needle|x*"];
  const results = inChild<GrepResult>(
    home,
    "grep",
    patterns.map((pattern) => ({ ...USER_QUERY, pattern })),
  );
  for (const [index, result] of results.entries()) {
    if (patterns[index] === "needle|x*") assert.equal(sliceOf(text, only(result)), "needle");
    else assert.deepEqual(result.documents, [], `pattern ${patterns[index]}`);
  }
});

test("empty session matches terminate across emoji and lines", (t) => {
  const { home } = sessionsWith(t, ["😀 hello 😀 world\n😀 start of a line", "plain reply 😀"]);
  const queries = ["x*", "(foo)?", "^"].map((pattern) => ({ pattern }));
  for (const answer of inChild<{ entries: number; sessions: unknown[] }>(home, "grepSessions", queries)) {
    assert.equal(answer.entries, 0);
    assert.deepEqual(answer.sessions, []);
  }
});

// 2. ^ after a page break -------------------------------------------------------------------------------------------------

test("^ finds the first line of a later page, with its page, line and byte range", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "First page title\nbody of one\n\fSecond page title\nmore of two\n\f";
  ingestPdf(store, dir, "paper", text);
  const second = only(grep(store, "^Second"));
  assert.equal(second.page, 2);
  assert.equal(second.line, 3);
  assert.equal(sliceOf(text, second), "Second");
  assert.equal(second.start, Buffer.byteLength(text.slice(0, text.indexOf("Second"))));
  const first = only(grep(store, "^First"));
  assert.equal(first.page, 1);
  assert.equal(first.line, 1);
  assert.equal(first.start, 0);
  assert.equal(sliceOf(text, first), "First");
});

// 3. word in any script -----------------------------------------------------------------------------------------------------

test("word: a word with an accent is bounded by the letters of any script", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "cafe", "un café noir\ncaféteria\n");
  const found = grep(store, "café", { word: true });
  assert.deepEqual(
    found.documents.flatMap((d) => d.matches.map((m) => m.line)),
    [1],
  );
  assert.equal(found.lines, 1);
});

test("word: Chinese text matches next to punctuation and not inside a run of letters", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "你好，世界\n我喜欢苹果树\n";
  ingestScoped(store, dir, "zh", text);
  const end = only(grep(store, "世界", { word: true }));
  assert.equal(end.line, 1);
  assert.equal(sliceOf(text, end), "世界");
  const start = only(grep(store, "你好", { word: true }));
  assert.equal(start.line, 1);
  assert.equal(grep(store, "苹果", { word: true }).lines, 0, "inside a longer run of letters");
  assert.equal(grep(store, "苹果").lines, 1, "without word it is found");
});

test("word: the same rule holds for sessions", (t) => {
  const { store } = sessionsWith(t, ["un café noir", "caféteria", "你好，世界", "我喜欢苹果树"]);
  assert.equal(store.grepSessions({ pattern: "café", word: true }).entries, 1);
  assert.equal(store.grepSessions({ pattern: "世界", word: true }).entries, 1);
  assert.equal(store.grepSessions({ pattern: "苹果", word: true }).entries, 0);
});

// 4. a space before { -------------------------------------------------------------------------------------------------------

test("a space before a brace that opens no quantifier is any run of whitespace", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "braces", "a else {\nb else  {\nc else\n{\nd else{\n");
  const result = grep(store, "else {");
  assert.deepEqual(
    result.documents[0]?.matches.map((m) => m.line),
    [1, 2, 3],
  );
});

test("a space before a brace that opens no quantifier: sessions", (t) => {
  const { store } = sessionsWith(t, ["a else {", "b else  {", "c else\n{", "d else{"]);
  assert.equal(store.grepSessions({ pattern: "else {" }).entries, 3);
});

test("a quantified space keeps its meaning: ' {2}' is exactly two whitespace characters", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "spaces", "a b\na  b\na   b\na \nb\n");
  const result = grep(store, "a {2}b");
  assert.deepEqual(
    result.documents[0]?.matches.map((m) => m.line),
    [2, 4],
    "two spaces, and a space plus a line break; one and three do not match",
  );
});

// 5. always the u flag ------------------------------------------------------------------------------------------------------

test("escapes the u flag refuses are read as the plain character, with property classes in the same pattern", (t) => {
  const { dir, store } = setupSearch(t);
  const text = 'héllo-wörld\nwell-known\nsay "hi"\na#b\n';
  ingestScoped(store, dir, "esc", text);
  const sliceFor = (pattern: string): string => sliceOf(text, only(grep(store, pattern)));
  assert.equal(sliceFor("\\p{L}+\\-w"), "héllo-w");
  assert.equal(sliceFor("well\\-known"), "well-known");
  assert.equal(sliceFor('say \\"hi\\"'), 'say "hi"');
  assert.equal(sliceFor("a\\#b"), "a#b");
});

test("escapes the u flag refuses: sessions", (t) => {
  const { store } = sessionsWith(t, ["héllo-wörld", 'say "hi"', "a#b"]);
  assert.equal(store.grepSessions({ pattern: "\\p{L}+\\-w" }).entries, 1);
  assert.equal(store.grepSessions({ pattern: 'say \\"hi\\"' }).entries, 1);
  assert.equal(store.grepSessions({ pattern: "a\\#b" }).entries, 1);
});

test("byte ranges stay exact after an emoji when the pattern holds such an escape", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "😀-1\nthe target\n";
  ingestScoped(store, dir, "emoji", text);
  const result = grep(store, "[^a]\\-\\d|target");
  const matches = result.documents[0]?.matches ?? [];
  assert.deepEqual(
    matches.map((m) => sliceOf(text, m)),
    ["😀-1", "target"],
  );
  const target = matches[1] as GrepMatch;
  assert.equal(target.start, Buffer.byteLength("😀-1\nthe "));
  assert.equal(target.line, 2);
});

test("an escaped space is one space and does not cross a line break", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "esc-space", "a b\na  b\na\nb\n");
  const result = grep(store, "a\\ b");
  assert.deepEqual(
    result.documents[0]?.matches.map((m) => m.line),
    [1],
  );
});

// 6. a match that begins with whitespace -------------------------------------------------------------------------------------

test("a match that begins with whitespace belongs to the line of its first other character", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "\nfoo\n";
  ingestScoped(store, dir, "lead", text);
  const match = only(grep(store, " foo"));
  assert.equal(match.line, 2);
  assert.equal(match.text, "foo");
  assert.equal(match.start, 1);
  assert.equal(sliceOf(text, { start: match.start, end: match.end }).trimStart(), "foo");
});

test("a leading-space pattern gives each matching line its own start", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "the cat\ncat sat\n";
  ingestScoped(store, dir, "cats", text);
  const result = grep(store, " cat");
  const doc = result.documents[0] as GrepDocument;
  assert.deepEqual(
    doc.matches.map((m) => m.line),
    [1, 2],
  );
  assert.equal(doc.lines, 2);
  assert.deepEqual(
    doc.matches.map((m) => m.start),
    [text.indexOf("cat"), text.lastIndexOf("cat")],
  );
  assert.deepEqual(
    doc.matches.map((m) => m.text),
    ["the cat", "cat sat"],
  );
});

test("a leading-space pattern on a session entry shows the line of its first other character", (t) => {
  const { store } = sessionsWith(t, ["\nfoo\n"]);
  const answer = store.grepSessions({ pattern: " foo" });
  assert.equal(answer.entries, 1);
  assert.equal(answer.sessions[0]?.matches[0]?.text, "foo");
});

// 7. context is bounded -----------------------------------------------------------------------------------------------------

test("before and after are at most 20", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "ctx", `${"line\n".repeat(30)}needle\n${"line\n".repeat(30)}`);
  for (const field of ["before", "after"] as const) {
    throwsStoreError(() => grep(store, "needle", { [field]: 21 }), "InvalidArgument");
    const ok = grep(store, "needle", { [field]: 20 });
    assert.equal(only(ok)[field]?.length, 20);
  }
});

test("library_grep moves a context beyond 20 to 20 and says so in note", async (t) => {
  const lib = library(t);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const outcome = await client.call("library_grep", { pattern: "umbrella", context: 50 });
  assert.equal(outcome.isError, false, outcome.text);
  const answer = outcome.value as { note?: string };
  assert.match(answer.note ?? "", /context/i, JSON.stringify(answer));
  assert.match(answer.note ?? "", /20/);
});

// 8. line terminators -------------------------------------------------------------------------------------------------------

test("U+2028 ends a line for ^ and $ but line numbers count line feeds only", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "alpha\u2028beta\nlast\n";
  ingestScoped(store, dir, "ls", text);
  const start = only(grep(store, "^beta"));
  assert.equal(start.line, 1, "beta is on line 1: only line feeds are counted");
  assert.equal(sliceOf(text, start), "beta");
  assert.equal(only(grep(store, "alpha$")).line, 1);
  assert.equal(only(grep(store, "last")).line, 2);
});

// 9. order ------------------------------------------------------------------------------------------------------------------

test("documents come in the order source, scope, id across three scopes", (t) => {
  const { dir, store } = setupSearch(t);
  const user = ingestScoped(store, dir, "same", "needle\n");
  const a2 = ingestScoped(store, dir, "same", "needle\n", { scope: "agent:a2" });
  const a1 = ingestScoped(store, dir, "same", "needle\n", { scope: "agent:a1" });
  const zed = ingestScoped(store, dir, "zed", "needle\n", { scope: "agent:a1" });
  const alpha = ingestScoped(store, dir, "alpha", "needle\n");
  const result = store.grep({ scopes: ["user", "agent:a2", "agent:a1"], maxTier: "open", pattern: "needle" });
  assert.deepEqual(
    result.documents.map((d) => [d.source, d.scope, d.docId]),
    [
      ["notes/alpha.md", "user", alpha.docId],
      ["notes/same.md", "agent:a1", a1.docId],
      ["notes/same.md", "agent:a2", a2.docId],
      ["notes/same.md", "user", user.docId],
      ["notes/zed.md", "agent:a1", zed.docId],
    ],
  );
});

// 14. inline flags at the start of a pattern ----------------------------------------------------------------------------------

/** The line numbers of the first document's matches. */
const linesOf = (result: GrepResult): number[] => (result.documents[0]?.matches ?? []).map((m) => m.line);

test("an inline flag group at the start is read: (?i) ignores case even beside an uppercase letter", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "birds", "A Photo\nMARTEN\nospreys\nnone\n");
  assert.deepEqual(linesOf(grep(store, "(?i)photo|marten|osprey")), [1, 2, 3]);
  assert.deepEqual(linesOf(grep(store, "(?i)PHOTO")), [1], "an uppercase letter no longer makes case matter");
});

test("an inline flag group at the start is read: sessions", (t) => {
  const { store } = sessionsWith(t, ["A Photo", "MARTEN", "ospreys", "none"]);
  assert.equal(store.grepSessions({ pattern: "(?i)photo|marten|osprey" }).entries, 3);
  assert.equal(store.grepSessions({ pattern: "(?i)PHOTO" }).entries, 1);
  assert.equal(store.grepSessions({ pattern: "(?-i)photo" }).entries, 0, "case matters: the entry says Photo");
  assert.equal(store.grepSessions({ pattern: "(?s)a.b" }).entries, 0, "no entry holds a, a line break, then b");
  throwsStoreError(() => store.grepSessions({ pattern: "(?x)abc" }), "InvalidArgument");
  assert.equal(store.grepSessions({ pattern: "(?i)b", fixed: true }).entries, 0, "fixed: the text (?i)b is not there");
});

test("(?-i) makes case matter even for an all-lowercase pattern", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "cases", "Photo\nphoto\n");
  assert.deepEqual(linesOf(grep(store, "photo")), [1, 2], "premise: smart case ignores case here");
  assert.deepEqual(linesOf(grep(store, "(?-i)photo")), [2]);
});

test("(?s) lets . match a line break, (?m) changes nothing, (?is) combines", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "dots", "a\nb\nA\nB\n");
  assert.equal(grep(store, "a.b").lines, 0, "premise: . stops at a line break");
  assert.deepEqual(linesOf(grep(store, "(?s)a.b")), [1, 3], "smart case ignores case: a-break-b and A-break-B");
  assert.deepEqual(linesOf(grep(store, "(?s)a.b", { ignoreCase: false })), [1]);
  assert.deepEqual(linesOf(grep(store, "(?m)^b")), linesOf(grep(store, "^b")));
  assert.deepEqual(linesOf(grep(store, "(?is)A.B")), [1, 3], "case ignored and . crosses the break");
});

test("an explicit ignoreCase argument wins over an inline flag", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "cases", "Photo\nphoto\n");
  assert.deepEqual(linesOf(grep(store, "(?i)photo", { ignoreCase: false })), [2]);
  assert.deepEqual(linesOf(grep(store, "(?-i)photo", { ignoreCase: true })), [1, 2]);
});

test("any other inline flag is InvalidArgument and the message names it", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "any", "abc\n");
  const error = throwsStoreError(() => grep(store, "(?x)abc"), "InvalidArgument");
  assert.match(error.message, /\bx\b/);
});

test("with fixed the text (?i) is searched for literally", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "lit", "use (?i)b here\nB alone\n");
  assert.deepEqual(linesOf(grep(store, "(?i)b", { fixed: true })), [1]);
});

test("a scoped group later in the pattern is left to the engine", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "scoped", "XABC\nXaBc\nxabc\n");
  assert.deepEqual(linesOf(grep(store, "X(?i:abc)")), [1, 2], "case matters outside the group only");
});

test("grep space rewrite inside quantified groups stays linear and matches whitespace runs", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(
    store,
    dir,
    "open-1",
    `# Open One\n\nlantern unrelated alpha\na${" ".repeat(26)}c\nkey${" ".repeat(26)}x\n`,
  );
  ingestScoped(store, dir, "open-2", "# Open Two\n\nlantern unrelated beta\na   b\nkey   =\n  \t end\n");
  const t0 = performance.now();
  for (const pattern of ["a( )+b", "key( )*=", "( |\\t)+end"]) {
    const found = store.grep({ scopes: ["user"], maxTier: "open", pattern });
    assert.equal(found.matched, 1, `expected ${pattern} to match open-2`);
  }
  assert.ok(performance.now() - t0 < 100, "grep quantified space groups must not backtrack exponentially");
});

test("grep writes one \\s for a space-only branch of any group a quantifier repeats more than once, through wrapper groups", (t) => {
  // Each shape once wrote \s+ inside a repeated group, and took seconds (doubling per space) on a run with no match.
  const stuck = `a${" ".repeat(26)}c`;
  const run = (regex: RegExp, text: string) => new RegExp(regex.source, regex.flags).test(text);
  const shapes = [
    "a( )+?b",
    "a( ){2,}b",
    "a(( ))+b",
    "a( )*?b",
    "a( ){2,}?b",
    "a( ){1,30}b",
    "a(?:( )|\\t)+?b",
    "a((( ))){2,}b",
    "a(( )?)+b",
    "a(x|( ))+b",
  ];
  for (const pattern of shapes) {
    const regex = checkPattern({ pattern });
    const t0 = performance.now();
    const found = run(regex, stuck);
    const ms = performance.now() - t0;
    assert.equal(found, false, `${pattern} must not match ${JSON.stringify(stuck)}`);
    assert.ok(ms < 50, `${pattern} (${regex.source}) took ${Math.round(ms)} ms on 26 spaces without a match`);
    assert.equal(run(regex, "a   b"), true, `${pattern} (${regex.source}) must match three spaces`);
    assert.equal(run(regex, "a \n\t b"), true, `${pattern} (${regex.source}) must match mixed whitespace`);
  }
  assert.equal(checkPattern({ pattern: "a(( ))+b" }).source, "a((\\s))+b");
  assert.equal(checkPattern({ pattern: "a(?:( )|\\t)+?b" }).source, "a(?:(\\s)|\\t)+?b");
  assert.equal(checkPattern({ pattern: "a((( ))){2,}b" }).source, "a(((\\s))){2,}b");

  // A bounded repeat counts whitespace characters, as a quantified space does (' {2}' is exactly two).
  assert.equal(run(checkPattern({ pattern: "a( ){2}b" }), "a \tb"), true);
  assert.equal(run(checkPattern({ pattern: "a( ){2}b" }), "a   b"), false);
  // A group repeated at most once, or a branch with more than spaces, keeps the space as any run of whitespace.
  for (const pattern of ["a( )b", "a( )?b", "a( ){1}b", "a( ){0,1}b", "a(x )+b", "a( |x)?b"]) {
    const regex = checkPattern({ pattern });
    assert.match(regex.source, /\\s\+/u, `${pattern} keeps \\s+: ${regex.source}`);
  }
  assert.equal(run(checkPattern({ pattern: "a( )?b" }), "a   b"), true);
  assert.equal(run(checkPattern({ pattern: "a(x )+b" }), "ax   x \n b"), true);

  // The same shapes through store.grep: only the note with "a   b" matches, and quickly.
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "stuck", `# Stuck\n\n${stuck}\n`);
  ingestScoped(store, dir, "spaced", "# Spaced\n\na   b\n");
  const t0 = performance.now();
  for (const pattern of ["a( )+?b", "a( ){2,}b", "a(( ))+b"]) {
    const found = store.grep({ scopes: ["user"], maxTier: "open", pattern });
    assert.equal(found.matched, 1, `expected ${pattern} to match only the spaced note`);
  }
  assert.ok(performance.now() - t0 < 300, "grep of quantified space groups must not backtrack exponentially");
});
