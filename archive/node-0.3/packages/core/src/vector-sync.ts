// The store is never held across a network wait: each store step is one withStore call, so the CLI and the service
// release their shared lock while the endpoint works. Idempotent: two processes that sync at once embed the same
// documents twice and write the same rows.
import { EMBED_BATCH_TIMEOUT_MS, type EmbedOn, embedTexts, fillTemplate } from "./embed.ts";
import type { Host } from "./host.ts";
import type { Store } from "./store.ts";
import { type EmbeddedDocument, eligibleKey, type VectorWork, vectorFit } from "./vectors.ts";

export const REQUEST_TEXTS = 16;

/** Requests in flight at once: measured on llama-server with Metal, 75 chunks/s with one and 116 with four. */
const REQUESTS_AT_ONCE = 4;

/**
 * Also the number of batches in a row that finish no document before the sync stops (a document too long for the
 * endpoint while it fails every other request, say), so it never goes round for ever.
 */
export const FAILURES_IN_A_ROW = 3;

export const HALVINGS = 3;

/**
 * A text refused so at every length fails its document for good. Any other status (a 500 from a server whose batch is
 * smaller than the text, a 404 for a wrong address) never does: a server that answers 500 to everything must not turn a
 * library into failed rows.
 */
const REFUSED_FOR_GOOD: ReadonlySet<number> = new Set([400, 413, 422]);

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
 * budgetMs is checked between plans, so a batch under way finishes. On abort, a request under way is abandoned and
 * whole documents embedded so far are kept. retry goes to the first plan only: passed to every plan, it would try a
 * document that fails each time for ever. A request of several texts refused with any status is sent again one text
 * at a time, which alone is no failure of the endpoint. Never rejects for an endpoint's failure.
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

type Batch = { documents: EmbeddedDocument[]; deferred: string[]; halted: boolean };

/** Kept across batches. */
type Streak = { failures: number; reason: string };

type Job = { slot: number; at: number; text: string };

/**
 * end: failed becomes a failed row; pending (a text got no vector at any length) writes no row and leaves the
 * document for a later sync.
 */
type Slot = {
  doc: VectorWork;
  vectors: (Float32Array | undefined)[];
  shortened: boolean;
  end: null | "pending" | { failed: string };
};

/** A document left incomplete is left out of the batch, so it stays pending. Never rejects. */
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
