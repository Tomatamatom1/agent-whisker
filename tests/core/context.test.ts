// Test core search deduplication, reranking, filtering, provenance, and page reads with synthetic documents.
// A fake gateway scores single-chunk documents by unique text markers; raw search supplies the baseline order.
// Injected deadlines exercise timeout paths without network requests, and all files live in temporary directories.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import type { Host } from "../../packages/core/src/host.ts";
import { newProjectId, type Tier } from "../../packages/core/src/ids.ts";
import {
  finishLibrarySearch,
  JUDGE_QUESTION,
  type LibrarySearchQuery,
  type LibrarySearchResult,
  probeRerank,
  startLibrarySearch,
} from "../../packages/core/src/rerank.ts";
import type { SearchHit } from "../../packages/core/src/search.ts";
import type { Store } from "../../packages/core/src/store.ts";
import {
  FAKE_INPUT_TOKENS,
  type JudgeReply,
  judgeFetch,
  judgeRequests,
  TEST_RERANK_ENV,
} from "../helpers/fake-gateway.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { ingestPdf, ingestScoped, setupSearch } from "./search-helpers.ts";
import { throwsStoreError, wholeText } from "./store-helpers.ts";

const RERANK_DEFAULT_URL = TEST_RERANK_ENV.AGENT_WHISKER_RERANK_URL;
const RERANK_DEFAULT_MODEL = TEST_RERANK_ENV.AGENT_WHISKER_RERANK_MODEL;

/** Return the marker word for document i. */
const marker = (i: number): string => `marker${String(i).padStart(2, "0")}`;

/** Find a marker in the passage text, or return the empty string. */
const markerIn = (text: string): string => /marker\d\d/.exec(text)?.[0] ?? "";

/**
 * Ingest count open documents, one chunk each, containing lantern and a unique marker.
 * Equal word counts tie their BM25 scores for lantern, so read the index's order from baseline instead of assuming it.
 */
function ingestMarked(store: Store, dir: string, count: number): void {
  for (let i = 0; i < count; i++) ingestScoped(store, dir, `doc-${marker(i)}`, `lantern ${marker(i)} filler\n`);
}

/** Return the first 50 results in unreranked order. */
function baseline(store: Store, queries: string[] = ["lantern"]): SearchHit[] {
  return store.search({ scopes: ["user"], maxTier: "personal", queries, limit: 50 }).hits;
}

/** Return a fake host whose gateway scores text by marker, using fallback (0.6 by default) for unknown markers. */
function gatewayHost(
  dir: string,
  scores: Record<string, JudgeReply> = {},
  options: { fallback?: JudgeReply; env?: Record<string, string>; now?: () => number } = {},
): FakeHost {
  return fakeHost({
    homeDir: dir,
    env: { ...TEST_RERANK_ENV, ...options.env },
    ...(options.now === undefined ? {} : { now: options.now }),
    fetch: judgeFetch((request) => scores[markerIn(request.passage)] ?? options.fallback ?? 0.6),
  });
}

/** Run both library search phases as the CLI and MCP do, with a user-scoped personal view. */
function librarySearch(
  store: Store,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts">,
  query: Partial<LibrarySearchQuery> = {},
): Promise<Extract<LibrarySearchResult, { hits: unknown }>> {
  const full: LibrarySearchQuery = { scopes: ["user"], maxTier: "personal", queries: ["lantern"], ...query };
  return finishLibrarySearch(startLibrarySearch(store, full, host.env), host).then((result) => {
    assert.ok("hits" in result);
    return result;
  });
}

// A missing address or model reports that reranking is unconfigured, preserves raw results, and makes no gateway request.
test("unconfigured reranking preserves search results without requests", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 3);
  for (const env of [
    {},
    { AGENT_WHISKER_RERANK_URL: "http://judge.test" },
    { AGENT_WHISKER_RERANK_MODEL: "judge" },
    { AGENT_WHISKER_RERANK_URL: "", AGENT_WHISKER_RERANK_MODEL: "judge" },
    { AGENT_WHISKER_RERANK_URL: "http://judge.test", AGENT_WHISKER_RERANK_MODEL: " " },
  ]) {
    const host = fakeHost({ homeDir: dir, env, fetch: judgeFetch(() => 0.9) });
    const result = await librarySearch(store, host);
    assert.deepEqual(result.hits, baseline(store));
    assert.deepEqual(result.rerank, { applied: false, reason: "not configured" });
    assert.deepEqual(await probeRerank(host), { state: "not-configured" });
    const empty = await librarySearch(store, host, { queries: ["absentword"] });
    assert.deepEqual(empty.hits, []);
    assert.deepEqual(empty.rerank, { applied: false, reason: "not configured" });
    assert.equal(host.fetches.length, 0);
  }
});

