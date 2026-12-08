// Tests for the search and index commands (`search <query>…` and `index [--status|--rebuild]`), implemented in
// packages/cli/src/commands/search.ts and index-command.ts over store.search, store.syncIndex (including
// { rebuild: true }) and store.indexStatus.
//
// --json output is compared field by field with what the test gets from core itself (store.search,
// store.indexStatus), imported from the same files under packages/core/src/ that the CLI loads as @agent-whisker/core
// (Node identifies modules by real path); text output is compared byte for byte with values built from the layouts
// at the top of the two command files. runCli and the test's own handle get the same observer options, so CLI
// searches also go through observersFor(t).index and observersFor(t).search.
//
// Never touches the real environment: the fakeHost home, the data directory and two hand-made fake repositories
// (.git/config, no git) are in the system temp directory (tempRoot) and deleted when the test ends; runCli gets an
// in-memory fake KeyStore and no key file is written; no child process is spawned. Each test ends with
// hostTracker's assertAll: data directory and home under the temp directory, no command called.
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { StoreError } from "../../packages/core/src/errors.ts";
import {
  type IndexStatus,
  openStore,
  type SearchQuery,
  type SearchResult,
  type Store,
} from "../../packages/core/src/index.ts";
import { observersFor } from "../core/observer-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";

import {
  assertExit,
  cli as baseCli,
  type CliResult,
  jsonOf as cliJsonOf,
  dirAt,
  fileAt,
  hostTracker,
  makeRepo,
  memoryKeyStore,
  tempRoot,
} from "./cli-helpers.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The CLI's JSON without the modification time of files that did not change after ingest (sourceModified without
 * ingested), which these comparisons with core's results cannot know; tests/cli/context.test.ts checks it.
 */
function jsonOf(result: CliResult): unknown {
  const value = cliJsonOf(result);
  const timeless = (item: unknown) => {
    if (typeof item !== "object" || item === null || "ingested" in item || !("sourceModified" in item)) return item;
    const { sourceModified: _own, ...rest } = item as Record<string, unknown>;
    return rest;
  };
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const key of ["hits", "more", "documents"])
    if (Array.isArray(out[key])) out[key] = (out[key] as unknown[]).map(timeless);
  return out;
}

