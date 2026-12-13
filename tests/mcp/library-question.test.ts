// Tests library_search with a question and no queries, and with queries and no question: a question longer than a
// query may be stands in cut while the judge reads it whole, its note naming the judge only when one ran; the CJK
// advice fits a call without queries, and the judge's stand-in question prefers a later natural-language query to an
// ASCII keyword bag. Synthetic library and a fake rerank server; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { standInQuery } from "../../packages/mcp/src/tools/library.ts";
import { ingestScoped } from "../core/search-helpers.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

type Answer = { note?: string; usage?: string[]; rerank?: { applied: boolean } };

test("a question over 1024 bytes without queries runs, its head searched and the whole of it judged", async (t) => {
  const lib = library(t);
  const host = lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });
  const server = startServer(t, host);
  await server.initialize();
  const question = `Which lantern notes ${"describe the wick and the glass of a lantern ".repeat(60)}?`;
  assert.ok(Buffer.byteLength(question) > 1024 && Buffer.byteLength(question) <= 4096);
  const outcome = await server.call("library_search", { question });
  assert.equal(outcome.isError, false, outcome.text);
  const judged = host.fetches.map(({ body }) => (JSON.parse(body) as { query: string }).query);
  assert.ok(judged.length > 0);
  for (const query of judged) assert.equal(query, question, "the judge reads the whole question");
  const { note, rerank } = outcome.value as Answer;
  assert.equal(rerank?.applied, true);
  assert.match(note ?? "", /^queries was not given and question is longer than a query may be \(1024 bytes\)/u);
  assert.match(note ?? "", /the judge read all of question\./u);
});

test("a question over 1024 bytes with rerank false says only that its head was searched, not that a judge read it", async (t) => {
  const lib = library(t);
  const host = lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });
  const server = startServer(t, host);
  await server.initialize();
  const question = `Which lantern notes ${"describe the wick and the glass of a lantern ".repeat(60)}?`;
  assert.ok(Buffer.byteLength(question) > 1024);
  const outcome = await server.call("library_search", { question, rerank: false });
  assert.equal(outcome.isError, false, outcome.text);
  assert.equal(host.fetches.length, 0, "no judge ran");
  const { note, rerank } = outcome.value as Answer;
  assert.equal(rerank?.applied, false);
  assert.match(note ?? "", /^queries was not given and question is longer than a query may be \(1024 bytes\)/u);
  assert.match(note ?? "", /head was searched as the one query/u);
  assert.doesNotMatch(note ?? "", /judge/u);
});

test("a question over 1024 bytes with no judge configured says nothing of a judge either", async (t) => {
  const lib = library(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const question = `Which lantern notes ${"describe the wick and the glass of a lantern ".repeat(60)}?`;
  const outcome = await server.call("library_search", { question });
  assert.equal(outcome.isError, false, outcome.text);
  const { note, rerank } = outcome.value as Answer;
  assert.equal(rerank?.applied, false);
  assert.match(note ?? "", /head was searched as the one query/u);
  assert.doesNotMatch(note ?? "", /judge/u);
});

test("one search string needs no fallback notice, even with a configured judge", async (t) => {
  const lib = library(t);
  const host = lib.host(lib.alpha.dir, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });
  const server = startServer(t, host);
  await server.initialize();
  for (const args of [{ query: "lantern" }, { question: "lantern" }, { queries: ["lantern"] }]) {
    const outcome = await server.call("library_search", args);
    assert.equal(outcome.isError, false, outcome.text);
    const answer = outcome.value as Answer;
    assert.equal(answer.rerank?.applied, true);
    assert.equal(answer.note, undefined);
  }
  for (const request of host.fetches) assert.equal(JSON.parse(request.body).query, "lantern");
});

test("quoted searches keep exact matches local unless ranking is requested", async (t) => {
  const lib = library(t);
  const host = lib.host(lib.alpha.dir, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.1) });
  const server = startServer(t, host);
  await server.initialize();
  const query = '"aardvark lantern"';
  const result = await server.call("library_search", { query });
  assert.equal(result.isError, false, result.text);
  const answer = result.value as Answer & { hits: { text: string }[] };
  assert.equal(host.fetches.length, 0);
  assert.equal(answer.rerank?.applied, false);
  assert.match(answer.hits[0]?.text ?? "", /aardvark lantern/iu);
  const requested = await server.call("library_search", { query, rerank: true });
  assert.equal(requested.isError, false, requested.text);
  assert.equal((requested.value as Answer).rerank?.applied, true);
  assert.ok(host.fetches.length > 0);
});