// An address and model suffice to rerank; do not supply an implicit API key.
test("a configured gateway without a key sends no authorization header", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 1);
  const host = gatewayHost(dir);
  assert.equal((await librarySearch(store, host)).rerank.applied, true);
  assert.equal((await probeRerank(host)).state, "ok");
  assert.ok(host.fetches.every((request) => request.headers.authorization === undefined));
});

/** Read markers in result order, hits before more. Identify more entries by source filename because they omit text. */
function markersOf(result: Extract<LibrarySearchResult, { hits: unknown }>): string[] {
  return [...result.hits.map((hit) => markerIn(hit.text)), ...(result.more ?? []).map((item) => markerIn(item.source))];
}

// Text deduplication

// Identical text across documents appears once, with copies in also capped at three. Distinct text is unaffected.
// Reducing limit does not change the prefix or its also entries because deduplication uses the same 50 candidates. No gateway calls are made.
test("chunks with the same text appear once and name the other copies", (t) => {
  const { dir, store } = setupSearch(t);
  const twins = ["twin-a", "twin-b"].map((name) => ({
    name,
    docId: ingestScoped(store, dir, name, "The shared lantern paragraph, copied word for word.\n").docId,
  }));
  const other = ingestScoped(store, dir, "other", "A different lantern paragraph.\n");
  const many = ["m1", "m2", "m3", "m4", "m5"].map(
    (name) => ingestScoped(store, dir, name, "Five copies of one beacon sentence.\n").docId,
  );

  const lantern = baseline(store);
  assert.equal(lantern.length, 2, "two distinct texts match lantern");
  const kept = lantern.find((hit) => hit.text.startsWith("The shared"));
  assert.ok(kept !== undefined);
  const copy = twins.find((twin) => twin.docId !== kept.docId);
  assert.ok(copy !== undefined && twins.some((twin) => twin.docId === kept.docId), "the kept hit is one of the twins");
  assert.deepEqual(kept.also, [{ docId: copy.docId, source: `notes/${copy.name}.md` }]);
  const single = lantern.find((hit) => hit.docId === other.docId);
  assert.ok(single !== undefined);
  assert.equal("also" in single, false, "a text with no copy has no also field");

  const beacon = baseline(store, ["beacon"]);
  assert.equal(beacon.length, 1, "five copies give one hit");
  const first = beacon[0];
  assert.ok(first !== undefined && first.also !== undefined);
  assert.equal(first.also.length, 3, "also lists at most three copies");
  const listed = new Set([first.docId, ...first.also.map((item) => item.docId)]);
  assert.equal(listed.size, 4, "the hit and its listed copies are four different documents");
  for (const docId of listed) assert.ok(many.includes(docId));

  const top = store.search({ scopes: ["user"], maxTier: "personal", queries: ["lantern"], limit: 1 }).hits;
  assert.deepEqual(top, lantern.slice(0, 1), "a smaller limit returns the same first hits, also included");
});

test("duplicates in the first 50 fused candidates leave room for later passages and rerank requests", async (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 15; i++) ingestScoped(store, dir, `copy-${i}`, "lantern beacon shared\n");
  for (let i = 15; i < 50; i++) ingestScoped(store, dir, `first-${i}`, `lantern beacon ${marker(i)}\n`);
  for (let i = 0; i < 14; i++) ingestScoped(store, dir, `backfill-${i}`, `telescope ${marker(i)} filler\n`);

  const prefix = baseline(store, ["lantern", "beacon"]);
  assert.equal(prefix.length, 36);
  const queries = ["lantern", "beacon", "telescope"];
  const hits = baseline(store, queries);
  assert.deepEqual(hits.slice(0, 36), prefix);
  assert.equal(hits.length, 50);
  assert.deepEqual(
    hits
      .slice(36)
      .map((hit) => hit.source)
      .sort(),
    Array.from({ length: 14 }, (_, i) => `notes/backfill-${i}.md`).sort(),
  );

  const query = { scopes: ["user"], maxTier: "open", queries, limit: 37 } as const;
  const small = store.search({ ...query, scopes: [...query.scopes] });
  assert.deepEqual(small.hits, hits.slice(0, 37));
  let calls = 0;
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: judgeFetch(() => {
      calls++;
      return 0.9;
    }),
  });
  const result = await finishLibrarySearch(startLibrarySearch(store, { ...query, scopes: ["user"] }, host.env), host);
  assert.equal(result.rerank.applied, true);
  // The limit of 37 has the judge score all thirty-seven, the first twenty and then the rest.
  assert.equal(calls, 37);
});

