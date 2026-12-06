// Tests the rerank-server request format with synthetic documents and a fake rerank server: how the
// URL chooses it, what its one request carries, ordering without a threshold, the pool of 20, the threshold variable
// in both formats, every fallback, document mode and the doctor probe. No test reaches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host, HostFetch } from "../../packages/core/src/host.ts";
import type { Tier } from "../../packages/core/src/ids.ts";
import {
  finishLibrarySearch,
  type LibrarySearchQuery,
  type LibrarySearchResult,
  probeRerank,
  RERANK_ENV,
  startLibrarySearch,
} from "../../packages/core/src/rerank.ts";
import type { SearchHit } from "../../packages/core/src/search.ts";
import type { Store } from "../../packages/core/src/store.ts";
import {
  FAKE_POOL_TOKENS,
  type RankReply,
  rankFetch,
  rankRequests,
  TEST_RANK_ENV,
  TEST_RERANK_ENV,
} from "../helpers/fake-gateway.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

const RANK_URL = TEST_RANK_ENV.AGENT_WHISKER_RERANK_URL;
const RANK_MODEL = TEST_RANK_ENV.AGENT_WHISKER_RERANK_MODEL;
const BAD_THRESHOLD = "the threshold in AGENT_WHISKER_RERANK_THRESHOLD is not a number";
const UNREADABLE = "the rerank server's answer did not score every document";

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

type GatewayBatch = {
  model: string;
  state: { query: string; passages: Record<string, { document: string; section: string; passage: string }> };
  questions: Record<string, { type: string; instructions: string; criteria?: Record<string, string> }>;
};

function batchFetch(score: (key: string) => number, finals?: (keys: string[]) => unknown): HostFetch {
  return async (_url, { body }) => {
    const batch: GatewayBatch = JSON.parse(body);
    const keys = Object.keys(batch.state.passages);
    if (batch.questions.best) {
      return Response.json({ answers: { best: finals?.(keys) }, usage: { input_tokens: 17 } });
    }
    return Response.json({
      answers: Object.fromEntries(keys.map((key) => [key, { noul: score(key) }])),
      usage: { input_tokens: 41 },
    });
  };
}

test("gateway batches only the first 20 passages and compares the best eight plus none", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 50);
  const before = baseline(store);
  const question = `${"界".repeat(1365)}?`;
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: batchFetch(
      (key) => (key === "p12" ? 0.99 : 0.97),
      (keys) => ({
        choice: "p6",
        probabilities: { ...Object.fromEntries(keys.map((key) => [key, key === "p6" ? 0.86 : 0.02])), none: 0 },
      }),
    ),
  });
  const result = await passages(store, host, { question, limit: 20 });
  assert.deepEqual(result.rerank, {
    applied: true,
    candidates: 20,
    underThreshold: 0,
    overLimit: 0,
    ms: 0,
    inputTokens: 58,
    unsent: 30,
  });
  assert.equal(host.fetches.length, 2);
  const first = Object.fromEntries(
    before.slice(0, 20).map((hit, index) => [
      `p${index}`,
      {
        document: hit.title,
        section: hit.headings.join(" > "),
        passage: hit.text,
      },
    ]),
  );
  const finalists = ["p12", "p0", "p1", "p2", "p3", "p4", "p5", "p6"];
  const requests = host.fetches.map((sent) => {
    assert.equal(sent.url, TEST_RERANK_ENV.AGENT_WHISKER_RERANK_URL);
    assert.equal(sent.body.split(question).length, 2);
    return JSON.parse(sent.body);
  });
  assert.deepEqual(requests, [
    {
      model: TEST_RERANK_ENV.AGENT_WHISKER_RERANK_MODEL,
      state: { query: question, passages: first },
      questions: Object.fromEntries(
        Object.keys(first).map((key) => [
          key,
          {
            type: "noul",
            instructions: `Passage ${key} in state.passages contains the information needed to answer state.query`,
          },
        ]),
      ),
    },
    {
      model: TEST_RERANK_ENV.AGENT_WHISKER_RERANK_MODEL,
      state: { query: question, passages: Object.fromEntries(finalists.map((key) => [key, first[key]])) },
      questions: {
        best: {
          type: "choice",
          instructions:
            "Select the single passage in state.passages that most completely and authoritatively answers state.query, or 'none' if no passage answers it.",
          criteria: {
            ...Object.fromEntries(finalists.map((key) => [key, `Passage ${key} answers state.query`])),
            none: "No passage in state.passages contains the information needed to answer state.query",
          },
        },
      },
    },
  ]);
  assert.deepEqual(Object.keys(requests[1]?.state.passages ?? {}), finalists);
  const ranked = [...result.hits, ...(result.more ?? [])];
  assert.equal(ranked[0]?.docId, before[6]?.docId);
  // The thirty candidates the judge did not read are counted in unsent and are not in the result.
  assert.equal(ranked.length, 20);
  assert.ok(ranked.every(({ relevance }) => relevance !== null));
});

