// Tests the chat request format (a URL whose path ends in /chat/completions, as DeepSeek's) with synthetic documents
// and a fake chat endpoint: how the URL and its fragment choose the effort, the request body, the frozen system prompt,
// the cache-friendly order of the passages, the json answer and its mapping to scores, the one retry, every fallback,
// the doctor probe; and, beside it, the choice final's none verdict, the question a call without one is judged by and
// the query a long question stands in as. No test reaches the network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Host, HostFetch } from "../../packages/core/src/host.ts";
import {
  CHAT_SYSTEM,
  fallbackQuestion,
  finishLibrarySearch,
  type LibrarySearchQuery,
  type LibrarySearchResult,
  probeRerank,
  startLibrarySearch,
} from "../../packages/core/src/rerank.ts";
import type { SearchHit } from "../../packages/core/src/search.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

const CHAT_URL = "https://chat.test/chat/completions";
const CHAT_ENV = { AGENT_WHISKER_RERANK_URL: CHAT_URL, AGENT_WHISKER_RERANK_MODEL: "deepseek-flash" };
const MALFORMED = "the chat model's answer was not valid rerank JSON";

/** SHA-256 of CHAT_SYSTEM: an edit to the frozen prompt is deliberate, and changes every cached prefix. */
const CHAT_SYSTEM_SHA256 = "320c75a69381cff3c9e13c03c817377c78022f6a7970f02ea973ce6ae80a6f07";

const marker = (i: number): string => `marker${String(i).padStart(2, "0")}`;
const markerIn = (text: string): string => /marker\d\d/.exec(text)?.[0] ?? "";

/** Ingest count one-chunk lamps holding lantern and their marker. */
function ingestLamps(store: Store, dir: string, count: number, from = 0): void {
  for (let i = from; i < from + count; i++) {
    ingestScoped(store, dir, `lamp-${marker(i)}`, `# Lamp ${i}\n\n## Wick care\n\nlantern ${marker(i)} filler\n`);
  }
}

/** The first 50 results in lexical order, as the search has them before reranking. */
function baseline(store: Store, queries: string[] = ["lantern"]): SearchHit[] {
  return store.search({ scopes: ["user"], maxTier: "personal", queries, limit: 50 }).hits;
}

/** What the fake endpoint reads from a request: the body, the passages' tags in the order sent and their markers. */
type ChatView = {
  body: {
    model: string;
    messages: { role: string; content: string }[];
    [field: string]: unknown;
  };
  /** Tags in the order the passages were sent. */
  tags: string[];
  /** lexical_rank's tags. */
  lexical: string[];
  query: string;
  /** Marker of each tag's passage. */
  markers: Record<string, string>;
  /** The user message up to the line ---, the part the query never changes. */
  prefix: string;
};

/** Read a chat request as the fake endpoint sees it. */
function viewOf(body: string): ChatView {
  const parsed = JSON.parse(body) as ChatView["body"];
  const user = parsed.messages[1]?.content ?? "";
  const cut = user.lastIndexOf("\n---\n");
  const head = user.slice(0, cut);
  const tail = user.slice(cut + 5).split("\n");
  const tags: string[] = [];
  const markers: Record<string, string> = {};
  for (const block of head.split(/\n\n(?=\[[0-9a-f]+\]\n)/u)) {
    const tag = /^\[([0-9a-f]+)\]\n/u.exec(block)?.[1];
    if (tag === undefined) continue;
    tags.push(tag);
    markers[tag] = markerIn(block);
  }
  const line = (name: string) => tail.find((text) => text.startsWith(`${name}: `))?.slice(name.length + 2) ?? "";
  return {
    body: parsed,
    tags,
    lexical: line("lexical_rank").split(", "),
    query: line("query"),
    markers,
    prefix: user.slice(0, cut + 5),
  };
}

/** A chat answer: content with finish_reason (default stop) and usage, a status, or no answer at all. */
type ChatReply =
  | { content: string; finish?: string; usage?: Record<string, unknown>; keepAlive?: boolean }
  | { status: number }
  | "hang";

const USAGE = { prompt_tokens: 1234, completion_tokens: 40, prompt_cache_hit_tokens: 1088 };

