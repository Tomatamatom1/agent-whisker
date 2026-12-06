// Tests MCP document results through the real protocol using temporary stores, memory streams, and fake Host.fetch.
// Covers document results and configuration; never touches real sessions.
import assert from "node:assert/strict";
import { rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileAt } from "../cli/cli-helpers.ts";
import { blobFile, readIndex } from "../core/index-helpers.ts";
import {
  FAKE_POOL_TOKENS,
  judgeFetch,
  rankFetch,
  rankRequests,
  TEST_RANK_ENV,
  TEST_RERANK_ENV,
} from "../helpers/fake-gateway.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

// Warn only about weak character-pair coverage in body text; preserve hits and ranking, and do not infer language from short summaries.
test("MCP flags weak CJK passage queries in usage", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => {
    for (const [name, text] of [
      ["stray", "# Synthetic English\n\nEnglish evidence with stray 风险 and 管 and 理 characters."],
      ["phrase", "# 合成笔记\n\n这里完整说明量化投资策略的合成内容。"],
      ["boundary", "# 合成边界\n\n甲乙之间隔开丙丁。"],
    ] as const) {
      const path = fileAt(join(lib.root, `${name}.md`), text);
      store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.root });
    }
    store.syncIndex();
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const search = async (queries: string[], group?: "document") => {
    const outcome = await server.call("library_search", { queries, group, question: "Synthetic question" });
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as { usage?: string[]; hits: { text: string; matched_queries: number[] }[] };
  };
  const weak = await search(["量化风险制度"]);
  assert.ok(weak.hits.length > 0);
  assert.match(weak.usage?.[0] ?? "", /queries \[0\] matched few of their CJK words.*question, not queries/);
  for (const query of ["量化投资策略", "量化投资策略 English", "量化投资策略 Ｅｎｇｌｉｓｈ", "量 化"]) {
    assert.equal((await search([query])).usage, undefined, query);
  }
  const mixedWeak = await search(["量化风险制度 English"]);
  assert.match(mixedWeak.usage?.[0] ?? "", /queries \[0\] matched few of their CJK words/);
  const empty = await search(["龘靐齉"]);
  assert.deepEqual(empty.hits, []);
  assert.match(empty.usage?.[0] ?? "", /queries \[0\] matched few of their CJK words/);
  const multiple = await search(["量化风险制度", "龘靐齉", "量化投资策略"]);
  assert.equal(multiple.usage?.length, 1);
  assert.match(multiple.usage?.[0] ?? "", /queries \[0, 1\]/);
  assert.equal((await search(["量化风险制度"], "document")).usage, undefined);
  const truncated = await server.call("library_search", { queries: ["量化投资策略"], max_excerpt_bytes: 0 });
  assert.equal(truncated.isError, false, truncated.text);
  const truncatedResult = truncated.value as { usage?: string[]; hits: { text_truncated?: boolean }[] };
  assert.ok(truncatedResult.hits.some((hit) => hit.text_truncated));
  assert.equal(truncatedResult.usage, undefined);
  const unsure = startServer(t, lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.1) }));
  await unsure.initialize();
  const judged = await unsure.call("library_search", { question: "有哪些量化投资策略？", queries: ["量化投资策略"] });
  assert.equal(judged.isError, false, judged.text);
  assert.equal((judged.value as Passages).confident, false);
  assert.equal((judged.value as { usage?: string[] }).usage, undefined);
  // Several queries without question add nothing to usage: the tool definitions say it.
  const combined = await server.call("library_search", { queries: ["量化风险制度", "龘靐齉"] });
  const combinedUsage = (combined.value as { usage?: string[] }).usage;
  assert.equal(combinedUsage?.length, 1);
  assert.match(combinedUsage?.[0] ?? "", /^queries \[0, 1\] matched few of their CJK words/);
});

