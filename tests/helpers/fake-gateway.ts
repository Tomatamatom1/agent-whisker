// Fake HostFetch rerankers for tests; never use the network or start timers.
// judgeFetch(reply) is a rerank server that answers each passage by reply; rankFetch(reply) is a rerank server that
// answers the whole pool at once. Each parses its request, asserting its shape, and returns scores, an HTTP status, a
// refusal, or a hanging response; judgeRequests and rankRequests parse a fake host's recorded fetches. Shapes match the
// exchanges in core's rerank.ts. Not a test file.
import assert from "node:assert/strict";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { type FakeHost, refusedFetch } from "./fake-host.ts";

/**
 * Synthetic rerank configuration for judgeFetch tests only, with the threshold a judge's 0 to 1 scores are read
 * against; no real connections or side effects.
 */
export const TEST_RERANK_ENV = {
  AGENT_WHISKER_RERANK_URL: "https://judge.test/v1/rerank",
  AGENT_WHISKER_RERANK_MODEL: "test/judge",
  AGENT_WHISKER_RERANK_THRESHOLD: "0.5",
};

/** One passage of a request, as tests inspect it: the model, the question, and the passage's three fields. */
export type JudgeRequest = {
  model: string;
  query: string;
  document: string;
  section: string;
  passage: string;
};

/**
 * Response choice: a number scores the passage; { status } answers the whole request with that status and body
 * (default {}); "refuse" simulates an unavailable server; "hang" never answers, leaving the code under test's own
 * deadline to resolve the request. The first passage answered other than by a number decides the request.
 */
export type JudgeReply = number | { status: number; body?: string } | "refuse" | "hang";

/** Tokens reported per passage by judgeFetch responses. */
export const FAKE_INPUT_TOKENS = 100;

/**
 * Creates a fake rerank server; reply(request, nth) selects the response to each passage, with nth starting at 0 in
 * arrival order. Asserts on invalid JSON or an unexpected request shape.
 */
export function judgeFetch(reply: (request: JudgeRequest, nth: number) => JudgeReply): HostFetch {
  let nth = 0;
  return (url, init) => {
    const answers = judgeRequestsOf(init.body).map((request) => reply(request, nth++));
    const failure = answers.find((answer) => typeof answer !== "number");
    if (failure === "refuse") return refusedFetch(url, init);
    if (failure === "hang") return new Promise(() => {});
    if (failure !== undefined && typeof failure !== "number") {
      return Promise.resolve(new Response(failure.body ?? "{}", { status: failure.status }));
    }
    const results = answers.map((score, index) => ({ index, relevance_score: score }));
    const usage = { total_tokens: answers.length * FAKE_INPUT_TOKENS };
    return Promise.resolve(Response.json({ model: "fake-judge", results, usage }));
  };
}

/** Parses fakeHost's recorded requests into JudgeRequests, one per passage, in send order. */
export function judgeRequests(host: FakeHost): JudgeRequest[] {
  return host.fetches.flatMap((fetch) => judgeRequestsOf(fetch.body));
}

/** A request body's passages, each document split back into its title, section and text. */
function judgeRequestsOf(body: string): JudgeRequest[] {
  const { model, query, documents } = parseRankRequest(body);
  return documents.map((text) => {
    const [document = "", section = "", ...rest] = text.split("\n");
    return { model, query, document, section, passage: rest.join("\n") };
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