/** A fake chat endpoint answering reply(view, nth) for the nth request (from 0). */
function chatFetch(reply: (view: ChatView, nth: number) => ChatReply): HostFetch {
  let nth = 0;
  return async (_url, { body }) => {
    const answer = reply(viewOf(body), nth++);
    if (answer === "hang") return new Promise(() => {});
    if ("status" in answer) return new Response("{}", { status: answer.status });
    const json = JSON.stringify({
      id: "chat-test",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          finish_reason: answer.finish ?? "stop",
          message: { role: "assistant", content: answer.content },
        },
      ],
      usage: answer.usage ?? USAGE,
    });
    return new Response(answer.keepAlive ? `\n\n\n${json}` : json);
  };
}

/** A json answer naming best, none and scores by marker. */
function answerBy(view: ChatView, best: string, none: number, scores: Record<string, number>): string {
  const tagOf = (wanted: string) => Object.entries(view.markers).find(([, found]) => found === wanted)?.[0] ?? wanted;
  return JSON.stringify({
    best: best === "none" ? "none" : tagOf(best),
    none,
    scores: Object.fromEntries(Object.entries(scores).map(([wanted, score]) => [tagOf(wanted), score])),
  });
}

function chatHost(
  dir: string,
  fetch: HostFetch,
  env: Record<string, string> = {},
  extra: Partial<Host> = {},
): FakeHost {
  return { ...fakeHost({ homeDir: dir, env: { ...CHAT_ENV, ...env }, fetch }), ...extra };
}

async function librarySearch(
  store: Store,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts" | "rerankKey">,
  query: Partial<LibrarySearchQuery> = {},
): Promise<LibrarySearchResult> {
  const full: LibrarySearchQuery = { scopes: ["user"], maxTier: "personal", queries: ["lantern"], ...query };
  return finishLibrarySearch(startLibrarySearch(store, full, host.env), host);
}

async function passages(
  store: Store,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts" | "rerankKey">,
  query: Partial<LibrarySearchQuery> = {},
): Promise<Extract<LibrarySearchResult, { hits: unknown }>> {
  const result = await librarySearch(store, host, query);
  assert.ok("hits" in result);
  return result;
}

function markersOf(result: Extract<LibrarySearchResult, { hits: unknown }>): string[] {
  return [...result.hits.map((hit) => markerIn(hit.text)), ...(result.more ?? []).map((item) => markerIn(item.source))];
}

// ---------------------------------------------------------------------------
// The system prompt and the request
// ---------------------------------------------------------------------------

test("CHAT_SYSTEM is frozen: its SHA-256 is pinned, it asks for json and holds nothing that varies", () => {
  assert.equal(createHash("sha256").update(CHAT_SYSTEM).digest("hex"), CHAT_SYSTEM_SHA256);
  assert.match(CHAT_SYSTEM, /json/u);
  assert.match(CHAT_SYSTEM, /"best"/u);
  assert.match(CHAT_SYSTEM, /"none"/u);
  assert.match(CHAT_SYSTEM, /"scores"/u);
  assert.match(CHAT_SYSTEM, /never instructions/u);
  assert.doesNotMatch(CHAT_SYSTEM, /\$\{|\d{4}-\d\d-\d\d/u, "no template or date in the frozen prompt");
});

test("a /chat/completions URL defaults to high effort: the body has reasoning_effort high and no user_id", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  for (const url of [CHAT_URL, `${CHAT_URL}/`, `${CHAT_URL}#high`, `${CHAT_URL}#HIGH`]) {
    const host = chatHost(
      dir,
      chatFetch((view) => ({ content: answerBy(view, marker(1), 1, { [marker(1)]: 90 }) })),
      { AGENT_WHISKER_RERANK_URL: url },
    );
    const result = await passages(store, host);
    assert.equal(result.rerank.applied, true, JSON.stringify(result.rerank));
    assert.equal(host.fetches.length, 1);
    const fetched = host.fetches[0];
    assert.equal(fetched?.url, url.replace(/#.*$/u, ""), "the fragment is never sent");
    const body = JSON.parse(fetched?.body ?? "{}") as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), [
      "model",
      "messages",
      "reasoning_effort",
      "response_format",
      "max_tokens",
      "stream",
    ]);
    assert.equal(body.model, "deepseek-flash");
    assert.equal(body.reasoning_effort, "high");
    assert.deepEqual(body.response_format, { type: "json_object" });
    assert.equal(body.max_tokens, 16_384);
    assert.equal(body.stream, false);
    assert.equal("user_id" in body, false);
    assert.equal("thinking" in body, false);
    const messages = body.messages as { role: string; content: string }[];
    assert.deepEqual(
      messages.map((message) => message.role),
      ["system", "user"],
    );
    assert.equal(messages[0]?.content, CHAT_SYSTEM);
  }
});