// usage on a library search holds only what concerns this call (weak CJK queries, above). Several queries without
// question and PDF pages, which the tool definitions already explain, add no sentence. A library_read outline of a PDF
// keeps its page sentence.
test("MCP library search answers carry no usage sentence the tool definitions already give", async (t) => {
  const lib = library(t);
  const path = fileAt(join(lib.root, "synthetic.pdf"), "%PDF-1.4\nSynthetic input\n");
  const pdf = withStore(lib.home, (store) =>
    store.ingestFile(
      { path, scope: "user", tier: "open" },
      {
        homeDir: lib.root,
        run: asPoppler((command) => ({
          code: 0,
          stdout: command === "pdftotext" ? "quartz synthetic page one\fquartz page two\f" : '{"outlines":[]}',
          stderr: "",
        })),
      },
    ),
  );
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  for (const group of [undefined, "document"]) {
    for (const queries of [["lantern"], ["absentword"], ["lantern", "umbrella"], ["quartz", "synthetic"]]) {
      for (const question of [undefined, "Where is the lantern?"]) {
        const outcome = await server.call("library_search", { queries, group, question });
        assert.equal(outcome.isError, false, outcome.text);
        const result = outcome.value as {
          hint?: string;
          hits?: { pages?: unknown }[];
          documents?: { pages?: unknown }[];
        };
        assert.equal("usage" in result, false, JSON.stringify({ queries, group, question }));
        assert.equal(typeof result.hint, "string", "the answer's own hint stays");
        if (queries[0] === "quartz") {
          const found = result.hits ?? result.documents ?? [];
          assert.ok(
            found.some((item) => item.pages !== undefined),
            "the PDF search returns pages",
          );
        }
      }
    }
  }
  const outline = await server.call("library_read", { doc: pdf.docId, outline: true, page: 1 });
  assert.match((outline.value as { usage: string[] }).usage[0] ?? "", /physical PDF page/);
  const plain = await server.call("library_read", { doc: lib.user.global, outline: true });
  assert.equal("usage" in (plain.value as object), false);
  const invalid = await server.call("library_read", { doc: pdf.docId, page: 99 });
  assert.equal(invalid.isError, true);
  assert.match(invalid.text, /InvalidArgument/);
});

test("MCP document search returns document locators and rejects other groups without sending sessions", async (t) => {
  const lib = library(t);
  const host = lib.host(lib.alpha.dir, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.2) });
  const server = startServer(t, host);
  await server.initialize();
  const outcome = await server.call("library_search", {
    question: "Which notes describe a lantern?",
    queries: ["lantern"],
    group: "document",
  });
  assert.equal(outcome.isError, false, outcome.text);
  const result = outcome.value as {
    documents: { doc: string; version: string; chunk: number; excerpt: string; chunks: number }[];
    confident: boolean;
  };
  assert.equal(result.confident, false);
  assert.equal("hits" in result, false);
  assert.equal("more" in result, false);
  assert.ok(result.documents.length > 0);
  for (const doc of result.documents) {
    assert.equal("text" in doc, false);
    assert.ok(doc.chunks >= 1);
    const read = await server.call("library_read", { doc: doc.doc, version: doc.version, chunk: doc.chunk });
    assert.equal(read.isError, false, read.text);
    assert.ok((read.value as { text: string }).text.replace(/\s+/gu, " ").startsWith(doc.excerpt));
  }
  const bad = await server.call("library_search", { queries: ["lantern"], group: "chunk" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /InvalidArgument/);
  const before = host.fetches.length;
  await server.call("session_search", { queries: ["lantern"] });
  assert.equal(host.fetches.length, before);
  const empty = await server.call("library_search", { queries: ["absentword"], group: "document" });
  assert.deepEqual((empty.value as { documents: unknown[] }).documents, []);
  const catalog = await server.call("library_catalog");
  const original = (catalog.value as { documents: { title: string; doc: string }[] }).documents[0];
  assert.ok(original);
  const titled = await server.call("library_search", {
    question: `Where is ${original.title}?`,
    queries: [original.title],
    group: "document",
  });
  const first = (titled.value as { documents: { doc: string; titleMatch?: true }[] }).documents[0];
  assert.equal(first?.doc, original.doc);
  assert.equal(first?.titleMatch, true);
});

