// Tests the MCP passage-search shape (identity once in docs, chunk locators, widened leading hits) and chunk reads
// through the real protocol, with temporary stores, a fake pdftotext and a fake gateway. Synthetic text only.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileAt } from "../cli/cli-helpers.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { type Library, library, startServer, withStore } from "./mcp-helpers.ts";

/** A paragraph of one repeated word, too long to share a 2000-byte chunk with another. */
const para = (word: string, bytes = 1200): string => `${word} `.repeat(Math.ceil(bytes / (word.length + 1))).trimEnd();

/** Markdown in three sections, six chunks: the intro, three under Alpha, two under Beta. */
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

/** Two small PDF pages: each fits the widening bound. */
const PDF_TEXT = `${para("smallpage")}\n\n${para("smallnext")}\n\n\f${para("othernote")}\n\n\f`;

type Identity = { version: string; title: string; source: string; scope: string };
type Context = { by: string; start?: number; end?: number; chunks?: [number, number]; pages?: number[]; in?: number };
type Hit = Record<string, unknown> & {
  doc: string;
  chunk: number;
  start: number;
  end: number;
  score: number;
  pages?: number[];
  context?: Context;
  text?: string;
};
type Passages = { docs: Record<string, Identity>; hits: Hit[]; more?: Hit[] };

/** Ingest the Markdown guide and the PDF into the user scope; return their doc ids. */
function ingestFixtures(lib: Library): { guide: string; pdf: string } {
  return withStore(lib.home, (store) => {
    const guidePath = fileAt(join(lib.homeDir, "guide.md"), GUIDE);
    const guide = store.ingestFile({ path: guidePath, scope: "user", tier: "open" }, { homeDir: lib.homeDir }).docId;
    const pdfPath = fileAt(join(lib.homeDir, "atlas.pdf"), "%PDF-1.4\nSynthetic input\n");
    const pdf = store.ingestFile(
      { path: pdfPath, scope: "user", tier: "open" },
      {
        homeDir: lib.homeDir,
        run: asPoppler((command) =>
          command === "pdftotext" ? { code: 0, stdout: PDF_TEXT, stderr: "" } : { code: 127, stdout: "", stderr: "" },
        ),
      },
    ).docId;
    store.syncIndex();
    return { guide, pdf };
  });
}

