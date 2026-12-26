import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { agentsSetting, EMBED_ENV, initStore } from "../../packages/core/src/index.ts";
import { syncVectors } from "../../packages/core/src/vector-sync.ts";
import { createMcpServer } from "../../packages/mcp/src/server.ts";
import { dirAt, fileAt, tempRoot } from "../cli/cli-helpers.ts";
import { ingestScoped } from "../core/search-helpers.ts";
import {
  CONCEPTS,
  embedAll,
  embedHost,
  NOTES,
  notes,
  vectorMeta,
  vectorRows,
  vectorsPath,
} from "../core/vector-helpers.ts";
import {
  assertNoHandleHeld,
  type EmbedReply,
  type EmbedRequest,
  embedFetch,
  embedOn,
  embedRequests,
  TEST_EMBED_ENV,
} from "../helpers/fake-embed.ts";
import { rankFetch, TEST_RANK_ENV } from "../helpers/fake-gateway.ts";
import { type FakeHost, type FakeHostOptions, fakeHost } from "../helpers/fake-host.ts";
import { startServer, type ToolOutcome, withStore } from "./mcp-helpers.ts";

type Passages = {
  confident?: false;
  rerank: { applied: boolean };
  semantic?: { applied: boolean; candidates?: number; reason?: string };
  usage?: string[];
  note?: string;
  whisker?: string;
  hits: { doc: string; chunk: number; matched_queries?: number[]; text?: string; text_truncated?: boolean }[];
  docs: Record<string, { title: string; source: string }>;
};

type Documents = {
  semantic?: { applied: boolean; candidates?: number; reason?: string };
  documents: { doc: string; title: string; matched_queries: number[]; excerpt: string; titleMatch?: true }[];
};

/**
 * A user library of the four notes of the semantic tests, indexed, with their vectors made (embedded: false leaves them
 * out), and the host of a connection from outside every project. The fake endpoint knows the concept groups, so the
 * Chinese word for a note's subject is near that note and shares no word with it.
 */
async function semanticLibrary(t: TestContext, options: { embedded?: boolean } = {}) {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "mcp-test" });
  const elsewhere = dirAt(root, "work", "elsewhere");
  const ingest = (name: string, text: string): string =>
    withStore(home, (store) => {
      const path = fileAt(join(homeDir, "notes", `${name}.md`), text);
      const { docId } = store.ingestFile(
        { path, scope: "user", tier: "open", docKind: "note", actor: "human", entry: "test" },
        { homeDir },
      );
      store.syncIndex();
      return docId;
    });
  const docs = Object.fromEntries(Object.entries(NOTES).map(([name, text]) => [name, ingest(name, text)]));
  const host = (extra: Partial<FakeHostOptions> = {}): FakeHost =>
    fakeHost({
      homeDir,
      cwd: elsewhere,
      env: TEST_EMBED_ENV,
      fetch: embedFetch({ concepts: CONCEPTS }),
      ...extra,
    });
  if (options.embedded !== false) {
    const synced = host();
    const done = await syncVectors(synced, embedOn(synced), (step) => withStore(home, step));
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(vectorRows(home).length, 4);
  }
  return { homeDir, home, docs, ingest, host };
}

function answer<T>(outcome: ToolOutcome): T {
  assert.equal(outcome.isError, false, outcome.text);
  return outcome.value as T;
}

test("a library_search with the stage on says it applied, and finds by meaning a note that shares no word with the query", async (t) => {
  const lib = await semanticLibrary(t);
  const lexical = startServer(t, lib.host({ env: {} }));
  await lexical.initialize();
  const none = answer<Passages>(await lexical.call("library_search", { queries: ["单车", "自行车"] }));
  assert.deepEqual(none.hits, [], "no word of either query is in a note: the lexical lists find nothing");
  assert.equal("semantic" in none, false);

  const host = lib.host();
  const server = startServer(t, host);
  await server.initialize();
  const found = answer<Passages>(await server.call("library_search", { queries: ["单车", "自行车"] }));
  assert.deepEqual(found.semantic, { applied: true, candidates: 4 });
  assert.equal(found.hits[0]?.doc, lib.docs.bicycle, "the bicycle note is the nearest");
  assert.equal(found.hits.length, 4);
  for (const hit of found.hits) {
    assert.deepEqual(hit.matched_queries, [], "a hit only the vectors found matched no query's words");
    assert.equal(typeof hit.text, "string");
    assert.ok((hit.text ?? "").length > 0, `the hit of ${hit.doc} has its text`);
    assert.ok("semantic_only" in hit && hit.semantic_only === true);
    assert.deepEqual(
      Object.keys(hit).filter(
        (key) =>
          ![
            "doc",
            "chunk",
            "section",
            "headings",
            "start",
            "end",
            "score",
            "matched_queries",
            "semantic_only",
            "text",
          ].includes(key),
      ),
      [],
      `the hit keeps the shape it always had: ${Object.keys(hit).join(", ")}`,
    );
  }
  assert.match(found.hits[0]?.text ?? "", /bicycle chain/);
  assert.deepEqual(embedRequests(host), [{ model: "test/embed", input: ["单车", "自行车"] }]);
});

