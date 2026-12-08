import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { blobPath } from "../../packages/core/src/blobs.ts";
import { DEFAULT_PASSAGE_TEMPLATE } from "../../packages/core/src/embed.ts";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { FAILURES_IN_A_ROW, HALVINGS, syncVectors } from "../../packages/core/src/vector-sync.ts";
import {
  BIG_NOTE_CHUNKS,
  BIG_PLAN_REQUESTS,
  type EmbedReply,
  type EmbedRequest,
  embedFetch,
  embedOn,
  embedRequests,
  fakeVector,
  sections,
  TEST_EMBED_ENV,
} from "../helpers/fake-embed.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";
import { CONCEPTS, embedAll, embedHost, notes, vectorRows } from "./vector-helpers.ts";

const MODEL = TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL;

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
  const result = await embedAll(store, host, { onProgress: (pending) => progress.push(pending.documents) });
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
  const again = await embedAll(store, host);
  assert.deepEqual(again.state === "done" && again.embedded, { documents: 0, chunks: 0 });
  assert.equal(host.fetches.length, before, "nothing is sent when nothing is pending");
});

test("a budget that has passed ends the sync between two plans with the rest pending, and the next run goes on", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 4; i++) ingestScoped(store, dir, `big${i}`, sections(`big${i}`, BIG_NOTE_CHUNKS));
  store.syncIndex();
  let clock = 0;
  const inner = embedFetch({ concepts: CONCEPTS });
  const fetch: HostFetch = (url, init) => {
    clock += 100;
    return inner(url, init);
  };
  const host = { ...embedHost(dir, { fetch }), now: () => clock };
  const paused = await embedAll(store, host, { budgetMs: 1000 });
  assert.equal(paused.state, "paused");
  assert.equal(paused.embedded.documents, 2, "a plan of about 256 chunks took two whole documents of 150");
  assert.deepEqual(paused.pending, { documents: 2, chunks: 300 });
  assert.equal(vectorRows(home).length, 2);

  const rest = await embedAll(store, { ...host, now: () => 0 });
  assert.deepEqual([rest.state, rest.embedded.documents, rest.pending.documents], ["done", 2, 0]);
  assert.equal(vectorRows(home).length, 4);
});

/** The request of the second plan at which the signal comes: after the first plan's documents are kept. */
const SECOND_PLAN_REQUEST = 5;

test("a signal that aborts ends the sync with what was embedded kept, and a signal already aborted sends nothing", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 4; i++) ingestScoped(store, dir, `big${i}`, sections(`big${i}`, BIG_NOTE_CHUNKS));
  store.syncIndex();
  const early = new AbortController();
  early.abort();
  const idle = embedHost(dir);
  const none = await embedAll(store, idle, { signal: early.signal });
  assert.equal(none.state, "paused");
  assert.deepEqual(none.pending, { documents: 4, chunks: 600 });
  assert.equal(idle.fetches.length, 0);

  const controller = new AbortController();
  const inner = embedFetch({ concepts: CONCEPTS });
  let sent = 0;
  const fetch: HostFetch = (url, init) => {
    if (++sent === BIG_PLAN_REQUESTS + SECOND_PLAN_REQUEST) controller.abort();
    return inner(url, init);
  };
  const stopped = await embedAll(store, embedHost(dir, { fetch }), { signal: controller.signal });
  assert.equal(stopped.state, "paused");
  assert.equal(stopped.embedded.documents, 2, "the first plan's two documents were kept");
  assert.equal(vectorRows(home).length, 2);
  const rest = await embedAll(store, embedHost(dir));
  assert.deepEqual([rest.state, rest.embedded.documents], ["done", 2]);
});

/**
 * Requests of a sync of the four notes against an endpoint that answers 500 to everything: their one request, then each
 * text alone and at each of its halves, until three texts have failed.
 */
const ALL_500_REQUESTS = 1 + FAILURES_IN_A_ROW * (1 + HALVINGS);