test("MCP passage search states each document once and every hit can be followed with read", async (t) => {
  const lib = library(t);
  const { guide, pdf } = ingestFixtures(lib);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const outcome = await server.call("library_search", {
    queries: ["alphatwo", "smallpage", "betaone", "othernote"],
    max_excerpt_bytes: 30000,
  });
  assert.equal(outcome.isError, false, outcome.text);
  const result = outcome.value as Passages;
  assert.deepEqual(Object.keys(result), ["project", "hint", "rerank", "docs", "hits", "session_search"]);
  assert.deepEqual(Object.keys(result.docs).sort(), [guide, pdf].sort());
  for (const identity of Object.values(result.docs)) {
    // The file is still where it was ingested from, unchanged, so the entry gives its modification time.
    assert.deepEqual(Object.keys(identity), ["version", "title", "source", "scope", "source_modified"]);
    assert.equal(identity.scope, "user");
  }
  assert.equal(result.hits.length, 4);
  for (const hit of result.hits) {
    for (const key of ["version", "title", "source", "scope"]) assert.equal(key in hit, false, key);
    const scaled = hit.score * 10_000;
    assert.ok(Math.abs(scaled - Math.round(scaled)) < 1e-6, `${hit.score} keeps at most four decimal places`);
    assert.ok(Array.isArray(hit.matched_queries), "several queries: matched_queries is kept");
    const version = result.docs[hit.doc]?.version;
    const chunk = (await server.call("library_read", { doc: hit.doc, version, chunk: hit.chunk })).value as Hit;
    assert.deepEqual([chunk.start, chunk.end], [hit.start, hit.end], "the chunk ordinal names the matched range");
    if (hit.doc === pdf) assert.deepEqual(chunk.pages, hit.pages);
    else assert.equal("pages" in hit, false);
    if (hit.doc === guide) assert.ok(typeof hit.section === "number" && Array.isArray(hit.headings));
  }
  const [first, second, third, fourth] = result.hits;
  assert.ok(first && second && third && fourth);
  for (const hit of [first, second, third]) {
    const context = hit.context;
    assert.ok(context !== undefined, "the leading three hits are widened");
    if (context.in !== undefined) {
      assert.equal(hit.text, undefined, "a merged hit carries no text of its own");
      const carrier = result.hits[context.in]?.context;
      assert.ok(carrier?.start !== undefined && carrier.end !== undefined);
      assert.ok(carrier.start <= hit.start && hit.end <= carrier.end);
      continue;
    }
    assert.deepEqual(Object.keys(context).slice(0, 4), ["by", "start", "end", "chunks"]);
    // A chunk window over the context's chunks reads the widened text again; a page read gives the page inside it.
    const [low, high] = context.chunks ?? [hit.chunk, hit.chunk];
    const read = (
      await server.call(
        "library_read",
        context.by === "page"
          ? { doc: hit.doc, page: hit.pages?.[0] }
          : { doc: hit.doc, chunk: hit.chunk, before: hit.chunk - low, after: high - hit.chunk },
      )
    ).value as Hit;
    if (context.by === "page") assert.ok(hit.text?.includes(read.text ?? "-"), "the page is inside the text");
    else assert.equal(read.text, hit.text, "the text is the context range");
    assert.ok((context.start ?? 0) <= hit.start && hit.end <= (context.end ?? 0));
  }
  assert.equal(fourth.context?.by, undefined, "the fourth hit is not widened");
  const plain = (await server.call("library_read", { doc: fourth.doc, chunk: fourth.chunk })).value as Hit;
  assert.equal(plain.text, fourth.text);

  const single = (await server.call("library_search", { queries: ["betaone"] })).value as Passages;
  assert.equal("matched_queries" in (single.hits[0] ?? {}), false, "one query: matched_queries is left out");
  const intro = (await server.call("library_search", { queries: ["opening", "café"] })).value as Passages;
  assert.deepEqual(intro.hits[0]?.section, 0);
});

// Two hits on the same small PDF page widen to the same range; the second points to the first instead of repeating it.
test("MCP merges widened hits of one document that overlap", async (t) => {
  const lib = library(t);
  const { pdf } = ingestFixtures(lib);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const result = (await server.call("library_search", { queries: ["smallpage", "smallnext"] })).value as Passages;
  const [carrier, follower] = result.hits;
  assert.ok(carrier !== undefined && follower !== undefined);
  assert.equal(carrier.doc, pdf);
  assert.deepEqual(carrier.context, { by: "page", start: 0, end: carrier.context?.end, chunks: [0, 1], pages: [1, 1] });
  assert.deepEqual(follower.context, { by: "page", in: 0 });
  assert.equal("text" in follower, false);
  assert.ok(carrier.text?.includes("smallnext"));
});

// With reranking, hits carry text (widened) and more holds locators whose identity is also in docs.
test("MCP reranked results widen their hits and keep more as locators", async (t) => {
  const lib = library(t);
  const { guide } = ingestFixtures(lib);
  const host = lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });
  const server = startServer(t, host);
  await server.initialize();
  const queries = ["alphaone", "betatwo", "smallpage", "othernote", "opening"];
  const result = (await server.call("library_search", { queries, question: "Synthetic question?" })).value as Passages;
  assert.equal(result.hits.length, 3);
  assert.ok(result.hits.every((hit) => hit.context !== undefined));
  assert.ok((result.more ?? []).length === 2);
  for (const item of result.more ?? []) {
    assert.ok(result.docs[item.doc] !== undefined, "docs covers more entries too");
    assert.equal("text" in item, false);
    if (item.context !== undefined) {
      // A location inside a leading hit's widened text names that hit.
      assert.deepEqual(Object.keys(item.context), ["in"]);
      const holder = result.hits[item.context.in ?? -1];
      assert.ok(holder?.doc === item.doc && (holder.context?.start ?? 0) <= item.start);
      assert.ok(item.end <= (holder?.context?.end ?? 0));
    }
    assert.equal(item.relevance, 0.9);
    assert.deepEqual(
      Object.keys(item).filter((key) => !["section", "headings", "pages", "context"].includes(key)),
      ["doc", "chunk", "start", "end", "score", "matched_queries", "relevance"],
    );
  }
  assert.ok(Object.keys(result.docs).includes(guide));
});