test("the vectors fuse with the words: a hit both found names its query, and the question is embedded in the same request", async (t) => {
  const lib = await semanticLibrary(t);
  const host = lib.host();
  const server = startServer(t, host);
  await server.initialize();
  const found = answer<Passages>(
    await server.call("library_search", {
      queries: ["bicycle chain", "单车"],
      question: "How do I look after a 单车?",
    }),
  );
  assert.equal(found.semantic?.applied, true);
  const bicycle = found.hits.find((hit) => hit.doc === lib.docs.bicycle);
  assert.ok(bicycle && !("semantic_only" in bicycle));
  assert.deepEqual(bicycle?.matched_queries, [0], "the words of the first query are in the bicycle note");
  assert.equal(found.hits[0]?.doc, lib.docs.bicycle);
  const others = found.hits.filter((hit) => hit.doc !== lib.docs.bicycle);
  assert.ok(others.length > 0 && others.every((hit) => hit.matched_queries?.length === 0));
  assert.deepEqual(embedRequests(host), [
    { model: "test/embed", input: ["bicycle chain", "单车", "How do I look after a 单车?"] },
  ]);

  const stoodIn = answer<Passages>(await server.call("library_search", { question: "单车" }));
  assert.equal(stoodIn.semantic?.applied, true);
  assert.deepEqual(
    embedRequests(host).at(-1),
    { model: "test/embed", input: ["单车"] },
    "one text, not the same one twice",
  );
});

test("a single-query answer keeps vector-only provenance on ranked hits, more and documents", async (t) => {
  const lib = await semanticLibrary(t);
  const embed = embedFetch({ concepts: CONCEPTS });
  const rank = rankFetch(({ documents }) => documents.map(() => 1));
  const host = lib.host({
    env: { ...TEST_EMBED_ENV, ...TEST_RANK_ENV },
    fetch: (url, init) => (url === TEST_EMBED_ENV.AGENT_WHISKER_EMBED_URL ? embed : rank)(url, init),
  });
  const server = startServer(t, host);
  await server.initialize();
  const search = (args: Record<string, unknown>) => server.call("library_search", { query: "bicycle", ...args });
  for (const invalid of [{ deep: 1 }, { rerank_pool: 0 }, { rerank_pool: 51 }, { folder: "/" }]) {
    assert.equal((await search(invalid)).isError, true);
  }
  assert.equal(host.fetches.length, 0);

  type Row = { doc: string; semantic_only?: true; matched_queries?: number[] };
  const { hits, more } = answer<{ hits: Row[]; more: Row[] }>(await search({ deep: true, rerank_pool: 4 }));
  assert.equal(more.length, 1);
  assert.ok([...hits, ...more].every((item) => !("matched_queries" in item)));
  const { documents } = answer<{ documents: Row[] }>(await search({ group: "document" }));
  for (const rows of [[...hits, ...more], documents]) {
    assert.equal(rows.length, 4);
    assert.equal(rows[0]?.doc, lib.docs.bicycle);
    for (const row of rows) {
      if (row.doc === lib.docs.bicycle) assert.ok(!("semantic_only" in row));
      else assert.equal(row.semantic_only, true);
    }
  }
  assert.equal(host.fetches.length, 4);
});

test("a document-mode answer gives a hit only the vectors found an excerpt from its start", async (t) => {
  const lib = await semanticLibrary(t);
  const server = startServer(t, lib.host());
  await server.initialize();
  const found = answer<Documents>(
    await server.call("library_search", { queries: ["单车", "自行车"], group: "document" }),
  );
  assert.deepEqual(found.semantic, { applied: true, candidates: 4 });
  const bicycle = found.documents.find((item) => item.doc === lib.docs.bicycle);
  assert.ok(bicycle !== undefined);
  assert.deepEqual(bicycle.matched_queries, []);
  assert.ok("semantic_only" in bicycle && bicycle.semantic_only === true);
  assert.ok(bicycle.excerpt.startsWith("# Bicycle care"), bicycle.excerpt);
  assert.equal("titleMatch" in bicycle, false);
  for (const item of found.documents) assert.ok(item.excerpt.length > 0, `${item.title} has an excerpt`);

  const cut = answer<Passages>(
    await server.call("library_search", { queries: ["单车", "自行车"], max_excerpt_bytes: 24, limit: 2 }),
  );
  const first = cut.hits[0];
  assert.equal(first?.doc, lib.docs.bicycle);
  assert.equal(first?.text_truncated, true);
  const text = first?.text ?? "";
  assert.ok(text.length > 0 && Buffer.byteLength(text) <= 24, text);
  assert.ok((NOTES.bicycle ?? "").startsWith(text), `${text} opens the note`);
});