test("gateway skips choice in document mode and when fewer than two scores pass", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  for (const group of [undefined, "document"] as const) {
    const host = fakeHost({
      homeDir: dir,
      env: TEST_RERANK_ENV,
      fetch: batchFetch((key) => (group === "document" || key === "p2" ? 0.97 : 0.49)),
    });
    const result = await librarySearch(store, host, group ? { group } : {});
    assert.equal(host.fetches.length, 1);
    assert.equal(result.rerank.applied && result.rerank.inputTokens, 41);
    assert.equal("documents" in result ? result.documents.length : result.hits.length, group ? 3 : 1);
  }
});

test("gateway choice keeps passing finalists and ranks its winner first even at the threshold ceiling", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  const before = baseline(store);
  for (const threshold of [0.95, 1]) {
    const host = fakeHost({
      homeDir: dir,
      env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_THRESHOLD: String(threshold) },
      fetch: batchFetch(
        () => Math.max(0.97, threshold),
        () => ({ choice: "p2", probabilities: { p0: 0.3333, p1: 0.3333, p2: 0.3334, none: 0 } }),
      ),
    });
    const result = await passages(store, host);
    assert.equal(result.hits[0]?.docId, before[2]?.docId);
    assert.equal(result.hits.length, 3);
    assert.ok(
      result.hits.every(({ relevance }) => typeof relevance === "number" && relevance >= threshold && relevance <= 1),
    );
    assert.equal(host.fetches.length, 2);
  }
});

// A none verdict, dominant or not, is the final's answer: every passing passage goes under the threshold (at most
// 0.98 of it) and the answer is unsure. A weaker none once kept the finalists (and raised them), which made a pool the
// final rejected look answered.
test("a none verdict demotes every passing passage under the threshold, a weaker none included", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  for (const none of [0.5, 0.79, 0.8, 1]) {
    const host = fakeHost({
      homeDir: dir,
      env: TEST_RERANK_ENV,
      fetch: batchFetch(
        () => 0.97,
        () => ({ choice: "none", probabilities: { none, p0: (1 - none) / 2, p1: (1 - none) / 2 } }),
      ),
    });
    const result = await passages(store, host);
    assert.equal(result.confident, false);
    const demoted = rounded(Math.min(0.5 * 0.98, 0.97 * (1 - none)));
    assert.deepEqual(result.hits, []);
    assert.deepEqual(
      result.more?.map((hit) => hit.relevance),
      [demoted, demoted],
    );
    assert.equal(result.rerank.applied && result.rerank.inputTokens, 58);
  }
});

test("the selected answer leads even when its raw score is lower; probabilities order the runners-up", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  const before = baseline(store);
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: batchFetch(
      (key) => (key === "p2" ? 0.55 : 0.99),
      () => ({ choice: "p2", probabilities: { p0: 0.1, p1: 0.44, p2: 0.46, none: 0 } }),
    ),
  });
  const result = await passages(store, host);
  assert.deepEqual(
    result.hits.map(({ docId }) => docId),
    [before[2]?.docId, before[1]?.docId, before[0]?.docId],
  );
  const [winner, second, third] = result.hits.map(({ relevance }) => relevance);
  assert.ok(typeof winner === "number" && typeof second === "number" && typeof third === "number");
  assert.ok(winner >= second && second > third && third >= 0.5);
});

