// Tests the two-stage rerank cascade with synthetic documents and fake gateways: a first stage that scores each
// candidate in its own single-question request (`#parallel`), a second stage that runs the choice final on another
// gateway (AGENT_WHISKER_RERANK_CHOICE_{URL,MODEL}) with its own key, what a failed second stage keeps, the doctor
// probe of both stages, and which tiers AGENT_WHISKER_RERANK_LOCAL lets reach loopback endpoints. No test reaches the
// network: every request goes to a fake fetch.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Host, HostFetch } from "../../packages/core/src/host.ts";
import type { Tier } from "../../packages/core/src/ids.ts";
import {
  finishLibrarySearch,
  JUDGE_QUESTION,
  type LibrarySearchQuery,
  type LibrarySearchResult,
  probeRerank,
  RERANK_ENV,
  startLibrarySearch,
} from "../../packages/core/src/rerank.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

/** Stage 1: a local d1-2B llama-server, scored one passage per request. */
const STAGE1_URL = "http://127.0.0.1:18189/v1/systemone";
const STAGE1_MODEL = "d1-2b";
/** Stage 2 in the cloud (a made-up Jev address) and on this machine (a local Clef-Flash MLX server). */
const JEV_URL = "https://jev.test/v1/systemone";
const JEV_MODEL = "typesafe/jev-latest";
const CLEF_URL = "http://127.0.0.1:18190/v1/systemone";
const CLEF_MODEL = "clef-flash-4bit";

/** Input tokens each fake stage reports per request. */
const STAGE1_TOKENS = 10;
const STAGE2_TOKENS = 17;

const CHOICE_INSTRUCTIONS =
  "Select the single passage in state.passages that most completely and authoritatively answers state.query, or 'none' if no passage answers it.";

const marker = (i: number): string => `marker${String(i).padStart(2, "0")}`;
const markerIn = (text: string): string => /marker\d\d/.exec(text)?.[0] ?? "";

/** Ingest count lamp notes from number from on, one chunk each, at the given tier. */
function ingestLamps(store: Store, dir: string, count: number, options: { from?: number; tier?: Tier } = {}): void {
  const from = options.from ?? 0;
  for (let i = from; i < from + count; i++) {
    ingestScoped(store, dir, `lamp-${marker(i)}`, `# Lamp ${i}\n\n## Wick care\n\nlantern ${marker(i)} filler\n`, {
      ...(options.tier === undefined ? {} : { tier: options.tier }),
    });
  }
}

type Single = {
  model: string;
  state: { query: string; document: string; section: string; passage: string };
  questions: { a: { type: string; instructions: string } };
};
type Choice = {
  model: string;
  state: { query: string; passages: Record<string, { document: string; section: string; passage: string }> };
  questions: { best: { type: string; instructions: string; criteria: Record<string, string> } };
};

/** What a fake stage-2 gateway answers to one choice request over keys. */
type ChoiceReply = { choice: string; to?: number } | { status: number } | "hang";

/**
 * A fetch routing by URL: stage1Url gets single-question noul requests (asserted to have exactly that shape) scored by
 * score(marker); stage2Url gets choice requests answered by choose(keys, markers). Tracks the most stage-1 requests in
 * flight at once; each stage-1 answer waits a turn of the event loop so concurrent requests overlap.
 */
function cascadeFetch(options: {
  stage1Url: string;
  stage2Url: string;
  score: (marker: string) => number;
  choose?: (keys: string[], markers: string[]) => ChoiceReply;
}): { fetch: HostFetch; peak: () => number; stage1: Single[]; stage2: Choice[] } {
  let inFlight = 0;
  let most = 0;
  const stage1: Single[] = [];
  const stage2: Choice[] = [];
  const fetch: HostFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === options.stage1Url) {
      assert.deepEqual(Object.keys(body), ["model", "state", "questions"]);
      assert.deepEqual(Object.keys(body.state), ["query", "document", "section", "passage"], "one passage per request");
      assert.deepEqual(body.questions, { a: { type: "noul", instructions: JUDGE_QUESTION } });
      stage1.push(body);
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      return Response.json({
        answers: { a: { type: "noul", noul: options.score(markerIn(body.state.passage)) } },
        usage: { input_tokens: STAGE1_TOKENS },
      });
    }
    if (url === options.stage2Url) {
      assert.equal(body.questions.best?.type, "choice");
      stage2.push(body);
      const keys = Object.keys(body.state.passages);
      const reply = options.choose?.(
        keys,
        keys.map((key) => markerIn(body.state.passages[key].passage)),
      ) ?? { status: 500 };
      if (reply === "hang") return new Promise(() => {});
      if ("status" in reply) return new Response("{}", { status: reply.status });
      const chosen = reply.to ?? 0.9;
      const probabilities = Object.fromEntries([
        ...keys.map((key) => [key, key === reply.choice ? chosen : (1 - chosen) / keys.length]),
        ["none", reply.choice === "none" ? chosen : 0],
      ]);
      return Response.json({
        answers: { best: { choice: reply.choice, probabilities } },
        usage: { input_tokens: STAGE2_TOKENS },
      });
    }
    throw new Error(`unexpected request to ${url}`);
  };
  return { fetch, peak: () => most, stage1, stage2 };
}

