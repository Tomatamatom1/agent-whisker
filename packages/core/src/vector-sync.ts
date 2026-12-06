// The loop of the semantic stage: plan what the index holds and vectors.db lacks, embed it through the endpoint, apply
// what came back, and ask again. The store stays synchronous and is never held across a network wait: every store step
// is one call to withStore, which opens the store, does one synchronous step and closes it, so the CLI and the service
// release their shared lock while the endpoint works. Idempotent: it converges to the same vectors however often it is
// stopped and run again, and two processes that sync at once embed the same documents twice and write the same rows.
import { EMBED_BATCH_TIMEOUT_MS, embedSettings, embedTexts } from "./embed.ts";
import type { Host } from "./host.ts";
import type { Store } from "./store.ts";
import type { VectorWork } from "./vectors.ts";

/** Texts one request carries while vectors are made. */
const REQUEST_TEXTS = 16;

/** Requests in flight at once: measured on llama-server with Metal, 75 chunks/s with one and 116 with four. */
const REQUESTS_AT_ONCE = 4;

/**
 * Requests the endpoint may fail in a row, across batches, before the sync stops: it is down or too slow for this to
 * go on. The same number of batches in a row that finish no document (a document too long for the endpoint to take
 * whole in one try, say, while it fails every other request) stops it too, so it never goes round for ever.
 */
const FAILURES_IN_A_ROW = 3;

/** How many times a text the endpoint refuses alone is sent again at half its length before its document is given up. */
const HALVINGS = 3;

/**
 * What a sync did. not-configured and refused as embedSettings says. Otherwise done (nothing pending), paused (the
 * budget or the signal ended it with work left) or failed (the endpoint failed FAILURES_IN_A_ROW requests in a row;
 * reason is its last failure), with the model, what this call embedded and recorded as failed, what is pending when it
 * returned, and its duration.
 */
export type VectorSyncResult =
  | { state: "not-configured" }
  | { state: "refused"; reason: string }
  | {
      state: "done" | "paused" | "failed";
      reason?: string;
      model: string;
      embedded: { documents: number; chunks: number };
      failed: number;
      pending: { documents: number; chunks: number };
      ms: number;
    };

/**
 * Embed what the index holds and vectors.db lacks. withStore opens the store for one synchronous step and closes it; no
 * handle is held while the endpoint works. Stops when nothing is pending, when budgetMs has passed (checked between
 * plans, so a batch under way finishes and a plan is read before it is dropped), when signal aborts (a request under
 * way is abandoned, and what was embedded of whole documents is kept), or when the endpoint fails three requests in a
 * row. A plan asks for about 256 chunks; its texts go out in requests of 16, four at a time. A request the endpoint
 * refuses (HTTP 400, 413 or 422) is sent again one text at a time; a text refused alone is sent again at half its
 * length (cut on a character boundary), at most three times, and then its document is recorded as failed with the
 * endpoint's reason, so it is not tried on every round and is tried again when its key, the model or the passage
 * template changes. A server that is down or slow is not a refusal: it counts toward the three failures in a row, and
 * the documents it left incomplete stay pending. Never rejects for an endpoint's failure; a store step's error
 * propagates.
 */
export async function syncVectors(
  host: Pick<Host, "env" | "fetch" | "now" | "embedTimeouts">,
  withStore: <T>(step: (store: Pick<Store, "planVectors" | "applyVectors">) => T) => T,
  options: {
    budgetMs?: number;
    signal?: AbortSignal;
    onProgress?: (pending: { documents: number; chunks: number }) => void;
  } = {},
): Promise<VectorSyncResult> {
  const settings = embedSettings(host.env);
  if (settings.state !== "on") return settings;
  const { model, maxTier, passageTemplate: passage } = settings;
  const started = host.now();
  const embedded = { documents: 0, chunks: 0 };
  let failed = 0;
  const streak = { failures: 0, reason: "" };
  let stalled = 0;
  const finish = (
    state: "done" | "paused" | "failed",
    pending: { documents: number; chunks: number },
    reason?: string,
  ): VectorSyncResult => ({
    state,
    ...(reason === undefined ? {} : { reason }),
    model,
    embedded,
    failed,
    pending,
    ms: host.now() - started,
  });
  for (;;) {
    const plan = withStore((store) => store.planVectors({ model, passage, maxTier }));
    options.onProgress?.(plan.pending);
    if (plan.work.length === 0) return finish("done", plan.pending);
    const over = options.budgetMs !== undefined && host.now() - started >= options.budgetMs;
    if (over || options.signal?.aborted) return finish("paused", plan.pending);
    const batch = await embedBatch(host, { url: settings.url, model }, plan.work, options.signal, streak);
    const applied = withStore((store) => store.applyVectors({ model, passage, documents: batch.documents }));
    embedded.documents += applied.written;
    embedded.chunks += applied.chunks;
    failed += applied.failed;
    stalled = applied.written + applied.failed > 0 || options.signal?.aborted ? 0 : stalled + 1;
    if (batch.halted || stalled >= FAILURES_IN_A_ROW) {
      const pending = withStore((store) => store.planVectors({ model, passage, maxTier, maxChunks: 1 })).pending;
      return finish("failed", pending, streak.reason || "no document could be completed");
    }
  }
}

