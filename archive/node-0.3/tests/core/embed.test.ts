// Tests the semantic stage's endpoint (core/src/embed.ts) against a fake one: which settings switch it on and which
// refuse, one request and every way its answer can be wrong, the vector of a search's queries, and doctor's probe.
// Nothing reaches the network: every request goes to a fake fetch (tests/helpers/fake-embed.ts), and the endpoint that
// is down, slow or nonsensical is simulated there.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { CHUNK_MAX_BYTES } from "../../packages/core/src/chunk.ts";
import {
  DEFAULT_PASSAGE_TEMPLATE,
  DEFAULT_QUERY_TEMPLATE,
  EMBED_ENV,
  EMBED_MAX_INPUTS,
  embedSettings,
  embedTexts,
  prepareSemantic,
  probeEmbed,
} from "../../packages/core/src/embed.ts";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { KERNEL_MAX_DIMS } from "../../packages/core/src/vector-kernel.ts";
import { embedFetch, embedOn, embedRequests, FAKE_DIMS, fakeVector, TEST_EMBED_ENV } from "./../helpers/fake-embed.ts";
import { type FakeHost, fakeHost } from "../helpers/fake-host.ts";
import { tempDir } from "./store-helpers.ts";

const TARGET = { url: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_URL, model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL };

/** A fake host with the stage configured, and optionally another fetch, environment or deadline. */
function hostOf(
  t: TestContext,
  options: { fetch?: HostFetch; env?: Record<string, string>; queryMs?: number } = {},
): FakeHost {
  const host = fakeHost({
    homeDir: tempDir(t),
    env: options.env ?? TEST_EMBED_ENV,
    fetch: options.fetch ?? embedFetch(),
  });
  return options.queryMs === undefined ? host : { ...host, embedTimeouts: { queryMs: options.queryMs } };
}

const norm = (vector: ArrayLike<number>): number => Math.sqrt(Array.from(vector).reduce((sum, x) => sum + x * x, 0));

test("the stage is on only when the URL and the model are both set, and refuses what it cannot send safely", () => {
  assert.deepEqual(embedSettings({}), { state: "not-configured" });
  assert.deepEqual(embedSettings({ [EMBED_ENV.url]: "  ", [EMBED_ENV.model]: "" }), { state: "not-configured" });
  assert.deepEqual(embedSettings({ [EMBED_ENV.local]: "on" }), { state: "not-configured" });
  assert.match(
    JSON.stringify(embedSettings({ [EMBED_ENV.url]: "http://127.0.0.1:1/v1/embeddings" })),
    /AGENT_WHISKER_EMBED_MODEL is not set/,
  );
  assert.match(JSON.stringify(embedSettings({ [EMBED_ENV.model]: "m" })), /AGENT_WHISKER_EMBED_URL is not set/);
  assert.match(
    JSON.stringify(embedSettings({ [EMBED_ENV.url]: "ftp://h/x", [EMBED_ENV.model]: "m" })),
    /http or https/,
  );
  assert.match(JSON.stringify(embedSettings({ [EMBED_ENV.url]: "no url", [EMBED_ENV.model]: "m" })), /http or https/);
  assert.match(
    JSON.stringify(embedSettings({ [EMBED_ENV.url]: "http://h/x", [EMBED_ENV.model]: `a${String.fromCharCode(7)}b` })),
    /no control character/,
  );
  assert.deepEqual(embedSettings({ [EMBED_ENV.url]: " https://embed.test/v1/embeddings ", [EMBED_ENV.model]: " m " }), {
    state: "on",
    url: "https://embed.test/v1/embeddings",
    model: "m",
    maxTier: "open",
    queryTemplate: DEFAULT_QUERY_TEMPLATE,
    passageTemplate: DEFAULT_PASSAGE_TEMPLATE,
  });
});

