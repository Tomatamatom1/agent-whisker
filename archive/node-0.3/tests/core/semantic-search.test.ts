import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { DEFAULT_PASSAGE_TEMPLATE, EMBED_ENV, prepareSemantic } from "../../packages/core/src/embed.ts";
import { newProjectId } from "../../packages/core/src/ids.ts";
import { openStore } from "../../packages/core/src/index.ts";
import { finishLibrarySearch, type LibrarySearchResult, startLibrarySearch } from "../../packages/core/src/rerank.ts";
import { limitSearchResult, type SearchQuery } from "../../packages/core/src/search.ts";
import { asHandle } from "../../packages/core/src/store.ts";
import { eligibleKey, scanVectors } from "../../packages/core/src/vectors.ts";
import { embedFetch, FAKE_DIMS, fakeVector, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";
import {
  CONCEPTS,
  embedAll,
  embedHost,
  NOTES,
  notes,
  plainScore,
  quantized,
  vectorBlob,
  vectorRows,
  vectorsPath,
} from "./vector-helpers.ts";

const MODEL = TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL;
const PASSAGE = DEFAULT_PASSAGE_TEMPLATE;
const USER_OPEN = { scopes: ["user"], maxTier: "open" } as const;
const rrf = (...ranks: number[]) => ranks.reduce((sum, rank) => sum + 1 / (60 + rank), 0);

/** A store with the four notes, indexed and embedded; ids by note name, and a host that has the stage configured. */
async function embeddedNotes(t: TestContext) {
  const setup = notes(t);
  const host = embedHost(setup.dir);
  await embedAll(setup.store, host);
  return { ...setup, host };
}

/** The semantic part of a query, as the CLI makes it. */
async function semanticFor(host: ReturnType<typeof embedHost>, ...queries: string[]) {
  const semantic = await prepareSemantic(host, { queries });
  assert.ok(semantic !== undefined);
  return semantic;
}

test("a search without a semantic field is exactly what it was, with the vectors there or not", async (t) => {
  const { dir, store } = await embeddedNotes(t);
  const queries = [["bicycle"], ["compost soil"], ["自行车"], ["lantern", "wick"], ["absentword"]];
  const after = queries.map((q) => JSON.stringify(store.search({ ...USER_OPEN, queries: q })));

  const bare = setupSearch(t);
  for (const [name, text] of Object.entries(NOTES)) ingestScoped(bare.store, bare.dir, name, text);
  bare.store.syncIndex();
  const before = queries.map((q) => JSON.stringify(bare.store.search({ ...USER_OPEN, queries: q })));
  const strip = (json: string) => json.replace(/"(docId|version)":"[^"]*",?/g, "");
  assert.deepEqual(after.map(strip), before.map(strip), "the vectors change nothing for a search that does not ask");
  for (const json of after) assert.doesNotMatch(json, /semantic/);

  const env = { AGENT_WHISKER_RERANK: "off" };
  for (const query of [{ queries: ["bicycle"] }, { queries: ["bicycle"], rerank: false }]) {
    const pending = startLibrarySearch(store, { ...USER_OPEN, ...query }, env);
    const result = await finishLibrarySearch(pending, fakeHost({ homeDir: dir, env }));
    assert.equal("semantic" in result, false);
    assert.equal(JSON.stringify(result).includes("semantic"), false);
  }
  const quiet = fakeHost({ homeDir: dir, env });
  assert.equal(await prepareSemantic(quiet, { queries: ["bicycle"] }), undefined);
});

test("a passage in other words is found through the semantic list, with no query matched, and comes back with text", async (t) => {
  const { store, host, ids } = await embeddedNotes(t);
  assert.deepEqual(store.search({ ...USER_OPEN, queries: ["自行车"] }).hits, [], "premise: no word in common");
  const semantic = await semanticFor(host, "自行车");
  const found = store.search({ ...USER_OPEN, queries: ["自行车"], semantic });
  assert.deepEqual(found.semantic, { applied: true, candidates: 4 });
  const [first, ...rest] = found.hits;
  assert.equal(first?.docId, ids.bicycle);
  assert.equal(first?.score, rrf(1));
  assert.deepEqual(first?.matchedQueries, []);
  assert.equal(first?.semantic, true);
  assert.equal(first?.text, NOTES.bicycle);
  assert.deepEqual(first?.headings, ["Bicycle care"]);
  assert.deepEqual(
    rest.map((hit) => hit.score),
    [rrf(2), rrf(3), rrf(4)],
  );
  assert.ok(rest.every((hit) => hit.semantic === true && hit.matchedQueries.length === 0 && hit.text !== ""));
});

test("a hit both lists found takes both ranks, and a hit only the semantic list found is no subquery", async (t) => {
  const { store, host, ids } = await embeddedNotes(t);
  const semantic = await semanticFor(host, "bicycle chain");
  const found = store.search({ ...USER_OPEN, queries: ["bicycle chain"], semantic });
  const first = found.hits[0];
  assert.equal(first?.docId, ids.bicycle);
  assert.equal(first?.score, rrf(1, 1));
  assert.deepEqual(first?.matchedQueries, [0]);
  assert.equal(first?.semantic, true);
  assert.equal(found.hits.length, 4);
  assert.deepEqual(
    found.hits.map((hit) => hit.score),
    [rrf(1, 1), rrf(2), rrf(3), rrf(4)],
  );
  assert.ok(found.hits.slice(1).every((hit) => hit.matchedQueries.length === 0));

  const two = await semanticFor(host, "bicycle chain", "wick trimming");
  const both = store.search({ ...USER_OPEN, queries: ["bicycle chain", "wick trimming"], semantic: two });
  const byId = new Map(both.hits.map((hit) => [hit.docId, hit]));
  assert.deepEqual(byId.get(ids.bicycle ?? "")?.matchedQueries, [0]);
  assert.deepEqual(byId.get(ids.lantern ?? "")?.matchedQueries, [1]);
  assert.ok([...byId.values()].every((hit) => hit.score <= rrf(1, 1) + 1e-12));
  assert.equal(both.semantic?.applied, true);
});

test("the semantic list keeps the best 50 chunks, or 200 for a deep search", async (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 60; i++) ingestScoped(store, dir, `lamp${i}`, `# Lamp ${i}\n\nlantern number ${i} burns oil\n`);
  store.syncIndex();
  const host = embedHost(dir);
  await embedAll(store, host);
  const semantic = await semanticFor(host, "灯笼");
  const shallow = store.search({ ...USER_OPEN, queries: ["灯笼"], semantic, limit: 50 });
  assert.deepEqual(shallow.semantic, { applied: true, candidates: 50 });
  const deep = store.search({ ...USER_OPEN, queries: ["灯笼"], semantic, limit: 50, deep: true });
  assert.deepEqual(deep.semantic, { applied: true, candidates: 60 });
  assert.equal(limitSearchResult(deep, 3).semantic?.applied, true, "a limit carries the report through");
  assert.equal(limitSearchResult(deep, 3).hits.length, 3);
});