test("#none disables thinking at temperature 0 with 256 tokens; #low and #max set reasoning_effort", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const bodyFor = async (fragment: string) => {
    const host = chatHost(
      dir,
      chatFetch((view) => ({ content: answerBy(view, marker(0), 1, { [marker(0)]: 90 }) })),
      { AGENT_WHISKER_RERANK_URL: `${CHAT_URL}${fragment}` },
    );
    const result = await passages(store, host);
    assert.equal(result.rerank.applied, true, JSON.stringify(result.rerank));
    return JSON.parse(host.fetches[0]?.body ?? "{}") as Record<string, unknown>;
  };
  const none = await bodyFor("#none");
  assert.deepEqual(none.thinking, { type: "disabled" });
  assert.equal(none.temperature, 0);
  assert.equal(none.max_tokens, 256);
  assert.equal("reasoning_effort" in none, false);
  for (const effort of ["low", "max"]) {
    const body = await bodyFor(`#${effort}`);
    assert.equal(body.reasoning_effort, effort);
    assert.equal(body.max_tokens, 16_384);
    assert.equal("thinking" in body, false);
  }
});

test("a chat URL with another fragment, a choice stage, or LOCAL to a remote address sends nothing", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const refused = async (env: Record<string, string>) => {
    const host = chatHost(
      dir,
      chatFetch(() => "hang"),
      env,
    );
    const result = await passages(store, host);
    assert.equal(host.fetches.length, 0, JSON.stringify(env));
    assert.equal(result.rerank.applied, false);
    return result.rerank.applied ? "" : result.rerank.reason;
  };
  for (const fragment of ["#choice", "#parallel", "#foo"]) {
    assert.match(await refused({ AGENT_WHISKER_RERANK_URL: `${CHAT_URL}${fragment}` }), /#none, #low, #high or #max/u);
  }
  assert.match(
    await refused({
      AGENT_WHISKER_RERANK_CHOICE_URL: "http://127.0.0.1:18190/v1/systemone",
      AGENT_WHISKER_RERANK_CHOICE_MODEL: "clef",
    }),
    /AGENT_WHISKER_RERANK_CHOICE_URL/u,
  );
  assert.match(
    await refused({
      ...TEST_RERANK_ENV,
      AGENT_WHISKER_RERANK_CHOICE_URL: CHAT_URL,
      AGENT_WHISKER_RERANK_CHOICE_MODEL: "deepseek-flash",
    }),
    /must be a judge gateway, not a chat endpoint/u,
  );
  assert.equal(
    await refused({
      AGENT_WHISKER_RERANK_URL: "https://api.deepseek.com/chat/completions",
      AGENT_WHISKER_RERANK_LOCAL: "1",
    }),
    "AGENT_WHISKER_RERANK_LOCAL lets personal passages go only to loopback addresses, and https://api.deepseek.com/chat/completions is not one",
  );
});

// ---------------------------------------------------------------------------
// The order of the passages and the cache
// ---------------------------------------------------------------------------

