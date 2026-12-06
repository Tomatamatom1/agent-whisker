// doctor's embed row, beside rerank: not configured is ok, and each of these is a warning with the one command or
// setting that fixes it: a refused configuration, an endpoint that does not answer, an endpoint that refuses a
// chunk-sized text, vectors of another model than the configured one, vectors made by other revisions, documents
// embedded from shortened text, documents the endpoint refused for good, indexed documents with no vector, and a
// vectors.db that cannot be read. doctor changes nothing: it never creates or aligns vectors.db. A fake
// endpoint answers (tests/helpers/fake-embed.ts); nothing reaches the network, and every store is in the temporary
// directory.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { CONCEPTS, NOTES, vectorMeta, vectorRows, vectorsPath } from "../core/vector-helpers.ts";
import { embedFetch, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, cli, dirAt, fileAt, initWithNotes, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

const BASE_ENV = { AGENT_WHISKER_RERANK: "off" };
const URL = TEST_EMBED_ENV.AGENT_WHISKER_EMBED_URL;
const AGAIN = "agent-whisker index embed makes them";

/**
 * A home with the four standard notes ingested and indexed (unless init is false) and a CLI on it with the stage
 * configured by env. other makes a host of other settings on the same home; row reads doctor's embed row through a
 * host (default: the main one) and checks that doctor changed no row of vectors.db.
 */
async function machine(t: TestContext, options: { init?: boolean; env?: Record<string, string> } = {}) {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  let answer: HostFetch = embedFetch({ concepts: CONCEPTS });
  const env = { ...BASE_ENV, ...(options.env ?? TEST_EMBED_ENV) };
  const host = fakeHost({ homeDir, env, fetch: (url, init) => answer(url, init) });
  const keyStore = memoryKeyStore();
  const run = (argv: readonly string[]) => cli(host, argv, { keyStore });
  if (options.init !== false) {
    await initWithNotes(run, homeDir, NOTES);
  }
  const row = async (as: typeof host = host) => {
    const rows = vectorRows(home);
    const meta = vectorMeta(home);
    const had = existsSync(vectorsPath(home));
    const result = await cli(as, ["doctor", "--json"], { keyStore });
    const checks = (jsonOf(result) as { checks: { id: string; status: string; detail: string }[] }).checks;
    assert.deepEqual(
      checks.slice(-2).map((check) => check.id),
      ["rerank", "embed"],
      "embed follows rerank",
    );
    assert.deepEqual(vectorRows(home), rows, "doctor changed no vector row");
    assert.deepEqual(vectorMeta(home), meta, "doctor changed no meta row");
    assert.equal(existsSync(vectorsPath(home)), had, "doctor made no vectors.db");
    return checks.at(-1) as { id: string; status: string; detail: string };
  };
  const other = (env: Record<string, string>) =>
    fakeHost({ homeDir, env: { ...BASE_ENV, ...env }, fetch: (url, init) => answer(url, init) });
  return { homeDir, home, host, run, row, other, endpoint: (fetch: HostFetch) => (answer = fetch) };
}

test("not configured is ok in a few words, sends nothing and makes no vectors.db", async (t) => {
  const { row, host, home } = await machine(t, { env: {} });
  assert.deepEqual(await row(), { id: "embed", status: "ok", detail: "not configured" });
  assert.equal(host.fetches.length, 0);
  assert.equal(existsSync(vectorsPath(home)), false);
});

test("a refused configuration is a warning that names the setting, and sends nothing", async (t) => {
  const { row, other } = await machine(t);
  const local = other({
    ...TEST_EMBED_ENV,
    AGENT_WHISKER_EMBED_LOCAL: "on",
    AGENT_WHISKER_EMBED_URL: "https://embed.test/v1",
  });
  assert.deepEqual(await row(local), {
    id: "embed",
    status: "warn",
    detail:
      "AGENT_WHISKER_EMBED_LOCAL lets personal documents go only to a loopback address, and https://embed.test/v1 is not one; search stays lexical until it is fixed",
  });
  const half = other({ AGENT_WHISKER_EMBED_URL: URL });
  const found = await row(half);
  assert.equal(found.status, "warn");
  assert.match(
    found.detail,
    /^AGENT_WHISKER_EMBED_MODEL is not set; it and AGENT_WHISKER_EMBED_URL go together; search stays lexical/,
  );
  assert.equal(local.fetches.length + half.fetches.length, 0);
});

test("an endpoint that does not answer is a warning with its address, the reason and where to look, and no command that cannot work yet", async (t) => {
  const { row, endpoint } = await machine(t);
  endpoint(embedFetch({ reply: () => "refuse" }));
  assert.deepEqual(await row(), {
    id: "embed",
    status: "warn",
    detail: `test/embed at ${URL}: the embedding endpoint is unreachable (ECONNREFUSED); check that the server runs and that AGENT_WHISKER_EMBED_URL and AGENT_WHISKER_EMBED_MODEL are right; no vectors yet for 4 indexed documents`,
  });
  endpoint(embedFetch({ reply: () => ({ status: 404 }) }));
  const missing = await row();
  assert.equal(missing.status, "warn");
  assert.match(
    missing.detail,
    /^test\/embed at http:\/\/127\.0\.0\.1:18400\/v1\/embeddings: the embedding endpoint has no such model or path \(HTTP 404\); check that/,
  );
});

test("an endpoint that answers on a data directory that is not a store says only that, in ok", async (t) => {
  const { row, home } = await machine(t, { init: false });
  assert.deepEqual(await row(), { id: "embed", status: "ok", detail: "test/embed: 0 ms" });
  assert.equal(existsSync(home), false, "doctor made no data directory");
});

test("vectors: none yet, all embedded, and documents that came after are named with the command", async (t) => {
  const { row, run, homeDir } = await machine(t);
  const none = await row();
  assert.deepEqual(none, {
    id: "embed",
    status: "warn",
    detail: `test/embed: 0 ms; no vectors yet for 4 indexed documents; ${AGAIN}`,
  });
  assertExit(await run(["index", "embed"]), 0, "index embed");
  assert.deepEqual(await row(), { id: "embed", status: "ok", detail: "test/embed: 0 ms; 4 documents embedded" });

  fileAt(join(homeDir, "notes", "extra.md"), "# Extra\n\nA fifth note about bicycle lamps.\n");
  assertExit(await run(["ingest", "notes"]), 0, "ingest the fifth");
  assertExit(await run(["index"]), 0, "index");
  assert.deepEqual(await row(), {
    id: "embed",
    status: "warn",
    detail: `test/embed: 0 ms; 1 indexed document to embed; ${AGAIN}`,
  });
  assertExit(await run(["index", "embed"]), 0, "index embed again");
  assert.deepEqual(await row(), { id: "embed", status: "ok", detail: "test/embed: 0 ms; 5 documents embedded" });
});

test("vectors of another model, or made by other revisions, are a warning, and doctor leaves them alone", async (t) => {
  const { row, run, other, home } = await machine(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");

  const changed = other({ ...TEST_EMBED_ENV, AGENT_WHISKER_EMBED_MODEL: "test/other" });
  assert.deepEqual(await row(changed), {
    id: "embed",
    status: "warn",
    detail: `test/other: 0 ms; the vectors are of test/embed, not test/other, so search ignores them; ${AGAIN} again`,
  });
  assert.equal(vectorMeta(home).model, "test/embed", "doctor did not align meta with the other model");

  const db = new DatabaseSync(vectorsPath(home));
  db.exec("UPDATE meta SET value = 'e0' WHERE key = 'embed_rev'");
  db.close();
  assert.deepEqual(await row(), {
    id: "embed",
    status: "warn",
    detail: `test/embed: 0 ms; the vectors were made by other revisions of the code, so search ignores them; ${AGAIN} again`,
  });
});

test("documents the endpoint refused for good are named, and not counted again as missing", async (t) => {
  const { row, run, endpoint } = await machine(t);
  endpoint(
    embedFetch({
      concepts: CONCEPTS,
      reply: (request) => (request.input.some((text) => text.startsWith("Lantern")) ? { status: 400 } : "vectors"),
    }),
  );
  const embedded = await run(["index", "embed"]);
  assertExit(embedded, 0, "index embed with one document refused");
  assert.match(
    embedded.stdout,
    /^embedded 3 documents \(3 chunks\) with test\/embed in 0\.0 s\n1 document could not be embedded \(recorded as failed; agent-whisker index embed --retry tries again\)\nnothing is pending\n$/,
  );
  assert.deepEqual(await row(), {
    id: "embed",
    status: "warn",
    detail:
      "test/embed: 0 ms; 1 document could not be embedded (found by words alone); agent-whisker index embed --retry tries it again",
  });
  endpoint(embedFetch({ reply: () => "refuse" }));
  assert.match(
    (await row()).detail,
    /; 1 document could not be embedded \(found by words alone\)$/,
    "no command while it is down",
  );
});

test("an endpoint that refuses a chunk-sized text is a warning before and after embedding, and once it takes whole chunks the shortened documents name --retry", async (t) => {
  const { row, run, endpoint } = await machine(t);
  const REFUSES = `the endpoint refuses a chunk-sized text (the embedding endpoint answered HTTP 500), so long chunks are embedded from their first part: give the server a larger batch and context, then run agent-whisker index embed --retry`;
  endpoint(
    embedFetch({
      concepts: CONCEPTS,
      reply: (request) => (request.input.some((text) => [...text].length > 60) ? { status: 500 } : "vectors"),
    }),
  );
  assert.deepEqual(await row(), {
    id: "embed",
    status: "warn",
    detail: `test/embed: 0 ms; ${REFUSES}; no vectors yet for 4 indexed documents; ${AGAIN}`,
  });
  assertExit(await run(["index", "embed"]), 0, "index embed");
  assert.deepEqual(await row(), {
    id: "embed",
    status: "warn",
    detail: `test/embed: 0 ms; ${REFUSES}; 4 documents embedded from shortened text`,
  });

  endpoint(embedFetch({ concepts: CONCEPTS }));
  assert.deepEqual(await row(), {
    id: "embed",
    status: "warn",
    detail:
      "test/embed: 0 ms; 4 documents embedded from shortened text; agent-whisker index embed --retry embeds them whole",
  });
  assertExit(await run(["index", "embed", "--retry"]), 0, "index embed --retry");
  assert.deepEqual(await row(), { id: "embed", status: "ok", detail: "test/embed: 0 ms; 4 documents embedded" });
});

test("documents of a tier the stage never sends are not counted as missing, so the row does not warn for ever", async (t) => {
  const { row, run, homeDir, other, home } = await machine(t);
  fileAt(join(homeDir, "private", "diary.md"), "# Diary\n\nA personal note about the bicycle.\n");
  assertExit(await run(["ingest", "private", "--tier", "personal"]), 0, "ingest personal");
  assertExit(await run(["index"]), 0, "index");
  assert.deepEqual(await row(), {
    id: "embed",
    status: "warn",
    detail: `test/embed: 0 ms; no vectors yet for 4 indexed documents; ${AGAIN}`,
  });
  assertExit(await run(["index", "embed"]), 0, "index embed");
  assert.deepEqual(await row(), { id: "embed", status: "ok", detail: "test/embed: 0 ms; 4 documents embedded" });
  const local = other({ ...TEST_EMBED_ENV, AGENT_WHISKER_EMBED_LOCAL: "on" });
  assert.deepEqual(await row(local), {
    id: "embed",
    status: "warn",
    detail: `test/embed: 0 ms; 1 indexed document to embed; ${AGAIN}`,
  });
  assertExit(
    await cli(local, ["index", "embed"], { keyStore: memoryKeyStore() }),
    0,
    "index embed with the tier widened",
  );
  assert.deepEqual(await row(local), {
    id: "embed",
    status: "ok",
    detail: "test/embed: 0 ms; 5 documents embedded",
  });
  assert.equal((await row()).status, "ok");
  assert.equal(vectorRows(home).length, 5, "doctor drops nothing");
});

test("a passage template other than the one the vectors were made with is a warning, the other way round too, and a query template is not", async (t) => {
  const { row, run, other, home } = await machine(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const withTemplate = other({ ...TEST_EMBED_ENV, AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "passage: {text}" });
  assert.deepEqual(await row(withTemplate), {
    id: "embed",
    status: "warn",
    detail: `test/embed: 0 ms; the vectors were made with another passage template than AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE gives, so search ignores them; ${AGAIN} again`,
  });
  assert.equal("passage" in vectorMeta(home), false, "doctor did not align meta with the other template");
  assertExit(
    await cli(withTemplate, ["index", "embed"], { keyStore: memoryKeyStore() }),
    0,
    "index embed with a template",
  );
  assert.equal(vectorMeta(home).passage, "passage: {text}");
  assert.equal((await row(withTemplate)).detail, "test/embed: 0 ms; 4 documents embedded");
  assert.match((await row()).detail, /another passage template/);
  const query = other({
    ...TEST_EMBED_ENV,
    AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "passage: {text}",
    AGENT_WHISKER_EMBED_QUERY_TEMPLATE: "query: {text}",
  });
  assert.deepEqual(await row(query), { id: "embed", status: "ok", detail: "test/embed: 0 ms; 4 documents embedded" });
});

test("a refused template is a warning that names its variable, and sends nothing", async (t) => {
  const { row, other } = await machine(t);
  const bad = other({ ...TEST_EMBED_ENV, AGENT_WHISKER_EMBED_QUERY_TEMPLATE: "{title} {text}" });
  assert.deepEqual(await row(bad), {
    id: "embed",
    status: "warn",
    detail:
      "AGENT_WHISKER_EMBED_QUERY_TEMPLATE must not contain {title}: a query has no heading; search stays lexical until it is fixed",
  });
  const alone = other({ AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "title: {title} | text: {text}" });
  assert.match(
    (await row(alone)).detail,
    /^AGENT_WHISKER_EMBED_URL is not set; it and AGENT_WHISKER_EMBED_MODEL go together/,
  );
  assert.equal(bad.fetches.length + alone.fetches.length, 0);
});

test("an embedding URL that is plain http to another machine is a warning, as a rerank URL is; loopback and https are not", async (t) => {
  const { row, other, endpoint } = await machine(t);
  endpoint(embedFetch({ concepts: CONCEPTS }));
  const lan = other({ ...TEST_EMBED_ENV, AGENT_WHISKER_EMBED_URL: "http://192.168.1.20:8080/v1/embeddings?x=1" });
  const found = await row(lan);
  assert.equal(found.status, "warn");
  assert.match(
    found.detail,
    /; the embedding address http:\/\/192\.168\.1\.20:8080 is plain http to another machine, so queries and document text travel unencrypted; an https or loopback address avoids that$/,
  );
  assert.doesNotMatch(found.detail, /x=1|\/v1\/embeddings/, "the origin only");
  for (const url of [
    "https://embed.example.com/v1/embeddings",
    "http://localhost:8080/v1/embeddings",
    "http://[::1]:8080/v1",
  ]) {
    const fine = await row(other({ ...TEST_EMBED_ENV, AGENT_WHISKER_EMBED_URL: url }));
    assert.doesNotMatch(fine.detail, /plain http/, url);
  }
});

test("a vectors.db that cannot be read is a warning with the error, which names the repair", async (t) => {
  const { run, home } = await machine(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  writeFileSync(vectorsPath(home), "this is not a SQLite database at all, only text\n".repeat(400));
  const found = await (async () => {
    const result = await run(["doctor", "--json"]);
    const checks = (jsonOf(result) as { checks: { id: string; status: string; detail: string }[] }).checks;
    return checks.at(-1);
  })();
  assert.equal(found?.id, "embed");
  assert.equal(found?.status, "warn");
  assert.match(
    found?.detail ?? "",
    /^test\/embed: 0 ms; the vectors cannot be read: Corrupt: .*vectors\.db.*agent-whisker index repair/,
  );
});