test("an endpoint that fails three times in a row ends the sync as failed with its reason, and nothing is lost", async (t) => {
  const { dir, home, store } = notes(t);
  for (const [what, reply, reason, requests] of [
    ["down", "refuse", /unreachable \(ECONNREFUSED\)/, FAILURES_IN_A_ROW],
    ["error", { status: 500 }, /answered HTTP 500/, ALL_500_REQUESTS],
    ["nonsense", "nonsense", /not one usable vector/, FAILURES_IN_A_ROW],
    ["slow", "hang", /did not answer within 20 ms/, FAILURES_IN_A_ROW],
  ] as const) {
    const host = { ...embedHost(dir, { fetch: embedFetch({ reply: () => reply }) }), embedTimeouts: { batchMs: 20 } };
    const result = await embedAll(store, host);
    assert.equal(result.state, "failed", what);
    assert.match(result.reason ?? "", reason, what);
    assert.deepEqual([result.embedded, result.failed], [{ documents: 0, chunks: 0 }, 0], what);
    assert.deepEqual(result.pending, { documents: 4, chunks: 4 }, what);
    assert.ok(host.fetches.length <= requests, `${what}: ${host.fetches.length} requests`);
    assert.deepEqual(vectorRows(home), [], `${what}: no document is recorded as failed`);
  }
  const ok = await embedAll(store, embedHost(dir));
  assert.deepEqual([ok.state, ok.embedded.documents], ["done", 4]);
});

test("an endpoint that fails now and then does not stop the sync, and the documents a failure left are made on the next round", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 6; i++) ingestScoped(store, dir, `note${i}`, sections(`note${i}`, 10));
  store.syncIndex();
  let nth = 0;
  const host = embedHost(dir, {
    fetch: embedFetch({ concepts: CONCEPTS, reply: () => (++nth === 2 || nth === 6 ? { status: 503 } : "vectors") }),
  });
  const result = await embedAll(store, host);
  assert.equal(result.state, "done");
  assert.equal(vectorRows(home).length, 6, "every document was made by the end");
  assert.ok(host.fetches.length > 4, "some were sent again");
});

