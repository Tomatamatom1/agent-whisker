// The two embedding templates through the command line: what `index embed` sends for each chunk and `search` for the
// query, the passage template on `index status` (a line when it is not the default, always in --json), the refusals,
// and what `status` says is still to embed. A fake endpoint answers every request (tests/helpers/fake-embed.ts);
// nothing reaches the network, and every store is in the temporary directory.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { CONCEPTS, NOTES } from "../core/vector-helpers.ts";
import { embedFetch, embedRequests, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { assertExit, cli, dirAt, fileAt, hostTracker, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

const QUERY_T = "task: search result | query: {text}";
const PASSAGE_T = "title: {title} | text: {text}";
const TEMPLATES = {
  AGENT_WHISKER_EMBED_QUERY_TEMPLATE: QUERY_T,
  AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: PASSAGE_T,
};
const BASE_ENV = { AGENT_WHISKER_RERANK: "off" };

/** A home with the four notes and one that says placeholder words, ingested, with the stage set by env. */
async function setup(t: TestContext, env: Record<string, string> = TEST_EMBED_ENV) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir, env: { ...BASE_ENV, ...env }, fetch: embedFetch({ concepts: CONCEPTS }) });
  const keyStore = memoryKeyStore();
  const run = (argv: readonly string[]) => cli(host, argv, { keyStore });
  /** Another invocation on the same home with other settings, sharing the endpoint's record by its own host. */
  const as = (other: Record<string, string>) => {
    const next = hosts.host({ homeDir, env: { ...BASE_ENV, ...other }, fetch: embedFetch({ concepts: CONCEPTS }) });
    return { host: next, run: (argv: readonly string[]) => cli(next, argv, { keyStore }) };
  };
  assertExit(await run(["init"]), 0, "init");
  for (const [name, text] of Object.entries(NOTES)) fileAt(join(homeDir, "notes", `${name}.md`), text);
  fileAt(
    join(homeDir, "notes", "braces.md"),
    "# Template Words\n\nA note that says {title} and {text} and $& in its body.\n",
  );
  assertExit(await run(["ingest", "notes"]), 0, "ingest");
  return { homeDir, host, hosts, run, as };
}

test("index embed sends each chunk through the passage template, and a note that says {title} and {text} keeps its words", async (t) => {
  const { host, run, hosts } = await setup(t, { ...TEST_EMBED_ENV, ...TEMPLATES });
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const sent = embedRequests(host).flatMap((request) => request.input);
  assert.equal(sent.length, 5);
  assert.ok(sent.every((text) => text.startsWith("title: ") && text.includes(" | text: ")));
  const braces = sent.filter((text) => text.includes("A note that says"));
  assert.equal(braces.length, 1);
  assert.match(
    braces[0] ?? "",
    /^title: Template Words \/ braces \/ Template Words \| text: # Template Words\n\nA note that says \{title\} and \{text\} and \$& in its body\.\n$/,
  );
  hosts.assertAll();
});

test("search sends the query through the query template, and says so when the vectors were made with another passage template", async (t) => {
  const { host, run, as, hosts } = await setup(t, { ...TEST_EMBED_ENV, ...TEMPLATES });
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const found = await run(["search", "自行车", "--no-rerank", "--json"]);
  assertExit(found, 0, "search");
  assert.deepEqual(embedRequests(host).at(-1)?.input, [`task: search result | query: 自行车`]);
  const result = jsonOf(found) as { semantic: { applied: boolean }; hits: { source: string }[] };
  assert.equal(result.semantic.applied, true);
  assert.equal(result.hits[0]?.source, "notes/bicycle.md");

  const other = as({ ...TEST_EMBED_ENV, ...TEMPLATES, AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "passage: {text}" });
  const stale = await other.run(["search", "自行车", "--no-rerank"]);
  assertExit(stale, 0, "search with another passage template");
  assert.match(
    stale.stdout,
    /note: semantic search not applied: the vectors were made with another passage template \(agent-whisker index embed makes them again\)\n$/,
  );
  hosts.assertAll();
});

test("a changed passage template embeds every document again with the new text, and a changed query template embeds nothing", async (t) => {
  const { run, as, hosts } = await setup(t, { ...TEST_EMBED_ENV, ...TEMPLATES });
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const query = as({ ...TEST_EMBED_ENV, ...TEMPLATES, AGENT_WHISKER_EMBED_QUERY_TEMPLATE: "q: {text}" });
  const same = await query.run(["index", "embed", "--json"]);
  assertExit(same, 0, "index embed with another query template");
  assert.deepEqual((jsonOf(same) as { embedded: unknown }).embedded, { documents: 0, chunks: 0 });
  assert.equal(query.host.fetches.length, 0, "nothing is sent");

  const passage = as({ ...TEST_EMBED_ENV, ...TEMPLATES, AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "passage: {text}" });
  const again = await passage.run(["index", "embed", "--json"]);
  assertExit(again, 0, "index embed with another passage template");
  assert.deepEqual((jsonOf(again) as { embedded: unknown }).embedded, { documents: 5, chunks: 5 });
  assert.ok(
    embedRequests(passage.host)
      .flatMap((request) => request.input)
      .every((text) => text.startsWith("passage: ")),
  );
  hosts.assertAll();
});

