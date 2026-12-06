// The loop of the semantic stage: plan what the index holds and vectors.db lacks, embed it through the endpoint, apply
// what came back, and ask again. The store stays synchronous and is never held across a network wait: every store step
// is one call to withStore, which opens the store, does one synchronous step and closes it, so the CLI and the service
// release their shared lock while the endpoint works. Idempotent: it converges to the same vectors however often it is
// stopped and run again, and two processes that sync at once embed the same documents twice and write the same rows.
import { EMBED_BATCH_TIMEOUT_MS, type EmbedOn, embedTexts, fillTemplate } from "./embed.ts";
import type { Host } from "./host.ts";
import type { Store } from "./store.ts";
import { type EmbeddedDocument, eligibleKey, type VectorWork, vectorFit } from "./vectors.ts";

/** Texts one request carries while vectors are made. */
export const REQUEST_TEXTS = 16;

/** Requests in flight at once: measured on llama-server with Metal, 75 chunks/s with one and 116 with four. */
const REQUESTS_AT_ONCE = 4;

/**
 * Failures of the endpoint in a row, across batches, before the sync stops: it is down or too slow for this to go on.
 * The same number of batches in a row that finish no document (a document too long for the endpoint to take whole in
 * one try, say, while it fails every other request) stops it too, so it never goes round for ever.
 */
export const FAILURES_IN_A_ROW = 3;

/** How many times a text the endpoint does not answer alone is sent again at half its length. */
export const HALVINGS = 3;

/**
 * The statuses with which an endpoint refuses an input itself (too long, say): a text refused so at every length fails
 * its document for good. Any other status that is not 200 (a 500 from a server whose batch is smaller than the text,
 * a 404 for a wrong address) never does: a server that answers 500 to everything must not turn a library into failed
 * rows.
 */
const REFUSED_FOR_GOOD: ReadonlySet<number> = new Set([400, 413, 422]);

/**
 * What a sync did: done (nothing pending), paused (the budget or the signal ended it with work left) or failed (the
 * endpoint failed FAILURES_IN_A_ROW times in a row; reason is its last failure), with the model, what this call
 * embedded, how many of those documents were embedded from shortened text, how many it recorded as failed, what is
 * pending when it returned, and its duration.
 */
export type VectorSyncResult = {
  state: "done" | "paused" | "failed";
  reason?: string;
  model: string;
  embedded: { documents: number; chunks: number };
  shortened: number;
  failed: number;
  pending: { documents: number; chunks: number };
  ms: number;
};

/**
 * Embed what the index holds and vectors.db lacks, under settings, which the caller has read (embedSettings) and found
 * on. withStore opens the store for one synchronous step and closes it; no handle is held while the endpoint works.
 * Stops when nothing is pending, when budgetMs has passed (checked between plans, so a batch under way finishes and a
 * plan is read before it is dropped), when signal aborts (a request under way is abandoned, and what was embedded of
 * whole documents is kept), or when the endpoint fails three times in a row. A plan asks for about 256 chunks; its
 * texts go out in requests of 16, four at a time. retry is passed to the first plan only, which then makes the failed
 * and shortened documents pending again: passed to every plan, it would try a document that fails each time for ever.
 *
 * Refusals: a request of several texts answered with any status but 200 is sent again one text at a time, which alone
 * is no failure of the endpoint. A text answered alone with any status but 200 is sent again at half its length (cut on
 * a character boundary), at most three times; a shorter text answered gives the chunk's vector, and its document is
 * kept marked shortened. When the last half is not answered either: with 400, 413 or 422 the document is recorded as
 * failed with the endpoint's reason, so it is not tried on every round (it is tried again when its key, the model or
 * the passage template changes, or with retry); with any other status the endpoint has failed once and the document
 * stays pending, its other texts unsent. No usable answer (unreachable, too slow, malformed) is a failure of the
 * endpoint, and the documents it left incomplete stay pending. Never rejects for an endpoint's failure; a store step's
 * error propagates.
 */
