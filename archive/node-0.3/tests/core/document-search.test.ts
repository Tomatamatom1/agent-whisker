import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { finishLibrarySearch, startLibrarySearch } from "../../packages/core/src/rerank.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { blobFile } from "./index-helpers.ts";
import { ingestScoped, setupSearch, withSearchHook } from "./search-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";

function documentBatch(score: (title: string) => number): HostFetch {
  return judgeFetch((request) => score(request.document));
}

test("prefer the typed identifier and adjacent phrase while still finding variants", (t) => {
  const { dir, store } = setupSearch(t);
  const camel = ingestScoped(store, dir, "camel", "Inspect parseHTTPResponse in the audit risk guide for details.");
  const snake = ingestScoped(store, dir, "snake", "parse_http_response risk audit");
  const find = (query: string) =>
    store.search({ queries: [query], scopes: ["user"], maxTier: "open" }).hits.map((hit) => hit.docId);
  assert.deepEqual(find("parseHTTPResponse"), [camel.docId, snake.docId]);
  assert.deepEqual(find("parse_http_response"), [snake.docId, camel.docId]);
  assert.deepEqual(find("audit risk"), [camel.docId, snake.docId]);
  assert.deepEqual(find('"audit risk"'), [camel.docId]);
  const strict = store.search({
    queries: ['"audit risk"'],
    scopes: ["user"],
    maxTier: "open",
    semantic: { model: "fixture", passage: "{text}", vector: new Float32Array([1]) },
  });
  assert.equal(strict.semantic, undefined);
  assert.deepEqual(
    strict.hits.map((hit) => hit.docId),
    [camel.docId],
  );
});

test("a Chinese compound ranks before scattered and partial words with one vote per query", (t) => {
  const { dir, store } = setupSearch(t);
  const exact = ingestScoped(store, dir, "exact", "缓存数据库重启后需要重新校验索引和磁盘上的元数据。 beacon");
  const separate = ingestScoped(store, dir, "apart", "清理缓存，备份数据库。");
  const partial = ingestScoped(store, dir, "partial", "清理缓存");
  const split = ingestScoped(store, dir, "split", "缓 存 数 据 库");
  const find = (...queries: string[]) => store.search({ queries, scopes: ["user"], maxTier: "open" }).hits;
  assert.deepEqual(
    find("缓存数据库").map((hit) => hit.docId),
    [exact.docId, separate.docId, partial.docId],
  );
  assert.equal(find("缓存 数据库")[0]?.docId, separate.docId);
  assert.deepEqual(new Set(find("“缓存数据库”").map((hit) => hit.docId)), new Set([exact.docId, split.docId]));
  const [first] = find("缓存数据库", "beacon");
  assert.deepEqual(first?.matchedQueries, [0, 1]);
  assert.equal(first?.score, 2 / 61);
});

test("a partial match corroborated by a second query survives a pool of complete matches", (t) => {
  const { dir, store } = setupSearch(t);
  const target = ingestScoped(store, dir, "target", `${"kiln ".repeat(12)}porcelain`);
  for (let i = 0; i < 55; i++) {
    ingestScoped(store, dir, `catalog${i}`, `kiln firing ${"schedule ".repeat(80)} ${i}`);
  }
  const result = store.search({ queries: ["kiln firing", "porcelain"], scopes: ["user"], maxTier: "open" });
  assert.equal(result.hits[0]?.docId, target.docId);
  assert.deepEqual(result.hits[0]?.matchedQueries, [0, 1]);
});

test("fused partial matches prefer the typed identifier and retain its variant", (t) => {
  const { dir, store } = setupSearch(t);
  const literal = ingestScoped(store, dir, "literal", "a longer description of decodeFrame for the reader");
  const variant = ingestScoped(store, dir, "variant", "decode_frame");
  const result = store.search({ queries: ["decodeFrame encoder", "archive"], scopes: ["user"], maxTier: "open" });
  assert.deepEqual(
    result.hits.map((h) => h.docId),
    [literal.docId, variant.docId],
  );
});