// Repeated text within one document is omitted rather than included in also, which lists other documents.
// The first two copies end in a blank line; the third ends in a single newline and is bytewise distinct, so two hits remain.
test("a passage repeated inside one document is listed once and not as its own copy", (t) => {
  const { dir, store } = setupSearch(t);
  const paragraph = `Repeated lantern boilerplate. ${"filler ".repeat(200)}`.trim();
  assert.ok(Buffer.byteLength(paragraph) > 1000, "two copies do not fit one chunk");
  ingestScoped(store, dir, "repeats", `${paragraph}\n\n${paragraph}\n\n${paragraph}\n`);
  const hits = baseline(store);
  assert.deepEqual(
    hits.map((hit) => hit.text),
    [`${paragraph}\n\n`, `${paragraph}\n`],
  );
  assert.ok(hits.every((hit) => !("also" in hit)));
});

// Reranking and filtering

// The fifth candidate receives the highest score and moves to first with relevance. Ties keep baseline order.
// Check the applied flag, candidate count, duration, token count, and one request per candidate with its question, title, heading path, passage, and prompt.
test("the candidate the judge scores highest moves to first place", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 8);
  const before = baseline(store);
  assert.equal(before.length, 8);
  const fifth = before[4];
  assert.ok(fifth !== undefined);
  let clock = 1_000;
  const host = gatewayHost(dir, { [markerIn(fifth.text)]: 0.951 }, { now: () => (clock += 125) });

  const result = await librarySearch(store, host);
  const expected = [fifth, ...before.filter((hit) => hit !== fifth)];
  assert.deepEqual(
    markersOf(result),
    expected.map((hit) => markerIn(hit.text)),
  );
  assert.deepEqual(result.hits[0], { ...fifth, relevance: 0.95 }, "the hit keeps every field and gains relevance");
  assert.deepEqual(
    result.hits.map((hit) => hit.relevance),
    [0.95, 0.6, 0.6],
  );
  assert.deepEqual(result.rerank, {
    applied: true,
    candidates: 8,
    underThreshold: 0,
    overLimit: 0,
    ms: 125,
    inputTokens: 8 * FAKE_INPUT_TOKENS,
  });
  assert.equal("confident" in result, false);

  const requests = judgeRequests(host);
  assert.deepEqual(
    requests.map((request) => markerIn(request.passage)).sort(),
    before.map((hit) => markerIn(hit.text)).sort(),
  );
  const sent = requests.find((request) => request.passage === fifth.text);
  assert.deepEqual(sent, {
    model: RERANK_DEFAULT_MODEL,
    query: "lantern",
    document: fifth.title,
    section: "",
    passage: fifth.text,
    question: "Passage p4 in state.passages contains the information needed to answer state.query",
  });
  assert.ok(
    host.fetches.every((fetch) => fetch.url === RERANK_DEFAULT_URL),
    "every request goes to the default gateway address",
  );
});

test("scores below the threshold are left out, and with none passing only the best weak locations come back", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 8);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const at = (i: number): string => before[i] ?? "";

  const some = await librarySearch(
    store,
    gatewayHost(dir, { [at(0)]: 0.9, [at(2)]: 0.7, [at(5)]: 0.5 }, { fallback: 0.49 }),
  );
  assert.deepEqual(markersOf(some), [at(0), at(2), at(5)], "0.5 passes, 0.49 does not");
  assert.equal("confident" in some, false);
  assert.deepEqual(some.more, []);
  assert.deepEqual(
    some.rerank.applied && [some.rerank.underThreshold, some.rerank.overLimit],
    [5, 0],
    "the five scored under the threshold are counted as such",
  );

  const scores: Record<string, number> = {};
  before.forEach((name, i) => {
    scores[name] = 0.1 + i * 0.01;
  });
  ingestScoped(store, dir, "private", "lantern lantern lantern", { tier: "personal" });
  const none = await librarySearch(store, gatewayHost(dir, scores), { widen: true });
  assert.deepEqual(markersOf(none), [at(7), at(6), at(5)], "the three highest scores, best first");
  assert.equal(none.confident, false);
  assert.equal(none.rerank.applied, true);
  assert.deepEqual(
    none.more?.map((hit) => hit.relevance),
    [0.17, 0.16, 0.15],
  );
  assert.deepEqual(none.hits, []);
  assert.ok(none.more?.every((hit) => !("text" in hit) && !("context" in hit)));
  assert.deepEqual(
    none.rerank.applied && [none.rerank.underThreshold, none.rerank.overLimit],
    [5, 0],
    "the five below the best three, all under the threshold, are counted",
  );
  const limited = await librarySearch(store, gatewayHost(dir, scores), { limit: 2 });
  assert.deepEqual(limited.hits, []);
  assert.deepEqual(limited.more, none.more?.slice(0, 2));
});