test("library_search keeps a Chinese title and intact passage in the pool ahead of scattered words", async (t) => {
  const lib = library(t);
  const query = "缓存失效";
  const text = "缓存失效后需要重新生成索引，恢复前应检查磁盘空间和本地目录权限。";
  const [title, body, hidden] = withStore(lib.home, (store) => {
    const cover = ingestScoped(store, lib.homeDir, "cover", "维护手册封面。", { title: query });
    const guide = ingestScoped(store, lib.homeDir, "guide", text, { title: "离线修复指南" });
    const secret = ingestScoped(store, lib.homeDir, "secret", query, { title: query, tier: "sensitive" });
    for (let i = 0; i < 60; i++) {
      const noise = i % 2 ? `清理缓存 ${i}，令牌失效。` : `清理第 ${i} 个缓存。失效的令牌需更新。`;
      ingestScoped(store, lib.homeDir, `noise-${i}`, noise);
    }
    return [cover.docId, guide.docId, secret.docId] as const;
  });
  const seen: string[] = [];
  const host = lib.host(lib.elsewhere, {
    env: TEST_RERANK_ENV,
    fetch: judgeFetch(({ passage }) => {
      seen.push(passage);
      return passage.includes(text) ? 0.99 : 0.01;
    }),
  });
  const server = startServer(t, host);
  await server.initialize();
  const grouped = await server.call("library_search", { query, group: "document", rerank: false });
  assert.equal(grouped.isError, false, grouped.text);
  const { documents } = grouped.value as { documents: { doc: string; titleMatch?: true }[] };
  assert.equal(documents[0]?.titleMatch, true);
  assert.deepEqual(
    documents.slice(0, 2).map((doc) => doc.doc),
    [title, body],
  );
  assert.ok(!grouped.text.includes(hidden));
  assert.equal(host.fetches.length, 0);
  const ranked = await server.call("library_search", { query, rerank: true, rerank_pool: 2 });
  assert.equal(ranked.isError, false, ranked.text);
  const { hits } = ranked.value as { hits: { doc: string; chunk: number }[] };
  assert.equal(hits[0]?.doc, body);
  assert.equal(seen.length, 2);
  assert.ok(seen.some((passage) => passage.includes(text)));
  const read = await server.call("library_read", { doc: body, chunk: hits[0]?.chunk });
  assert.equal(read.isError, false, read.text);
  assert.equal((read.value as { text: string }).text, text);
});

test("the CJK advice of a call without queries asks only for keyword queries", async (t) => {
  const lib = library(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const outcome = await server.call("library_search", { question: "lantern 灯笼的灯芯怎么保养" });
  assert.equal(outcome.isError, false, outcome.text);
  const usage = (outcome.value as Answer).usage ?? [];
  assert.equal(usage.length, 1, JSON.stringify(outcome.value));
  assert.match(usage[0] ?? "", /add keyword queries in that language in queries\.$/u);
  assert.doesNotMatch(usage[0] ?? "", /put the original question in question/u);
});

test("without a question the judge reads a later CJK query rather than an ASCII keyword bag", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => ingestScoped(store, lib.homeDir, "wick", "Trim a lantern wick before lighting."));
  const host = lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });
  const server = startServer(t, host);
  await server.initialize();
  const queries = ["lantern wick", "灯笼的灯芯怎么保养"];
  const outcome = await server.call("library_search", { queries });
  assert.equal(outcome.isError, false, outcome.text);
  const judged = host.fetches.map(({ body }) => (JSON.parse(body) as { query: string }).query);
  assert.ok(judged.length > 0);
  for (const query of judged) assert.equal(query, queries[1]);
  assert.match((outcome.value as Answer).note ?? "", /^No question was given, so the judge ranked by queries\[1\]\./u);
});

test("standInQuery keeps a short question and cuts a long one to 1024 bytes at a word or character", () => {
  assert.equal(standInQuery("short question"), "short question");
  const words = "lantern wick ".repeat(200);
  const cut = standInQuery(words);
  assert.ok(Buffer.byteLength(cut) <= 1024);
  assert.ok(words.startsWith(cut));
  assert.match(cut, /(lantern|wick)$/u, "cut at a word's end");
  const cjk = "灯".repeat(1000);
  const cjkCut = standInQuery(cjk);
  assert.ok(Buffer.byteLength(cjkCut) <= 1024 && Buffer.byteLength(cjkCut) > 1020);
  assert.ok(cjkCut.isWellFormed());
  const emoji = "😀".repeat(400);
  assert.ok(standInQuery(emoji).isWellFormed());
  assert.ok(Buffer.byteLength(standInQuery(emoji)) <= 1024);
});