test("a complete passage beats over fifty short partial matches and still admits partial results", (t) => {
  const { dir, store } = setupSearch(t);
  const full = ingestScoped(store, dir, "both", `${"pad ".repeat(310)}quorum needs a lease.`);
  for (let i = 0; i < 52; i++) {
    const word = i % 2 ? "quorum" : "lease";
    ingestScoped(store, dir, `part${i}`, `${word} ${word} ${word} ${i}`);
  }
  const options = { scopes: ["user"], maxTier: "open", limit: 5 } as const;
  const result = store.search({ ...options, queries: ["quorum lease"] });
  assert.equal(result.hits.length, 5);
  assert.equal(result.hits[0]?.docId, full.docId);
  assert.deepEqual(result.hits[0]?.matchedQueries, [0]);
  assert.equal(new Set(result.hits.map((hit) => hit.docId)).size, 5);
  assert.deepEqual(store.search({ ...options, queries: ['"quorum lease"'] }).hits, []);
});

test("title fallback uses the catalog's Unicode form and shares blob reads across copies", (t) => {
  const { dir, store } = setupSearch(t);
  const title = "Ｓｔｒａße—Ｎｏｔｅｓ";
  const queries = ["strasse notes", "Straße_notes", "!"] as const;
  for (const name of ["first", "copy"]) ingestScoped(store, dir, name, "An unrelated paragraph.\n", { title });
  const view = { scopes: ["user"], maxTier: "open" } as const;
  assert.equal(store.catalog({ ...view, title: queries[0] }).documents.length, 2);
  const reads: string[] = [];
  const found = withSearchHook(
    t,
    "onBlobRead",
    (hash) => reads.push(hash),
    () => store.search({ ...view, group: "document", queries, syncIndex: false }),
  );
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0]?.also?.length, 1);
  assert.deepEqual(found.hits[0]?.matchedQueries, [0, 1]);
  assert.equal(reads.length, 2);
  assert.equal(new Set(reads).size, 2);
});

test("exact full titles precede citations, survive missing chunk candidates and judge scores", async (t) => {
  const { dir, home, store } = setupSearch(t);
  const title = "Instruction-Following Evaluation for Large Language Models";
  const paper = ingestScoped(store, dir, "original", "A short original study.\n", { title, docKind: "paper" });
  for (let i = 0; i < 55; i++) {
    ingestScoped(
      store,
      dir,
      `citation${i}`,
      `${i === 0 ? "中文文献索引" : "Survey"}\n${`${title}. `.repeat(12)} marker${i}\n`,
    );
  }
  // An earlier scope puts the 401 CJK titles ahead of the original without relying on random document IDs.
  for (let i = 0; i < 401; i++) {
    ingestScoped(store, dir, `bilingual${i}`, "Tiny note.\n", {
      title: `中文资料${i} ${title} (cited)`,
      scope: "agent:bilingual",
    });
  }
  const query = { scopes: ["agent:bilingual", "user"], maxTier: "open", group: "document", limit: 5 } as const;
  let stateRead = false;
  let readsBeforeStateReturn = 0;
  let readsWithStateUnlocked = 0;
  using writer = new DatabaseSync(join(home, "derived", "state.db"), { timeout: 0 });
  const stale = withSearchHook(
    t,
    "afterStateRead",
    () => {
      stateRead = true;
    },
    () =>
      withSearchHook(
        t,
        "onBlobRead",
        () => {
          if (!stateRead) readsBeforeStateReturn++;
          writer.exec("BEGIN IMMEDIATE");
          writer.exec("ROLLBACK");
          readsWithStateUnlocked++;
        },
        () => store.search({ ...query, queries: [title], syncIndex: false }),
      ),
  );
  assert.equal(readsBeforeStateReturn, 0, "supplemental first-chunk reads wait for the state snapshot to return");
  assert.equal(readsWithStateUnlocked, 2, "supplemental first-chunk text and outline reads use the Host");
  assert.equal(stale.hits[0]?.docId, paper.docId, "over 400 partial titles cannot hide an exact match");
  for (const text of [title, "INSTRUCTION following: Evaluation, for large language models!"]) {
    for (const docKinds of [undefined, ["paper"] as const]) {
      const result = store.search({ ...query, queries: [text], ...(docKinds ? { docKinds } : {}) });
      assert.equal(result.hits[0]?.docId, paper.docId);
      assert.equal(result.hits[0]?.titleMatch, true);
    }
  }
  assert.ok(
    store
      .search({ scopes: query.scopes, maxTier: query.maxTier, queries: [title], limit: 50 })
      .hits.every((hit) => hit.docId !== paper.docId),
  );
  assert.ok(
    store.search({ ...query, queries: ["Instruction Following"] }).hits.every((hit) => hit.titleMatch === undefined),
  );
  assert.equal(store.search({ ...query, queries: ["!", title] }).hits[0]?.titleMatch, true);
  assert.equal(store.search({ ...query, queries: ["不存在", title] }).hits[0]?.docId, paper.docId);
  assert.ok(
    store.search({ ...query, queries: [title], docKinds: ["note"] }).hits.every((hit) => hit.docId !== paper.docId),
  );
  assert.deepEqual(store.search({ ...query, queries: ["!"] }).hits, []);
  const hidden = ingestScoped(store, dir, "hidden-original", "Unrelated hidden text.\n", { title, tier: "sensitive" });
  assert.ok(store.search({ ...query, queries: [title] }).hits.every((hit) => hit.docId !== hidden.docId));
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: documentBatch((document) => (document === title ? 0.01 : 0.99)),
  });
  for (const rerank of [false, true]) {
    const result = await finishLibrarySearch(
      startLibrarySearch(store, { ...query, queries: [title], rerank }, host.env),
      host,
    );
    assert.ok("documents" in result);
    assert.equal(result.documents[0]?.docId, paper.docId);
    assert.equal(result.documents[0]?.titleMatch, true);
  }
  ingestScoped(store, dir, "original", "Updated original.\n", { title: "A renamed study", docKind: "paper" });
  assert.ok(store.search({ ...query, queries: [title] }).hits.every((hit) => hit.titleMatch === undefined));
});