// Of six surviving results, hits carries three passages and more carries three locations without text.
// Use one location's docId, version, start, and end to read back its exact chunk.
test("three hits carry text and the rest are locations that readSection resolves", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 9);
  const before = baseline(store);
  const passing = Object.fromEntries(before.slice(0, 6).map((hit) => [markerIn(hit.text), 0.8]));
  const result = await librarySearch(store, gatewayHost(dir, passing, { fallback: 0.1 }));

  assert.equal(result.hits.length, 3);
  assert.ok(result.hits.every((hit) => typeof hit.text === "string" && hit.text.includes("lantern")));
  assert.ok(result.more !== undefined);
  assert.equal(result.more.length, 3);
  for (const [i, item] of result.more.entries()) {
    const original = before[3 + i];
    assert.ok(original !== undefined);
    assert.deepEqual(item, {
      docId: original.docId,
      version: original.version,
      scope: "user",
      title: original.title,
      source: original.source,
      ordinal: 0,
      section: -1,
      headings: [],
      start: original.start,
      end: original.end,
      score: original.score,
      matchedQueries: original.matchedQueries,
      relevance: 0.8,
    });
    const read = store.readSection({
      scopes: ["user"],
      maxTier: "personal",
      docId: item.docId,
      version: item.version,
      start: item.start,
      end: item.end,
    });
    assert.equal(read.text, original.text, "reading the location returns the chunk");
  }
});

// Use question only for reranking; full-text search still uses queries. Omitted or whitespace-only questions fall back to queries[0].
// Invalid questions report InvalidArgument.
test("the question goes to the judge and never into the full-text search", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 4);
  ingestScoped(store, dir, "umbrella", "umbrella weather only\n");
  const question = "灯笼在哪里？ umbrella";

  const asked = gatewayHost(dir);
  const withQuestion = await librarySearch(store, asked, { queries: ["lantern", "marker00"], question });
  assert.equal(judgeRequests(asked).length, 4);
  assert.ok(judgeRequests(asked).every((request) => request.query === question));
  assert.ok(
    judgeRequests(asked).every((request) => !request.passage.includes("umbrella")),
    "a word that is only in the question finds nothing",
  );
  assert.equal(withQuestion.hits.length + (withQuestion.more?.length ?? 0), 4);

  const plain = gatewayHost(dir);
  await librarySearch(store, plain, { queries: ["lantern", "marker00"] });
  assert.ok(judgeRequests(plain).every((request) => request.query === "lantern"));

  const blank = gatewayHost(dir);
  await librarySearch(store, blank, { question: "  \n" });
  assert.ok(judgeRequests(blank).every((request) => request.query === "lantern"));

  const host = gatewayHost(dir);
  const bad = (query: object) => () => startLibrarySearch(store, query as LibrarySearchQuery, host.env);
  const base = { scopes: ["user"], maxTier: "personal", queries: ["lantern"] };
  throwsStoreError(bad({ ...base, question: 7 }), "InvalidArgument");
  throwsStoreError(bad({ ...base, question: "\ud800" }), "InvalidArgument");
  throwsStoreError(bad({ ...base, question: "x".repeat(4097) }), "InvalidArgument");
  throwsStoreError(bad({ ...base, rerank: "no" }), "InvalidArgument");
  throwsStoreError(bad({ ...base, limit: 51 }), "InvalidArgument");
  throwsStoreError(bad({ ...base, project: "x" }), "InvalidArgument");
  assert.equal(host.fetches.length, 0);
});

// Connection failure, 401, and 404 each trigger fallback after one request: return limit passages in baseline order and report the specific reason.
test("an unreachable gateway, a 401 and a 404 each fall back after one request", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 6);
  const before = baseline(store);
  const cases: { reply: JudgeReply; reason: string }[] = [
    { reply: "refuse", reason: "the gateway is unreachable (ECONNREFUSED)" },
    { reply: { status: 401 }, reason: "the gateway rejected the key (HTTP 401)" },
    { reply: { status: 404 }, reason: "the gateway has no such model or path (HTTP 404)" },
  ];
  for (const { reply, reason } of cases) {
    const host = gatewayHost(dir, {}, { fallback: reply });
    const result = await librarySearch(store, host, { limit: 4 });
    assert.deepEqual(result, {
      hits: before.slice(0, 4),
      rerank: { applied: false, reason },
      stale: false,
      dropped: 0,
    });
    assert.equal(host.fetches.length, 1, `one request for: ${reason}`);
  }
});

// The overall deadline and failure of more than one fifth of candidates both trigger fallback.
// Use a hanging gateway with a longer per-request deadline for the first case, and three 500 responses out of ten for the second.
test("a rerank over its deadline or with more than a fifth of its calls failing falls back", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 10);
  const before = baseline(store);

  const slow = gatewayHost(dir, {}, { fallback: "hang" });
  const late = await librarySearch(store, { ...slow, rerankTimeouts: { callMs: 10_000, totalMs: 30 } });
  assert.deepEqual(late.rerank, { applied: false, reason: "timed out after 30 ms" });
  assert.deepEqual(late.hits, before.slice(0, 8));
  assert.equal("more" in late, false);

  let nth = 0;
  const flaky = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: judgeFetch(() => (nth++ >= 1 && nth <= 4 ? { status: 500 } : 0.9)),
  });
  const failed = await librarySearch(store, flaky);
  assert.deepEqual(failed.rerank, {
    applied: false,
    reason: "more than a fifth of the judge calls failed (3 of 10)",
  });
  assert.deepEqual(failed.hits, before.slice(0, 8));
  assert.ok(flaky.fetches.length <= 10);
});