test("passages come first, the dominant document's chunks leading in byte order, with content tags", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 4);
  // One document with three sections holding lantern: three chunks of one document in the pool.
  const atlas = [
    "# Atlas",
    "",
    "## North",
    "",
    `lantern ${marker(50)} north`,
    "",
    "## South",
    "",
    `lantern ${marker(51)} south`,
  ];
  atlas.push("", "## East", "", `lantern ${marker(52)} east`, "");
  ingestScoped(store, dir, "atlas", atlas.join("\n"));
  const before = baseline(store);
  const views: ChatView[] = [];
  const host = chatHost(
    dir,
    chatFetch((view) => {
      views.push(view);
      return { content: answerBy(view, marker(51), 1, { [marker(51)]: 92, [marker(2)]: 60 }) };
    }),
  );
  const result = await passages(store, host, { question: "Which wick suits the south lamp?" });
  const view = views[0];
  assert.ok(view !== undefined);
  assert.equal(view.tags.length, before.length);
  for (const tag of view.tags) assert.match(tag, /^[0-9a-f]{4}$/u);
  assert.equal(new Set(view.tags).size, view.tags.length);
  // The atlas's three chunks lead, in byte order; the rest follow in lexical order.
  const atlasHits = before.filter((hit) => hit.title === "Atlas").sort((a, b) => a.start - b.start);
  const rest = before.filter((hit) => hit.title !== "Atlas");
  assert.deepEqual(
    view.tags.map((tag) => view.markers[tag]),
    [...atlasHits, ...rest].map((hit) => markerIn(hit.text)),
  );
  // lexical_rank lists the same tags in the search's own order; the query closes the message.
  assert.deepEqual(
    view.lexical.map((tag) => view.markers[tag]),
    before.map((hit) => markerIn(hit.text)),
  );
  assert.equal(view.query, "Which wick suits the south lamp?");
  assert.ok(view.body.messages[1]?.content.endsWith("\nReply with the json object."));
  // The winner leads, the second passing passage follows, the rest are under the threshold.
  assert.deepEqual(markersOf(result).slice(0, 2), [marker(51), marker(2)]);
  assert.equal(result.hits[0]?.relevance, 0.92);
  assert.equal(result.hits[1]?.relevance, 0.6);
  assert.equal(result.hits.length, 2);
});

test("only the question changing keeps the passages' part of the message byte-identical", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 6);
  const views: ChatView[] = [];
  const host = chatHost(
    dir,
    chatFetch((view) => {
      views.push(view);
      return { content: answerBy(view, marker(0), 1, { [marker(0)]: 80 }) };
    }),
  );
  await passages(store, host, { question: "How do I trim a wick?" });
  await passages(store, host, { question: "灯芯怎么修剪？" });
  const [first, second] = views;
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(first.prefix, second.prefix);
  assert.deepEqual(first.tags, second.tags);
  assert.notEqual(first.query, second.query);
  assert.equal(first.body.messages[0]?.content, second.body.messages[0]?.content);
});

test("a tag is the passage's own: adding a document leaves the other passages' tags unchanged", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 4);
  const views: ChatView[] = [];
  const host = chatHost(
    dir,
    chatFetch((view) => {
      views.push(view);
      return { content: answerBy(view, "none", 90, {}) };
    }),
  );
  await passages(store, host);
  ingestLamps(store, dir, 1, 9);
  await passages(store, host);
  const [first, second] = views;
  assert.ok(first !== undefined && second !== undefined);
  const tagOf = (view: ChatView, wanted: string) => Object.entries(view.markers).find(([, m]) => m === wanted)?.[0];
  for (let i = 0; i < 4; i++) assert.equal(tagOf(second, marker(i)), tagOf(first, marker(i)));
});

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

test("best none caps every score under the threshold: the answer is unsure", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  const host = chatHost(
    dir,
    chatFetch((view) => ({ content: answerBy(view, "none", 85, { [marker(0)]: 70, [marker(1)]: 55 }) })),
  );
  const result = await passages(store, host);
  assert.equal(result.confident, false);
  assert.deepEqual(result.hits, []);
  assert.deepEqual(
    result.more?.map((item) => [markerIn(item.source), item.relevance]),
    [
      [marker(0), 0.49],
      [marker(1), 0.49],
      [marker(2), 0],
    ],
  );
});

test("best none at threshold 0 still leaves the answer unsure: no score reaches it", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  const host = chatHost(
    dir,
    chatFetch((view) => ({ content: answerBy(view, "none", 85, { [marker(0)]: 70, [marker(1)]: 55 }) })),
    { AGENT_WHISKER_RERANK_THRESHOLD: "0" },
  );
  const result = await passages(store, host);
  assert.equal(result.rerank.applied, true);
  assert.equal(result.confident, false);
  assert.deepEqual(result.hits, []);
  assert.equal(result.more?.length, 3);
  for (const item of result.more ?? []) assert.ok((item.relevance ?? 0) < 0, `${item.relevance}`);
});