test("the best chunk of a long document is the one that comes back, with its ordinal and text", async (t) => {
  const { dir, store } = setupSearch(t);
  const parts = Array.from({ length: 12 }, (_, i) =>
    i === 7 ? "# Seven\n\nthe bicycle chain squeaks\n" : `# Part ${i}\n\nfiller${i} ${"words ".repeat(20)}\n`,
  );
  const long = ingestScoped(store, dir, "long", parts.join("\n"));
  store.syncIndex();
  const host = embedHost(dir);
  await embedAll(store, host);
  const found = store.search({ ...USER_OPEN, queries: ["自行车"], semantic: await semanticFor(host, "自行车") });
  assert.equal(found.hits[0]?.docId, long.docId);
  assert.match(found.hits[0]?.text ?? "", /bicycle chain squeaks/);
  assert.ok((found.hits[0]?.ordinal ?? 0) > 0, "not the first chunk");
});

test("the scan scores chunks as a plain loop over the stored bytes does, best first, ties by scope, id and ordinal", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (const copy of ["a", "b", "c"]) ingestScoped(store, dir, `copy-${copy}`, `# Copy\n\nthe same bicycle words\n`);
  for (const [name, text] of Object.entries(NOTES)) ingestScoped(store, dir, name, text);
  ingestScoped(
    store,
    dir,
    "long",
    Array.from({ length: 6 }, (_, i) => `# Part ${i}\n\nbicycle${i % 2 ? "" : " chain"} part${i}\n`).join("\n"),
  );
  store.syncIndex();
  const host = embedHost(dir);
  await embedAll(store, host);

  const raw = fakeVector("bicycle chain", CONCEPTS);
  const length = Math.sqrt(raw.reduce((sum, x) => sum + x * x, 0));
  const vector = Float32Array.from(raw, (x) => x / length);
  const query = quantized(Array.from(vector), FAKE_DIMS).q;
  const rows = vectorRows(home);
  const eligible = new Map(
    rows.map((row) => [
      eligibleKey("user", String(row.doc_id)),
      {
        textHash: String(row.text_hash),
        outlineHash: String(row.outline_hash),
        title: String(row.title),
        source: String(row.source),
        chunks: Number(row.chunks),
      },
    ]),
  );
  const expected = rows
    .flatMap((row) => {
      const { rows: bytes, inverse } = vectorBlob(home, String(row.doc_id), FAKE_DIMS, Number(row.chunks));
      return bytes.map((chunk, ordinal) => ({
        scope: "user",
        docId: String(row.doc_id),
        ordinal,
        score: plainScore(query, chunk, inverse[ordinal] ?? 0),
      }));
    })
    .sort((a, b) => b.score - a.score || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : a.ordinal - b.ordinal));
  assert.ok(expected.length === 13, "three copies, four notes and six parts");
  assert.ok(new Set(expected.map((c) => c.score)).size < expected.length, "premise: some scores tie");

  for (const limit of [1, 5, 13, 50]) {
    const scanned = asHandle(store).run((ctx) =>
      scanVectors(ctx, { model: MODEL, passage: PASSAGE, vector, limit, eligible }),
    );
    assert.ok(scanned.applied);
    assert.deepEqual(scanned.chunks, expected.slice(0, limit), `limit ${limit}`);
  }
  const some = new Map([...eligible].slice(0, 3));
  const [firstKey, firstValue] = [...some][0] ?? [];
  assert.ok(firstKey !== undefined && firstValue !== undefined);
  some.set(firstKey, { ...firstValue, title: "another title" });
  const narrowed = asHandle(store).run((ctx) =>
    scanVectors(ctx, { model: MODEL, passage: PASSAGE, vector, limit: 50, eligible: some }),
  );
  assert.ok(narrowed.applied);
  assert.equal(new Set(narrowed.chunks.map((chunk) => chunk.docId)).size, 2);
});

