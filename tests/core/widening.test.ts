// Edge cases of widened search hits and chunk reads with synthetic documents: blank stretches between chunks, the
// neighbour kept when the bound holds only one, blobs that disappear or cannot be read after the search, errors that
// must reach the caller, a stale index, character boundaries at the document edges, joins of three hits, touching and
// separate ranges, identical documents, PDF bookmarks, entries inside or partly inside an earlier hit's text, widened
// texts dropped by max_excerpt_bytes, and indexed chunk rows against chunk reads. No gateway is contacted except the
// fake one.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { Host } from "../../packages/core/src/host.ts";
import {
  finishLibrarySearch,
  type LibraryHit,
  type LibrarySearchQuery,
  type LibrarySearchResult,
  RERANK_FULL_HITS,
  startLibrarySearch,
} from "../../packages/core/src/rerank.ts";
import { type HitContext, type SearchQuery, WIDEN_MAX_BYTES } from "../../packages/core/src/search.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { blobFile, indexPath } from "./index-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import { ingestScoped, setupSearch, whileSyncBusy } from "./search-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";

/** A paragraph of one repeated word; two of them never fit in one 2000-byte chunk. */
const para = (word: string, bytes = 1350): string => `${word} `.repeat(Math.ceil(bytes / (word.length + 1))).trimEnd();

/** Nine paragraphs, one chunk each (chunk i holds the word chain<i+1 in words>). */
const CHAIN = `${["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"].map((w) => para(`chain${w}`)).join("\n\n")}\n`;

const offHost = (dir: string) => fakeHost({ homeDir: dir, env: { AGENT_WHISKER_RERANK: "off" } });
const judgedHost = (dir: string) =>
  fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: async (_url, { body }) => {
      const { questions } = JSON.parse(body);
      return Response.json({ answers: Object.fromEntries(Object.keys(questions).map((key) => [key, { noul: 0.9 }])) });
    },
  });

/** Run both library search phases with a user-scoped open view, as the CLI and MCP do. */
async function librarySearch(
  store: Pick<Store, "search">,
  query: Partial<LibrarySearchQuery>,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts">,
): Promise<Extract<LibrarySearchResult, { hits: unknown }>> {
  const full: LibrarySearchQuery = { scopes: ["user"], maxTier: "open", queries: ["absentword"], ...query };
  const result = await finishLibrarySearch(startLibrarySearch(store, full, host.env), host);
  assert.ok("hits" in result);
  return result;
}

/** The text-carrying context of a hit, asserting it has one. */
function carrierOf(hit: LibraryHit | undefined): Extract<HitContext, { text: string }> {
  const context = hit?.context;
  assert.ok(context !== undefined && "text" in context, `hit ${hit?.ordinal} carries widened text`);
  return context;
}

/** Text hash of a document's current version, read from state.db. */
function textHashOf(home: string, docId: string): string {
  const state = new DatabaseSync(join(home, "derived", "state.db"), { readOnly: true });
  try {
    const row = state.prepare("SELECT text_hash FROM versions WHERE doc_id = ? LIMIT 1").get(docId);
    return String(row?.text_hash);
  } finally {
    state.close();
  }
}

