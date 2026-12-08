// A reranker that misbehaves on the wire: error headers with a body left open, and a 200 answer longer than any
// valid one. Fallback must release the stream, and a long body must stop being read at the bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { finishLibrarySearch, probeRerank, startLibrarySearch } from "../../packages/core/src/rerank.ts";
import { TEST_RANK_ENV, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

test("rerank fallback aborts a 503 response whose streaming body has not ended", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "note", "lantern note\n");
  const signals: AbortSignal[] = [];
  let bodyOpen = false;
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: async (_url, init) => {
      signals.push(init.signal);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyOpen = true;
          controller.enqueue(new TextEncoder().encode("service unavailable; more bytes pending"));
          init.signal.addEventListener(
            "abort",
            () => {
              bodyOpen = false;
              controller.close();
            },
            { once: true },
          );
        },
      });
      return new Response(body, { status: 503 });
    },
  });
  const pending = startLibrarySearch(store, { scopes: ["user"], maxTier: "open", queries: ["lantern"] }, host.env);
  const result = await finishLibrarySearch(pending, host);
  assert.equal(result.rerank.applied, false);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, true, "fallback must release the still-streaming error response");
  assert.equal(bodyOpen, false);
});

/** A synthetic chat endpoint. */
const CHAT_ENV = {
  AGENT_WHISKER_RERANK_URL: "https://chat.test/chat/completions",
  AGENT_WHISKER_RERANK_MODEL: "test/chat",
};

/** rerank.ts's bound on an answer's body, in bytes; pinned here so that a change of it is a choice. */
const ANSWER_MAX_BYTES = 1_048_576;
const PULL_BYTES = 64 * 1024;

/**
 * A reranker that answers 200 with 16 MiB of spaces, made PULL_BYTES at a time as the reader asks for them; pulled()
 * is how many bytes were made, cancelled() whether the reader cancelled the rest.
 */
function longAnswer(): { fetch: HostFetch; pulled(): number; cancelled(): boolean } {
  let pulled = 0;
  let cancelled = false;
  const chunk = new Uint8Array(PULL_BYTES).fill(0x20);
  const fetch: HostFetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= 16 * 1024 * 1024) {
            controller.close();
            return;
          }
          pulled += chunk.byteLength;
          controller.enqueue(chunk.slice());
        },
        cancel() {
          cancelled = true;
        },
      }),
      { status: 200 },
    );
  return { fetch, pulled: () => pulled, cancelled: () => cancelled };
}

test("an answer longer than the bound falls back in either format, and its body is read no further", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "note", "lantern note\n");
  const search = (env: Record<string, string>, fetch: HostFetch) => {
    const host = fakeHost({ homeDir: dir, env, fetch });
    const pending = startLibrarySearch(store, { scopes: ["user"], maxTier: "open", queries: ["lantern"] }, host.env);
    return finishLibrarySearch(pending, host);
  };
  const stoppedAtBound = (answer: ReturnType<typeof longAnswer>, what: string) => {
    assert.equal(answer.cancelled(), true, `${what}: the rest of the body is cancelled`);
    assert.ok(answer.pulled() <= ANSWER_MAX_BYTES + 4 * PULL_BYTES, `${what}: ${answer.pulled()} bytes were made`);
  };

  const ranked = longAnswer();
  const pool = await search(TEST_RANK_ENV, ranked.fetch);
  assert.deepEqual(pool.rerank, {
    applied: false,
    reason: `the rerank server's answer was longer than ${ANSWER_MAX_BYTES} bytes`,
  });
  assert.equal("hits" in pool && pool.hits.length, 1, "the lexical order is kept");
  stoppedAtBound(ranked, "a rerank server");

  const chatted = longAnswer();
  assert.deepEqual((await search(CHAT_ENV, chatted.fetch)).rerank, {
    applied: false,
    reason: `the gateway's answer was longer than ${ANSWER_MAX_BYTES} bytes`,
  });
  stoppedAtBound(chatted, "a chat endpoint");
  const probed = longAnswer();
  const probe = await probeRerank(fakeHost({ homeDir: dir, env: CHAT_ENV, fetch: probed.fetch }));
  assert.equal(
    probe.state === "failed" && probe.reason,
    `the gateway's answer was longer than ${ANSWER_MAX_BYTES} bytes`,
  );
  stoppedAtBound(probed, "the doctor probe");

  // A valid answer of exactly the bound is read; one byte more is not.
  const ranking = JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] });
  const padded =
    (bytes: number): HostFetch =>
    async () =>
      new Response(ranking + " ".repeat(bytes - ranking.length), { status: 200 });
  assert.equal((await search(TEST_RANK_ENV, padded(ANSWER_MAX_BYTES))).rerank.applied, true);
  assert.deepEqual((await search(TEST_RANK_ENV, padded(ANSWER_MAX_BYTES + 1))).rerank, {
    applied: false,
    reason: `the rerank server's answer was longer than ${ANSWER_MAX_BYTES} bytes`,
  });
});