test("gateway never sends private passages and preserves their lexical slots across both stages", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 6);
  ingestLamps(store, dir, 2, { from: 90, tier: "personal" });
  const before = baseline(store);
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: batchFetch(
      () => 0.97,
      (keys) => ({
        choice: "p5",
        probabilities: { ...Object.fromEntries(keys.map((key) => [key, Number(key === "p5")])), none: 0 },
      }),
    ),
  });
  const result = await passages(store, host);
  assert.equal(host.fetches.length, 2);
  for (const { body } of host.fetches) {
    assert.doesNotMatch(body, /marker9\d/);
    assert.equal(Object.keys(JSON.parse(body).state.passages).length, 6);
  }
  const ranked = [...result.hits, ...(result.more ?? [])];
  before.forEach((hit, index) => {
    if (hit.tier === "open") return;
    assert.equal(ranked[index]?.docId, hit.docId);
    assert.equal(ranked[index]?.relevance, null);
  });
});

test("an invalid or unimplemented choice keeps the independently valid noul scores", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const before = baseline(store);
  for (const invalid of [
    undefined,
    { noul: 1 },
    { choice: "p1" },
    { choice: "foreign", probabilities: { p0: 0, p1: 1, none: 0 } },
    { choice: "p1", probabilities: [] },
    { choice: "p1", probabilities: { p1: 1, none: 0 } },
    { choice: "none", probabilities: { p0: -1, p1: 0, none: 1 } },
    { choice: "p1", probabilities: { p0: 0, p1: 1, none: "0" } },
  ]) {
    const host = fakeHost({
      homeDir: dir,
      env: TEST_RERANK_ENV,
      fetch: batchFetch(
        (key) => (key === "p1" ? 0.98 : 0.96),
        () => invalid,
      ),
    });
    const result = await passages(store, host);
    assert.equal(host.fetches.length, 2);
    assert.equal(result.rerank.applied && result.rerank.inputTokens, 41);
    assert.deepEqual(
      result.hits.map(({ docId, relevance }) => [docId, relevance]),
      [
        [before[1]?.docId, 0.98],
        [before[0]?.docId, 0.96],
      ],
    );
  }
});

test("doctor keeps its single-passage gateway probe, not a tournament", async (t) => {
  const { dir } = setupSearch(t);
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: async () => Response.json({ answers: { a: { noul: 0 } } }),
  });
  assert.equal((await probeRerank(host)).state, "ok");
  assert.deepEqual(
    host.fetches.map(({ body }) => JSON.parse(body)),
    [
      {
        model: TEST_RERANK_ENV.AGENT_WHISKER_RERANK_MODEL,
        state: {
          query: "What color is the sky?",
          document: "Weather",
          section: "Sky",
          passage: "On a clear day, the sky is blue.",
        },
        questions: {
          a: { type: "noul", instructions: "The passage contains the information needed to answer the query" },
        },
      },
    ],
  );
});

test("#choice strips the fragment and sends only choice slices and a final; doctor still sends its single noul", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 21);
  const before = baseline(store);
  const url = "https://judge.test/v1/systemone";
  const calls: string[][] = [];
  const host = fakeHost({
    homeDir: dir,
    env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_URL: `${url}#choice` },
    fetch: async (sentUrl, { body }) => {
      assert.equal(sentUrl, url);
      const batch: GatewayBatch = JSON.parse(body);
      assert.deepEqual(Object.keys(batch.questions), ["best"]);
      assert.equal(batch.questions.best?.type, "choice");
      const keys = Object.keys(batch.state.passages);
      calls.push(keys);
      const choice = keys.includes("p13") ? "p13" : keys[0];
      return Response.json({
        answers: {
          best: {
            choice,
            probabilities: Object.fromEntries([...keys, "none"].map((key) => [key, key === choice ? 1 : 0])),
          },
        },
      });
    },
  });
  const result = await passages(store, host);
  assert.deepEqual(
    calls.map((keys) => keys.length),
    [10, 10, 2],
  );
  assert.equal(result.hits[0]?.docId, before[13]?.docId);
  for (const fragment of ["CHOICE", "other"]) {
    const probe = fakeHost({
      homeDir: dir,
      env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_URL: `${url}#${fragment}` },
      fetch: async (target, init) => {
        assert.equal(target, url);
        assert.equal(JSON.parse(init.body).questions.a.type, "noul");
        return Response.json({ answers: { a: { noul: 0.8 } } });
      },
    });
    assert.equal((await probeRerank(probe)).state, "ok");
  }
});

