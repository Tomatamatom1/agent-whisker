// CLI context retrieval, page reads and doctor: real command dispatch with a temporary library and a fake Host;
// never calls the gateway or a converter. Covers the rerank switches and their configuration, and the results
// grouped by document.
import assert from "node:assert/strict";
import { rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ingestScoped, setupSearch } from "../core/search-helpers.ts";
import { judgeFetch, judgeRequests, rankFetch, TEST_RANK_ENV, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { cli, memoryKeyStore } from "./cli-helpers.ts";

test("CLI search shares core reranking, document grouping and the no-rerank switch", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 7; i++) ingestScoped(store, dir, `doc${i}`, `lantern marker${i}\n`);
  const host = fakeHost({
    homeDir: dir,
    env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV },
    fetch: judgeFetch((request) => (request.passage.includes("marker5") ? 0.9 : 0.6)),
  });
  const run = (args: string[]) => cli(host, args, { keyStore: memoryKeyStore() });
  const ranked = await run(["search", "lantern", "--question", "用户原话", "--json"]);
  assert.equal(ranked.code, 0, ranked.stderr);
  const result = JSON.parse(ranked.stdout);
  assert.equal(result.hits.length, 3);
  assert.equal(result.more.length, 4);
  assert.match(result.hits[0].text, /marker5/);
  assert.ok(judgeRequests(host).every((request) => request.query === "用户原话"));
  const before = host.fetches.length;
  const grouped = await run(["search", "lantern", "--group", "document", "--no-rerank", "--json"]);
  assert.equal(grouped.code, 0, grouped.stderr);
  const documents = JSON.parse(grouped.stdout);
  assert.equal(documents.documents.length, 7);
  assert.equal("hits" in documents, false);
  assert.equal(host.fetches.length, before);
  const text = await run(["search", "lantern", "--group", "document", "--no-rerank"]);
  assert.match(text.stdout, /agent-whisker read .*--version/);
  assert.match(text.stdout, /candidate chunks: 1/);
  const bad = await run(["search", "lantern", "--group", "chunk"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /InvalidArgument/);
  const empty = await run(["search", "absentword", "--group", "document", "--json"]);
  assert.deepEqual(JSON.parse(empty.stdout).documents, []);
  const lowHost = fakeHost({
    homeDir: dir,
    env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV },
    fetch: judgeFetch(() => 0.1),
  });
  const lowJson = await cli(lowHost, ["search", "lantern", "--json"], { keyStore: memoryKeyStore() });
  assert.equal(lowJson.code, 0, lowJson.stderr);
  const lowValue = JSON.parse(lowJson.stdout);
  assert.equal(lowValue.confident, false);
  assert.deepEqual(lowValue.hits, []);
  assert.equal(lowValue.more.length, 3);
  const lowText = await cli(lowHost, ["search", "lantern"], { keyStore: memoryKeyStore() });
  assert.equal(lowText.code, 0, lowText.stderr);
  assert.ok(!lowText.stdout.startsWith("no results"), lowText.stdout);
  assert.ok(!lowText.stdout.includes("marker"), "weak locators print no passage body");
  assert.match(lowText.stdout, /\[1\] .*notes\/doc0\.md/);
  assert.match(lowText.stdout, /note: no scored candidate reached the relevance threshold/);
});

test("eval reservation admits a single-query candidate without sending it to rerank", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (let i = 0; i < 50; i++) ingestScoped(store, dir, `shared${i}`, `lantern beacon marker${i}\n`);
  const rare = ingestScoped(store, dir, "rare", "telescope evidence\n");
  const host = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV } });
  const args = ["search", "lantern", "beacon", "telescope", "--limit", "50", "--no-rerank", "--json"];
  const run = (options: string[], base = args) => cli(host, [...base, ...options], { keyStore: memoryKeyStore() });
  const standard = await run([]);
  const zero = await run(["--eval-reserve-per-query", "0"]);
  assert.equal(standard.code, 0, standard.stderr);
  assert.equal(zero.code, 0, zero.stderr);
  assert.deepEqual(JSON.parse(zero.stdout), JSON.parse(standard.stdout));
  const off = JSON.parse(standard.stdout).hits;
  const experiment = await run(
    ["--eval-reserve-per-query", "1"],
    args.filter((arg) => arg !== "--no-rerank"),
  );
  assert.equal(experiment.code, 0, experiment.stderr);
  const { hits } = JSON.parse(experiment.stdout);
  assert.equal(off.length, 50);
  assert.equal(hits.length, 50);
  assert.deepEqual(hits.slice(0, 49), off.slice(0, 49));
  assert.equal(hits[49].docId, rare.docId);
  assert.deepEqual(hits[49].matchedQueries, [2]);
  assert.equal(hits[49].score, 1 / 61);
  assert.equal(host.fetches.length, 0);
  for (const options of [
    ["--eval-reserve-per-query", "51"],
    ["--eval-reserve-per-query", "1", "--group", "document"],
  ]) {
    const invalid = await run(options);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /InvalidArgument/);
  }
});