// A document whose title equals the query keeps its first place whatever its score, and its own score counts for
// confident: when it is the only document the judge rated above the threshold, the answer is not unsure. The order
// is the one the judge's scores give either way.
test("a pinned exact-title document the judge rates highly makes the answer confident", async (t) => {
  const { dir, store } = setupSearch(t);
  const title = "Orchard Irrigation Handbook";
  const original = ingestScoped(store, dir, "original", "Drip lines for young trees.\n", { title });
  for (let i = 0; i < 3; i++) ingestScoped(store, dir, `cite${i}`, `${title}, cited in note ${i}.\n`);
  const query = { scopes: ["user"], maxTier: "open", group: "document", queries: [title] } as const;
  const judged = async (high: number) => {
    const host = fakeHost({
      homeDir: dir,
      env: TEST_RERANK_ENV,
      fetch: documentBatch((document) => (document === title ? high : 0.1)),
    });
    const result = await finishLibrarySearch(startLibrarySearch(store, query, host.env), host);
    assert.ok("documents" in result);
    return result;
  };
  const sure = await judged(0.9);
  assert.deepEqual([sure.documents[0]?.docId, sure.documents[0]?.titleMatch], [original.docId, true]);
  assert.equal(sure.documents[0]?.relevance, 0.9);
  assert.equal(sure.confident, undefined);
  const unsure = await judged(0.2);
  assert.equal(unsure.confident, false);
  assert.deepEqual(
    sure.documents.map((doc) => doc.docId),
    unsure.documents.map((doc) => doc.docId),
  );
});