/** Reads the data directory through the test's own handle and closes it afterwards (same pattern as the other tests in tests/cli). */
function withStore<T>(t: TestContext, home: string, fn: (store: Store) => T): T {
  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** A value after one JSON round trip, so it can be deepEqual'd directly with what the CLI prints for --json and parses back. */
function plain(value: unknown): unknown {
  // These older search assertions switch the gateway off and still compare core's sync results field by field,
  // plus the shared entry point's switch description.
  const result =
    typeof value === "object" && value !== null && "hits" in value && !("rerank" in value)
      ? { ...value, rerank: { applied: false, reason: "switched off" } }
      : value;
  return JSON.parse(JSON.stringify(result));
}

/** Human-facing fields: control characters (C0, DEL, C1) become `?`. The test has its own copy rather than using the displayField under test. */
function shown(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this looks for.
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

/** Prints the original text as is, adding a trailing newline when it lacks one (like the read command). */
function withNewline(text: string): string {
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

/**
 * The section of search text output for one hit (layout described at the top of packages/cli/src/commands/search.ts):
 * `[rank] source`, the heading path indented four spaces (joined with ` > `; `(no heading)` when there is none), the
 * scope line, the hit's own chunk and section, the chunk and byte-range read commands indented four spaces, then the
 * original text as is. Source and heading go through shown; the original text does not.
 */
function hitBlock(hit: SearchResult["hits"][number], rank: number): string {
  const headings = hit.headings.length === 0 ? "(no heading)" : hit.headings.map(shown).join(" > ");
  const read = `    agent-whisker read ${hit.docId} --version ${hit.version}`;
  return (
    `[${rank}] ${shown(hit.source)}\n` +
    `    ${headings}\n` +
    `    scope: ${shown(hit.scope)}; score: ${hit.score.toFixed(4)}; queries: ${hit.matchedQueries.join(", ")}\n` +
    `    chunk: ${hit.ordinal}; section: ${hit.section < 0 ? "none" : hit.section}\n` +
    `${read} --chunk ${hit.ordinal} --before 1 --after 1\n` +
    `${read} --start ${hit.start} --end ${hit.end}\n` +
    withNewline(hit.text)
  );
}

/** All hit sections separated by a blank line, or `no results` when there are none. */
function hitsText(result: SearchResult): string {
  if (result.hits.length === 0) return "no results\n";
  return result.hits.map((hit, index) => hitBlock(hit, index + 1)).join("\n");
}

/** The line printed when no project is found (the user scope is still searched). */
function noProjectLine(cwd: string): string {
  return `note: no project for ${cwd}; searched only the user scope (register one with: agent-whisker project add)\n`;
}

/** The last line of text output when the result is stale (search in the command table). */
/** search --json's avoided counts when nothing in the view is hidden. */
const NONE_AVOIDED = { removed: 0, excluded: 0 };
const STALE_LINE =
  "note: the index has not caught up with the store, so results may be incomplete (run: agent-whisker index)\n";

/** The line printed when dropped is greater than 0. */
function droppedLine(dropped: number): string {
  return `note: ${dropped} matching ${dropped === 1 ? "chunk" : "chunks"} could not be read and ${dropped === 1 ? "was" : "were"} left out\n`;
}

/** Text output of index without options and with --rebuild (layout described at the top of packages/cli/src/commands/index-command.ts). */
function syncText(counts: { added: number; replaced: number; removed: number; failed: number }): string {
  const head = `index synced: ${counts.added} added, ${counts.replaced} replaced, ${counts.removed} removed, ${counts.failed} failed\n`;
  return counts.failed > 0 ? `${head}run agent-whisker index --status to see which documents failed\n` : head;
}

/** Text output of index --status, built by the test from the indexStatus it reads through core. */
function statusText(status: IndexStatus): string {
  if (!status.present) return "no index yet: the first search or agent-whisker index builds it\n";
  const snapshot = (s: { seq: number } | null) => (s === null ? "none" : `seq ${s.seq}`);
  const lines = [
    `indexed documents (as of last sync): ${status.docs}`,
    `chunks: ${status.chunks}`,
    `build: ${status.buildId === "" ? "(none)" : status.buildId}`,
    `done: ${snapshot(status.done)}`,
    `high: ${snapshot(status.high)}`,
    `revisions: tokenizer ${status.revs.tokenizerRev}, chunker ${status.revs.chunkerRev}, unicode ${status.revs.unicode}, reducers ${status.revs.reducers}, view ${status.revs.viewRev}`,
    ...(status.revs.unicode === "" || status.nodeUnicode === status.revs.unicode
      ? []
      : [
          `unicode: built on ${status.revs.unicode}, this Node has ${status.nodeUnicode} (characters new in the later version may be tokenized differently)`,
        ]),
    `failed: ${status.failedTotal}`,
    ...status.failed.map((f) => `  ${f.scope}  ${f.docId}  ${f.note}`),
  ];
  if (status.failedTotal > status.failed.length)
    lines.push(`  … and ${status.failedTotal - status.failed.length} more`);
  return `${lines.map((line) => `${line}\n`).join("")}`;
}

/** The `agent-whisker read …` line of each hit in search text output: document id and range. */
function readCommandsIn(stdout: string): { docId: string; start: number; end: number }[] {
  return [...stdout.matchAll(/^ {4}agent-whisker read (\S+) --version \S+ --start (\d+) --end (\d+)$/gm)].map((m) => ({
    docId: m[1] ?? "",
    start: Number(m[2]),
    end: Number(m[3]),
  }));
}

/** Path of a blob file (layout: `<blobs>/<aa>/<bb>/<hash>`). Tests use it to delete a blob and produce dropped and failed. */
function blobFile(home: string, hash: string): string {
  return join(home, "truth", "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
}

/**
 * Makes syncIndex report Busy while fn runs: observersFor(t).index.afterStateRead (after catch-up reads the state and
 * before it registers) throws StoreError("Busy") and no index row changes. Search swallows that Busy in its first
 * step and queries the existing index, so results are stale while the index lags behind the state. Same approach as
 * whileSyncBusy in tests/core/search-helpers.ts. fn may be synchronous (the test's own handle) or asynchronous
 * (runCli); the hook is restored once it returns or throws.
 */
async function whileSyncBusy<T>(t: TestContext, fn: () => T | Promise<T>): Promise<T> {
  const previous = observersFor(t).index.afterStateRead;
  observersFor(t).index.afterStateRead = () => {
    throw new StoreError("Busy", "simulated: the index is being synced by another process");
  };
  try {
    return await fn();
  } finally {
    observersFor(t).index.afterStateRead = previous;
  }
}

/** Replaces observersFor(t).search.afterStateRead with hook while fn runs (after search's checks and before it reads blobs), then restores it. */
async function withAfterStateRead<T>(t: TestContext, hook: () => void, fn: () => Promise<T>): Promise<T> {
  const previous = observersFor(t).search.afterStateRead;
  observersFor(t).search.afterStateRead = hook;
  try {
    return await fn();
  } finally {
    observersFor(t).search.afterStateRead = previous;
  }
}

/** An initialized home: root/home is the home directory and the data directory is root/home/.agent-whisker. */
async function initialised(t: TestContext) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir, env: { AGENT_WHISKER_RERANK: "off" } });
  assertExit(await testCli(t, host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  return { root, homeDir, home: join(homeDir, ".agent-whisker"), host, hosts };
}

/** Registers a hand-made fake repository and returns its scope and project id (read by the test through core). */
async function addProject(
  t: TestContext,
  host: Parameters<typeof baseCli>[0],
  home: string,
  dir: string,
): Promise<{ scope: string; projectId: string }> {
  assertExit(await testCli(t, host, ["project", "add", "--cwd", dir]), 0, `project add ${dir}`);
  const found = withStore(t, home, (store) => store.resolveProject({ cwd: dir, maxTier: "personal" }));
  assert.ok(found !== null, `premise: ${dir} is a project`);
  return { scope: found.scope, projectId: found.projectId };
}

/** The id of the document whose source is source in one scope (sensitive view). */
function docIdOf(t: TestContext, home: string, scope: string, source: string): string {
  const doc = withStore(t, home, (store) =>
    store.state.documents({ scope, maxTier: "sensitive" }).find((d) => d.source === source),
  );
  assert.ok(doc !== undefined, `premise: ${source} is in ${scope}`);
  return doc.docId;
}

/** Document ids of the hits in one search --json result, project excluded (deduplicated and sorted). */
function docIdsOf(result: CliResult): string[] {
  const json = jsonOf(result) as SearchResult;
  return [...new Set(json.hits.map((hit) => hit.docId))].sort();
}

const INDEX_DB = (home: string) => join(home, "derived", "index.db");

// ---------------------------------------------------------------------------
// 1. search and index print what the store returns
// ---------------------------------------------------------------------------

// Guards the search and index rows of the command table:
// - index --status is read-only and creates no database (store.indexStatus()): before the index exists it says so,
//   and derived/index.db still does not exist afterwards.
// - index is store.syncIndex(): reports how many were added; a second run reports already up to date.
//   index --rebuild is store.syncIndex({ rebuild: true }): buildId changes, the document count does not. With more
//   than 0 failures it suggests --status, and --status lists the failed documents.
// - search's scope is "current project plus user", up to personal; --json is store.search's result plus project;
//   text output gives each hit's rank, source, heading path, document id and range, and original text, in the same
//   order as --json; following the read command in the output returns exactly that chunk's original text. Multiple
//   subqueries, --limit and --kind are passed to core unchanged.
// - when the result is stale, text output ends with one extra line and --json has stale true; after catching up the
//   line is gone. dropped greater than 0 also gets one line.
// - usage errors exit with 2 (no query, 9 queries, both --status and --rebuild, non-numeric --limit, unknown
//   --kind); the --limit range is checked by core, and 0 is exit code 1.
test("search and index print what the store returns, rebuild on request and say when the index is stale", async (t: TestContext) => {
  const { homeDir, home, host, hosts } = await initialised(t);
  const app = makeRepo(dirAt(homeDir, "code", "app"), "https://example.com/team/app.git");
  const { scope: appScope, projectId } = await addProject(t, host, home, app);

  // Chinese, English, three heading levels, terminal escapes in headings and body, the paper kind; plus a personal
  // note in home (user scope).
  fileAt(
    join(app, "docs", "sync.md"),
    "# 同步\n\n设备之间经中转同步事件。\n\n## 防重放\n\n每条事件带着设备的序号，接收方记下见过的最大序号，同步时拒绝旧的序号，以此防重放。\n\n## 维护屏障\n\n维护期间，维护屏障挡住所有写入。\n",
  );
  fileAt(
    join(app, "docs", "guide.md"),
    "# Operator guide\n\nRead this first.\n\n## Maintenance\n\n### Maintenance barrier\n\nThe maintenance barrier blocks every write while a backup runs.\n\n### Restore\n\nRestore from the newest backup.\n",
  );
  fileAt(join(app, "docs", "esc.md"), "# Alert \u001b[31mred\n\nescapeword body \u001b[0m stays raw\n");
  fileAt(
    join(app, "papers", "replay.md"),
    "# Replay attacks in sync protocols\n\nA paper on replay protection: sequence numbers and signatures stop replayed events.\n",
  );
  fileAt(
    join(homeDir, "notes", "todo.md"),
    "# Todo\n\nCheck the maintenance barrier before the backup. Read about replay later.\n",
  );
  assertExit(await testCli(t, host, ["ingest", "docs", "--cwd", app]), 0, "ingest docs");
  assertExit(
    await testCli(t, host, ["ingest", "--kind", "paper", "papers/replay.md", "--cwd", app]),
    0,
    "ingest a paper",
  );
  assertExit(await testCli(t, host, ["ingest", "--tier", "personal", "notes/todo.md"]), 0, "ingest a personal note");
  const ids = {
    sync: docIdOf(t, home, appScope, "docs/sync.md"),
    guide: docIdOf(t, home, appScope, "docs/guide.md"),
    esc: docIdOf(t, home, appScope, "docs/esc.md"),
    replay: docIdOf(t, home, appScope, "papers/replay.md"),
    todo: docIdOf(t, home, "user", "notes/todo.md"),
  };
  const appView = { scopes: [appScope, "user"], maxTier: "personal" as const };
  const project = { projectId, name: "app" };
  const search = (query: Omit<SearchQuery, "scopes" | "maxTier">) =>
    withStore(t, home, (store) => store.search({ ...appView, ...query }));

  // index --status before the index exists: says it is not built; --json is { present: false }; derived/index.db
  // still does not exist afterwards (no database created).
  assert.equal(existsSync(INDEX_DB(home)), false, "premise: nothing has built the index yet");
  const absent = await testCli(t, host, ["index", "--status"]);
  assertExit(absent, 0, "index --status before the index exists");
  assert.equal(absent.stdout, statusText({ present: false }));
  assert.equal(absent.stderr, "");
  assert.deepEqual(jsonOf(await testCli(t, host, ["index", "--status", "--json"])), { present: false });
  assert.deepEqual(jsonOf(await testCli(t, host, ["index", "status", "--json"])), { present: false });
  assert.equal(existsSync(INDEX_DB(home)), false, "index --status did not create index.db");
  assert.deepEqual(
    readdirSync(join(home, "derived")).filter((name) => name.startsWith("index.db")),
    [],
    "no index.db, -wal or -shm either",
  );

  // index: all five documents are added. A second run: already up to date.
  const synced = await testCli(t, host, ["index"]);
  assertExit(synced, 0, "index");
  assert.equal(synced.stdout, syncText({ added: 5, replaced: 0, removed: 0, failed: 0 }));
  const again = await testCli(t, host, ["index"]);
  assertExit(again, 0, "index again");
  assert.equal(again.stdout, "the index is up to date\n");
  assert.deepEqual(jsonOf(await testCli(t, host, ["index", "--json"])), { upToDate: true });

  // index --status: --json is core's indexStatus; the text's document count, chunk count, buildId, done, high and
  // revision values all match.
  const status = withStore(t, home, (store) => store.indexStatus());
  assert.ok(status.present && status.docs === 5 && status.chunks >= 5 && status.failedTotal === 0, "premise");
  const statusJson = await testCli(t, host, ["index", "--status", "--json"]);
  assertExit(statusJson, 0, "index --status --json");
  assert.deepEqual(jsonOf(statusJson), plain(status));
  const statusOut = await testCli(t, host, ["index", "--status"]);
  assert.equal(statusOut.stdout, statusText(status));
  assert.ok(statusOut.stdout.startsWith(`indexed documents (as of last sync): 5\nchunks: ${status.chunks}\n`));
  assert.ok(!statusOut.stdout.includes("this Node has"), "the same Unicode version gets no line");

  // On a Node with another Unicode version, index --status says so in one line and the index is still up to date.
  const revs = observersFor(t).index.revs;
  observersFor(t).index.revs = (values) => ({ ...values, unicode: "1.0" });
  try {
    const otherStatus = withStore(t, home, (store) => store.indexStatus());
    assert.ok(otherStatus.present && otherStatus.nodeUnicode === "1.0", "premise: the running value is reported");
    assert.deepEqual(jsonOf(await testCli(t, host, ["index", "--status", "--json"])), plain(otherStatus));
    const otherOut = await testCli(t, host, ["index", "--status"]);
    assert.equal(otherOut.stdout, statusText(otherStatus));
    assert.ok(otherOut.stdout.includes(`unicode: built on ${status.revs.unicode}, this Node has 1.0 (`));
    assert.equal((await testCli(t, host, ["index"])).stdout, "the index is up to date\n");
  } finally {
    observersFor(t).index.revs = revs;
  }

  // search: one subquery (spaces inside an argument do not split it into two). --json is store.search's result plus
  // project; text gives each hit in the same order.
  const zh = search({ queries: ["同步 防重放"] });
  assert.ok(
    zh.hits.some((hit) => hit.docId === ids.sync && hit.headings.join(" > ") === "同步 > 防重放"),
    "premise: the section on replay protection is found",
  );
  assert.equal(zh.stale, false);
  const zhJson = await testCli(t, host, ["search", "--json", "同步 防重放", "--cwd", app]);
  assertExit(zhJson, 0, "search --json");
  assert.deepEqual(jsonOf(zhJson), plain({ ...zh, project, avoided: NONE_AVOIDED }));
  const zhText = await testCli(t, host, ["search", "同步 防重放", "--cwd", join(app, "docs")]);
  assertExit(zhText, 0, "search");
  assert.equal(zhText.stderr, "");
  assert.equal(zhText.stdout, hitsText(zh));

  // Reading with the document id and range from the text output returns exactly that chunk's original text.
  const zhReads = readCommandsIn(zhText.stdout);
  assert.deepEqual(
    zhReads,
    zh.hits.map((hit) => ({ docId: hit.docId, start: hit.start, end: hit.end })),
  );
  for (const [index, ref] of zhReads.entries()) {
    const read = await testCli(t, host, [
      "read",
      ref.docId,
      "--start",
      String(ref.start),
      "--end",
      String(ref.end),
      "--cwd",
      app,
    ]);
    assertExit(read, 0, `read ${ref.docId}`);
    assert.equal(read.stdout, withNewline(zh.hits[index]?.text ?? ""), "the range in the output reads back the chunk");
  }

  // Multiple subqueries and --limit are passed to store.search unchanged. A three-level heading path runs outermost
  // to innermost.
  const multi = search({ queries: ["维护屏障", "maintenance barrier"], limit: 3 });
  assert.equal(multi.hits.length, 3, "premise: more than three chunks match");
  assert.ok(
    multi.hits.some((hit) => hit.headings.join(" > ") === "Operator guide > Maintenance > Maintenance barrier"),
    "premise: the nested section is among the hits",
  );
  const multiJson = await testCli(t, host, [
    "search",
    "维护屏障",
    "maintenance barrier",
    "--limit",
    "3",
    "--json",
    "--cwd",
    app,
  ]);
  assertExit(multiJson, 0, "search with two queries and --limit");
  assert.deepEqual(jsonOf(multiJson), plain({ ...multi, project, avoided: NONE_AVOIDED }));
  const multiText = await testCli(t, host, ["search", "维护屏障", "maintenance barrier", "--limit", "3", "--cwd", app]);
  assert.equal(multiText.stdout, hitsText(multi));

  // --kind: only that kind. paper finds only the paper; note does not find it but finds the note that also mentions
  // replay.
  const papers = search({ queries: ["replay"], docKinds: ["paper"] });
  assert.deepEqual([...new Set(papers.hits.map((hit) => hit.docId))], [ids.replay]);
  assert.deepEqual(
    jsonOf(await testCli(t, host, ["search", "replay", "--kind", "paper", "--json", "--cwd", app])),
    plain({ ...papers, project, avoided: NONE_AVOIDED }),
  );
  const notes = jsonOf(
    await testCli(t, host, ["search", "replay", "--kind", "note", "--json", "--cwd", app]),
  ) as SearchResult;
  assert.deepEqual(
    notes,
    plain({ ...search({ queries: ["replay"], docKinds: ["note"] }), project, avoided: NONE_AVOIDED }),
  );
  assert.ok(notes.hits.every((hit) => hit.docKind === "note") && notes.hits.some((hit) => hit.docId === ids.todo));

  // --folder: only the documents under that folder, in the catalog's forms; it combines with --kind, and a folder that
  // holds nothing gives no results.
  const inPapers = search({ queries: ["replay"], folder: "papers" });
  assert.deepEqual([...new Set(inPapers.hits.map((hit) => hit.docId))], [ids.replay]);
  assert.deepEqual(
    jsonOf(await testCli(t, host, ["search", "replay", "--folder", "papers/", "--json", "--cwd", app])),
    plain({ ...inPapers, project, avoided: NONE_AVOIDED }),
  );
  const inNotes = jsonOf(
    await testCli(t, host, ["search", "maintenance", "--folder", "~/notes", "--kind", "note", "--json", "--cwd", app]),
  ) as SearchResult;
  assert.deepEqual(
    inNotes,
    plain({
      ...search({ queries: ["maintenance"], folder: "notes", docKinds: ["note"] }),
      project,
      avoided: NONE_AVOIDED,
    }),
  );
  assert.deepEqual([...new Set(inNotes.hits.map((hit) => hit.docId))], [ids.todo]);
  assert.equal((await testCli(t, host, ["search", "replay", "--folder", "pap", "--cwd", app])).stdout, "no results\n");

  // Control characters in headings and sources become ?; the original text is printed as is (like read).
  const esc = search({ queries: ["escapeword"] });
  assert.ok(esc.hits.length > 0 && esc.hits[0]?.text.includes("\u001b[0m"), "premise: the raw text keeps the escape");
  const escText = await testCli(t, host, ["search", "escapeword", "--cwd", app]);
  assert.equal(escText.stdout, hitsText(esc));
  assert.ok(escText.stdout.includes("\u001b[0m stays raw"), "the chunk text is printed as it is");
  assert.ok(!escText.stdout.split("\n").slice(0, 3).join("\n").includes("\u001b"), "no escape in the header lines");

  // No hits: says there are no results.
  const none = await testCli(t, host, ["search", "nosuchwordanywhere", "--cwd", app]);
  assertExit(none, 0, "search without hits");
  assert.equal(none.stdout, "no results\n");

  // index --rebuild: buildId changes, the document count does not; output matches the no-option form (everything is
  // cleared and re-added).
  const beforeRebuild = withStore(t, home, (store) => store.indexStatus());
  const rebuilt = await testCli(t, host, ["index", "--rebuild"]);
  assertExit(rebuilt, 0, "index --rebuild");
  assert.equal(rebuilt.stdout, syncText({ added: 5, replaced: 0, removed: 0, failed: 0 }));
  const afterRebuild = withStore(t, home, (store) => store.indexStatus());
  assert.ok(beforeRebuild.present && afterRebuild.present);
  assert.notEqual(afterRebuild.buildId, beforeRebuild.buildId, "--rebuild starts a new build");
  assert.equal(afterRebuild.docs, beforeRebuild.docs);
  assert.equal(afterRebuild.chunks, beforeRebuild.chunks);
  assert.deepEqual(jsonOf(await testCli(t, host, ["index", "--rebuild", "--json"])), {
    added: 5,
    replaced: 0,
    removed: 0,
    failed: 0,
  });

  // stale: ingest one more document, then make the sync inside search report Busy. The index lags behind the state:
  // the new document is not found, text output ends with an extra line, and --json has stale true.
  fileAt(join(app, "docs", "late.md"), "# Late\n\nlateword arrives after the index. maintenance barrier again.\n");
  assertExit(await testCli(t, host, ["ingest", "docs/late.md", "--cwd", app]), 0, "ingest a late document");
  const lateId = docIdOf(t, home, appScope, "docs/late.md");
  const staleExpected = await whileSyncBusy(t, () => search({ queries: ["lateword", "maintenance"] }));
  assert.equal(staleExpected.stale, true, "premise: the index is behind the state");
  assert.ok(staleExpected.hits.length > 0, "premise: the old documents are still found");
  assert.ok(!staleExpected.hits.some((hit) => hit.docId === lateId), "premise: the late document is not indexed yet");
  const staleJson = await whileSyncBusy(t, () =>
    testCli(t, host, ["search", "lateword", "maintenance", "--json", "--cwd", app]),
  );
  assertExit(staleJson, 0, "search while the sync is busy");
  const staleResult = jsonOf(staleJson) as SearchResult;
  assert.equal(staleResult.stale, true);
  assert.deepEqual(staleResult, plain({ ...staleExpected, project, avoided: NONE_AVOIDED }));
  const staleText = await whileSyncBusy(t, () => testCli(t, host, ["search", "lateword", "maintenance", "--cwd", app]));
  assertExit(staleText, 0, "search text while the sync is busy");
  assert.equal(staleText.stdout, `${hitsText(staleExpected)}${STALE_LINE}`, "the last line says the index is stale");
  // After catching up: the new document is found and the line is gone.
  const fresh = await testCli(t, host, ["search", "lateword", "maintenance", "--cwd", app]);
  assertExit(fresh, 0, "search after catching up");
  assert.ok(!fresh.stdout.includes(STALE_LINE.trim()), "no stale line once the index caught up");
  const freshJson = jsonOf(
    await testCli(t, host, ["search", "lateword", "maintenance", "--json", "--cwd", app]),
  ) as SearchResult;
  assert.equal(freshJson.stale, false);
  assert.ok(freshJson.hits.some((hit) => hit.docId === lateId));

  // dropped: after the checks, guide.md's extracted-text blob is gone, so its chunks are dropped and counted in
  // dropped, and text output says so.
  const guideText = withStore(t, home, (store) => {
    const doc = store.state.document({ scope: appScope, docId: ids.guide, maxTier: "sensitive" });
    return doc?.versions.find((v) => v.version === doc.currentVersion)?.textHash;
  });
  assert.ok(guideText !== undefined);
  let removed = false;
  const droppedText = await withAfterStateRead(
    t,
    () => {
      if (removed) return;
      removed = true;
      rmSync(blobFile(home, guideText));
    },
    () => testCli(t, host, ["search", "maintenance barrier", "--cwd", app]),
  );
  assertExit(droppedText, 0, "search with an unreadable blob");
  const droppedJson = jsonOf(
    await testCli(t, host, ["search", "maintenance barrier", "--json", "--cwd", app]),
  ) as SearchResult;
  assert.ok(droppedJson.dropped > 0, "premise: some chunks of the guide were dropped");
  assert.ok(!droppedJson.hits.some((hit) => hit.docId === ids.guide));
  assert.equal(droppedText.stdout, `${hitsText(droppedJson)}${droppedLine(droppedJson.dropped)}`);

  // Failed documents: during the rebuild guide.md cannot be read and is recorded as failed; index suggests --status,
  // and --status lists it.
  const failedRebuild = await testCli(t, host, ["index", "--rebuild"]);
  assertExit(failedRebuild, 0, "index --rebuild with a missing blob");
  assert.equal(failedRebuild.stdout, syncText({ added: 5, replaced: 0, removed: 0, failed: 1 }));
  const failedStatus = withStore(t, home, (store) => store.indexStatus());
  assert.ok(failedStatus.present && failedStatus.failedTotal === 1 && failedStatus.failed[0]?.docId === ids.guide);
  assert.equal((await testCli(t, host, ["index", "--status"])).stdout, statusText(failedStatus));
  assert.deepEqual(jsonOf(await testCli(t, host, ["index", "--status", "--json"])), plain(failedStatus));

  // Usage errors exit with 2, with `error: Usage: …` and the command's usage on stderr; the --limit range is checked
  // by core, and 0 is InvalidArgument (1).
  const nine = Array.from({ length: 9 }, (_, i) => `q${i}`);
  for (const argv of [
    ["search"],
    ["search", ...nine],
    ["search", "x", "--limit", "abc"],
    ["search", "x", "--limit=-1"],
    ["search", "x", "--kind", "book"],
    ["index", "--status", "--rebuild"],
    ["index", "status", "--rebuild"],
    ["index", "extra"],
  ]) {
    const bad = await testCli(t, host, [...argv, "--cwd", app]);
    assertExit(bad, 2, argv.join(" "));
    assert.match(bad.stderr, /^error: Usage: [^\n]+\nusage: agent-whisker (search|index)\b/);
    assert.equal(bad.stdout, "");
  }
  const eight = await testCli(t, host, ["search", ...nine.slice(0, 8), "--json", "--cwd", app]);
  assertExit(eight, 0, "search with eight queries");
  for (const limit of ["0", "51"]) {
    const outOfRange = await testCli(t, host, ["search", "x", "--limit", limit, "--cwd", app]);
    assertExit(outOfRange, 1, `search --limit ${limit}`);
    assert.match(outOfRange.stderr, /^error: InvalidArgument: [^\n]+\n$/);
  }

  hosts.assertAll();
});

// ---------------------------------------------------------------------------
// 2. Scopes and tiers
// ---------------------------------------------------------------------------

// Guards the search row of the command table, "same scope as MCP: current project plus user, tiers up to
// personal" (which project applies):
// - searching inside project A's directory: A's and user's documents are found (including user's personal-tier
//   ones); B's and sensitive ones are not;
// - searching in a directory outside any project: only user's; --json project is null, and text output suggests
//   registering with agent-whisker project add;
// - --cwd pointing at project B: B's are found, A's are not.
// In each case --json equals the result of the test calling store.search with the same view, plus project.
test("the search command sees only the project of the working directory and the user scope", async (t: TestContext) => {
  const { homeDir, home, host, hosts } = await initialised(t);
  const alpha = makeRepo(dirAt(homeDir, "code", "alpha"), "https://example.com/team/alpha.git");
  const beta = makeRepo(dirAt(homeDir, "code", "beta"), "https://example.com/team/beta.git");
  const a = await addProject(t, host, home, alpha);
  const b = await addProject(t, host, home, beta);
  const outside = dirAt(homeDir, "elsewhere");

  fileAt(join(alpha, "docs", "a.md"), "# Alpha\n\nalphaword and sharedword live here.\n");
  fileAt(join(beta, "docs", "b.md"), "# Beta\n\nbetaword and sharedword live here.\n");
  fileAt(join(homeDir, "notes", "u.md"), "# User note\n\nuserword and sharedword live here.\n");
  fileAt(join(homeDir, "notes", "s.md"), "# Secret\n\nsecretword and sharedword live here.\n");
  assertExit(await testCli(t, host, ["ingest", "docs", "--cwd", alpha]), 0, "ingest alpha");
  assertExit(await testCli(t, host, ["ingest", "docs", "--cwd", beta]), 0, "ingest beta");
  assertExit(await testCli(t, host, ["ingest", "--tier", "personal", "notes/u.md"]), 0, "ingest a personal note");
  assertExit(await testCli(t, host, ["ingest", "--tier", "sensitive", "notes/s.md"]), 0, "ingest a sensitive note");
  const ids = {
    alpha: docIdOf(t, home, a.scope, "docs/a.md"),
    beta: docIdOf(t, home, b.scope, "docs/b.md"),
    user: docIdOf(t, home, "user", "notes/u.md"),
    secret: docIdOf(t, home, "user", "notes/s.md"),
  };
  // Precondition: all four documents match sharedword in the sensitive view (all are indexed), so only what lies
  // outside the view is filtered out.
  const everything = withStore(t, home, (store) =>
    store.search({ scopes: [a.scope, b.scope, "user"], maxTier: "sensitive", queries: ["sharedword"] }),
  );
  assert.deepEqual([...new Set(everything.hits.map((hit) => hit.docId))].sort(), Object.values(ids).sort());

  const expected = (scopes: string[], queries: string[], projectValue: unknown) =>
    plain({
      ...withStore(t, home, (store) => store.search({ scopes, maxTier: "personal", queries })),
      project: projectValue,
      avoided: NONE_AVOIDED,
    });
  const alphaProject = { projectId: a.projectId, name: "alpha" };
  const betaProject = { projectId: b.projectId, name: "beta" };

  // In a subdirectory of project A: A's and user's (personal tier); none of B's and no sensitive ones.
  const inAlpha = await testCli(t, host, ["search", "sharedword", "--json", "--cwd", join(alpha, "docs")]);
  assertExit(inAlpha, 0, "search in alpha");
  assert.deepEqual(docIdsOf(inAlpha), [ids.alpha, ids.user].sort());
  assert.deepEqual(jsonOf(inAlpha), expected([a.scope, "user"], ["sharedword"], alphaProject));
  for (const word of ["betaword", "secretword"]) {
    const hidden = await testCli(t, host, ["search", word, "--cwd", alpha]);
    assertExit(hidden, 0, `search ${word} in alpha`);
    assert.equal(hidden.stdout, "no results\n", `${word} is outside the view of alpha`);
  }
  assert.deepEqual(
    docIdsOf(await testCli(t, host, ["search", "alphaword", "userword", "--json", "--cwd", alpha])),
    [ids.alpha, ids.user].sort(),
  );

  // A directory outside any project: only user's; project is null; text output suggests registering a project
  // (results are still given).
  const noProject = await testCli(t, host, ["search", "sharedword", "--json", "--cwd", outside]);
  assertExit(noProject, 0, "search outside every project");
  assert.deepEqual(docIdsOf(noProject), [ids.user]);
  assert.deepEqual(jsonOf(noProject), expected(["user"], ["sharedword"], null));
  const noProjectText = await testCli(t, host, ["search", "sharedword", "--cwd", outside]);
  const userOnly = withStore(t, home, (store) =>
    store.search({ scopes: ["user"], maxTier: "personal", queries: ["sharedword"] }),
  );
  assert.equal(noProjectText.stdout, `${hitsText(userOnly)}${noProjectLine(outside)}`);
  const nothingOutside = await testCli(t, host, ["search", "alphaword", "--cwd", outside]);
  assert.equal(nothingOutside.stdout, `no results\n${noProjectLine(outside)}`);

  // --cwd pointing at project B: B's and user's, none of A's.
  const inBeta = await testCli(t, host, ["search", "sharedword", "--json", "--cwd", beta]);
  assert.deepEqual(docIdsOf(inBeta), [ids.beta, ids.user].sort());
  assert.deepEqual(jsonOf(inBeta), expected([b.scope, "user"], ["sharedword"], betaProject));
  assert.equal((await testCli(t, host, ["search", "alphaword", "--cwd", beta])).stdout, "no results\n");

  hosts.assertAll();
});

/** Runs the real embedding entry point with this test's observer options. */
function testCli(
  t: TestContext,
  host: Parameters<typeof baseCli>[0],
  argv: readonly string[],
  options: NonNullable<Parameters<typeof baseCli>[2]> = {},
): Promise<CliResult> {
  return baseCli(host, argv, { ...options, observers: observersFor(t) });
}

// A grouped hit carries its document's tier and kind, so a caller need not read the catalog to place it.
test("search --group document gives each document's tier and kind", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const host = fakeHost({ homeDir });
  const keyStore = memoryKeyStore();
  const run = (argv: string[]) => baseCli(host, argv, { keyStore });
  assertExit(await run(["init"]), 0, "init");
  const open = fileAt(join(homeDir, "notes", "open.md"), "# Harbour open\n\nThe harbour lantern is lit.\n");
  const kept = fileAt(join(homeDir, "notes", "kept.md"), "# Harbour kept\n\nThe harbour lantern is dim.\n");
  assertExit(await run(["ingest", open, "--kind", "note"]), 0, "ingest open");
  assertExit(await run(["ingest", kept, "--tier", "personal", "--kind", "paper"]), 0, "ingest personal");
  const { documents } = cliJsonOf(await run(["search", "lantern", "--group", "document", "--no-rerank", "--json"])) as {
    documents: { title: string; tier: string; docKind: string }[];
  };
  assert.deepEqual(documents.map((doc) => [doc.title, doc.tier, doc.docKind]).sort(), [
    ["Harbour kept", "personal", "paper"],
    ["Harbour open", "open", "note"],
  ]);
});
