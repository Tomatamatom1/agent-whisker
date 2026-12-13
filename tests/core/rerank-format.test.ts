// Tests the rerank-server request format with synthetic documents and a fake rerank server: how the URL chooses it and
// refuses any URL of neither format, what its one request carries, ordering without a threshold, the pool of 20, the
// threshold variable, every fallback, document mode and the doctor probe. No test reaches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host } from "../../packages/core/src/host.ts";
import type { Tier } from "../../packages/core/src/ids.ts";
import {
  finishLibrarySearch,
  type LibrarySearchQuery,
  type LibrarySearchResult,
  probeRerank,
  startLibrarySearch,
} from "../../packages/core/src/rerank.ts";
import type { SearchHit } from "../../packages/core/src/search.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { FAKE_POOL_TOKENS, type RankReply, rankFetch, rankRequests, TEST_RANK_ENV } from "../helpers/fake-gateway.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

const RANK_URL = TEST_RANK_ENV.AGENT_WHISKER_RERANK_URL;
const RANK_MODEL = TEST_RANK_ENV.AGENT_WHISKER_RERANK_MODEL;
const BAD_THRESHOLD = "the threshold in AGENT_WHISKER_RERANK_THRESHOLD is not a number";
const UNREADABLE = "the rerank server's answer did not score every document";
const CHAT_ENV = {
  AGENT_WHISKER_RERANK_URL: "https://chat.test/chat/completions",
  AGENT_WHISKER_RERANK_MODEL: "test/chat",
};

const marker = (i: number): string => `marker${String(i).padStart(2, "0")}`;
const markerIn = (text: string): string => /marker\d\d/.exec(text)?.[0] ?? "";
const rounded = (score: number): number => Math.round(score * 100) / 100;

/** Ingest count documents from number from on, each one chunk under a title and a section, holding lantern and its marker. */
function ingestLamps(store: Store, dir: string, count: number, options: { from?: number; tier?: Tier } = {}): void {
  const from = options.from ?? 0;
  for (let i = from; i < from + count; i++) {
    ingestScoped(store, dir, `lamp-${marker(i)}`, `# Lamp ${i}\n\n## Wick care\n\nlantern ${marker(i)} filler\n`, {
      ...(options.tier === undefined ? {} : { tier: options.tier }),
    });
  }
}

/** The first 50 results in lexical order, as the search sends them before reranking. */
function baseline(store: Store, queries: string[] = ["lantern"]): SearchHit[] {
  return store.search({ scopes: ["user"], maxTier: "personal", queries, limit: 50 }).hits;
}

/** A fake host with a rerank server that scores each document by its marker, fallback (default 0) for the others. */
function rankHost(
  dir: string,
  scores: Record<string, number>,
  options: { fallback?: number; env?: Record<string, string> } = {},
): FakeHost {
  return fakeHost({
    homeDir: dir,
    env: { ...TEST_RANK_ENV, ...options.env },
    fetch: rankFetch((request) => request.documents.map((doc) => scores[markerIn(doc)] ?? options.fallback ?? 0)),
  });
}

/** Both library search phases, as the CLI and MCP run them, over the user scope at the personal tier. */
async function librarySearch(
  store: Store,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts" | "rerankKey">,
  query: Partial<LibrarySearchQuery> = {},
): Promise<LibrarySearchResult> {
  const full: LibrarySearchQuery = { scopes: ["user"], maxTier: "personal", queries: ["lantern"], ...query };
  return finishLibrarySearch(startLibrarySearch(store, full, host.env), host);
}

/** A passage-mode result; fails the test on a document-mode one. */
async function passages(
  store: Store,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts" | "rerankKey">,
  query: Partial<LibrarySearchQuery> = {},
): Promise<Extract<LibrarySearchResult, { hits: unknown }>> {
  const result = await librarySearch(store, host, query);
  assert.ok("hits" in result);
  return result;
}