// A paragraph, a blank stretch as long as WIDEN_MAX_BYTES, then two paragraphs: the chunker drops most of the
// stretch, so the first chunk is far from the second, and no neighbour beyond the stretch fits the bound. Widening
// the second keeps within WIDEN_MAX_BYTES by leaving the far neighbour out, and a chunk read that cannot fit the far
// neighbour in max_bytes says it left it out.
test("a neighbour beyond a long blank stretch is left out, and a chunk read says so", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const doc = ingestScoped(
    store,
    dir,
    "gap",
    `${para("gapbefore")}\n\n${"\n".repeat(WIDEN_MAX_BYTES)}${para("gaptarget")}\n\n${para("gapafter")}\n`,
  );
  const result = await librarySearch(store, { queries: ["gaptarget"], widen: true }, offHost(dir));
  const [hit] = result.hits;
  assert.ok(hit !== undefined);
  const context = carrierOf(hit);
  assert.equal(context.by, "chunks");
  assert.deepEqual(context.chunks, [hit.ordinal, hit.ordinal + 1]);
  assert.equal(context.start, hit.start);
  assert.ok(context.end - context.start <= WIDEN_MAX_BYTES, `${context.end - context.start} bytes`);
  assert.ok(!context.text.includes("\n\n\n"), "no blank stretch in the widened text");

  const view = { scopes: ["user"], maxTier: "open" as const, docId: doc.docId };
  const read = store.readSection({ ...view, chunk: hit.ordinal, before: 1, after: 1, maxBytes: WIDEN_MAX_BYTES });
  assert.deepEqual(read.chunks, { first: 1, last: 2, count: 3, omitted: { before: 1, after: 0 } });
  assert.equal(read.more, false, "the returned chunks are whole");
  const wide = store.readSection({ ...view, chunk: hit.ordinal, before: 1, after: 1, maxBytes: 1 << 20 });
  assert.deepEqual(wide.chunks, { first: 0, last: 2, count: 3 }, "with room, the blank stretch comes along");
});

// A short paragraph, a blank stretch, the target, then a paragraph right after it: each neighbour fits the bound on
// its own but not both. The far neighbour would bring the stretch along, so widening keeps the adjacent one, which
// grows the span less; a chunk read under the same bound picks the same side and says which one it left out.
test("when only one neighbour fits the bound, the one that adds fewer bytes is kept", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const doc = ingestScoped(
    store,
    dir,
    "near",
    `${para("nearbefore", 600)}\n\n${"\n".repeat(3300)}${para("neartarget", 1800)}\n\n${para("nearafter", 1800)}\n`,
  );
  const view = { scopes: ["user"], maxTier: "open" as const, docId: doc.docId, maxBytes: 1 << 20 };
  const span = (first: number, last: number) => {
    const read = store.readSection({ ...view, chunk: first, after: last - first });
    return read.end - read.start;
  };
  assert.ok(span(0, 1) <= WIDEN_MAX_BYTES && span(1, 2) <= WIDEN_MAX_BYTES, "each neighbour fits alone");
  assert.ok(span(0, 2) > WIDEN_MAX_BYTES && span(1, 2) < span(0, 1), "not both; the later one is cheaper");
  const [hit] = (await librarySearch(store, { queries: ["neartarget"], widen: true }, offHost(dir))).hits;
  assert.equal(hit?.ordinal, 1);
  const context = carrierOf(hit);
  assert.deepEqual(context.chunks, [1, 2]);
  assert.deepEqual([context.start, context.end - context.start], [hit?.start, span(1, 2)]);
  assert.ok(!context.text.includes("\n\n\n"), "no blank stretch in the widened text");
  const read = store.readSection({ ...view, chunk: 1, before: 1, after: 1, maxBytes: WIDEN_MAX_BYTES });
  assert.deepEqual(read.chunks, { first: 1, last: 2, count: 3, omitted: { before: 1, after: 0 } });
});

/**
 * Give a blob new timestamps, so that widening reads the file again instead of reusing the copy the search cached
 * (the cache checks file identity and times). The bytes stay the same.
 */
function touchBlob(home: string, docId: string, seconds: number): void {
  const file = blobFile(home, textHashOf(home, docId));
  utimesSync(file, seconds, seconds);
}

