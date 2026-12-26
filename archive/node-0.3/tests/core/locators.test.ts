// Tests hit locators, chunk reads, split-character byte reads and widened top hits with synthetic documents.
// Expected chunk boundaries come from chunkDocument over the stored text and outline, the definition the indexer
// also uses; expected pages are counted by hand from form feeds. No gateway is contacted except the fake one.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { type Chunk, chunkDocument } from "../../packages/core/src/chunk.ts";
import type { Host } from "../../packages/core/src/host.ts";
import {
  finishLibrarySearch,
  type LibraryHit,
  type LibrarySearchQuery,
  type LibrarySearchResult,
  startLibrarySearch,
} from "../../packages/core/src/rerank.ts";
import { WIDEN_MAX_BYTES } from "../../packages/core/src/search.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";

/** A paragraph of one repeated word; two of them never fit in one 2000-byte chunk. */
const para = (word: string, bytes = 1200): string => `${word} `.repeat(Math.ceil(bytes / (word.length + 1))).trimEnd();

/** Markdown with three sections; "Alpha" holds three single-paragraph chunks, the others one or two. */
const GUIDE = [
  "# Field guide",
  "Opening words about the café guide.",
  "## Alpha",
  para("alphaone", 1350),
  para("alphatwo", 1350),
  para("alphathree", 1350),
  "## Beta",
  para("betaone", 1350),
  para("betatwo", 1350),
  "",
].join("\n\n");

/**
 * PDF text: page 1 holds two small paragraphs (one page well under the bound), page 2 five large ones (over the
 * bound), page 3 two small ones queried together to test merging.
 */
const PDF_PAGES = [
  [para("smallpage"), para("smallnext")],
  [para("bigone", 1500), para("bigtwo", 1500), para("bigpage", 1500), para("bigfour", 1500), para("bigfive", 1500)],
  [para("mergeone"), para("mergetwo")],
];
const PDF_TEXT = `${PDF_PAGES.map((paragraphs) => `${paragraphs.join("\n\n")}\n\n`).join("\f")}\f`;

/** Ingest synthetic PDF text through a fake pdftotext; no qpdf means the outline has no sections. */
function ingestPdf(store: Store, dir: string, name: string, text: string) {
  const path = join(dir, "papers", `${name}.pdf`);
  mkdirSync(join(dir, "papers"), { recursive: true });
  writeFileSync(path, `%PDF-fake ${name}`);
  const run = asPoppler((command) =>
    command === "pdftotext" ? { code: 0, stdout: text, stderr: "" } : { code: 127, stdout: "", stderr: "" },
  );
  return store.ingestFile({ scope: "user", tier: "open", path, entry: "test" }, { run, homeDir: dir });
}

/** Stored text bytes and chunk list of a document's current (or given) version. */
function chunksOf(store: Store, docId: string, version?: string): { bytes: Buffer; chunks: Chunk[] } {
  const view = { scopes: ["user"], maxTier: "open" as const, docId, maxBytes: 1 << 24 };
  const read = store.readSection({ ...view, outline: true, start: 0, ...(version === undefined ? {} : { version }) });
  assert.ok(read.outline !== undefined);
  const bytes = Buffer.from(read.text);
  return { bytes, chunks: chunkDocument(bytes, read.outline) };
}

/** Physical page of a byte offset: one plus the form feeds before it. */
function pageOfByte(bytes: Buffer, offset: number): number {
  return bytes.subarray(0, offset).filter((byte) => byte === 0x0c).length + 1;
}

/** A fake host with reranking switched off. */
const offHost = (dir: string) => fakeHost({ homeDir: dir, env: { AGENT_WHISKER_RERANK: "off" } });

/** A fake host whose gateway scores every passage 0.9. */
const judgedHost = (dir: string) => fakeHost({ homeDir: dir, env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });

/** Run both library search phases with a user-scoped open view, as the CLI and MCP do. */
async function librarySearch(
  store: Store,
  query: Partial<LibrarySearchQuery>,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts">,
): Promise<Extract<LibrarySearchResult, { hits: unknown }>> {
  const full: LibrarySearchQuery = { scopes: ["user"], maxTier: "open", queries: ["absentword"], ...query };
  const result = await finishLibrarySearch(startLibrarySearch(store, full, host.env), host);
  assert.ok("hits" in result);
  return result;
}

/** Order and membership of hits: document, chunk and matched range. */
const identities = (hits: readonly { docId: string; ordinal: number; start: number; end: number }[]) =>
  hits.map((hit) => [hit.docId, hit.ordinal, hit.start, hit.end]);