test("CLI read accepts PDF pages, refuses one beyond the last and reads a byte range given beside a page", async (t) => {
  const { dir, home, store } = setupSearch(t);
  const path = join(dir, "fake.pdf");
  writeFileSync(path, "%PDF-fake");
  const pdf = store.ingestFile(
    { scope: "user", tier: "open", path, entry: "test" },
    {
      homeDir: dir,
      run: asPoppler((command) =>
        command === "pdftotext"
          ? { code: 0, stdout: "first page\n\fsecond page\n\f", stderr: "" }
          : { code: 127, stdout: "", stderr: "" },
      ),
    },
  );
  const host = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_HOME: home } });
  const page = await cli(host, ["read", pdf.docId, "--page", "2", "--json"]);
  assert.equal(page.code, 0, page.stderr);
  const result = JSON.parse(page.stdout);
  assert.match(result.text, /second page/);
  assert.deepEqual(result.pages, [2, 2]);
  const beyond = await cli(host, ["read", pdf.docId, "--page", "3"]);
  assert.equal(beyond.code, 1);
  assert.equal(
    beyond.stderr,
    `error: InvalidArgument: page 3 is out of range: document ${pdf.docId} has 2 pages; pass a page from 1 to 2\n`,
  );
  const range = await cli(host, ["read", pdf.docId, "--page", "1", "--start", "0", "--json"]);
  assert.equal(range.code, 0, range.stderr);
  const ranged = JSON.parse(range.stdout);
  assert.deepEqual([ranged.ignored, ranged.start, ranged.pages], [["page"], 0, [1, 2]]);
});

test("CLI doctor reports rerank off, reachable and unreachable through Host.fetch", async (t) => {
  const { dir } = setupSearch(t);
  for (const mode of ["off", "ok", "failed", "not-configured"]) {
    const host = fakeHost({
      homeDir: dir,
      env: mode === "off" ? { AGENT_WHISKER_RERANK: "off" } : mode === "not-configured" ? {} : TEST_RERANK_ENV,
      fetch: judgeFetch(() => (mode === "ok" ? 0.7 : "refuse")),
    });
    const result = await cli(host, ["doctor", "--json"], { keyStore: memoryKeyStore() });
    const check = JSON.parse(result.stdout).checks.find((item: { id: string }) => item.id === "rerank");
    assert.equal(check?.status, mode === "failed" ? "warn" : "ok");
    assert.equal(host.fetches.length, mode === "off" || mode === "not-configured" ? 0 : 1);
    if (mode === "not-configured") assert.equal(check.detail, "not configured");
  }
});

