// Unreadable blocks consume slots; neither network fallback nor reranking may silently replace them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { finishLibrarySearch, startLibrarySearch } from "../../packages/core/src/rerank.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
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
    fetch: judgeFetch(() => 0.9),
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