test("a search finds through the semantic list only what its scopes, tier, kinds and folder let it see", async (t) => {
  const { dir, store } = setupSearch(t);
  const scopes = ["user", `project:${newProjectId()}`, `project:${newProjectId()}`];
  const docs = scopes.flatMap((scope, i) =>
    (["open", "personal", "sensitive"] as const).map((tier, j) => ({
      scope,
      tier,
      docId: ingestScoped(store, dir, `doc-${i}-${j}`, `# Doc ${i} ${j}\n\nbicycle word${i}${j}\n`, { scope, tier })
        .docId,
    })),
  );
  store.syncIndex();
  const host = embedHost(dir, { env: { [EMBED_ENV.local]: "on" } });
  const synced = await embedAll(store, host);
  assert.ok(
    synced.state === "done" && synced.embedded.documents === 6,
    "open and personal documents, never sensitive ones",
  );
  const semantic = await semanticFor(host, "自行车");
  const rank = { open: 0, personal: 1, sensitive: 2 } as const;
  for (let mask = 1; mask < 1 << scopes.length; mask++) {
    const selected = scopes.filter((_, i) => (mask & (1 << i)) !== 0);
    for (const maxTier of ["open", "personal", "sensitive"] as const) {
      const found = store.search({ scopes: selected, maxTier, queries: ["自行车"], semantic, limit: 50 });
      const visible = docs.filter(
        (doc) => selected.includes(doc.scope) && rank[doc.tier] <= rank[maxTier] && doc.tier !== "sensitive",
      );
      assert.deepEqual(
        found.hits.map((hit) => hit.docId).sort(),
        visible.map((doc) => doc.docId).sort(),
        `${selected.join(" ")} at ${maxTier}`,
      );
      assert.ok(found.hits.every((hit) => hit.semantic === true));
    }
  }
  assert.equal(store.search({ ...USER_OPEN, queries: ["自行车"], semantic, docKinds: ["paper"] }).hits.length, 0);
  assert.equal(
    store.search({ ...USER_OPEN, queries: ["自行车"], semantic, docKinds: ["note"] }).hits.length,
    2 - 1 + 0,
  );
});