test("PDF first-page wrapped titles match whole queries, not partial titles or other pages", async (t) => {
  const { dir, store } = setupSearch(t);
  const title = "Instruction-Following Evaluation for Large Language Models";
  const storedTitle = `2311.07911v1 ${title}`;
  const secondTitle = "Measuring Reliable Planning Across Diverse Environments";
  const path = join(dir, "original.pdf");
  writeFileSync(path, "%PDF-fake");
  const paper = store.ingestFile(
    { scope: "user", tier: "open", path, title: storedTitle, entry: "test" },
    {
      homeDir: dir,
      run: asPoppler((command) =>
        command === "pdftotext"
          ? {
              code: 0,
              stdout: `arXiv:2311.07911v1\n\nInstruction-Following Evaluation\nfor Large Language Models\nAlice Example and Bob Sample\nA short study.\n\f${secondTitle}\nResults on page two.\n\f`,
              stderr: "",
            }
          : { code: 127, stdout: "", stderr: "" },
      ),
    },
  );
  for (let i = 0; i < 8; i++) {
    ingestScoped(store, dir, `pdf-citation${i}`, `${`${title}. `.repeat(12)} citation${i}\n`);
  }
  const view = { scopes: ["user"], maxTier: "open", limit: 5 } as const;
  const chunks = store.search({ ...view, queries: [title], limit: 50 });
  assert.ok(chunks.hits.some((hit) => hit.docId === paper.docId));
  assert.notEqual(chunks.hits[0]?.docId, paper.docId, "citing notes outrank the original on BM25");
  const query = { ...view, group: "document" } as const;
  const matched = store.search({ ...query, queries: [title] });
  assert.equal(matched.hits[0]?.docId, paper.docId);
  assert.equal(matched.hits[0]?.titleMatch, true);
  for (const text of ["Instruction-Following", secondTitle, "!"]) {
    assert.ok(store.search({ ...query, queries: [text] }).hits.every((hit) => hit.titleMatch === undefined));
  }
  const noteTitle = "Unusual Cobalt Lantern Experiments";
  ingestScoped(store, dir, "body-title", `${noteTitle}\nA note, not a PDF.\n`, { title: "Notebook" });
  assert.ok(store.search({ ...query, queries: [noteTitle] }).hits.every((hit) => hit.titleMatch === undefined));
  assert.equal(store.search({ ...query, queries: [storedTitle] }).hits[0]?.titleMatch, true);
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: documentBatch((document) => (document === storedTitle ? 0.01 : 0.99)),
  });
  const ranked = await finishLibrarySearch(startLibrarySearch(store, { ...query, queries: [title] }, host.env), host);
  assert.ok("documents" in ranked);
  assert.equal(ranked.documents[0]?.docId, paper.docId);
  assert.equal(ranked.documents[0]?.titleMatch, true);
});

test("catalog finds titles rather than citations and search reports matching queries with bounded excerpts", async (t) => {
  const { dir, store } = setupSearch(t);
  const paper = ingestScoped(
    store,
    dir,
    "Aster",
    "# Design\nAster αβγ durable checkpoints.\n\n## Headeronly\n\n## Summary\nDetails.\n",
    { title: "Aster" },
  );
  const citing = ingestScoped(
    store,
    dir,
    "Survey",
    "# Bibliography\nAster Aster Aster, checkpoints and other papers.\n",
  );
  const view = { scopes: ["user"], maxTier: "personal" } as const;
  assert.deepEqual(
    store.catalog({ ...view, title: "aStEr" }).documents.map(({ docId }) => docId),
    [paper.docId],
  );
  assert.deepEqual(store.catalog({ ...view, title: "%" }).documents, []);
  const outline = store.readSection({ ...view, docId: paper.docId, outline: true });
  assert.equal(outline.text, "");
  assert.ok(outline.outline?.sections.length);
  const host = fakeHost({ homeDir: dir });
  const query = { ...view, queries: ["checkpoints", "durable", "headeronly"], rerank: false, maxExcerptBytes: 17 };
  const reads = new Map<string, number>();
  const pending = withSearchHook(
    t,
    "onBlobRead",
    (hash) => reads.set(hash, (reads.get(hash) ?? 0) + 1),
    () => startLibrarySearch(store, query, host.env),
  );
  const result = await finishLibrarySearch(pending, host);
  assert.ok("hits" in result);
  assert.equal(result.hits[0]?.docId, paper.docId);
  assert.deepEqual(result.hits[0]?.matchedQueries, [0, 1]);
  assert.deepEqual(result.hits.find((hit) => hit.docId === citing.docId)?.matchedQueries, [0]);
  assert.ok(result.hits.every((hit) => !hit.text.includes("�") && Buffer.byteLength(hit.text) <= 17));
  assert.ok(result.hits[0]?.textTruncated);
  assert.equal(reads.size, 4, "both documents' text and outline reads pass through the explicit Host");
  assert.ok([...reads.values()].every((count) => count === 1));
  assert.equal(
    result.hits.some((hit) => hit.matchedQueries.includes(2)),
    false,
  );
  // The title filter compares the form library_search's title match uses, so a title stored as a file stem is found
  // by its words in any case and with spaces, hyphens or underscores between them.
  const stem = ingestScoped(store, dir, "orchard-handbook", "Pears.\n", { title: "orchard-handbook" });
  for (const title of ["Orchard Handbook", "ORCHARD_handbook", "orchard hand"])
    assert.deepEqual(
      store.catalog({ ...view, title }).documents.map(({ docId }) => docId),
      [stem.docId],
      title,
    );
  // The literal comparison still applies, and a key of one character uses it alone: C++ normalises to c, which
  // orchard-handbook contains, but only the title that contains c++ itself matches.
  const cpp = ingestScoped(store, dir, "cpp-primer", "Templates.\n", { title: "C++ Primer" });
  assert.deepEqual(
    store.catalog({ ...view, title: "C++" }).documents.map(({ docId }) => docId),
    [cpp.docId],
  );
});