export async function syncVectors(
  host: Pick<Host, "fetch" | "now" | "embedTimeouts">,
  settings: EmbedOn,
  withStore: <T>(
    step: (store: Pick<Store, "planVectors" | "applyVectors"> & Partial<Pick<Store, "vectorStatus">>) => T,
  ) => T,
  options: {
    budgetMs?: number;
    signal?: AbortSignal;
    onProgress?: (pending: { documents: number; chunks: number }) => void;
    retry?: boolean;
  } = {},
): Promise<VectorSyncResult> {
  const { model, maxTier, passageTemplate: passage } = settings;
  const started = host.now();
  const embedded = { documents: 0, chunks: 0 };
  let shortened = 0;
  let failed = 0;
  const streak = { failures: 0, reason: "" };
  let stalled = 0;
  const deferred = new Set<string>();
  const finish = (
    state: "done" | "paused" | "failed",
    pending: { documents: number; chunks: number },
    reason?: string,
  ): VectorSyncResult => ({
    state,
    ...(reason === undefined ? {} : { reason }),
    model,
    embedded,
    shortened,
    failed,
    pending,
    ms: host.now() - started,
  });
  // Do not wipe stored vectors of another model or passage before checking that the new endpoint answers.
  const existing = withStore((store) => store.vectorStatus?.());
  if (
    existing?.present &&
    existing.documents + existing.failed > 0 &&
    vectorFit(existing, { model, passage }) !== "fits"
  ) {
    const probeMs = host.embedTimeouts?.batchMs ?? EMBED_BATCH_TIMEOUT_MS;
    const probeText = fillTemplate(passage, { title: "agent-whisker", text: "agent-whisker" });
    const probe = await embedTexts(host, { url: settings.url, model }, [probeText], probeMs, options.signal);
    if (!probe.ok) {
      return finish(
        options.signal?.aborted ? "paused" : "failed",
        { documents: existing.documents + existing.failed, chunks: existing.chunks },
        probe.reason,
      );
    }
  }
  for (let first = true; ; first = false) {
    const retry = first && options.retry === true;
    let plan = withStore((store) =>
      store.planVectors({
        model,
        passage,
        maxTier,
        retry,
        ...(deferred.size === 0 ? {} : { skip: deferred }),
      }),
    );
    if (plan.pending.documents > 0 && plan.work.length === 0 && deferred.size > 0) {
      // Every document not yet deferred has been handled; retry the deferred ones up to the failure limit.
      deferred.clear();
      plan = withStore((store) => store.planVectors({ model, passage, maxTier }));
    }
    options.onProgress?.(plan.pending);
    if (plan.pending.documents === 0) return finish("done", plan.pending);
    const over = options.budgetMs !== undefined && host.now() - started >= options.budgetMs;
    if (over || options.signal?.aborted) return finish("paused", plan.pending);
    // Every document the plan took was unreadable and is now recorded as failed: the next plan takes the next ones.
    if (plan.work.length === 0) continue;
    const batch = await embedBatch(host, { url: settings.url, model }, plan.work, options.signal, streak);
    for (const id of batch.deferred) deferred.add(id);
    const applied = withStore((store) => store.applyVectors({ model, passage, documents: batch.documents }));
    embedded.documents += applied.written;
    embedded.chunks += applied.chunks;
    shortened += applied.shortened;
    failed += applied.failed;
    const unattemptedLeft = batch.deferred.length > 0 && plan.pending.documents > deferred.size && !batch.halted;
    stalled = applied.written + applied.failed > 0 || options.signal?.aborted || unattemptedLeft ? 0 : stalled + 1;
    if (batch.halted || stalled >= FAILURES_IN_A_ROW) {
      const pending = withStore((store) => store.planVectors({ model, passage, maxTier, maxChunks: 1 })).pending;
      return finish("failed", pending, streak.reason || "no document could be completed");
    }
  }
}

/** The documents of a batch that came out whole, or failed for good, those deferred, and whether failures ended it. */
type Batch = { documents: EmbeddedDocument[]; deferred: string[]; halted: boolean };

/** The endpoint's failures in a row, kept across batches, and the last one's reason. */
type Streak = { failures: number; reason: string };