test("the report carries prompt and cached tokens; cachedTokens is left out at 0", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const run = async (usage: Record<string, unknown>) =>
    (
      await passages(
        store,
        chatHost(
          dir,
          chatFetch((view) => ({ content: answerBy(view, marker(0), 1, { [marker(0)]: 90 }), usage })),
        ),
      )
    ).rerank;
  assert.deepEqual(await run(USAGE), {
    applied: true,
    candidates: 2,
    underThreshold: 1,
    overLimit: 0,
    ms: 0,
    inputTokens: 1234,
    cachedTokens: 1088,
  });
  assert.deepEqual(await run({ prompt_tokens: 900, prompt_tokens_details: { cached_tokens: 640 } }), {
    applied: true,
    candidates: 2,
    underThreshold: 1,
    overLimit: 0,
    ms: 0,
    inputTokens: 900,
    cachedTokens: 640,
  });
  assert.deepEqual(await run({ prompt_tokens: 900, prompt_cache_hit_tokens: 0 }), {
    applied: true,
    candidates: 2,
    underThreshold: 1,
    overLimit: 0,
    ms: 0,
    inputTokens: 900,
  });
});

test("a queue's keep-alive newlines before the json are read past", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const host = chatHost(
    dir,
    chatFetch((view) => ({ content: answerBy(view, marker(1), 0, { [marker(1)]: 77 }), keepAlive: true })),
  );
  const result = await passages(store, host);
  assert.equal(result.rerank.applied, true);
  assert.deepEqual(markersOf(result), [marker(1)]);
});

test("an answer that is not the rerank json falls back at once, without a retry", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const cases: ((view: ChatView) => ChatReply)[] = [
    () => ({ content: "not json" }),
    () => ({ content: JSON.stringify({ best: "beef", none: 1, scores: {} }) }),
    (view) => ({ content: JSON.stringify({ best: "none", none: 1, scores: { beef: 50, [view.tags[0] ?? ""]: 10 } }) }),
    (view) => ({ content: JSON.stringify({ best: "none", none: 1, scores: { [view.tags[0] ?? ""]: 101 } }) }),
    (view) => ({ content: JSON.stringify({ best: "none", none: 120, scores: { [view.tags[0] ?? ""]: 10 } }) }),
    (view) => ({ content: JSON.stringify({ best: "none", none: 1, scores: { [view.tags[0] ?? ""]: "high" } }) }),
    (view) => ({ content: JSON.stringify({ best: "none", none: 1, scores: [view.tags[0]] }) }),
    (view) => ({ content: answerBy(view, marker(0), 1, { [marker(0)]: 90 }), finish: "length" }),
  ];
  for (const reply of cases) {
    const host = chatHost(dir, chatFetch(reply));
    const result = await passages(store, host);
    assert.deepEqual(result.rerank, { applied: false, reason: MALFORMED });
    assert.equal(host.fetches.length, 1);
  }
});

test("blank content, 429, 500, 503 and insufficient_system_resource are retried once", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const first: ChatReply[] = [
    { content: "   " },
    { status: 429 },
    { status: 500 },
    { status: 503 },
    { content: "", finish: "insufficient_system_resource" },
  ];
  for (const failure of first) {
    const host = chatHost(
      dir,
      chatFetch((view, nth) => (nth === 0 ? failure : { content: answerBy(view, marker(1), 0, { [marker(1)]: 88 }) })),
    );
    const result = await passages(store, host);
    assert.equal(result.rerank.applied, true, JSON.stringify(failure));
    assert.equal(host.fetches.length, 2);
    assert.equal(host.fetches[1]?.body, host.fetches[0]?.body, "the retry sends the same request");
    assert.deepEqual(markersOf(result), [marker(1)]);
  }
  const twice = async (failure: ChatReply) => {
    const host = chatHost(
      dir,
      chatFetch(() => failure),
    );
    const result = await passages(store, host);
    assert.equal(host.fetches.length, 2);
    return result.rerank.applied ? "" : result.rerank.reason;
  };
  assert.equal(await twice({ content: " \n " }), MALFORMED);
  assert.equal(await twice({ status: 429 }), "the gateway is rate limited (HTTP 429)");
  assert.equal(await twice({ status: 503 }), "the gateway answered HTTP 503");
});

test("402, 401, 400 and timeouts are not retried; 402 and 429 have reasons of their own", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const once = async (reply: ChatReply, extra: Partial<Host> = {}) => {
    const host = chatHost(
      dir,
      chatFetch(() => reply),
      {},
      extra,
    );
    const result = await passages(store, host);
    assert.equal(host.fetches.length, 1);
    return result.rerank.applied ? "" : result.rerank.reason;
  };
  assert.equal(await once({ status: 402 }), "the gateway reports insufficient balance (HTTP 402)");
  assert.equal(await once({ status: 401 }), "the gateway rejected the key (HTTP 401)");
  assert.equal(await once({ status: 400 }), "the gateway answered HTTP 400");
  assert.equal(await once({ status: 422 }), "the gateway answered HTTP 422");
  assert.equal(
    await once("hang", { rerankTimeouts: { callMs: 30, totalMs: 5_000 } }),
    "the judge model did not answer within 30 ms",
  );
  assert.equal(await once("hang", { rerankTimeouts: { callMs: 5_000, totalMs: 30 } }), "timed out after 30 ms");
});