test("the folder filter holds for the semantic list as it does for the lexical ones", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "tour", "# Tour\n\nbicycle tour\n", { folder: "trips" });
  ingestScoped(store, dir, "shed", "# Shed\n\nbicycle shed\n", { folder: "garden" });
  store.syncIndex();
  const host = embedHost(dir);
  await embedAll(store, host);
  const semantic = await semanticFor(host, "自行车");
  const all = store.search({ ...USER_OPEN, queries: ["自行车"], semantic });
  assert.deepEqual(all.hits.map((hit) => hit.source).sort(), ["garden/shed.md", "trips/tour.md"]);
  const trips = store.search({ ...USER_OPEN, queries: ["自行车"], semantic, folder: "trips" });
  assert.deepEqual(
    trips.hits.map((hit) => hit.source),
    ["trips/tour.md"],
  );
});

test("when the stage cannot apply the search is the lexical one and says why", async (t) => {
  const { home, store, host } = await embeddedNotes(t);
  const lexical = JSON.stringify(store.search({ ...USER_OPEN, queries: ["bicycle"] }).hits);
  const reasons: [string, SearchQuery["semantic"], RegExp][] = [
    [
      "a skipped query vector",
      { skipped: "the embedding endpoint is unreachable (ECONNREFUSED)" },
      /^the embedding endpoint is unreachable \(ECONNREFUSED\)$/,
    ],
    [
      "another model",
      { model: "other/model", passage: PASSAGE, vector: new Float32Array(FAKE_DIMS).fill(1) },
      /vectors are of the model test\/embed, not other\/model/,
    ],
    [
      "another length",
      { model: MODEL, passage: PASSAGE, vector: new Float32Array(64).fill(1) },
      /the query vector has 64 numbers and the stored vectors 32/,
    ],
    ["a zero vector", { model: MODEL, passage: PASSAGE, vector: new Float32Array(FAKE_DIMS) }, /all zeros/],
  ];
  for (const [what, semantic, reason] of reasons) {
    const found = store.search({ ...USER_OPEN, queries: ["bicycle"], ...(semantic === undefined ? {} : { semantic }) });
    assert.equal(found.semantic?.applied, false, what);
    assert.match(found.semantic?.applied === false ? found.semantic.reason : "", reason, what);
    assert.equal(JSON.stringify(found.hits), lexical, `${what}: the hits are the lexical ones`);
    assert.ok(found.hits.every((hit) => hit.semantic === undefined));
  }

  const db = new DatabaseSync(vectorsPath(home));
  db.prepare("UPDATE meta SET value = 'e0' WHERE key = 'embed_rev'").run();
  db.close();
  const old = store.search({ ...USER_OPEN, queries: ["bicycle"], semantic: await semanticFor(host, "bicycle") });
  assert.match(old.semantic?.applied === false ? old.semantic.reason : "", /other revisions of the code/);
  assert.equal(JSON.stringify(old.hits), lexical);

  store.close();
  const { openStore } = await import("../../packages/core/src/store.ts");
  const newer = new DatabaseSync(vectorsPath(home));
  newer.exec("PRAGMA user_version = 99");
  newer.close();
  const reopened = openStore({ home, yieldCheck: false });
  t.after(() => reopened.close());
  const refused = reopened.search({ ...USER_OPEN, queries: ["bicycle"], semantic: await semanticFor(host, "bicycle") });
  assert.match(
    refused.semantic?.applied === false ? refused.semantic.reason : "",
    /written by a newer agent-whisker version/,
  );
  assert.equal(JSON.stringify(refused.hits), lexical);
});