// Widening is an addition to text already read: a blob removed between the search and the widening, or a system
// error while widening reads a blob, leaves the hit unwidened instead of failing the search. The system error comes
// from a real failed read of a path that does not exist, made inside the blob-read observer: every platform reports
// it the same way, while file modes cannot make a file unreadable on Windows or for root.
test("a blob that disappears or cannot be read after the search leaves its hit unwidened", async (t: TestContext) => {
  const { dir, home, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "chain", CHAIN);
  const host = offHost(dir);
  const query = { scopes: ["user"], maxTier: "open" as const, queries: ["chaintwo"], widen: true };
  const io = observersFor(t).host.storeIO;
  const unreadable = startLibrarySearch(store, query, host.env);
  // The search caught up the projection, so the version row is there to name the text blob.
  touchBlob(home, doc.docId, 1);
  let failed: unknown;
  io.onBlobRead = () => {
    try {
      readFileSync(join(dir, "absent", "blob"));
    } catch (error) {
      failed = error;
      throw error;
    }
  };
  try {
    const result = await finishLibrarySearch(unreadable, host);
    assert.ok("hits" in result);
    assert.equal((failed as NodeJS.ErrnoException | undefined)?.syscall, "open", "widening read a blob");
    assert.equal(result.hits[0]?.context, undefined, "a system error leaves the hit unwidened");
    assert.match(result.hits[0]?.text ?? "", /chaintwo/);
  } finally {
    io.onBlobRead = () => {};
  }
  const missing = startLibrarySearch(store, query, host.env);
  rmSync(blobFile(home, textHashOf(home, doc.docId)));
  const result = await finishLibrarySearch(missing, host);
  assert.ok("hits" in result);
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.context, undefined, "a missing blob leaves the hit unwidened");
});

// Only unusable blobs and system errors leave a hit unwidened. Node's argument and assertion errors carry a string
// code too, but they mean a bug in the widening path or a failed assertion in an observer, so they reach the caller.
test("a programming error during widening rejects the search", async (t: TestContext) => {
  const { dir, home, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "chain", CHAIN);
  const host = offHost(dir);
  const query = { scopes: ["user"], maxTier: "open" as const, queries: ["chaintwo"], widen: true };
  const io = observersFor(t).host.storeIO;
  const faults: [string, () => unknown][] = [
    ["ERR_ASSERTION", () => assert.fail("an observer's assertion failed")],
    ["ERR_INVALID_ARG_TYPE", () => join(42 as never)],
    ["ERR_OUT_OF_RANGE", () => Buffer.alloc(-1)],
  ];
  for (const [round, [code, fault]] of faults.entries()) {
    const pending = startLibrarySearch(store, query, host.env);
    touchBlob(home, doc.docId, round + 1);
    let thrown: unknown;
    io.onBlobRead = () => {
      try {
        fault();
      } catch (error) {
        thrown = error;
        throw error;
      }
    };
    try {
      await assert.rejects(finishLibrarySearch(pending, host), (error) => {
        assert.equal(error, thrown, "the observer's own error reaches the caller");
        assert.equal((error as NodeJS.ErrnoException).code, code);
        return true;
      });
    } finally {
      io.onBlobRead = () => {};
    }
  }
  const result = await librarySearch(store, { queries: ["chaintwo"], widen: true }, host);
  assert.deepEqual(carrierOf(result.hits[0]).chunks, [0, 2], "the same search widens once nothing fails");
});

// The index may be behind the store; hits it still returns widen from their own pinned blobs.
test("hits widen while the index is stale", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "chain", CHAIN);
  store.syncIndex();
  const result = await whileSyncBusy(t, () => {
    ingestScoped(store, dir, "later", `${para("laterword")}\n`);
    return librarySearch(store, { queries: ["chaintwo"], widen: true }, offHost(dir));
  });
  assert.equal(result.stale, true);
  assert.deepEqual(carrierOf(result.hits[0]).chunks, [0, 2]);
});