test("personal text goes only with the local switch on and a loopback address; the switch is on or off, never other", () => {
  const url = "http://127.0.0.1:8080/v1/embeddings";
  for (const word of ["1", "true", "YES", " On "]) {
    assert.deepEqual(embedSettings({ [EMBED_ENV.url]: url, [EMBED_ENV.model]: "m", [EMBED_ENV.local]: word }), {
      state: "on",
      url,
      model: "m",
      maxTier: "personal",
      queryTemplate: DEFAULT_QUERY_TEMPLATE,
      passageTemplate: DEFAULT_PASSAGE_TEMPLATE,
    });
  }
  for (const word of ["", "0", "false", "no", "off"]) {
    assert.equal(
      (embedSettings({ [EMBED_ENV.url]: url, [EMBED_ENV.model]: "m", [EMBED_ENV.local]: word }) as { maxTier?: string })
        .maxTier,
      "open",
    );
  }
  const maybe = embedSettings({ [EMBED_ENV.url]: url, [EMBED_ENV.model]: "m", [EMBED_ENV.local]: "maybe" });
  assert.match(JSON.stringify(maybe), /neither on .* nor off/);
  const cloud = embedSettings({
    [EMBED_ENV.url]: "https://user:hunter2@embed.test/v1/embeddings?key=sekrit",
    [EMBED_ENV.model]: "m",
    [EMBED_ENV.local]: "on",
  });
  assert.equal(cloud.state, "refused");
  const text = JSON.stringify(cloud);
  assert.match(text, /not one/);
  assert.match(text, /https:\/\/embed\.test\/v1\/embeddings/);
  assert.doesNotMatch(text, /hunter2|sekrit/);
});

test("one request sends the model and the texts and no key, and returns normalized vectors in the texts' order", async (t) => {
  const host = hostOf(t);
  const answer = await embedTexts(host, TARGET, ["red wagon", "blue wagon", "red"], 1000);
  assert.ok(answer.ok);
  assert.equal(answer.dims, FAKE_DIMS);
  assert.equal(answer.vectors.length, 3);
  for (const [i, vector] of answer.vectors.entries()) {
    assert.ok(Math.abs(norm(vector) - 1) < 1e-6, `vector ${i} is normalized`);
  }
  const raw = ["red wagon", "blue wagon", "red"].map((text) => fakeVector(text));
  for (const [i, vector] of answer.vectors.entries()) {
    const length = norm(raw[i] ?? []);
    for (let j = 0; j < FAKE_DIMS; j++) assert.ok(Math.abs((vector[j] ?? 0) - (raw[i]?.[j] ?? 0) / length) < 1e-6);
  }
  assert.deepEqual(embedRequests(host), [{ model: TARGET.model, input: ["red wagon", "blue wagon", "red"] }]);
  assert.equal(host.fetches[0]?.url, TARGET.url);
  assert.deepEqual(host.fetches[0]?.headers, { "Content-Type": "application/json" });
});

test("an answer in another order is put back by its indexes", async () => {
  const swapped: HostFetch = async (url, init) => {
    const body = (await new Response((await embedFetch()(url, init)).body).json()) as { data: { index: number }[] };
    body.data.reverse();
    return Response.json(body);
  };
  const answer = await embedTexts({ fetch: swapped }, TARGET, ["alpha", "beta"], 1000);
  assert.ok(answer.ok);
  const alpha = fakeVector("alpha");
  const length = norm(alpha);
  for (let j = 0; j < FAKE_DIMS; j++)
    assert.ok(Math.abs((answer.vectors[0]?.[j] ?? 0) - (alpha[j] ?? 0) / length) < 1e-6);
});

test("an endpoint that is down, slow or answers HTTP errors fails the request with a reason, the status it answered, and never throws", async () => {
  const failures: [string, HostFetch, RegExp, number | undefined][] = [
    ["down", embedFetch({ reply: () => "refuse" }), /unreachable \(ECONNREFUSED\)/, undefined],
    ["500", embedFetch({ reply: () => ({ status: 500 }) }), /answered HTTP 500/, 500],
    ["503", embedFetch({ reply: () => ({ status: 503 }) }), /answered HTTP 503/, 503],
    [
      "401",
      embedFetch({ reply: () => ({ status: 401 }) }),
      /wants a key \(HTTP 401\), which the semantic stage does not send/,
      401,
    ],
    ["404", embedFetch({ reply: () => ({ status: 404 }) }), /no such model or path \(HTTP 404\)/, 404],
    ["429", embedFetch({ reply: () => ({ status: 429 }) }), /answered HTTP 429/, 429],
    ["redirect", embedFetch({ reply: () => ({ status: 302 }) }), /redirect \(HTTP 302\).*AGENT_WHISKER_EMBED_URL/, 302],
    ["400", embedFetch({ reply: () => ({ status: 400 }) }), /answered HTTP 400/, 400],
    ["413", embedFetch({ reply: () => ({ status: 413 }) }), /answered HTTP 413/, 413],
    ["422", embedFetch({ reply: () => ({ status: 422 }) }), /answered HTTP 422/, 422],
    ["slow", embedFetch({ reply: () => "hang" }), /did not answer within 25 ms/, undefined],
  ];
  for (const [what, fetch, reason, status] of failures) {
    const answer = await embedTexts({ fetch }, TARGET, ["x"], 25);
    assert.ok(!answer.ok, what);
    assert.match(answer.reason, reason, what);
    assert.equal(answer.status, status, what);
  }
});

