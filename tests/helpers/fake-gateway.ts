// Fake HostFetch rerankers for tests; never use the network or start timers.
// judgeFetch(reply) is a judge gateway (batched noul + optional choice for search, single passage for doctor probe);
// rankFetch(reply) is a rerank server (the whole pool in one request). Each parses its request, asserting its shape,
// and returns scores, an HTTP status, a refusal, or a hanging response; judgeRequests and rankRequests parse a fake
// host's recorded fetches. Shapes match the exchanges in core's rerank.ts. Not a test file.
import assert from "node:assert/strict";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { type FakeHost, refusedFetch } from "./fake-host.ts";

/** Synthetic rerank configuration for fake-gateway tests only; no real connections or side effects. */
export const TEST_RERANK_ENV = {
  AGENT_WHISKER_RERANK_URL: "https://judge.test/v1/judge",
  AGENT_WHISKER_RERANK_MODEL: "test/judge",
};

/** Request fields tests inspect: model, four context fields, and the question. */
export type JudgeRequest = {
  model: string;
  query: string;
  document: string;
  section: string;
  passage: string;
  question: string;
};

/**
 * Response choice: a number returns HTTP 200 with that score and 100 input tokens;
 * { status } returns that status with body (default {}); "refuse" simulates an unavailable gateway;
 * "hang" never answers, leaving the code under test's own deadline to resolve the request.
 */
export type JudgeReply = number | { status: number; body?: string } | "refuse" | "hang";

/** Input tokens reported per scored passage by fake-gateway responses. */
export const FAKE_INPUT_TOKENS = 100;

/**
 * Creates a fake gateway; reply(request, nth) selects the response to each judged passage, with nth starting at 0 in
 * arrival order. Optional choice follow-ups answer `{}` so independent noul scores and ties stay untouched unless a
 * test supplies its own batch fetch. Asserts on invalid JSON or an unexpected request shape.
 */