test("when a local systemone server rejects multi-question noul with HTTP 500, choice slices rank the pool", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 15);
  const before = baseline(store);
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: async (_url, { body }) => {
      const batch: GatewayBatch = JSON.parse(body);
      if (!batch.questions.best) return new Response("batch overflow", { status: 500 });
      const keys = Object.keys(batch.state.passages);
      const chosen = keys.includes("p13") ? "p13" : (keys[0] ?? "none");
      return Response.json({
        answers: {
          best: {
            choice: chosen,
            probabilities: {
              ...Object.fromEntries(keys.map((key) => [key, key === chosen ? 0.9 : 0.01])),
              none: 0,
            },
          },
        },
        usage: { input_tokens: 20 },
      });
    },
  });
  const result = await passages(store, host);
  assert.equal(result.rerank.applied, true);
  assert.equal(result.rerank.applied && result.rerank.inputTokens, 60);
  assert.equal(host.fetches.length, 4, "1 failed noul batch + 2 choice slices + 1 choice final");
  assert.equal(result.hits[0]?.docId, before[13]?.docId);

  const down = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: async () => new Response("server down", { status: 500 }),
  });
  assert.deepEqual((await passages(store, down)).rerank, { applied: false, reason: "the gateway answered HTTP 500" });
});

// The last path segment, trailing slashes and any query string aside, picks the format; no other setting does.
test("a URL whose last path segment is rerank gets the rerank format, any other the gateway's", async (t) => {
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
  ]) {
    const host = fakeHost({
      homeDir: dir,
      env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_URL: url },
      fetch: batchFetch(() => 0.2),
    });
    const result = await passages(store, host);
    assert.equal(result.rerank.applied, true, `${url}: ${JSON.stringify(result.rerank)}`);
    assert.equal(host.fetches.length, 1, `${url}: one gateway batch when no scores pass`);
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

// A rerank server scores (query, passage) pairs on its own, so a deeper pool is one request, not batches of 20, and a
// second stage's choice runs once over it; candidates past the pool keep out of the result and are counted in unsent.
test("a limit past 20 sends the rerank server one request of that many, with one choice final after it", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 50);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const scores: Record<string, number> = {};
  before.forEach((name, i) => {
    scores[name] = i / 100;
  });

  const host = rankHost(dir, scores);
  const deeper = await passages(store, host, { limit: 25 });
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

  // With a second stage, fifty go in one request and the choice compares the eight best of all fifty once.
  const choices: string[][] = [];
  const ranked = rankFetch((request) => request.documents.map((doc) => scores[markerIn(doc)] ?? 0));
  const cascade = fakeHost({
    homeDir: dir,
    env: { ...TEST_RANK_ENV, [RERANK_ENV.choiceUrl]: CHOICE_URL, [RERANK_ENV.choiceModel]: "test/choice" },
    fetch: async (url, init) => {
      if (url !== CHOICE_URL) return ranked(url, init);
      const batch: GatewayBatch = JSON.parse(init.body);
      const keys = Object.keys(batch.state.passages);
      choices.push(keys.map((key) => markerIn(batch.state.passages[key]?.passage ?? "")));
      const pick = keys.find((key) => markerIn(batch.state.passages[key]?.passage ?? "") === before[42]) ?? "none";
      return Response.json({
        answers: {
          best: { choice: pick, probabilities: { ...Object.fromEntries(keys.map((key) => [key, 0.1])), none: 0 } },
        },
        usage: { input_tokens: 17 },
      });
    },
  });
  const all = await passages(store, cascade, { limit: 50 });
  assert.equal(
    rankRequests({ ...cascade, fetches: cascade.fetches.filter((sent) => sent.url !== CHOICE_URL) }).length,
    1,
  );
  assert.deepEqual(choices, [before.slice(42).reverse()]);
  assert.equal(markersOf(all)[0], before[42]);
  assert.equal(all.rerank.applied && all.rerank.candidates, 50);
});

const CHOICE_URL = "https://choice.test/v1/judge";

/**
 * A fetch for a judge gateway: noul batches scored by score(marker), where a status fails the batch, and choice
 * questions answered by choose(markers) with the chosen marker or "none". Records each request's URL, kind and markers.
 */