// Every passage hit, reranked location and document entry names its chunk ordinal and outline section; ordinal and
// range agree with chunkDocument and the section with the outline (its title ends the heading path).
test("hits name the chunk ordinal and outline section the chunker and outline give", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const { chunks } = chunksOf(store, guide.docId);
  const outline = store.readSection({ scopes: ["user"], maxTier: "open", docId: guide.docId, outline: true }).outline;
  assert.ok(outline !== undefined);
  assert.deepEqual(
    outline.sections.map((section) => section.title),
    ["Field guide", "Alpha", "Beta"],
  );
  const queries = ["opening", "alphaone", "alphatwo", "alphathree", "betaone", "betatwo"];
  const { hits } = store.search({ scopes: ["user"], maxTier: "open", queries, limit: 50 });
  assert.equal(hits.length, chunks.length, "every chunk is a hit once");
  for (const hit of hits) {
    const chunk = chunks[hit.ordinal];
    assert.deepEqual([hit.start, hit.end, hit.section], [chunk?.start, chunk?.end, chunk?.section]);
    assert.equal(hit.headings.at(-1), outline.sections[hit.section]?.title);
  }
  assert.deepEqual(
    hits.map((hit) => [hit.ordinal, hit.section]).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
    [
      [0, 0],
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 2],
      [5, 2],
    ],
  );

  const ranked = await librarySearch(store, { queries }, judgedHost(dir));
  assert.equal(ranked.hits.length, 3);
  assert.equal(ranked.more?.length, 3);
  for (const item of [...ranked.hits, ...(ranked.more ?? [])]) {
    const chunk = chunks[item.ordinal];
    assert.deepEqual([item.start, item.end, item.section], [chunk?.start, chunk?.end, chunk?.section]);
  }
  const grouped = await finishLibrarySearch(
    startLibrarySearch(store, { scopes: ["user"], maxTier: "open", queries, group: "document" }, {}),
    offHost(dir),
  );
  assert.ok("documents" in grouped);
  const [document] = grouped.documents;
  assert.ok(document !== undefined);
  assert.deepEqual(
    [document.start, document.end, document.section],
    [chunks[document.ordinal]?.start, chunks[document.ordinal]?.end, chunks[document.ordinal]?.section],
  );
});

// Chunk reads cut exactly on chunk boundaries, clip the window at both ends, report the ordinals returned and the
// count, keep whole neighbours when max_bytes is small, and read a pinned older version after the document changed.
test("readSection reads a chunk with its neighbours on chunk boundaries", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const { bytes, chunks } = chunksOf(store, guide.docId);
  const count = chunks.length;
  assert.equal(count, 6);
  const view = { scopes: ["user"], maxTier: "open" as const, docId: guide.docId };
  const read = (extra: object) => store.readSection({ ...view, ...extra });
  const span = (first: number, last: number) => {
    const start = chunks[first]?.start ?? -1;
    const end = chunks[last]?.end ?? -1;
    return { start, end, text: bytes.subarray(start, end).toString("utf8") };
  };

  const first = read({ chunk: 0, before: 2 });
  assert.deepEqual(first.chunks, { first: 0, last: 0, count });
  assert.deepEqual({ start: first.start, end: first.end, text: first.text }, span(0, 0));
  assert.equal(first.more, false);
  assert.equal("pages" in first, false, "a Markdown document has no pages");
  const last = read({ chunk: count - 1, after: 3 });
  assert.deepEqual(last.chunks, { first: count - 1, last: count - 1, count });
  assert.deepEqual({ start: last.start, end: last.end, text: last.text }, span(count - 1, count - 1));
  const around = read({ chunk: 2, before: 1, after: 1 });
  assert.deepEqual(around.chunks, { first: 1, last: 3, count });
  assert.deepEqual({ start: around.start, end: around.end, text: around.text }, span(1, 3));
  assert.equal(around.version, guide.version);
  const everything = read({ chunk: 3, before: 1_000_000, after: 1_000_000, maxBytes: bytes.byteLength });
  assert.deepEqual(everything.chunks, { first: 0, last: count - 1, count });

  // A budget that holds the hit chunk and one neighbour but not both keeps the neighbour that adds fewer bytes (here
  // the later one: the earlier one also holds the section heading), stays on chunk bounds, and says which requested
  // chunk it left out. Neighbours of equal size keep the earlier one.
  const sizeOf = (i: number) => (chunks[i]?.end ?? 0) - (chunks[i]?.start ?? 0);
  assert.ok(sizeOf(3) < sizeOf(1));
  const tight = read({ chunk: 2, before: 1, after: 1, maxBytes: sizeOf(1) + sizeOf(2) + 4 });
  assert.deepEqual(tight.chunks, { first: 2, last: 3, count, omitted: { before: 1, after: 0 } });
  assert.deepEqual({ start: tight.start, end: tight.end, text: tight.text }, span(2, 3));
  assert.equal(tight.more, false);
  const even = ingestScoped(
    store,
    dir,
    "even",
    `${["evena", "evenb", "evenc", "evend"].map((w) => para(w)).join("\n\n")}\n`,
  );
  const tie = store.readSection({ ...view, docId: even.docId, chunk: 1, before: 1, after: 1, maxBytes: 3000 });
  assert.deepEqual(tie.chunks, { first: 0, last: 1, count: 4, omitted: { before: 0, after: 1 } });
  const cut = read({ chunk: 2, after: 1, maxBytes: 100 });
  assert.deepEqual(cut.chunks, { first: 2, last: 2, count, omitted: { before: 0, after: 1 } });
  assert.equal(cut.more, true);
  assert.equal(cut.start, chunks[2]?.start);
  assert.equal(cut.end, (chunks[2]?.start ?? 0) + 100);

  for (const bad of [
    { chunk: count },
    { chunk: -1 },
    { chunk: 1.5 },
    { chunk: 0, before: -1 },
    { page: 1, chunk: -1 },
  ]) {
    throwsStoreError(() => read(bad), "InvalidArgument");
  }
  throwsStoreError(() => read({ chunk: count }), "InvalidArgument", { chunk: count, chunks: count });
  // Beside chunk, a page or section is ignored; a byte range comes first and chunk is ignored.
  for (const [other, ignored] of [
    [{ section: 0 }, ["section"]],
    [{ page: 1 }, ["page"]],
    [{ start: 0 }, ["chunk"]],
    [{ end: 10 }, ["chunk"]],
  ] as const) {
    assert.deepEqual(read({ chunk: 0, ...other }).ignored, ignored);
  }

  // A pinned version keeps its own chunks after the document changes; the current version has others.
  const changed = ingestScoped(store, dir, "guide", "# Field guide\n\nA rewritten guide.\n");
  assert.notEqual(changed.version, guide.version);
  const pinned = read({ chunk: 2, version: guide.version });
  assert.equal(pinned.text, span(2, 2).text);
  assert.deepEqual(pinned.chunks, { first: 2, last: 2, count });
  assert.deepEqual(read({ chunk: 0 }).chunks, { first: 0, last: 0, count: 1 });
  throwsStoreError(() => read({ chunk: 2 }), "InvalidArgument", { chunk: 2, chunks: 1 });
});