test("an endpoint that fails so that no round finishes a document ends the sync after three rounds, not never", async (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "long", sections("long", 20));
  store.syncIndex();
  let nth = 0;
  const host = embedHost(dir, {
    fetch: embedFetch({ concepts: CONCEPTS, reply: () => (++nth % 2 === 0 ? "refuse" : "vectors") }),
  });
  const result = await embedAll(store, host);
  assert.equal(result.state, "failed");
  assert.match(result.reason ?? "", /unreachable \(ECONNREFUSED\)/);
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
  const reply = (request: EmbedRequest): EmbedReply =>
    request.input.length > 1 || [...(request.input[0] ?? "")].length > 400 ? { status: 400 } : "vectors";
  const host = embedHost(dir, { fetch: embedFetch({ concepts: CONCEPTS, reply }) });
  const result = await embedAll(store, host);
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

test("a text refused with 400, 413 or 422 even at an eighth of its length gives up its document, recorded as failed and not tried again", async (t) => {
  for (const code of [400, 413, 422]) {
    const { dir, home, store } = setupSearch(t);
    const ids = [
      ingestScoped(store, dir, "fine", "# Fine\n\nshort text\n").docId,
      ingestScoped(store, dir, "stubborn", `# Stubborn\n\n${"wordy ".repeat(200)}\n`).docId,
    ];
    store.syncIndex();
    const refuse = (request: EmbedRequest): EmbedReply =>
      request.input.some((text) => [...text].length > 100) ? { status: code } : "vectors";
    const host = embedHost(dir, { fetch: embedFetch({ concepts: CONCEPTS, reply: refuse }) });
    const result = await embedAll(store, host);
    assert.deepEqual([result.state, result.embedded.documents, result.shortened, result.failed], ["done", 1, 0, 1]);
    const rows = vectorRows(home);
    assert.deepEqual(
      Object.fromEntries(rows.map((row) => [row.doc_id, row.status])),
      Object.fromEntries(ids.map((id, i) => [id, i === 0 ? "embedded" : "failed"])),
    );
    assert.match(String(rows.find((row) => row.status === "failed")?.note), new RegExp(`answered HTTP ${code}`));

    const sent = host.fetches.length;
    const again = await embedAll(store, host);
    assert.deepEqual([again.state, again.embedded.documents, again.failed], ["done", 0, 0]);
    assert.equal(host.fetches.length, sent, "a failed document is not tried again");
    const status = store.vectorStatus();
    assert.ok(status.present && status.failed === 1 && status.documents === 1, String(code));
  }
});

/** Answers 500 to a request holding a text longer than 1,000 characters, as a server whose batch is smaller does. */
const SMALL_BATCH = (request: EmbedRequest): EmbedReply =>
  request.input.some((text) => [...text].length > 1000) ? { status: 500 } : "vectors";

test("a server that answers 500 to a long text embeds it from its first half, marked shortened, and the sync completes", async (t) => {
  const { dir, home, store, ids } = notes(t);
  const long = [0, 1].map((i) => ingestScoped(store, dir, `long${i}`, sections(`long${i}`, 3)).docId);
  store.syncIndex();
  const host = embedHost(dir, { fetch: embedFetch({ concepts: CONCEPTS, reply: SMALL_BATCH }) });
  const result = await embedAll(store, host);
  assert.deepEqual(
    [result.state, result.embedded, result.shortened, result.failed, result.pending],
    ["done", { documents: 6, chunks: 10 }, 2, 0, { documents: 0, chunks: 0 }],
  );
  const marks = Object.fromEntries(vectorRows(home).map((row) => [row.doc_id, [row.status, row.note]]));
  for (const id of long) assert.deepEqual(marks[id], ["embedded", "shortened"]);
  for (const id of Object.values(ids)) assert.deepEqual(marks[id], ["embedded", null]);
  const status = store.vectorStatus();
  assert.ok(status.present && status.documents === 6 && status.shortened === 2 && status.failed === 0);

  const requests = embedRequests(host);
  assert.equal(requests[0]?.input.length, 10, "the first request carried every text");
  const whole = requests.flatMap((request) => request.input).filter((text) => [...text].length > 1000);
  const cut = requests.filter((request) => request.input.length === 1 && [...(request.input[0] ?? "")].length <= 1000);
  for (const text of whole) {
    const half = [...text].slice(0, Math.floor([...text].length / 2)).join("");
    assert.ok(
      cut.some((request) => request.input[0] === half),
      "each long text was sent again as its first half",
    );
  }
});

test("a text answered 500 at every length leaves its document pending, not failed, and the sync ends failed once only it is left", async (t) => {
  const { dir, home, store, ids } = notes(t);
  const marked = ingestScoped(store, dir, "marked", "# Zz marked\n\nA note the endpoint never takes.\n").docId;
  store.syncIndex();
  const reply = (request: EmbedRequest): EmbedReply =>
    request.input.some((text) => text.startsWith("Zz")) ? { status: 500 } : "vectors";
  const host = embedHost(dir, { fetch: embedFetch({ concepts: CONCEPTS, reply }) });
  const result = await embedAll(store, host);
  assert.equal(result.state, "failed");
  assert.match(result.reason ?? "", /answered HTTP 500/);
  assert.deepEqual([result.embedded.documents, result.failed, result.pending], [4, 0, { documents: 1, chunks: 1 }]);
  const rows = vectorRows(home);
  assert.deepEqual(
    rows.map((row) => row.status),
    ["embedded", "embedded", "embedded", "embedded"],
  );
  assert.deepEqual(new Set(rows.map((row) => row.doc_id)), new Set(Object.values(ids)));
  assert.equal(
    rows.some((row) => row.doc_id === marked),
    false,
    "the marked document has no row: it stays pending",
  );

  const sent = host.fetches.length;
  const again = await embedAll(store, host);
  assert.deepEqual([again.state, again.embedded.documents, again.failed, again.pending.documents], ["failed", 0, 0, 1]);
  const asked = embedRequests(host).slice(sent);
  assert.equal(asked.length, FAILURES_IN_A_ROW * (1 + HALVINGS), "a bounded few requests at each sync");
  assert.ok(asked.every((request) => request.input.length === 1 && request.input[0]?.startsWith("Zz")));
});

test("retry makes the failed and shortened documents pending on its first plan only, and one refused again is failed again", async (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "fine", "# Fine\n\nshort text\n");
  ingestScoped(store, dir, "stubborn", `# Stubborn\n\n${"wordy ".repeat(200)}\n`);
  ingestScoped(store, dir, "long", sections("long", 2));
  store.syncIndex();
  const refusing = embedFetch({
    concepts: CONCEPTS,
    reply: (request) => (request.input.some((text) => text.includes("wordy")) ? { status: 400 } : SMALL_BATCH(request)),
  });
  const sync = async (fetch: HostFetch, retry: boolean) => {
    const host = embedHost(dir, { fetch });
    const plans: (boolean | undefined)[] = [];
    const watched = {
      planVectors: (options: Parameters<typeof store.planVectors>[0]) => {
        plans.push(options.retry);
        return store.planVectors(options);
      },
      applyVectors: (result: Parameters<typeof store.applyVectors>[0]) => store.applyVectors(result),
    };
    const result = await syncVectors(host, embedOn(host), (step) => step(watched), { retry });
    return { result, plans, requests: host.fetches.length };
  };
  const held = () => {
    const status = store.vectorStatus();
    assert.ok(status.present);
    return [status.documents, status.shortened, status.failed];
  };
  const first = await sync(refusing, false);
  assert.deepEqual([first.result.embedded.documents, first.result.shortened, first.result.failed], [2, 1, 1]);
  assert.deepEqual(held(), [2, 1, 1]);
  assert.equal((await sync(refusing, false)).requests, 0, "without retry neither is tried again");

  const refusedAgain = await sync(refusing, true);
  assert.deepEqual(refusedAgain.plans, [true, false], "retry goes to the first plan only");
  assert.deepEqual(
    [
      refusedAgain.result.state,
      refusedAgain.result.embedded.documents,
      refusedAgain.result.shortened,
      refusedAgain.result.failed,
    ],
    ["done", 1, 1, 1],
  );
  assert.deepEqual(held(), [2, 1, 1], "the refused one is failed again, the long one shortened again");
  assert.match(String(vectorRows(home).find((row) => row.status === "failed")?.note), /answered HTTP 400/);

  const mended = await sync(embedFetch({ concepts: CONCEPTS }), true);
  assert.deepEqual(mended.plans, [true, false]);
  assert.deepEqual([mended.result.embedded.documents, mended.result.shortened, mended.result.failed], [2, 0, 0]);
  assert.deepEqual(held(), [3, 0, 0]);
  assert.equal(
    (await sync(embedFetch({ concepts: CONCEPTS }), true)).result.embedded.documents,
    0,
    "nothing is left to retry",
  );
});

