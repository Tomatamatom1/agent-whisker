// A fake embeddings endpoint for tests, as a HostFetch: it never uses the network and starts no timers. Texts become
// hashed bags of words (a word adds one to the bucket its hash names), so equal words make near vectors; a concept
// group makes its words one word, which is how a test gives two languages or two phrasings one meaning. embedFetch
// parses each request, asserting its shape (exactly model and input, a JSON body, no key), and answers with vectors,
// an HTTP status, a refusal, a hang or an answer that is not embeddings. embedRequests parses a fake host's recorded
// fetches. Shapes match the exchange in core's embed.ts. Also what the tests of the stage's sync share: the notes that
// make it go through several plans, the requests such a sync makes, and the check that it holds no store lock while
// the endpoint works. Not a test file.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type EmbedOn, embedSettings } from "../../packages/core/src/embed.ts";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { REQUEST_TEXTS } from "../../packages/core/src/vector-sync.ts";
import { PLAN_CHUNKS } from "../../packages/core/src/vectors.ts";
import { type FakeHost, refusedFetch } from "./fake-host.ts";

/** Synthetic configuration of the semantic stage for fake-endpoint tests only; no real connection. */
export const TEST_EMBED_ENV = {
  AGENT_WHISKER_EMBED_URL: "http://127.0.0.1:18400/v1/embeddings",
  AGENT_WHISKER_EMBED_MODEL: "test/embed",
};

/** The settings of a host that has the stage on, as the callers of core's syncVectors and probeEmbed read them first. */
export function embedOn(host: Pick<FakeHost, "env">): EmbedOn {
  const settings = embedSettings(host.env);
  assert.ok(settings.state === "on", JSON.stringify(settings));
  return settings;
}

/** Numbers in each fake vector: a multiple of 16, as the kernel reads. */
export const FAKE_DIMS = 32;

/** One request: the model and the texts. */
export type EmbedRequest = { model: string; input: string[] };

/**
 * What the endpoint does with one request, by its position (nth, from 0, in arrival order): vectors as the fake makes
 * them (the default); { status } answers that HTTP status with body (default {}); "refuse" simulates an endpoint that
 * is down; "hang" never answers, leaving the code under test's own deadline; "nonsense" answers 200 with a body that
 * is not embeddings; { vectors } answers these vectors in place of the fake's own.
 */
export type EmbedReply =
  | "vectors"
  | { status: number; body?: string }
  | "refuse"
  | "hang"
  | "nonsense"
  | { vectors: (texts: readonly string[]) => unknown[] };

/** The words of a text as the fake counts them: lower case, a run of Han characters one word, letters and digits in runs. */
export function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/\p{Script=Han}+|[\p{L}\p{N}]+/gu) ?? [];
}

function bucket(word: string): number {
  let hash = 2166136261;
  for (const char of word) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16777619) >>> 0;
  return hash % FAKE_DIMS;
}

/**
 * The fake vector of a text: counts of the words' buckets, where every word of a concept group counts as the group's
 * first word. concepts are groups of words one meaning.
 */
export function fakeVector(text: string, concepts: readonly (readonly string[])[] = []): number[] {
  const canonical = new Map(concepts.flatMap((group) => group.map((word) => [word, group[0] ?? word] as const)));
  const vector = Array.from({ length: FAKE_DIMS }, () => 0);
  for (const word of wordsOf(text)) {
    const at = bucket(canonical.get(word) ?? word);
    vector[at] = (vector[at] ?? 0) + 1;
  }
  return vector;
}

/**
 * A fake endpoint. reply(request, nth) picks what each request gets, default always vectors. Asserts on a request that
 * is not exactly { model, input: string[] } as JSON, or that carries an authorization header.
 */
export function embedFetch(
  options: {
    concepts?: readonly (readonly string[])[];
    reply?: (request: EmbedRequest, nth: number) => EmbedReply;
  } = {},
): HostFetch {
  let nth = 0;
  return (url, init) => {
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.equal(init.headers.authorization ?? init.headers.Authorization, undefined, "no key is sent");
    const request = JSON.parse(init.body) as EmbedRequest;
    assert.deepEqual(Object.keys(request).sort(), ["input", "model"]);
    assert.ok(Array.isArray(request.input) && request.input.every((text) => typeof text === "string"));
    const answer = options.reply?.(request, nth++) ?? "vectors";
    if (answer === "refuse") return refusedFetch(url, init);
    if (answer === "hang") return new Promise(() => {});
    if (answer === "nonsense") return Promise.resolve(Response.json({ object: "list", data: "not a list" }));
    if (typeof answer === "object" && "status" in answer) {
      return Promise.resolve(new Response(answer.body ?? "{}", { status: answer.status }));
    }
    const vectors =
      typeof answer === "object" && "vectors" in answer
        ? answer.vectors(request.input)
        : request.input.map((text) => fakeVector(text, options.concepts));
    return Promise.resolve(
      Response.json({
        object: "list",
        model: request.model,
        data: vectors.map((embedding, index) => ({ object: "embedding", index, embedding })),
      }),
    );
  };
}

/** Parses fakeHost's recorded fetches into EmbedRequests in send order. */
export function embedRequests(host: FakeHost): EmbedRequest[] {
  return host.fetches.map((fetch) => JSON.parse(fetch.body) as EmbedRequest);
}

/** A note of count sections of about 1.5 KB each, which the chunker makes one chunk apiece. */
export function sections(name: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `# ${name} part ${i}\n\n${`${name} word${i} `.repeat(120)}\n`).join(
    "\n",
  );
}

/** Chunks in each big note, a note made by sections(name, BIG_NOTE_CHUNKS), which the tests that stop a sync part-way use. */
export const BIG_NOTE_CHUNKS = 150;

/** Whole big notes a plan takes: it goes on until it holds PLAN_CHUNKS chunks. */
export const BIG_PLAN_DOCUMENTS = Math.ceil(PLAN_CHUNKS / BIG_NOTE_CHUNKS);

/** Requests the texts of a plan of big notes take, REQUEST_TEXTS texts to a request: the first plan's, as a sync sends them. */
export const BIG_PLAN_REQUESTS = Math.ceil((BIG_PLAN_DOCUMENTS * BIG_NOTE_CHUNKS) / REQUEST_TEXTS);

/** Fails the test when another process could not take the store's exclusive lock now, as maintenance must. */
export function assertNoHandleHeld(home: string): void {
  const probe = new DatabaseSync(join(home, "store.lock"), { timeout: 0 });
  try {
    probe.exec("BEGIN EXCLUSIVE");
    probe.exec("ROLLBACK");
  } finally {
    probe.close();
  }
}