test("MCP answers fast tools while a search waits for reranking", { timeout: 5_000 }, async (t) => {
  const lib = library(t);
  const gate = Promise.withResolvers<void>();
  const judge = judgeFetch(() => 0.9);
  const host = lib.host(lib.alpha.dir, {
    env: TEST_RERANK_ENV,
    fetch: async (url, init) => {
      await gate.promise;
      return judge(url, init);
    },
  });
  const server = startServer(t, host);
  await server.initialize();
  try {
    server.sendCall(100, "library_search", {
      question: "Which notes describe a lantern?",
      queries: ["lantern"],
      group: "document",
    });
    server.sendCall(101, "library_catalog");
    server.sendCall(102, "library_read", { doc: lib.user.global, outline: true });
    server.sendCall(103, "session_search", { queries: ["lantern"] });
    await server.request("ping");
    assert.ok(host.fetches.length > 0);
    for (const id of [101, 102, 103]) {
      assert.ok(
        server.messages.some((message) => message.id === id),
        `fast call ${id} answered`,
      );
    }
    assert.equal(
      server.messages.some((message) => message.id === 100),
      false,
    );
    server.input.end();
  } finally {
    gate.resolve();
  }
  await server.end();
  assert.deepEqual(
    server.messages.filter((message) => message.id === 100 || message.id === 101).map((message) => message.id),
    [101, 100],
  );
});

test("MCP starts two gateway searches concurrently and waits for both after EOF", { timeout: 5_000 }, async (t) => {
  const lib = library(t);
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const judge = judgeFetch(() => 0.9);
  let started = 0;
  const host = lib.host(lib.alpha.dir, {
    env: TEST_RERANK_ENV,
    fetch: async (url, init) => {
      const gate = gates[started++];
      assert.ok(gate, "one gateway request per search");
      await gate.promise;
      return judge(url, init);
    },
  });
  const server = startServer(t, host);
  await server.initialize();
  try {
    const args = { question: "Which notes describe a lantern?", queries: ["lantern"], group: "document" };
    for (const id of [100, 101]) server.sendCall(id, "library_search", args);
    await server.request("ping");
    assert.equal(started, 2, "both gateway requests are outstanding");
    let done = false;
    void server.done.then(() => {
      done = true;
    });
    server.input.end();
    gates[1]?.resolve();
    await server.response(101);
    assert.equal(done, false, "EOF still waits for the first search");
    assert.equal(
      server.messages.some((message) => message.id === 100),
      false,
    );
  } finally {
    for (const gate of gates) gate.resolve();
  }
  await server.end();
  assert.deepEqual(
    server.messages.filter((m) => m.id === 100 || m.id === 101).map((m) => m.id),
    [101, 100],
  );
});

// Return sizes have no maximum: read returns a whole 300 KB document when max_bytes asks for it, and catalog pages past
// the old 200. Omitted or explicit defaults keep the old answers byte for byte.
test("MCP library tools return more than the old caps only when asked", async (t) => {
  const lib = library(t);
  const body = `# Long synthetic note\n\n${"lantern ".repeat(40_000)}\n`;
  withStore(lib.home, (store) => {
    const path = fileAt(join(lib.root, "long.md"), body);
    store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.root });
    store.syncIndex();
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const doc = (
    (await server.call("library_catalog", { title: "Long synthetic" })).value as { documents: { doc: string }[] }
  ).documents[0]?.doc;
  assert.equal(typeof doc, "string");
  type Read = { text: string; next?: string; end: number; bytes: number };

  const plain = await server.call("library_read", { doc });
  const small = plain.value as Read;
  assert.equal(Buffer.byteLength(small.text), 16_384);
  assert.equal(typeof small.next, "string");
  assert.equal((await server.call("library_read", { doc, max_bytes: 16_384 })).text, plain.text);
  const whole = (await server.call("library_read", { doc, max_bytes: 400_000 })).value as Read;
  assert.ok(whole.bytes > 262_144, `${whole.bytes} bytes`);
  assert.equal(whole.next, undefined);
  assert.equal(whole.text, body);

  const search = await server.call("library_search", { queries: ["lantern"] });
  assert.equal(search.isError, false, search.text);
  assert.equal(
    (await server.call("library_search", { queries: ["lantern"], max_excerpt_bytes: 400_000 })).text,
    search.text,
  );

  const listed = await server.call("library_catalog", {});
  const wide = await server.call("library_catalog", { limit: 1000 });
  assert.equal(wide.isError, false, wide.text);
  assert.equal((wide.value as { complete: boolean }).complete, true);
  assert.equal(wide.text, listed.text, "a larger page lists the same small library");
});

