import assert from "node:assert/strict";
import { test } from "node:test";
import { finishLibrarySearch, prepareSemantic, startLibrarySearch } from "../../packages/core/src/index.ts";
import { embedFetch, FAKE_DIMS } from "../helpers/fake-embed.ts";
import { rankFetch, TEST_RANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { dialogue, noise, view, why } from "./epistemic-fixture.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";
import { embedAll, embedHost } from "./vector-helpers.ts";

test("when only empty tables and repeated logs match, exact lookups remain available", (t) => {
  const { store, dir } = setupSearch(t);
  const template = "### 决策记录\n| 日期 | 决策 | 理由 |\n| --- | --- | --- |\n| - | - | - |";
  const spam = `${noise}\n`.repeat(40);
  dialogue(dir, store, [template, spam]);
  ingestScoped(store, dir, "form", template);
  ingestScoped(store, dir, "log", spam);
  for (const q of ["决策记录", "wrapper_run.log"]) {
    for (const find of [
      (query: string) => store.search({ ...view, queries: [query] }),
      (query: string) => store.searchSessions({ queries: [query] }),
    ]) {
      const natural = find(q),
        literal = find(`"${q}"`);
      assert.ok("hits" in natural && "hits" in literal);
      assert.equal(natural.confident, false, q + JSON.stringify(natural).slice(0, 190));
      assert.equal(natural.hits.length, 0);
      assert.ok(literal.hits.length);
    }
  }
});

test("neither a perfect nearest neighbour nor a second translation can invent missing evidence", async (t) => {
  const { store, dir } = setupSearch(t);
  const text = "The axiomatic foundations of mathematics. The proposal discusses cache policy.";
  const other = "We adopted adaptive batching because it saves time.";
  dialogue(dir, store, [text, other]);
  ingestScoped(store, dir, "geometry", text);
  ingestScoped(store, dir, "batching", other);
  store.syncIndex();
  const vec = Array.from({ length: FAKE_DIMS }, (_, i) => Number(i === 0));
  const embed = embedHost(dir, { fetch: embedFetch({ reply: () => ({ vectors: (xs) => xs.map(() => vec) }) }) });
  await embedAll(store, embed);
  const semantic = await prepareSemantic(embed, { queries: ["topic"] });
  assert.ok(semantic);
  for (const queries of [
    ["公理设计", "Axiomatic Design"],
    ["公理设计", "adjacent geometry"],
    ["cobalt battery"],
    ["Why did we reject adaptive batching?"],
    [why],
    ["Is there a record of cache expiry?"],
    ["量子纠缠路由"],
  ]) {
    for (const found of [store.search({ ...view, queries, semantic }), store.searchSessions({ queries })]) {
      assert.ok("hits" in found);
      assert.equal(found.confident, false, queries.join(","));
      assert.equal(found.hits.length, 0);
    }
  }
  const discovery = store.search({ ...view, queries: ["导航"], semantic });
  assert.equal(discovery.confident, false);
  assert.equal(discovery.evidence?.status, "partial");
  const weak = store.search({
    ...view,
    queries: ["导航"],
    semantic: { ...semantic, vector: Float32Array.from(vec, (_, i) => (i === 0 ? 0.005 : Number(i === 1))) },
  });
  assert.deepEqual(weak.hits, []);
  assert.equal(weak.confident, false);
});

test("an unrelated high-scoring fragment cannot displace grounded evidence", async (t) => {
  const { store, dir } = setupSearch(t);
  ingestScoped(store, dir, "unrelated", "Solid state drives use flash.");
  const good = ingestScoped(store, dir, "cell", "A solid state battery uses a solid electrolyte.");
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RANK_ENV,
    fetch: rankFetch((req) => req.documents.map((x) => (x.includes("flash") ? 0.99 : 0.75))),
  });
  const result = await finishLibrarySearch(
    startLibrarySearch(store, { ...view, queries: ["solid state battery"] }, host.env),
    host,
  );
  assert.ok("hits" in result && result.rerank.applied);
  assert.equal(result.hits[0]?.docId, good.docId);
  assert.equal(result.rerank.candidates, 1);
});

test("a custom Chinese compound matches before single-word noise even across ambiguous segmentation", (t) => {
  const { store, dir } = setupSearch(t);
  const needle = "稀疏格路由";
  const clutter = Array.from({ length: 65 }, (_, i) => `稀疏。路由设置指南 ${i}`);
  dialogue(dir, store, [...clutter, `已测试${needle}的吞吐量。`]);
  ingestScoped(store, dir, "guides", clutter.map((x) => `## ${x}\n\n${x}`).join("\n\n"));
  const signal = ingestScoped(store, dir, "routing", `已测试${needle}的吞吐量。`);
  assert.equal(store.search({ ...view, queries: [needle], limit: 1 }).hits[0]?.docId, signal.docId);
  const session = store.searchSessions({ queries: [needle], limit: 1 });
  assert.ok(session.mode === "hits" && session.hits[0]?.at === 65);
});

test("longer near misses need support for the subject, even when a keyword or a unit matches", async (t) => {
  const { store, dir } = setupSearch(t);
  const texts = [
    "The query cache had a fixed clock for tests.",
    "Meeting: battery life in electric cars was three hours.",
    "We discussed the ordinary diffusion of gas.",
    "代理缓存服务目前正常。",
    "普通电池供电。固态硬盘可以改善电脑速度。",
    "The ledger retention period is 48 hours.",
  ];
  dialogue(dir, store, texts);
  for (const [i, text] of texts.entries()) ingestScoped(store, dir, `source${i}`, text);
  const host = fakeHost({ homeDir: dir, env: TEST_RANK_ENV, fetch: rankFetch((req) => req.documents.map(() => 1)) });
  for (const [wanted, queries] of [
    [
      false,
      [
        "量子 代理缓存",
        "固态电池寿命是多少？",
        "solid state battery endurance",
        "How long does a solid state battery last?",
        "quantum query cache coherence",
        "Wi-Fi cache pressure",
        "2023 solid-state battery",
      ],
    ],
    [true, ["代理缓存", "battery life", "How long is the ledger retention period?", "fixed clock"]],
  ] as const)
    for (const query of queries) {
      const input = { ...view, queries: [query] };
      const ranked = await finishLibrarySearch(startLibrarySearch(store, input, host.env), host);
      for (const found of [store.search(input), store.searchSessions({ queries: [query] }), ranked]) {
        assert.ok("hits" in found && found.hits);
        assert.equal(found.hits.length > 0, wanted, query);
        assert.equal(found.confident !== false, wanted, query);
      }
    }
});
