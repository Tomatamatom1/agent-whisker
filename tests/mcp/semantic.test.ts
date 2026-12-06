// Tests the semantic stage through the MCP server's library_search: the answer's semantic field with the stage on, off,
// unreachable, refused and without vectors; that the queries are embedded before the store opens (no lock is held
// while the endpoint answers) and never when the data directory is not a store; that a hit only the vectors found is
// shown, cut and praised sensibly though no query word is in it; and that the server only reads vectors: it makes none
// and never creates vectors.db. The endpoint is a fake HostFetch (tests/helpers/fake-embed.ts); the stores are in the
// temporary directory, and nothing reaches the network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { EMBED_ENV, initStore, syncVectors } from "../../packages/core/src/index.ts";
import { dirAt, fileAt, tempRoot } from "../cli/cli-helpers.ts";
import { CONCEPTS, NOTES, vectorMeta, vectorRows, vectorsPath } from "../core/vector-helpers.ts";
import {
  type EmbedReply,
  type EmbedRequest,
  embedFetch,
  embedRequests,
  TEST_EMBED_ENV,
} from "../helpers/fake-embed.ts";
import { type FakeHost, type FakeHostOptions, fakeHost } from "../helpers/fake-host.ts";
import { startServer, type ToolOutcome, withStore } from "./mcp-helpers.ts";

type Passages = {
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
    const done = await syncVectors(host(), (step) => withStore(home, step));
    assert.equal(done.state, "done", JSON.stringify(done));
    assert.equal(vectorRows(home).length, 4);
  }
  return { homeDir, home, docs, ingest, host };
}

/** A tools/call answer that succeeded, as its JSON. */
function answer<T>(outcome: ToolOutcome): T {
  assert.equal(outcome.isError, false, outcome.text);
  return outcome.value as T;
}

/** Fails the test when another process could not take the store's exclusive lock now, as maintenance must. */
function assertNoHandleHeld(home: string): void {
  const probe = new DatabaseSync(join(home, "store.lock"), { timeout: 0 });
  try {
    probe.exec("BEGIN EXCLUSIVE");
    probe.exec("ROLLBACK");
  } finally {
    probe.close();
  }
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
    assert.equal("semantic" in hit, false, "no hit says which list found it");
    assert.deepEqual(
      Object.keys(hit).filter(
        (key) =>
          !["doc", "chunk", "section", "headings", "start", "end", "score", "matched_queries", "text"].includes(key),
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
  assert.ok(bicycle.excerpt.startsWith("# Bicycle care"), bicycle.excerpt);
  assert.equal("titleMatch" in bicycle, false);
  for (const item of found.documents) assert.ok(item.excerpt.length > 0, `${item.title} has an excerpt`);

  // A byte limit cuts such a hit's text from its start: with no query word to open at, nothing else could be meant.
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

test("the usage and whisker lines treat a hit only the vectors found as an answer, not a miss", async (t) => {
  const lib = await semanticLibrary(t);
  const server = startServer(t, lib.host(), { whisker: true });
  await server.initialize();
  const found = answer<Passages>(await server.call("library_search", { queries: ["单车", "自行车"] }));
  assert.equal(found.semantic?.applied, true);
  assert.equal(found.whisker, "Nice instinct, looking here first — the library turned up tracks.");
  assert.equal("note" in found, false, "an answer with hits has no note about a miss");
  // The CJK words of the queries are in no hit, which is what the line says; it still tells where to look next.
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