// Chunk reads of a PDF report the pages they cover; the chunk boundaries do not depend on the index.
test("a chunk read of a PDF reports its pages and needs no index", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const pdf = ingestPdf(store, dir, "atlas", PDF_TEXT);
  const { bytes, chunks } = chunksOf(store, pdf.docId);
  const big = chunks.findIndex((chunk) => bytes.subarray(chunk.start, chunk.end).includes("bigpage"));
  const read = store.readSection({ scopes: ["user"], maxTier: "open", docId: pdf.docId, chunk: big, after: 1 });
  assert.deepEqual(read.chunks, { first: big, last: big + 1, count: chunks.length });
  assert.deepEqual(read.pages, [2, 2]);
  assert.equal(read.text, bytes.subarray(chunks[big]?.start, chunks[big + 1]?.end).toString("utf8"));
});

// A byte range starting or ending inside a multi-byte character widens to the whole character and reports the range
// it returned; offsets outside the text still fail.
test("a byte range that splits a character widens to the enclosing characters", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const { bytes } = chunksOf(store, guide.docId);
  const e = bytes.indexOf(Buffer.from("é"));
  assert.ok(e > 0 && Buffer.from("é").byteLength === 2);
  const view = { scopes: ["user"], maxTier: "open" as const, docId: guide.docId };
  const read = (start?: number, end?: number) =>
    store.readSection({
      ...view,
      ...(start === undefined ? {} : { start }),
      ...(end === undefined ? {} : { end }),
    });
  const inside = read(e + 1, e + 1);
  assert.deepEqual([inside.start, inside.end, inside.text], [e, e + 2, "é"]);
  const fromInside = read(e + 1, e + 8);
  assert.deepEqual([fromInside.start, fromInside.end, fromInside.text], [e, e + 8, "é guide"]);
  const toInside = read(e - 3, e + 1);
  assert.deepEqual([toInside.start, toInside.end, toInside.text], [e - 3, e + 2, "caf" + "é"]);
  for (const [start, end] of [
    [-1, 4],
    [0, bytes.byteLength + 1],
    [e + 1, e - 2],
  ] as const) {
    throwsStoreError(() => read(start, end), "NotACharBoundary");
  }
});