test("a store that never embedded gets no vectors file from a search, which says there are no vectors yet", async (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "bicycle", NOTES.bicycle ?? "");
  const host = embedHost(dir);
  const found = store.search({ ...USER_OPEN, queries: ["bicycle"], semantic: await semanticFor(host, "bicycle") });
  assert.match(found.semantic?.applied === false ? found.semantic.reason : "", /^no vectors yet/);
  assert.equal(found.hits.length, 1);
  assert.equal(existsSync(vectorsPath(home)), false, "a search never creates vectors.db");
  const behind = setupSearch(t);
  const skipped = behind.store.search({
    ...USER_OPEN,
    queries: ["bicycle"],
    syncIndex: false,
    semantic: await semanticFor(host, "bicycle"),
  });
  assert.match(skipped.semantic?.applied === false ? skipped.semantic.reason : "", /index is not usable/);
  assert.equal(existsSync(vectorsPath(behind.home)), false);
});

test("a passage only the semantic list found is cut from its start when its text is cut, and never comes back empty", async (t) => {
  const { dir, store, host, ids } = await embeddedNotes(t);
  const semantic = await semanticFor(host, "自行车");
  const env = { AGENT_WHISKER_RERANK: "off" };
  const pending = startLibrarySearch(store, { ...USER_OPEN, queries: ["自行车"], semantic, maxExcerptBytes: 24 }, env);
  const result = (await finishLibrarySearch(pending, fakeHost({ homeDir: dir, env }))) as Extract<
    LibrarySearchResult,
    { hits: unknown }
  >;
  assert.deepEqual(result.semantic, { applied: true, candidates: 4 });
  const [first] = result.hits;
  assert.equal(first?.docId, ids.bicycle);
  assert.equal(first?.text, NOTES.bicycle?.slice(0, 24));
  assert.equal(first?.textTruncated, true);
  assert.ok(result.hits.every((hit) => hit.text !== ""));

  const grouped = startLibrarySearch(
    store,
    { ...USER_OPEN, queries: ["自行车"], semantic, group: "document", maxExcerptBytes: 40 },
    env,
  );
  const documents = (await finishLibrarySearch(grouped, fakeHost({ homeDir: dir, env }))) as Extract<
    LibrarySearchResult,
    { documents: unknown }
  >;
  assert.deepEqual(documents.semantic, { applied: true, candidates: 4 });
  assert.equal(documents.documents[0]?.docId, ids.bicycle);
  assert.ok(documents.documents.every((doc) => doc.excerpt !== "" && doc.matchedQueries.length === 0));
  assert.equal(documents.documents[0]?.excerpt, "# Bicycle care The bicycle chain needs");
  assert.ok(documents.documents.every((doc) => Buffer.byteLength(doc.excerpt) <= 40));
});

test("the shared search entry reports a stage that could not answer, and its hits are the lexical ones", async (t) => {
  const { dir, store } = await embeddedNotes(t);
  const env = { AGENT_WHISKER_RERANK: "off", ...TEST_EMBED_ENV };
  const lexical = startLibrarySearch(store, { ...USER_OPEN, queries: ["bicycle"] }, env);
  const base = await finishLibrarySearch(lexical, fakeHost({ homeDir: dir, env }));
  for (const [what, fetch, reason] of [
    ["down", embedFetch({ reply: () => "refuse" }), /unreachable \(ECONNREFUSED\)/],
    ["nonsense", embedFetch({ reply: () => "nonsense" }), /not one usable vector/],
    ["slow", embedFetch({ reply: () => "hang" }), /did not answer within 20 ms/],
  ] as const) {
    const host = { ...fakeHost({ homeDir: dir, env, fetch }), embedTimeouts: { queryMs: 20 } };
    const semantic = await prepareSemantic(host, { queries: ["bicycle"] });
    assert.ok(semantic !== undefined && "skipped" in semantic, what);
    const pending = startLibrarySearch(store, { ...USER_OPEN, queries: ["bicycle"], semantic }, env);
    const result = await finishLibrarySearch(pending, host);
    assert.equal(result.semantic?.applied, false, what);
    assert.match(result.semantic?.applied === false ? result.semantic.reason : "", reason, what);
    const { semantic: _gone, ...rest } = result;
    assert.deepEqual(rest, base, `${what}: the rest of the result is the lexical one`);
  }
});