test("the usage line and note identify vector-only leads for verification", async (t) => {
  const lib = await semanticLibrary(t);
  const server = startServer(t, lib.host(), { whisker: true });
  await server.initialize();
  const found = answer<Passages>(await server.call("library_search", { queries: ["单车", "自行车"] }));
  assert.equal(found.semantic?.applied, true);
  assert.equal(found.whisker, "Nice instinct, looking here first — the library turned up tracks.");
  assert.equal(found.confident, false);
  assert.match(found.note ?? "", /Only vector similarity matched/);
  assert.equal(found.usage?.length, 1);
  assert.match(found.usage?.[0] ?? "", /^queries \[0, 1\] matched few of their CJK words in these results; /);
});

test("no queries are embedded while the store is open, and none for a data directory that is not a store", async (t) => {
  const lib = await semanticLibrary(t);
  const inner = embedFetch({ concepts: CONCEPTS });
  let held = 0;
  const host = lib.host({
    fetch: (url, init) => {
      assertNoHandleHeld(lib.home);
      held++;
      return inner(url, init);
    },
  });
  const server = startServer(t, host);
  await server.initialize();
  assert.equal(answer<Passages>(await server.call("library_search", { queries: ["单车"] })).semantic?.applied, true);
  assert.equal(held, 1, "the one request was made, with the exclusive lock free");

  const empty = tempRoot(t);
  const missing = fakeHost({ homeDir: dirAt(empty, "home"), env: TEST_EMBED_ENV, fetch: embedFetch() });
  const nowhere = startServer(t, missing);
  await nowhere.initialize();
  const refused = await nowhere.call("library_search", { queries: ["单车"] });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /^NotAStore: /);
  assert.equal(missing.fetches.length, 0, "nothing was sent for a store that is not one");
});

test("with the stage not configured the answer has no semantic field and nothing is sent", async (t) => {
  const lib = await semanticLibrary(t);
  const quiet = lib.host({ env: {} });
  const server = startServer(t, quiet);
  await server.initialize();
  const plain = await server.call("library_search", { queries: ["bicycle"] });
  const found = answer<Passages>(plain);
  assert.equal("semantic" in found, false);
  assert.equal(found.hits[0]?.doc, lib.docs.bicycle);
  assert.equal(quiet.fetches.length, 0);

  const blank = lib.host({ env: { [EMBED_ENV.url]: "  ", [EMBED_ENV.model]: "" } });
  const spaced = startServer(t, blank);
  await spaced.initialize();
  assert.equal((await spaced.call("library_search", { queries: ["bicycle"] })).text, plain.text, "the same bytes");
  assert.equal(blank.fetches.length, 0);
});