/** Markers in result order, hits before more; more entries are told by their source, as they carry no text. */
function markersOf(result: Extract<LibrarySearchResult, { hits: unknown }>): string[] {
  return [...result.hits.map((hit) => markerIn(hit.text)), ...(result.more ?? []).map((item) => markerIn(item.source))];
}

// The last path segment, trailing slashes and any query string aside, picks the format; no other setting does. A URL of
// neither format is refused before anything is sent, with a reason that names both.
test("a URL whose last path segment is rerank gets the rerank format, and one of neither format is refused", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  for (const url of [
    "http://reranker.test/v1/rerank",
    "http://reranker.test/v2/rerank/",
    "http://reranker.test/rerank",
    "http://reranker.test/v1/rerank?api-version=1",
  ]) {
    const host = rankHost(dir, {}, { env: { AGENT_WHISKER_RERANK_URL: url } });
    const result = await passages(store, host);
    assert.equal(result.rerank.applied, true, `${url}: ${JSON.stringify(result.rerank)}`);
    assert.deepEqual(
      host.fetches.map((sent) => sent.url),
      [url],
    );
    assert.equal(rankRequests(host)[0]?.documents.length, 3);
  }
  for (const url of [
    "http://judge.test/v1/judge",
    "http://judge.test/v1/reranking",
    "http://judge.test/rerank/v1",
    "http://judge.test/v1/Rerank",
    "http://judge.test/v1/judge#choice",
    "not a url",
  ]) {
    const host = rankHost(dir, {}, { env: { AGENT_WHISKER_RERANK_URL: url } });
    const reason =
      "AGENT_WHISKER_RERANK_URL must be a chat endpoint (a path ending in /chat/completions) or a rerank server (a path ending in /rerank)";
    assert.deepEqual((await passages(store, host)).rerank, { applied: false, reason }, url);
    const probe = await probeRerank(host);
    assert.ok(probe.state === "failed" && probe.reason === reason, JSON.stringify(probe));
    assert.equal(host.fetches.length, 0, url);
  }
});

// Only open candidates leave the process, at most 20 of them, in lexical order, with the question once.
test("one request carries the question once and the first 20 open candidates as title, section and passage", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 24);
  ingestLamps(store, dir, 3, { from: 90, tier: "personal" });
  const open = baseline(store).filter((hit) => hit.tier === "open");
  assert.equal(open.length, 24);
  assert.ok(open.every((hit) => hit.headings.length > 0));

  const keyed = rankHost(dir, {}, { env: { AGENT_WHISKER_RERANK_KEY: "fake-key-123" } });
  const asked = await passages(store, keyed, { question: "Which lamp has the longest wick?" });
  assert.equal(asked.rerank.applied, true, JSON.stringify(asked.rerank));
  assert.deepEqual(rankRequests(keyed), [
    {
      model: RANK_MODEL,
      query: "Which lamp has the longest wick?",
      documents: open.slice(0, 20).map((hit) => `${hit.title}\n${hit.headings.join(" > ")}\n${hit.text}`),
    },
  ]);
  assert.equal(keyed.fetches[0]?.headers.authorization, "Bearer fake-key-123");
  assert.equal(keyed.fetches[0]?.body.includes("fake-key-123"), false);
  // Unscored personal notes inside the first 8 keep their slots, so the limit leaves out that many more scored ones.
  const personalInFirst8 = baseline(store)
    .slice(0, 8)
    .filter((hit) => hit.tier !== "open").length;
  assert.deepEqual(asked.rerank, {
    applied: true,
    candidates: 20,
    underThreshold: 0,
    overLimit: 12 + personalInFirst8,
    ms: 0,
    inputTokens: FAKE_POOL_TOKENS,
    unsent: 4,
  });

  const plain = rankHost(dir, {});
  await passages(store, plain);
  assert.equal(rankRequests(plain)[0]?.query, "lantern", "without a question, queries[0]");
  assert.equal(plain.fetches[0]?.headers.authorization, undefined);
  for (const sent of rankRequests(plain)[0]?.documents ?? []) assert.doesNotMatch(sent, /marker9\d/);

  // A chunk with no section keeps the empty middle line.
  ingestScoped(store, dir, "solitary", "solitary wick filler\n");
  const bare = rankHost(dir, {});
  await passages(store, bare, { queries: ["solitary"] });
  const [hit] = baseline(store, ["solitary"]);
  assert.ok(hit !== undefined);
  assert.deepEqual(rankRequests(bare)[0]?.documents, [`${hit.title}\n\n${hit.text}`]);
});

