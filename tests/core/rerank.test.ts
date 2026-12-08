// Tests which tiers AGENT_WHISKER_RERANK_LOCAL lets reach a loopback rerank server, with synthetic documents and fake
// servers. No test reaches the network: every request goes to a fake fetch.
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
import type { Store } from "../../packages/core/src/store.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

/** A local rerank server, and one on another machine. */
const LOCAL_URL = "http://127.0.0.1:18188/v1/rerank";
const LAN_URL = "http://reranker.lan:18188/v1/rerank";
const MODEL = "local-reranker";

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

/** A rerank server that scores every document 0.5. */
const rankFetch: HostFetch = async (_url, init) =>
  Response.json({
    results: (JSON.parse(init.body).documents as string[]).map((_, index) => ({ index, relevance_score: 0.5 })),
  });

/** A fake host with env and fetch. */
function localHost(dir: string, env: Record<string, string>, fetch: HostFetch = rankFetch): FakeHost {
  return fakeHost({ homeDir: dir, env, fetch });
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
    ...new Set(host.fetches.flatMap((request) => (JSON.parse(request.body).documents as string[]).map(markerIn))),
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
    const env = { [RERANK_ENV.url]: LOCAL_URL, [RERANK_ENV.model]: MODEL };
    const host = localHost(dir, local === undefined ? env : { ...env, [RERANK_ENV.local]: local });
    const result = await search(store, host, { maxTier: "sensitive", limit: 20 });
    assert.equal(result.rerank.applied, true, String(local));
    assert.deepEqual(sentMarkersOf(host), [...wanted].sort(), String(local));
  }
});

test("only open passages reach a loopback endpoint without AGENT_WHISKER_RERANK_LOCAL, a cloud proxy included", async (t) => {
  const { dir, store } = tieredLibrary(t);
  const host = localHost(dir, { [RERANK_ENV.url]: "http://127.0.0.1:3425/v1/rerank", [RERANK_ENV.model]: MODEL });
  const result = await search(store, host, { maxTier: "sensitive" });
  assert.equal(result.rerank.applied, true);
  assert.deepEqual(sentMarkersOf(host), [0, 1, 2].map(marker));
});

test("AGENT_WHISKER_RERANK_LOCAL with any address that is not loopback sends nothing", async (t) => {
  const { dir, store } = tieredLibrary(t);
  const cases: [Record<string, string>, string][] = [
    [{ [RERANK_ENV.url]: LAN_URL, [RERANK_ENV.model]: MODEL, [RERANK_ENV.local]: "1" }, LAN_URL],
    [
      { [RERANK_ENV.url]: "https://judge.test/v1/rerank", [RERANK_ENV.model]: "m", [RERANK_ENV.local]: "yes" },
      "https://judge.test/v1/rerank",
    ],
  ];
  for (const [env, shown] of cases) {
    const host = localHost(dir, env, async () => {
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

test("an unclear AGENT_WHISKER_RERANK_LOCAL sends nothing", async (t) => {
  const { dir, store } = tieredLibrary(t);
  const host = localHost(
    dir,
    { [RERANK_ENV.url]: LOCAL_URL, [RERANK_ENV.model]: MODEL, [RERANK_ENV.local]: "maybe" },
    async () => {
      throw new Error("no request may be sent");
    },
  );
  const reason = `${RERANK_ENV.local} is neither on (1, true, yes, on) nor off (0, false, no, off, or blank)`;
  assert.deepEqual((await search(store, host)).rerank, { applied: false, reason });
  const probe = await probeRerank(host);
  assert.ok(probe.state === "failed" && probe.reason === reason, JSON.stringify(probe));
  assert.equal(host.fetches.length, 0);
});