test("document lists fuse all query candidates before grouping and count distinct chunks", async (t) => {
  const { dir, store } = setupSearch(t);
  const large = ingestScoped(
    store,
    dir,
    "large",
    Array.from({ length: 48 }, (_, i) => `# Part ${i}\nalpha chunk${i}\n`).join("\n"),
  );
  for (let i = 0; i < 40; i++) ingestScoped(store, dir, `small${i}`, `beta marker${i}\n`);
  const host = fakeHost({ homeDir: dir });
  const result = await finishLibrarySearch(
    startLibrarySearch(
      store,
      {
        scopes: ["user"],
        maxTier: "personal",
        queries: ["alpha", "beta"],
        group: "document",
        limit: 50,
        rerank: false,
      },
      host.env,
    ),
    host,
  );
  assert.ok("documents" in result);
  assert.equal("hits" in result, false);
  assert.equal("more" in result, false);
  assert.equal(result.documents.length, 41);
  assert.equal(result.documents.find((doc) => doc.docId === large.docId)?.chunks, 48);
  assert.equal(host.fetches.length, 0);
});

test("document lists count unreadable candidates beyond the result limit", (t) => {
  const { dir, home, store } = setupSearch(t);
  const count = 80;
  const textHashes = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    const word = i % 2 === 0 ? "gamma" : "delta";
    const text =
      i < 2
        ? `# Part A\n${word} ${word} lead${i}\n\n# Part B\n${word} ${word} tail${i}\n`
        : `${word} ${"pad ".repeat(i)}marker${i}\n`;
    const { docId } = ingestScoped(store, dir, `doc${i}`, text);
    if (i >= 2) textHashes.set(docId, createHash("sha256").update(text).digest("hex"));
  }
  const twinText = `# Part A\ngamma gamma lead0\n\n# Part B\ngamma gamma tail0\n`;
  ingestScoped(store, dir, "twin0", twinText);
  const titled = ingestScoped(store, dir, "titled", `${"pad ".repeat(200)}gamma\n`, { title: "Gamma" });
  const view = { scopes: ["user"], maxTier: "personal", queries: ["gamma", "delta"], group: "document" } as const;
  const full = store.search({ ...view, limit: 50 });
  assert.equal(full.hits.length, 50);
  assert.equal(full.hits[0]?.docId, titled.docId);
  assert.equal(full.hits[0]?.titleMatch, true);
  assert.equal(
    full.hits.reduce((n, hit) => n + (hit.also?.length ?? 0), 0),
    1,
  );
  assert.ok(full.hits.some((hit) => hit.chunks === 2));
  const outside = [...textHashes].find(([docId]) => !full.hits.some((hit) => hit.docId === docId));
  assert.ok(outside);
  rmSync(blobFile(home, outside[1]));
  for (const limit of [2, 50]) {
    const result = store.search({ ...view, limit });
    assert.deepEqual(result.hits, full.hits.slice(0, limit));
    assert.equal(result.dropped, 1, `limit ${limit} still counts the unreadable candidate`);
  }
});