// With a few failures, rerank the rest and keep each failed candidate in its original slot, even outside limit.
// Of 12 candidates with limit 5, the second returns 500 and the ninth times out; the remaining scores rise with original position.
test("with one or two calls failing the rest are reranked and the failed ones keep their rank", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 12);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const at = (i: number): string => before[i] ?? "";
  const scores: Record<string, JudgeReply> = {};
  before.forEach((name, i) => {
    scores[name] = 0.5 + i * 0.03;
  });
  scores[at(1)] = { status: 500 };
  scores[at(8)] = "hang";
  const host = gatewayHost(dir, scores);

  const result = await librarySearch(store, { ...host, rerankTimeouts: { callMs: 30, totalMs: 10_000 } }, { limit: 5 });
  assert.deepEqual(markersOf(result), [at(11), at(1), at(10), at(9), at(7)]);
  assert.deepEqual(
    result.hits.map((hit) => hit.relevance),
    [0.83, null, 0.8],
  );
  assert.deepEqual(
    result.more?.map((item) => item.relevance),
    [0.77, 0.71],
  );
  // Ten were scored; four of them are in the answer, so six are left out, all passing the threshold, by the limit. The
  // two failed calls are not counted.
  assert.deepEqual(result.rerank, {
    applied: true,
    candidates: 12,
    failed: 2,
    underThreshold: 0,
    overLimit: 6,
    ms: 0,
    inputTokens: 10 * FAKE_INPUT_TOKENS,
  });
  assert.equal(host.fetches.length, 2);
});

// Never send non-open text to the gateway. The personal note stays second with null relevance, and an all-private list makes no requests.
// Only the open document and personal note match both queries, so fusion puts them first. Assert the baseline tie-break by ID before reranking.
test("a chunk that is not open is never sent and keeps its rank", async (t) => {
  const { dir, store } = setupSearch(t);
  const ingest = (i: number, words: string, tier: Tier = "open") =>
    ingestScoped(store, dir, `doc-${marker(i)}`, `lantern ${words} ${marker(i)}\n`, { tier });
  for (let i = 0; i < 6; i++) ingest(i, "filler");
  ingest(6, "beacon");
  const note = ingest(7, "beacon", "personal");
  const queries = ["lantern", "beacon"];
  const before = baseline(store, queries);
  assert.equal(before.length, 8);
  assert.equal(before[1]?.docId, note.docId, "the personal note ranks second before reranking");

  const scores: Record<string, number> = {};
  before.forEach((hit, i) => {
    scores[markerIn(hit.text)] = 0.5 + i * 0.05;
  });
  const host = gatewayHost(dir, scores);
  const result = await librarySearch(store, host, { queries });
  assert.equal(result.hits[1]?.docId, note.docId, "it is still second");
  assert.equal(result.hits[1]?.relevance, null);
  assert.equal(result.hits[0]?.docId, before[7]?.docId, "the open chunks around it are reranked");
  assert.deepEqual(result.rerank, {
    applied: true,
    candidates: 7,
    underThreshold: 0,
    overLimit: 0,
    ms: 0,
    inputTokens: 7 * FAKE_INPUT_TOKENS,
  });
  assert.equal(host.fetches.length, 2);
  assert.ok(
    host.fetches.every((fetch) => !fetch.body.includes(marker(7))),
    "the personal note's text is in no request",
  );

  // Use a separate scope with only personal notes for the all-private case.
  const scope = `project:${newProjectId()}`;
  ingestScoped(store, dir, "private-a", "lantern private alpha\n", { scope, tier: "personal" });
  ingestScoped(store, dir, "private-b", "lantern private beta\n", { scope, tier: "personal" });
  const quiet = gatewayHost(dir);
  const personal = await librarySearch(store, quiet, { scopes: [scope] });
  assert.equal(personal.hits.length, 2);
  assert.deepEqual(personal.rerank, { applied: false, reason: "no open candidates" });
  assert.equal(quiet.fetches.length, 0);

  const nothing = await librarySearch(store, quiet, { queries: ["nosuchword"] });
  assert.deepEqual(nothing, {
    hits: [],
    rerank: { applied: false, reason: "no candidates" },
    stale: false,
    dropped: 0,
  });
  assert.equal(quiet.fetches.length, 0);
});