function judgeFetch(
  score: (marker: string) => number | { status: number },
  choose: (markers: string[]) => string = () => "none",
): { fetch: HostFetch; requests: { url: string; kind: "noul" | "choice"; markers: string[] }[] } {
  const requests: { url: string; kind: "noul" | "choice"; markers: string[] }[] = [];
  const fetch: HostFetch = async (url, { body }) => {
    const batch: GatewayBatch = JSON.parse(body);
    const keys = Object.keys(batch.state.passages);
    const markers = keys.map((key) => markerIn(batch.state.passages[key]?.passage ?? ""));
    if (batch.questions.best) {
      requests.push({ url, kind: "choice", markers });
      const chosen = choose(markers);
      const choice = keys[markers.indexOf(chosen)] ?? "none";
      const probabilities = Object.fromEntries(keys.map((key) => [key, key === choice ? 0.9 : 0.01]));
      return Response.json({
        answers: { best: { choice, probabilities: { ...probabilities, none: choice === "none" ? 0.9 : 0 } } },
        usage: { input_tokens: 17 },
      });
    }
    requests.push({ url, kind: "noul", markers });
    const scored = markers.map(score);
    const failure = scored.find((value) => typeof value !== "number");
    if (failure !== undefined && typeof failure !== "number") return new Response("{}", { status: failure.status });
    return Response.json({
      answers: Object.fromEntries(keys.map((key, index) => [key, { noul: scored[index] }])),
      usage: { input_tokens: 41 },
    });
  };
  return { fetch, requests };
}

// A judge gateway reads a deeper pool in batches of 20 and asks its choice question once, over the eight best passing
// candidates of every batch, so an answer in the third batch can beat the first batch's best.
test("a gateway at a limit of 50 scores batches of 20, 20 and 10 and runs one choice final over all of them", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 50);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const stage1: Record<string, number> = Object.fromEntries([
    ...before.slice(0, 5).map((name) => [name, 0.9]),
    [before[25], 0.8],
    [before[30], 0.95],
    [before[45], 0.7],
    [before[47], 0.85],
  ]);
  const finalists = [30, 0, 1, 2, 3, 4, 47, 25].map((at) => before[at]);

  for (const [label, env, finalUrl] of [
    ["one stage", TEST_RERANK_ENV, TEST_RERANK_ENV.AGENT_WHISKER_RERANK_URL],
    [
      "two stages",
      { ...TEST_RERANK_ENV, [RERANK_ENV.choiceUrl]: CHOICE_URL, [RERANK_ENV.choiceModel]: "test/choice" },
      CHOICE_URL,
    ],
  ] as const) {
    const judge = judgeFetch(
      (name) => stage1[name] ?? 0.1,
      () => before[47] ?? "",
    );
    const result = await passages(store, fakeHost({ homeDir: dir, env, fetch: judge.fetch }), { limit: 50 });
    const noul = judge.requests.filter((request) => request.kind === "noul");
    assert.deepEqual(
      noul.map((request) => request.markers),
      [before.slice(0, 20), before.slice(20, 40), before.slice(40)],
      label,
    );
    assert.ok(
      noul.every((request) => request.url === TEST_RERANK_ENV.AGENT_WHISKER_RERANK_URL),
      label,
    );
    const choices = judge.requests.filter((request) => request.kind === "choice");
    assert.deepEqual(choices, [{ url: finalUrl, kind: "choice", markers: finalists }], label);
    assert.equal(markersOf(result)[0], before[47], label);
    assert.ok(result.rerank.applied);
    assert.equal(result.rerank.candidates, 50, label);
    assert.equal(result.rerank.inputTokens, 3 * 41 + 17, label);
  }

  // A none verdict of that one final puts every passing candidate, in each batch, under the threshold.
  const none = judgeFetch((name) => stage1[name] ?? 0.1);
  const unsure = await passages(store, fakeHost({ homeDir: dir, env: TEST_RERANK_ENV, fetch: none.fetch }), {
    limit: 50,
  });
  assert.equal(none.requests.filter((request) => request.kind === "choice").length, 1);
  assert.equal(unsure.confident, false);
  assert.equal(unsure.rerank.applied && unsure.rerank.underThreshold, 47);
});

