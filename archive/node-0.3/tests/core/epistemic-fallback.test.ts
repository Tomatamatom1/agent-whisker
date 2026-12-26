import assert from "node:assert/strict";
import { test } from "node:test";
import { finishLibrarySearch, prepareSemantic, startLibrarySearch } from "../../packages/core/src/index.ts";
import { embedFetch } from "../helpers/fake-embed.ts";
import { judgeFetch, rankFetch, TEST_RANK_ENV, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { dialogue, view } from "./epistemic-fixture.ts";
import { ingestScoped, once, setupSearch, withSearchHook } from "./search-helpers.ts";
import { embedAll, embedHost } from "./vector-helpers.ts";

const lease = "付款额变动时，负债按修订后的折现率重新计量，并同步调整使用权资产。租赁期变化也一样。";
const minutes = "周会纪要。usearch 和 sqlite-vec 实测后出局，主要是体积问题，自己写的内核已经够用。";

test("what the local rules cannot vouch for is listed as unsure, not withheld, in both stores", (t) => {
  const { dir, store } = setupSearch(t);
  const source = ingestScoped(store, dir, "lease", lease);
  dialogue(dir, store, [lease]);
  const queries = ["租赁负债怎么重新计量"];
  const library = store.search({ ...view, queries });
  const sessions = store.searchSessions({ queries });
  assert.ok(sessions.mode === "hits");
  assert.equal(library.hits[0]?.docId, source.docId);
  assert.equal(sessions.hits[0]?.at, 0);
  for (const found of [library, sessions]) {
    assert.equal(found.confident, false);
    assert.equal(found.evidence?.status, "insufficient");
  }
});

test("a decision told in plain prose is found by ordinary search, and the answer says no record of it exists", (t) => {
  const { dir, store } = setupSearch(t);
  const noise = Array.from({ length: 12 }, (_, i) => `我们为什么没有采用这个办法？讨论 ${i}，后来放弃了。`);
  for (const [i, text] of noise.entries()) ingestScoped(store, dir, `noise-${i}`, text);
  const source = ingestScoped(store, dir, "minutes", minutes);
  dialogue(dir, store, [...noise, minutes]);
  for (const query of ["why did we reject usearch?", "我们为什么没采用 sqlite-vec？"]) {
    const library = store.search({ ...view, queries: [query] });
    const sessions = store.searchSessions({ queries: [query] });
    assert.ok(sessions.mode === "hits");
    assert.equal(library.hits[0]?.docId, source.docId, query);
    assert.equal(sessions.hits[0]?.at, noise.length, query);
    for (const found of [library, sessions]) {
      assert.equal(found.confident, false);
      assert.equal(found.evidence?.status, "partial");
      assert.ok(found.evidence.missing?.includes("decision"));
      assert.deepEqual(found.evidence.chain, []);
    }
  }
});

test("a passage only the vectors reach is listed for a whole question", async (t) => {
  const { dir, store } = setupSearch(t);
  const source = ingestScoped(store, dir, "impairment", "Impairment is recognised below the carrying amount.");
  store.syncIndex();
  const queries = ["机器不值那么多钱了怎么处理"];
  const host = embedHost(dir, { fetch: embedFetch({ concepts: [["impairment", ...queries]] }) });
  await embedAll(store, host);
  const semantic = await prepareSemantic(host, { queries });
  assert.ok(semantic);
  const found = store.search({ ...view, queries, semantic });
  assert.equal(found.hits[0]?.docId, source.docId);
  assert.equal(found.confident, false);
});

test("a judge with a threshold settles what the local rules doubt; a ranker without one and a missing decision do not", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "lease", lease);
  ingestScoped(store, dir, "minutes", minutes);
  const run = async (query: string, ranker: boolean) => {
    const host = fakeHost({
      homeDir: dir,
      env: ranker ? TEST_RANK_ENV : TEST_RERANK_ENV,
      fetch: ranker ? rankFetch((request) => request.documents.map(() => 0.99)) : judgeFetch(() => 0.9),
    });
    const found = await finishLibrarySearch(startLibrarySearch(store, { ...view, queries: [query] }, host.env), host);
    assert.ok("hits" in found && found.rerank.applied, JSON.stringify(found.rerank));
    assert.ok(found.hits.length);
    return found;
  };
  const judged = await run("租赁负债怎么重新计量", false);
  assert.equal(judged.confident, undefined);
  assert.equal(judged.evidence, undefined);
  assert.equal((await run("租赁负债怎么重新计量", true)).confident, false);
  const decision = await run("why did we reject usearch?", false);
  assert.equal(decision.confident, false);
  assert.equal(decision.evidence?.status, "partial");
});

test("a write between the two reads drops the chain, which may be out of date, and keeps the hits", (t) => {
  const { dir, store } = setupSearch(t);
  const source = ingestScoped(store, dir, "choice", "We rejected usearch because the native build failed.");
  store.syncIndex();
  const query = { ...view, queries: ["why did we reject usearch?"] };
  assert.equal(store.search(query).evidence?.chain.length, 1);
  const write = once(() => void ingestScoped(store, dir, "other", "An unrelated note about lamps."));
  const found = withSearchHook(t, "afterIndexRead", write, () => store.search(query));
  assert.equal(found.hits[0]?.docId, source.docId);
  assert.equal(found.confident, false);
  assert.equal(found.evidence?.status, "incomplete");
  assert.deepEqual(found.evidence.chain, []);
});