/** Ingests count open user notes under ~/notes that all hold "lantern", one chunk each, and syncs the index. */
function addLamps(lib: ReturnType<typeof library>, count: number): void {
  withStore(lib.home, (store) => {
    for (let i = 0; i < count; i++) {
      const path = fileAt(join(lib.homeDir, "notes", `lamp${i}.md`), `# Lamp ${i}\n\nlantern lamp marker${i}\n`);
      store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.homeDir });
    }
    store.syncIndex();
  });
}

type Passages = {
  rerank: { applied: boolean; reason?: string; candidates?: number; underThreshold?: number; overLimit?: number };
  confident?: false;
  note?: string;
  docs: Record<string, Record<string, unknown>>;
  hits: { doc: string; text?: string; relevance?: number | null }[];
  more?: { doc: string; chunk: number; relevance: number | null }[];
};

// With a judge configured, rerank: false answers as a server with reranking off does: the first limit passages in
// fused order, all with text, and no request reaches the Host's fetch. Leaving it out or true still reranks.
test("MCP rerank: false returns the first limit passages with text and sends nothing to the judge", async (t) => {
  const lib = library(t);
  addLamps(lib, 6);
  const host = lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.1) });
  const server = startServer(t, host);
  await server.initialize();
  const off = await server.call("library_search", { queries: ["lantern"], rerank: false, limit: 5 });
  assert.equal(off.isError, false, off.text);
  assert.equal(host.fetches.length, 0, "no request reached the judge");
  const result = off.value as Passages;
  assert.deepEqual(result.rerank, { applied: false, reason: "switched off" });
  assert.equal(result.hits.length, 5);
  for (const hit of result.hits) {
    assert.match(hit.text ?? "", /lantern/);
    assert.equal("relevance" in hit, false);
  }
  assert.equal("more" in result, false);
  assert.equal("confident" in result, false);
  assert.equal("note" in result, false);

  const switchedOff = startServer(
    t,
    lib.host(lib.elsewhere, { env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK: "off" }, fetch: judgeFetch(() => 0.1) }),
  );
  await switchedOff.initialize();
  assert.equal((await switchedOff.call("library_search", { queries: ["lantern"], limit: 5 })).text, off.text);

  for (const rerank of [undefined, true]) {
    const before: number = host.fetches.length;
    const ranked = await server.call("library_search", {
      question: "Which lamp is described?",
      queries: ["lantern"],
      limit: 5,
      rerank,
    });
    assert.equal(ranked.isError, false, ranked.text);
    const value = ranked.value as Passages;
    assert.equal(host.fetches.length - before, 1, "one gateway batch judged the seven lantern passages");
    assert.equal(value.rerank.candidates, 7);
    assert.equal(value.rerank.applied, true);
    assert.equal(value.confident, false);
    assert.deepEqual(value.hits, []);
    assert.equal(value.more?.length, 3);
    for (const item of value.more ?? []) {
      assert.equal(item.chunk, 0);
      assert.equal(item.relevance, 0.1);
      assert.equal("text" in item || "context" in item, false);
      assert.ok(value.docs[item.doc]?.version);
    }
    assert.deepEqual(
      [value.rerank.underThreshold, value.rerank.overLimit],
      [4, 0],
      "seven scored, three returned, the four others under the threshold",
    );
  }
  const bad = await server.call("library_search", { queries: ["lantern"], rerank: "false" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /^InvalidArgument: argument 'rerank' must be true or false$/);
});

