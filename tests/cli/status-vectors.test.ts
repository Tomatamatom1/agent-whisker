// `agent-whisker status` and the semantic stage's vectors: one short line under the index when the store has embedded
// (the model, the documents embedded of the documents indexed), and a `vectors` object in --json, the one `index status
// --json` has; neither for a store that never embedded, so its output is what it was. A vectors.db that cannot be read
// leaves the vectors out and nothing else (doctor's embed row says what is wrong). A fake endpoint answers
// (tests/helpers/fake-embed.ts); nothing reaches the network, and every store is in the temporary directory.
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { CONCEPTS, NOTES, vectorsPath } from "../core/vector-helpers.ts";
import { embedFetch, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, cli, dirAt, initWithNotes, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

/** A home with the four standard notes ingested and indexed, and a CLI on it with the stage configured. */
async function machine(t: TestContext, options: { reply?: Parameters<typeof embedFetch>[0] } = {}) {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const host = fakeHost({
    homeDir,
    env: { AGENT_WHISKER_RERANK: "off", ...TEST_EMBED_ENV },
    fetch: embedFetch({ concepts: CONCEPTS, ...options.reply }),
  });
  const keyStore = memoryKeyStore();
  const run = (argv: readonly string[]) => cli(host, argv, { keyStore });
  await initWithNotes(run, homeDir, NOTES, { deviceId: "demo-laptop" });
  return { home: join(homeDir, ".agent-whisker"), run };
}

/** A line of text status: the name padded to 13 characters, then the value. */
const row = (label: string, value: string) => `${label.padEnd(13)}${value}`;

type Json = Record<string, unknown> & { vectors?: unknown; index: unknown; error: unknown };

test("a store that never embedded has no vectors row and no vectors field, and status makes no vectors.db", async (t) => {
  const { home, run } = await machine(t);
  const text = await run(["status"]);
  assertExit(text, 0, "status");
  assert.deepEqual(
    text.stdout.split("\n").map((line) => line.slice(0, 13).trim()),
    ["home", "initialised", "device", "project", "index", "service", ""],
  );
  const json = jsonOf(await run(["status", "--json"])) as Json;
  assert.deepEqual(Object.keys(json), [
    "schema",
    "home",
    "initialised",
    "device",
    "project",
    "index",
    "service",
    "error",
  ]);
  assert.equal(existsSync(vectorsPath(home)), false, "status made no vectors.db");
});

test("a vectors.db no plan has touched reads as no vectors: index status and status print what they print without the file", async (t) => {
  const { home, run } = await machine(t);
  const outputs = async () =>
    Promise.all(
      [["index", "status"], ["index", "status", "--json"], ["status"], ["status", "--json"]].map(
        async (argv) => (await run(argv)).stdout,
      ),
    );
  const without = await outputs();
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const db = new DatabaseSync(vectorsPath(home));
  db.exec("DELETE FROM doc_vectors; DELETE FROM meta;");
  db.close();
  assert.deepEqual(await outputs(), without);
});

test("after index embed, a vectors row follows the index row, and --json has the vectors object between index and service", async (t) => {
  const { run } = await machine(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const text = (await run(["status"])).stdout.split("\n");
  assert.equal(text[4], row("index", "4 indexed documents, 0 failed, last sync finished"));
  assert.equal(text[5], row("vectors", "test/embed, 4 documents embedded"));
  assert.match(text[6] ?? "", /^service /);

  const json = jsonOf(await run(["status", "--json"])) as Json;
  assert.deepEqual(Object.keys(json), [
    "schema",
    "home",
    "initialised",
    "device",
    "project",
    "index",
    "vectors",
    "service",
    "error",
  ]);
  assert.deepEqual(json.vectors, {
    present: true,
    model: "test/embed",
    passage: "{title}\n{text}",
    dims: 32,
    current: true,
    documents: 4,
    chunks: 4,
    shortened: 0,
    failed: 0,
  });
  const same = jsonOf(await run(["index", "status", "--json"])) as { vectors: unknown };
  assert.deepEqual(json.vectors, same.vectors, "the same object index status --json has");
});

test("the row names the documents the endpoint refused, and vectors made by other revisions", async (t) => {
  const { home, run } = await machine(t, {
    reply: {
      reply: (request) => (request.input.some((text) => text.startsWith("Lantern")) ? { status: 400 } : "vectors"),
    },
  });
  assertExit(await run(["index", "embed"]), 0, "index embed with one document refused");
  assert.equal(
    (await run(["status"])).stdout.split("\n")[5],
    row("vectors", "test/embed, 3 documents embedded, 1 failed"),
  );

  const db = new DatabaseSync(vectorsPath(home));
  db.exec("UPDATE meta SET value = 'e0' WHERE key = 'chunker_rev'");
  db.close();
  assert.equal(
    (await run(["status"])).stdout.split("\n")[5],
    row(
      "vectors",
      "test/embed, 3 documents embedded, 4 to embed, 1 failed, made by other revisions, so search ignores them",
    ),
  );
});

test("the row and index status name the documents embedded from shortened text, and both --json have the count", async (t) => {
  const { run } = await machine(t, {
    reply: {
      reply: (request) =>
        request.input.some((text) => text.startsWith("Lantern") && [...text].length > 30) ? { status: 500 } : "vectors",
    },
  });
  assertExit(await run(["index", "embed"]), 0, "index embed with one document shortened");
  assert.equal(
    (await run(["status"])).stdout.split("\n")[5],
    row("vectors", "test/embed, 4 documents embedded, 1 shortened"),
  );
  assert.match(
    (await run(["index", "status"])).stdout,
    /\nvectors: test\/embed, 32 dimensions, 4 documents \(4 chunks\), 1 shortened, 0 failed\n$/,
  );
  for (const argv of [
    ["status", "--json"],
    ["index", "status", "--json"],
  ]) {
    const vectors = (jsonOf(await run(argv)) as { vectors: Record<string, unknown> }).vectors;
    assert.deepEqual([vectors.documents, vectors.shortened, vectors.failed], [4, 1, 0], argv.join(" "));
  }
});

test("the row gives the embedded count whether or not the index is there", async (t) => {
  const { home, run } = await machine(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  rmSync(join(home, "derived", "index.db"));
  const lost = (await run(["status"])).stdout.split("\n");
  assert.equal(lost[4], row("index", "none"));
  assert.equal(lost[5], row("vectors", "test/embed, 4 documents embedded"));
});

test("a vectors.db that cannot be read is left out and is not an error, and the device and the index stay", async (t) => {
  const { home, run } = await machine(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  writeFileSync(vectorsPath(home), "this is not a SQLite database at all, only text\n".repeat(400));
  const damaged = await run(["status", "--json"]);
  assertExit(damaged, 0, "status with a damaged vectors.db");
  const json = jsonOf(damaged) as Json;
  assert.equal(json.error, null);
  assert.equal("vectors" in json, false);
  assert.equal(json.device, "demo-laptop");
  assert.deepEqual(json.index, { documents: 4, failed: 0, finished: true });
});