export function judgeFetch(reply: (request: JudgeRequest, nth: number) => JudgeReply): HostFetch {
  let nth = 0;
  return (url, init) => {
    const parsed = parseGatewayExchange(init.body);
    if (parsed.kind === "choice") {
      return Promise.resolve(
        Response.json({ model: "fake-judge", answers: {}, usage: { input_tokens: 0, output_tokens: 0 } }),
      );
    }
    if (parsed.kind === "probe") {
      const answer = reply(parsed.request, nth++);
      if (answer === "refuse") return refusedFetch(url, init);
      if (answer === "hang") return new Promise(() => {});
      if (typeof answer === "number") {
        const body = JSON.stringify({
          model: "fake-judge",
          answers: { a: { type: "noul", noul: answer } },
          usage: { input_tokens: FAKE_INPUT_TOKENS, output_tokens: 1 },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      }
      return Promise.resolve(new Response(answer.body ?? "{}", { status: answer.status }));
    }
    const items = parsed.items.map(({ key, request }) => ({ key, answer: reply(request, nth++) }));
    const answers: Record<string, { type: "noul"; noul: number }> = {};
    let scored = 0;
    for (const { key, answer } of items) {
      if (typeof answer === "number") {
        answers[key] = { type: "noul", noul: answer };
        scored++;
      }
    }
    if (scored === 0) {
      const first = items[0]?.answer;
      if (first === "refuse") return refusedFetch(url, init);
      if (first === "hang") return new Promise(() => {});
      if (first !== undefined && typeof first !== "number") {
        return Promise.resolve(new Response(first.body ?? "{}", { status: first.status }));
      }
    }
    const body = JSON.stringify({
      model: "fake-judge",
      answers,
      usage: { input_tokens: scored * FAKE_INPUT_TOKENS, output_tokens: scored },
    });
    return Promise.resolve(new Response(body, { status: 200 }));
  };
}

/** Parses fakeHost's recorded noul requests into JudgeRequests in send order (excluding choice tie-breakers). */
export function judgeRequests(host: FakeHost): JudgeRequest[] {
  return host.fetches.flatMap((fetch) => {
    const parsed = parseGatewayExchange(fetch.body);
    if (parsed.kind === "probe") return [parsed.request];
    if (parsed.kind === "batch") return parsed.items.map((item) => item.request);
    return [];
  });
}

/** Synthetic configuration of a rerank server: its path ends in /rerank. Fake-server tests only. */
export const TEST_RANK_ENV = {
  AGENT_WHISKER_RERANK_URL: "https://reranker.test/v1/rerank",
  AGENT_WHISKER_RERANK_MODEL: "test/reranker",
};

/** A rerank-format request: exactly model, query and documents. */
export type RankRequest = { model: string; query: string; documents: string[] };

/**
 * Response choice: an array of numbers returns HTTP 200 with one result per number ({ index, relevance_score },
 * listed best first, as servers do) and usage.total_tokens FAKE_POOL_TOKENS; { status } returns that status with body
 * (default {}); "refuse" simulates an unavailable server; "hang" never answers.
 */
export type RankReply = readonly number[] | { status: number; body?: string } | "refuse" | "hang";

/** Tokens reported by every successful fake rerank-server response. */
export const FAKE_POOL_TOKENS = 1234;

/**
 * Creates a fake rerank server; reply(request, nth) selects the response to the parsed request, with nth starting at
 * 0 in arrival order. Asserts on invalid JSON or a body that is not exactly { model, query, documents }.
 */
export function rankFetch(reply: (request: RankRequest, nth: number) => RankReply): HostFetch {
  let nth = 0;
  return (url, init) => {
    const answer = reply(parseRankRequest(init.body), nth++);
    if (answer === "refuse") return refusedFetch(url, init);
    if (answer === "hang") return new Promise(() => {});
    if ("status" in answer) {
      return Promise.resolve(new Response(answer.body ?? "{}", { status: answer.status }));
    }
    const results = answer
      .map((score, index) => ({ index, relevance_score: score }))
      .sort((a, b) => b.relevance_score - a.relevance_score);
    const body = JSON.stringify({ model: "fake-reranker", results, usage: { total_tokens: FAKE_POOL_TOKENS } });
    return Promise.resolve(new Response(body, { status: 200 }));
  };
}

/** Parses fakeHost's recorded requests into RankRequests in send order. */
export function rankRequests(host: FakeHost): RankRequest[] {
  return host.fetches.map((fetch) => parseRankRequest(fetch.body));
}

/** Parses a request body into RankRequest; asserts on invalid shape. */
function parseRankRequest(body: string): RankRequest {
  const parsed = JSON.parse(body) as { model?: unknown; query?: unknown; documents?: unknown };
  assert.deepEqual(Object.keys(parsed), ["model", "query", "documents"], "the request body has three fields");
  assert.equal(typeof parsed.model, "string", "model is a string");
  assert.equal(typeof parsed.query, "string", "query is a string");
  assert.ok(
    Array.isArray(parsed.documents) && parsed.documents.every((item) => typeof item === "string"),
    "documents is a list of strings",
  );
  return { model: parsed.model as string, query: parsed.query as string, documents: parsed.documents as string[] };
}

type GatewayExchange =
  | { kind: "probe"; request: JudgeRequest }
  | { kind: "batch"; items: { key: string; request: JudgeRequest }[] }
  | { kind: "choice" };

/** Parses a gateway request body (probe, batched noul, or choice follow-up); asserts on invalid shape. */
function parseGatewayExchange(body: string): GatewayExchange {
  const parsed = JSON.parse(body) as {
    model?: unknown;
    state?: {
      query?: unknown;
      document?: unknown;
      section?: unknown;
      passage?: unknown;
      passages?: Record<string, { document?: unknown; section?: unknown; passage?: unknown }>;
    };
    questions?: Record<string, { type?: unknown; instructions?: unknown; criteria?: Record<string, unknown> }>;
  };
  assert.deepEqual(Object.keys(parsed), ["model", "state", "questions"], "the request body has three fields");
  const text = (value: unknown, what: string): string => {
    assert.equal(typeof value, "string", `${what} is a string`);
    return value as string;
  };
  const model = text(parsed.model, "model");
  const query = text(parsed.state?.query, "state.query");
  const questions = parsed.questions ?? {};
  if ("a" in questions) {
    assert.equal(questions.a?.type, "noul", "the judge probe asks for a score");
    return {
      kind: "probe",
      request: {
        model,
        query,
        document: text(parsed.state?.document, "state.document"),
        section: text(parsed.state?.section, "state.section"),
        passage: text(parsed.state?.passage, "state.passage"),
        question: text(questions.a?.instructions, "the question"),
      },
    };
  }
  const passages = parsed.state?.passages;
  assert.ok(passages !== undefined && typeof passages === "object" && passages !== null, "state.passages is an object");
  const keys = Object.keys(passages);
  if ("best" in questions) {
    assert.equal(questions.best?.type, "choice", "choice follow-up asks for best");
    assert.deepEqual(Object.keys(questions.best?.criteria ?? {}), [...keys, "none"], "choice criteria match passages");
    return { kind: "choice" };
  }
  assert.deepEqual(Object.keys(questions), keys, "one noul question per passage");
  return {
    kind: "batch",
    items: keys.map((key) => {
      const entry = passages[key];
      const question = questions[key];
      assert.equal(question?.type, "noul", `question ${key} is noul`);
      return {
        key,
        request: {
          model,
          query,
          document: text(entry?.document, `state.passages.${key}.document`),
          section: text(entry?.section, `state.passages.${key}.section`),
          passage: text(entry?.passage, `state.passages.${key}.passage`),
          question: text(question?.instructions, `questions.${key}.instructions`),
        },
      };
    }),
  };
}