/** A fake host whose rerankKey gives keys[origin] for a URL of that origin. */
function cascadeHost(
  dir: string,
  env: Record<string, string>,
  fetch: HostFetch,
  keys: Record<string, string> = {},
  extra: Partial<Pick<Host, "rerankTimeouts">> = {},
): FakeHost {
  const host = fakeHost({ homeDir: dir, env, fetch });
  return Object.assign(host, {
    rerankKey: (url: string) => keys[new URL(url).origin] ?? null,
    ...extra,
  });
}

/** Both library search phases over the user scope; the tier cap defaults to personal. */
async function search(
  store: Store,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts" | "rerankKey">,
  query: Partial<LibrarySearchQuery> = {},
): Promise<Extract<LibrarySearchResult, { hits: unknown }>> {
  const full: LibrarySearchQuery = { scopes: ["user"], maxTier: "personal", queries: ["lantern"], ...query };
  const result = await finishLibrarySearch(startLibrarySearch(store, full, host.env), host);
  assert.ok("hits" in result);
  return result;
}

/** Markers in result order, hits before more. */
function markersOf(result: Extract<LibrarySearchResult, { hits: unknown }>): string[] {
  return [...result.hits.map((hit) => markerIn(hit.text)), ...(result.more ?? []).map((item) => markerIn(item.source))];
}

/** The cascade's settings: stage 1 with #parallel and threshold 0.21, stage 2 at url with model. */
function cascadeEnv(stage2Url: string, stage2Model: string, more: Record<string, string> = {}): Record<string, string> {
  return {
    [RERANK_ENV.url]: `${STAGE1_URL}#parallel`,
    [RERANK_ENV.model]: STAGE1_MODEL,
    [RERANK_ENV.threshold]: "0.21",
    [RERANK_ENV.choiceUrl]: stage2Url,
    [RERANK_ENV.choiceModel]: stage2Model,
    ...more,
  };
}

// ---------------------------------------------------------------------------
// E116: local #parallel first stage, Jev second stage, keys by origin, fallback, probe
// ---------------------------------------------------------------------------