test("library_search passes the question or the first keyword phrasing to both judge stages", async (t) => {
  const lib = library(t);
  const host = lib.host(lib.alpha.dir, {
    env: {
      ...TEST_RERANK_ENV,
      AGENT_WHISKER_RERANK_CHOICE_URL: "https://judge.test/v1/final",
      AGENT_WHISKER_RERANK_CHOICE_MODEL: "test/choice",
    },
    fetch: judgeFetch(() => 0.9),
  });
  const server = startServer(t, host);
  await server.initialize();
  const queries = ["lantern", "umbrella"];
  for (const question of [undefined, "Which lamp?", "   "]) {
    const before = host.fetches.length;
    const outcome = await server.call("library_search", { question, queries });
    assert.equal(outcome.isError, false, outcome.text);
    const requests = host.fetches
      .slice(before)
      .map(({ body }) => JSON.parse(body) as { state: { query: string }; questions: { best?: { type: string } } });
    assert.ok(requests.length > 1);
    assert.equal(requests.at(-1)?.questions.best?.type, "choice");
    for (const { state } of requests) assert.equal(state.query, question?.trim() || queries[0]);
    const { note } = outcome.value as Passages;
    if (question?.trim()) assert.equal(note, undefined);
    else assert.match(note ?? "", /^No question was given, so the judge ranked by queries\[0\]\./);
  }
});

// A server at a /rerank path scores the pool in one request, and the answer has today's
// shape: three hits with text, more, relevance, the rerank report; without a threshold nothing is unsure.
test("MCP library search through a rerank server answers in today's shape", async (t) => {
  const lib = library(t);
  addLamps(lib, 6);
  const scoreOf = (doc: string): number => {
    const lamp = /lamp marker(\d)/.exec(doc);
    return lamp === null ? -0.9 : 0.5 - Number(lamp[1]) / 10;
  };
  const host = lib.host(lib.elsewhere, {
    env: TEST_RANK_ENV,
    fetch: rankFetch((request) => request.documents.map(scoreOf)),
  });
  const server = startServer(t, host);
  await server.initialize();
  const outcome = await server.call("library_search", {
    question: "Which lamp is described?",
    queries: ["lantern"],
    limit: 5,
  });
  assert.equal(outcome.isError, false, outcome.text);
  const value = outcome.value as Passages;
  const [sent] = rankRequests(host);
  assert.equal(host.fetches.length, 1, "one request for the whole pool");
  assert.ok(sent !== undefined && sent.documents.length >= 6);
  const { ms: _ms, ...report } = value.rerank as Passages["rerank"] & { ms?: number };
  assert.deepEqual(report, {
    applied: true,
    candidates: sent.documents.length,
    underThreshold: 0,
    overLimit: sent.documents.length - 5,
    inputTokens: FAKE_POOL_TOKENS,
  });
  assert.equal(value.hits.length, 3);
  assert.equal(value.more?.length, 2);
  assert.deepEqual(
    value.hits.map((hit) => [value.docs[hit.doc]?.title, hit.relevance]),
    [
      ["Lamp 0", 0.5],
      ["Lamp 1", 0.4],
      ["Lamp 2", 0.3],
    ],
  );
  assert.equal("confident" in value, false);
  assert.equal("note" in value, false);
});