test("an answer that is not one usable vector for each text is refused as malformed, whatever is wrong with it", async () => {
  const body = (data: unknown): HostFetch => embedFetch({ reply: () => ({ status: 200, body: JSON.stringify(data) }) });
  const row = (index: number, embedding: unknown) => ({ index, embedding });
  const ok = Array.from({ length: 16 }, (_, j) => j + 1);
  const cases: [string, HostFetch][] = [
    ["not embeddings", embedFetch({ reply: () => "nonsense" })],
    ["not JSON", embedFetch({ reply: () => ({ status: 200, body: "<html>" }) })],
    ["no data", body({})],
    ["too few", body({ data: [row(0, ok)] })],
    ["too many", body({ data: [row(0, ok), row(1, ok), row(2, ok)] })],
    ["repeated index", body({ data: [row(0, ok), row(0, ok)] })],
    ["index out of range", body({ data: [row(0, ok), row(2, ok)] })],
    ["no index", body({ data: [{ embedding: ok }, { embedding: ok }] })],
    ["fractional index", body({ data: [row(0, ok), row(0.5, ok)] })],
    ["lengths differ", body({ data: [row(0, ok), row(1, ok.slice(1))] })],
    ["empty vector", body({ data: [row(0, []), row(1, [])] })],
    ["a string", body({ data: [row(0, ok), row(1, ok.map(String))] })],
    ["a null", body({ data: [row(0, ok), row(1, [null, ...ok.slice(1)])] })],
    [
      "all zeros",
      body({
        data: [
          row(0, ok),
          row(
            1,
            ok.map(() => 0),
          ),
        ],
      }),
    ],
    [
      "too long",
      body({ data: [row(0, Array(KERNEL_MAX_DIMS + 1).fill(1)), row(1, Array(KERNEL_MAX_DIMS + 1).fill(1))] }),
    ],
    [
      "infinite",
      embedFetch({
        reply: () => ({
          status: 200,
          body: `{"data":[{"index":0,"embedding":[1e999,1]},{"index":1,"embedding":[1,1]}]}`,
        }),
      }),
    ],
  ];
  for (const [what, fetch] of cases) {
    const answer = await embedTexts({ fetch }, TARGET, ["a", "b"], 1000);
    assert.ok(!answer.ok, what);
    assert.match(answer.reason, /was not one usable vector for each text/, what);
    assert.equal(answer.status, undefined, what);
  }
  const longest = await embedTexts(
    { fetch: body({ data: [row(0, Array(KERNEL_MAX_DIMS).fill(1))] }) },
    TARGET,
    ["a"],
    1000,
  );
  assert.ok(longest.ok && longest.dims === KERNEL_MAX_DIMS);
});

test("an answer body past the bound is refused unread, and a stop signal ends a request at once", async () => {
  const huge: HostFetch = () => Promise.resolve(new Response("x".repeat(8 * 1024 * 1024 + 1), { status: 200 }));
  const large = await embedTexts({ fetch: huge }, TARGET, ["a"], 1000);
  assert.ok(!large.ok);
  assert.match(large.reason, /answer was longer than 8388608 bytes/);

  const controller = new AbortController();
  const pending = embedTexts({ fetch: embedFetch({ reply: () => "hang" }) }, TARGET, ["a"], 60_000, controller.signal);
  controller.abort();
  const stopped = await pending;
  assert.deepEqual(stopped, { ok: false, reason: "stopped" });
  assert.deepEqual(await embedTexts({ fetch: embedFetch() }, TARGET, ["a"], 1000, controller.signal), stopped);
});