// read takes a chunk with neighbours, returns ordinals and the count, and refuses a chunk that does not exist.
test("MCP read by chunk returns neighbours on chunk bounds and the chunk count", async (t) => {
  const lib = library(t);
  const { guide } = ingestFixtures(lib);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const around = await server.call("library_read", { doc: guide, chunk: 2, before: 1, after: 1 });
  assert.equal(around.isError, false, around.text);
  const value = around.value as Record<string, unknown>;
  assert.deepEqual(Object.keys(value), [
    "doc",
    "version",
    "source_modified",
    "start",
    "end",
    "bytes",
    "chunks",
    "chunk_count",
    "text",
  ]);
  assert.deepEqual([value.chunks, value.chunk_count], [[1, 3], 6]);
  assert.match(value.text as string, /^## Alpha\n\nalphaone[\s\S]*alphathree\n\n$/);
  const edge = (await server.call("library_read", { doc: guide, chunk: 5, after: 4 })).value as Record<string, unknown>;
  assert.deepEqual(edge.chunks, [5, 5]);
  for (const bad of [{ chunk: 6 }, { chunk: -1 }, { chunk: 6, page: 1 }]) {
    const failed = await server.call("library_read", { doc: guide, ...bad });
    assert.equal(failed.isError, true, JSON.stringify(bad));
    assert.match(failed.text, /InvalidArgument/);
  }
});

// library_read reads by one locator, chunk, page, section or from, with before and after in that locator's own unit. A
// cut answer carries next and no more flag; passing next as from reads on to the end of what was asked, on the version
// the first read returned, even after the document changed. Byte offsets are not arguments.
test("MCP library_read reads page and section windows and continues a cut answer with from", async (t) => {
  const lib = library(t);
  const { guide, pdf } = ingestFixtures(lib);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  type Read = Record<string, unknown> & { version: string; text: string; next?: string; pages?: number[] };
  const read = async (args: object): Promise<Read> => {
    const outcome = await server.call("library_read", args);
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as Read;
  };
  const pages = await read({ doc: pdf, page: 1, after: 1 });
  assert.deepEqual(pages.pages, [1, 2]);
  assert.ok(pages.text.includes("smallnext") && pages.text.includes("othernote"), pages.text);
  const sections = await read({ doc: guide, section: 1, after: 1 });
  assert.match(sections.text, /^## Alpha\n\n[\s\S]*## Beta\n\n[\s\S]*betatwo\n\n$/);
  assert.deepEqual(Object.keys(sections), ["doc", "version", "source_modified", "start", "end", "bytes", "text"]);

  const alpha = await read({ doc: guide, section: 1 });
  const first = await read({ doc: guide, section: 1, max_bytes: 1000 });
  assert.deepEqual(Object.keys(first), ["doc", "version", "source_modified", "start", "end", "next", "bytes", "text"]);
  withStore(lib.home, (store) => {
    const path = fileAt(join(lib.homeDir, "guide.md"), "# Field guide\n\nA rewritten guide.\n");
    store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.homeDir });
  });
  assert.notEqual((await read({ doc: guide })).version, first.version, "the guide has a new version");
  let text = first.text;
  let next = first.next;
  for (let round = 0; round < 50 && next !== undefined; round++) {
    const piece = await read({ doc: guide, from: next, max_bytes: 1000 });
    assert.equal(piece.version, first.version, "the continuation keeps the first read's version");
    text += piece.text;
    next = piece.next;
  }
  assert.equal(next, undefined);
  assert.equal(text, alpha.text, "from reads on to the section's end and no further");

  const accepted = "doc, version, chunk, page, section, from, before, after, max_bytes, outline";
  for (const [args, pattern] of [
    [{ doc: guide, from: "1000" }, /^InvalidArgument: from takes a next returned by an earlier read/],
    // start and end are taken (lenient-calls.md) but listed in no schema, so a refusal does not name them.
    [{ doc: guide, offset: 0 }, new RegExp(`^InvalidArgument: unknown argument "offset" \\(accepted: ${accepted}\\)`)],
  ] as const) {
    const outcome = await server.call("library_read", args);
    assert.equal(outcome.isError, true, JSON.stringify(args));
    assert.match(outcome.text, pattern);
  }
});

