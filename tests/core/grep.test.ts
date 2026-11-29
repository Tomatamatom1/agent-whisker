// Checks store.grep against its contract: what matches, what the answer lists and counts, and what is never searched,
// and the case rule it shares with store.grepSessions (pattern.ts's smartCase).
// Fixtures are made-up Markdown notes and PDF text ingested through the helpers' fake converter, so the line, page and
// byte positions the tests expect are computed from the fixture text, never from grep's own output.
// Unreadable text is made by deleting or overwriting a text blob file found through a read-only connection to
// state.db. Writes only to tempDir directories removed after each test; starts no child processes.
import assert from "node:assert/strict";
import { existsSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  GREP_DEFAULT_LIMIT,
  type GrepDocument,
  type GrepMatch,
  type GrepQuery,
  type GrepResult,
} from "../../packages/core/src/grep.ts";
import type { Tier } from "../../packages/core/src/ids.ts";
import * as coreIndex from "../../packages/core/src/index.ts";
import { smartCase } from "../../packages/core/src/pattern.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { blobFile, craftVersion, indexPath, putDoc } from "./index-helpers.ts";
import { ingestPdf, ingestScoped, setupSearch } from "./search-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";

type Extra = Partial<GrepQuery>;

/** grep over the user scope at the open tier with the given pattern and options. */
function grep(store: Store, pattern: string, extra: Extra = {}): GrepResult {
  return store.grep({ scopes: ["user"], maxTier: "open", pattern, ...extra });
}

/** The line numbers of the first document's returned matches. */
function lineNumbers(result: GrepResult): number[] {
  return (result.documents[0]?.matches ?? []).map((m) => m.line);
}

/** The only returned match of a result with exactly one document and one match. */
function only(result: GrepResult): GrepMatch {
  assert.equal(result.documents.length, 1);
  const doc = result.documents[0] as GrepDocument;
  assert.equal(doc.matches.length, 1);
  return doc.matches[0] as GrepMatch;
}