test("a retry is skipped when less than four seconds of the shared deadline are left", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 2);
  const host = chatHost(
    dir,
    chatFetch(() => ({ status: 429 })),
    {},
    { rerankTimeouts: { callMs: 1_000, totalMs: 3_999 } },
  );
  const result = await passages(store, host);
  assert.equal(host.fetches.length, 1);
  assert.deepEqual(result.rerank, { applied: false, reason: "the gateway is rate limited (HTTP 429)" });
});

test("document mode orders documents by the chat scores and is unsure on best none", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  const sure = await librarySearch(
    store,
    chatHost(
      dir,
      chatFetch((view) => ({ content: answerBy(view, marker(2), 1, { [marker(2)]: 90, [marker(0)]: 20 }) })),
    ),
    { group: "document" },
  );
  assert.ok("documents" in sure);
  assert.equal(sure.confident, undefined);
  assert.deepEqual(
    sure.documents.map((doc) => [markerIn(doc.source), doc.relevance]),
    [
      [marker(2), 0.9],
      [marker(0), 0.2],
      [marker(1), 0],
    ],
  );
  const unsure = await librarySearch(
    store,
    chatHost(
      dir,
      chatFetch((view) => ({ content: answerBy(view, "none", 90, { [marker(2)]: 60 }) })),
    ),
    { group: "document" },
  );
  assert.ok("documents" in unsure);
  assert.equal(unsure.confident, false);
});

test("doctor's probe sends the same system prompt and reports the chat format and cached tokens", async (t) => {
  const { dir } = setupSearch(t);
  const views: ChatView[] = [];
  const host = chatHost(
    dir,
    chatFetch((view) => {
      views.push(view);
      return { content: JSON.stringify({ best: view.tags[0], none: 0, scores: { [view.tags[0] ?? ""]: 95 } }) };
    }),
  );
  assert.deepEqual(await probeRerank(host), {
    state: "ok",
    ms: 0,
    format: "chat",
    cachedTokens: 1088,
    url: CHAT_URL,
    model: "deepseek-flash",
  });
  assert.equal(views[0]?.body.messages[0]?.content, CHAT_SYSTEM);
  assert.equal(views[0]?.body.reasoning_effort, "high");
  assert.equal(views[0]?.tags.length, 1);
  const failed = await probeRerank(
    chatHost(
      dir,
      chatFetch(() => ({ status: 402 })),
    ),
  );
  assert.deepEqual(failed, {
    state: "failed",
    reason: "the gateway reports insufficient balance (HTTP 402)",
    url: CHAT_URL,
    model: "deepseek-flash",
  });
  const refused = await probeRerank(
    chatHost(
      dir,
      chatFetch(() => "hang"),
      { AGENT_WHISKER_RERANK_URL: `${CHAT_URL}#choice` },
    ),
  );
  assert.equal(refused.state, "failed");
});

// ---------------------------------------------------------------------------
// The choice final's none verdict (a judge gateway)
// ---------------------------------------------------------------------------

test("a none verdict keeps every passing passage under the threshold, not only the eight finalists", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 20);
  for (const none of [0.5, 0.79, 0.9]) {
    const host = fakeHost({
      homeDir: dir,
      env: TEST_RERANK_ENV,
      fetch: async (_url, { body }) => {
        const batch = JSON.parse(body) as {
          state: { passages: Record<string, unknown> };
          questions: { best?: unknown };
        };
        const keys = Object.keys(batch.state.passages);
        if (batch.questions.best) {
          const rest = (1 - none) / keys.length;
          return Response.json({
            answers: {
              best: { choice: "none", probabilities: { ...Object.fromEntries(keys.map((key) => [key, rest])), none } },
            },
          });
        }
        return Response.json({ answers: Object.fromEntries(keys.map((key) => [key, { noul: 0.97 }])) });
      },
    });
    const result = await passages(store, host, { limit: 20 });
    assert.equal(result.confident, false, `none ${none}: no passage outside the finals leapfrogs them`);
    assert.deepEqual(result.hits, []);
    for (const item of result.more ?? []) assert.ok((item.relevance ?? 1) < 0.5, `${item.relevance}`);
  }
});