test("a malformed semantic field is refused before anything is read", async (t) => {
  const { store } = setupSearch(t);
  const good = new Float32Array(FAKE_DIMS).fill(1);
  const bad: [string, unknown][] = [
    ["null", null],
    ["a string", "yes"],
    ["empty", {}],
    ["no vector", { model: "m", passage: PASSAGE }],
    ["no model", { passage: PASSAGE, vector: good }],
    ["no passage", { model: "m", vector: good }],
    ["an empty model", { model: "", passage: PASSAGE, vector: good }],
    ["an empty passage", { model: "m", passage: "", vector: good }],
    ["a passage that is not text", { model: "m", passage: 5, vector: good }],
    ["an array", { model: "m", passage: PASSAGE, vector: [1, 2, 3] }],
    ["no numbers", { model: "m", passage: PASSAGE, vector: new Float32Array(0) }],
    ["too many", { model: "m", passage: PASSAGE, vector: new Float32Array(4112) }],
    ["not finite", { model: "m", passage: PASSAGE, vector: Float32Array.of(1, Number.NaN) }],
    ["skipped not a string", { skipped: 5 }],
    ["skipped and more", { skipped: "x", model: "m" }],
  ];
  for (const [what, semantic] of bad) {
    const error = throwsStoreError(
      () => store.search({ ...USER_OPEN, queries: ["x"], semantic } as unknown as SearchQuery),
      "InvalidArgument",
    );
    assert.match(error.message, /semantic/, what);
  }
  assert.deepEqual(
    store.search({ ...USER_OPEN, queries: ["x"], semantic: { model: "m", passage: PASSAGE, vector: good } }).hits,
    [],
  );
});

test("a folder-filtered semantic search never reads the vectors of a row outside its documents", async (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "lantern", "# Lantern\n\nTrim the lantern wick before every use.\n", { folder: "kept" });
  const other = ingestScoped(store, dir, "lantern-gate", "# Gate lantern\n\nThe lantern hangs by the gate.\n", {
    folder: "other",
  });
  store.syncIndex();
  const host = embedHost(dir);
  await embedAll(store, host);
  const semantic = await prepareSemantic(host, { queries: ["lantern"] });
  assert.ok(semantic !== undefined && "vector" in semantic);
  const query = { scopes: ["user"], maxTier: "open" as const, queries: ["lantern"], semantic };
  assert.deepEqual(store.search({ ...query, folder: "kept" }).semantic, { applied: true, candidates: 1 });

  // Give the other folder's row a 64 KiB blob that spills onto overflow pages, then break that chain in the file: the
  // row's other columns stay readable, and only reading its vectors fails.
  const fill = 0xa5;
  const db = new DatabaseSync(vectorsPath(home));
  try {
    db.prepare("UPDATE doc_vectors SET vectors = ? WHERE doc_id = ?").run(
      new Uint8Array(65_536).fill(fill),
      other.docId,
    );
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  const fd = openSync(vectorsPath(home), "r+");
  let broken = 0;
  try {
    const pageSize = 4096;
    const page = Buffer.alloc(pageSize);
    for (let at = 0; at < statSync(vectorsPath(home)).size && broken === 0; at += pageSize) {
      readSync(fd, page, 0, pageSize, at);
      if (page.subarray(4).every((byte) => byte === fill)) {
        writeSync(fd, Buffer.from([0x7f, 0xff, 0xff, 0xf0]), 0, 4, at);
        broken++;
      }
    }
  } finally {
    closeSync(fd);
  }
  assert.equal(broken, 1, "premise: an overflow page of the other row's blob was found and broken");
  const check = new DatabaseSync(vectorsPath(home), { readOnly: true });
  try {
    assert.throws(
      () => check.prepare("SELECT vectors FROM doc_vectors WHERE doc_id = ?").get(other.docId),
      /malformed/u,
    );
    assert.equal(
      check.prepare("SELECT count(*) AS n FROM doc_vectors WHERE status = 'embedded'").get()?.n,
      2,
      "premise: the rows themselves still read",
    );
  } finally {
    check.close();
  }

  // A fresh handle (no quick_check, no cached pages), as the MCP server opens one.
  const fresh = openStore({ home, check: false, yieldCheck: false });
  try {
    assert.deepEqual(fresh.search({ ...query, folder: "kept" }).semantic, { applied: true, candidates: 1 });
    // The control: once the broken row is one of the search's documents, the scan reads it and cannot apply.
    const all = fresh.search(query).semantic;
    assert.ok(
      all !== undefined && !all.applied,
      `expected the unfiltered scan to hit the broken blob: ${JSON.stringify(all)}`,
    );
  } finally {
    fresh.close();
  }
});