// off, 0, false and no switch reranking off in any case; on, unset and blank are quiet; any other value is taken as
// on, as before, and doctor's rerank row warns of it, saying so and naming the words that switch it off.
test("CLI doctor names a rerank switch value that is neither an off word nor on", async (t) => {
  const { dir } = setupSearch(t);
  const row = async (value: string | undefined) => {
    const env: Record<string, string> = { ...TEST_RERANK_ENV };
    if (value !== undefined) env.AGENT_WHISKER_RERANK = value;
    const host = fakeHost({ homeDir: dir, env, fetch: judgeFetch(() => 0.7) });
    const result = await cli(host, ["doctor", "--json"], { keyStore: memoryKeyStore() });
    const check = JSON.parse(result.stdout).checks.find((item: { id: string }) => item.id === "rerank");
    return { status: check?.status, detail: check?.detail, sent: host.fetches.length };
  };
  for (const value of ["off", " 0 ", "FALSE", "No"]) {
    assert.deepEqual(await row(value), { status: "ok", detail: "switched off", sent: 0 }, value);
  }
  for (const value of [undefined, "", " ", "on", " ON "]) {
    assert.deepEqual(
      await row(value),
      { status: "ok", detail: "test/judge (rerank format): 0 ms", sent: 1 },
      String(value),
    );
  }
  for (const value of ["maybe", "1", "disabled"]) {
    assert.deepEqual(
      await row(value),
      {
        status: "warn",
        detail: `test/judge (rerank format): 0 ms; AGENT_WHISKER_RERANK is ${JSON.stringify(value)}, which is taken as on; off, 0, false or no switches reranking off`,
        sent: 1,
      },
      value,
    );
  }
  const unconfigured = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_RERANK: "nope" } });
  const result = await cli(unconfigured, ["doctor", "--json"], { keyStore: memoryKeyStore() });
  const check = JSON.parse(result.stdout).checks.find((item: { id: string }) => item.id === "rerank");
  assert.deepEqual(
    [check?.status, check?.detail],
    [
      "warn",
      'not configured; AGENT_WHISKER_RERANK is "nope", which is taken as on; off, 0, false or no switches reranking off',
    ],
  );
});

// The doctor line names the rerank format when it answered.
test("CLI doctor names the rerank format on a working rerank server", async (t) => {
  const { dir } = setupSearch(t);
  const host = fakeHost({
    homeDir: dir,
    env: TEST_RANK_ENV,
    fetch: rankFetch((request) => request.documents.map(() => 0.4)),
  });
  const result = await cli(host, ["doctor", "--json"], { keyStore: memoryKeyStore() });
  const check = JSON.parse(result.stdout).checks.find((item: { id: string }) => item.id === "rerank");
  assert.deepEqual([check?.status, check?.detail], ["ok", "test/reranker (rerank format): 0 ms"]);
  assert.equal(host.fetches.length, 1);
});

// A second-stage setting or a #choice or #parallel fragment is no longer read; doctor names what the environment holds.
test("CLI doctor names the removed rerank settings the environment still holds", async (t) => {
  const { dir } = setupSearch(t);
  const row = async (env: Record<string, string>) => {
    const host = fakeHost({ homeDir: dir, env, fetch: rankFetch((request) => request.documents.map(() => 0.4)) });
    const result = await cli(host, ["doctor", "--json"], { keyStore: memoryKeyStore() });
    const check = JSON.parse(result.stdout).checks.find((item: { id: string }) => item.id === "rerank");
    return [check?.status, check?.detail];
  };
  const stage = {
    AGENT_WHISKER_RERANK_CHOICE_URL: "http://127.0.0.1:9/v1/judge",
    AGENT_WHISKER_RERANK_CHOICE_MODEL: "m",
  };
  assert.deepEqual(await row({ ...TEST_RANK_ENV, ...stage }), [
    "warn",
    "test/reranker (rerank format): 0 ms; AGENT_WHISKER_RERANK_CHOICE_URL, AGENT_WHISKER_RERANK_CHOICE_MODEL are no longer read",
  ]);
  assert.deepEqual(
    await row({ ...TEST_RANK_ENV, AGENT_WHISKER_RERANK_URL: `${TEST_RANK_ENV.AGENT_WHISKER_RERANK_URL}#Parallel` }),
    [
      "warn",
      "test/reranker (rerank format): 0 ms; the #parallel fragment of AGENT_WHISKER_RERANK_URL is no longer read",
    ],
  );
  assert.deepEqual(
    await row({ AGENT_WHISKER_RERANK_URL: "http://127.0.0.1:9/v1/judge#choice", AGENT_WHISKER_RERANK_MODEL: "m" }),
    [
      "warn",
      "AGENT_WHISKER_RERANK_URL must be a chat endpoint (a path ending in /chat/completions) or a rerank server (a path ending in /rerank); the #choice fragment of AGENT_WHISKER_RERANK_URL is no longer read",
    ],
  );
  assert.deepEqual(await row({ AGENT_WHISKER_RERANK_CHOICE_MODEL: "m" }), [
    "warn",
    "not configured; AGENT_WHISKER_RERANK_CHOICE_MODEL is no longer read",
  ]);
});