// AGENT_WHISKER_RERANK=off or rerank: false disables gateway calls, but still deduplicates and preserves store.search results.
test("with rerank switched off no request is sent and duplicates are still merged", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 3);
  ingestScoped(store, dir, "copy-a", "lantern copied passage\n");
  ingestScoped(store, dir, "copy-b", "lantern copied passage\n");
  const plain = store.search({ scopes: ["user"], maxTier: "personal", queries: ["lantern"], limit: 3 });
  const all = baseline(store);
  assert.equal(all.length, 4);
  assert.equal(all.filter((hit) => hit.also !== undefined).length, 1);

  for (const value of ["off", " OFF "]) {
    const host = gatewayHost(dir, {}, { env: { AGENT_WHISKER_RERANK: value } });
    const result = await librarySearch(store, host, { limit: 3 });
    assert.deepEqual(result, { ...plain, rerank: { applied: false, reason: "switched off" } });
    assert.equal(host.fetches.length, 0);
  }
  const host = gatewayHost(dir);
  const result = await librarySearch(store, host, { rerank: false });
  assert.deepEqual(result.hits, all);
  assert.deepEqual(result.rerank, { applied: false, reason: "switched off" });
  assert.equal(host.fetches.length, 0);

  // Other environment values leave reranking enabled.
  const on = gatewayHost(dir, {}, { env: { AGENT_WHISKER_RERANK: "on" } });
  assert.equal((await librarySearch(store, on)).rerank.applied, true);
});

// Read the address, model, and key from the environment. The key belongs only in request headers,
// not results, fallback reasons, or doctor output, even if the gateway echoes it.
test("the gateway key is sent in the request header and appears in no result", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestMarked(store, dir, 3);
  const key = "sekret-key-0123456789";
  const env = {
    AGENT_WHISKER_RERANK_KEY: key,
    AGENT_WHISKER_RERANK_URL: `http://user:${key}@gateway.test:9/judge?token=${key}`,
    AGENT_WHISKER_RERANK_MODEL: "custom/judge",
  };
  const leaky: Host["fetch"][] = [
    judgeFetch(() => 0.9),
    judgeFetch(() => ({ status: 401, body: `{"error":"bad key ${key}"}` })),
    judgeFetch(() => ({ status: 200, body: `not json ${key}` })),
    () => Promise.reject(new TypeError(`fetch failed for Bearer ${key}`, { cause: { code: `E ${key}` } })),
    () => {
      throw new Error(key);
    },
  ];
  for (const fetch of leaky) {
    const host = fakeHost({ homeDir: dir, env, fetch });
    const result = await librarySearch(store, host);
    assert.ok(host.fetches.length >= 1);
    for (const sent of host.fetches) {
      assert.equal(sent.headers.authorization, `Bearer ${key}`);
      assert.equal(sent.url, env.AGENT_WHISKER_RERANK_URL);
      assert.equal(sent.body.includes(key), false, "the key is not in the request body");
      assert.equal(JSON.parse(sent.body).model, "custom/judge");
    }
    assert.equal(JSON.stringify(result).includes(key), false, JSON.stringify(result.rerank));
    const probe = await probeRerank(fakeHost({ homeDir: dir, env, fetch }));
    assert.equal(JSON.stringify(probe).includes(key), false, JSON.stringify(probe));
    assert.notEqual(probe.state, "off");
    if (probe.state === "ok" || probe.state === "failed") assert.equal(probe.url, "http://gateway.test:9/judge");
  }
  // Report the error name rather than echoing a rejection code that is not a safe token.
  const rejected = await librarySearch(store, fakeHost({ homeDir: dir, env, fetch: leaky[3] as Host["fetch"] }));
  assert.deepEqual(rejected.rerank, { applied: false, reason: "the gateway is unreachable (TypeError)" });
});

// A disabled doctor probe makes no requests. Success reports elapsed time; errors and request timeouts report a failure reason.
test("the rerank probe reports off, a working gateway with its time, and a failing one with the reason", async (t) => {
  const { dir } = setupSearch(t);
  const off = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_RERANK: "off" }, fetch: judgeFetch(() => 0.9) });
  assert.deepEqual(await probeRerank(off), { state: "off" });
  assert.equal(off.fetches.length, 0);

  let clock = 0;
  const up = fakeHost({ homeDir: dir, env: TEST_RERANK_ENV, now: () => (clock += 210), fetch: judgeFetch(() => 0.94) });
  assert.deepEqual(await probeRerank(up), {
    state: "ok",
    ms: 210,
    url: RERANK_DEFAULT_URL,
    model: RERANK_DEFAULT_MODEL,
  });
  assert.equal(up.fetches.length, 1);
  const asked = judgeRequests(up)[0];
  assert.ok(asked !== undefined && asked.question === JUDGE_QUESTION);
  assert.ok(Buffer.byteLength(up.fetches[0]?.body ?? "") < 400, "the probe is a small made-up passage");

  const shown = { url: RERANK_DEFAULT_URL, model: RERANK_DEFAULT_MODEL };
  const down = fakeHost({ homeDir: dir, env: TEST_RERANK_ENV });
  assert.deepEqual(await probeRerank(down), {
    state: "failed",
    reason: "the gateway is unreachable (ECONNREFUSED)",
    ...shown,
  });
  const missing = fakeHost({ homeDir: dir, env: TEST_RERANK_ENV, fetch: judgeFetch(() => ({ status: 404 })) });
  assert.deepEqual(await probeRerank(missing), {
    state: "failed",
    reason: "the gateway has no such model or path (HTTP 404)",
    ...shown,
  });
  const odd = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: judgeFetch(() => ({ status: 200, body: '{"answers":{}}' })),
  });
  assert.deepEqual(await probeRerank(odd), {
    state: "failed",
    reason: "the gateway's answer was not a judge score",
    ...shown,
  });
  const silent = fakeHost({ homeDir: dir, env: TEST_RERANK_ENV, fetch: judgeFetch(() => "hang") });
  const probe = await probeRerank({ ...silent, rerankTimeouts: { callMs: 25 } });
  assert.deepEqual(probe, { state: "failed", reason: "the judge model did not answer within 25 ms", ...shown });
});