/** One text of a batch: its document's position in the batch, its position in the document, and the text. */
type Job = { slot: number; at: number; text: string };

/**
 * A document of a batch: its vectors as they come back, whether any of its texts was cut before the endpoint answered
 * it, and how it ended early: null while its texts may still come back; failed, refused for good with the endpoint's
 * reason (a failed row); pending, a text of it got no vector at any length, so it is left for a later sync (no row).
 */
type Slot = {
  doc: VectorWork;
  vectors: (Float32Array | undefined)[];
  shortened: boolean;
  end: null | "pending" | { failed: string };
};

/**
 * Embed the texts of work in requests of REQUEST_TEXTS, REQUESTS_AT_ONCE at a time, by the rules syncVectors states. A
 * document with every vector comes back with them, marked shortened when any was made from a cut text; one refused for
 * good comes back failed; one left incomplete (a stop, the endpoint's failures, a text it would not answer at any
 * length) is left out of the batch, so it stays pending. Never rejects.
 */
async function embedBatch(
  host: Pick<Host, "fetch" | "embedTimeouts">,
  target: { url: string; model: string },
  work: readonly VectorWork[],
  signal: AbortSignal | undefined,
  streak: Streak,
): Promise<Batch> {
  const deadlineMs = host.embedTimeouts?.batchMs ?? EMBED_BATCH_TIMEOUT_MS;
  const slots: Slot[] = work.map((doc) => ({
    doc,
    vectors: Array.from({ length: doc.texts.length }, (): Float32Array | undefined => undefined),
    shortened: false,
    end: null,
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
  const place = (job: Job, vector: Float32Array | undefined, cut: boolean): void => {
    const slot = slots[job.slot];
    if (slot === undefined) return;
    slot.vectors[job.at] = vector;
    if (cut) slot.shortened = true;
  };
  const end = (job: Job, how: NonNullable<Slot["end"]>): void => {
    const slot = slots[job.slot];
    if (slot !== undefined && slot.end === null) slot.end = how;
  };
  const alive = (job: Job): boolean => slots[job.slot]?.end === null;

  /** One text alone, sent again at half its length while the endpoint answers it with a status other than 200. */
  const single = async (job: Job): Promise<void> => {
    let text = job.text;
    for (let cuts = 0; ; cuts++) {
      const answer = await embedTexts(host, target, [text], deadlineMs, stop);
      if (answer.ok) {
        place(job, answer.vectors[0], cuts > 0);
        answered();
        return;
      }
      if (answer.status === undefined) return fail(answer.reason);
      const refused = REFUSED_FOR_GOOD.has(answer.status);
      if (refused) answered();
      const half = [...text].slice(0, Math.floor([...text].length / 2)).join("");
      if (cuts === HALVINGS || half === "") {
        if (refused) return end(job, { failed: answer.reason });
        const firstForDoc = slots[job.slot]?.end === null;
        end(job, "pending");
        if (firstForDoc) fail(answer.reason);
        return;
      }
      if (!alive(job)) return;
      text = half;
    }
  };

  const send = async (request: Job[]): Promise<void> => {
    const live = request.filter(alive);
    const [only] = live;
    if (only === undefined) return;
    if (live.length === 1) return single(only);
    const answer = await embedTexts(
      host,
      target,
      live.map((job) => job.text),
      deadlineMs,
      stop,
    );
    if (answer.ok) {
      live.forEach((job, i) => {
        place(job, answer.vectors[i], false);
      });
      answered();
      return;
    }
    if (answer.status === undefined) return fail(answer.reason);
    if (REFUSED_FOR_GOOD.has(answer.status)) answered();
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
  const deferred: string[] = [];
  for (const { doc, vectors, shortened, end: how } of slots) {
    const { scope, docId, key } = doc;
    if (how === "pending") {
      deferred.push(eligibleKey(scope, docId));
      continue;
    }
    if (how !== null) documents.push({ scope, docId, key, failed: how.failed });
    else if (vectors.every((vector): vector is Float32Array => vector !== undefined)) {
      documents.push({ scope, docId, key, vectors, shortened });
    }
  }
  return { documents, deferred, halted: halt.signal.aborted };
}