// A page or section window holds the page or section it was located by in its first answer, whatever before and
// max_bytes, and counts the neighbours max_bytes left out on each side in pages_omitted or sections_omitted, as
// chunks_omitted does for chunks; next reads on to the end of the last one asked for, also from a page larger than
// max_bytes on its own.
test("MCP library_read windows hold the located page or section and count what max_bytes left out", async (t) => {
  const lib = library(t);
  const { guide } = ingestFixtures(lib);
  const pages = [para("pageone", 500), para("pagetwo", 7000), para("pagethree", 300)];
  const pdf = withStore(lib.home, (store) => {
    const path = fileAt(join(lib.homeDir, "uneven.pdf"), "%PDF-1.4\nUneven pages\n");
    const stdout = `${pages.map((page) => `${page}\n\n`).join("\f")}\f`;
    return store.ingestFile(
      { path, scope: "user", tier: "open" },
      {
        homeDir: lib.homeDir,
        run: asPoppler((c) =>
          c === "pdftotext" ? { code: 0, stdout, stderr: "" } : { code: 127, stdout: "", stderr: "" },
        ),
      },
    ).docId;
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  type Read = Record<string, unknown> & { text: string; next?: string; pages?: number[] };
  const read = async (args: object): Promise<Read> => {
    const outcome = await server.call("library_read", args);
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as Read;
  };
  const third = await read({ doc: pdf, page: 3, before: 2, max_bytes: 1000 });
  assert.deepEqual(
    [third.text, third.pages, third.pages_omitted, third.next],
    [`${pages[2]}\n\n`, [3, 3], { before: 2, after: 0 }, undefined],
  );
  assert.deepEqual(Object.keys(third), [
    "doc",
    "version",
    "source_modified",
    "start",
    "end",
    "bytes",
    "pages",
    "pages_omitted",
    "text",
  ]);
  const beta = await read({ doc: guide, section: 2, before: 1, max_bytes: 3000 });
  assert.match(beta.text, /^## Beta\n\nbetaone[\s\S]*betatwo\n\n$/);
  assert.deepEqual(beta.sections_omitted, { before: 1, after: 0 });
  const whole = await read({ doc: guide, section: 2, before: 1 });
  assert.deepEqual(
    Object.keys(whole),
    ["doc", "version", "source_modified", "start", "end", "bytes", "text"],
    "nothing left out",
  );

  const big = await read({ doc: pdf, page: 2, before: 1, after: 1, max_bytes: 1000 });
  assert.deepEqual([big.pages, big.pages_omitted], [[2, 2], { before: 1, after: 1 }]);
  assert.ok(big.text.startsWith("pagetwo") && big.next !== undefined, big.text.slice(0, 40));
  let text = big.text;
  for (let next: string | undefined = big.next, round = 0; next !== undefined; round++) {
    assert.ok(round < 50, "the reads end");
    const piece = await read({ doc: pdf, from: next, max_bytes: 1000 });
    text += piece.text;
    next = piece.next;
  }
  assert.equal(text, `${pages[1]}\n\n\f${pages[2]}\n\n`, "from page 2 on to the end of page 3, the last one asked for");
});

/** Nine paragraphs without headings, one chunk each (chunk i holds chain<i+1 in words>). */
const CHAIN = `${["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"].map((w) => para(`chain${w}`, 1350)).join("\n\n")}\n`;

// Entries whose matched range lies inside a leading hit's widened text point to it instead of repeating the text, in
// hits (reranking off) and in more (reranking on); the tool description explains context.in, so the answer adds no
// usage note. A hit outside any section has neither section nor headings.
test("MCP entries inside an earlier hit's widened text point to it and carry no text", async (t) => {
  const lib = library(t);
  const chain = withStore(lib.home, (store) => {
    const path = fileAt(join(lib.homeDir, "chain.md"), CHAIN);
    const doc = store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.homeDir }).docId;
    store.syncIndex();
    return doc;
  });
  // chaintwo leads, chainsix and chaineight join, chainthree comes fourth inside chaintwo's widened range.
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
  const plain = startServer(t, lib.host(lib.elsewhere));
  await plain.initialize();
  const ask = { queries, question: "Synthetic question?" };
  const off = (await plain.call("library_search", { ...ask, max_excerpt_bytes: 30000 })).value as Passages & {
    usage?: string[];
  };
  assert.deepEqual(
    off.hits.map((hit) => [hit.chunk, hit.context?.in ?? null, "text" in hit]),
    [
      [1, null, true],
      [5, null, true],
      [7, 1, false],
      [2, 0, false],
    ],
  );
  const [first, , , fourth] = off.hits;
  assert.ok(first !== undefined && fourth !== undefined);
  assert.deepEqual(Object.keys(first), ["doc", "chunk", "start", "end", "score", "matched_queries", "context", "text"]);
  assert.deepEqual(fourth.context, { in: 0 });
  assert.ok(first.text?.includes(para("chainthree", 1350)), "hits[0].text holds the fourth hit's chunk");
  assert.equal("usage" in off, false);
  const read = (await plain.call("library_read", { doc: chain, chunk: fourth.chunk })).value as Hit;
  assert.deepEqual([read.start, read.end], [fourth.start, fourth.end], "the locator still reads the chunk");

  const host = lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });
  const ranked = startServer(t, host);
  await ranked.initialize();
  const on = (await ranked.call("library_search", { ...ask, max_excerpt_bytes: 30000 })).value as Passages;
  assert.equal(on.hits.length, 3);
  assert.deepEqual(
    on.more?.map((item) => [item.chunk, item.context]),
    [[2, { in: 0 }]],
  );
  for (const client of [plain, ranked]) {
    const reply = await client.call("library_search", ask);
    const { hits, more } = reply.value as Passages;
    assert.ok(Buffer.byteLength(reply.text) < 10_000);
    const entries = [...hits, ...(more ?? [])];
    assert.deepEqual(
      entries.map((entry) => entry.chunk),
      [1, 5, 7, 2],
    );
    for (const [i, entry] of entries.entries()) {
      const holder = entry.context?.in;
      if (holder === undefined) {
        if (i < hits.length) assert.ok(entry.text);
      } else {
        assert.ok(holder < i);
        assert.ok(hits[holder]?.text?.includes(para(entry.chunk === 2 ? "chainthree" : "chaineight", 1350)));
        assert.equal(entry.text, undefined);
      }
    }
  }
});