/** The text blob hash of a document's current version, read from state.db after a call has caught it up. */
function textHashOf(home: string, docId: string): string {
  const db = new DatabaseSync(join(home, "derived", "state.db"), { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT v.text_hash FROM versions v JOIN documents d
          ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id AND v.version = d.current_version
          WHERE d.doc_id = ?`,
      )
      .get(docId);
    assert.ok(row, `a current version of ${docId}`);
    return String(row.text_hash);
  } finally {
    db.close();
  }
}

function deleteDoc(store: Store, scope: string, docId: string): void {
  store.setDocumentDeleted({ scope, docId, maxTier: "open", deleted: true, actor: "human", entry: "test" });
}

test("basics: documents with the word, in source order, counted against all searched", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "b", "nothing here\nthe heron flew\n");
  ingestScoped(store, dir, "a", "a heron\nand another heron line\nplain\n");
  ingestScoped(store, dir, "c", "no birds at all\n");
  const result = grep(store, "heron");
  assert.deepEqual(
    result.documents.map((d) => d.source),
    ["notes/a.md", "notes/b.md"],
  );
  assert.equal(result.searched, 3);
  assert.equal(result.matched, 2);
  assert.equal(result.lines, 3);
  assert.equal(result.returned, 3);
  assert.equal(result.unreadable, 0);
  const [a, b] = result.documents as [GrepDocument, GrepDocument];
  assert.equal(a.lines, 2);
  assert.equal(b.lines, 1);
  assert.equal(a.paged, false);
  assert.equal(a.scope, "user");
  assert.equal(a.docKind, "note");
  assert.deepEqual(
    a.matches.map((m) => m.line),
    [1, 2],
  );
  assert.deepEqual(
    b.matches.map((m) => m.line),
    [2],
  );
  for (const m of [...a.matches, ...b.matches]) assert.equal("page" in m, false);
  assert.equal(a.matches[1]?.text, "and another heron line");
  assert.match(a.version, /^[0-9a-f]{64}$/);
});

test("basics: documents sort by source in code unit order, then scope, then id", (t) => {
  const { dir, store } = setupSearch(t);
  const user = ingestScoped(store, dir, "same", "needle\n");
  const agent = ingestScoped(store, dir, "same", "needle\n", { scope: "agent:a1" });
  ingestScoped(store, dir, "low", "needle\n");
  ingestScoped(store, dir, "Up", "needle\n");
  const result = store.grep({ scopes: ["user", "agent:a1"], maxTier: "open", pattern: "needle" });
  assert.deepEqual(
    result.documents.map((d) => [d.source, d.scope]),
    [
      ["notes/Up.md", "user"],
      ["notes/low.md", "user"],
      ["notes/same.md", "agent:a1"],
      ["notes/same.md", "user"],
    ],
  );
  assert.equal(result.documents[2]?.docId, agent.docId);
  assert.equal(result.documents[3]?.docId, user.docId);
  // Same source and scope: ordered by document id (a different folder gives a different source, so use two ids).
  assert.equal(result.searched, 4);
});

test("byte range is in UTF-8 bytes of the extracted text, line is where the match starts", (t) => {
  const { dir, store } = setupSearch(t);
  const text = "first line\n日本語のテキスト 🦉 and then target word here, target again\nlast\n";
  const { docId } = ingestScoped(store, dir, "utf", text);
  assert.equal(store.readSection({ scopes: ["user"], maxTier: "open", docId }).text, text);
  const match = only(grep(store, "target"));
  assert.equal(match.line, 2);
  assert.equal(Buffer.from(text).subarray(match.start, match.end).toString(), "target");
  assert.equal(match.start, Buffer.from(text.slice(0, text.indexOf("target"))).length);
  assert.equal(match.end - match.start, 6);
  assert.ok(match.start > text.indexOf("target"), "bytes, not UTF-16 units, because of the earlier multi-byte text");
});

test("a space is any run of whitespace: line break, page break, several spaces and tabs", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "wrapped", "intro\nattention is\nall you need\noutro\n");
  ingestScoped(store, dir, "spaced", "attention   is \t all\tyou   need\n");
  ingestPdf(store, dir, "paper", "intro\nattention is\n\fall you need\n\f");
  const result = grep(store, "attention is all you need");
  assert.deepEqual(
    result.documents.map((d) => [d.source, d.lines]),
    [
      ["notes/spaced.md", 1],
      ["notes/wrapped.md", 1],
      ["papers/paper.pdf", 1],
    ],
  );
  const [spaced, wrapped, paper] = result.documents as [GrepDocument, GrepDocument, GrepDocument];
  assert.equal(spaced.matches[0]?.line, 1);
  assert.equal(wrapped.matches[0]?.line, 2);
  assert.equal(wrapped.matches[0]?.text, "attention is all you need");
  assert.equal(paper.paged, true);
  assert.equal(paper.matches[0]?.line, 2);
  assert.equal(paper.matches[0]?.page, 1);
  assert.equal(result.lines, 3);
});

test("an escaped space and [ ] match one space only; a quantified space keeps its meaning", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "wrap", "alpha\nbeta\n");
  ingestScoped(store, dir, "one", "alpha beta\n");
  ingestScoped(store, dir, "ab", "xx ab yy\nxx a   b yy\nxx a b yy\n");
  for (const pattern of ["alpha\\ beta", "alpha[ ]beta"]) {
    const result = grep(store, pattern);
    assert.deepEqual(
      result.documents.map((d) => d.source),
      ["notes/one.md"],
      pattern,
    );
  }
  assert.deepEqual(
    grep(store, "alpha beta").documents.map((d) => d.source),
    ["notes/one.md", "notes/wrap.md"],
  );
  const star = grep(store, "a *b", { ignoreCase: false });
  const doc = star.documents.find((d) => d.source === "notes/ab.md");
  assert.deepEqual(
    doc?.matches.map((m) => m.line),
    [1, 2, 3],
  );
});

test("smartCase: letters of escapes do not count in an expression, all letters count when fixed", () => {
  assert.equal(smartCase("foo\\S+", false), true);
  assert.equal(smartCase("\\Wbar", false), true);
  assert.equal(smartCase("a\\P{Lu}b", false), true);
  assert.equal(smartCase("\\Dfoo\\B", false), true);
  assert.equal(smartCase("Foo\\S+", false), false, "a real uppercase letter still counts");
  assert.equal(smartCase("foo\\\\S", false), false, "an escaped backslash leaves the S as a letter");
  assert.equal(smartCase("foo\\S+", true), false, "fixed: the pattern's letters count as written");
  assert.equal(smartCase("\\Wbar", true), false);
  assert.equal(smartCase("foo", true), true);
});

test("a match of no characters before a character outside the BMP is passed over, and the search ends", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "astral", "\u{1F600} xx\n\u{1F600}\u{1F600}\nend xx\n");
  const result = grep(store, "x*");
  assert.equal(result.lines, 2);
  assert.deepEqual(lineNumbers(result), [1, 3]);
});

test("line rules: dot, anchors, one count per line, empty matches, runs onto the next line", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "dot", "ab\ncd\nabcd\n");
  assert.deepEqual(lineNumbers(grep(store, "ab.cd")), []);
  assert.deepEqual(lineNumbers(grep(store, "b.c")), []);
  assert.deepEqual(lineNumbers(grep(store, "a.")), [1, 3]);

  const anchors = setupSearch(t);
  ingestScoped(anchors.store, anchors.dir, "anch", "foo bar\nbar foo\nfoo\nxfoo\n");
  assert.deepEqual(lineNumbers(grep(anchors.store, "^foo")), [1, 3]);
  assert.deepEqual(lineNumbers(grep(anchors.store, "foo$")), [2, 3, 4]);
  assert.deepEqual(lineNumbers(grep(anchors.store, "^foo$")), [3]);
  const none = grep(anchors.store, "^");
  assert.equal(none.lines, 0);
  assert.equal(none.matched, 0);
  assert.deepEqual(none.documents, []);
  assert.equal(none.searched, 1);

  const many = setupSearch(t);
  const text = "zz tok tok tok\nplain\ntok\n";
  ingestScoped(many.store, many.dir, "many", text);
  const result = grep(many.store, "tok");
  assert.equal(result.lines, 2);
  assert.equal(result.documents[0]?.lines, 2);
  const first = result.documents[0]?.matches[0] as GrepMatch;
  assert.equal(first.start, 3);
  assert.equal(first.end, 6);

  const empty = setupSearch(t);
  ingestScoped(empty.store, empty.dir, "star", "abc xx\nyyy\nxxx x\n");
  const stars = grep(empty.store, "x*");
  assert.equal(stars.lines, 2);
  const matches = stars.documents[0]?.matches as GrepMatch[];
  assert.deepEqual(
    matches.map((m) => [m.line, m.start, m.end]),
    [
      [1, 4, 6],
      [3, 11, 14],
    ],
  );

  const runs = setupSearch(t);
  ingestScoped(runs.store, runs.dir, "runs", "bar\nbaz qux\nend\nbar\nbaz\n");
  const spanning = grep(runs.store, "bar baz");
  assert.equal(spanning.lines, 2);
  assert.deepEqual(lineNumbers(spanning), [1, 4]);
  assert.equal(spanning.documents[0]?.matches[0]?.text, "bar baz qux");
});

test("flags: ignoreCase, word and fixed", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "case", "Heron\nheron\nHERON\n");
  assert.deepEqual(lineNumbers(grep(store, "heron")), [1, 2, 3], "omitted: smart case, no uppercase letter");
  assert.deepEqual(lineNumbers(grep(store, "Heron")), [1], "omitted: smart case, an uppercase letter");
  assert.deepEqual(lineNumbers(grep(store, "heron", { ignoreCase: false })), [2]);
  assert.deepEqual(lineNumbers(grep(store, "Heron", { ignoreCase: true })), [1, 2, 3]);

  ingestScoped(store, dir, "word", "concatenate\nthe cat sat\ncatalog\ncat\n");
  const words = grep(store, "cat", { word: true });
  const word = words.documents.find((d) => d.source === "notes/word.md");
  assert.deepEqual(
    word?.matches.map((m) => m.line),
    [2, 4],
  );
  const loose = grep(store, "cat");
  assert.deepEqual(
    loose.documents.find((d) => d.source === "notes/word.md")?.matches.map((m) => m.line),
    [1, 2, 3, 4],
  );

  const fixed = setupSearch(t);
  const body = "version (v2.0) here\nchoose a|b now\nan [x] box\nc++ code\nfile a.b and axb\nplain\n";
  ingestScoped(fixed.store, fixed.dir, "lit", body);
  const lit = (pattern: string) => lineNumbers(grep(fixed.store, pattern, { fixed: true }));
  assert.deepEqual(lit("(v2.0)"), [1]);
  assert.deepEqual(lit("a|b"), [2]);
  assert.deepEqual(lit("[x]"), [3]);
  assert.deepEqual(lit("c++"), [4]);
  assert.deepEqual(lit("a.b"), [5]);
  assert.equal(grep(fixed.store, "a.b", { fixed: true }).documents[0]?.matches[0]?.text, "file a.b and axb");
  const dot = grep(fixed.store, "axb", { fixed: true });
  assert.equal(dot.lines, 1);
  // As an expression, a.b matches axb too, on the same line; fixed, only the literal dot starts the match at a.b.
  const m = only(grep(fixed.store, "a.b", { fixed: true }));
  assert.equal(body.slice(m.start, m.end), "a.b");
  // A space in a fixed pattern still stands for whitespace.
  ingestScoped(fixed.store, fixed.dir, "ws", "left\nright\n");
  assert.equal(grep(fixed.store, "left right", { fixed: true }).documents.length, 1);
});

test("dialect escapes: escapes the u flag refuses still compile; a broken pattern names fixed", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "dia", 'a well-known fact\nthey say "hi" loudly\n');
  const dash = only(grep(store, "well\\-known"));
  assert.equal(dash.line, 1);
  assert.equal(dash.text, "a well-known fact");
  const quote = only(grep(store, 'say \\"hi\\"'));
  assert.equal(quote.line, 2);
  const error = throwsStoreError(() => grep(store, "("), "InvalidArgument");
  assert.match(error.message, /fixed/);
  throwsStoreError(() => grep(store, "[a-"), "InvalidArgument");
  // The same text is fine as a fixed string.
  assert.equal(grep(store, "(", { fixed: true }).lines, 0);
});

test("limits: counts are whole whatever limit and perDocument leave out", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "a", "hit one\nhit two\nmiss\n");
  ingestScoped(store, dir, "b", "hit three\nhit four\n");
  ingestScoped(store, dir, "c", "hit five\n");
  ingestScoped(store, dir, "d", "nothing\n");
  const whole = grep(store, "hit");
  assert.equal(whole.matched, 3);
  assert.equal(whole.lines, 5);
  assert.equal(whole.returned, 5);
  assert.equal(whole.searched, 4);

  // A document none of whose lines is returned is not listed, but is still counted.
  const one = grep(store, "hit", { limit: 1 });
  assert.equal(one.matched, 3);
  assert.equal(one.lines, 5);
  assert.equal(one.returned, 1);
  assert.equal(one.searched, 4);
  assert.deepEqual(
    one.documents.map((d) => [d.source, d.lines, d.matches.length]),
    [["notes/a.md", 2, 1]],
  );
  assert.equal(one.documents[0]?.matches[0]?.text, "hit one");

  // The limit runs out inside the second document: it is listed with the lines it got, its count whole.
  const three = grep(store, "hit", { limit: 3 });
  assert.equal(three.matched, 3);
  assert.equal(three.lines, 5);
  assert.equal(three.returned, 3);
  assert.deepEqual(
    three.documents.map((d) => [d.source, d.lines, d.matches.length]),
    [
      ["notes/a.md", 2, 2],
      ["notes/b.md", 2, 1],
    ],
  );

  const zero = grep(store, "hit", { limit: 0 });
  assert.equal(zero.matched, 3);
  assert.equal(zero.lines, 5);
  assert.equal(zero.returned, 0);
  assert.equal(zero.searched, 4);
  assert.deepEqual(zero.documents, []);

  const per = grep(store, "hit", { perDocument: 1 });
  assert.equal(per.matched, 3);
  assert.equal(per.lines, 5);
  assert.equal(per.returned, 3);
  assert.deepEqual(
    per.documents.map((d) => [d.lines, d.matches.length]),
    [
      [2, 1],
      [2, 1],
      [1, 1],
    ],
  );

  const both = grep(store, "hit", { perDocument: 1, limit: 2 });
  assert.equal(both.returned, 2);
  assert.equal(both.matched, 3);
  assert.equal(both.lines, 5);
  assert.equal(both.documents.length, 2);
});

test("limits: the default limit is GREP_DEFAULT_LIMIT lines, and the constant is exported", (t) => {
  assert.equal(GREP_DEFAULT_LIMIT, 100);
  assert.equal(GREP_DEFAULT_LIMIT, coreIndex.GREP_DEFAULT_LIMIT);
  const { dir, store } = setupSearch(t);
  const text = `${Array.from({ length: 130 }, (_, i) => `needle ${i}`).join("\n")}\n`;
  ingestScoped(store, dir, "many", text);
  ingestScoped(store, dir, "zlast", "needle last\n");
  const result = grep(store, "needle");
  assert.equal(result.lines, 131);
  assert.equal(result.matched, 2);
  assert.equal(result.returned, 100);
  assert.deepEqual(
    result.documents.map((d) => [d.source, d.lines, d.matches.length]),
    [["notes/many.md", 130, 100]],
  );
});

test("list documents: matching documents with their line counts, no lines, in the result's order", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "b", "hit three\nhit four\n");
  ingestScoped(store, dir, "a", "hit one\nhit two\nmiss\n");
  ingestScoped(store, dir, "c", "hit five\n");
  ingestScoped(store, dir, "d", "nothing\n");
  ingestScoped(store, dir, "a", "hit agent\n", { scope: "agent:a1" });
  const query = { scopes: ["user", "agent:a1"], maxTier: "open", pattern: "hit", list: "documents" } as const;
  const result = store.grep(query);
  assert.deepEqual(
    result.documents.map((d) => [d.source, d.scope, d.lines, d.matches]),
    [
      ["notes/a.md", "agent:a1", 1, []],
      ["notes/a.md", "user", 2, []],
      ["notes/b.md", "user", 2, []],
      ["notes/c.md", "user", 1, []],
    ],
  );
  assert.equal(result.returned, 0);
  assert.equal(result.matched, 4);
  assert.equal(result.lines, 6);
  assert.equal(result.searched, 5);
  assert.equal(result.unreadable, 0);
  const first = result.documents[1] as GrepDocument;
  assert.equal(first.docKind, "note");
  assert.equal(first.paged, false);
  assert.match(first.version, /^[0-9a-f]{64}$/);

  // The same documents in the same order as the lines listing, whose lines add up to the same counts.
  const lines = store.grep({ ...query, list: "lines" });
  assert.deepEqual(
    lines.documents.map((d) => [d.scope, d.docId, d.lines]),
    result.documents.map((d) => [d.scope, d.docId, d.lines]),
  );

  const none = store.grep({ ...query, pattern: "absent" });
  assert.deepEqual(none.documents, []);
  assert.equal(none.matched, 0);
  assert.equal(none.searched, 5);
});

test("list documents: limit counts documents, the totals stay whole, perDocument and context have no effect", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "a", "x\nhit one\nhit two\ny\n");
  ingestScoped(store, dir, "b", "hit three\nhit four\n");
  ingestScoped(store, dir, "c", "hit five\n");
  const listed = (extra: Extra) => grep(store, "hit", { list: "documents", ...extra });

  const two = listed({ limit: 2 });
  assert.deepEqual(
    two.documents.map((d) => [d.source, d.lines]),
    [
      ["notes/a.md", 2],
      ["notes/b.md", 2],
    ],
  );
  assert.equal(two.matched, 3);
  assert.equal(two.lines, 5);
  assert.equal(two.returned, 0);
  assert.equal(two.searched, 3);

  const one = listed({ limit: 1 });
  assert.deepEqual(
    one.documents.map((d) => d.source),
    ["notes/a.md"],
  );
  assert.equal(one.matched, 3);

  const zero = listed({ limit: 0 });
  assert.deepEqual(zero.documents, []);
  assert.equal(zero.matched, 3);
  assert.equal(zero.lines, 5);
  assert.equal(zero.returned, 0);

  assert.equal(listed({ limit: 3 }).documents.length, 3);
  assert.equal(listed({ limit: 4 }).documents.length, 3, "a limit above the matches lists them all");

  const plain = listed({});
  const shaped = listed({ perDocument: 1, before: 2, after: 2 });
  assert.deepEqual(shaped, plain);
  for (const d of shaped.documents) assert.deepEqual(d.matches, []);
});

test("list documents: the default limit is GREP_DEFAULT_LIMIT documents", (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 103; i++) ingestScoped(store, dir, `d${String(i).padStart(3, "0")}`, "needle\n");
  const result = grep(store, "needle", { list: "documents" });
  assert.equal(result.matched, 103);
  assert.equal(result.lines, 103);
  assert.equal(result.searched, 103);
  assert.equal(result.documents.length, 100);
  assert.equal(result.documents[0]?.source, "notes/d000.md");
  assert.equal(result.documents[99]?.source, "notes/d099.md");
  assert.equal(grep(store, "needle", { list: "documents", limit: 103 }).documents.length, 103);
});

test("list lines is the default, and a document is listed only if a line of it is returned", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "a", "hit one\n");
  ingestScoped(store, dir, "b", "hit two\n");
  assert.deepEqual(grep(store, "hit", { list: "lines", limit: 1 }), grep(store, "hit", { limit: 1 }));
  assert.equal(grep(store, "hit", { list: "lines" }).returned, 2);
  assert.equal(grep(store, "hit", { limit: 1 }).documents.length, 1);
});

test("context: before and after are flattened, trimmed, earliest first, empty at the ends", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "ctx", "  l1   x  \nl2\t y\nMARK here\n  l4  \nl5\nl6\n");
  const near = only(grep(store, "MARK", { before: 2, after: 2 }));
  assert.deepEqual(near.before, ["l1 x", "l2 y"]);
  assert.deepEqual(near.after, ["l4", "l5"]);
  const more = only(grep(store, "MARK", { before: 9, after: 9 }));
  assert.deepEqual(more.before, ["l1 x", "l2 y"]);
  assert.deepEqual(more.after, ["l4", "l5", "l6"]);
  const plain = only(grep(store, "MARK"));
  assert.equal("before" in plain, false);
  assert.equal("after" in plain, false);
  const onlyBefore = only(grep(store, "MARK", { before: 1 }));
  assert.deepEqual(onlyBefore.before, ["l2 y"]);
  assert.equal("after" in onlyBefore, false);

  const edges = setupSearch(t);
  ingestScoped(edges.store, edges.dir, "first", "HEAD\nsecond\n");
  ingestScoped(edges.store, edges.dir, "lastlf", "before it\nTAIL\n");
  ingestScoped(edges.store, edges.dir, "lastbare", "before it\nTAIL");
  const result = grep(edges.store, "HEAD|TAIL", { before: 3, after: 3 });
  const bySource = new Map(result.documents.map((d) => [d.source, d.matches[0] as GrepMatch]));
  assert.deepEqual(bySource.get("notes/first.md")?.before, []);
  assert.deepEqual(bySource.get("notes/first.md")?.after, ["second"]);
  assert.deepEqual(bySource.get("notes/lastlf.md")?.after, []);
  assert.deepEqual(bySource.get("notes/lastlf.md")?.before, ["before it"]);
  assert.deepEqual(bySource.get("notes/lastbare.md")?.after, []);

  // After a match that runs onto the next line, the context starts after the line the match ends on.
  const span = setupSearch(t);
  ingestScoped(span.store, span.dir, "span", "pre\nbar\nbaz\nend\n");
  const spanned = only(grep(span.store, "bar baz", { before: 1, after: 1 }));
  assert.equal(spanned.line, 2);
  assert.deepEqual(spanned.before, ["pre"]);
  assert.deepEqual(spanned.after, ["end"]);
});

test("PDF hyphenation matches joined words at the original page, lines and UTF-8 byte range", (t) => {
  const { dir, store } = setupSearch(t);
  const prefix = "序章\n\f上文\n图示：";
  const split = "inter-\n  na-\n\ttional";
  const text = `${prefix}${split} trade\n结尾\n`;
  ingestPdf(store, dir, "trade", text);
  ingestScoped(store, dir, "literal", text);
  for (const pattern of ["international", "inter(?:national|state)"]) {
    const match = only(grep(store, pattern, { before: 1, after: 1, word: true }));
    assert.equal(match.line, 3);
    assert.equal(match.page, 2);
    assert.equal(match.start, Buffer.byteLength(prefix));
    assert.equal(Buffer.from(text).subarray(match.start, match.end).toString(), split);
    assert.deepEqual(match.before, ["上文"]);
    assert.deepEqual(match.after, ["结尾"]);
  }
  assert.deepEqual(lineNumbers(grep(store, "inter|na|tional", { path: "papers/trade.pdf" })), [3, 4, 5]);
  const raw = only(grep(store, "inter-", { path: "papers/trade.pdf", fixed: true }));
  assert.equal(Buffer.from(text).subarray(raw.start, raw.end).toString(), "inter-");
  const partial = only(grep(store, "interna", { fixed: true }));
  assert.equal(Buffer.from(text).subarray(partial.start, partial.end).toString(), "inter-\n  na");
  const suffix = only(grep(store, "national", { fixed: true }));
  assert.equal(suffix.line, 4);
  assert.equal(Buffer.from(text).subarray(suffix.start, suffix.end).toString(), "na-\n\ttional");
});

test("pages: a three-page PDF gives the page of each match", (t) => {
  const { dir, store } = setupSearch(t);
  ingestPdf(store, dir, "three", "page one marker\nmore\n\fpage two\nmarker again\n\fthird page\n\nmarker\n\f");
  const result = grep(store, "marker");
  const doc = result.documents[0] as GrepDocument;
  assert.equal(doc.paged, true);
  assert.deepEqual(
    doc.matches.map((m) => m.page),
    [1, 2, 3],
  );
  assert.deepEqual(
    doc.matches.map((m) => m.line),
    [1, 4, 7],
  );
  assert.equal(doc.lines, 3);
});

test("cutting: a long matching line is cut around the match within 240 bytes", (t) => {
  const { dir, store } = setupSearch(t);
  const bytes = (s: string) => Buffer.byteLength(s);
  const ascii = (before: number, after: number) => `${"alpha ".repeat(before)}NEEDLE${" beta".repeat(after)}`;
  const cjk = (before: number, after: number) => `${"字".repeat(before)}針の穴${"字".repeat(after)}`;
  const lines = [ascii(60, 60), ascii(80, 0), cjk(200, 200), cjk(300, 0)];
  const marks = ["NEEDLE", "NEEDLE", "針の穴", "針の穴"];
  ingestScoped(store, dir, "long", `${lines.join("\n")}\n`);
  const text = `${lines.join("\n")}\n`;
  const result = grep(store, "NEEDLE|針の穴");
  const matches = result.documents[0]?.matches as GrepMatch[];
  assert.equal(matches.length, 4);
  for (const [i, m] of matches.entries()) {
    assert.ok(bytes(m.text) <= 240, `line ${i + 1} is ${bytes(m.text)} bytes`);
    assert.ok(m.text.includes(marks[i] as string), `line ${i + 1} keeps the match`);
    assert.equal(Buffer.from(text).subarray(m.start, m.end).toString(), marks[i]);
  }
  const [mid, tail, cjkMid, cjkTail] = matches as [GrepMatch, GrepMatch, GrepMatch, GrepMatch];
  assert.ok(mid.text.startsWith("…") && mid.text.endsWith("…"));
  assert.ok(tail.text.startsWith("…") && !tail.text.endsWith("…"));
  assert.ok(cjkMid.text.startsWith("…") && cjkMid.text.endsWith("…"));
  assert.ok(cjkTail.text.startsWith("…") && !cjkTail.text.endsWith("…"));

  const short = setupSearch(t);
  ingestScoped(short.store, short.dir, "short", "  a   b\t\tNEEDLE   c  \n");
  assert.equal(only(grep(short.store, "NEEDLE")).text, "a b NEEDLE c");
});

test("visibility: deleted, other scope, higher tier, kind and path", (t) => {
  const { dir, store } = setupSearch(t);
  const gone = ingestScoped(store, dir, "gone", "token\n");
  ingestScoped(store, dir, "kept", "token\n");
  ingestScoped(store, dir, "agent", "token\n", { scope: "agent:a1" });
  ingestScoped(store, dir, "secret", "token\n", { tier: "personal" as Tier });
  ingestScoped(store, dir, "paper", "token\n", { docKind: "paper", folder: "papers" });
  ingestScoped(store, dir, "deep", "token\n", { folder: "notes/deep" });

  const before = grep(store, "token");
  assert.equal(before.searched, 4);
  deleteDoc(store, "user", gone.docId);
  const after = grep(store, "token");
  assert.equal(after.searched, 3);
  assert.deepEqual(
    after.documents.map((d) => d.source),
    ["notes/deep/deep.md", "notes/kept.md", "papers/paper.md"],
  );

  const withAgent = store.grep({ scopes: ["user", "agent:a1"], maxTier: "open", pattern: "token" });
  assert.equal(withAgent.searched, 4);
  assert.equal(withAgent.documents.length, 4);
  const personal = store.grep({ scopes: ["user"], maxTier: "personal", pattern: "token" });
  assert.equal(personal.searched, 4);
  assert.ok(personal.documents.some((d) => d.source === "notes/secret.md"));
  assert.ok(!after.documents.some((d) => d.source === "notes/secret.md"));

  const papers = grep(store, "token", { docKinds: ["paper"] });
  assert.equal(papers.searched, 1);
  assert.equal(papers.documents[0]?.source, "papers/paper.md");
  const notes = grep(store, "token", { path: "notes" });
  assert.equal(notes.searched, 2);
  const deep = grep(store, "token", { path: "notes/deep" });
  assert.equal(deep.searched, 1);
  const nothing = grep(store, "token", { path: "nowhere" });
  assert.equal(nothing.searched, 0);
  assert.deepEqual(nothing.documents, []);
});

test("path: a document's source selects that document, a folder selects what is under it", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "alpha", "token\n");
  ingestScoped(store, dir, "beta", "token\n");
  ingestScoped(store, dir, "deep", "token\n", { folder: "notes/a/b/c" });
  ingestScoped(store, dir, "far", "token\n", { folder: "other" });

  const one = grep(store, "token", { path: "notes/alpha.md" });
  assert.equal(one.searched, 1);
  assert.deepEqual(
    one.documents.map((d) => d.source),
    ["notes/alpha.md"],
  );
  assert.equal(grep(store, "token", { path: "~/notes/alpha.md" }).searched, 1);
  assert.equal(grep(store, "token", { path: "notes/alpha.md/" }).searched, 1);

  assert.equal(grep(store, "token", { path: "notes/alp" }).searched, 0);
  assert.equal(grep(store, "token", { path: "notes/alpha" }).searched, 0);
  assert.equal(grep(store, "token", { path: "notes/alpha.md/x" }).searched, 0);
  assert.deepEqual(grep(store, "token", { path: "note" }).documents, []);

  const folder = grep(store, "token", { path: "notes" });
  assert.equal(folder.searched, 3);
  assert.deepEqual(
    folder.documents.map((d) => d.source),
    ["notes/a/b/c/deep.md", "notes/alpha.md", "notes/beta.md"],
  );
  assert.equal(grep(store, "token", { path: "~/notes/" }).searched, 3);
  assert.equal(grep(store, "token", { path: "notes/a" }).searched, 1);
});

test("path: a paged document is selected by its source too", (t) => {
  const { dir, store } = setupSearch(t);
  ingestPdf(store, dir, "paper", "intro\nattention is\n\fall you need\n\f");
  ingestScoped(store, dir, "note", "attention\n");
  const result = grep(store, "attention", { path: "papers/paper.pdf" });
  assert.equal(result.searched, 1);
  assert.equal(result.documents[0]?.source, "papers/paper.pdf");
  assert.equal(result.documents[0]?.paged, true);
});

/** A made-up project's scope, its id of the form ids.ts checks. */
const PROJECT = "project:p_EBESExQVFhcYGRobHB0eHw";

test("at: a place selects the documents whose file here is at or under it, in every scope of the view", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "alpha", "token\n");
  ingestScoped(store, dir, "deep", "token\n", { folder: "notes/a/b" });
  ingestScoped(store, dir, "far", "token\n", { folder: "other" });
  ingestScoped(store, dir, "agent", "token\n", { scope: "agent:a1" });
  ingestScoped(store, dir, "plan", "token\n", { scope: PROJECT });
  const home = realpathSync(dir);
  const scopes = ["user", "agent:a1", PROJECT];
  const at = (place: string): string[] =>
    store
      .grep({ scopes, maxTier: "open", pattern: "token", at: place, homeDir: home })
      .documents.map((d) => `${d.scope}:${d.source}`)
      .sort();
  assert.deepEqual(
    at(home),
    [
      "agent:a1:notes/agent.md",
      `${PROJECT}:notes/plan.md`,
      "user:notes/a/b/deep.md",
      "user:notes/alpha.md",
      "user:other/far.md",
    ],
    "home holds every file",
  );
  assert.deepEqual(at(join(home, "notes")), [
    "agent:a1:notes/agent.md",
    "user:notes/a/b/deep.md",
    "user:notes/alpha.md",
  ]);
  assert.deepEqual(
    at(join(home, PROJECT.slice("project:".length))),
    [`${PROJECT}:notes/plan.md`],
    "a project's directory",
  );
  assert.deepEqual(
    at(join(home, PROJECT.slice("project:".length), "notes", "plan.md")),
    [`${PROJECT}:notes/plan.md`],
    "a project's file",
  );
  assert.deepEqual(at(join(home, "notes", "alpha.md")), ["user:notes/alpha.md"], "one file");
  assert.deepEqual(at(join(home, "notes", "alp")), [], "a prefix of a name is no place");
  assert.equal(
    store.grep({ scopes, maxTier: "open", pattern: "token", at: join(home, "nowhere"), homeDir: home }).searched,
    0,
  );

  const base = { scopes, maxTier: "open", pattern: "token" };
  for (const query of [
    { ...base, at: home },
    { ...base, homeDir: home },
    { ...base, at: home, homeDir: home, path: "notes" },
    { ...base, at: "notes", homeDir: home },
    { ...base, at: "", homeDir: home },
    { ...base, at: `${home}\0`, homeDir: home },
    { ...base, at: home, homeDir: "home" },
    { ...base, at: 5, homeDir: home },
  ])
    throwsStoreError(() => store.grep(query as never), "InvalidArgument");
});

test("arguments: folder is no longer a field, and an invalid path is InvalidArgument", (t) => {
  const { store } = setupSearch(t);
  const base = { scopes: ["user"], maxTier: "open", pattern: "x" };
  throwsStoreError(() => store.grep({ ...base, folder: "notes" } as never), "InvalidArgument");
  for (const path of ["", "~", "~/", "/", 5, null, ["notes"], {}]) {
    const error = throwsStoreError(() => store.grep({ ...base, path } as never), "InvalidArgument");
    assert.match(error.message, /^path must name/, `path ${JSON.stringify(path)}`);
  }
  assert.equal(grep(store, "x", { path: "notes" }).searched, 0);
});

test("unreadable text: a missing, corrupt or non-UTF-8 blob is counted and the rest is searched", (t) => {
  const { dir, home, store } = setupSearch(t);
  const missing = ingestScoped(store, dir, "missing", "needle one\n");
  const corrupt = ingestScoped(store, dir, "corrupt", "needle two\n");
  ingestScoped(store, dir, "fine", "needle three\n");
  ingestScoped(store, dir, "other", "no match\n");
  assert.equal(grep(store, "needle").lines, 3);

  rmSync(blobFile(home, textHashOf(home, missing.docId)));
  const first = grep(store, "needle");
  assert.equal(first.unreadable, 1);
  assert.equal(first.searched, 3);
  assert.deepEqual(
    first.documents.map((d) => d.source),
    ["notes/corrupt.md", "notes/fine.md"],
  );

  const path = blobFile(home, textHashOf(home, corrupt.docId));
  rmSync(path);
  writeFileSync(path, "needle but not the bytes that were hashed\n");
  const second = grep(store, "needle");
  assert.equal(second.unreadable, 2);
  assert.equal(second.searched, 2);
  assert.deepEqual(
    second.documents.map((d) => d.source),
    ["notes/fine.md"],
  );
  assert.equal(grep(store, "needle", { list: "documents" }).unreadable, 2);
  assert.equal(second.lines, 1);
  assert.equal(second.matched, 1);

  const doc = putDoc(store, "binary");
  craftVersion(store, doc, new Uint8Array([0x6e, 0xff, 0xfe, 0x0a]));
  const third = grep(store, "needle");
  assert.equal(third.unreadable, 3);
  assert.equal(third.lines, 1);
});

test("arguments: invalid queries throw InvalidArgument", (t) => {
  const { store } = setupSearch(t);
  const base = { scopes: ["user"], maxTier: "open", pattern: "x" };
  const bad: Record<string, unknown>[] = [
    { ...base, extra: 1 },
    { ...base, query: "x" },
    { scopes: ["user"], maxTier: "open" },
    { ...base, pattern: 5 },
    { ...base, pattern: ["x"] },
    { ...base, pattern: "" },
    { ...base, pattern: "   \t" },
    { ...base, pattern: "a\0b" },
    { ...base, pattern: "a".repeat(1025) },
    { ...base, pattern: "é".repeat(513) },
    { ...base, pattern: "a\ud800b" },
    { ...base, fixed: "yes" },
    { ...base, ignoreCase: 1 },
    { ...base, word: null },
    { ...base, limit: -1 },
    { ...base, limit: 1.5 },
    { ...base, limit: "3" },
    { ...base, list: "all" },
    { ...base, list: "document" },
    { ...base, list: "" },
    { ...base, list: 1 },
    { ...base, list: null },
    { ...base, list: ["lines"] },
    { ...base, perDocument: 0 },
    { ...base, before: -1 },
    { ...base, after: -1 },
    { ...base, after: 0.5 },
    { ...base, scopes: [] },
    { ...base, scopes: "user" },
    { ...base, maxTier: "top" },
    { ...base, docKinds: [] },
    { ...base, docKinds: ["memo"] },
  ];
  for (const query of bad) throwsStoreError(() => store.grep(query as never), "InvalidArgument", undefined);
  // The limits themselves are allowed.
  assert.equal(grep(store, "a".repeat(1024)).searched, 0);
  assert.equal(grep(store, "é".repeat(512)).searched, 0);
  grep(store, "x", { limit: 0, before: 0, after: 0 });
  grep(store, "x", { list: "lines" });
  grep(store, "x", { list: "documents", limit: 0 });
});

test("deadline: a spent budget stops the search between two documents, says so, and counts what was searched", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "a", "a heron\nplain\n");
  ingestScoped(store, dir, "b", "the heron flew\nanother heron\n");
  ingestScoped(store, dir, "c", "heron at last\n");
  const whole = grep(store, "heron");
  assert.equal(whole.stopped, undefined, "without deadlineMs the search never stops");
  assert.deepEqual([whole.searched, whole.matched, whole.lines], [3, 3, 4]);
  assert.equal(grep(store, "heron", { deadlineMs: 60_000 }).stopped, undefined, "a budget that is not spent");
  // A budget of 0 is spent from the start: the first document is searched whole, and the search stops before the next.
  for (const list of ["lines", "documents"] as const) {
    const first = grep(store, "heron", { deadlineMs: 0, list });
    assert.equal(first.stopped, true, list);
    assert.deepEqual([first.searched, first.matched, first.lines, first.unreadable], [1, 1, 1, 0], list);
    assert.deepEqual(
      first.documents.map((d) => [d.source, d.lines]),
      [["notes/a.md", 1]],
      list,
    );
  }
  // Nothing is left after the only document in view, so nothing stopped.
  const one = grep(store, "heron", { deadlineMs: 0, path: "notes/b.md" });
  assert.equal(one.stopped, undefined);
  assert.equal(one.lines, 2);
  for (const deadlineMs of [-1, 1.5, "10", null])
    throwsStoreError(() => grep(store, "heron", { deadlineMs } as never), "InvalidArgument");
});

test("arguments: a query that is not an object is refused as catalog refuses it", (t) => {
  const { store } = setupSearch(t);
  for (const query of [null, undefined, "x", 5, ["x"]]) {
    let expected: unknown;
    try {
      store.catalog(query as never);
    } catch (error) {
      expected = error;
    }
    assert.ok(expected instanceof Error, "catalog refuses it");
    const code = (expected as { code?: string }).code;
    assert.ok(code, "catalog's error has a code");
    throwsStoreError(() => store.grep(query as never), code as never);
  }
});

test("no index: grep answers without creating or touching index.db", (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "a", "needle\n");
  const path = indexPath(home);
  if (!existsSync(path)) {
    assert.equal(grep(store, "needle").lines, 1);
    assert.equal(existsSync(path), false, "grep did not create index.db");
  } else {
    const before = statSync(path);
    assert.equal(grep(store, "needle").lines, 1);
    const after = statSync(path);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
  }
});

test("a match's byte range reads the chunk that holds it", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const filler = (word: string) => Array.from({ length: 400 }, (_, i) => `${word} filler line ${i}`).join("\n");
  const text = `# Title\n\n${filler("before")}\n\nthe zebrafish line\n\n${filler("after")}\n`;
  const { docId } = ingestScoped(store, dir, "long", text);
  const match = only(grep(store, "zebrafish"));
  const read = store.readSection({
    scopes: ["user"],
    maxTier: "open",
    docId,
    start: match.start,
    end: match.end,
    wholeChunks: true,
  });
  assert.ok(read.text.includes("zebrafish"));
  assert.ok(read.start <= match.start && read.end >= match.end);
});
