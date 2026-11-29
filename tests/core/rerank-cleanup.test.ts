// A reranker that misbehaves on the wire: error headers with a body left open, and a 200 answer longer than any
// valid one. Fallback must release the stream, and a long body must stop being read at the bound.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { finishLibrarySearch, probeRerank, startLibrarySearch } from "../../packages/core/src/rerank.ts";
import { TEST_RANK_ENV, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

test("gateway batch distinguishes its per-call and total deadlines and aborts either request", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "note", "lantern\n");
  const signals: AbortSignal[] = [];
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RERANK_ENV,
    fetch: (_url, { signal }) => {
      signals.push(signal);
      return new Promise<Response>(() => {});
    },
  });
  const pending = startLibrarySearch(store, { scopes: ["user"], maxTier: "open", queries: ["lantern"] }, host.env);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [callMs, totalMs, reason] of [
    [30, 40, "the judge model did not answer within 30 ms"],
    [80, 50, "timed out after 50 ms"],
  ] as const) {
    const result = finishLibrarySearch(pending, { ...host, rerankTimeouts: { callMs, totalMs } });
    const signal = signals.at(-1);
    t.mock.timers.tick(Math.min(callMs, totalMs) - 1);
    assert.equal(signal?.aborted, false);
    t.mock.timers.tick(1);
    assert.deepEqual((await result).rerank, { applied: false, reason });
    assert.equal(signal?.aborted, true);
  }
});

test("choice HTTP failure and either deadline retain the noul batch and release all timers and abort listeners", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "first", "lantern first\n");
  ingestScoped(store, dir, "second", "lantern second\n");
  const pending = startLibrarySearch(
    store,
    { scopes: ["user"], maxTier: "open", queries: ["lantern"] },
    TEST_RERANK_ENV,
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const scheduled = t.mock.method(globalThis, "setTimeout");
  const cleared = t.mock.method(globalThis, "clearTimeout");
  const subscribed = t.mock.method(AbortSignal.prototype, "addEventListener");
  for (const failure of ["http", "call", "total"] as const) {
    const first = Promise.withResolvers<Response>();
    const comparing = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const host = fakeHost({
      homeDir: dir,
      env: TEST_RERANK_ENV,
      fetch: (_url, { body, signal }) => {
        signals.push(signal);
        if (!JSON.parse(body).questions.best) return first.promise;
        comparing.resolve();
        return failure === "http"
          ? Promise.resolve(new Response(null, { status: 503 }))
          : new Promise<Response>(() => {});
      },
    });
    const result = finishLibrarySearch(pending, { ...host, rerankTimeouts: { callMs: 80, totalMs: 100 } });
    t.mock.timers.tick(failure === "total" ? 60 : 5);
    first.resolve(Response.json({ answers: { p0: { noul: 0.96 }, p1: { noul: 0.98 } }, usage: { input_tokens: 71 } }));
    await comparing.promise;
    if (failure !== "http") {
      t.mock.timers.tick((failure === "total" ? 40 : 80) - 1);
      assert.equal(signals[1]?.aborted, false);
      t.mock.timers.tick(1);
    }
    const ranked = await result;
    assert.ok("hits" in ranked);
    assert.deepEqual(
      ranked.hits.map(({ relevance }) => relevance),
      [0.98, 0.96],
    );
    assert.deepEqual(ranked.rerank, {
      applied: true,
      candidates: 2,
      underThreshold: 0,
      overLimit: 0,
      ms: 0,
      inputTokens: 71,
    });
    assert.equal(host.fetches.length, 2);
    assert.ok(signals.every((signal) => signal.aborted));
    assert.deepEqual(
      new Set(cleared.mock.calls.map((call) => call.arguments[0])),
      new Set(scheduled.mock.calls.map((call) => call.result)),
    );
    for (const call of subscribed.mock.calls) {
      assert.ok(call.this instanceof AbortSignal);
      assert.equal(getEventListeners(call.this, "abort").length, 0);
    }
  }
});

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

  const judged = longAnswer();
  assert.deepEqual((await search(TEST_RERANK_ENV, judged.fetch)).rerank, {
    applied: false,
    reason: `the gateway's answer was longer than ${ANSWER_MAX_BYTES} bytes`,
  });
  stoppedAtBound(judged, "a gateway");
  const probed = longAnswer();
  const probe = await probeRerank(fakeHost({ homeDir: dir, env: TEST_RERANK_ENV, fetch: probed.fetch }));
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