// Widening: a PDF hit whose page fits the bound becomes its page; a hit on a page over the bound and a Markdown hit
// get one chunk on each side; two widened hits of one document that overlap merge into the first, the second pointing
// at it; order and membership match the unwidened search, and the fourth hit keeps its chunk text.
test("the first three hits widen to their page or neighbouring chunks and overlapping ones merge", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const pdf = ingestPdf(store, dir, "atlas", PDF_TEXT);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const ofPdf = chunksOf(store, pdf.docId);
  const ofGuide = chunksOf(store, guide.docId);
  const pageBytes = PDF_PAGES.map((paragraphs) => Buffer.byteLength(`${paragraphs.join("\n\n")}\n\n`));
  assert.ok(pageBytes[0] !== undefined && pageBytes[0] <= WIDEN_MAX_BYTES, "page 1 fits the bound");
  assert.ok(pageBytes[1] !== undefined && pageBytes[1] > WIDEN_MAX_BYTES, "page 2 does not");
  const docOf = (hit: LibraryHit) => (hit.docId === pdf.docId ? ofPdf : ofGuide);
  const overlapping = (chunks: Chunk[], start: number, end: number) => {
    const inside = chunks.filter((chunk) => chunk.end > start && chunk.start < end).map((chunk) => chunk.ordinal);
    return [inside[0], inside.at(-1)];
  };
  /** Check a carrier's context against the stored bytes, chunk list and form feeds. */
  const assertCarrier = (hit: LibraryHit) => {
    const context = hit.context;
    assert.ok(context !== undefined && "text" in context, `hit ${hit.ordinal} carries text`);
    const { bytes, chunks } = docOf(hit);
    assert.ok(context.start <= hit.start && hit.end <= context.end, "the context contains the match");
    assert.equal(context.text, bytes.subarray(context.start, context.end).toString("utf8"));
    assert.deepEqual(context.chunks, overlapping(chunks, context.start, context.end));
    assert.equal(hit.text, bytes.subarray(hit.start, hit.end).toString("utf8"), "text stays the matched chunk");
    return context;
  };

  // Each target query appears twice, so the three targets lead (2/61) and mergeone comes fourth (1/61).
  const queries = ["smallpage", "bigpage", "alphatwo", "smallpage", "bigpage", "alphatwo", "mergeone"];
  const plain = await librarySearch(store, { queries }, offHost(dir));
  const widened = await librarySearch(store, { queries, widen: true }, offHost(dir));
  assert.deepEqual(identities(widened.hits), identities(plain.hits), "widening keeps order and membership");
  assert.equal(widened.hits.length, 4);
  const byWord = (word: string) => {
    const hit = widened.hits.find((item) => item.text.includes(word));
    assert.ok(hit !== undefined, word);
    return hit;
  };
  assert.deepEqual(
    widened.hits
      .slice(0, 3)
      .map((hit) => /smallpage|bigpage|alphatwo/.exec(hit.text)?.[0])
      .sort(),
    ["alphatwo", "bigpage", "smallpage"],
  );

  const small = assertCarrier(byWord("smallpage"));
  assert.equal(small.by, "page");
  assert.deepEqual([small.start, small.end], [0, pageBytes[0]]);
  assert.deepEqual(small.pages, [1, 1]);
  const bigHit = byWord("bigpage");
  const big = assertCarrier(bigHit);
  assert.equal(big.by, "chunks");
  assert.deepEqual(
    [big.start, big.end],
    [ofPdf.chunks[bigHit.ordinal - 1]?.start, ofPdf.chunks[bigHit.ordinal + 1]?.end],
    "a page over the bound falls back to one chunk on each side",
  );
  assert.deepEqual(big.pages, [2, 2]);
  const markdown = assertCarrier(byWord("alphatwo"));
  assert.equal(markdown.by, "chunks");
  assert.deepEqual([markdown.start, markdown.end], [ofGuide.chunks[1]?.start, ofGuide.chunks[3]?.end]);
  assert.equal("pages" in markdown, false);
  const fourth = widened.hits[3];
  assert.ok(fourth !== undefined);
  assert.equal("context" in fourth, false, "hits after the third are unchanged");
  assert.deepEqual(fourth, plain.hits[3]);

  // Both merge chunks sit on page 3, so their page widening covers the same range: the first carries the text.
  const merged = await librarySearch(store, { queries: ["mergeone", "mergetwo"], widen: true }, offHost(dir));
  assert.deepEqual(
    identities(merged.hits),
    identities((await librarySearch(store, { queries: ["mergeone", "mergetwo"] }, offHost(dir))).hits),
  );
  const [carrier, follower] = merged.hits;
  assert.ok(carrier !== undefined && follower !== undefined);
  const context = assertCarrier(carrier);
  assert.equal(context.by, "page");
  assert.deepEqual(context.pages, [3, 3]);
  // The first chunk of page 3 begins with page 2's form feed and the last one ends with page 3's; the joined range
  // keeps both chunks whole, so it is page 3 framed by those two form feeds.
  assert.equal(pageOfByte(ofPdf.bytes, context.start + 1), 3);
  assert.equal(context.text, `\f${PDF_PAGES[2]?.join("\n\n")}\n\n\f`);
  assert.deepEqual(follower.context, { by: "page", in: 0 });
  assert.ok(context.start <= follower.start && follower.end <= context.end, "the carrier's text covers the follower");
  assert.equal(follower.text, ofPdf.bytes.subarray(follower.start, follower.end).toString("utf8"));
});

// Neighbour widening of adjacent chunks overlaps, so the second hit merges into the first even across widening kinds.
test("adjacent hits widened to neighbours merge into one range", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const { bytes, chunks } = chunksOf(store, guide.docId);
  const result = await librarySearch(store, { queries: ["alphaone", "alphathree"], widen: true }, offHost(dir));
  const [carrier, follower] = result.hits;
  assert.ok(carrier !== undefined && follower !== undefined);
  assert.deepEqual([carrier.ordinal, follower.ordinal], [1, 3], "ties order by ordinal within a document");
  const context = carrier.context;
  assert.ok(context !== undefined && "text" in context);
  assert.deepEqual([context.start, context.end], [chunks[0]?.start, chunks[4]?.end]);
  assert.deepEqual(context.chunks, [0, 4]);
  assert.equal(context.text, bytes.subarray(context.start, context.end).toString("utf8"));
  assert.deepEqual(follower.context, { by: "chunks", in: 0 });
});

// Reranked results widen their (at most three) hits with text; locations in more stay locations. Under a
// maxExcerptBytes cap only widened texts that fit are kept, and document grouping is never widened.
test("reranked hits widen too, capped searches keep only widened texts that fit, grouped ones never widen", async (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  ingestPdf(store, dir, "atlas", PDF_TEXT);
  ingestScoped(store, dir, "guide", GUIDE);
  // No two of these chunks are close enough for their widened ranges to merge.
  const queries = ["smallpage", "bigpage", "alphatwo", "mergeone"];
  const ranked = await librarySearch(store, { queries, widen: true }, judgedHost(dir));
  assert.equal(ranked.rerank.applied, true);
  assert.equal(ranked.hits.length, 3);
  assert.ok(ranked.hits.every((hit) => hit.context !== undefined && "text" in hit.context));
  assert.ok((ranked.more ?? []).length > 0 && (ranked.more ?? []).every((item) => !("context" in item)));
  const unwidened = await librarySearch(store, { queries }, judgedHost(dir));
  assert.deepEqual(identities(ranked.hits), identities(unwidened.hits));

  // A cap that holds every widened text changes nothing; a cap below them leaves the hits unwidened and cut.
  const roomy = await librarySearch(store, { queries, widen: true, maxExcerptBytes: 100_000 }, offHost(dir));
  const widenedOff = await librarySearch(store, { queries, widen: true }, offHost(dir));
  assert.deepEqual(roomy.hits, widenedOff.hits);
  const capped = await librarySearch(store, { queries, widen: true, maxExcerptBytes: 2500 }, offHost(dir));
  assert.ok(
    capped.hits.every(
      (hit) => hit.context === undefined || ("text" in hit.context && Buffer.byteLength(hit.context.text) <= 2500),
    ),
  );
  assert.ok(
    capped.hits.slice(0, 3).some((hit) => hit.context === undefined),
    "a widened text over the cap is dropped",
  );
  const grouped = await finishLibrarySearch(
    startLibrarySearch(store, { scopes: ["user"], maxTier: "open", queries, group: "document", widen: true }, {}),
    offHost(dir),
  );
  assert.ok("documents" in grouped);
  assert.ok(grouped.documents.every((document) => !("context" in document)));
});

