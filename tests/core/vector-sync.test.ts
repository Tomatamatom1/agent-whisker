// Tests the loop of the semantic stage (core/src/vector-sync.ts): plan, embed, apply and ask again, against a fake
// endpoint: its requests (at most 16 texts, at most four at a time), what it does when the endpoint refuses an input,
// is down, slow or nonsensical, when the budget or a signal ends it, and when the index moves under it. The store is
// a real one in a temporary directory; the endpoint never touches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PASSAGE_TEMPLATE, EMBED_ENV } from "../../packages/core/src/embed.ts";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { syncVectors, type VectorSyncResult } from "../../packages/core/src/vector-sync.ts";
import {
  type EmbedReply,
  type EmbedRequest,
  embedFetch,
  embedRequests,
  TEST_EMBED_ENV,
} from "../helpers/fake-embed.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";
import { CONCEPTS, embedAll, embedHost, NOTES, vectorRows } from "./vector-helpers.ts";

const MODEL = TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL;

/** A store with the four notes ingested and indexed. */
function notes(t: Parameters<typeof setupSearch>[0]) {
  const setup = setupSearch(t);
  for (const [name, text] of Object.entries(NOTES)) ingestScoped(setup.store, setup.dir, name, text);
  setup.store.syncIndex();
  return setup;
}

/** A note of count sections of about 1.5 KB each, which the chunker makes one chunk apiece. */
function sections(name: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `# ${name} part ${i}\n\n${`${name} word${i} `.repeat(120)}\n`).join(
    "\n",
  );
}

const done = (result: VectorSyncResult) => {
  assert.ok(result.state !== "not-configured" && result.state !== "refused", JSON.stringify(result));
  return result;
};

test("a stage that is not configured or is refused does nothing, and never opens the store", async (t) => {
  let steps = 0;
  const step = <T>(): T => {
    steps++;
    throw new Error("the store must not be opened");
  };
  const quiet = fakeHost({ homeDir: notes(t).dir, fetch: embedFetch() });
  assert.deepEqual(await syncVectors(quiet, step), { state: "not-configured" });
  const refused = fakeHost({
    homeDir: quiet.homeDir,
    env: { ...TEST_EMBED_ENV, [EMBED_ENV.local]: "on", [EMBED_ENV.url]: "https://embed.test/v1" },
  });
  const result = await syncVectors(refused, step);
  assert.equal(result.state, "refused");
  assert.equal(steps, 0);
  assert.equal(quiet.fetches.length + refused.fetches.length, 0);
});

test("a sync embeds everything in requests of at most 16 texts, four at a time, and a second one has nothing to do", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 6; i++) ingestScoped(store, dir, `note${i}`, sections(`note${i}`, 10));
  store.syncIndex();
  let inFlight = 0;
  let peak = 0;
  const inner = embedFetch({ concepts: CONCEPTS });
  const fetch: HostFetch = async (url, init) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    inFlight--;
    return inner(url, init);
  };
  const host = embedHost(dir, { fetch });
  const progress: number[] = [];
  const result = done(await embedAll(store, host, { onProgress: (pending) => progress.push(pending.documents) }));
  assert.equal(result.state, "done");
  assert.deepEqual(result.state === "done" && [result.embedded, result.failed, result.pending], [
    { documents: 6, chunks: 60 },
    0,
    { documents: 0, chunks: 0 },
  ]);
  assert.equal(vectorRows(home).length, 6);
  const requests = embedRequests(host);
  assert.ok(requests.every((request) => request.input.length >= 1 && request.input.length <= 16));
  assert.equal(requests.flatMap((request) => request.input).length, 60);
  assert.ok(peak > 1 && peak <= 4, `up to four requests at once, saw ${peak}`);
  assert.equal(new Set(requests.map((request) => request.model)).size, 1);
  assert.deepEqual(progress.at(-1), 0);
  assert.ok(progress.length >= 2, "progress is reported at each plan");

  const before = host.fetches.length;
  const again = done(await embedAll(store, host));
  assert.deepEqual(again.state === "done" && again.embedded, { documents: 0, chunks: 0 });
  assert.equal(host.fetches.length, before, "nothing is sent when nothing is pending");
});