// Without a threshold every scored candidate is kept and ordered by score, whatever its sign; nothing is unsure.
test("without a threshold the server's scores order every sent candidate, negative ones too, and none is dropped", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 12);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const scores: Record<string, number> = {};
  before.forEach((name, i) => {
    scores[name] = -0.9 + i * 0.05;
  });
  const result = await passages(store, rankHost(dir, scores));
  assert.deepEqual(markersOf(result), [...before].reverse().slice(0, 8));
  assert.deepEqual(
    result.hits.map((hit) => hit.relevance),
    [11, 10, 9].map((i) => rounded(-0.9 + i * 0.05)),
  );
  assert.equal("confident" in result, false);
  assert.deepEqual(result.rerank, {
    applied: true,
    candidates: 12,
    underThreshold: 0,
    overLimit: 4,
    ms: 0,
    inputTokens: FAKE_POOL_TOKENS,
  });
});

// A rerank server scores (query, passage) pairs on its own, so a deeper pool is one request, not batches of 20;
// candidates past the pool keep out of the result and are counted in unsent.
test("rerankPool alone determines how many eligible passages go to the server", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 50);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const scores: Record<string, number> = {};
  before.forEach((name, i) => {
    scores[name] = i / 100;
  });

  const host = rankHost(dir, scores);
  const deeper = await passages(store, host, { limit: 25, rerankPool: 25 });
  const wide = rankHost(dir, scores);
  const wideResult = await passages(store, wide, { limit: 50 });
  assert.deepEqual(
    rankRequests(wide).map((request) => request.documents.length),
    [20],
  );
  assert.equal(wideResult.hits.length + (wideResult.more?.length ?? 0), 50);
  const small = rankHost(dir, scores);
  const first = await passages(store, small, { limit: 1, rerankPool: 25 });
  assert.deepEqual(rankRequests(small), rankRequests(host));
  assert.equal(first.hits[0]?.docId, deeper.hits[0]?.docId);
  for (const rerankPool of [0, 51, NaN, 1.2, null]) {
    assert.throws(
      () =>
        startLibrarySearch(
          store,
          {
            scopes: ["user"],
            maxTier: "open",
            queries: ["x"],
            rerankPool: rerankPool as number,
          },
          {},
        ),
      /rerankPool/,
    );
  }
  assert.deepEqual(
    rankRequests(host).map((request) => request.documents.map(markerIn)),
    [before.slice(0, 25)],
  );
  assert.deepEqual(markersOf(deeper), before.slice(0, 25).reverse());
  assert.ok((deeper.more ?? []).every((item) => item.relevance !== null));
  assert.deepEqual(deeper.rerank, {
    applied: true,
    candidates: 25,
    underThreshold: 0,
    overLimit: 0,
    ms: 0,
    inputTokens: FAKE_POOL_TOKENS,
    unsent: 25,
  });

  const few = await passages(store, rankHost(dir, scores));
  assert.deepEqual(markersOf(few), before.slice(12, 20).reverse());
  assert.deepEqual(few.rerank, {
    applied: true,
    candidates: 20,
    underThreshold: 0,
    overLimit: 12,
    ms: 0,
    inputTokens: FAKE_POOL_TOKENS,
    unsent: 30,
  });
});