// Provenance and page reads

/** Synthetic extracted text for a three-page PDF. The second paragraph spans the first form feed without a blank line, and each page ends with one. */
const PAGE_ONE = `Quartz survey, page one. ${"granite ".repeat(60)}\n\nThe feldspar table starts on page one`;
const PAGE_TWO = `and continues on page two. ${"basalt ".repeat(60)}\n\n${"A long second-page paragraph about mica. ".repeat(40)}`;
const PAGE_THREE = `${"The third page is about obsidian. ".repeat(40)}\n`;
const PDF_TEXT = `${PAGE_ONE}\n\f${PAGE_TWO}\n\f${PAGE_THREE}\f`;

/** Independently compute the page at offset by counting preceding form feeds and adding one. */
function pageOfByte(text: string, offset: number): number {
  const before = Buffer.from(text).subarray(0, offset);
  return before.filter((byte) => byte === 0x0c).length + 1;
}

// PDF hits include version and pages, with distinct bounds for a cross-page chunk. Markdown has no pages.
// Calculate expected bounds independently using the first and last non-whitespace bytes.
test("hits of a PDF carry its version and physical pages, and a Markdown hit has no pages", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const pdf = ingestPdf(store, dir, "minerals", PDF_TEXT);
  const note = ingestScoped(store, dir, "note", "A feldspar note in Markdown.\n");
  const stored = wholeText(store, { scope: "user", docId: pdf.docId, maxTier: "open" });
  assert.equal(stored.split("\f").length - 1, 3, "the extracted text keeps one form feed per page");

  const hits = baseline(store, ["feldspar", "mica", "obsidian", "quartz"]);
  const ofPdf = hits.filter((hit) => hit.docId === pdf.docId);
  assert.ok(ofPdf.length >= 3, `the PDF gives several chunks: ${ofPdf.length}`);
  const bytes = Buffer.from(stored);
  for (const hit of ofPdf) {
    assert.equal(hit.version, pdf.version);
    const body = bytes.subarray(hit.start, hit.end).toString("utf8");
    const first = hit.start + (body.length - body.trimStart().length);
    const last = hit.start + Buffer.byteLength(body.trimEnd()) - 1;
    assert.deepEqual(
      hit.pages,
      [pageOfByte(stored, first), pageOfByte(stored, last)],
      `pages of [${hit.start}, ${hit.end})`,
    );
  }
  const spanning = ofPdf.find((hit) => hit.text.includes("starts on page one"));
  assert.deepEqual(spanning?.pages, [1, 2], "the chunk that crosses the page break has two page numbers");
  assert.ok(spanning?.text.includes("continues on page two"));
  assert.deepEqual(ofPdf.find((hit) => hit.text.includes("obsidian"))?.pages, [3, 3]);

  const ofNote = hits.find((hit) => hit.docId === note.docId);
  assert.ok(ofNote !== undefined);
  assert.equal(ofNote.version, note.version);
  assert.equal("pages" in ofNote, false);
});

