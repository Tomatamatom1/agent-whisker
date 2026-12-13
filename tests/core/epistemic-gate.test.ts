import assert from "node:assert/strict";
import { test } from "node:test";
import { finishLibrarySearch, startLibrarySearch } from "../../packages/core/src/index.ts";
import { rankFetch, TEST_RANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { dialogue, hardFixture, storage, view, why } from "./epistemic-fixture.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

const traps = [
  "公理和数学归纳法。系统设计说明。",
  "The axiomatic foundations of geometry.",
  "Design patterns and independence in mathematics.",
  "我们在讨论按句切块。有人建议暂缓，要不要采用？",
  "Proposal: adopt sentence-aware chunking when convenient.",
  "Cache policy and a long discussion of eviction.",
  "量子实验使用新的控制系统。路由设计指南。",
  "Wait for the next blue release.",
  "C1 is a cell address on the spreadsheet.",
  "We adopted adaptive batching because it reduced stalls.",
  "A yellow submarine in the harbour.",
  "Finding: transport queues reached capacity.",
];
const absent = [
  "公理设计",
  "什么是公理设计？",
  "Axiomatic Design",
  "有没有关于公理设计的记录？",
  "按句切块现在是否仍有效？",
  why,
  "why did we reject sentence-aware chunking?",
  "Why didn't we adopt adaptive batching?",
  "后来是否重审过按句切块？",
  "量子纠缠路由",
  "Is there a record of cobalt submarine trials?",
  "Why did we reject cache eviction?",
];
const present = [
  "数学归纳法",
  "axiomatic foundations",
  "Design patterns",
  "按句切块",
  "sentence-aware chunking",
  "cache policy",
  "量子实验",
  "blue release",
  "spreadsheet",
  "Why did we adopt adaptive batching?",
  "yellow submarine",
  "transport queues",
];

test("held-out lookalikes, opposite polarity and proposals: abstain offline, in sessions and despite an overconfident /rerank", async (t) => {
  const { dir, store } = setupSearch(t);
  for (const [i, text] of traps.entries())
    ingestScoped(store, dir, `trap-${i}`, text, { tier: i % 3 === 0 ? "personal" : "open" });
  dialogue(dir, store, traps);
  store.syncIndex();
  const misses: string[] = [];
  const scores: Record<string, number[]> = {};
  for (const mode of ["local", "sessions", "rerank"]) {
    const host = fakeHost({
      homeDir: dir,
      env: mode === "rerank" ? TEST_RANK_ENV : {},
      fetch: rankFetch((req) => req.documents.map(() => 0.99)),
    });
    const correct = [0, 0];
    for (const [set, queries] of [absent, present].entries())
      for (const query of queries) {
        const result =
          mode === "sessions"
            ? store.searchSessions({ queries: [query] })
            : await finishLibrarySearch(startLibrarySearch(store, { ...view, queries: [query] }, host.env), host);
        assert.ok("hits" in result && Array.isArray(result.hits));
        const ok =
          set === 0
            ? result.confident === false && result.hits.length === 0
            : result.confident !== false && result.hits.length > 0;
        if (ok) correct[set] = (correct[set] ?? 0) + 1;
        else misses.push(`${mode} ${query}`);
      }
    scores[mode] = correct;
    if (mode === "rerank") {
      assert.ok(host.fetches.length > 0);
      for (const f of host.fetches) assert.doesNotMatch(f.body, /数学归纳法|讨论按句切块|new-private-source/);
    } else assert.equal(host.fetches.length, 0);
  }
  t.diagnostic(JSON.stringify({ scores, denominators: [absent.length, present.length], misses }));
  assert.deepEqual(misses, []);
});

test("normalized low scores cannot manufacture an answer and explicit thresholds still override them", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "design", "Axiomatic Design is a systematic design method.");
  const run = async (score: number, threshold?: string) => {
    const host = fakeHost({
      homeDir: dir,
      env: { ...TEST_RANK_ENV, AGENT_WHISKER_RERANK_THRESHOLD: threshold },
      fetch: rankFetch((req) => req.documents.map(() => score)),
    });
    const result = await finishLibrarySearch(
      startLibrarySearch(store, { ...view, queries: ["Axiomatic Design"] }, host.env),
      host,
    );
    assert.ok("hits" in result && result.rerank.applied);
    return result;
  };
  const low = await run(0.04);
  assert.equal(low.confident, false);
  assert.deepEqual(low.hits, []);
  assert.ok((await run(0.04, "0.01")).hits.length);
  assert.ok((await run(0.93)).hits.length);
});

test("warm per-source latency and on-disk footprint of the hard cases", (t) => {
  const { home, store } = hardFixture(t);
  const samples: number[] = [];
  let successes = 0;
  for (let n = 0; n < 21; n++)
    for (const query of ["公理设计", why, "wrapper_run.log", "量子纠缠路由"]) {
      for (const read of [
        () => store.search({ ...view, queries: [query] }),
        () => store.searchSessions({ queries: [query] }),
      ]) {
        const before = performance.now();
        const result = read();
        if (n) samples.push(performance.now() - before);
        assert.ok("hits" in result);
        if (n === 1) {
          if (
            query === "量子纠缠路由"
              ? result.confident === false && !result.hits.length
              : query === why
                ? result.evidence?.chain.some((r) => r.rationale?.includes("code fences"))
                : query === "公理设计"
                  ? result.hits.some((h) => /Axiomatic Design|FR-DP/.test("excerpt" in h ? h.excerpt : h.text))
                  : /retry|exit code/.test(JSON.stringify(result.hits[0]))
          )
            successes++;
        }
      }
    }
  samples.sort((a, b) => a - b);
  store.close();
  const ms = (p: number) => Number(samples[Math.floor(p * samples.length)]?.toFixed(3));
  t.diagnostic(
    JSON.stringify({
      successes,
      total: 8,
      calls: samples.length,
      p50ms: ms(0.5),
      p95ms: ms(0.95),
      bytes: storage(home),
    }),
  );
  assert.equal(successes, 8);
});