// The shared hit is 56th on both lists.
test("deep changes lexical recall independently of display and scoring budgets", async (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 55; i++) {
    ingestScoped(store, dir, `deepone-${i}`, `deepone deepone deepone unique${i}\n`);
    ingestScoped(store, dir, `deeptwo-${i}`, `deeptwo deeptwo deeptwo unique${i}\n`);
  }
  const both = ingestScoped(store, dir, "both", "deepone deeptwo filler marker77\n").docId;
  const queries = ["deepone", "deeptwo"];
  const off = fakeHost({ homeDir: dir, env: {} });
  const usual = await passages(store, off, { queries });
  assert.ok(usual.hits.every((hit) => hit.docId !== both));
  const asked = await passages(store, off, { queries, limit: 50 });
  assert.deepEqual(asked.hits.slice(0, usual.hits.length), usual.hits);
  assert.ok(asked.hits.every((hit) => hit.docId !== both));
  const deep = await passages(store, off, { queries, deep: true, limit: 1 });
  assert.equal(deep.hits[0]?.docId, both);

  const judged = await passages(store, rankHost(dir, { marker77: 0.9 }), {
    queries,
    deep: true,
    limit: 1,
    rerankPool: 21,
  });
  assert.equal(judged.hits[0]?.docId, both);
  assert.equal(judged.rerank.applied && judged.rerank.candidates, 21);
  assert.equal(judged.rerank.applied && judged.rerank.unsent, 29);
});

// A set threshold drops candidates below it; unset or blank, the rerank format has none.
test("AGENT_WHISKER_RERANK_THRESHOLD drops candidates below it", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 6);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const split: Record<string, number> = {};
  before.forEach((name, i) => {
    split[name] = i < 2 ? 0.3 : -0.2;
  });

  const cut = await passages(store, rankHost(dir, split, { env: { AGENT_WHISKER_RERANK_THRESHOLD: "0.1" } }));
  assert.deepEqual(markersOf(cut), before.slice(0, 2));
  assert.equal("confident" in cut, false);
  assert.deepEqual(
    [cut.rerank.applied && cut.rerank.underThreshold, cut.rerank.applied && cut.rerank.overLimit],
    [4, 0],
  );

  const unsure = await passages(
    store,
    rankHost(dir, {}, { fallback: 0.3, env: { AGENT_WHISKER_RERANK_THRESHOLD: " 0.5 " } }),
  );
  assert.equal(unsure.confident, false);
  assert.deepEqual(unsure.hits, []);
  assert.deepEqual(markersOf(unsure), before.slice(0, 3));
  assert.deepEqual(
    [unsure.rerank.applied && unsure.rerank.underThreshold, unsure.rerank.applied && unsure.rerank.overLimit],
    [3, 0],
  );

  for (const env of [{}, { AGENT_WHISKER_RERANK_THRESHOLD: "  " }]) {
    const none = await passages(store, rankHost(dir, {}, { fallback: -0.2, env }));
    assert.equal("confident" in none, false, "the rerank format has no threshold");
    assert.equal(none.hits.length + (none.more?.length ?? 0), 6);
  }
});

// A threshold that is not a number stops reranking before anything is sent, in searches and in the doctor probe.
test("a threshold that is not a number falls back and sends nothing", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 4);
  const before = baseline(store);
  for (const value of ["abc", "0.5x", "Infinity", "NaN", "1,5"]) {
    for (const env of [TEST_RANK_ENV, CHAT_ENV]) {
      const host = fakeHost({
        homeDir: dir,
        env: { ...env, AGENT_WHISKER_RERANK_THRESHOLD: value },
        fetch: rankFetch((request) => request.documents.map(() => 0.9)),
      });
      const result = await passages(store, host);
      assert.deepEqual(result, {
        hits: before.slice(0, 8),
        rerank: { applied: false, reason: BAD_THRESHOLD },
        stale: false,
        dropped: 0,
      });
      assert.deepEqual(await probeRerank(host), {
        state: "failed",
        reason: BAD_THRESHOLD,
        url: env.AGENT_WHISKER_RERANK_URL,
        model: env.AGENT_WHISKER_RERANK_MODEL,
      });
      assert.equal(host.fetches.length, 0, `${value}: nothing sent`);
    }
  }
});