test("#parallel scores each candidate alone, at most four at a time, and stage 2 runs choice with its own key", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 25);
  const scores: Record<string, number> = { [marker(3)]: 0.9, [marker(5)]: 0.8, [marker(7)]: 0.6 };
  const fake = cascadeFetch({
    stage1Url: STAGE1_URL,
    stage2Url: JEV_URL,
    score: (m) => scores[m] ?? 0.1,
    choose: (keys, markers) => ({ choice: keys[markers.indexOf(marker(7))] ?? "none" }),
  });
  const host = cascadeHost(
    dir,
    cascadeEnv(JEV_URL, JEV_MODEL, { [RERANK_ENV.key]: "made-up-stage1-key" }),
    fake.fetch,
    { "https://jev.test": "made-up-jev-key" },
  );
  const result = await search(store, host, { question: "Which lamp?" });

  assert.equal(fake.stage1.length, 20, "one request per candidate in the pool of 20");
  assert.ok(fake.peak() <= 4, `at most four stage-1 requests in flight, saw ${fake.peak()}`);
  assert.ok(fake.peak() > 1, "stage-1 requests overlap");
  for (const request of fake.stage1) {
    assert.equal(request.model, STAGE1_MODEL);
    assert.equal(request.state.query, "Which lamp?");
    assert.equal(request.state.section, `${request.state.document} > Wick care`);
    assert.match(request.state.passage, /lantern marker\d\d filler/);
  }
  assert.equal(fake.stage2.length, 1);
  const final = fake.stage2[0];
  assert.equal(final?.model, JEV_MODEL);
  assert.deepEqual(
    Object.values(final?.state.passages ?? {}).map((p) => markerIn(p.passage)),
    [marker(3), marker(5), marker(7)],
    "the passing candidates, best first",
  );
  assert.equal(final?.questions.best.instructions, CHOICE_INSTRUCTIONS);

  const sent = host.fetches.map((request) => [request.url, request.headers.authorization]);
  assert.deepEqual(
    sent.filter(([url]) => url === STAGE1_URL).map(([, key]) => key),
    Array.from({ length: 20 }, () => "Bearer made-up-stage1-key"),
  );
  assert.deepEqual(
    sent.filter(([url]) => url === JEV_URL),
    [[JEV_URL, "Bearer made-up-jev-key"]],
    "the environment's key never goes to another origin",
  );

  assert.deepEqual(markersOf(result).slice(0, 3), [marker(7), marker(3), marker(5)]);
  assert.equal(result.rerank.applied, true);
  assert.ok(result.rerank.applied);
  assert.equal(result.rerank.candidates, 20);
  assert.equal(result.rerank.underThreshold, 17);
  assert.equal(result.rerank.inputTokens, 20 * STAGE1_TOKENS + STAGE2_TOKENS);
});

test("a stage 2 at the same origin gets the same key, and none is sent when none is kept", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 4);
  const sameOrigin = "http://127.0.0.1:18189/v1/systemone-choice";
  for (const [env, wanted] of [
    [{ [RERANK_ENV.key]: "made-up-shared-key" }, "Bearer made-up-shared-key"],
    [{}, undefined],
  ] as const) {
    const fake = cascadeFetch({
      stage1Url: STAGE1_URL,
      stage2Url: sameOrigin,
      score: () => 0.5,
      choose: (keys) => ({ choice: keys[1] ?? "none" }),
    });
    const host = cascadeHost(dir, cascadeEnv(sameOrigin, CLEF_MODEL, env), fake.fetch);
    const result = await search(store, host);
    assert.equal(result.rerank.applied, true);
    assert.deepEqual(
      [...new Set(host.fetches.map((request) => request.headers.authorization))],
      [wanted],
      JSON.stringify(env),
    );
    assert.equal(fake.stage2.length, 1);
  }
});

test("a failed or timed-out stage 2 keeps the stage-1 scores", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 6);
  const scores: Record<string, number> = { [marker(1)]: 0.95, [marker(4)]: 0.7, [marker(2)]: 0.4 };
  for (const reply of [{ status: 500 }, { status: 401 }, "hang"] as const) {
    const fake = cascadeFetch({
      stage1Url: STAGE1_URL,
      stage2Url: JEV_URL,
      score: (m) => scores[m] ?? 0.05,
      choose: () => reply,
    });
    const host = cascadeHost(
      dir,
      cascadeEnv(JEV_URL, JEV_MODEL),
      fake.fetch,
      {},
      {
        rerankTimeouts: { callMs: 30, totalMs: 2_000 },
      },
    );
    const result = await search(store, host);
    assert.equal(result.rerank.applied, true, JSON.stringify(reply));
    assert.deepEqual(markersOf(result), [marker(1), marker(4), marker(2)], JSON.stringify(reply));
    assert.deepEqual(
      result.hits.map((hit) => hit.relevance),
      [0.95, 0.7, 0.4],
    );
    assert.ok(result.rerank.applied);
    assert.equal(result.rerank.inputTokens, 6 * STAGE1_TOKENS, "the failed final adds no tokens");
    assert.equal(fake.stage2.length, 1);
  }
});