// A document whose file here was modified after it entered the library carries both times; a missing one carries
// source_gone; an unchanged one carries its file's modification time alone. The same marks appear in docs, document
// entries and reads.
test("MCP marks documents whose file here changed or disappeared, in search and read answers", async (t) => {
  const lib = library(t);
  addLamps(lib, 3);
  const later = Math.floor((Date.now() + 3_600_000) / 1000) * 1000;
  utimesSync(join(lib.homeDir, "notes", "lamp0.md"), new Date(0), new Date(0));
  utimesSync(join(lib.homeDir, "notes", "lamp1.md"), later / 1000, later / 1000);
  rmSync(join(lib.homeDir, "notes", "lamp2.md"));
  utimesSync(join(lib.alpha.dir, "docs", "guide.md"), later / 1000, later / 1000);
  const server = startServer(t, lib.host(lib.alpha.dir));
  await server.initialize();
  const found = (await server.call("library_search", { queries: ["lantern"], limit: 20 })).value as Passages;
  const byTitle = (docs: Record<string, Record<string, unknown>>) =>
    Object.fromEntries(Object.entries(docs).map(([doc, entry]) => [entry.title, { doc, ...entry }]));
  const docs = byTitle(found.docs);
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  const kept = docs["Lamp 0"];
  assert.deepEqual(Object.keys(kept ?? {}), ["doc", "version", "title", "source", "scope", "source_modified"]);
  assert.equal(kept?.source_modified, "1970-01-01T00:00:00Z", "the file's own time, older than the copy");
  const edited = docs["Lamp 1"];
  assert.deepEqual(Object.keys(edited ?? {}), [
    "doc",
    "version",
    "title",
    "source",
    "scope",
    "ingested",
    "source_modified",
  ]);
  assert.match(String(edited?.ingested), iso);
  assert.equal(edited?.source_modified, new Date(later).toISOString().replace(".000Z", "Z"));
  assert.ok(String(edited?.ingested) < String(edited?.source_modified));
  assert.equal(docs["Lamp 2"]?.source_gone, true);
  assert.equal("ingested" in (docs["Lamp 2"] ?? {}), false);
  assert.equal(typeof docs["Alpha guide"]?.source_modified, "string", "a project file is checked under its root");
  assert.deepEqual(Object.keys(docs["Global notes"] ?? {}), [
    "doc",
    "version",
    "title",
    "source",
    "scope",
    "source_modified",
  ]);

  const grouped = await server.call("library_search", { queries: ["lantern"], group: "document", limit: 20 });
  const entries = (grouped.value as { documents: Record<string, unknown>[] }).documents;
  const entry = (title: string) => entries.find((item) => item.title === title) ?? {};
  assert.equal(entry("Lamp 1").source_modified, edited?.source_modified);
  assert.equal(entry("Lamp 1").ingested, edited?.ingested);
  assert.equal(entry("Lamp 2").source_gone, true);
  assert.equal("ingested" in entry("Lamp 0") || "source_gone" in entry("Lamp 0"), false);
  assert.equal(entry("Lamp 0").source_modified, kept?.source_modified);

  const read = async (doc: unknown) => (await server.call("library_read", { doc })).value as Record<string, unknown>;
  const readEdited = await read(edited?.doc);
  assert.equal(readEdited.source_modified, edited?.source_modified);
  assert.equal(readEdited.ingested, edited?.ingested);
  assert.equal((await read(docs["Lamp 2"]?.doc)).source_gone, true);
  const readKept = await read(kept?.doc);
  assert.equal("ingested" in readKept || "source_gone" in readKept, false);
  assert.equal(readKept.source_modified, kept?.source_modified);
});

// An empty or unsure answer says what was searched, that a miss there proves nothing, and how to widen inside
// agent-whisker; ways that cannot find more in that mode are left out. A confident answer has no note.
test("an unsure library search names the limit that has the judge read the candidates it did not", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => {
    for (let i = 0; i < 25; i++) {
      const path = fileAt(`${lib.homeDir}/notes/lamp-${i}.md`, `# Lamp ${i}\n\nA lantern note, number ${i}.\n`);
      store.ingestFile({ path, scope: "user", tier: "open", actor: "human", entry: "test" }, { homeDir: lib.homeDir });
    }
  });
  const unsure = startServer(t, lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.1) }));
  await unsure.initialize();
  const lamp = { question: "Which lamp is described?", queries: ["lantern"] };
  const low = (await unsure.call("library_search", lamp)).value as {
    confident?: boolean;
    note?: string;
    rerank: { candidates?: number; unsent?: number };
  };
  assert.equal(low.confident, false);
  assert.equal(low.rerank.candidates, 20);
  const unsent = low.rerank.unsent ?? 0;
  assert.ok(unsent > 0, "premise: more candidates than the pool of 20");
  assert.ok(
    low.note?.includes(`widen with limit up to 50 (the judge has not read ${unsent} more candidates), other words`),
    String(low.note),
  );
  // Asked for all of them, the judge reads them, and nothing is left to name.
  const all = (await unsure.call("library_search", { ...lamp, limit: 50 })).value as typeof low;
  assert.equal(all.rerank.candidates, 20 + unsent);
  assert.equal(all.rerank.unsent, undefined);
  assert.ok(!all.note?.includes("limit up to 50"), String(all.note));
});