test("a plan whose every document is unreadable is followed by another, so a sync is done only when nothing is pending", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 4; i++) ingestScoped(store, dir, `big${i}`, sections(`big${i}`, BIG_NOTE_CHUNKS));
  store.syncIndex();
  const order = store.planVectors({
    model: MODEL,
    passage: DEFAULT_PASSAGE_TEMPLATE,
    maxTier: "open",
    maxChunks: 10_000,
  });
  const unreadable = order.work.slice(0, 2);
  for (const doc of unreadable) rmSync(blobPath(join(home, "truth", "blobs"), doc.key.textHash));
  const result = await embedAll(store, embedHost(dir));
  assert.deepEqual(
    [result.state, result.embedded.documents, result.failed, result.pending],
    ["done", 2, 0, { documents: 0, chunks: 0 }],
  );
  const rows = vectorRows(home);
  for (const doc of unreadable) {
    const row = rows.find((r) => r.doc_id === doc.docId);
    assert.deepEqual([row?.status, row?.note], ["failed", "MissingBlob"]);
  }
  assert.equal(rows.filter((row) => row.status === "embedded").length, 2);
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
  const result = await syncVectors(host, embedOn(host), (step) => step(watched));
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

test("vector sync isolates a chunk-level HTTP 500 poison pill, protects existing vectors on a bad model, and rejects narrower vectors", async (t) => {
  const { dir, home, store, ids } = notes(t);
  // 1. Put a 260-chunk HTTP-500 poison document at the lexicographically first docId so plan 1 takes ONLY it.
  const firstEntry = Object.entries(ids).sort(([, a], [, b]) => (a < b ? -1 : 1))[0];
  assert.ok(firstEntry !== undefined);
  const [firstName] = firstEntry;
  ingestScoped(store, dir, "extra-healthy", "# Extra\n\nHealthy note five.\n");
  ingestScoped(store, dir, firstName, `# POISON_PILL\n\n${sections("poison", 260)}`);
  store.syncIndex();
  const poisonSettings = {
    state: "on" as const,
    url: "http://127.0.0.1:18999/v1/embeddings",
    model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL,
    maxTier: "open" as const,
    queryTemplate: "{text}",
    passageTemplate: "{title}\n{text}",
  };
  const poisonHost = fakeHost({
    homeDir: dir,
    fetch: async (_url, { body }) => {
      const parsed = JSON.parse(body) as { input: string[] };
      if (parsed.input.some((item) => item.includes("POISON"))) {
        return new Response('{"error":"nan"}', { status: 500 });
      }
      return Response.json({
        data: parsed.input.map((text, index) => ({ index, embedding: fakeVector(text) })),
      });
    },
  });
  const synced = await syncVectors(poisonHost, poisonSettings, (fn) => fn(store));
  assert.equal(synced.state, "failed");
  assert.equal(synced.embedded.documents, 4);
  assert.equal(synced.pending.documents, 1);

  // 2. Switching to a typo model that answers HTTP 404 must not wipe the already-embedded rows in vectors.db.
  const beforeSwitch = vectorRows(home).filter((r) => r.status === "embedded");
  assert.equal(beforeSwitch.length, 4);
  const deadHost = fakeHost({
    homeDir: dir,
    fetch: async () => new Response('{"error":"model not found"}', { status: 404 }),
  });
  const typoResult = await syncVectors(deadHost, { ...poisonSettings, model: "typo-missing-model" }, (fn) => fn(store));
  assert.equal(typoResult.state, "failed");
  assert.equal(vectorRows(home).filter((r) => r.status === "embedded").length, 4);

  // 3. Applying a shorter 16-number vector into the 32-dim store marks the document failed instead of zero-padding.
  const healthyName = Object.keys(ids).find((k) => k !== firstName) ?? "compost";
  const healthyId = ids[healthyName] ?? "";
  ingestScoped(store, dir, firstName, "# Recovered\n\nClean note now.\n");
  store.syncIndex();
  await embedAll(store, embedHost(dir));
  ingestScoped(store, dir, healthyName, "# Updated\n\nUpdated chain lube note.\n");
  store.syncIndex();
  const targetDoc = store
    .planVectors({
      model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL,
      passage: "{title}\n{text}",
      maxTier: "open",
    })
    .work.find((w) => w.docId === healthyId);
  assert.ok(targetDoc !== undefined);
  const narrow = [Float32Array.from({ length: 16 }, (_, i) => i + 1)];
  const applied = store.applyVectors({
    model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL,
    passage: "{title}\n{text}",
    documents: [{ scope: "user", docId: targetDoc.docId, key: targetDoc.key, vectors: narrow, shortened: false }],
  });
  assert.equal(applied.written, 0);
  assert.equal(applied.failed, 1);
  assert.match(String(vectorRows(home).find((r) => r.doc_id === targetDoc.docId)?.note), /vectors of 16 numbers/);
});