test("#parallel falls back when more than a fifth of the single requests fail, and keeps a few failures", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 10);
  for (const [failing, applied] of [
    [2, true],
    [3, false],
  ] as const) {
    let nth = 0;
    const fetch: HostFetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.questions.best) return new Response("{}", { status: 500 });
      if (nth++ < failing) return new Response("{}", { status: 500 });
      return Response.json({ answers: { a: { noul: 0.5 } }, usage: { input_tokens: STAGE1_TOKENS } });
    };
    const host = cascadeHost(
      dir,
      { [RERANK_ENV.url]: `${STAGE1_URL}#parallel`, [RERANK_ENV.model]: STAGE1_MODEL },
      fetch,
    );
    const result = await search(store, host);
    assert.equal(result.rerank.applied, applied, `${failing} of 10 failed`);
    if (result.rerank.applied) {
      assert.equal(result.rerank.failed, failing);
      assert.equal(result.rerank.inputTokens, (10 - failing) * STAGE1_TOKENS);
    } else assert.equal(result.rerank.reason, `more than a fifth of the judge calls failed (${failing} of 10)`);
  }
});

test("without #parallel or a second stage the gateway still gets one batched request", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 5);
  const host = cascadeHost(
    dir,
    { [RERANK_ENV.url]: STAGE1_URL, [RERANK_ENV.model]: STAGE1_MODEL },
    async (_url, init) => {
      const body = JSON.parse(init.body);
      const keys = Object.keys(body.state.passages);
      if (body.questions.best) return Response.json({ answers: {} });
      return Response.json({ answers: Object.fromEntries(keys.map((key) => [key, { noul: 0.6 }])) });
    },
  );
  const result = await search(store, host);
  assert.equal(result.rerank.applied, true);
  const first = JSON.parse(host.fetches[0]?.body ?? "{}");
  assert.equal(Object.keys(first.state.passages).length, 5, "one batch of five passages");
  assert.equal(host.fetches.length, 2, "the batch and its choice final, both on stage 1");
  assert.ok(host.fetches.every((request) => request.url === STAGE1_URL));
});

test("probeRerank probes both stages and names stage 2 when it fails", async (t) => {
  const { dir } = setupSearch(t);
  const probeFetch =
    (stage2: "ok" | "status" | "malformed"): HostFetch =>
    async (url, init) => {
      const body = JSON.parse(init.body);
      if (url === STAGE1_URL) {
        assert.deepEqual(body.state, {
          query: "What color is the sky?",
          document: "Weather",
          section: "Sky",
          passage: "On a clear day, the sky is blue.",
        });
        return Response.json({ answers: { a: { noul: 0.9 } } });
      }
      assert.equal(url, CLEF_URL);
      assert.equal(body.model, CLEF_MODEL);
      assert.deepEqual(body.state, {
        query: "What color is the sky?",
        passages: { p0: { document: "Weather", section: "Sky", passage: "On a clear day, the sky is blue." } },
      });
      assert.deepEqual(body.questions, {
        best: {
          type: "choice",
          instructions: CHOICE_INSTRUCTIONS,
          criteria: {
            p0: "Passage p0 answers state.query",
            none: "No passage in state.passages contains the information needed to answer state.query",
          },
        },
      });
      if (stage2 === "status") return new Response("{}", { status: 503 });
      if (stage2 === "malformed") return Response.json({ answers: { best: { choice: "p9" } } });
      return Response.json({ answers: { best: { choice: "p0", probabilities: { p0: 0.97, none: 0.03 } } } });
    };
  const env = cascadeEnv(CLEF_URL, CLEF_MODEL, { [RERANK_ENV.local]: "1" });
  assert.deepEqual(await probeRerank(cascadeHost(dir, env, probeFetch("ok"))), {
    state: "ok",
    ms: 0,
    url: STAGE1_URL,
    model: STAGE1_MODEL,
    choice: { ms: 0, url: CLEF_URL, model: CLEF_MODEL },
  });
  assert.deepEqual(await probeRerank(cascadeHost(dir, env, probeFetch("status"))), {
    state: "failed",
    reason: "the choice stage: the gateway answered HTTP 503",
    url: CLEF_URL,
    model: CLEF_MODEL,
  });
  assert.deepEqual(await probeRerank(cascadeHost(dir, env, probeFetch("malformed"))), {
    state: "failed",
    reason: "the choice stage: the gateway's answer was not a judge score",
    url: CLEF_URL,
    model: CLEF_MODEL,
  });
  const keyed = cascadeHost(
    dir,
    cascadeEnv(JEV_URL, JEV_MODEL, { [RERANK_ENV.key]: "made-up-stage1-key" }),
    async (url) =>
      url === STAGE1_URL
        ? Response.json({ answers: { a: { noul: 0.9 } } })
        : Response.json({ answers: { best: { choice: "p0", probabilities: { p0: 0.9, none: 0.1 } } } }),
    {
      "https://jev.test": "made-up-jev-key",
    },
  );
  const probed = await probeRerank(keyed);
  assert.equal(probed.state, "ok");
  assert.deepEqual(
    keyed.fetches.map((request) => [request.url, request.headers.authorization]),
    [
      [STAGE1_URL, "Bearer made-up-stage1-key"],
      [JEV_URL, "Bearer made-up-jev-key"],
    ],
  );
});