test("MCP notes on an empty or unsure library search state the coverage and how to widen it", async (t) => {
  const lib = library(t);
  addLamps(lib, 3);
  const plain = startServer(t, lib.host(lib.elsewhere));
  await plain.initialize();
  const noteOf = async (server: typeof plain, args: Record<string, unknown>) => {
    const outcome = await server.call("library_search", args);
    assert.equal(outcome.isError, false, outcome.text);
    return (outcome.value as { note?: string }).note;
  };
  // The library's two registered projects are outside the user library, and no session index was built.
  const tail = "2 registered projects, the sessions and anything else outside the library are not searched, and";
  const words = "widen with other words and languages (whole words match, without stemming)";
  assert.equal(
    await noteOf(plain, { queries: ["absentword"] }),
    `No passage of the user library holds any of these words; ${tail} a miss does not prove absence: ${words}, group: "document" or session_search.`,
  );
  assert.equal(
    await noteOf(plain, { queries: ["absentword"], kind: "paper", folder: "~/notes" }),
    `No passage of the user library (kind paper, folder ~/notes) holds any of these words; ${tail} a miss does not prove absence: ${words}, group: "document" or session_search.`,
  );
  assert.equal(
    await noteOf(plain, { queries: ["absentword"], group: "document" }),
    `No document of the user library holds any of these words; ${tail} a miss does not prove absence: ${words} or session_search.`,
  );
  assert.equal(await noteOf(plain, { queries: ["lantern"] }), undefined, "unranked hits need no note");

  const inProject = startServer(t, lib.host(lib.alpha.dir));
  await inProject.initialize();
  assert.match(
    (await noteOf(inProject, { queries: ["absentword"] })) ?? "",
    /^No passage of the current project and the user library holds any of these words; 1 other registered project, /,
  );
  assert.match(
    (await noteOf(inProject, { queries: ["absentword"], scope: "project", folder: "docs" })) ?? "",
    /^No passage of the current project \(folder docs\) holds any of these words; 1 other registered project, /,
  );

  const unsure = startServer(t, lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.1) }));
  await unsure.initialize();
  const lamp = { question: "Which lamp is described?", queries: ["lantern"] };
  const lowOutcome = await unsure.call("library_search", lamp);
  const low = lowOutcome.value as Passages;
  assert.equal(low.confident, false);
  assert.deepEqual(Object.keys(low).slice(0, 5), ["project", "hint", "rerank", "confident", "note"]);
  assert.equal(
    low.note,
    `The judge rated no passage of the user library a strong match; ${tail} the rating does not prove absence: ${words}, rerank: false, group: "document" or session_search.`,
  );
  assert.equal(
    await noteOf(unsure, { ...lamp, group: "document" }),
    `The judge rated no document of the user library a strong match; ${tail} the rating does not prove absence: ${words} or session_search.`,
  );
  const sure = startServer(t, lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) }));
  await sure.initialize();
  assert.equal(await noteOf(sure, lamp), undefined);
  assert.equal(await noteOf(sure, { ...lamp, group: "document" }), undefined);
  // An exact title keeps its document first whatever the judge says; when that document is the one the judge rated a
  // strong match, the answer is not unsure, in either mode.
  const titled = startServer(
    t,
    lib.host(lib.elsewhere, {
      env: TEST_RERANK_ENV,
      fetch: judgeFetch((request) => (request.document === "Lamp 1" ? 0.9 : 0.1)),
    }),
  );
  await titled.initialize();
  for (const group of [undefined, "document"]) {
    assert.equal(await noteOf(titled, { ...lamp, queries: ["Lamp 1"], group }), undefined, `group ${group}`);
  }
  const damaged = readIndex(lib.home).docs.find((doc) => doc.doc_id === low.more?.[0]?.doc);
  assert.ok(damaged);
  rmSync(blobFile(lib.home, String(damaged.text_hash)));
  assert.equal(await noteOf(unsure, lamp), `${low.note} 1 matching passage could not be read and was left out.`);
});
