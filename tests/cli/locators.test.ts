// CLI search --widen and read --chunk through real command dispatch with a temporary library and a fake Host.
// Without --widen the JSON keeps its fields and gains only locators, so eval tools parsing it are unaffected.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ingestPdf, ingestScoped, setupSearch } from "../core/search-helpers.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { cli, memoryKeyStore } from "./cli-helpers.ts";

/** A paragraph of one repeated word, too long to share a 2000-byte chunk with another. */
const para = (word: string): string => `${word} `.repeat(150).trimEnd();

/** Markdown with six chunks: the intro, three under Alpha, two under Beta. */
const GUIDE = [
  "# Field guide",
  "Opening words.",
  "## Alpha",
  para("alphaone"),
  para("alphatwo"),
  para("alphathree"),
  "## Beta",
  para("betaone"),
  para("betatwo"),
  "",
].join("\n\n");

type JsonHit = { docId: string; ordinal: number; section: number; start: number; end: number; text: string };

test("CLI search --widen adds contexts without moving the matched ranges", async (t) => {
  const { dir, home, store } = setupSearch(t);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const host = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_HOME: home, AGENT_WHISKER_RERANK: "off" } });
  const queries = ["alphaone", "betatwo", "opening", "alphathree"];
  const plain = await cli(host, ["search", ...queries, "--json"]);
  assert.equal(plain.code, 0, plain.stderr);
  const widened = await cli(host, ["search", ...queries, "--widen", "--json"]);
  assert.equal(widened.code, 0, widened.stderr);
  const before = JSON.parse(plain.stdout).hits as JsonHit[];
  const after = JSON.parse(widened.stdout).hits as (JsonHit & { context?: { start: number; end: number } })[];
  const ranges = (hits: JsonHit[]) =>
    hits.map((hit) => [hit.docId, hit.ordinal, hit.section, hit.start, hit.end, hit.text]);
  assert.deepEqual(ranges(after), ranges(before), "rank metrics read the same ranges and text");
  assert.ok(before.every((hit) => !("context" in hit)));
  assert.equal(after.length, 4);
  assert.equal(after.slice(0, 3).filter((hit) => hit.context !== undefined).length, 3);
  assert.equal("context" in (after[3] ?? {}), false);
  assert.deepEqual(
    before.map((hit) => [hit.ordinal, hit.section]).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
    [
      [0, 0],
      [1, 1],
      [3, 1],
      [5, 2],
    ],
  );

  // Text output names each hit's own chunk and section with a chunk read command; a widened hit adds the chunk range
  // its text covers, and a hit joined into it names the result that shows its text.
  const text = await cli(host, ["search", "alphatwo", "--widen"]);
  assert.equal(text.code, 0, text.stderr);
  assert.ok(text.stdout.includes("    chunk: 2; section: 1\n"), text.stdout);
  assert.ok(text.stdout.includes(`--version ${guide.version} --chunk 2 --before 1 --after 1\n`), text.stdout);
  assert.match(text.stdout, /widened to its neighbouring chunks: the text below is bytes \d+-\d+, chunks 1-3\n/);
  assert.ok(text.stdout.includes("alphaone") && text.stdout.includes("alphathree"), "the neighbours are printed");
  const joined = await cli(host, ["search", "alphaone", "alphathree", "--widen"]);
  assert.equal(joined.code, 0, joined.stderr);
  assert.ok(joined.stdout.includes("    chunk: 3; section: 1\n"), joined.stdout);
  assert.ok(
    joined.stdout.includes("    widened to its neighbouring chunks; its text is shown under [1]\n"),
    joined.stdout,
  );
  assert.equal(joined.stdout.split(para("alphathree")).length, 2, "the joined text is printed once");
  const intro = await cli(host, ["search", "opening"]);
  assert.ok(intro.stdout.includes("    chunk: 0; section: 0\n"), intro.stdout);

  const chunk = await cli(host, ["read", guide.docId, "--chunk", "2", "--before", "1", "--after", "1", "--json"]);
  assert.equal(chunk.code, 0, chunk.stderr);
  const read = JSON.parse(chunk.stdout);
  assert.deepEqual(read.chunks, { first: 1, last: 3, count: 6 });
  assert.match(read.text, /^## Alpha\n\nalphaone[\s\S]*alphathree\n\n$/);
  const shown = await cli(host, ["read", guide.docId, "--chunk", "5"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.ok(shown.stdout.endsWith("[chunks 5-5 of 6]\n"), shown.stdout);
  // --after without --chunk, --page or --section has no unit: the read is from the start and says what it ignored.
  const unwidened = await cli(host, ["read", guide.docId, "--after", "1", "--max-bytes", "1"]);
  assert.equal(unwidened.code, 0, unwidened.stderr);
  const smallest = await cli(host, ["read", guide.docId, "--max-bytes", "4"]);
  assert.equal(
    unwidened.stdout,
    `${smallest.stdout}[ignored --after: --before and --after widen only a --chunk, --page or --section read]\n[--max-bytes 1 is below the minimum; 4 was used]\n`,
  );
  const both = await cli(host, ["read", guide.docId, "--chunk", "5", "--section", "1"]);
  assert.equal(
    both.stdout,
    `${shown.stdout}[ignored --section: a read uses the first given of --from, --start/--end, --chunk, --page and --section]\n`,
  );
  const json = JSON.parse((await cli(host, ["read", guide.docId, "--chunk", "5", "--page", "1", "--json"])).stdout);
  assert.deepEqual(json.ignored, ["page"]);
});

/** Nine paragraphs without headings, one chunk each (chunk i holds chain<i+1 in words>). */
const CHAIN = `${["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"].map((w) => para(`chain${w}`)).join("\n\n")}\n`;

// With reranking, a more location inside a leading hit's widened text names that result in the text output instead
// of standing as a bare location.
test("CLI search --widen names the result that holds a more location's text", async (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "chain", CHAIN);
  const host = fakeHost({
    homeDir: dir,
    env: { AGENT_WHISKER_HOME: home, ...TEST_RERANK_ENV },
    fetch: judgeFetch(() => 0.9),
  });
  // chaintwo leads, chainsix and chaineight join, chainthree comes fourth (a more location) inside chaintwo's text.
  const queries = [
    "chaintwo",
    "chaintwo",
    "chaintwo",
    "chainsix",
    "chainsix",
    "chaineight",
    "chaineight",
    "chainthree",
  ];
  const json = await cli(host, ["search", ...queries, "--question", "Synthetic question?", "--widen", "--json"], {
    keyStore: memoryKeyStore(),
  });
  assert.equal(json.code, 0, json.stderr);
  const more = JSON.parse(json.stdout).more as { ordinal: number; context?: unknown }[];
  assert.deepEqual(
    more.map((item) => [item.ordinal, item.context]),
    [[2, { in: 0 }]],
  );
  const text = await cli(host, ["search", ...queries, "--question", "Synthetic question?", "--widen"]);
  assert.equal(text.code, 0, text.stderr);
  const fourth = text.stdout.slice(text.stdout.indexOf("\n[4] "));
  assert.ok(fourth.includes("\n    chunk: 2; section: none\n"), text.stdout);
  assert.ok(fourth.includes("\n    its text is shown under [1]\n"), text.stdout);
});

