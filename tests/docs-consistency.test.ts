// Pins the documentation, comment and public-tree fixes of the four-way consistency sweep (decisions, bilingual docs,
// code and comments). Each check names a statement that once contradicted the code or an owner decision, so the old
// wording cannot drift back unnoticed. Bilingual parity and links have their own tests (readme-parity, markdown-links).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

/** The English file and its Chinese version. */
function pair(english: string): [string, string] {
  return [english, english.replace(/\.md$/, ".zh-CN.md")];
}

/** The line of a Markdown table whose first cell is the given code span. */
function row(path: string, cell: string): string {
  const line = read(path)
    .split("\n")
    .find((text) => text.startsWith(`| \`${cell}\``));
  assert.ok(line !== undefined, `${path} has a row for ${cell}`);
  return line;
}

test("the reference repository list and its fetch script are not in the public tree", () => {
  for (const path of ["scripts/references.tsv", "scripts/fetch-references.sh"])
    assert.equal(existsSync(join(root, path)), false, path);
});

test("the core guide names the reducer roster that exists, REDUCERS", () => {
  for (const path of pair("packages/core/README.md")) {
    const text = read(path);
    assert.doesNotMatch(text, /REDUCER_VERSIONS/, path);
    assert.match(text, /`REDUCERS`/, path);
    assert.match(read("packages/core/src/state.ts"), /export const REDUCERS\b|const REDUCERS\b/);
  }
});

test("the architecture guide says truth/blobs/ holds extracted text and outline, written by ingest and index gc", () => {
  for (const path of pair("docs/architecture.md")) {
    const blobs = row(path, "truth/blobs/");
    assert.doesNotMatch(blobs, /source bytes|源文件字节|源字节/, path);
    assert.match(blobs, /`index gc`/, path);
    assert.match(read(path), /`\/bin\/sh`/, `${path} names the non-macOS login-shell fallback`);
  }
});

test("AGENTS.md describes the service's SQLite import as the run/service.lock single-instance lock", () => {
  const agents = read("AGENTS.md");
  assert.doesNotMatch(agents, /read-only identity probe/);
  assert.match(agents, /`run\/service\.lock`/);
  assert.match(agents, /git worktree/);
  assert.doesNotMatch(read("tests/architecture.test.ts"), /read-only identity probe/);
});

test("SECURITY.md states the same backport rule as AGENTS.md", () => {
  assert.match(read("SECURITY.md"), /does not take GitHub Latest/);
  assert.doesNotMatch(read("SECURITY.md"), /Only the newest release gets fixes\.\n/);
});

test("the CLI guide lists doctor's extract row among the requests agent-whisker itself sends", () => {
  for (const path of pair("packages/cli/README.md")) {
    const line = read(path)
      .split("\n")
      .find((text) => text.includes("`doctor`") && text.includes("`rerank`") && text.includes("`extract`"));
    assert.ok(line !== undefined, `${path} names doctor's rerank and extract rows together`);
    assert.match(line, /`AGENT_WHISKER_EXTRACT_URL`/, path);
  }
});

test("the service guide caps live data only for derived/sessions.db", () => {
  for (const path of pair("packages/service/README.md")) {
    const line = read(path)
      .split("\n")
      .find((text) => text.includes("128 MiB"));
    assert.ok(line?.includes("`derived/sessions.db`"), path);
    assert.match(read(path), /`run\/stop`/, path);
  }
});

test("the core guide documents the Chat Completions rerank format", () => {
  for (const path of pair("packages/core/README.md")) {
    const text = read(path);
    assert.match(text, /`\/chat\/completions`/, path);
    assert.match(text, /`deepseek-flash`/, path);
    assert.match(text, /`#high`/, path);
  }
});

test("the core guide states the question a call without one is judged by, and the final's none rule", () => {
  for (const path of pair("packages/core/README.md")) {
    const lines = read(path).split("\n");
    const request = lines.find((line) => line.includes("`state.passages`") && line.includes("`POST`")) ?? "";
    // fallbackQuestion: a later natural-language query, not blindly the first.
    assert.ok(request.includes('`["lantern wick", "灯芯怎么修剪"]`'), `${path}: ${request}`);
    assert.ok(request.includes("`灯芯怎么修剪`"), `${path}: ${request}`);
    assert.doesNotMatch(request, /its first query\.|未给则取第一个查询。/u, path);
    // runFinal: choice none, or none at 0.5 or more, puts every passing candidate under the threshold.
    const final = lines.find((line) => line.includes("`questions.best`")) ?? "";
    assert.match(final, /0\.5/u, path);
    assert.doesNotMatch(final, /0\.8/u, path);
  }
});

test("the MCP guide states the extract switch and the loopback rule", () => {
  for (const path of pair("packages/mcp/README.md")) {
    const text = read(path);
    assert.match(text, /`AGENT_WHISKER_EXTRACT=off`/, path);
    assert.match(text, /`127\.0\.0\.0\/8`/, path);
    assert.match(text, /`workerTimeoutMs`/, path);
  }
});

test("source comments no longer carry the retired counts and features", () => {
  const stale: [string, RegExp][] = [
    ["packages/core/src/chunk.ts", /seven titles/],
    ["packages/core/src/observers.ts", /three blobs/],
    ["packages/core/src/convert.ts", /no runtime dependencies/],
    ["packages/core/src/protobuf.ts", /no runtime dependencies/],
    ["packages/core/src/db.ts", /restoreStore|\(1 or 2\)/],
    ["packages/core/src/blobs.ts", /backup verification/],
    ["packages/cli/src/commands/status.ts", /retained sessions/],
  ];
  for (const [path, pattern] of stale) assert.doesNotMatch(read(path), pattern, path);
});

test("the library tool's comment names the query the judge ranked by as fallbackQuestion picks it, not queries[0]", () => {
  const source = read("packages/mcp/src/tools/library.ts");
  assert.doesNotMatch(source, /QUESTION_FROM_QUERIES|ranked by queries\[0\]/);
  const comment = source.slice(0, source.indexOf("export function runTool"));
  assert.match(comment, /queries\[i\]\s+(?:\*\s+)?\(questionFromQueries\)/);
  assert.match(comment, /fallbackQuestion/);
  assert.match(source, /function questionFromQueries\(/);
});

test("the MCP and CLI guides state session_read's 8 KB default and its per-entry shares", () => {
  assert.match(read("packages/mcp/src/tools/definitions.ts"), /export const SESSION_READ_TOOL_BYTES = 8 \* 1024;/);
  for (const path of [...pair("packages/mcp/README.md"), ...pair("packages/cli/README.md")]) {
    const text = read(path);
    assert.doesNotMatch(text, /12288|12 KB|9,600|9600/, path);
    assert.match(text, /8,192/, path);
  }
  for (const path of pair("packages/cli/README.md")) assert.match(read(path), /8 KB/, path);
  for (const path of pair("packages/mcp/README.md")) {
    const text = read(path);
    assert.doesNotMatch(text, /4 KB 和 1 KB|4 KB and 1 KB|3,200/, path);
    assert.match(text, /2,730/, path);
    assert.match(text, /682/, path);
  }
  for (const path of [
    "packages/mcp/src/tools/definitions.ts",
    "packages/mcp/src/tools/sessions.ts",
    "packages/core/src/sessions-read.ts",
  ])
    assert.doesNotMatch(read(path), /12 KB|12 \* 1024/, path);
});