// ---------------------------------------------------------------------------
// E119, E153: stage 1 scores the pool (the limit's fifty here) at threshold 0.21 -> stage-2 choice over at most 8;
// local tier gate
// ---------------------------------------------------------------------------

test("a limit of 50: stage 1 scores all fifty at threshold 0.21, stage 2 compares at most eight finalists", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 50);
  const lexical = store.search({ scopes: ["user"], maxTier: "personal", queries: ["lantern"], limit: 50 }).hits;
  assert.equal(lexical.length, 50, "the list50 candidate window");
  const lexicalMarkers = lexical.map((hit) => markerIn(hit.text));
  // Twelve pass 0.21, six in the first batch of twenty and three in each of the others, rising to the last of them;
  // the other thirty-eight score 0.2, just under it.
  const passing = [8, 9, 10, 11, 12, 13, 25, 26, 27, 44, 45, 46].map((at) => lexicalMarkers[at] ?? "");
  const score = (m: string) => {
    const at = passing.indexOf(m);
    return at < 0 ? 0.2 : 0.3 + at * 0.05;
  };
  const best8 = [...passing].reverse().slice(0, 8);
  const fake = cascadeFetch({
    stage1Url: STAGE1_URL,
    stage2Url: CLEF_URL,
    score,
    choose: (keys, markers) => {
      assert.deepEqual(markers, best8, "the eight best passing candidates, best first");
      return { choice: keys[markers.indexOf(best8[2] ?? "")] ?? "none" };
    },
  });
  const host = cascadeHost(dir, cascadeEnv(CLEF_URL, CLEF_MODEL, { [RERANK_ENV.local]: "1" }), fake.fetch);
  const result = await search(store, host, { limit: 50 });

  assert.equal(fake.stage1.length, 50);
  assert.deepEqual(
    fake.stage1.map((request) => markerIn(request.state.passage)).sort(),
    lexical.map((hit) => markerIn(hit.text)).sort(),
    "every one of the fifty the limit asks for",
  );
  assert.equal(fake.stage2.length, 1, "one choice over the finalists of all three batches, not one per batch");
  assert.equal(Object.keys(fake.stage2[0]?.state.passages ?? {}).length, 8);
  const order = markersOf(result);
  assert.equal(order[0], best8[2], "the stage-2 choice, from the third batch, leads");
  assert.ok(result.rerank.applied);
  assert.equal(result.rerank.underThreshold, 38);
  assert.equal(result.rerank.candidates, 50);
  assert.equal(result.rerank.unsent, undefined);
  assert.equal(order.length, 12, "the passing candidates; the other thirty-eight were read and scored under");
});

/** A store with open, personal and sensitive lamp notes, three of each. */
function tieredLibrary(t: Parameters<typeof setupSearch>[0]): { dir: string; store: Store } {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3, { from: 0, tier: "open" });
  ingestLamps(store, dir, 3, { from: 10, tier: "personal" });
  ingestLamps(store, dir, 3, { from: 20, tier: "sensitive" });
  return { dir, store };
}

/** The markers whose passages reached any reranker. */
function sentMarkersOf(host: FakeHost): string[] {
  return [
    ...new Set(
      host.fetches.flatMap((request) => {
        const body = JSON.parse(request.body);
        const state = body.state;
        if (typeof state.passage === "string") return [markerIn(state.passage)];
        return Object.values(state.passages as Record<string, { passage: string }>).map((p) => markerIn(p.passage));
      }),
    ),
  ].sort();
}