test("CLI passage and document text show single PDF pages and page ranges with page-read commands", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (const [name, text, pages] of [
    ["single", "lantern single page\n\f", "1"],
    ["range", "lantern first page\n\flantern second page\n\f", "1-2"],
  ] as const) {
    const path = join(dir, `${name}.pdf`);
    writeFileSync(path, `%PDF-fake ${name}`);
    const pdf = store.ingestFile(
      { scope: "user", tier: "open", path, entry: "test" },
      {
        homeDir: dir,
        run: asPoppler((command) =>
          command === "pdftotext" ? { code: 0, stdout: text, stderr: "" } : { code: 127, stdout: "", stderr: "" },
        ),
      },
    );
    const host = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_HOME: home, AGENT_WHISKER_RERANK: "off" } });
    for (const group of [[], ["--group", "document"]]) {
      const result = await cli(host, ["search", name === "single" ? "single" : "second", ...group]);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes(`    PDF pages: ${pages}\n`), result.stdout);
      assert.ok(
        result.stdout.includes(`agent-whisker read ${pdf.docId} --version ${pdf.version} --page 1`),
        result.stdout,
      );
    }
  }
  ingestScoped(store, dir, "note", "quartz reference\n");
  const host = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_HOME: home, AGENT_WHISKER_RERANK: "off" } });
  const markdown = await cli(host, ["search", "quartz"]);
  assert.equal(markdown.code, 0);
  assert.equal(markdown.stdout.includes("PDF pages:"), false);
});

// search --json carries the same marks as MCP, in the CLI's key style, and the reranked report's counts of what it left
// out; the text output adds one short token after the source of a result whose file changed or is gone.
test("CLI search marks changed and missing files and reports what reranking left out", async (t) => {
  const { dir, home, store } = setupSearch(t);
  for (const name of ["kept", "edited", "deleted"]) ingestScoped(store, dir, name, `# ${name}\n\nlantern ${name}\n`);
  const later = Math.floor((Date.now() + 3_600_000) / 1000) * 1000;
  utimesSync(join(dir, "notes", "edited.md"), later / 1000, later / 1000);
  rmSync(join(dir, "notes", "deleted.md"));
  const host = fakeHost({
    homeDir: dir,
    env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV },
    fetch: judgeFetch((request) => (request.passage.includes("kept") ? 0.9 : 0.2)),
  });
  const run = (args: string[]) => cli(host, args, { keyStore: memoryKeyStore() });
  const plain = await run(["search", "lantern", "--no-rerank", "--json"]);
  assert.equal(plain.code, 0, plain.stderr);
  const hits = JSON.parse(plain.stdout).hits as Record<string, unknown>[];
  const hit = (title: string) => hits.find((item) => item.title === title) ?? {};
  assert.equal(hit("edited").sourceModified, new Date(later).toISOString().replace(".000Z", "Z"));
  assert.match(String(hit("edited").ingested), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(hit("deleted").sourceGone, true);
  assert.equal("ingested" in hit("kept") || "sourceGone" in hit("kept"), false);
  assert.match(String(hit("kept").sourceModified), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const text = await run(["search", "lantern", "--no-rerank"]);
  assert.match(text.stdout, /^\[\d\] notes\/edited\.md \(file modified\)$/m);
  assert.match(text.stdout, /^\[\d\] notes\/deleted\.md \(file gone\)$/m);
  assert.match(text.stdout, /^\[\d\] notes\/kept\.md$/m);
  const grouped = JSON.parse((await run(["search", "lantern", "--group", "document", "--no-rerank", "--json"])).stdout);
  const documents = grouped.documents as Record<string, unknown>[];
  assert.equal(documents.find((item) => item.title === "deleted")?.sourceGone, true);
  const ranked = JSON.parse((await run(["search", "lantern", "--json"])).stdout);
  assert.equal(ranked.rerank.applied, true);
  assert.deepEqual(
    [ranked.rerank.underThreshold, ranked.rerank.overLimit],
    [2, 0],
    "the two passages under the threshold",
  );
  assert.equal(ranked.hits.length, 1);
});