// Any answer that does not give one finite score per document, each index once, falls back to the lexical order.
test("an answer that does not score every document falls back with the reason", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 4);
  const before = baseline(store);
  const results = (items: unknown[]) => JSON.stringify({ results: items });
  const scored = (index: unknown, score: unknown) => ({ index, relevance_score: score });
  for (const body of [
    "not json",
    "{}",
    '{"results":{}}',
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3)]),
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3), scored(4, 0.4)]),
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3), scored(2, 0.4)]),
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3), scored(-1, 0.4)]),
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3), scored(1.5, 0.4)]),
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3), scored(3, "0.4")]),
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3), scored(3, null)]),
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3), { index: 3 }]),
    results([scored(0, 0.1), scored(1, 0.2), scored(2, 0.3), 3]),
    '{"results":[{"index":0,"relevance_score":0.1},{"index":1,"relevance_score":0.2},{"index":2,"relevance_score":0.3},{"index":3,"relevance_score":1e999}]}',
    JSON.stringify({ data: [0, 1, 2, 3].map((index) => scored(index, 0.5)) }),
    JSON.stringify([0, 1, 2, 3].map((index) => ({ index, score: 0.5 }))),
  ]) {
    const host = fakeHost({ homeDir: dir, env: TEST_RANK_ENV, fetch: rankFetch(() => ({ status: 200, body })) });
    const result = await passages(store, host);
    assert.deepEqual(
      result,
      { hits: before.slice(0, 8), rerank: { applied: false, reason: UNREADABLE }, stale: false, dropped: 0 },
      body,
    );
    assert.equal(host.fetches.length, 1);
  }
});

// Statuses and refused connections give the reasons the gateway gives today.
test("a 4xx, a 5xx or a refused connection falls back with today's reasons", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 4);
  const before = baseline(store);
  for (const [reply, reason] of [
    [{ status: 401 }, "the gateway rejected the key (HTTP 401)"],
    [{ status: 403 }, "the gateway rejected the key (HTTP 403)"],
    [{ status: 404 }, "the gateway has no such model or path (HTTP 404)"],
    [{ status: 422 }, "the gateway answered HTTP 422"],
    [{ status: 503 }, "the gateway answered HTTP 503"],
    ["refuse", "the gateway is unreachable (ECONNREFUSED)"],
  ] as [RankReply, string][]) {
    const host = fakeHost({ homeDir: dir, env: TEST_RANK_ENV, fetch: rankFetch(() => reply) });
    const result = await passages(store, host);
    assert.deepEqual(result, {
      hits: before.slice(0, 8),
      rerank: { applied: false, reason },
      stale: false,
      dropped: 0,
    });
    assert.equal(host.fetches.length, 1);
  }
});

// The one request has one deadline, the total one (not the gateway's per-request one), and is aborted when it passes.
test("a server that does not answer within the deadline falls back and its request is aborted", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 4);
  const before = baseline(store);
  let signal: AbortSignal | undefined;
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RANK_ENV,
    fetch: (_url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    },
  });
  const result = await passages(store, { ...host, rerankTimeouts: { callMs: 5, totalMs: 40 } });
  assert.deepEqual(result, {
    hits: before.slice(0, 8),
    rerank: { applied: false, reason: "timed out after 40 ms" },
    stale: false,
    dropped: 0,
  });
  assert.equal(signal?.aborted, true, "the request is aborted at the deadline");
});