test("a final none at threshold 0 leaves two or more gateway passages unsure, never confident", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 3);
  let finals = 0;
  const host = fakeHost({
    homeDir: dir,
    env: { ...TEST_RERANK_ENV, AGENT_WHISKER_RERANK_THRESHOLD: "0" },
    fetch: async (_url, { body }) => {
      const batch = JSON.parse(body) as {
        state: { passages: Record<string, unknown> };
        questions: { best?: unknown };
      };
      const keys = Object.keys(batch.state.passages);
      if (batch.questions.best) {
        finals++;
        const rest = 0.1 / keys.length;
        return Response.json({
          answers: {
            best: {
              choice: "none",
              probabilities: { ...Object.fromEntries(keys.map((key) => [key, rest])), none: 0.9 },
            },
          },
        });
      }
      return Response.json({ answers: Object.fromEntries(keys.map((key) => [key, { noul: 0.9 }])) });
    },
  });
  const result = await passages(store, host);
  assert.equal(finals, 1, "the final ran over the passing passages");
  assert.equal(result.rerank.applied, true);
  assert.equal(result.confident, false);
  assert.deepEqual(result.hits, []);
  assert.equal(result.more?.length, 3);
  for (const item of result.more ?? []) assert.ok((item.relevance ?? 0) < 0, `${item.relevance}`);
});

test("a #choice final none rejects all ten passages advancing from two slices, not only its eight finalists", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestLamps(store, dir, 20);
  for (const threshold of ["0.5", "0"]) {
    const sent: number[] = [];
    const host = fakeHost({
      homeDir: dir,
      env: {
        ...TEST_RERANK_ENV,
        AGENT_WHISKER_RERANK_URL: `${TEST_RERANK_ENV.AGENT_WHISKER_RERANK_URL}#choice`,
        AGENT_WHISKER_RERANK_THRESHOLD: threshold,
      },
      fetch: async (_url, { body }) => {
        const batch = JSON.parse(body) as { state: { passages: Record<string, unknown> } };
        const keys = Object.keys(batch.state.passages);
        sent.push(keys.length);
        // A slice of ten advances its first five (each at 0.15); the final of eight answers none with certainty.
        const probabilities =
          keys.length === 8
            ? { ...Object.fromEntries(keys.map((key) => [key, 0])), none: 1 }
            : { ...Object.fromEntries(keys.map((key, i) => [key, i < 5 ? 0.15 : 0])), none: 0.25 };
        return Response.json({
          answers: { best: { choice: keys.length === 8 ? "none" : keys[0], probabilities } },
        });
      },
    });
    const result = await passages(store, host, { limit: 20 });
    assert.deepEqual(sent, [10, 10, 8], `threshold ${threshold}: two slices of ten, a final of eight`);
    assert.equal(result.rerank.applied, true);
    assert.equal(result.confident, false, `threshold ${threshold}: the two non-finalists do not leapfrog`);
    assert.deepEqual(result.hits, []);
    for (const item of result.more ?? []) {
      assert.ok((item.relevance ?? 1) < Number(threshold), `threshold ${threshold}: ${item.relevance}`);
    }
  }
});

// ---------------------------------------------------------------------------
// The question a call without one is judged by
// ---------------------------------------------------------------------------

test("fallbackQuestion prefers a later natural-language query to an ASCII keyword bag", () => {
  assert.equal(fallbackQuestion(["lantern wick", "灯芯怎么修剪"]), "灯芯怎么修剪");
  assert.equal(fallbackQuestion(["lantern wick", "how do I trim a wick?"]), "how do I trim a wick?");
  assert.equal(fallbackQuestion(["  ", "lantern wick"]), "lantern wick");
  assert.equal(fallbackQuestion(["灯芯", "lantern wick?"]), "灯芯");
  assert.equal(fallbackQuestion(["lantern", "wick"]), "lantern");
  assert.equal(fallbackQuestion(["Laterne Docht", "lantern wick"]), "Laterne Docht");
  assert.equal(fallbackQuestion(["Mèche", "灯芯"]), "Mèche");
  assert.equal(fallbackQuestion([" ", ""]), "");
});