// Byte reads that split a character at the very start or end of the text widen to that character.
test("byte reads that split the first or last character widen to it", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "edge", "😀 middle words é");
  const view = { scopes: ["user"], maxTier: "open" as const, docId: doc.docId };
  const length = store.readSection(view).bytes;
  const read = (range: object) => {
    const result = store.readSection({ ...view, ...range });
    return [result.start, result.end, result.text, result.more];
  };
  assert.deepEqual(read({ start: 1, end: 1 }), [0, 4, "😀", false]);
  assert.deepEqual(read({ start: 0, end: 1 }), [0, 4, "😀", false]);
  assert.deepEqual(read({ end: 3 }), [0, 4, "😀", false]);
  assert.deepEqual(read({ start: length - 1, end: length - 1 }), [length - 2, length, "é", false]);
  assert.deepEqual(read({ start: length - 1 }), [length - 2, length, "é", false]);
  assert.deepEqual(read({ start: 2, end: length - 1 }), [0, length, "😀 middle words é", false]);
  assert.deepEqual(read({ start: 1, maxBytes: 4 }), [0, 4, "😀", true]);
  throwsStoreError(() => store.readSection({ ...view, start: length + 1 }), "NotACharBoundary");
});

// Joining: a third hit whose range touches both earlier ranges bridges them into one; ranges that only share an
// endpoint join too; ranges of the same document with a chunk between them stay apart. A joined range can exceed
// WIDEN_MAX_BYTES but never the sum of the ranges it joins.
test("widened ranges join when they overlap or touch and stay apart otherwise", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "chain", CHAIN);
  const host = offHost(dir);
  const alone = async (query: string) =>
    carrierOf((await librarySearch(store, { queries: [query], widen: true }, host)).hits[0]);
  const parts = await Promise.all(["chaintwo", "chainsix", "chainfour"].map(alone));

  // chaintwo (3/61) and chainsix (2/61) are apart; chainfour (1/61) touches both and bridges them.
  const queries = ["chaintwo", "chaintwo", "chaintwo", "chainsix", "chainsix", "chainfour"];
  const bridged = await librarySearch(store, { queries, widen: true }, host);
  assert.deepEqual(
    bridged.hits.map((hit) => hit.ordinal),
    [1, 5, 3],
  );
  const joined = carrierOf(bridged.hits[0]);
  assert.deepEqual(joined.chunks, [0, 6]);
  assert.deepEqual(bridged.hits[1]?.context, { by: "chunks", in: 0 });
  assert.deepEqual(bridged.hits[2]?.context, { by: "chunks", in: 0 });
  const sum = parts.reduce((total, part) => total + (part.end - part.start), 0);
  assert.ok(joined.end - joined.start > WIDEN_MAX_BYTES && joined.end - joined.start <= sum);

  // Chunks 1 and 4: neighbours 0-2 and 3-5 share an endpoint, so they join.
  const touching = await librarySearch(store, { queries: ["chaintwo", "chainfive"], widen: true }, host);
  assert.deepEqual(carrierOf(touching.hits[0]).chunks, [0, 5]);
  assert.deepEqual(touching.hits[1]?.context, { by: "chunks", in: 0 });
  // Chunks 1 and 5: neighbours 0-2 and 4-6 leave chunk 3 between them, so each carries its own text.
  const apart = await librarySearch(store, { queries: ["chaintwo", "chainsix"], widen: true }, host);
  assert.deepEqual(
    apart.hits.map((hit) => carrierOf(hit).chunks),
    [
      [0, 2],
      [4, 6],
    ],
  );
});

// Two documents with the same text: the copy is listed in also and never joined with the original's ranges.
test("identical documents widen the hit that is kept and list the copy", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const first = ingestScoped(store, dir, "first", CHAIN);
  const second = ingestScoped(store, dir, "second", CHAIN);
  const result = await librarySearch(store, { queries: ["chaintwo", "chainfive"], widen: true }, offHost(dir));
  assert.equal(result.hits.length, 2);
  const kept = result.hits[0]?.docId;
  assert.ok(kept === first.docId || kept === second.docId);
  for (const hit of result.hits) {
    assert.equal(hit.docId, kept);
    assert.deepEqual(
      hit.also?.map((copy) => copy.docId),
      [kept === first.docId ? second.docId : first.docId],
    );
  }
  assert.deepEqual(carrierOf(result.hits[0]).chunks, [0, 5]);
  assert.deepEqual(result.hits[1]?.context, { by: "chunks", in: 0 });
});