// A chunk read whose neighbour lies beyond a long blank stretch says, within max_bytes, which chunk it left out. The
// stretch is as long as the widening bound, so no neighbour beyond it fits that bound either.
test("MCP chunk reads report chunks left out by max_bytes", async (t) => {
  const lib = library(t);
  const gap = withStore(lib.home, (store) => {
    const text = `${para("gapbefore", 1350)}\n\n${"\n".repeat(6000)}${para("gaptarget", 1350)}\n\n${para("gapafter", 1350)}\n`;
    const path = fileAt(join(lib.homeDir, "gap.md"), text);
    return store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.homeDir }).docId;
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const read = (await server.call("library_read", { doc: gap, chunk: 1, before: 1, after: 1, max_bytes: 6000 }))
    .value as Record<string, unknown>;
  assert.deepEqual(
    [read.chunks, read.chunk_count, read.chunks_omitted, "next" in read],
    [[1, 2], 3, { before: 1, after: 0 }, false],
  );
  const search = (await server.call("library_search", { queries: ["gaptarget"] })).value as Passages;
  const context = search.hits[0]?.context;
  assert.ok(context?.start !== undefined && context.end !== undefined && context.end - context.start <= 6000);
});

test("a single title query can open a document without a matching passage, within the requested scope", async (t) => {
  const lib = library(t);
  const add = (name: string, tier: "personal" | "sensitive") =>
    withStore(lib.home, (store) => {
      const path = fileAt(join(lib.homeDir, "notes", `${name}.txt`), "Instructions for changing an oil filter.\n");
      const { docId } = store.ingestFile(
        { path, scope: "user", tier, title: `MÉCANIQUE ${name}` },
        { homeDir: lib.homeDir },
      );
      store.syncIndex();
      return docId;
    });
  const doc = add("index", "personal");
  add("hidden", "sensitive");
  const client = startServer(t, lib.host(lib.alpha.dir));
  await client.initialize();
  const query = "me\u0301can";
  const outcome = await client.call("library_search", { query });
  assert.equal(outcome.isError, false, outcome.text);
  const found = outcome.value as { titles: { doc: string; title: string }[]; hits: unknown[]; note: string };
  assert.deepEqual(found.hits, []);
  assert.deepEqual(
    found.titles.map((t) => t.doc),
    [doc],
  );
  assert.match(found.note, /library_read/);
  const opened = await client.call("library_read", { doc: found.titles[0]?.doc });
  assert.match(opened.text, /oil filter/);
  for (const other of [{ scope: "project" }, { folder: "~/elsewhere" }, { kind: "paper" }]) {
    const excluded = await client.call("library_search", { query, ...other });
    assert.equal(excluded.isError, false, excluded.text);
    assert.doesNotMatch(excluded.text, /MÉCANIQUE/);
  }
});