// A deeper pool can only add to what the pool of 20 gives: when a later batch fails, the first batch's judgment
// stands and the candidates of the failed batch are unread, as they were before the pool followed the limit.
test("a gateway batch past the first that fails leaves the first batch's judgment and its own candidates unread", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 45);
  const before = baseline(store).map((hit) => markerIn(hit.text));
  const scores: Record<string, number> = {};
  before.forEach((name, i) => {
    scores[name] = 0.5 + i / 100;
  });
  const remote = judgeFetch(
    (name) => (name === before[20] ? { status: 503 } : (scores[name] ?? 0)),
    (markers) => markers[0] ?? "",
  );
  const result = await passages(store, fakeHost({ homeDir: dir, env: TEST_RERANK_ENV, fetch: remote.fetch }), {
    limit: 45,
  });
  // Three batches went out: 20, 20 and 5. The second failed; the final compared candidates of the other two.
  assert.deepEqual(
    remote.requests.map((request) => [request.kind, request.markers.length]),
    [
      ["noul", 20],
      ["noul", 20],
      ["noul", 5],
      ["choice", 8],
    ],
  );
  assert.ok(result.rerank.applied);
  assert.equal(result.rerank.candidates, 25);
  assert.equal(result.rerank.unsent, 20);
  const judged = new Set([...before.slice(0, 20), ...before.slice(40)]);
  assert.deepEqual(new Set(markersOf(result)), new Set(before), "every candidate is still returned");
  for (const item of [...result.hits, ...(result.more ?? [])]) {
    const name = "text" in item ? markerIn(item.text) : markerIn(item.source);
    assert.equal(item.relevance !== null, judged.has(name), name);
  }

  // A loopback judge gets one batch at a time and no more once one fails: its first failing leaves the search unranked.
  const env = { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_URL: "http://127.0.0.1:9/v1/judge" };
  const local = judgeFetch(() => ({ status: 503 }));
  const unranked = await passages(store, fakeHost({ homeDir: dir, env, fetch: local.fetch }), { limit: 45 });
  assert.equal(unranked.rerank.applied, false);
  assert.equal(local.requests.length, 1);
  // Its second failing after the first answered keeps the first twenty judged, sends no third, and runs the final.
  let nth = 0;
  const half = judgeFetch(() => (nth++ < 20 ? 0.9 : { status: 503 }));
  const kept = await passages(store, fakeHost({ homeDir: dir, env, fetch: half.fetch }), { limit: 45 });
  assert.deepEqual(
    half.requests.map((request) => request.kind),
    ["noul", "noul", "choice"],
  );
  assert.equal(kept.rerank.applied && kept.rerank.candidates, 20);
  assert.equal(kept.rerank.applied && kept.rerank.unsent, 25);
});

// The note that holds both words once is 56th for each subquery among notes that repeat one of them (the deep search
// test of search.test.ts). A search that asks for more than the pool of 20 reads the candidates deep and finds it,
// with or without the judge; a search at the default limit reads fifty deep as before.
test("a limit past 20 also reads each subquery's candidates deeper", async (t) => {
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
  const asked = await passages(store, off, { queries, limit: 21 });
  assert.equal(asked.hits[0]?.docId, both);

  const judged = await passages(store, rankHost(dir, { marker77: 0.9 }), { queries, limit: 21 });
  assert.equal(judged.hits[0]?.docId, both);
  assert.equal(judged.rerank.applied && judged.rerank.candidates, 21);
  assert.equal(judged.rerank.applied && judged.rerank.unsent, 29);
});

// A set threshold works as 0.5 does today, in either format; unset or blank, the gateway keeps 0.5 and the rerank
// format has none.
test("AGENT_WHISKER_RERANK_THRESHOLD drops candidates below it in either format", async (t) => {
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

  const gateway = (env: Record<string, string>) =>
    fakeHost({ homeDir: dir, env: { ...TEST_RERANK_ENV, ...env }, fetch: batchFetch(() => 0.6) });
  const strict = await passages(store, gateway({ AGENT_WHISKER_RERANK_THRESHOLD: "0.8" }));
  assert.equal(strict.confident, false);
  assert.deepEqual(strict.hits, []);
  assert.deepEqual(markersOf(strict), before.slice(0, 3));
  for (const env of [{}, { AGENT_WHISKER_RERANK_THRESHOLD: "  " }]) {
    const usual = await passages(store, gateway(env));
    assert.equal("confident" in usual, false, "0.6 passes the gateway's 0.5");
    assert.equal(usual.hits.length + (usual.more?.length ?? 0), 6);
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
    for (const env of [TEST_RANK_ENV, TEST_RERANK_ENV]) {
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