// A hit after the leading three, or a reranked location, whose matched range lies inside a leading hit's widened text
// points to that hit; core keeps its own text. A hit whose widened range would equal its own range has no context.
test("later hits and locations inside a widened text point to it, and a range that did not grow has no context", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "chain", CHAIN);
  ingestScoped(store, dir, "solo", `${para("soloword", 600)}\n`);
  // chaintwo (3/61) leads, chainsix and chaineight (2/61) follow and join, chainthree (1/61) comes fourth and lies
  // inside chaintwo's widened range.
  const queries = [
    "chaintwo",
    "chaintwo",
    "chaintwo",
    "chainsix",
    "chainsix",
    "chaineight",
    "chaineight",
    "chainthree",
  ];
  const off = await librarySearch(store, { queries, widen: true }, offHost(dir));
  assert.deepEqual(
    off.hits.map((hit) => hit.ordinal),
    [1, 5, 7, 2],
  );
  assert.deepEqual(off.hits[2]?.context, { by: "chunks", in: 1 });
  assert.deepEqual(off.hits[3]?.context, { in: 0 }, "the fourth hit lies inside the first hit's text");
  assert.match(off.hits[3]?.text ?? "", /^chainthree/, "core keeps the chunk's own text");
  const plain = await librarySearch(store, { queries }, offHost(dir));
  assert.deepEqual(
    off.hits.map((hit) => [hit.ordinal, hit.start, hit.end, hit.text]),
    plain.hits.map((hit) => [hit.ordinal, hit.start, hit.end, hit.text]),
  );

  const ranked = await librarySearch(store, { queries, widen: true }, judgedHost(dir));
  assert.equal(ranked.hits.length, RERANK_FULL_HITS);
  assert.deepEqual(
    ranked.more?.map((item) => [item.ordinal, item.context]),
    [[2, { in: 0 }]],
  );

  const solo = await librarySearch(store, { queries: ["soloword"], widen: true }, offHost(dir));
  assert.equal(solo.hits.length, 1);
  assert.equal(solo.hits[0]?.context, undefined, "a one-chunk document has nothing to widen to");
});

// A later entry that only partly overlaps a widened text keeps its own text: here a PDF chunk that starts on page 1
// and runs onto page 2, after a leading hit widened to page 1 alone. Pointing it at that text would lose its page-2
// part.
test("a later hit or location only partly inside a widened text does not point to it", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "chain", CHAIN);
  // Chunk 0 fills most of page 1; chunk 1 is one paragraph crossing the form feed; chunk 2 fills page 2.
  const text = `${para("partpage", 1500)}\n\n${para("partspan", 300)}\n\f${para("partnext", 300)}\n\n${para("parttail", 1500)}\n\f`;
  const path = join(dir, "papers", "straddle.pdf");
  mkdirSync(join(dir, "papers"), { recursive: true });
  writeFileSync(path, "%PDF-fake straddle");
  const run = asPoppler((command) =>
    command === "pdftotext" ? { code: 0, stdout: text, stderr: "" } : { code: 127, stdout: "", stderr: "" },
  );
  const pdf = store.ingestFile({ scope: "user", tier: "open", path, entry: "test" }, { run, homeDir: dir });
  // partpage (3/61) leads, chainfive and chainseven (2/61) follow in another document, partspan (1/61) comes fourth.
  const queries = [
    "partpage",
    "partpage",
    "partpage",
    "chainfive",
    "chainfive",
    "chainseven",
    "chainseven",
    "partspan",
  ];
  const off = await librarySearch(store, { queries, widen: true }, offHost(dir));
  const [first, , , fourth] = off.hits;
  assert.ok(first !== undefined && fourth !== undefined);
  assert.deepEqual([first.docId, first.ordinal, fourth.docId, fourth.ordinal], [pdf.docId, 0, pdf.docId, 1]);
  assert.deepEqual(fourth.pages, [1, 2]);
  const page = carrierOf(first);
  assert.deepEqual([page.by, page.pages], ["page", [1, 1]]);
  assert.ok(page.start < fourth.end && fourth.start < page.end && page.end < fourth.end, "the fourth hit overlaps");
  assert.equal(fourth.context, undefined, "partial overlap is left alone");
  const ranked = await librarySearch(store, { queries, widen: true }, judgedHost(dir));
  assert.deepEqual(
    ranked.more?.map((item) => [item.docId, item.ordinal, item.context]),
    [[pdf.docId, 1, undefined]],
  );
});