/**
 * Markdown with nested sections: 0 "Top" (level 1) holds them all, 2 "Apple seed" lies inside 1 "Apple", and 3 "Birch"
 * and 4 "Cedar" follow at level 2. Every body is one chunk of its own.
 */
const NESTED = [
  "# Top",
  "Top words.",
  "## Apple",
  para("appletext", 1350),
  "### Apple seed",
  para("seedtext", 1350),
  "## Birch",
  para("birchtext", 1350),
  "## Cedar",
  para("cedartext", 1350),
  "",
].join("\n\n");

/** The range and text of a read, for comparing with a slice of the stored bytes. */
const rangeOf = (read: { start: number; end: number; text: string }) => ({
  start: read.start,
  end: read.end,
  text: read.text,
});

/** Byte offsets of the page breaks (form feeds) in a PDF's stored text. */
function formFeeds(bytes: Buffer): number[] {
  const at: number[] = [];
  for (let i = bytes.indexOf(0x0c); i !== -1; i = bytes.indexOf(0x0c, i + 1)) at.push(i);
  return at;
}

// before and after count in the locator's own unit. A page window runs from the first page's start to the last page's
// end, page breaks between them included; a section window from the first section's start to the furthest end among
// its sections, in outline order, so a subsection inside a section of the window adds nothing and nothing comes twice.
// Neighbours are clipped at the document's edges; the located page or section itself must exist.
test("readSection widens a page or a section by before and after in its own unit", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const nested = ingestScoped(store, dir, "nested", NESTED);
  const pdf = ingestPdf(store, dir, "atlas", PDF_TEXT);
  const view = { scopes: ["user"], maxTier: "open" as const, maxBytes: 1 << 20 };
  const read = (docId: string, extra: object) => store.readSection({ ...view, docId, ...extra });

  const { bytes } = chunksOf(store, nested.docId);
  const sections = read(nested.docId, { outline: true }).outline?.sections ?? [];
  assert.deepEqual(
    sections.map((section) => [section.title, section.level]),
    [
      ["Top", 1],
      ["Apple", 2],
      ["Apple seed", 3],
      ["Birch", 2],
      ["Cedar", 2],
    ],
  );
  const at = (i: number) => sections[i] ?? assert.fail(`section ${i}`);
  const slice = (start: number, end: number) => ({ start, end, text: bytes.subarray(start, end).toString("utf8") });
  assert.deepEqual(rangeOf(read(nested.docId, { section: 1, after: 1 })), slice(at(1).start, at(1).end));
  assert.deepEqual(rangeOf(read(nested.docId, { section: 2, after: 1 })), slice(at(2).start, at(3).end));
  assert.deepEqual(rangeOf(read(nested.docId, { section: 3, before: 1 })), slice(at(2).start, at(3).end));
  assert.deepEqual(rangeOf(read(nested.docId, { section: 3, before: 2, after: 1 })), slice(at(1).start, at(4).end));
  const all = read(nested.docId, { section: 4, before: 99, after: 99 });
  assert.deepEqual(rangeOf(all), slice(0, bytes.byteLength));
  assert.equal(all.text.split("### Apple seed").length, 2, "a subsection comes once");
  assert.equal("next" in all, false, "a window that fits has nothing to read on");
  assert.deepEqual(rangeOf(read(nested.docId, { section: 0, after: 0 })), rangeOf(read(nested.docId, { section: 0 })));

  const pdfBytes = chunksOf(store, pdf.docId).bytes;
  const [first, second, third] = formFeeds(pdfBytes);
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  const pdfSlice = (start: number, end: number) => ({
    start,
    end,
    text: pdfBytes.subarray(start, end).toString("utf8"),
  });
  const two = read(pdf.docId, { page: 2, before: 1 });
  assert.deepEqual(rangeOf(two), pdfSlice(0, second));
  assert.deepEqual(two.pages, [1, 2]);
  const clipped = read(pdf.docId, { page: 3, before: 1, after: 4 });
  assert.deepEqual(rangeOf(clipped), pdfSlice(first + 1, third));
  assert.deepEqual(clipped.pages, [2, 3]);
  assert.deepEqual(rangeOf(read(pdf.docId, { page: 1, after: 0 })), rangeOf(read(pdf.docId, { page: 1 })));

  throwsStoreError(() => read(pdf.docId, { page: 4, before: 1 }), "InvalidArgument", { page: 4, pages: 3 });
  throwsStoreError(() => read(nested.docId, { section: 5, before: 1 }), "InvalidArgument", {
    section: 5,
    sections: 5,
  });
  throwsStoreError(() => read(nested.docId, { page: 1, after: 1 }), "InvalidArgument", { page: 1, pages: 0 });
  // Without a chunk, page or section, before and after have no unit: they are ignored and named.
  const next = read(nested.docId, { maxBytes: 100 }).next;
  for (const [extra, plain, ignored] of [
    [{ before: 1 }, {}, ["before"]],
    [{ after: 1, before: 0 }, {}, ["before", "after"]],
    [{ start: 0, after: 1 }, { start: 0 }, ["after"]],
    [{ from: next, before: 2 }, { from: next }, ["before"]],
  ] as const) {
    const widened = read(nested.docId, extra);
    assert.deepEqual(widened.ignored, ignored, JSON.stringify(extra));
    const { ignored: _, ...rest } = widened;
    assert.deepEqual(rest, read(nested.docId, plain), JSON.stringify(extra));
  }
});

