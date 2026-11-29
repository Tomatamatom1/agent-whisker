// AGENT_WHISKER_RERANK switches reranking off for `off`, `0`, `false` and `no` (any case, surrounding space ignored);
// unset, `on` and any other value leave it on. A fake fetch counts the requests a search sends, so a switched-off
// search is seen to send none. Every URL and key here is made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { finishLibrarySearch, startLibrarySearch } from "../../packages/core/src/rerank.ts";
import { TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

/** The number of requests a search of one open note sends under AGENT_WHISKER_RERANK = value (unset for undefined). */
async function requestsWith(t: Parameters<typeof setupSearch>[0], value: string | undefined): Promise<number> {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "open", "lantern marker\n");
  const env: Record<string, string> = { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_KEY: "sk-made-up-key" };
  if (value !== undefined) env.AGENT_WHISKER_RERANK = value;
  const host = fakeHost({ homeDir: dir, env, fetch: async () => Response.json({ answers: { p0: { noul: 0.9 } } }) });
  const query = { scopes: ["user"], maxTier: "open", queries: ["lantern"], limit: 5 } as const;
  const result = await finishLibrarySearch(startLibrarySearch(store, query, host.env), host);
  assert.ok("hits" in result);
  assert.equal(result.hits.length, 1);
  assert.equal(result.rerank.applied, host.fetches.length > 0, "applied says whether a request was sent");
  return host.fetches.length;
}

test("off, 0, false and no switch reranking off, in any case and with surrounding space", async (t) => {
  for (const value of ["off", "0", "false", "no", " OFF ", "False", "NO", " 0 ", "\tFalse\n"]) {
    assert.equal(await requestsWith(t, value), 0, JSON.stringify(value));
  }
});

test("unset and on leave reranking on", async (t) => {
  for (const value of [undefined, "on", " ON ", "1", "true"]) {
    assert.equal(await requestsWith(t, value), 1, String(value));
  }
});

// Today's code switches off only for `off`; any other word, `maybe` included, leaves reranking on. The contract says
// the same ("anything else behave as today"); doctor's row is what warns about such a word.
test("another value leaves reranking on, as before", async (t) => {
  assert.ok((await requestsWith(t, "maybe")) > 0);
});
