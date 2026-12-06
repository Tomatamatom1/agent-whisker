// Tests the two embedding templates (core/src/embed.ts, vectors.ts, vector-sync.ts): how a template is read, checked
// and filled with text that looks like placeholders, what the stage sends for a query and for a chunk, how vectors.db
// remembers the passage template that made its vectors (and keeps what an older store holds), and the exact pending
// count that goes with it. The endpoint is a fake (tests/helpers/fake-embed.ts); nothing reaches the network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { CHUNKER_REV } from "../../packages/core/src/chunk.ts";
import {
  DEFAULT_PASSAGE_TEMPLATE,
  DEFAULT_QUERY_TEMPLATE,
  EMBED_ENV,
  embedSettings,
  fillTemplate,
  prepareSemantic,
  templateProblem,
} from "../../packages/core/src/embed.ts";
import { EMBED_REV } from "../../packages/core/src/vectors.ts";
import { embedRequests, fakeVector, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { indexPath } from "./index-helpers.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";
import { embedAll, embedHost, NOTES, vectorMeta, vectorRows, vectorsPath } from "./vector-helpers.ts";

const MODEL = TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL;
const QUERY_T = "task: search result | query: {text}";
const PASSAGE_T = "title: {title} | text: {text}";
const ENV = { ...TEST_EMBED_ENV, [EMBED_ENV.queryTemplate]: QUERY_T, [EMBED_ENV.passageTemplate]: PASSAGE_T };
const STORED = { model: MODEL, passage: DEFAULT_PASSAGE_TEMPLATE, maxTier: "open" } as const;

/** Text that looks like what a replace would trip over, as a document or a query might hold it. */
const AWKWARD = [
  "{title}",
  "{text}",
  "{title} and {text}",
  "$&",
  "$1 $$ $` $'",
  "{{text}}",
  "{",
  "}{",
  "中文 {标题} 和 {正文}",
  "line one\nline two",
  "",
];

// ---------------------------------------------------------------------------
// Filling a template
// ---------------------------------------------------------------------------

test("a template is filled by splitting it at its placeholders, so nothing in the text is ever replaced", () => {
  for (const text of AWKWARD) {
    for (const title of AWKWARD) {
      assert.equal(fillTemplate(PASSAGE_T, { title, text }), `title: ${title} | text: ${text}`);
      assert.equal(fillTemplate("{text} / {title}", { title, text }), `${text} / ${title}`);
    }
    assert.equal(fillTemplate(QUERY_T, { text }), `task: search result | query: ${text}`);
    assert.equal(fillTemplate("{text}", { text }), text);
  }
  assert.equal(fillTemplate(DEFAULT_PASSAGE_TEMPLATE, { title: "A / B", text: "body" }), "A / B\nbody");
  assert.equal(fillTemplate("no title: {text}", { title: "unused", text: "body" }), "no title: body");
  assert.equal(fillTemplate("{title}|{text}", { text: "body" }), "|body", "a title that is not given is nothing");
  assert.equal(fillTemplate("{{text}} {titles} {Text}", { title: "t", text: "x" }), "{x} {titles} {Text}");
});

// ---------------------------------------------------------------------------
// Reading and checking the settings
// ---------------------------------------------------------------------------

const BASE = { [EMBED_ENV.url]: "http://127.0.0.1:18400/v1/embeddings", [EMBED_ENV.model]: "m" };

test("the templates are optional, trimmed, and blank is unset", () => {
  assert.deepEqual(embedSettings(BASE), {
    state: "on",
    url: BASE[EMBED_ENV.url],
    model: "m",
    maxTier: "open",
    queryTemplate: DEFAULT_QUERY_TEMPLATE,
    passageTemplate: DEFAULT_PASSAGE_TEMPLATE,
  });
  assert.equal(DEFAULT_QUERY_TEMPLATE, "{text}");
  assert.equal(DEFAULT_PASSAGE_TEMPLATE, "{title}\n{text}");
  const blank = embedSettings({ ...BASE, [EMBED_ENV.queryTemplate]: "  ", [EMBED_ENV.passageTemplate]: "\t " });
  assert.equal(blank.state === "on" && blank.queryTemplate, DEFAULT_QUERY_TEMPLATE);
  assert.equal(blank.state === "on" && blank.passageTemplate, DEFAULT_PASSAGE_TEMPLATE);
  const set = embedSettings({
    ...BASE,
    [EMBED_ENV.queryTemplate]: `  ${QUERY_T}  `,
    [EMBED_ENV.passageTemplate]: ` ${PASSAGE_T} `,
  });
  assert.equal(set.state === "on" && set.queryTemplate, QUERY_T);
  assert.equal(set.state === "on" && set.passageTemplate, PASSAGE_T);
  // Braces and every other character are literal.
  const braces = embedSettings({ ...BASE, [EMBED_ENV.passageTemplate]: "{{title}} [{text}] $& 中文" });
  assert.equal(braces.state === "on" && braces.passageTemplate, "{{title}} [{text}] $& 中文");
  // Neither template needs {title}, and the passage one may hold it once.
  assert.equal(embedSettings({ ...BASE, [EMBED_ENV.passageTemplate]: "passage: {text}" }).state, "on");
  // A template of exactly 512 characters is accepted.
  assert.equal(embedSettings({ ...BASE, [EMBED_ENV.queryTemplate]: `${"q".repeat(506)}{text}` }).state, "on");
});

test("a template that cannot work is refused with a reason that names its variable, and nothing is sent for it", () => {
  const Q = EMBED_ENV.queryTemplate;
  const P = EMBED_ENV.passageTemplate;
  const refused: [string, string, string][] = [
    [Q, "query:", `${Q} must contain {text} exactly once`],
    [Q, "{text} {text}", `${Q} must contain {text} exactly once`],
    [Q, "{title} {text}", `${Q} must not contain {title}: a query has no heading`],
    [P, "title: {title}", `${P} must contain {text} exactly once`],
    [P, "{text}{text}", `${P} must contain {text} exactly once`],
    [P, "{title} {title} {text}", `${P} must contain {title} at most once`],
    [P, `${"p".repeat(508)}{text}`, `${P} must be at most 512 characters`],
    [P, "title: {title}\n{text}", `${P} must not contain a control character`],
    [Q, "q:\t{text}", `${Q} must not contain a control character`],
    [Q, "q: {text}\u007f", `${Q} must not contain a control character`],
  ];
  for (const [name, template, reason] of refused) {
    const found = embedSettings({ ...BASE, [name]: template });
    assert.deepEqual(found, { state: "refused", reason }, `${name}=${JSON.stringify(template)}`);
  }
  // The checks the settings make are the function's, which the store uses for a passage it is handed.
  assert.equal(templateProblem("{title}\n{text}", "passage"), null, "the default passage template holds a newline");
  assert.equal(templateProblem("{text}", "query"), null);
  assert.match(templateProblem("{text}{text}", "passage") ?? "", /exactly once/);
  assert.match(templateProblem("{title}{text}", "query") ?? "", /must not contain \{title\}/);
  assert.match(templateProblem("x".repeat(513), "passage") ?? "", /at most 512/);
});

test("a template set without the URL and the model is the refusal the model alone gets, and a template alone is not 'not configured'", () => {
  const alone = embedSettings({ [EMBED_ENV.passageTemplate]: PASSAGE_T });
  assert.deepEqual(alone, {
    state: "refused",
    reason: "AGENT_WHISKER_EMBED_URL is not set; it and AGENT_WHISKER_EMBED_MODEL go together",
  });
  assert.deepEqual(embedSettings({ [EMBED_ENV.queryTemplate]: QUERY_T }), alone);
  const urlOnly = embedSettings({ [EMBED_ENV.url]: BASE[EMBED_ENV.url], [EMBED_ENV.queryTemplate]: QUERY_T });
  assert.deepEqual(urlOnly, {
    state: "refused",
    reason: "AGENT_WHISKER_EMBED_MODEL is not set; it and AGENT_WHISKER_EMBED_URL go together",
  });
  // A blank template is unset, so it does not count as a setting.
  assert.deepEqual(embedSettings({ [EMBED_ENV.queryTemplate]: "  ", [EMBED_ENV.passageTemplate]: "" }), {
    state: "not-configured",
  });
});

// ---------------------------------------------------------------------------
// The text sent for a query
// ---------------------------------------------------------------------------

test("the query goes to the endpoint through the query template, and the vector comes back with the passage template", async (t) => {
  const { dir } = setupSearch(t);
  const host = embedHost(dir, { env: ENV });
  const found = await prepareSemantic(host, { queries: ["who keeps the tide tables", "tide $& {text}"] });
  assert.ok(found !== undefined && !("skipped" in found));
  assert.equal(found.passage, PASSAGE_T);
  assert.equal(found.model, MODEL);
  assert.deepEqual(embedRequests(host), [
    {
      model: MODEL,
      input: ["task: search result | query: who keeps the tide tables", "task: search result | query: tide $& {text}"],
    },
  ]);

  const bare = embedHost(dir);
  const plain = await prepareSemantic(bare, { queries: ["who keeps the tide tables"] });
  assert.ok(plain !== undefined && !("skipped" in plain));
  assert.equal(plain.passage, DEFAULT_PASSAGE_TEMPLATE);
  assert.deepEqual(embedRequests(bare), [{ model: MODEL, input: ["who keeps the tide tables"] }]);
});

test("the limit on a query's length is checked on the query itself, before the template", async (t) => {
  const { dir } = setupSearch(t);
  const host = embedHost(dir, { env: ENV });
  const limit = "q".repeat(4096);
  const found = await prepareSemantic(host, { queries: [limit, `${limit}q`] });
  assert.ok(found !== undefined && !("skipped" in found));
  assert.deepEqual(
    embedRequests(host).map((request) => request.input.map((text) => text.length)),
    [[QUERY_T.length - "{text}".length + 4096]],
    "the one at the limit is sent, with the template around it, and the one over it is not",
  );
  const empty = await prepareSemantic(embedHost(dir, { env: ENV }), { queries: ["   "] });
  assert.deepEqual(empty, { skipped: "there is no query text to embed" });
});

test("a refused template makes the search say so and send nothing", async (t) => {
  const { dir } = setupSearch(t);
  const host = embedHost(dir, { env: { ...TEST_EMBED_ENV, [EMBED_ENV.queryTemplate]: "no slot" } });
  const found = await prepareSemantic(host, { queries: ["bicycle"] });
  assert.deepEqual(found, { skipped: "AGENT_WHISKER_EMBED_QUERY_TEMPLATE must contain {text} exactly once" });
  assert.equal(host.fetches.length, 0);
});

// ---------------------------------------------------------------------------
// The text sent for a chunk, and the passage template the vectors remember
// ---------------------------------------------------------------------------

/** A store with the four notes and a fifth that says placeholder words, indexed. */
function notes(t: TestContext) {
  const setup = setupSearch(t);
  const ids = Object.fromEntries(
    Object.entries(NOTES).map(([name, text]) => [name, ingestScoped(setup.store, setup.dir, name, text).docId]),
  );
  const braces = ingestScoped(
    setup.store,
    setup.dir,
    "braces",
    "# Template Words\n\nA note that says {title} and {text} and $& in its body.\n",
  );
  setup.store.syncIndex();
  return { ...setup, ids: { ...ids, braces: braces.docId } };
}

const textsOf = (plan: { work: { docId: string; texts: string[] }[] }, docId: string | undefined) =>
  plan.work.find((doc) => doc.docId === docId)?.texts ?? [];

test("a plan fills the passage template with each chunk's heading line and text, and the default is what it always was", (t) => {
  const { store, ids } = notes(t);
  const [byDefault] = textsOf(store.planVectors(STORED), ids.braces);
  assert.match(
    byDefault ?? "",
    /^Template Words \/ braces \/ Template Words\n# Template Words\n\nA note that says \{title\} and \{text\} and \$& in its body\.\n$/,
  );
  const [heading, ...rest] = (byDefault ?? "").split("\n");
  const body = rest.join("\n");

  const custom = store.planVectors({ ...STORED, passage: PASSAGE_T });
  assert.deepEqual(textsOf(custom, ids.braces), [`title: ${heading} | text: ${body}`]);
  const plain = store.planVectors({ ...STORED, passage: "passage: {text}" });
  assert.deepEqual(textsOf(plain, ids.braces), [`passage: ${body}`]);
  const doubled = store.planVectors({ ...STORED, passage: "{text}|{title}" });
  assert.deepEqual(textsOf(doubled, ids.braces), [`${body}|${heading}`]);
});

test("a passage that is no passage template is refused by the store, and so is one the apply is handed", (t) => {
  const { store } = notes(t);
  for (const passage of ["no slot", "{text}{text}", "{title}{title}{text}", "", "x".repeat(513)]) {
    throwsStoreError(() => store.planVectors({ ...STORED, passage }), "InvalidArgument");
    throwsStoreError(() => store.vectorPending({ ...STORED, passage }), "InvalidArgument");
    throwsStoreError(() => store.applyVectors({ model: MODEL, passage, documents: [] }), "InvalidArgument");
  }
  throwsStoreError(() => store.planVectors({ ...STORED, passage: 5 as unknown as string }), "InvalidArgument");
});

test("the default passage template leaves no passage row, so a store made before templates existed reads the same", async (t) => {
  const { dir, home, store } = notes(t);
  assert.deepEqual(store.vectorStatus(), { present: false });
  await embedAll(store, embedHost(dir));
  assert.deepEqual(vectorMeta(home), { model: MODEL, dims: "32", embed_rev: EMBED_REV, chunker_rev: CHUNKER_REV });
  const status = store.vectorStatus();
  assert.ok(status.present);
  assert.equal(status.passage, DEFAULT_PASSAGE_TEMPLATE);
  assert.equal(status.documents, 5);

  const rows = vectorRows(home);
  const digest = JSON.stringify(rows);
  const host = embedHost(dir);
  const again = await embedAll(store, host);
  assert.ok(again.state === "done" && again.embedded.documents === 0 && again.pending.documents === 0);
  assert.equal(host.fetches.length, 0, "nothing is embedded again");
  assert.equal(JSON.stringify(vectorRows(home)), digest, "every row is as it was");
  assert.deepEqual(vectorMeta(home), { model: MODEL, dims: "32", embed_rev: EMBED_REV, chunker_rev: CHUNKER_REV });
});

test("a passage template is part of what the vectors are: another one drops them all, the same one keeps them", async (t) => {
  const { dir, home, store } = notes(t);
  const first = await embedAll(store, embedHost(dir, { env: ENV }));
  assert.ok(first.state === "done" && first.embedded.documents === 5);
  assert.equal(vectorMeta(home).passage, PASSAGE_T);
  const status = store.vectorStatus();
  assert.ok(status.present && status.passage === PASSAGE_T && status.current);
  const rows = JSON.stringify(vectorRows(home));

  const same = embedHost(dir, { env: ENV });
  const kept = await embedAll(store, same);
  assert.ok(kept.state === "done" && kept.embedded.documents === 0);
  assert.equal(same.fetches.length, 0);
  assert.equal(JSON.stringify(vectorRows(home)), rows);

  const other = embedHost(dir, { env: { ...ENV, [EMBED_ENV.passageTemplate]: "passage: {text}" } });
  const again = await embedAll(store, other);
  assert.ok(again.state === "done" && again.embedded.documents === 5, "every document is embedded again");
  assert.ok(
    embedRequests(other)
      .flatMap((request) => request.input)
      .every((text) => text.startsWith("passage: ")),
  );
  assert.equal(vectorMeta(home).passage, "passage: {text}");
  assert.equal(vectorRows(home).length, 5);

  // Back to the default: the row goes, and the vectors are made again, once.
  const back = embedHost(dir);
  const plain = await embedAll(store, back);
  assert.ok(plain.state === "done" && plain.embedded.documents === 5);
  assert.equal("passage" in vectorMeta(home), false);
  assert.ok(
    embedRequests(back)
      .flatMap((request) => request.input)
      .every((text) => !text.startsWith("passage: ")),
  );
  const final = store.vectorStatus();
  assert.ok(final.present && final.passage === DEFAULT_PASSAGE_TEMPLATE);
});

test("a changed query template changes no stored vector and embeds nothing again", async (t) => {
  const { dir, home, store } = notes(t);
  await embedAll(store, embedHost(dir, { env: ENV }));
  const rows = JSON.stringify(vectorRows(home));
  const meta = JSON.stringify(vectorMeta(home));
  for (const queryTemplate of ["query: {text}", "", "Instruct: find the passage. Query: {text}"]) {
    const host = embedHost(dir, { env: { ...ENV, [EMBED_ENV.queryTemplate]: queryTemplate } });
    const result = await embedAll(store, host);
    assert.ok(result.state === "done" && result.embedded.documents === 0);
    assert.equal(host.fetches.length, 0);
  }
  assert.equal(JSON.stringify(vectorRows(home)), rows);
  assert.equal(JSON.stringify(vectorMeta(home)), meta);
});

test("an apply made for another passage template is stale, and a scan for one does not apply and says why", async (t) => {
  const { dir, home, store } = notes(t);
  const plan = store.planVectors({ ...STORED, passage: PASSAGE_T });
  const documents = plan.work.map((doc) => ({
    scope: doc.scope,
    docId: doc.docId,
    key: doc.key,
    vectors: doc.texts.map((text) => Float32Array.from(fakeVector(text))),
  }));
  assert.deepEqual(store.applyVectors({ model: MODEL, passage: "passage: {text}", documents }), {
    written: 0,
    chunks: 0,
    failed: 0,
    stale: 5,
  });
  assert.equal(vectorRows(home).length, 0);
  assert.equal(store.applyVectors({ model: MODEL, passage: PASSAGE_T, documents }).written, 5);

  const semantic = await prepareSemantic(embedHost(dir, { env: ENV }), { queries: ["bicycle"] });
  assert.ok(semantic !== undefined && !("skipped" in semantic));
  const found = store.search({ scopes: ["user"], maxTier: "open", queries: ["zzz"], semantic });
  assert.equal(found.semantic?.applied, true, "the template the vectors have gives the stage");
  const other = store.search({
    scopes: ["user"],
    maxTier: "open",
    queries: ["zzz"],
    semantic: { ...semantic, passage: "passage: {text}" },
  });
  assert.deepEqual(other.semantic, {
    applied: false,
    reason: "the vectors were made with another passage template (agent-whisker index embed makes them again)",
  });
  assert.deepEqual(other.hits, []);
  const none = store.search({
    scopes: ["user"],
    maxTier: "open",
    queries: ["zzz"],
    semantic: { ...semantic, passage: DEFAULT_PASSAGE_TEMPLATE },
  });
  assert.equal(none.semantic?.applied, false);
});

// ---------------------------------------------------------------------------
// What is still to embed, counted without writing
// ---------------------------------------------------------------------------

test("vectorPending counts what a plan would embed, for the model, the template and the tier, and writes nothing", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (const [name, text] of Object.entries(NOTES)) ingestScoped(store, dir, name, text);
  ingestScoped(store, dir, "diary", "# Diary\n\nMy bicycle was stolen today.\n", { tier: "personal" });
  ingestScoped(store, dir, "secret", "# Secret\n\nThe bicycle lock code.\n", { tier: "sensitive" });
  const open = { ...STORED, maxTier: "open" } as const;
  const personal = { ...STORED, maxTier: "personal" } as const;

  // No index yet: nothing is indexed, and counting makes neither file.
  assert.deepEqual(store.vectorPending(open), { documents: 0, chunks: 0 });
  assert.equal(existsSync(vectorsPath(home)), false);
  assert.equal(existsSync(indexPath(home)), false);

  store.syncIndex();
  assert.deepEqual(store.vectorPending(open), { documents: 4, chunks: 4 }, "the open notes");
  assert.deepEqual(
    store.vectorPending(personal),
    { documents: 5, chunks: 5 },
    "and the personal one; never the sensitive",
  );
  assert.equal(existsSync(vectorsPath(home)), false, "counting made no vectors.db");

  await embedAll(store, embedHost(dir));
  const rows = JSON.stringify(vectorRows(home));
  const meta = JSON.stringify(vectorMeta(home));
  assert.deepEqual(store.vectorPending(open), { documents: 0, chunks: 0 }, "nothing is left for the open tier");
  assert.deepEqual(
    store.vectorPending(personal),
    { documents: 1, chunks: 1 },
    "the personal note is, for a stage that sends it",
  );
  assert.deepEqual(store.vectorPending(open), store.planVectors(open).pending, "as a plan counts");

  // Another model, another passage template and another revision each count every stored row as missing.
  assert.deepEqual(store.vectorPending({ ...open, model: "another/model" }), { documents: 4, chunks: 4 });
  assert.deepEqual(store.vectorPending({ ...open, passage: PASSAGE_T }), { documents: 4, chunks: 4 });
  assert.equal(JSON.stringify(vectorRows(home)), rows, "no row was dropped by counting");
  assert.equal(JSON.stringify(vectorMeta(home)), meta, "and meta was not aligned");
  const db = new DatabaseSync(vectorsPath(home));
  db.prepare("UPDATE meta SET value = 'e0' WHERE key = 'embed_rev'").run();
  db.close();
  assert.deepEqual(store.vectorPending(open), { documents: 4, chunks: 4 });
  const restore = new DatabaseSync(vectorsPath(home));
  restore.prepare("UPDATE meta SET value = ? WHERE key = 'embed_rev'").run(EMBED_REV);
  restore.close();
  assert.deepEqual(store.vectorPending(open), { documents: 0, chunks: 0 });

  // A changed document is pending, and a document the endpoint refused for good is not.
  ingestScoped(store, dir, "compost", "# Compost\n\nCompost needs turning twice a week now.\n");
  store.syncIndex();
  assert.deepEqual(store.vectorPending(open), { documents: 1, chunks: 1 });
  const plan = store.planVectors(open);
  const failed = plan.work.map((doc) => ({ scope: doc.scope, docId: doc.docId, key: doc.key, failed: "HTTP 400" }));
  store.applyVectors({ model: MODEL, passage: DEFAULT_PASSAGE_TEMPLATE, documents: failed });
  assert.deepEqual(store.vectorPending(open), { documents: 0, chunks: 0 }, "a failed document is not tried again");
  assert.deepEqual(store.vectorPending(open), store.planVectors(open).pending);
});

test("vectorPending refuses what a plan refuses, and leaves a store that never embedded without a vectors.db", (t) => {
  const { home, store } = notes(t);
  throwsStoreError(() => store.vectorPending({ ...STORED, model: "" }), "InvalidArgument");
  throwsStoreError(() => store.vectorPending({ ...STORED, maxTier: "sensitive" as "open" }), "InvalidArgument");
  assert.deepEqual(store.vectorPending(STORED), { documents: 5, chunks: 5 });
  assert.equal(existsSync(vectorsPath(home)), false);
  assert.equal(existsSync(join(home, "derived", "vectors.db-wal")), false);
});