/** The documents of a batch that came out whole, or failed for good, and whether the endpoint's failures ended it. */
type Batch = {
  documents: ({ scope: string; docId: string; key: VectorWork["key"] } & (
    | { vectors: Float32Array[] }
    | { failed: string }
  ))[];
  halted: boolean;
};

/** The endpoint's failures in a row, kept across batches, and the last one's reason. */
type Streak = { failures: number; reason: string };

/** One text of a batch: its document's position in the batch, its position in the document, and the text. */
type Job = { slot: number; at: number; text: string };

/**
 * Embed the texts of work in requests of REQUEST_TEXTS, REQUESTS_AT_ONCE at a time. A document with every vector
 * comes back with them; one the endpoint refused for good comes back failed; one left incomplete by a stop or by the
 * endpoint's failures is left out of the batch, so it stays pending. Never rejects.
 */
async function embedBatch(
  host: Pick<Host, "fetch" | "embedTimeouts">,
  target: { url: string; model: string },
  work: readonly VectorWork[],
  signal: AbortSignal | undefined,
  streak: Streak,
): Promise<Batch> {
  const deadlineMs = host.embedTimeouts?.batchMs ?? EMBED_BATCH_TIMEOUT_MS;
  const slots = work.map((doc) => ({
    doc,
    vectors: Array.from({ length: doc.texts.length }, (): Float32Array | undefined => undefined),
    failed: undefined as string | undefined,
  }));
  const jobs: Job[] = slots.flatMap(({ doc }, slot) => doc.texts.map((text, at) => ({ slot, at, text })));
  const requests: Job[][] = [];
  for (let i = 0; i < jobs.length; i += REQUEST_TEXTS) requests.push(jobs.slice(i, i + REQUEST_TEXTS));

  const halt = new AbortController();
  const stop = signal === undefined ? halt.signal : AbortSignal.any([signal, halt.signal]);
  const answered = (): void => {
    streak.failures = 0;
  };
  const fail = (why: string): void => {
    if (stop.aborted) return;
    streak.reason = why;
    if (++streak.failures >= FAILURES_IN_A_ROW) halt.abort();
  };
  const place = (job: Job, vector: Float32Array | undefined): void => {
    const slot = slots[job.slot];
    if (slot !== undefined) slot.vectors[job.at] = vector;
  };
  const alive = (job: Job): boolean => slots[job.slot]?.failed === undefined;

  /** One text alone, sent again at half its length while the endpoint refuses it. */
  const single = async (job: Job): Promise<void> => {
    let text = job.text;
    for (let halvings = 0; ; halvings++) {
      const answer = await embedTexts(host, target, [text], deadlineMs, stop);
      if (answer.ok) {
        place(job, answer.vectors[0]);
        answered();
        return;
      }
      if (!answer.refused) return fail(answer.reason);
      answered();
      const half = [...text].slice(0, Math.floor([...text].length / 2)).join("");
      const slot = slots[job.slot];
      if (halvings === HALVINGS || half === "") {
        if (slot !== undefined) slot.failed ??= answer.reason;
        return;
      }
      text = half;
    }
  };

  const send = async (request: Job[]): Promise<void> => {
    const live = request.filter(alive);
    if (live.length === 0) return;
    const answer = await embedTexts(
      host,
      target,
      live.map((job) => job.text),
      deadlineMs,
      stop,
    );
    if (answer.ok) {
      live.forEach((job, i) => {
        place(job, answer.vectors[i]);
      });
      answered();
      return;
    }
    if (!answer.refused) return fail(answer.reason);
    answered();
    for (const job of live) {
      if (stop.aborted) return;
      if (alive(job)) await single(job);
    }
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    while (!stop.aborted) {
      const request = requests[next++];
      if (request === undefined) return;
      await send(request);
    }
  };
  await Promise.all(Array.from({ length: Math.min(REQUESTS_AT_ONCE, requests.length) }, worker));

  const documents: Batch["documents"] = [];
  for (const { doc, vectors, failed } of slots) {
    const { scope, docId, key } = doc;
    if (failed !== undefined) documents.push({ scope, docId, key, failed });
    else if (vectors.every((vector): vector is Float32Array => vector !== undefined)) {
      documents.push({ scope, docId, key, vectors });
    }
  }
  return { documents, halted: halt.signal.aborted };
}