// Under max_excerpt_bytes a widened text longer than the cap is not used. Nothing may then point to it: neither a
// hit joined into it nor a later hit or location inside its range, which would otherwise be left without text in MCP.
test("entries never point to a widened text that max_excerpt_bytes dropped", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "chain", CHAIN);
  // As above: chaintwo leads, chainsix and chaineight join, chainthree comes fourth inside chaintwo's range.
  const queries = [
    "chaintwo",
    "chaintwo",
    "chaintwo",
    "chainsix",
    "chainsix",
    "chaineight",
    "chaineight",
    "chainthree",
  ];
  const cap = 2000;
  const roomy = await librarySearch(store, { queries, widen: true }, offHost(dir));
  assert.ok(roomy.hits[0]?.text !== undefined && Buffer.byteLength(roomy.hits[0].text) <= cap, "chunks fit the cap");
  assert.ok(
    Buffer.byteLength(carrierOf(roomy.hits[0]).text) > cap && Buffer.byteLength(carrierOf(roomy.hits[1]).text) > cap,
  );
  assert.deepEqual(
    roomy.hits.map((hit) => hit.context && ("in" in hit.context ? hit.context.in : "text")),
    ["text", "text", 1, 0],
  );
  const capped = await librarySearch(store, { queries, widen: true, maxExcerptBytes: cap }, offHost(dir));
  assert.deepEqual(
    capped.hits.map((hit) => [hit.ordinal, hit.context]),
    [
      [1, undefined],
      [5, undefined],
      [7, undefined],
      [2, undefined],
    ],
  );
  assert.deepEqual(
    capped.hits.map((hit) => hit.text),
    roomy.hits.map((hit) => hit.text),
  );
  const ranked = await librarySearch(store, { queries, widen: true, maxExcerptBytes: cap }, judgedHost(dir));
  assert.deepEqual(
    ranked.more?.map((item) => [item.ordinal, item.context]),
    [[2, undefined]],
  );
});

// Widening reads the pinned blobs of the hit objects storeSearch returned. A store wrapper that hands back copies
// gets its hits back unwidened rather than wrong; this pins that behaviour so a change to it is deliberate.
test("hits copied by a store wrapper come back unwidened", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "chain", CHAIN);
  const copying = {
    search: (query: SearchQuery) => {
      const result = store.search(query);
      return { ...result, hits: result.hits.map((hit) => ({ ...hit })) };
    },
  };
  const result = await librarySearch(copying, { queries: ["chaintwo"], widen: true }, offHost(dir));
  assert.match(result.hits[0]?.text ?? "", /chaintwo/);
  assert.equal(result.hits[0]?.context, undefined);
  const direct = await librarySearch(store, { queries: ["chaintwo"], widen: true }, offHost(dir));
  assert.ok(direct.hits[0]?.context !== undefined);
});