/** Markdown whose sections differ in size: "Birch" is several chunks long, and "Apple seed" lies inside "Apple". */
const UNEVEN = [
  "# Top",
  "Top words.",
  "## Apple",
  para("appletext", 1350),
  "### Apple seed",
  para("seedtext", 1350),
  "## Birch",
  ...["one", "two", "three", "four", "five"].map((word) => para(`birch${word}`, 1500)),
  "## Cedar",
  para("cedartext", 300),
  "## Dune",
  para("dunetext", 1350),
  "",
].join("\n\n");

/** PDF text of five pages, small and large in turn; the second is far larger than the smaller budgets. */
const UNEVEN_PDF = `${[500, 7000, 300, 3000, 800].map((bytes, i) => `${para(`pagetext${i + 1}`, bytes)}\n\n`).join("\f")}\f`;

// A chunk, page or section window holds the unit it was located by in its first answer, whatever before, after and
// max_bytes: the budget goes to that unit, then to whole neighbours nearest first, and only a unit alone larger than
// max_bytes is cut. Neighbours left out are counted on each side (chunks.omitted, or omitted for pages and
// sections). Following next from the first answer reads on without gap or repeat to where one read of the same
// arguments with room for everything ends, also when the budget left out a parent section before the located one.
test("readSection windows hold the located unit first and next reads on to the end of what was asked", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "uneven", UNEVEN);
  const pdf = ingestPdf(store, dir, "uneven", UNEVEN_PDF);
  const view = { scopes: ["user"], maxTier: "open" as const };
  type Read = ReturnType<Store["readSection"]>;
  const follow = (docId: string, first: Read, maxBytes: number): string => {
    let text = first.text;
    let last = first;
    for (let round = 0; last.next !== undefined; round++) {
      assert.ok(round < 500, "the reads end");
      const piece = store.readSection({ ...view, docId, from: last.next, maxBytes });
      assert.equal(piece.start, last.end, "each read starts where the last one stopped");
      text += piece.text;
      last = piece;
    }
    return text;
  };
  const { bytes, chunks } = chunksOf(store, doc.docId);
  const sections = store.readSection({ ...view, docId: doc.docId, outline: true }).outline?.sections ?? [];
  const pdfBytes = chunksOf(store, pdf.docId).bytes;
  const feeds = formFeeds(pdfBytes);
  // Each unit's [start, end): chunks as the chunker gives them, sections from the outline, pages between form feeds.
  const kinds = [
    { docId: doc.docId, bytes, locator: "chunk", units: chunks },
    { docId: doc.docId, bytes, locator: "section", units: sections },
    {
      docId: pdf.docId,
      bytes: pdfBytes,
      locator: "page",
      units: feeds.map((end, i) => ({ start: i === 0 ? 0 : (feeds[i - 1] ?? 0) + 1, end })),
    },
  ] as const;
  assert.ok(chunks.length > 8 && sections.length === 6 && feeds.length === 5);
  const checks: { what: string; unit: { start: number }; first: Read; asked: () => string }[] = [];
  for (const { docId, bytes: text, locator, units } of kinds) {
    const base = locator === "page" ? 1 : 0;
    for (const [i, unit] of units.entries()) {
      for (const before of [0, 1, 3]) {
        for (const after of [0, 1, 3]) {
          for (const maxBytes of [500, 1500, 3000, 7000]) {
            const query = { ...view, docId, [locator]: i + base, before, after, maxBytes };
            const first = store.readSection(query);
            const what = `${locator} ${i + base}, before ${before}, after ${after}, maxBytes ${maxBytes}`;
            // What was asked ends where one read with the same arguments and room for all of it ends: for sections,
            // the furthest end among every section asked for, also a parent left out before the one located.
            const large = store.readSection({ ...query, maxBytes: 1 << 20 });
            assert.equal(large.next, undefined, `${what}: the large read is whole`);
            const { start } = first;
            checks.push({ what, unit, first, asked: () => text.subarray(start, large.end).toString("utf8") });
            checks.push({
              what: `${what}, followed`,
              unit,
              first,
              asked: () => follow(docId, first, maxBytes),
            });
          }
        }
      }
    }
  }
  for (const { what, unit, first } of checks) {
    assert.ok(first.start <= unit.start && first.end > unit.start, `${what}: ${first.start}-${first.end}`);
  }
  for (let i = 0; i < checks.length; i += 2) {
    const asked = checks[i];
    const followed = checks[i + 1];
    assert.ok(asked !== undefined && followed !== undefined);
    assert.equal(followed.asked(), asked.asked(), followed.what);
  }
});