// Reading by page returns that page's text and bounds. Reject out-of-range pages, pageless documents, and combinations with section or start.
// Byte-range reads still report pages for PDFs but not for Markdown, and maxBytes still truncates the output.
test("readSection reads one page of a PDF and refuses a page that does not exist", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const pdf = ingestPdf(store, dir, "minerals", PDF_TEXT);
  const note = ingestScoped(store, dir, "note", "# Note\n\nA feldspar note in Markdown.\n");
  const read = (docId: string, extra: object) =>
    store.readSection({ scopes: ["user"], maxTier: "open", docId, maxBytes: 100_000, ...extra });

  const expected = [`${PAGE_ONE}\n`, `${PAGE_TWO}\n`, PAGE_THREE];
  let offset = 0;
  for (const [i, text] of expected.entries()) {
    const page = read(pdf.docId, { page: i + 1 });
    assert.equal(page.text, text, `page ${i + 1}`);
    assert.deepEqual(page.pages, [i + 1, i + 1]);
    assert.equal(page.start, offset);
    assert.equal(page.end, offset + Buffer.byteLength(text));
    assert.equal(page.more, false);
    assert.equal(page.version, pdf.version);
    offset = page.end + 1;
  }

  const cut = read(pdf.docId, { page: 2, maxBytes: 64 });
  assert.equal(cut.more, true);
  assert.equal(cut.text, PAGE_TWO.slice(0, 64));
  assert.deepEqual(cut.pages, [2, 2]);
  const whole = read(pdf.docId, {});
  assert.deepEqual(whole.pages, [1, 3], "a range read of a PDF says which pages it covers");
  assert.deepEqual(read(pdf.docId, { start: cut.end, end: cut.end + 10 }).pages, [2, 2]);
  assert.equal("pages" in read(note.docId, {}), false);

  const outOfRange = throwsStoreError(() => read(pdf.docId, { page: 4 }), "InvalidArgument", { page: 4, pages: 3 });
  assert.match(outOfRange.message, /has 3 pages/);
  const noPages = throwsStoreError(() => read(note.docId, { page: 1 }), "InvalidArgument", { page: 1, pages: 0 });
  assert.match(noPages.message, /has no pages/);
  // Beside a page, a section is ignored; a byte range comes first and the page is ignored.
  assert.deepEqual(read(pdf.docId, { page: 1, section: 0 }).ignored, ["section"]);
  assert.deepEqual(read(pdf.docId, { page: 1, start: 0 }).ignored, ["page"]);
  assert.deepEqual(read(pdf.docId, { page: 1, end: 10 }).ignored, ["page"]);
  throwsStoreError(() => read(pdf.docId, { page: 0 }), "InvalidArgument");
  throwsStoreError(() => read(pdf.docId, { page: 1.5 }), "InvalidArgument");
});

// After a document update, a read pinned to the search hit's version returns the old text; an unpinned read returns the latest.
test("reading with the version a hit gave returns that version after the document changed", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  ingestPdf(store, dir, "minerals", PDF_TEXT);
  const hit = baseline(store, ["obsidian"])[0];
  assert.ok(hit !== undefined && hit.pages !== undefined);
  const changed = ingestPdf(store, dir, "minerals", "A rewritten first page.\n\fA rewritten second page.\n\f");
  assert.notEqual(changed.version, hit.version);

  const view = { scopes: ["user"], maxTier: "open" as const, docId: hit.docId };
  const old = store.readSection({ ...view, version: hit.version, start: hit.start, end: hit.end });
  assert.equal(old.text, hit.text);
  assert.deepEqual(old.pages, hit.pages);
  assert.equal(store.readSection({ ...view, version: hit.version, page: 3 }).text, PAGE_THREE);
  assert.equal(store.readSection({ ...view, page: 2 }).text, "A rewritten second page.\n");
  throwsStoreError(() => store.readSection({ ...view, page: 3 }), "InvalidArgument", { page: 3, pages: 2 });
});

// pdftotext writes U+0000 U+000C for a glyph named uni0000000c (as in some embedded plots). That form feed is text inside
// page two, not a page break: hits after it keep their physical page, and reading page two returns all of it.
test("a form feed inside a PDF page neither starts a page for hits nor splits a page read", (t: TestContext) => {
  const { dir, store } = setupSearch(t);
  const pageTwo = `Garnet figure axis \u0000\f\u0000x.\n\n${"Zircon notes after the figure. ".repeat(50)}\n\n`;
  const pages = [
    `${"Quartz notes on page one. ".repeat(50)}\n\n`,
    pageTwo,
    `${"Obsidian on page three. ".repeat(50)}\n\n`,
  ];
  const pdf = ingestPdf(store, dir, "figures", pages.map((page) => `${page}\f`).join(""));
  const read = (page: number) =>
    store.readSection({ scopes: ["user"], maxTier: "open", docId: pdf.docId, maxBytes: 100_000, page });
  for (const [i, text] of pages.entries()) {
    const page = read(i + 1);
    assert.equal(page.text, text, `page ${i + 1} is whole`);
    assert.deepEqual(page.pages, [i + 1, i + 1]);
  }
  throwsStoreError(() => read(4), "InvalidArgument", { page: 4, pages: 3 });

  const hits = baseline(store, ["zircon", "obsidian"]).filter((hit) => hit.docId === pdf.docId);
  const zircon = hits.filter((hit) => hit.text.includes("Zircon"));
  const obsidian = hits.filter((hit) => hit.text.includes("Obsidian"));
  assert.ok(zircon.length > 0 && obsidian.length > 0);
  for (const hit of zircon) assert.equal(hit.pages?.[1], 2, "text after the in-page form feed is on page two");
  for (const hit of obsidian) assert.deepEqual(hit.pages, [3, 3]);
});