// A PDF with bookmarks: hits carry the section of their bookmark and widen to their page.
test("hits of a PDF with bookmarks name their section and widen to their page", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  // Page 2 holds two chunks, so widening the first one to its page adds the second.
  const pages = [
    `Introduction\n\n${para("pdfintro", 1200)}\n`,
    `Methods\n\n${para("pdfmethods", 1200)}\n\n${para("pdfresults", 1200)}\n`,
  ];
  const text = `${pages.join("\f")}\f`;
  const outlines = [
    { title: "Introduction", destpageposfrom1: 1, kids: [] },
    { title: "Methods", destpageposfrom1: 2, kids: [] },
  ];
  const path = join(dir, "papers", "marked.pdf");
  mkdirSync(join(dir, "papers"), { recursive: true });
  writeFileSync(path, "%PDF-fake marked");
  const run = asPoppler((command) =>
    command === "pdftotext"
      ? { code: 0, stdout: text, stderr: "" }
      : { code: 0, stdout: JSON.stringify({ version: 2, outlines }), stderr: "" },
  );
  store.ingestFile({ scope: "user", tier: "open", path, entry: "test" }, { run, homeDir: dir });
  const result = await librarySearch(store, { queries: ["pdfmethods"], widen: true }, offHost(dir));
  const [hit] = result.hits;
  assert.ok(hit !== undefined);
  assert.equal(hit.section, 1);
  assert.deepEqual(hit.headings, ["Methods"]);
  assert.deepEqual(hit.pages, [2, 2]);
  const context = carrierOf(hit);
  assert.equal(context.by, "page");
  assert.deepEqual(context.pages, [2, 2]);
  assert.ok(context.text.startsWith("Methods") && context.text.includes("pdfresults"));
});

// Every chunk row the indexer wrote equals what a chunk read recomputes from the blobs, for one long line of
// three-byte characters, lines of four-byte characters, nested headings and blank stretches.
test("indexed chunk rows equal chunk reads line by line", (t: TestContext) => {
  const { dir, home, store } = setupSearch(t);
  const cjk = "汉字测试文本".repeat(900);
  const emoji = "😀word ".repeat(1500);
  const docs = [
    ingestScoped(store, dir, "longcjk", `# 长行\n\n${cjk}\n\n## 第二节\n\n${cjk}尾巴\n`),
    ingestScoped(store, dir, "emoji", `${emoji}\n${emoji}\n\n# Late heading\n${para("lateword", 5000)}\n`),
    ingestScoped(
      store,
      dir,
      "nested",
      `intro ${para("introword", 2500)}\n# A\n## B\n### C\n\n${para("deepword", 4100)}\n\n\n\n# D\n${"line of text\n".repeat(400)}`,
    ),
    ingestScoped(store, dir, "blank", `${para("blankbefore")}\n\n${"\n".repeat(9000)}${para("blanktarget")}\n`),
  ];
  store.syncIndex();
  const db = new DatabaseSync(indexPath(home), { readOnly: true });
  let rows = 0;
  try {
    for (const doc of docs) {
      const indexed = db
        .prepare("SELECT ordinal, start_byte, end_byte, section FROM chunks WHERE doc_id = ? ORDER BY ordinal")
        .all(doc.docId);
      assert.ok(indexed.length > 1, doc.docId);
      const view = { scopes: ["user"], maxTier: "open" as const, docId: doc.docId, maxBytes: 1 << 24 };
      for (const row of indexed) {
        const read = store.readSection({ ...view, chunk: Number(row.ordinal) });
        assert.deepEqual(
          [read.start, read.end, read.chunks?.count],
          [Number(row.start_byte), Number(row.end_byte), indexed.length],
          `${doc.docId} chunk ${row.ordinal}`,
        );
        rows++;
      }
      throwsStoreError(() => store.readSection({ ...view, chunk: indexed.length }), "InvalidArgument");
    }
  } finally {
    db.close();
  }
  t.diagnostic(`${rows} indexed chunk rows compared`);
});