test("AGENT_WHISKER_RERANK_LOCAL lets personal passages, never sensitive ones, reach loopback endpoints", async (t) => {
  const { dir, store } = tieredLibrary(t);
  const open = [0, 1, 2].map(marker);
  const personal = [10, 11, 12].map(marker);
  for (const [local, wanted] of [
    [undefined, open],
    ["", open],
    ["off", open],
    ["NO", open],
    ["1", [...open, ...personal]],
    [" True ", [...open, ...personal]],
    ["yes", [...open, ...personal]],
    ["on", [...open, ...personal]],
  ] as const) {
    const fake = cascadeFetch({
      stage1Url: STAGE1_URL,
      stage2Url: CLEF_URL,
      score: () => 0.5,
      choose: (keys) => ({ choice: keys[0] ?? "none" }),
    });
    const env = cascadeEnv(CLEF_URL, CLEF_MODEL, local === undefined ? {} : { [RERANK_ENV.local]: local });
    const host = cascadeHost(dir, env, fake.fetch);
    const result = await search(store, host, { maxTier: "sensitive", limit: 20 });
    assert.equal(result.rerank.applied, true, String(local));
    assert.deepEqual(sentMarkersOf(host), [...wanted].sort(), String(local));
  }
});

test("only open passages reach a loopback endpoint without AGENT_WHISKER_RERANK_LOCAL, a cloud proxy included", async (t) => {
  const { dir, store } = tieredLibrary(t);
  const proxy = "http://127.0.0.1:3425/v1/systemone";
  const host = cascadeHost(dir, { [RERANK_ENV.url]: `${proxy}#parallel`, [RERANK_ENV.model]: JEV_MODEL }, async () =>
    Response.json({ answers: { a: { noul: 0.6 } } }),
  );
  const result = await search(store, host, { maxTier: "sensitive" });
  assert.equal(result.rerank.applied, true);
  assert.deepEqual(sentMarkersOf(host), [0, 1, 2].map(marker));
});

test("AGENT_WHISKER_RERANK_LOCAL with any address that is not loopback sends nothing", async (t) => {
  const { dir, store } = tieredLibrary(t);
  const cases: [Record<string, string>, string][] = [
    [cascadeEnv(JEV_URL, JEV_MODEL, { [RERANK_ENV.local]: "1" }), "https://jev.test/v1/systemone"],
    [
      {
        ...cascadeEnv(CLEF_URL, CLEF_MODEL, { [RERANK_ENV.local]: "1" }),
        [RERANK_ENV.url]: "http://reranker.lan:18189/v1/systemone#parallel",
      },
      "http://reranker.lan:18189/v1/systemone",
    ],
    [
      { [RERANK_ENV.url]: "https://judge.test/v1/judge", [RERANK_ENV.model]: "m", [RERANK_ENV.local]: "yes" },
      "https://judge.test/v1/judge",
    ],
    [{ [RERANK_ENV.url]: "not a url", [RERANK_ENV.model]: "m", [RERANK_ENV.local]: "on" }, "(not a valid URL)"],
  ];
  for (const [env, shown] of cases) {
    const host = cascadeHost(dir, env, async () => {
      throw new Error("no request may be sent");
    });
    const result = await search(store, host, { maxTier: "sensitive" });
    const reason = `${RERANK_ENV.local} lets personal passages go only to loopback addresses, and ${shown} is not one`;
    assert.deepEqual(result.rerank, { applied: false, reason }, JSON.stringify(env));
    assert.equal(host.fetches.length, 0);
    const probe = await probeRerank(host);
    assert.equal(probe.state, "failed");
    assert.ok(probe.state === "failed" && probe.reason === reason, JSON.stringify(probe));
    assert.equal(host.fetches.length, 0);
  }
});