test("document lists merge identical versions but not documents sharing only a passage and return UTF-8 excerpts", async (t) => {
  const { dir, store } = setupSearch(t);
  const text = `# Shared\nlantern  ${"灯".repeat(100)}\n`;
  ingestScoped(store, dir, "twin-a", text);
  ingestScoped(store, dir, "twin-b", text);
  ingestScoped(store, dir, "different", `${text}\n# Other\nunrelated text\n`);
  const host = fakeHost({ homeDir: dir });
  const result = await finishLibrarySearch(
    startLibrarySearch(
      store,
      {
        scopes: ["user"],
        maxTier: "personal",
        queries: ["lantern"],
        group: "document",
        rerank: false,
      },
      host.env,
    ),
    host,
  );
  assert.ok("documents" in result);
  assert.equal(result.documents.length, 2);
  assert.equal(
    result.documents.reduce((n, doc) => n + doc.also.length, 0),
    1,
  );
  for (const doc of result.documents) {
    assert.equal("text" in doc, false);
    assert.equal(doc.relevance, null);
    assert.ok(Buffer.byteLength(doc.excerpt) <= 200);
    assert.equal(doc.excerpt.includes("\ufffd"), false);
    const read = store.readSection({
      scopes: ["user"],
      maxTier: "personal",
      docId: doc.docId,
      version: doc.version,
      start: doc.start,
      end: doc.end,
    });
    assert.ok(read.text.replace(/\s+/gu, " ").startsWith(doc.excerpt));
  }
});

test("document reranking scores the requested pool independently of the returned count", async (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 60; i++) ingestScoped(store, dir, `doc${i}`, `lantern marker${i}\n`);
  const query = {
    scopes: ["user"],
    maxTier: "personal",
    queries: ["lantern", "marker59"],
    group: "document",
    limit: 50,
    rerankPool: 50,
  } as const;
  const off = fakeHost({ homeDir: dir });
  const baseline = await finishLibrarySearch(startLibrarySearch(store, { ...query, rerank: false }, off.env), off);
  assert.ok("documents" in baseline);
  const last = baseline.documents[19]?.title;
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: documentBatch((document) => (document === last ? 0.4 : 0.1)),
  });
  const ranked = await finishLibrarySearch(startLibrarySearch(store, query, host.env), host);
  assert.ok("documents" in ranked);
  assert.equal(ranked.documents.length, 50);
  assert.equal(ranked.documents[0]?.title, last);
  assert.equal(ranked.confident, false);
  // Every document is scored, and those scored alike keep their order.
  assert.equal(host.fetches.length, 1);
  assert.ok(ranked.documents.every((document) => document.relevance !== null));
  assert.deepEqual(
    ranked.documents.slice(1).map((document) => document.title),
    baseline.documents.map((document) => document.title).filter((title) => title !== last),
  );
  assert.deepEqual(ranked.rerank.applied && [ranked.rerank.overLimit, "underThreshold" in ranked.rerank], [0, false]);
  const few = await finishLibrarySearch(startLibrarySearch(store, { ...query, limit: 10 }, host.env), host);
  assert.ok("documents" in few);
  assert.equal(few.documents.length, 10);
  assert.equal(few.documents[0]?.title, last);
  assert.equal(few.rerank.applied && few.rerank.overLimit, 40);
  const failed = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: async () => {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    },
  });
  const fallback = await finishLibrarySearch(startLibrarySearch(store, query, failed.env), failed);
  assert.deepEqual(fallback, {
    ...baseline,
    rerank: { applied: false, reason: "the gateway is unreachable (ECONNREFUSED)" },
  });
  assert.equal(failed.fetches.length, 1);
});

test("document lists default to twenty, handle empty queries, reject invalid groups and leave ordinary search unchanged", async (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 25; i++) ingestScoped(store, dir, `doc${i}`, `lantern marker${i}\n`);
  const host = fakeHost({ homeDir: dir });
  const query = { scopes: ["user"], maxTier: "personal", queries: ["lantern"], rerank: false } as const;
  const ordinary = await finishLibrarySearch(startLibrarySearch(store, query, host.env), host);
  assert.equal("documents" in ordinary, false);
  const grouped = await finishLibrarySearch(startLibrarySearch(store, { ...query, group: "document" }, host.env), host);
  assert.ok("documents" in grouped);
  assert.equal(grouped.documents.length, 20);
  const empty = await finishLibrarySearch(
    startLibrarySearch(store, { ...query, queries: ["!"], group: "document" }, host.env),
    host,
  );
  assert.ok("documents" in empty);
  assert.deepEqual(empty.documents, []);
  throwsStoreError(() => startLibrarySearch(store, { ...query, group: "chunk" } as never, host.env), "InvalidArgument");
  throwsStoreError(
    () => startLibrarySearch(store, { ...query, group: "document", limit: 51 }, host.env),
    "InvalidArgument",
  );
});