// A read the budget cut carries next, `<start>-<end>@<first 12 hex of the version>`: the bytes still to read of what
// was asked and the version they belong to. Passing it as from reads on to the end of what was asked (the section or
// window, the chunk window, the byte range, or the document without a locator), never into the rest of the document,
// and on that version even after the document changed.
test("next continues a cut read inside what was asked and on the same version", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const pdf = ingestPdf(store, dir, "atlas", PDF_TEXT);
  const { bytes, chunks } = chunksOf(store, guide.docId);
  const view = { scopes: ["user"], maxTier: "open" as const };
  type Read = ReturnType<Store["readSection"]>;
  /** A first read, then reads from each returned next until none is left (bounded). */
  const follow = (docId: string, first: object, maxBytes: number): Read[] => {
    const reads = [store.readSection({ ...view, docId, maxBytes, ...first })];
    for (let round = 0; round < 200; round++) {
      const next = reads.at(-1)?.next;
      if (next === undefined) break;
      reads.push(store.readSection({ ...view, docId, maxBytes, from: next }));
    }
    assert.equal(reads.at(-1)?.next, undefined, "the reads end");
    for (const [i, piece] of reads.entries()) {
      if (i > 0) assert.equal(piece.start, reads[i - 1]?.end, "each read starts where the last one stopped");
    }
    return reads;
  };
  const joined = (reads: Read[]) => reads.map((piece) => piece.text).join("");
  const whole = (docId: string, extra: object) => store.readSection({ ...view, docId, maxBytes: 1 << 20, ...extra });

  const alpha = whole(guide.docId, { section: 1 });
  assert.ok(alpha.end < bytes.byteLength, "the section ends before the document does");
  assert.equal("next" in alpha, false, "an answer that was not cut has no next");
  const pieces = follow(guide.docId, { section: 1 }, 1000);
  assert.ok(pieces.length > 3, `${pieces.length} reads`);
  assert.equal(joined(pieces), alpha.text);
  assert.equal(pieces.at(-1)?.end, alpha.end, "the continuation stops at the section's end");
  assert.ok(pieces.every((piece) => piece.version === guide.version));
  assert.equal(pieces[0]?.next, `${pieces[0]?.end}-${alpha.end}@${guide.version.slice(0, 12)}`);
  assert.match(pieces[0]?.next ?? "", /^\d+-\d+@[0-9a-f]{12}$/);

  const window = whole(guide.docId, { section: 1, after: 1 });
  assert.equal(joined(follow(guide.docId, { section: 1, after: 1 }, 1500)), window.text);
  const page = whole(pdf.docId, { page: 2 });
  assert.ok(Buffer.byteLength(page.text) > 6000);
  const pagePieces = follow(pdf.docId, { page: 2 }, 2000);
  assert.equal(joined(pagePieces), page.text, "a cut page continues to the page's end, not past it");
  assert.deepEqual(pagePieces.at(-1)?.pages, [2, 2]);
  const pageWindow = whole(pdf.docId, { page: 1, after: 1 });
  assert.equal(joined(follow(pdf.docId, { page: 1, after: 1 }, 2000)), pageWindow.text);
  const spanOf = (first: number, last: number) =>
    bytes.subarray(chunks[first]?.start, chunks[last]?.end).toString("utf8");
  assert.equal(joined(follow(guide.docId, { chunk: 2, after: 1 }, 100)), spanOf(2, 3));
  assert.equal(joined(follow(guide.docId, { start: 0, end: 3000 }, 1000)), bytes.subarray(0, 3000).toString("utf8"));
  assert.equal(joined(follow(guide.docId, {}, 4096)), bytes.toString("utf8"));

  // A chunk window whose budget left out the following chunks is cut too: next leads to them.
  const size = (chunks[2]?.end ?? 0) - (chunks[2]?.start ?? 0);
  const tight = store.readSection({ ...view, docId: guide.docId, chunk: 2, after: 1, maxBytes: size + 4 });
  assert.deepEqual(tight.chunks, { first: 2, last: 2, count: 6, omitted: { before: 0, after: 1 } });
  assert.equal(tight.more, false);
  assert.equal(tight.next, `${chunks[2]?.end}-${chunks[3]?.end}@${guide.version.slice(0, 12)}`);

  // The continuation stays on the version it was made for after the document changed, with or without that version
  // given; another version is refused; outline joins it as it joins any read.
  const cut = store.readSection({ ...view, docId: guide.docId, section: 1, maxBytes: 1000 });
  const next = cut.next ?? assert.fail("a cut section read has next");
  const changed = ingestScoped(store, dir, "guide", "# Field guide\n\nA rewritten guide.\n");
  assert.notEqual(changed.version, guide.version);
  const rest = follow(guide.docId, { from: next }, 1000);
  assert.equal(cut.text + joined(rest), alpha.text);
  assert.ok(rest.every((piece) => piece.version === guide.version));
  const pinned = store.readSection({ ...view, docId: guide.docId, from: next, version: guide.version, maxBytes: 1000 });
  assert.deepEqual(pinned, rest[0]);
  assert.deepEqual(
    store.readSection({ ...view, docId: guide.docId, from: next, version: guide.version.slice(0, 12), maxBytes: 1000 }),
    pinned,
  );
  assert.equal(
    store.readSection({ ...view, docId: guide.docId, version: guide.version.slice(0, 12) }).version,
    guide.version,
  );
  const other = throwsStoreError(
    () => store.readSection({ ...view, docId: guide.docId, from: next, version: changed.version }),
    "InvalidArgument",
  );
  assert.match(other.message, /^from was returned for version [0-9a-f]{12}/);
  const outlined = store.readSection({ ...view, docId: guide.docId, from: next, outline: true, maxBytes: 1000 });
  assert.equal(outlined.text, rest[0]?.text);
  assert.equal(outlined.outline?.sections.length, 3);
});