test("index status names the passage template on its vectors line only when it is not the default, and --json always has it", async (t) => {
  const plain = await setup(t);
  assertExit(await plain.run(["index", "embed"]), 0, "index embed");
  const text = await plain.run(["index", "status"]);
  assert.match(text.stdout, /\nvectors: test\/embed, 32 dimensions, 5 documents \(5 chunks\), 0 failed\n$/);
  assert.doesNotMatch(text.stdout, /passage/);
  const json = jsonOf(await plain.run(["index", "status", "--json"])) as { vectors: { passage: string } };
  assert.equal(json.vectors.passage, "{title}\n{text}");

  const custom = await setup(t, { ...TEST_EMBED_ENV, ...TEMPLATES });
  assertExit(await custom.run(["index", "embed"]), 0, "index embed with templates");
  const named = await custom.run(["index", "status"]);
  assert.match(
    named.stdout,
    /\nvectors: test\/embed, 32 dimensions, 5 documents \(5 chunks\), 0 failed, passage template "title: \{title\} \| text: \{text\}"\n$/,
  );
  const named_json = jsonOf(await custom.run(["index", "status", "--json"])) as { vectors: { passage: string } };
  assert.equal(named_json.vectors.passage, PASSAGE_T);
  const statusRow = async (r: typeof custom.run) =>
    (await r(["status"])).stdout.split("\n").find((line) => line.startsWith("vectors"));
  assert.equal(await statusRow(plain.run), `${"vectors".padEnd(13)}test/embed, 5 documents embedded`);
  assert.equal(
    await statusRow(custom.run),
    `${"vectors".padEnd(13)}test/embed, 5 documents embedded, passage template "title: {title} | text: {text}"`,
  );
  plain.hosts.assertAll();
  custom.hosts.assertAll();
});

test("a template that cannot work stops index embed with its variable's name, and nothing is sent", async (t) => {
  for (const [name, template, reason] of [
    ["AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE", "title: {title}", "must contain {text} exactly once"],
    ["AGENT_WHISKER_EMBED_QUERY_TEMPLATE", "{title}: {text}", "must not contain {title}: a query has no heading"],
    ["AGENT_WHISKER_EMBED_QUERY_TEMPLATE", "{text} {text}", "must contain {text} exactly once"],
  ] as const) {
    const { run, host, hosts } = await setup(t, { ...TEST_EMBED_ENV, [name]: template });
    const refused = await run(["index", "embed"]);
    assert.notEqual(refused.code, 0, `${name}=${template}`);
    assert.match(refused.stderr, new RegExp(`${name} ${reason.replace(/[{}]/g, "\\$&")}`));
    assert.equal(host.fetches.length, 0);
    hosts.assertAll();
  }
});

test("status counts only what the stage would send as still to embed", async (t) => {
  const { homeDir, run, as, hosts } = await setup(t);
  fileAt(join(homeDir, "private", "diary.md"), "# Diary\n\nA personal note about the bicycle.\n");
  assertExit(await run(["ingest", "private", "--tier", "personal"]), 0, "ingest personal");
  assertExit(await run(["index"]), 0, "index");
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const row = async (r: typeof run) =>
    (await r(["status"])).stdout.split("\n").find((line) => line.startsWith("vectors"));
  assert.equal(
    await row(run),
    `${"vectors".padEnd(13)}test/embed, 5 documents embedded`,
    "the personal note is not waited for",
  );

  const local = as({ ...TEST_EMBED_ENV, AGENT_WHISKER_EMBED_LOCAL: "on" });
  assert.equal(await row(local.run), `${"vectors".padEnd(13)}test/embed, 5 documents embedded, 1 to embed`);
  assertExit(await local.run(["index", "embed"]), 0, "index embed with the tier widened");
  assert.equal(await row(local.run), `${"vectors".padEnd(13)}test/embed, 6 documents embedded`);

  const custom = as({ ...TEST_EMBED_ENV, ...TEMPLATES });
  assert.equal(
    await row(custom.run),
    `${"vectors".padEnd(13)}test/embed, 6 documents embedded, 5 to embed`,
    "another passage template leaves every document to embed",
  );
  hosts.assertAll();
});