test("a budget that has passed ends the sync between two plans with the rest pending, and the next run goes on", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 4; i++) ingestScoped(store, dir, `big${i}`, sections(`big${i}`, 150));
  store.syncIndex();
  let clock = 0;
  const inner = embedFetch({ concepts: CONCEPTS });
  const fetch: HostFetch = (url, init) => {
    clock += 100;
    return inner(url, init);
  };
  const host = { ...embedHost(dir, { fetch }), now: () => clock };
  const paused = done(await embedAll(store, host, { budgetMs: 1000 }));
  assert.equal(paused.state, "paused");
  assert.equal(paused.embedded.documents, 2, "a plan of about 256 chunks took two whole documents of 150");
  assert.deepEqual(paused.pending, { documents: 2, chunks: 300 });
  assert.equal(vectorRows(home).length, 2);

  const rest = done(await embedAll(store, { ...host, now: () => 0 }));
  assert.deepEqual([rest.state, rest.embedded.documents, rest.pending.documents], ["done", 2, 0]);
  assert.equal(vectorRows(home).length, 4);
});

test("a signal that aborts ends the sync with what was embedded kept, and a signal already aborted sends nothing", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 4; i++) ingestScoped(store, dir, `big${i}`, sections(`big${i}`, 150));
  store.syncIndex();
  const early = new AbortController();
  early.abort();
  const idle = embedHost(dir);
  const none = done(await embedAll(store, idle, { signal: early.signal }));
  assert.equal(none.state, "paused");
  assert.deepEqual(none.pending, { documents: 4, chunks: 600 });
  assert.equal(idle.fetches.length, 0);

  const controller = new AbortController();
  const inner = embedFetch({ concepts: CONCEPTS });
  let sent = 0;
  const fetch: HostFetch = (url, init) => {
    // The first plan's 256 chunks are 16 requests; the signal falls during the second plan's.
    if (++sent === 24) controller.abort();
    return inner(url, init);
  };
  const stopped = done(await embedAll(store, embedHost(dir, { fetch }), { signal: controller.signal }));
  assert.equal(stopped.state, "paused");
  assert.equal(stopped.embedded.documents, 2, "the first plan's two documents were kept");
  assert.equal(vectorRows(home).length, 2);
  const rest = done(await embedAll(store, embedHost(dir)));
  assert.deepEqual([rest.state, rest.embedded.documents], ["done", 2]);
});

test("an endpoint that fails three requests in a row ends the sync as failed with its reason, and nothing is lost", async (t) => {
  const { dir, home, store } = notes(t);
  for (const [what, reply, reason] of [
    ["down", "refuse", /unreachable \(ECONNREFUSED\)/],
    ["error", { status: 500 }, /answered HTTP 500/],
    ["nonsense", "nonsense", /not one usable vector/],
    ["slow", "hang", /did not answer within 20 ms/],
  ] as const) {
    const host = { ...embedHost(dir, { fetch: embedFetch({ reply: () => reply }) }), embedTimeouts: { batchMs: 20 } };
    const result = done(await embedAll(store, host));
    assert.equal(result.state, "failed", what);
    assert.match(result.reason ?? "", reason, what);
    assert.deepEqual(result.embedded, { documents: 0, chunks: 0 }, what);
    assert.deepEqual(result.pending, { documents: 4, chunks: 4 }, what);
    assert.ok(host.fetches.length <= 4, `${what}: ${host.fetches.length} requests`);
    assert.deepEqual(vectorRows(home), [], what);
  }
  const ok = done(await embedAll(store, embedHost(dir)));
  assert.deepEqual([ok.state, ok.embedded.documents], ["done", 4]);
});

test("an endpoint that fails now and then does not stop the sync, and the documents a failure left are made on the next round", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 6; i++) ingestScoped(store, dir, `note${i}`, sections(`note${i}`, 10));
  store.syncIndex();
  // The second and the sixth request fail: never three in a row, and every round completes some documents.
  let nth = 0;
  const host = embedHost(dir, {
    fetch: embedFetch({ concepts: CONCEPTS, reply: () => (++nth === 2 || nth === 6 ? { status: 503 } : "vectors") }),
  });
  const result = done(await embedAll(store, host));
  assert.equal(result.state, "done");
  assert.equal(vectorRows(home).length, 6, "every document was made by the end");
  assert.ok(host.fetches.length > 4, "some were sent again");
});

test("an endpoint that fails so that no round finishes a document ends the sync after three rounds, not never", async (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "long", sections("long", 20));
  store.syncIndex();
  // The document's 20 texts go in two requests; the first is answered and the second never is, so it is never whole,
  // and since an answer comes between the failures none of them is three in a row.
  let nth = 0;
  const host = embedHost(dir, {
    fetch: embedFetch({ concepts: CONCEPTS, reply: () => (++nth % 2 === 0 ? { status: 503 } : "vectors") }),
  });
  const result = done(await embedAll(store, host));
  assert.equal(result.state, "failed");
  assert.match(result.reason ?? "", /answered HTTP 503/);
  assert.equal(host.fetches.length, 6, "three rounds of two requests");
  assert.deepEqual(result.pending, { documents: 1, chunks: 20 });
  assert.equal(vectorRows(home).length, 0);
});