// from takes only a next an earlier read returned, unchanged: anything else, including a next for another document or
// one whose bytes do not fit the version, is InvalidArgument saying what from takes.
test("a from that is not a returned next is refused, saying what from takes", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const other = ingestScoped(store, dir, "other", "# Other\n\nOther words.\n");
  const { bytes } = chunksOf(store, guide.docId);
  const view = { scopes: ["user"], maxTier: "open" as const };
  const cut = store.readSection({ ...view, docId: guide.docId, maxBytes: 100 });
  const valid = cut.next ?? assert.fail("a cut read has next");
  const prefix = guide.version.slice(0, 12);
  const size = bytes.byteLength;
  const e = bytes.indexOf(Buffer.from("é"));
  for (const from of [
    "",
    "next",
    "100",
    `100-${size}`,
    `100-${size}@`,
    `100-${size}@${prefix.toUpperCase()}`,
    `100-${size}@${guide.version}`,
    `-1-10@${prefix}`,
    `10-5@${prefix}`,
    `10-10@${prefix}`,
    `010-20@${prefix}`,
    `100-${size + 1}@${prefix}`,
    `${e + 1}-${size}@${prefix}`,
    `0-10@000000000000`,
    ` ${valid}`,
    42,
    null,
  ]) {
    const error = throwsStoreError(
      () => store.readSection({ ...view, docId: guide.docId, from } as never),
      "InvalidArgument",
    );
    assert.match(error.message, /^from takes a next returned by an earlier read/, JSON.stringify(from));
  }
  const elsewhere = throwsStoreError(
    () => store.readSection({ ...view, docId: other.docId, from: valid }),
    "InvalidArgument",
  );
  assert.match(elsewhere.message, /^from takes a next returned by an earlier read/);
  assert.equal(store.readSection({ ...view, docId: guide.docId, from: valid }).start, 100);
});

// A read uses one locator. Given several, the first of from, a byte range, chunk, page and section is read exactly as
// if it were alone, and the others are named in ignored without being looked at.
test("a read given several locators uses the first in a fixed order and names the others", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const pdf = ingestPdf(store, dir, "atlas", PDF_TEXT);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const view = { scopes: ["user"], maxTier: "open" as const };
  const read = (docId: string, query: object) => store.readSection({ ...view, docId, ...query });
  const next = read(pdf.docId, { maxBytes: 100 }).next;
  const locators: [string[], object][] = [
    [["from"], { from: next }],
    [["start", "end"], { start: 0, end: 10 }],
    [["chunk"], { chunk: 0 }],
    [["page"], { page: 1 }],
    [["section"], { section: 0 }],
  ];
  const sameAs = (query: object, alone: object, ignored: readonly string[], docId = pdf.docId) => {
    const both = read(docId, query);
    assert.deepEqual(both.ignored, ignored, JSON.stringify(query));
    const { ignored: _, ...rest } = both;
    assert.deepEqual(rest, read(docId, alone), JSON.stringify(query));
  };
  for (const [i, [, first]] of locators.entries()) {
    for (const [names, second] of locators.slice(i + 1)) sameAs({ ...first, ...second }, first, names);
  }
  sameAs({ section: 0, page: 1, chunk: 0 }, { chunk: 0 }, ["page", "section"]);
  sameAs({ chunk: 0, end: 10 }, { end: 10 }, ["chunk"]);
  // The PDF has no outline sections and the guide no pages: an ignored locator is never checked against the document.
  sameAs({ chunk: 0, page: 9 }, { chunk: 0 }, ["page"], guide.docId);
  assert.equal("ignored" in read(pdf.docId, { chunk: 0 }), false, "a read with one locator ignores nothing");
});

// A document taken out with document remove is read as one that is not there, by every locator and by any version,
// with the same refusal a made-up id gets, until it is restored. An older version of a document still listed stays
// readable: that is its version history.
test("a removed document reads as a missing one, older versions included, until it is restored", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const first = ingestScoped(store, dir, "guide", GUIDE);
  const next = store.readSection({ scopes: ["user"], maxTier: "open", docId: first.docId, maxBytes: 100 }).next;
  const second = ingestScoped(store, dir, "guide", "# Field guide\n\nA rewritten guide.\n");
  assert.notEqual(second.version, first.version);
  const view = { scopes: ["user"], maxTier: "open" as const, docId: first.docId };
  const reads: object[] = [{}, { version: first.version }, { from: next }, { outline: true }, { chunk: 0 }];
  assert.match(store.readSection({ ...view, version: first.version }).text, /alphaone/);
  const removed = (deleted: boolean) =>
    store.setDocumentDeleted({
      scope: "user",
      docId: first.docId,
      maxTier: "open",
      deleted,
      actor: "human",
      entry: "test",
    });
  removed(true);
  const missing = throwsStoreError(
    () => store.readSection({ ...view, docId: "do_AAAAAAAAAAAAAAAAAAAAAA" }),
    "NoSuchDocument",
  );
  for (const query of reads) {
    const refused = throwsStoreError(() => store.readSection({ ...view, ...query }), "NoSuchDocument");
    assert.equal(
      refused.message,
      missing.message.replace("do_AAAAAAAAAAAAAAAAAAAAAA", first.docId),
      JSON.stringify(query),
    );
  }
  removed(false);
  for (const query of reads) assert.equal(store.readSection({ ...view, ...query }).docId, first.docId);
});