test("a request of no texts or of too many is a caller's mistake", async () => {
  await assert.rejects(embedTexts({ fetch: embedFetch() }, TARGET, [], 1000), RangeError);
  const many = Array.from({ length: EMBED_MAX_INPUTS + 1 }, (_, i) => `t${i}`);
  await assert.rejects(embedTexts({ fetch: embedFetch() }, TARGET, many, 1000), RangeError);
  const full = await embedTexts({ fetch: embedFetch() }, TARGET, many.slice(0, EMBED_MAX_INPUTS), 1000);
  assert.ok(full.ok && full.vectors.length === EMBED_MAX_INPUTS);
});

test("a search's vector is the normalized mean of its queries and question in one request, and nothing when the stage is off", async (t) => {
  const host = hostOf(t);
  const found = await prepareSemantic(host, {
    queries: ["alpha beta", "  gamma ", "alpha beta", ""],
    question: "delta",
  });
  assert.ok(found !== undefined && "vector" in found);
  assert.equal(found.model, TARGET.model);
  assert.deepEqual(embedRequests(host), [{ model: TARGET.model, input: ["alpha beta", "gamma", "delta"] }]);
  const parts = ["alpha beta", "gamma", "delta"].map((text) => {
    const raw = fakeVector(text);
    return raw.map((x) => x / norm(raw));
  });
  const mean = Array.from({ length: FAKE_DIMS }, (_, j) => parts.reduce((sum, part) => sum + (part[j] ?? 0), 0));
  assert.ok(Math.abs(norm(found.vector) - 1) < 1e-6);
  for (let j = 0; j < FAKE_DIMS; j++) assert.ok(Math.abs((found.vector[j] ?? 0) - (mean[j] ?? 0) / norm(mean)) < 1e-6);

  const quiet = hostOf(t, { env: {} });
  assert.equal(await prepareSemantic(quiet, { queries: ["alpha"] }), undefined);
  assert.equal(await prepareSemantic(host, { queries: ["alpha"], semantic: false }), undefined);
  assert.equal(quiet.fetches.length + host.fetches.length, 1, "nothing is sent when the stage is off or unconfigured");
});

test("quoted phrases stay lexical and only unquoted topics enter a mixed query vector", async (t) => {
  const host = hostOf(t);
  assert.equal(
    await prepareSemantic(host, { queries: ['"audit risk"', "“数据分析”", ""], question: "notes" }),
    undefined,
  );
  assert.equal(host.fetches.length, 0);
  await prepareSemantic(host, { queries: ['"audit risk"', "procurement"] });
  assert.deepEqual(embedRequests(host), [{ model: TARGET.model, input: ["procurement"] }]);
});

test("a configured stage that cannot answer gives the reason, which the search reports, instead of a vector", async (t) => {
  const refused = hostOf(t, {
    env: { ...TEST_EMBED_ENV, [EMBED_ENV.local]: "on", [EMBED_ENV.url]: "https://embed.test/v1" },
  });
  const skipped = await prepareSemantic(refused, { queries: ["alpha"] });
  assert.ok(skipped !== undefined && "skipped" in skipped);
  assert.match(skipped.skipped, /loopback address/);
  assert.equal(refused.fetches.length, 0);

  const blank = hostOf(t);
  assert.deepEqual(await prepareSemantic(blank, { queries: ["   ", ""] }), {
    skipped: "there is no query text to embed",
  });
  assert.equal(blank.fetches.length, 0);

  const down = hostOf(t, { fetch: embedFetch({ reply: () => "refuse" }) });
  const unreachable = await prepareSemantic(down, { queries: ["alpha"] });
  assert.ok(unreachable !== undefined && "skipped" in unreachable);
  assert.match(unreachable.skipped, /unreachable \(ECONNREFUSED\)/);

  const slow = hostOf(t, { fetch: embedFetch({ reply: () => "hang" }), queryMs: 20 });
  assert.deepEqual(await prepareSemantic(slow, { queries: ["alpha"] }), {
    skipped: "the embedding endpoint did not answer within 20 ms",
  });

  const nonsense = hostOf(t, { fetch: embedFetch({ reply: () => "nonsense" }) });
  const garbled = await prepareSemantic(nonsense, { queries: ["alpha"] });
  assert.ok(garbled !== undefined && "skipped" in garbled);
  assert.match(garbled.skipped, /not one usable vector/);

  const cancel = hostOf(t, {
    fetch: embedFetch({ reply: () => ({ vectors: (texts) => texts.map((_, i) => (i === 0 ? [1, 0] : [-1, 0])) }) }),
  });
  assert.deepEqual(await prepareSemantic(cancel, { queries: ["alpha", "beta"] }), {
    skipped: "the vectors of the query texts cancel out",
  });
});