test("document reranking keeps private documents in their slots and never sends non-open text", async (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 8; i++) ingestScoped(store, dir, `open${i}`, `lantern marker${i}\n`);
  ingestScoped(store, dir, "private", "lantern private marker\n", { tier: "personal" });
  const query = { scopes: ["user"], maxTier: "personal", queries: ["lantern"], group: "document" } as const;
  const pending = startLibrarySearch(store, query, {});
  const privatePosition = pending.found.hits.findIndex((hit) => hit.tier === "personal");
  const best = pending.found.hits.filter((hit) => hit.tier === "open").at(-1);
  assert.ok(best);
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: documentBatch((document) => (document === best.title ? 0.99 : 0.1)),
  });
  const ranked = await finishLibrarySearch(pending, host);
  assert.ok("documents" in ranked);
  assert.equal(ranked.documents.length, 9);
  assert.equal(ranked.confident, undefined);
  assert.equal(ranked.documents[privatePosition]?.docId, pending.found.hits[privatePosition]?.docId);
  assert.equal(ranked.documents[privatePosition]?.relevance, null);
  assert.equal(ranked.documents.filter((doc) => doc.relevance !== null)[0]?.docId, best.docId);
  assert.ok(host.fetches.every((request) => !request.body.includes("private marker")));
  const personal = { ...query, queries: ["private"] };
  const unranked = await finishLibrarySearch(startLibrarySearch(store, personal, host.env), host);
  assert.equal(unranked.rerank.applied, false);
  assert.equal(host.fetches.length, 1);
});

test("document lists preserve PDF page locators and respect the environment rerank switch", async (t) => {
  const { dir, store } = setupSearch(t);
  const path = join(dir, "pages.pdf");
  writeFileSync(path, "%PDF-fake");
  store.ingestFile(
    { scope: "user", tier: "open", path, entry: "test" },
    {
      homeDir: dir,
      run: asPoppler((command) =>
        command === "pdftotext"
          ? { code: 0, stdout: "first page\n\flantern second page\n\f", stderr: "" }
          : { code: 127, stdout: "", stderr: "" },
      ),
    },
  );
  const host = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_RERANK: "off" } });
  const result = await finishLibrarySearch(
    startLibrarySearch(
      store,
      { scopes: ["user"], maxTier: "personal", queries: ["lantern"], group: "document" },
      host.env,
    ),
    host,
  );
  assert.ok("documents" in result);
  assert.equal(host.fetches.length, 0);
  const doc = result.documents[0];
  assert.ok(doc?.pages);
  const page = store.readSection({
    scopes: ["user"],
    maxTier: "personal",
    docId: doc.docId,
    version: doc.version,
    page: doc.pages[1],
  });
  assert.match(page.text, /lantern second page/);
});

// Whitespace is collapsed before the excerpt is cut to its two hundred bytes, so a run of blanks takes none of them.
test("document excerpts collapse whitespace before they are cut to two hundred UTF-8 bytes", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "spaces", `# Whitespace\n\nlantern ${" \t".repeat(100)} beyondprefix\n`);
  const host = fakeHost({ homeDir: dir });
  const result = await finishLibrarySearch(
    startLibrarySearch(
      store,
      {
        scopes: ["user"],
        maxTier: "open",
        queries: ["lantern"],
        group: "document",
        rerank: false,
      },
      host.env,
    ),
    host,
  );
  assert.ok("documents" in result);
  const doc = result.documents[0];
  assert.ok(doc);
  const read = store.readSection({
    scopes: ["user"],
    maxTier: "open",
    docId: doc.docId,
    version: doc.version,
    start: doc.start,
    end: doc.end,
  });
  assert.equal(doc.excerpt, read.text.replace(/\s+/gu, " ").trim());
  assert.ok(doc.excerpt.includes("beyondprefix"));
});
