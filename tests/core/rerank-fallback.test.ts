// Unreadable blocks consume slots; neither network fallback nor reranking may silently replace them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { finishLibrarySearch, startLibrarySearch } from "../../packages/core/src/rerank.ts";
import { TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { blobFile } from "./index-helpers.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

test("rerank fallback preserves unreadable slots at the caller limit in passage and document modes", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 3; i++) ingestScoped(store, dir, `note${i}`, `lantern marker${i}\n`);
  const query = { scopes: ["user"], maxTier: "open", queries: ["lantern"] } as const;
  const before = store.search({ ...query, limit: 50 });
  assert.equal(before.hits.length, 3);
  for (const hit of [before.hits[0], before.hits[2]]) {
    assert.ok(hit);
    rmSync(blobFile(home, createHash("sha256").update(hit.text).digest("hex")));
  }
  for (const group of [undefined, "document"] as const) {
    for (const limit of [1, 2, 3]) {
      const scoped = { ...query, ...(group === undefined ? {} : { group }), limit };
      const host = fakeHost({
        homeDir: dir,
        env: TEST_RERANK_ENV,
        fetch: async () => new Response(null, { status: 503 }),
      });
      const off = await finishLibrarySearch(startLibrarySearch(store, { ...scoped, rerank: false }, host.env), host);
      if (group === undefined && limit === 1) {
        assert.ok("hits" in off);
        assert.deepEqual(off.hits, []);
        assert.equal(off.dropped, 1);
      }
      const pending = startLibrarySearch(store, scoped, host.env);
      const fallback = await finishLibrarySearch(pending, host);
      assert.deepEqual({ ...fallback, rerank: off.rerank }, off, `${group ?? "passage"}, limit ${limit}`);
    }
  }
});

test("an invalid gateway batch falls back; exactly one fifth invalid reserves its lexical slot", async (t) => {
  const { dir, store } = setupSearch(t);
  for (let index = 0; index < 5; index++) ingestScoped(store, dir, `note${index}`, `lantern marker${index}\n`);
  const query = { scopes: ["user"], maxTier: "open", queries: ["lantern"], group: "document" } as const;
  const search = async (response: () => Response) => {
    const host = fakeHost({ homeDir: dir, env: TEST_RERANK_ENV, fetch: async () => response() });
    const result = await finishLibrarySearch(startLibrarySearch(store, query, host.env), host);
    assert.ok("documents" in result);
    assert.equal(host.fetches.length, 1);
    return result;
  };
  const malformed = "the gateway's answer was not a judge score";
  for (const [response, reason] of [
    [() => new Response("not json"), malformed],
    [() => Response.json({}), malformed],
    [() => Response.json({ answers: [] }), malformed],
    [
      () =>
        Response.json({ answers: { a: { noul: 0.9 }, p0: { noul: "1" }, p1: { noul: 1.01 }, p2: { noul: -0.01 } } }),
      malformed,
    ],
    [
      () => Response.json({ answers: { p0: { noul: 1 }, p1: { noul: 0 }, p4: { noul: 0.5 } } }),
      "more than a fifth of the judge calls failed (2 of 5)",
    ],
    [() => new Response(null, { status: 401 }), "the gateway rejected the key (HTTP 401)"],
    [() => new Response(null, { status: 503 }), "the gateway answered HTTP 503"],
  ] as const) {
    assert.deepEqual((await search(response)).rerank, { applied: false, reason });
  }
  const lexical = (await search(() => Response.json({}))).documents;
  const partial = await search(() =>
    Response.json({
      answers: { p0: { noul: 0 }, p2: { noul: 0.4 }, p3: { noul: 0.8 }, p4: { noul: 1 } },
      usage: { input_tokens: 29 },
    }),
  );
  assert.deepEqual(partial.rerank, { applied: true, candidates: 5, failed: 1, overLimit: 0, ms: 0, inputTokens: 29 });
  assert.deepEqual(
    partial.documents.map(({ docId, relevance }) => [docId, relevance]),
    [
      [lexical[4]?.docId, 1],
      [lexical[1]?.docId, null],
      [lexical[3]?.docId, 0.8],
      [lexical[2]?.docId, 0.4],
      [lexical[0]?.docId, 0],
    ],
  );
});

test("successful reranking reserves unreadable caller slots and excludes later unreadable counts", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 3; i++) ingestScoped(store, dir, `note${i}`, `lantern marker${i}\n`);
  const query = { scopes: ["user"], maxTier: "open", queries: ["lantern"] } as const;
  const before = store.search({ ...query, limit: 50 });
  for (const hit of [before.hits[0], before.hits[2]]) {
    assert.ok(hit);
    rmSync(blobFile(home, createHash("sha256").update(hit.text).digest("hex")));
  }
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: async () => Response.json({ answers: { p0: { noul: 0.9 } } }),
  });
  for (const limit of [1, 2]) {
    const pending = startLibrarySearch(store, { ...query, limit }, host.env);
    const result = await finishLibrarySearch(pending, host);
    assert.ok("hits" in result);
    assert.equal(result.rerank.applied, true);
    assert.equal(result.dropped, 1);
    assert.equal(result.hits.length, limit - 1);
  }
  const grouped = await finishLibrarySearch(
    startLibrarySearch(store, { ...query, group: "document", limit: 1 }, host.env),
    host,
  );
  assert.ok("documents" in grouped);
  assert.equal(grouped.rerank.applied, true);
  assert.equal(grouped.documents.length, 1);
  assert.equal(grouped.dropped, 2, "document mode counts unreadable chunks before grouping, not document slots");
});