test("a request the endpoint refuses is sent again one text at a time, and a text refused alone at half its length", async (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "one", "# One\n\nfirst alpha\n");
  ingestScoped(store, dir, "two", "# Two\n\nsecond beta\n");
  ingestScoped(store, dir, "wide", `# Wide\n\n${"😀 smile ".repeat(150)}\n`);
  store.syncIndex();
  // The endpoint takes one text at a time of at most 400 characters.
  const reply = (request: EmbedRequest): EmbedReply =>
    request.input.length > 1 || [...(request.input[0] ?? "")].length > 400 ? { status: 400 } : "vectors";
  const host = embedHost(dir, { fetch: embedFetch({ concepts: CONCEPTS, reply }) });
  const result = done(await embedAll(store, host));
  assert.deepEqual([result.state, result.embedded.documents, result.failed], ["done", 3, 0]);
  const requests = embedRequests(host);
  assert.ok(
    requests.some((request) => request.input.length === 3),
    "the first request carried all three",
  );
  assert.ok(
    requests.every((request) => request.input.every((text) => text.isWellFormed())),
    "cuts keep whole characters",
  );
  const wide = requests.filter((request) => request.input.length === 1 && request.input[0]?.includes("smile"));
  const lengths = wide.map((request) => [...(request.input[0] ?? "")].length);
  assert.ok(lengths.length >= 2 && lengths.length <= 4, `sent again at half: ${lengths}`);
  for (let i = 1; i < lengths.length; i++) assert.ok((lengths[i] ?? 0) <= Math.floor((lengths[i - 1] ?? 0) / 2) + 1);
  assert.equal(vectorRows(home).length, 3);
});

test("a text refused even at an eighth of its length gives up its document, recorded as failed and not tried again", async (t) => {
  const { dir, home, store } = setupSearch(t);
  const ids = [
    ingestScoped(store, dir, "fine", "# Fine\n\nshort text\n").docId,
    ingestScoped(store, dir, "stubborn", `# Stubborn\n\n${"wordy ".repeat(200)}\n`).docId,
  ];
  store.syncIndex();
  const refuse = (request: EmbedRequest): EmbedReply =>
    request.input.some((text) => [...text].length > 100) ? { status: 413 } : "vectors";
  const host = embedHost(dir, { fetch: embedFetch({ concepts: CONCEPTS, reply: refuse }) });
  const result = done(await embedAll(store, host));
  assert.deepEqual([result.state, result.embedded.documents, result.failed], ["done", 1, 1]);
  const rows = vectorRows(home);
  assert.deepEqual(
    Object.fromEntries(rows.map((row) => [row.doc_id, row.status])),
    Object.fromEntries(ids.map((id, i) => [id, i === 0 ? "embedded" : "failed"])),
  );
  assert.match(String(rows.find((row) => row.status === "failed")?.note), /answered HTTP 413/);

  const sent = host.fetches.length;
  const again = done(await embedAll(store, host));
  assert.deepEqual([again.state, again.embedded.documents, again.failed], ["done", 0, 0]);
  assert.equal(host.fetches.length, sent, "a failed document is not tried again");
  const status = store.vectorStatus();
  assert.ok(status.present && status.failed === 1 && status.documents === 1);
});

test("a document the index changes while its vectors are being made is made again from its new text", async (t) => {
  const { dir, home, store } = notes(t);
  const host = embedHost(dir);
  let changed = false;
  const watched = {
    planVectors: (options: Parameters<typeof store.planVectors>[0]) => store.planVectors(options),
    applyVectors: (result: Parameters<typeof store.applyVectors>[0]) => {
      if (!changed) {
        changed = true;
        ingestScoped(store, dir, "compost", "# Compost\n\nA different compost note entirely.\n");
        store.syncIndex();
      }
      return store.applyVectors(result);
    },
  };
  const result = done(await syncVectors(host, (step) => step(watched)));
  assert.deepEqual([result.state, result.embedded.documents], ["done", 4], "the stale one was embedded again");
  const rows = vectorRows(home);
  assert.equal(rows.length, 4);
  const work = store.planVectors({ model: MODEL, passage: DEFAULT_PASSAGE_TEMPLATE, maxTier: "open" });
  assert.deepEqual(work.work, []);
  assert.ok(
    embedRequests(host)
      .flatMap((request) => request.input)
      .some((text) => text.includes("A different compost note")),
  );
});
