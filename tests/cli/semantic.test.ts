// CLI indexing and search use disposable stores and fake embedding and scoring endpoints.
import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { CONCEPTS, NOTES } from "../core/vector-helpers.ts";
import { embedFetch, embedRequests, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { rankFetch, TEST_RANK_ENV } from "../helpers/fake-gateway.ts";
import { assertExit, cli, dirAt, hostTracker, initWithNotes, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

const BASE_ENV = { AGENT_WHISKER_RERANK: "off" };

/** A home with the stage configured (or not), the four notes ingested in the user scope, and its tracker. */
async function setup(
  t: TestContext,
  options: { fetch?: HostFetch; env?: Record<string, string>; init?: boolean } = {},
) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({
    homeDir,
    env: { ...BASE_ENV, ...(options.env ?? TEST_EMBED_ENV) },
    fetch: options.fetch ?? embedFetch({ concepts: CONCEPTS }),
  });
  const keyStore = memoryKeyStore();
  const run = (argv: readonly string[]) => cli(host, argv, { keyStore });
  if (options.init !== false) {
    await initWithNotes(run, homeDir, NOTES, { indexed: false });
  }
  return { root, homeDir, home: join(homeDir, ".agent-whisker"), host, hosts, run };
}

test("index embed makes the vectors of what the index holds, catching the index up first, and a second run has nothing to do", async (t) => {
  const { host, hosts, run, home } = await setup(t);
  const done = await run(["index", "embed"]);
  assertExit(done, 0, "index embed");
  assert.equal(done.stderr, "");
  assert.equal(done.stdout, "embedded 4 documents (4 chunks) with test/embed in 0.0 s\nnothing is pending\n");
  assert.equal(existsSync(join(home, "derived", "vectors.db")), true);
  const sent = embedRequests(host).flatMap((request) => request.input);
  assert.equal(sent.length, 4);
  assert.ok(
    sent.every((text) => text.includes(" / ")),
    "each text opens with its heading line",
  );

  const again = await run(["index", "embed", "--json"]);
  assertExit(again, 0, "second index embed");
  assert.deepEqual(jsonOf(again), {
    state: "done",
    model: "test/embed",
    embedded: { documents: 0, chunks: 0 },
    shortened: 0,
    failed: 0,
    pending: { documents: 0, chunks: 0 },
    ms: 0,
  });
  assert.equal(embedRequests(host).flatMap((request) => request.input).length, 4, "nothing more was sent");
  hosts.assertAll();
});

test("index embed says what it cannot do: not configured and refused are usage errors, a missing store is 3", async (t) => {
  const quiet = await setup(t, { env: {} });
  const none = await quiet.run(["index", "embed"]);
  assertExit(none, 2, "not configured");
  assert.match(
    none.stderr,
    /^error: Usage: embedding is not configured: set AGENT_WHISKER_EMBED_URL and AGENT_WHISKER_EMBED_MODEL\n/,
  );
  assert.equal(quiet.host.fetches.length, 0);
  assert.equal(existsSync(join(quiet.home, "derived", "vectors.db")), false);

  const wrong = await setup(t, {
    env: { ...TEST_EMBED_ENV, AGENT_WHISKER_EMBED_LOCAL: "on", AGENT_WHISKER_EMBED_URL: "https://embed.test/v1" },
  });
  const refused = await wrong.run(["index", "embed"]);
  assertExit(refused, 2, "refused");
  assert.match(
    refused.stderr,
    /^error: Usage: AGENT_WHISKER_EMBED_LOCAL lets personal documents go only to a loopback address, and https:\/\/embed\.test\/v1 is not one\n/,
  );
  assert.equal(wrong.host.fetches.length, 0);

  const missing = await setup(t, { init: false });
  const absent = await missing.run(["index", "embed"]);
  assertExit(absent, 3, "no store");
  assert.match(absent.stderr, /^error: NotAStore: /);
  assert.equal(missing.host.fetches.length, 0);

  const combined = await quiet.run(["index", "embed", "--rebuild"]);
  assertExit(combined, 2, "combined with rebuild");
  assert.match(combined.stderr, /embed cannot be combined with status or rebuild/);
  for (const made of [quiet, wrong, missing]) made.hosts.assertAll();
});

test("index embed against an endpoint that is down prints what is pending and exits 1, and what it made stays", async (t) => {
  let down = true;
  const inner = embedFetch({ concepts: CONCEPTS });
  const { run, host, hosts } = await setup(t, {
    fetch: (url, init) => (down ? embedFetch({ reply: () => "refuse" })(url, init) : inner(url, init)),
  });
  const failed = await run(["index", "embed"]);
  assertExit(failed, 1, "index embed with the endpoint down");
  assert.equal(
    failed.stdout,
    [
      "embedded 0 documents (0 chunks) with test/embed in 0.0 s",
      "the embedding endpoint failed: the embedding endpoint is unreachable (ECONNREFUSED)",
      "pending: 4 documents (4 chunks); run agent-whisker index embed again to go on",
      "",
    ].join("\n"),
  );
  const json = jsonOf(await run(["index", "embed", "--json"])) as { state: string; reason: string; pending: unknown };
  assert.equal(json.state, "failed");
  assert.match(json.reason, /unreachable \(ECONNREFUSED\)/);
  assert.deepEqual(json.pending, { documents: 4, chunks: 4 });

  down = false;
  assertExit(await run(["index", "embed"]), 0, "index embed with the endpoint back");
  assert.ok(host.fetches.length > 0);
  hosts.assertAll();
});

test("index embed names what it shortened and what failed with --retry, which embeds them again, and --retry goes only with embed", async (t) => {
  let mended = false;
  const whole = embedFetch({ concepts: CONCEPTS });
  const refusing = embedFetch({
    concepts: CONCEPTS,
    reply: (request) =>
      request.input.some((text) => text.startsWith("Lantern"))
        ? { status: 400 }
        : request.input.some((text) => text.startsWith("Bicycle") && [...text].length > 40)
          ? { status: 500 }
          : "vectors",
  });
  const { run, hosts } = await setup(t, { fetch: (url, init) => (mended ? whole : refusing)(url, init) });
  const first = await run(["index", "embed"]);
  assertExit(first, 0, "index embed against an endpoint that refuses two documents");
  assert.equal(
    first.stdout,
    [
      "embedded 3 documents (3 chunks) with test/embed in 0.0 s",
      "1 document embedded from shortened text, as the endpoint would not take a whole chunk: give it a larger batch and context, then run agent-whisker index embed --retry",
      "1 document could not be embedded (recorded as failed; agent-whisker index embed --retry tries again)",
      "nothing is pending",
      "",
    ].join("\n"),
  );
  assert.match(
    (await run(["index", "status"])).stdout,
    /\nvectors: test\/embed, 32 dimensions, 3 documents \(3 chunks\), 1 shortened, 1 failed\n$/,
  );

  mended = true;
  const plain = jsonOf(await run(["index", "embed", "--json"])) as { embedded: { documents: number } };
  assert.equal(plain.embedded.documents, 0, "without --retry neither is made again");
  const again = await run(["index", "embed", "--retry", "--json"]);
  assertExit(again, 0, "index embed --retry");
  const result = jsonOf(again) as { state: string; embedded: unknown; shortened: number; failed: number };
  assert.deepEqual(
    [result.state, result.embedded, result.shortened, result.failed],
    ["done", { documents: 2, chunks: 2 }, 0, 0],
  );
  const vectors = (jsonOf(await run(["index", "status", "--json"])) as { vectors: Record<string, number> }).vectors;
  assert.deepEqual([vectors.documents, vectors.shortened, vectors.failed], [4, 0, 0]);
  assert.match(
    (await run(["index", "status"])).stdout,
    /\nvectors: test\/embed, 32 dimensions, 4 documents \(4 chunks\), 0 failed\n$/,
  );

  for (const argv of [
    ["index", "status", "--retry"],
    ["index", "--retry"],
    ["index", "repair", "--retry"],
  ]) {
    const misused = await run(argv);
    assertExit(misused, 2, argv.join(" "));
    assert.match(misused.stderr, /--retry goes only with index embed/);
  }
  hosts.assertAll();
});

test("index status with a vectors.db that cannot be read prints the index and one vectors line with the error, and --json leaves vectors out", async (t) => {
  const { run, home, hosts } = await setup(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const before = (await run(["index", "status"])).stdout.split("\n");
  writeFileSync(join(home, "derived", "vectors.db"), "this is not a SQLite database at all, only text\n".repeat(400));
  const text = await run(["index", "status"]);
  assertExit(text, 0, "index status with a damaged vectors.db");
  const lines = text.stdout.split("\n");
  assert.deepEqual(lines.slice(0, -2), before.slice(0, -2), "the index lines are as they were");
  assert.match(lines.at(-2) ?? "", /^vectors: Corrupt: .*vectors\.db.*agent-whisker index repair/);
  const json = await run(["index", "status", "--json"]);
  assertExit(json, 0, "index status --json with a damaged vectors.db");
  const parsed = jsonOf(json) as { docs: number };
  assert.equal(parsed.docs, 4);
  assert.equal("vectors" in parsed, false);
  hosts.assertAll();
});

test("index status shows the vectors only once there are some, and its JSON gains a vectors field only then", async (t) => {
  const { run, hosts } = await setup(t);
  assertExit(await run(["index"]), 0, "index");
  const before = await run(["index", "status"]);
  assert.doesNotMatch(before.stdout, /vectors/);
  assert.equal("vectors" in (jsonOf(await run(["index", "status", "--json"])) as object), false);

  assertExit(await run(["index", "embed"]), 0, "index embed");
  const after = await run(["index", "status"]);
  assert.match(after.stdout, /^indexed documents \(as of last sync\): 4\n/);
  assert.match(after.stdout, /\nvectors: test\/embed, 32 dimensions, 4 documents \(4 chunks\), 0 failed\n$/);
  const json = jsonOf(await run(["index", "--status", "--json"])) as { docs: number; vectors: unknown };
  assert.equal(json.docs, 4);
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
  hosts.assertAll();
});

test("search rejects invalid budgets before any embedding or scoring request", async (t) => {
  const { run, host, hosts } = await setup(t);
  for (const option of ["--limit", "--rerank-pool"]) {
    for (const value of ["0", "51"]) {
      const refused = await run(["search", "neversend", option, value]);
      assertExit(refused, 1, option);
      assert.match(refused.stderr, /must be an integer from 1 to 50/);
      if (option === "--rerank-pool") assert.match(refused.stderr, /--rerank-pool/);
      assert.equal(host.fetches.length, 0, option);
    }
  }
  hosts.assertAll();
});

test("search refuses malformed terms and filters without disclosing any query to the embedding endpoint", async (t) => {
  const { run, host, hosts } = await setup(t);
  for (const input of [
    ["oversize", "界".repeat(342)],
    ["query", "--question", "a".repeat(4097)],
    ["query", "--group", "other"],
    ["query", "--folder", "/"],
    ["query", "--eval-reserve-per-query", "51"],
    ["query", "--group", "document", "--eval-reserve-per-query", "1"],
  ]) {
    const result = await run(["search", ...input]);
    assertExit(result, 1, input[1] ?? "query");
    assert.match(result.stderr, /InvalidArgument/);
    assert.equal(host.fetches.length, 0);
  }
  hosts.assertAll();
});

test("search --deep widens semantic retrieval while --rerank-pool alone changes the scoring request", async (t) => {
  const embed = embedFetch();
  const sent: number[] = [];
  const rank = rankFetch(({ documents }) => {
    sent.push(documents.length);
    return documents.map(() => 1);
  });
  const { homeDir, run, host, hosts } = await setup(t, {
    init: false,
    env: { ...TEST_EMBED_ENV, ...TEST_RANK_ENV, AGENT_WHISKER_RERANK: "on" },
    fetch: (url, init) => (url === TEST_EMBED_ENV.AGENT_WHISKER_EMBED_URL ? embed : rank)(url, init),
  });
  const notes = Object.fromEntries(Array.from({ length: 54 }, (_, i) => [`note${i}`, `lantern marker${i}\n`]));
  await initWithNotes(run, homeDir, notes);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const before = host.fetches.length;

  const search = async (...args: string[]) => {
    const found = await run(["search", "lantern", "--json", ...args]);
    assertExit(found, 0, args.join(" "));
    const { semantic, hits, more } = jsonOf(found) as {
      semantic: { candidates: number };
      hits: unknown[];
      more?: unknown[];
    };
    return [semantic.candidates, hits.length + (more?.length ?? 0)];
  };
  assert.deepEqual(await search("--limit", "50"), [50, 50]);
  assert.deepEqual(await search("--deep", "--limit", "1"), [54, 1]);
  assert.deepEqual(await search("--deep", "--limit", "1", "--rerank-pool", "4"), [54, 1]);
  assert.deepEqual(sent, [20, 20, 4]);
  assert.equal(host.fetches.length - before, 6);
  hosts.assertAll();
});

test("search finds a passage in other words when the stage is on, and --no-semantic or no endpoint leaves it lexical", async (t) => {
  const { run, host, hosts } = await setup(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const fetched = host.fetches.length;

  const found = await run(["search", "自行车", "--no-rerank", "--json"]);
  assertExit(found, 0, "search with the stage on");
  const result = jsonOf(found) as {
    hits: { source: string; semantic?: true; matchedQueries: number[]; text: string }[];
    semantic: unknown;
  };
  assert.deepEqual(result.semantic, { applied: true, candidates: 4 });
  assert.equal(result.hits[0]?.source, "notes/bicycle.md");
  assert.deepEqual([result.hits[0]?.semantic, result.hits[0]?.matchedQueries], [true, []]);
  assert.equal(result.hits[0]?.text, NOTES.bicycle);
  assert.equal(host.fetches.length, fetched + 1, "one request embedded the query");
  assert.deepEqual(embedRequests(host).at(-1)?.input, ["自行车"]);

  const text = await run(["search", "自行车", "--no-rerank"]);
  assert.match(
    text.stdout,
    /^\[1\] notes\/bicycle\.md\n.*\n {4}scope: user; score: 0\.0164; queries: none \(found by meaning\)\n/,
  );

  const off = await run(["search", "自行车", "--no-rerank", "--no-semantic", "--json"]);
  assertExit(off, 0, "search --no-semantic");
  const lexical = jsonOf(off) as { hits: unknown[]; semantic?: unknown };
  assert.deepEqual(lexical.hits, []);
  assert.equal("semantic" in lexical, false);
  assert.equal(host.fetches.length, fetched + 2, "--no-semantic sends nothing");
  assert.match((await run(["search", "自行车", "--no-rerank", "--no-semantic"])).stdout, /^no results\n/);

  const bare = await setup(t, { env: {} });
  assertExit(await bare.run(["index"]), 0, "index");
  const without = await bare.run(["search", "bicycle chain", "--no-rerank", "--json"]);
  const flagged = await run(["search", "bicycle chain", "--no-rerank", "--no-semantic", "--json"]);
  const strip = (stdout: string) => stdout.replace(/"(docId|version|sourceModified|ingested)":"[^"]*",?/gu, "");
  assert.equal(strip(without.stdout), strip(flagged.stdout));
  assert.equal(bare.host.fetches.length, 0);
  hosts.assertAll();
  bare.hosts.assertAll();
});

test("search says in one line when the stage was asked for and did not apply, and returns the lexical hits", async (t) => {
  let down = false;
  const inner = embedFetch({ concepts: CONCEPTS });
  const { run, hosts } = await setup(t, {
    fetch: (url, init) => (down ? embedFetch({ reply: () => "refuse" })(url, init) : inner(url, init)),
  });
  const lexical = await run(["search", "bicycle chain", "--no-rerank", "--no-semantic"]);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  down = true;
  const hit = await run(["search", "bicycle chain", "--no-rerank"]);
  assertExit(hit, 0, "search with the endpoint down");
  assert.equal(
    hit.stdout,
    `${lexical.stdout}note: semantic search not applied: the embedding endpoint is unreachable (ECONNREFUSED)\n`,
  );
  const json = jsonOf(await run(["search", "bicycle chain", "--no-rerank", "--json"])) as {
    semantic: { applied: boolean; reason: string };
    hits: unknown[];
  };
  assert.equal(json.semantic.applied, false);
  assert.match(json.semantic.reason, /unreachable \(ECONNREFUSED\)/);
  assert.equal(json.hits.length, 1);
  hosts.assertAll();
});

test("with the stage unset, search opens the store as every other command does, so it fails as they do", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0)
    return t.skip("needs a directory this user cannot read");
  const bare = await setup(t, { env: {} });
  chmodSync(bare.homeDir, 0o000);
  t.after(() => chmodSync(bare.homeDir, 0o700));
  const searched = await bare.run(["search", "bicycle", "--no-rerank"]);
  const listed = await bare.run(["catalog"]);
  chmodSync(bare.homeDir, 0o700);
  assertExit(searched, listed.code, "search as catalog");
  assert.match(listed.stderr, /^error: StorageFailed: /);
  assert.equal(searched.stderr, listed.stderr);
});

test("search on a home that is not a store is NotAStore before any request is sent", async (t) => {
  const missing = await setup(t, { init: false });
  const result = await missing.run(["search", "bicycle"]);
  assertExit(result, 3, "search without a store");
  assert.equal(missing.host.fetches.length, 0);
  missing.hosts.assertAll();
});