// read mirrors library_read: --before and --after widen --page and --section in their own unit as they widen --chunk,
// and a cut read ends with the command that reads on, --from with the returned next, which stays inside what was asked.
test("CLI read widens pages and sections and continues a cut read with --from", async (t) => {
  const { dir, home, store } = setupSearch(t);
  const guide = ingestScoped(store, dir, "guide", GUIDE);
  const pdf = ingestPdf(store, dir, "atlas", "first page words\n\fsecond page words\n\fthird page words\n\f");
  const host = fakeHost({ homeDir: dir, env: { AGENT_WHISKER_HOME: home, AGENT_WHISKER_RERANK: "off" } });
  const json = async (argv: string[]) => {
    const result = await cli(host, ["read", ...argv, "--json"]);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout) as { text: string; pages?: number[]; next?: string };
  };
  const pages = await json([pdf.docId, "--page", "2", "--before", "1"]);
  assert.deepEqual(pages.pages, [1, 2]);
  assert.equal(pages.text, "first page words\n\fsecond page words\n");
  const sections = await json([guide.docId, "--section", "1", "--after", "1"]);
  assert.match(sections.text, /^## Alpha\n\n[\s\S]*## Beta\n\n[\s\S]*betatwo\n\n$/);
  // The page asked for comes first; the pages --max-bytes left out are counted on the last line.
  const last = await cli(host, ["read", pdf.docId, "--page", "3", "--before", "2", "--max-bytes", "20"]);
  assert.equal(last.stdout, "third page words\n[--max-bytes left out 2 requested pages before, 0 after]\n");

  const alpha = await json([guide.docId, "--section", "1"]);
  const first = await json([guide.docId, "--section", "1", "--max-bytes", "1000"]);
  assert.ok(first.next !== undefined);
  const shown = await cli(host, ["read", guide.docId, "--section", "1", "--max-bytes", "1000"]);
  assert.ok(shown.stdout.endsWith(`\n[more: agent-whisker read ${guide.docId} --from ${first.next}]\n`), shown.stdout);
  let text = first.text;
  let next: string | undefined = first.next;
  for (let round = 0; round < 50 && next !== undefined; round++) {
    const piece = await json([guide.docId, "--from", next, "--max-bytes", "1000"]);
    text += piece.text;
    next = piece.next;
  }
  assert.equal(next, undefined);
  assert.equal(text, alpha.text, "--from reads on to the section's end and no further");
  const bad = await cli(host, ["read", guide.docId, "--from", "garbage"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /InvalidArgument: from takes a next returned by an earlier read/);
});