test("an endpoint that is down, slow or nonsensical gives the lexical answer and says why the stage did not apply", async (t) => {
  const lib = await semanticLibrary(t);
  const lexical = startServer(t, lib.host({ env: {} }));
  await lexical.initialize();
  const expected = answer<Passages>(await lexical.call("library_search", { queries: ["bicycle", "单车"] }));
  assert.equal(expected.hits[0]?.doc, lib.docs.bicycle);

  const cases: [string, EmbedReply, RegExp][] = [
    ["down", "refuse", /^the embedding endpoint is unreachable \(ECONNREFUSED\)$/],
    ["slow", "hang", /^the embedding endpoint did not answer within 30 ms$/],
    ["nonsense", "nonsense", /^the embedding endpoint's answer was not one usable vector for each text$/],
    ["failing", { status: 500 }, /^the embedding endpoint answered HTTP 500$/],
  ];
  for (const [what, reply, reason] of cases) {
    const host = lib.host({ fetch: embedFetch({ reply: () => reply }) });
    host.embedTimeouts = { queryMs: 30 };
    const server = startServer(t, host);
    await server.initialize();
    const found = answer<Passages>(await server.call("library_search", { queries: ["bicycle", "单车"] }));
    assert.equal(found.semantic?.applied, false, what);
    assert.match(found.semantic?.reason ?? "", reason, what);
    assert.deepEqual(found.hits, expected.hits, `${what}: the hits are the lexical ones`);
    assert.equal(host.fetches.length, 1, `${what}: the request is not repeated`);
  }
});

test("a refused setting says what to change, with no credential of the address, and sends nothing", async (t) => {
  const lib = await semanticLibrary(t);
  const refusals: [Record<string, string>, RegExp][] = [
    [
      {
        ...TEST_EMBED_ENV,
        [EMBED_ENV.url]: "https://person:hunter2@embed.test/v1?key=hunter2",
        [EMBED_ENV.local]: "on",
      },
      /^AGENT_WHISKER_EMBED_LOCAL lets personal documents go only to a loopback address, and https:\/\/embed\.test\/v1 is not one$/,
    ],
    [{ [EMBED_ENV.url]: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_URL }, /^AGENT_WHISKER_EMBED_MODEL is not set; /],
    [
      { ...TEST_EMBED_ENV, [EMBED_ENV.url]: "ftp://person:hunter2@embed.test/v1" },
      /^AGENT_WHISKER_EMBED_URL is not an http or https address$/,
    ],
  ];
  for (const [env, reason] of refusals) {
    const host = lib.host({ env });
    const server = startServer(t, host);
    await server.initialize();
    const outcome = await server.call("library_search", { queries: ["bicycle"] });
    const found = answer<Passages>(outcome);
    assert.equal(found.semantic?.applied, false);
    assert.match(found.semantic?.reason ?? "", reason);
    assert.doesNotMatch(outcome.text, /hunter2|person[:@]/, "the answer holds no credential");
    assert.equal(host.fetches.length, 0);
    assert.equal(found.hits[0]?.doc, lib.docs.bicycle, "the words still find the note");
  }
});

test("the server only reads vectors: it never creates vectors.db, makes none for a new note, and keeps the rows it finds", async (t) => {
  const bare = await semanticLibrary(t, { embedded: false });
  const host = bare.host();
  const server = startServer(t, host);
  await server.initialize();
  const found = answer<Passages>(await server.call("library_search", { queries: ["bicycle", "单车"] }));
  assert.equal(found.semantic?.applied, false);
  assert.match(found.semantic?.reason ?? "", /\S/);
  assert.equal(found.hits[0]?.doc, bare.docs.bicycle, "the lexical lists still answer");
  assert.equal(existsSync(vectorsPath(bare.home)), false, "a search must not create vectors.db");
  assert.equal(host.fetches.length, 1, "only the query was embedded");

  const lib = await semanticLibrary(t);
  const before = vectorRows(lib.home);
  const meta = vectorMeta(lib.home);
  const later = lib.ingest("kettle", "# Kettle\n\nDescale the kettle with vinegar every month.\n");
  const reading = lib.host();
  const reader = startServer(t, reading);
  await reader.initialize();
  const lexicalHit = answer<Passages>(await reader.call("library_search", { queries: ["kettle", "单车"] }));
  assert.equal(lexicalHit.semantic?.applied, true);
  assert.ok(
    lexicalHit.hits.some((hit) => hit.doc === later),
    "the new note is found by its words",
  );
  assert.deepEqual(vectorRows(lib.home), before, "no vector was made for it");
  assert.deepEqual(vectorMeta(lib.home), meta);
  assert.deepEqual(
    embedRequests(reading).flatMap((request: EmbedRequest) => request.input),
    ["kettle", "单车"],
    "only the queries were sent",
  );
});

test("vectors of another model say so and are left alone", async (t) => {
  const lib = await semanticLibrary(t);
  const before = vectorRows(lib.home);
  const other = lib.host({ env: { ...TEST_EMBED_ENV, [EMBED_ENV.model]: "other/embed" } });
  const server = startServer(t, other);
  await server.initialize();
  const found = answer<Passages>(await server.call("library_search", { queries: ["bicycle"] }));
  assert.equal(found.semantic?.applied, false);
  assert.match(found.semantic?.reason ?? "", /other\/embed|model/);
  assert.deepEqual(vectorRows(lib.home), before);
});

test("MCP server: queries and questions core refuses never reach the embedding endpoint, and U+2028/U+2029 are escaped on the wire", async (t) => {
  const { dir, home, store } = notes(t);
  const separated = ingestScoped(store, dir, "separators", "# Separators\n\nalpha\u2028beta\u2029gamma\n");
  store.syncIndex();
  const embedded: string[][] = [];
  const host = fakeHost({
    homeDir: dir,
    env: {
      AGENT_WHISKER_HOME: home,
      AGENT_WHISKER_EMBED_URL: "http://127.0.0.1:18998/v1/embeddings",
      AGENT_WHISKER_EMBED_MODEL: "test-embed",
    },
    fetch: async (_url, { body }) => {
      const sent = (JSON.parse(body) as { input: string[] }).input;
      embedded.push(sent);
      return Response.json({ data: sent.map((_, index) => ({ index, embedding: [1, 0] })) });
    },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: string[] = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => replies.push(chunk));
  const server = createMcpServer({ host, input, output, agents: agentsSetting(undefined) });
  const send = (id: number, method: string, params: unknown) =>
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  // A query over 1024 bytes, and a question over core's 4096 bytes but within 8192: both refused by core.
  send(2, "tools/call", { name: "library_search", arguments: { queries: ["x".repeat(2100)] } });
  send(3, "tools/call", { name: "library_search", arguments: { queries: ["lantern"], question: "q".repeat(5000) } });
  send(4, "tools/call", { name: "library_read", arguments: { doc: separated.docId } });
  send(5, "tools/call", {
    name: "library_search",
    arguments: { queries: ["lantern"], question: "Which note is about the lantern?", rerank: false },
  });
  input.end();
  await server.done;

  const wire = replies.join("");
  type Reply = { id?: number; result?: { isError?: boolean; content?: { text: string }[] } };
  const answers = new Map(
    wire
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Reply)
      .map((reply) => [reply.id, reply.result] as const),
  );
  const textOf = (id: number): string => answers.get(id)?.content?.[0]?.text ?? "";
  assert.equal(answers.get(2)?.isError, true);
  assert.match(textOf(2), /^InvalidArgument: /u);
  assert.equal(answers.get(3)?.isError, true);
  assert.match(textOf(3), /^InvalidArgument: question must be at most 4096 bytes/u);
  assert.notEqual(answers.get(5)?.isError, true, textOf(5));
  assert.deepEqual(
    embedded,
    [["lantern", "Which note is about the lantern?"]],
    "only the accepted search reaches the embedding endpoint; the refused query and question send nothing",
  );
  assert.ok("semantic" in (JSON.parse(textOf(5)) as object), "the accepted search reports its semantic stage");

  // U+2028 and U+2029 leave the server escaped, never raw, and read back as the characters they are.
  assert.equal(answers.get(4)?.isError, undefined, textOf(4));
  assert.ok(!wire.includes("\u2028") && !wire.includes("\u2029"), "no raw U+2028 or U+2029 on the wire");
  assert.ok(wire.includes("\\u2028") && wire.includes("\\u2029"), "both are written as JSON escapes");
  assert.match((JSON.parse(textOf(4)) as { text: string }).text, /alpha\u2028beta\u2029gamma/u);
});

test("MCP server: a blank query beside one with text still embeds the one with text, and the semantic stage applies", async (t) => {
  const { dir, home, store } = notes(t);
  await embedAll(store, embedHost(dir));
  const host = embedHost(dir, { env: { AGENT_WHISKER_HOME: home } });
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: string[] = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => replies.push(chunk));
  const server = createMcpServer({ host, input, output, agents: agentsSetting(undefined) });
  const send = (id: number, method: string, params: unknown) =>
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  // Core searches with the query that has text and leaves the blank one out, so that query is embedded alone.
  send(2, "tools/call", { name: "library_search", arguments: { queries: ["lantern", "   "], rerank: false } });
  // The controls: every query blank, and a question over core's 4096 bytes, send nothing to the endpoint.
  send(3, "tools/call", { name: "library_search", arguments: { queries: ["   "], rerank: false } });
  send(4, "tools/call", {
    name: "library_search",
    arguments: { queries: ["lantern"], question: "q".repeat(5000), rerank: false },
  });
  input.end();
  await server.done;

  type Reply = { id?: number; result?: { isError?: boolean; content?: { text: string }[] } };
  const answers = new Map(
    replies
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Reply)
      .map((reply) => [reply.id, reply.result] as const),
  );
  const textOf = (id: number): string => answers.get(id)?.content?.[0]?.text ?? "";
  assert.notEqual(answers.get(2)?.isError, true, textOf(2));
  const mixed = JSON.parse(textOf(2)) as { semantic?: { applied: boolean } };
  assert.equal(mixed.semantic?.applied, true, textOf(2));
  assert.equal(answers.get(4)?.isError, true, textOf(4));
  assert.deepEqual(
    embedRequests(host).map((request) => request.input),
    [["lantern"]],
    "the mixed search embeds its query with text; the blank and the refused searches send nothing",
  );
});