// Document mode scores the first 20 open documents in one request and, without a threshold, is never unsure.
test("document mode through the rerank format orders documents by the server's scores", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 5);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const scores: Record<string, number> = {};
  before.forEach((name, i) => {
    scores[name] = -0.5 + i / 10;
  });
  const host = rankHost(dir, scores);
  const result = await librarySearch(store, host, { group: "document" });
  assert.ok("documents" in result);
  assert.deepEqual(
    result.documents.map((entry) => markerIn(entry.source)),
    [...before].reverse(),
  );
  assert.deepEqual(
    result.documents.map((entry) => entry.relevance),
    [4, 3, 2, 1, 0].map((i) => rounded(-0.5 + i / 10)),
  );
  assert.equal("confident" in result, false);
  assert.deepEqual(result.rerank, {
    applied: true,
    candidates: 5,
    overLimit: 0,
    ms: 0,
    inputTokens: FAKE_POOL_TOKENS,
  });
  assert.equal(host.fetches.length, 1);
});

// The probe sends the synthetic passage as one document and says which format answered.
test("the doctor probe sends one made-up document and names the rerank format", async (t) => {
  const { dir } = setupSearch(t);
  let clock = 0;
  const up = fakeHost({
    homeDir: dir,
    env: TEST_RANK_ENV,
    now: () => (clock += 120),
    fetch: rankFetch((request) => request.documents.map(() => 0.42)),
  });
  assert.deepEqual(await probeRerank(up), { state: "ok", ms: 120, url: RANK_URL, model: RANK_MODEL, format: "rerank" });
  assert.deepEqual(rankRequests(up), [
    {
      model: RANK_MODEL,
      query: "What color is the sky?",
      documents: ["Weather\nSky\nOn a clear day, the sky is blue."],
    },
  ]);

  const shown = { url: RANK_URL, model: RANK_MODEL };
  const odd = fakeHost({
    homeDir: dir,
    env: TEST_RANK_ENV,
    fetch: rankFetch(() => ({ status: 200, body: '{"results":[]}' })),
  });
  assert.deepEqual(await probeRerank(odd), { state: "failed", reason: UNREADABLE, ...shown });
  const silent = fakeHost({ homeDir: dir, env: TEST_RANK_ENV, fetch: rankFetch(() => "hang") });
  assert.deepEqual(await probeRerank({ ...silent, rerankTimeouts: { callMs: 5_000, totalMs: 25 } }), {
    state: "failed",
    reason: "the judge model did not answer within 25 ms",
    ...shown,
  });
});

// The key reaches a rerank server as it reaches the gateway (keyOf): the environment's when it is set, an empty one
// sending none, otherwise the key store's through Host.rerankKey; a key store that cannot be read sends nothing.
test("a rerank server gets the key store's key when the environment sets none", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  const before = baseline(store);
  const kept = (env: Record<string, string>, rerankKey: () => string | null) => {
    const plain = rankHost(dir, {}, { env });
    return { plain, host: { ...plain, rerankKey } };
  };

  const stored = kept({}, () => "made-up-stored-key");
  assert.equal((await passages(store, stored.host)).rerank.applied, true);
  assert.equal((await probeRerank(stored.host)).state, "ok");
  assert.deepEqual(
    stored.plain.fetches.map((sent) => sent.headers.authorization),
    ["Bearer made-up-stored-key", "Bearer made-up-stored-key"],
  );

  const empty = kept({ AGENT_WHISKER_RERANK_KEY: "" }, () => "made-up-stored-key");
  await passages(store, empty.host);
  assert.equal(empty.plain.fetches[0]?.headers.authorization, undefined, "an empty environment key sends none");

  const broken = kept({}, () => {
    throw new Error("made-up key store failure");
  });
  const reason = "the gateway key could not be read from the key store";
  assert.deepEqual(await passages(store, broken.host), {
    hits: before.slice(0, 8),
    rerank: { applied: false, reason },
    stale: false,
    dropped: 0,
  });
  assert.deepEqual(await probeRerank(broken.host), { state: "failed", reason, url: RANK_URL, model: RANK_MODEL });
  assert.equal(broken.plain.fetches.length, 0);
});