test("large default replies keep every locator, unbroken context pointers and readable matches", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => {
    const paragraphs = Array.from(
      { length: 13 },
      (_, i) => `${i + 1} ${para("valley", 1200)} 密钥管理 shadowindex ${i}${"水".repeat(80)}`,
    );
    const path = fileAt(join(lib.homeDir, "field.md"), paragraphs.join("\n\n"));
    store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.homeDir });
    store.syncIndex();
  });
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const query = "shadowindex";
  const full = await client.call("library_search", { query, max_excerpt_bytes: 30000 });
  const small = await client.call("library_search", { query });
  assert.ok(!full.isError && !small.isError, small.text.slice(0, 120));
  assert.ok(Buffer.byteLength(full.text) > 10_000);
  assert.ok(Buffer.byteLength(small.text) < 10_000);
  const result = small.value as Passages;
  const hits = result.hits;
  assert.equal(hits.length, 8);
  assert.deepEqual(
    hits.map((h) => [h.doc, h.chunk, h.start, h.end]),
    (full.value as Passages).hits.map((h) => [h.doc, h.chunk, h.start, h.end]),
  );
  for (const [index, hit] of hits.entries()) {
    const carrier = hit.context?.in;
    if (carrier !== undefined) {
      const source = hits[carrier];
      assert.ok(source?.text && source.context && source.doc === hit.doc && carrier < index);
      assert.ok(source.context.start !== undefined && source.context.end !== undefined);
      assert.ok(source.context.start <= hit.start && source.context.end >= hit.end);
      continue;
    }
    assert.match(hit.text ?? "", /shadowindex/u);
    if (!("text_truncated" in hit)) continue;
    const opened = await client.call("library_read", {
      doc: hit.doc,
      version: result.docs[hit.doc]?.version,
      chunk: hit.chunk,
    });
    assert.equal(opened.isError, false);
    const text = (opened.value as Hit).text ?? "";
    assert.ok(text.length > (hit.text ?? "").length);
    assert.match(text, /shadowindex/u);
  }
  assert.ok(hits.some((hit) => "text_truncated" in hit));
});