test("an unclear AGENT_WHISKER_RERANK_LOCAL or a half-set or rerank-format second stage sends nothing", async (t) => {
  const { dir, store } = tieredLibrary(t);
  const base = { [RERANK_ENV.url]: `${STAGE1_URL}#parallel`, [RERANK_ENV.model]: STAGE1_MODEL };
  const cases: [Record<string, string>, string][] = [
    [
      { ...base, [RERANK_ENV.local]: "maybe" },
      `${RERANK_ENV.local} is neither on (1, true, yes, on) nor off (0, false, no, off, or blank)`,
    ],
    [
      { ...base, [RERANK_ENV.choiceUrl]: CLEF_URL },
      `${RERANK_ENV.choiceUrl} and ${RERANK_ENV.choiceModel} must be set together`,
    ],
    [
      { ...base, [RERANK_ENV.choiceUrl]: "  ", [RERANK_ENV.choiceModel]: CLEF_MODEL },
      `${RERANK_ENV.choiceUrl} and ${RERANK_ENV.choiceModel} must be set together`,
    ],
    [
      { ...base, [RERANK_ENV.choiceUrl]: "http://127.0.0.1:18190/v1/rerank", [RERANK_ENV.choiceModel]: CLEF_MODEL },
      `${RERANK_ENV.choiceUrl} must be a judge gateway, not a rerank server (a path ending in /rerank)`,
    ],
  ];
  for (const [env, reason] of cases) {
    const host = cascadeHost(dir, env, async () => {
      throw new Error("no request may be sent");
    });
    const result = await search(store, host);
    assert.deepEqual(result.rerank, { applied: false, reason }, JSON.stringify(env));
    const probe = await probeRerank(host);
    assert.ok(probe.state === "failed" && probe.reason === reason, JSON.stringify(probe));
    assert.equal(host.fetches.length, 0);
  }
  // Both blank is no second stage at all.
  const plain = cascadeHost(dir, { ...base, [RERANK_ENV.choiceUrl]: "", [RERANK_ENV.choiceModel]: " " }, async () =>
    Response.json({ answers: { a: { noul: 0.6 } } }),
  );
  assert.equal((await search(store, plain)).rerank.applied, true);
});

// ---------------------------------------------------------------------------
// E120: the all-local cascade, d1-2B then Clef-Flash MLX
// ---------------------------------------------------------------------------

test("an all-local cascade sends no key, reaches both loopback servers, and a rerank-server stage 1 can feed it", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 6);
  const fake = cascadeFetch({
    stage1Url: STAGE1_URL,
    stage2Url: CLEF_URL,
    score: (m) => (m === marker(0) ? 0.9 : 0.5),
    choose: (keys, markers) => ({ choice: keys[markers.indexOf(marker(4))] ?? "none", to: 0.8 }),
  });
  const host = cascadeHost(dir, cascadeEnv(CLEF_URL, CLEF_MODEL, { [RERANK_ENV.local]: "1" }), fake.fetch);
  const result = await search(store, host);
  assert.deepEqual(markersOf(result)[0], marker(4));
  assert.equal(fake.stage1.length, 6);
  assert.equal(fake.stage2.length, 1);
  assert.equal(fake.stage2[0]?.model, CLEF_MODEL);
  assert.ok(host.fetches.every((request) => request.headers.authorization === undefined));

  // A rerank server as stage 1: its scores rank the pool, stage 2 names the winner among those that pass.
  const rankUrl = "http://127.0.0.1:18188/v1/rerank";
  const ranked: string[][] = [];
  const rankHost = cascadeHost(
    dir,
    {
      [RERANK_ENV.url]: rankUrl,
      [RERANK_ENV.model]: "local-reranker",
      [RERANK_ENV.threshold]: "0",
      [RERANK_ENV.choiceUrl]: CLEF_URL,
      [RERANK_ENV.choiceModel]: CLEF_MODEL,
    },
    async (url, init) => {
      const body = JSON.parse(init.body);
      if (url === rankUrl) {
        const documents = body.documents as string[];
        return Response.json({
          results: documents.map((doc, index) => ({ index, relevance_score: markerIn(doc) === marker(2) ? 5 : 1 })),
        });
      }
      const keys = Object.keys(body.state.passages);
      const markers = keys.map((key) => markerIn(body.state.passages[key].passage));
      ranked.push(markers);
      const choice = keys[markers.indexOf(marker(3))] ?? "none";
      return Response.json({
        answers: {
          best: {
            choice,
            probabilities: { ...Object.fromEntries(keys.map((key) => [key, key === choice ? 0.9 : 0.02])), none: 0 },
          },
        },
      });
    },
  );
  const reranked = await search(store, rankHost);
  assert.equal(reranked.rerank.applied, true);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0]?.[0], marker(2), "finalists in stage-1 order");
  assert.equal(markersOf(reranked)[0], marker(3), "stage 2's choice leads");
});