test("texts that cannot be a query are left out: not well formed, or longer than a question may be", async (t) => {
  const host = hostOf(t);
  const found = await prepareSemantic(host, { queries: ["ok\ud800", "z".repeat(4097), "fine"] });
  assert.ok(found !== undefined && "vector" in found);
  assert.deepEqual(embedRequests(host), [{ model: TARGET.model, input: ["fine"] }]);
});

test("doctor's probe embeds one short text and says how it went, naming the address without credentials", async (t) => {
  let clock = 1000;
  const url = "https://user:pw@embed.test/v1/embeddings?key=k";
  const onHost = hostOf(t, { env: { [EMBED_ENV.url]: url, [EMBED_ENV.model]: "m" } });
  const ok = await probeEmbed({ ...onHost, now: () => (clock += 7) }, embedOn(onHost));
  assert.deepEqual(ok, { state: "ok", ms: 7, dims: FAKE_DIMS, url: "https://embed.test/v1/embeddings", model: "m" });
  assert.equal(embedRequests(onHost).length, 2, "a short text, then a chunk-sized one");

  const downHost = hostOf(t, {
    env: { [EMBED_ENV.url]: url, [EMBED_ENV.model]: "m" },
    fetch: embedFetch({ reply: () => "refuse" }),
  });
  const failed = await probeEmbed(downHost, embedOn(downHost));
  assert.equal(failed.state, "failed");
  assert.ok("reason" in failed && /unreachable/.test(failed.reason));
  assert.doesNotMatch(JSON.stringify(failed), /pw|key=k/);
});

test("the probe's second text is as long as a chunk may be, through the passage template, and a status other than 200 to it is carried, not a failure", async (t) => {
  const env = { [EMBED_ENV.url]: TARGET.url, [EMBED_ENV.model]: TARGET.model };
  const fine = hostOf(t, { env: { ...env, [EMBED_ENV.passageTemplate]: "passage: {title} | {text}" } });
  assert.equal((await probeEmbed(fine, embedOn(fine))).state, "ok");
  const [, chunk] = embedRequests(fine);
  const text = chunk?.input[0] ?? "";
  assert.ok(text.startsWith("passage: agent-whisker | "), text.slice(0, 40));
  const body = text.slice("passage: agent-whisker | ".length);
  assert.ok(Buffer.byteLength(body) <= CHUNK_MAX_BYTES && Buffer.byteLength(body) > CHUNK_MAX_BYTES - 4);
  assert.match(body, /^\p{Script=Han}/u);

  for (const [status, reason] of [
    [500, "the embedding endpoint answered HTTP 500"],
    [413, "the embedding endpoint answered HTTP 413"],
  ] as const) {
    const small = hostOf(t, {
      env,
      fetch: embedFetch({
        reply: (request) => (Buffer.byteLength(request.input[0] ?? "") > 1000 ? { status } : "vectors"),
      }),
    });
    const probe = await probeEmbed(small, embedOn(small));
    assert.deepEqual(
      probe.state === "ok" && [probe.state, probe.chunkRefused],
      ["ok", reason],
      `${status}: still ok, with the reason`,
    );
  }
  const slow = hostOf(t, {
    env,
    fetch: embedFetch({ reply: (request) => (Buffer.byteLength(request.input[0] ?? "") > 1000 ? "hang" : "vectors") }),
  });
  const probe = await probeEmbed({ ...slow, embedTimeouts: { queryMs: 20 } }, embedOn(slow));
  assert.deepEqual([probe.state, "chunkRefused" in probe], ["ok", false], "a slow answer is no refusal");
});
