import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  openStore,
  type SessionHit,
  type SessionItem,
  type SessionReadResult,
  type SessionRoots,
  type SessionSearchQuery,
  type SessionSearchResult,
  type Store,
  sessionRoots,
} from "../../packages/core/src/index.ts";
import { SESSION_SOURCES } from "../../packages/core/src/session-files.ts";
import { TOKENIZER_REV } from "../../packages/core/src/tokenize.ts";
import { writeClaude, writeCodex } from "../helpers/session-writers.ts";
import { ingestText, matchDocs } from "./index-helpers.ts";
import { fixtures, newStore, startChild, tempDir, throwsStoreError } from "./store-helpers.ts";

test("opening a t1 store rebuilds both word indexes from retained truth without collecting sources", (t) => {
  const env = setup(t);
  const doc = ingestText(env.store, env.root, "tax", "递延所得税资产").docId;
  const file = writeClaude(env.roots, {
    id: "54eaafdd-0000-4000-8000-000000000001",
    cwd: env.root,
    steps: [{ time: "2026-10-04T00:00:00Z", say: "user", text: "递延所得税资产" }],
  });
  env.store.syncIndex();
  env.store.syncSessions(env.roots);
  env.store.close();
  rmSync(file);
  rmSync(join(env.root, "notes", "tax.md"));
  {
    using docs = new DatabaseSync(join(env.home, "derived", "index.db"));
    using sessions = new DatabaseSync(join(env.home, "derived", "sessions.db"));
    docs.exec("DELETE FROM chunk_fts; UPDATE index_meta SET value = 't1' WHERE key = 'tokenizer_rev'");
    sessions.exec("DELETE FROM entry_fts; UPDATE session_meta SET value = 't1/previous' WHERE key = 'rev'");
  }
  const store = env.reopen();
  const status = store.indexStatus();
  assert.ok(status.present);
  assert.equal(status.revs.tokenizerRev, TOKENIZER_REV);
  assert.deepEqual(matchDocs(env.home, "所得税"), [doc]);
  assert.equal(hits(store, ["所得税"]).length, 1);
  using truth = new DatabaseSync(join(env.home, "truth", "sessions.db"), { readOnly: true });
  assert.equal(truth.prepare("SELECT gone_ms FROM files WHERE path = ?").get(file)?.gone_ms, null);
});

test("main session summary counts matching directories without conflating literal or sibling paths", (t) => {
  const { store, roots } = setup(t);
  const directory = "C:\\Mixed_[x]%";
  const except = { session: "54eaafdd-0000-4000-8000-000000000001", harness: "claude" as const };
  for (const [index, cwd] of [directory, `${directory.toLowerCase()}\\nested`, `${directory}-sibling`].entries()) {
    writeClaude(roots, {
      id: `54eaafdd-0000-4000-8000-00000000000${index + 1}`,
      cwd,
      steps: [{ time: `2026-10-0${3 - index}T00:00:00Z`, say: "user", text: "summary" }],
    });
  }
  assert.equal(store.mainSessionSummary({ cwd: directory }).sessions, 0);
  store.syncSessions(roots);
  assert.deepEqual(store.mainSessionSummary({ cwd: `${directory}\\`, except }), {
    sessions: 1,
    lastMs: Date.parse("2026-10-02T00:00:00Z"),
  });
});

/** Synthetic session file path relative to its provider's session directory. */
const CLAUDE_MAIN = "-Users-me-bikes/1f0e2d3c-0000-4000-8000-000000000001.jsonl";
const CODEX_FILE = "2026/03/14/rollout-2026-03-14T12-00-00-2c0e2d3c-0000-4000-8000-000000000002.jsonl";
const PI_FILE = "--Users-me-garden-compost--/2026-04-02T12-00-00-000Z_3c0e2d3c-0000-4000-8000-000000000003.jsonl";

/** Fixed current time: 2026-05-01T00:00:00Z. */
const NOW = Date.UTC(2026, 4, 1);

// Parent links are independent of dialogue versions; old stores, missing sources, and native aliases use synthetic data.
test("subagent links survive old writers and support parent filters and aliases", (t) => {
  const env = setup(t);
  const parentNative = "2c0e2d3c-0000-4000-8000-000000000002";
  const child = join(env.roots.codex, "rollout-child.jsonl");
  cpSync(join(fixtures, "codex-child.jsonl"), child);
  env.store.syncSessions(env.roots);
  const parent = env.store.readSession({ session: parentNative });
  const codex = env.store.readSession({ session: "child-thread" });
  assert.equal(codex.parent, parent.session);
  assert.equal(codex.subagent, true);
  const claude = env.store.readSession({ session: "a1b2c3" });
  assert.equal(env.store.readSession({ session: "agent-a1b2c3" }).session, claude.session);
  assert.equal(claude.parent, env.store.readSession({ session: "1f0e2d3c-0000-4000-8000-000000000001" }).session);
  const list = env.store.searchSessions({ parent: parent.session });
  assert.equal(list.mode, "sessions");
  if (list.mode === "sessions")
    assert.deepEqual(
      list.sessions.map((s) => [s.session, s.parent]),
      [[codex.session, parent.session]],
    );
  assert.equal(hits(env.store, ["childneedle"], { parent: parentNative })[0]?.parent, parent.session);
  const groups = env.store.searchSessions({ parent: parentNative, queries: ["childneedle"], group: "session" });
  assert.equal(groups.mode, "groups");
  if (groups.mode === "groups") assert.equal(groups.groups[0]?.parent, parent.session);
  // An unknown parent is NoSuchSession, as for session_read, so it is not mistaken for a parent without children.
  throwsStoreError(() => env.store.searchSessions({ parent: "no-such-parent" }), "NoSuchSession");
  throwsStoreError(() => env.store.searchSessions({ parent: codex.session }), "NoSuchSession");
  const noChildren = env.store.searchSessions({ parent: "3c0e2d3c-0000-4000-8000-000000000003" });
  assert.equal(noChildren.mode, "sessions");
  if (noChildren.mode === "sessions") assert.deepEqual(noChildren.sessions, []);
  assert.deepEqual(hits(env.store, ["childneedle"], { parent: claude.parent }), []);
  throwsStoreError(() => env.store.searchSessions({ parent: "" }), "InvalidArgument");
  using db = new DatabaseSync(join(env.home, "truth", "sessions.db"));
  db.exec("DROP TABLE session_links");
  assert.equal(env.store.readSession({ session: codex.session }).parent, undefined);
  assert.equal(hits(env.store, ["childneedle"])[0]?.parent, undefined);
  const oldList = env.store.searchSessions({ parent: parent.session });
  assert.equal(oldList.mode, "sessions");
  if (oldList.mode === "sessions") assert.deepEqual(oldList.sessions, []);
  const missing = join(
    env.roots.claude,
    "-Users-me-bikes/1f0e2d3c-0000-4000-8000-000000000001/subagents/agent-a1b2c3.jsonl",
  );
  rmSync(missing);
  const before = db.prepare("SELECT entry_id FROM entries ORDER BY entry_id").all();
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    db.prepare("SELECT entry_id FROM entries ORDER BY entry_id").all(),
    before,
    "metadata backfill does not replace entries",
  );
  assert.equal(env.store.readSession({ session: "child-thread" }).parent, parent.session);
  assert.equal(env.store.readSession({ session: "a1b2c3" }).parent, claude.parent);
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'session_links'").get()?.strict, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_list(session_links)").all(), []);
  db.prepare("INSERT INTO session_links(id, parent_native_id, agent_id) VALUES ('orphan', NULL, NULL)").run();
  env.store.syncSessions(env.roots);
  assert.equal(db.prepare("SELECT 1 FROM session_links WHERE id = 'orphan'").get(), undefined);
  db.prepare("UPDATE session_links SET agent_id = 'child-thread' WHERE id = ?").run(claude.session);
  throwsStoreError(() => env.store.readSession({ session: "child-thread" }), "NoSuchSession");
  env.store.forgetSession(claude.session);
  assert.equal(db.prepare("SELECT 1 FROM session_links WHERE id = ?").get(claude.session), undefined);
});

// A listing resolves parents in its own snapshot: it checks for session_links once and queries a parent only for a
// subagent row, since a main session has none. The answer is the same: main sessions carry no parent, subagents theirs.
test("a listing checks for the links table once and looks up parents only for subagent rows", (t) => {
  const env = setup(t);
  const child = join(env.roots.codex, "rollout-child.jsonl");
  cpSync(join(fixtures, "codex-child.jsonl"), child);
  env.store.syncSessions(env.roots);
  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  const linkStatements = () =>
    prepare.mock.calls.filter((call) => String(call.arguments[0]).includes("session_links")).length;
  const mains = env.store.searchSessions({ subagents: false });
  assert.ok(mains.mode === "sessions" && mains.sessions.length === 3);
  assert.ok(
    mains.sessions.every((s) => !s.subagent && !("parent" in s)),
    "main sessions carry no parent",
  );
  assert.equal(linkStatements(), 1, "one check for the table, no parent query for a main session");
  prepare.mock.resetCalls();
  const all = env.store.searchSessions({});
  assert.ok(all.mode === "sessions");
  const children = all.sessions.filter((s) => s.subagent);
  assert.equal(children.length, 2);
  assert.ok(
    children.every((s) => typeof s.parent === "string"),
    "each subagent keeps its parent",
  );
  assert.ok(all.sessions.every((s) => s.subagent || !("parent" in s)));
  assert.equal(linkStatements(), 2, "one check for the table and one parent query, prepared once for the listing");
  prepare.mock.restore();
});

// Codex subagents without a parent ID are checked once per source; replacements preserving size/mtime must still be rechecked.
test("unresolvable codex links are checked once per file version", (t) => {
  const env = setup(t);
  const child = join(env.roots.codex, "rollout-child.jsonl");
  const original = readFileSync(join(fixtures, "codex-child.jsonl"), "utf8");
  const orphaned = original.replace('"parent_thread_id"', '"parent_thread_xx"');
  assert.equal(orphaned.length, original.length);
  const fixed = new Date(NOW - 60_000);
  writeFileSync(child, original);
  utimesSync(child, fixed, fixed);
  env.store.syncSessions(env.roots);
  const id = env.store.readSession({ session: "child-thread" }).session;
  using db = new DatabaseSync(join(env.home, "truth", "sessions.db"));
  db.prepare("DELETE FROM session_links WHERE id = ?").run(id);
  writeFileSync(child, orphaned);
  utimesSync(child, fixed, fixed);
  env.store.syncSessions(env.roots);
  const link = db.prepare("SELECT parent_native_id, checked_path, checked_stamp FROM session_links WHERE id = ?");
  assert.equal(link.get(id)?.parent_native_id, null);
  assert.equal(link.get(id)?.checked_path, child);
  assert.equal(typeof link.get(id)?.checked_stamp, "string");
  db.exec(`CREATE TRIGGER rechecked_link BEFORE UPDATE ON session_links
           BEGIN SELECT RAISE(ABORT, 'unchanged source was rechecked'); END`);
  env.store.syncSessions(env.roots);
  db.exec("DROP TRIGGER rechecked_link");
  const replacement = `${child}.replacement`;
  writeFileSync(replacement, original);
  utimesSync(replacement, fixed, fixed);
  renameSync(replacement, child);
  env.store.syncSessions(env.roots);
  assert.equal(
    env.store.readSession({ session: id }).parent,
    env.store.readSession({ session: "2c0e2d3c-0000-4000-8000-000000000002" }).session,
  );
});

// A shortened source must not replace retained dialogue but may supply a new parent link.
test("link backfill reads a shortened source without replacing kept dialogue", (t) => {
  const env = setup(t);
  const child = join(env.roots.codex, "rollout-child.jsonl");
  const original = readFileSync(join(fixtures, "codex-child.jsonl"), "utf8");
  const fixed = new Date(NOW - 60_000);
  writeFileSync(child, original);
  utimesSync(child, fixed, fixed);
  env.store.syncSessions(env.roots);
  const id = env.store.readSession({ session: "child-thread" }).session;
  using db = new DatabaseSync(join(env.home, "truth", "sessions.db"));
  db.prepare("DELETE FROM session_links WHERE id = ?").run(id);
  writeFileSync(child, original.replace('"parent_thread_id"', '"parent_thread_xx"'));
  utimesSync(child, fixed, fixed);
  env.store.syncSessions(env.roots);
  assert.equal(
    typeof db.prepare("SELECT checked_stamp FROM session_links WHERE id = ?").get(id)?.checked_stamp,
    "string",
  );
  assert.equal(env.store.readSession({ session: id }).parent, undefined);
  const kept = db.prepare("SELECT path, size, mtime_us FROM files WHERE id = ?");
  const before = kept.get(id);
  writeFileSync(child, original.slice(0, original.indexOf("\n") + 1));
  env.store.syncSessions(env.roots);
  assert.deepEqual(kept.get(id), before, "a shortened parse must not replace the accepted file version");
  assert.equal(hits(env.store, ["childneedle"])[0]?.session, id, "retained dialogue is still indexed");
  assert.equal(
    env.store.readSession({ session: id }).parent,
    env.store.readSession({ session: "2c0e2d3c-0000-4000-8000-000000000002" }).session,
  );
});

// Missing Codex sources cannot yield guessed links from retained dialogue; ambiguous native parent IDs omit links.
test("unknown and ambiguous parents stay unresolved", (t) => {
  const env = setup(t);
  const child = join(env.roots.codex, "rollout-child.jsonl");
  cpSync(join(fixtures, "codex-child.jsonl"), child);
  env.store.syncSessions(env.roots);
  const read = env.store.readSession({ session: "child-thread" });
  using db = new DatabaseSync(join(env.home, "truth", "sessions.db"));
  db.prepare("UPDATE sessions SET harness = 'codex', native_id = ? WHERE harness = 'pi'").run(
    "2c0e2d3c-0000-4000-8000-000000000002",
  );
  assert.equal(env.store.readSession({ session: read.session }).parent, undefined);
  db.exec("DROP TABLE session_links");
  rmSync(child);
  env.store.syncSessions(env.roots);
  assert.equal(env.store.readSession({ session: read.session }).parent, undefined);
});

// next is the first unreturned entry; from must not apply the default two leading entries, nor a given before.
test("read continuation starts exactly at from and ignores context before it", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const id = "1f0e2d3c-0000-4000-8000-000000000001";
  const contextual = env.store.readSession({ session: id, at: 2 });
  assert.equal(contextual.from, 0);
  const continued = env.store.readSession({ session: id, from: 2 });
  assert.equal(continued.from, 2);
  assert.equal(continued.items[0]?.at, 2);
  // A window that ends before the last entry names the next one although nothing was cut; the last entry has none.
  const early = env.store.readSession({ session: id, from: 1, after: 1 });
  assert.deepEqual([early.to, early.truncated, early.next], [2, false, 3]);
  assert.equal(continued.next, null);
  for (const [extra, ignored] of [
    [{ at: 0 }, ["at"]],
    [{ before: 1 }, ["before"]],
  ] as const) {
    const { ignored: named, ...read } = env.store.readSession({ session: id, from: 1, ...extra });
    assert.deepEqual(named, ignored);
    assert.deepEqual(read, env.store.readSession({ session: id, from: 1 }));
  }
  throwsStoreError(() => env.store.readSession({ session: id, from: -1 }), "InvalidArgument");
});

// Beside from, an omitted after reads on until the budget is full: the answer stops before the first entry that does
// not fit and names it in next. An explicit after keeps its meaning, at keeps its default window, and a session that
// fits is read to its end with no next.
test("readSession from without after reads on until the budget is full", (t) => {
  const env = setup(t);
  writeRounds(env.roots, 40, "x".repeat(400));
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  const page = read({ from: 0 });
  assert.deepEqual(page, read({ from: 0, after: Number.MAX_SAFE_INTEGER }));
  assert.ok(page.items.length > 20, `${page.items.length} entries`);
  assert.deepEqual([page.truncated, page.leftOut, page.next], [true, { before: false, after: true }, page.to + 1]);
  assert.deepEqual(
    read({ from: page.next ?? 0, after: 3 }).items.map((item) => item.at),
    [0, 1, 2, 3].map((i) => (page.next ?? 0) + i),
  );
  assert.deepEqual(
    read({ at: 20 }).items.map((item) => item.at),
    Array.from({ length: 11 }, (_, i) => 18 + i),
  );
  const short = env.store.readSession({ session: "1f0e2d3c-0000-4000-8000-000000000001", from: 1 });
  assert.deepEqual([short.from, short.to, short.truncated, short.next], [1, short.entries - 1, false, null]);
});

// A read uses one locator. Given several, the first of whole, from, at and tail is read exactly as if it were alone and
// the others are named in ignored; so are before beside anything but at and after beside tail or whole. Beside an
// explicit maxBytes, whole reads forward within it from from, or from entry 0: from is then where it reads on.
test("readSession given several locators uses the first in a fixed order and names the others", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "1f0e2d3c-0000-4000-8000-000000000001", ...query });
  const sameAs = (query: object, alone: object, ignored: readonly string[]) => {
    const { ignored: named, ...rest } = read(query);
    assert.deepEqual(named, ignored, JSON.stringify(query));
    assert.deepEqual(rest, read(alone), JSON.stringify(query));
  };
  const locators: [string, object][] = [
    ["whole", { whole: true }],
    ["from", { from: 1 }],
    ["at", { at: 1 }],
    ["tail", { tail: 1 }],
  ];
  for (const [i, [, first]] of locators.entries()) {
    for (const [b, second] of locators.slice(i + 1)) sameAs({ ...first, ...second }, first, [b]);
  }
  sameAs({ tail: 1, at: 1, from: 1 }, { from: 1 }, ["at", "tail"]);
  sameAs({ at: 1, whole: false, tail: 2 }, { at: 1 }, ["tail"]);
  assert.equal(read({ at: 1, whole: false }).items[0]?.at, 0, "whole: false names no place");
  for (const [locator, query] of locators.filter(([name]) => name !== "at")) {
    sameAs({ ...query, before: 1 }, query, ["before"]);
    if (locator !== "from") sameAs({ ...query, after: 1 }, query, ["after"]);
  }
  // Beside an explicit maxBytes, whole reads forward within it, from entry 0 or from from: whole is not ignored.
  assert.deepEqual(read({ whole: true, maxBytes: 4096 }), read({ from: 0, maxBytes: 4096 }));
  sameAs({ whole: true, at: 1, before: 1, after: 2, maxBytes: 1 }, { from: 0, maxBytes: 1 }, ["at", "before", "after"]);
  sameAs({ whole: true, tail: 2, from: 1, before: 1, maxBytes: 8192 }, { from: 1, maxBytes: 8192 }, ["tail", "before"]);
  sameAs({ whole: true, at: 99, before: 1, after: 2 }, { whole: true }, ["at", "before", "after"]);
  assert.equal(read({ from: 1, after: 1 }).to, 2, "after counts on from from");
  assert.equal("ignored" in read({ at: 1, before: 1, after: 1 }), false, "a read with one locator ignores nothing");
});

/** Environment with copied provider directories, a new store, and an open handle closed after the test. */
function setup(t: TestContext): { root: string; roots: SessionRoots; home: string; store: Store; reopen(): Store } {
  const root = tempDir(t);
  cpSync(join(fixtures, "sessions"), join(root, "agents"), { recursive: true });
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude", "projects"),
    codex: join(root, "agents", "codex", "sessions"),
    pi: join(root, "agents", "pi", "agent", "sessions"),
    // An existing directory without an Antigravity install: present, holding no session.
    antigravity: join(root, "agents", "antigravity"),
    // An existing directory without dsh sessions: present, holding none.
    dsh: join(root, "agents", "dsh"),
  };
  mkdirSync(roots.antigravity);
  mkdirSync(roots.dsh);
  const home = newStore(root);
  let store = openStore({ home, now: () => NOW, yieldCheck: false });
  t.after(() => store.close());
  return {
    root,
    roots,
    home,
    get store() {
      return store;
    },
    reopen() {
      store.close();
      store = openStore({ home, now: () => NOW, yieldCheck: false });
      return store;
    },
  };
}

/** Searches and returns hits, asserting a search response rather than a listing. */
function hits(store: Store, queries: string[], extra: Record<string, unknown> = {}): SessionHit[] {
  const result = store.searchSessions({ queries, ...extra });
  assert.equal(result.mode, "hits");
  return result.mode === "hits" ? result.hits : [];
}

/** Provider skipped-row count from sessionStatus, or null without an index/provider. */
function skippedOf(store: Store, harness: string): unknown {
  const status = store.sessionStatus();
  if (!status.present) return null;
  return status.harnesses.find((h) => h.harness === harness)?.skipped ?? null;
}

/** Sorted providers of sessions matching a query. */
function harnessesOf(found: readonly SessionHit[]): string[] {
  return [...new Set(found.map((hit) => hit.harness))].sort();
}

// For each format, index user/agent dialogue and tool names/arguments, but exclude tool results, reasoning,
// system/developer messages, injected Codex environment/AGENTS.md, Claude isMeta, and attachments.
// Hits include session ID, provider, cwd, time, speaker, excerpt, and entry index.
test("each format indexes what was said and the tool calls, and nothing from results, thinking or system messages", (t: TestContext) => {
  const env = setup(t);
  const synced = env.store.syncSessions(env.roots);
  assert.deepEqual(synced, { files: 4, parsed: 4, removed: 0, unchanged: 0, missing: [] });

  const said: [string, string, "user" | "assistant" | "tool"][] = [
    ["squeaks", "claude", "user"],
    ["degreaser", "claude", "assistant"],
    ["derailleur", "claude", "tool"],
    ["curling", "codex", "user"],
    ["mulch around the stems", "codex", "assistant"],
    ["watering-log", "codex", "tool"],
    ["apply_patch", "codex", "tool"],
    ["heap", "pi", "user"],
    ["core stays warm", "pi", "assistant"],
    ["compost-log", "pi", "tool"],
    ["garden/bins", "pi", "tool"],
  ];
  for (const [query, harness, role] of said) {
    const found = hits(env.store, [query]);
    assert.ok(found.length > 0, `${query} is found`);
    const first = found[0] as SessionHit;
    assert.equal(first.harness, harness, query);
    assert.equal(first.role, role, query);
    assert.ok(
      first.excerpt.toLowerCase().includes(query.split(" ")[0] ?? query),
      `the excerpt shows ${query}: ${first.excerpt}`,
    );
    assert.match(first.session, new RegExp(`^${harness}-[0-9a-f]{16}$`));
    assert.equal(typeof first.at, "number");
    assert.ok(first.timeMs > Date.UTC(2026, 0, 1));
  }
  const codexHit = hits(env.store, ["curling"])[0] as SessionHit;
  assert.equal(codexHit.cwd, "/Users/me/garden/tomatoes");
  assert.equal(codexHit.timeMs, Date.parse("2026-03-14T12:00:10.000Z"));

  for (const hidden of [
    "zebrafish", // Claude Code tool result.
    "quokka", // Claude Code reasoning.
    "marmoset", // Claude Code isMeta row.
    "pelican", // Claude Code system row.
    "lemur", // Claude Code attachment.
    "narwhal", // Codex reasoning.
    "axolotl", // Codex tool result.
    "wombat", // Codex custom_tool_call_output.
    "pangolin", // Codex developer messages and base_instructions.
    "flamingo", // Codex-injected AGENTS.md and environment.
    "okapi", // pi reasoning.
    "capybara", // pi tool result.
    "tapir", // pi system message.
    "iguana", // Output from pi's bashExecution.
  ]) {
    assert.deepEqual(hits(env.store, [hidden]), [], `${hidden} must not be found`);
  }
});

// Search is independent of project/cwd, but harness, cwd-prefix, since, and until filters must apply.
// Cap each session at three hits even though the pi fixture mentions compost six times.
test("searches reach every session, harness, cwd, since and until narrow them, and one session gives at most three hits", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);

  const compost = hits(env.store, ["compost"], { limit: 50 });
  assert.equal(compost.length, 3, "one session gives at most three hits");
  assert.ok(compost.every((hit) => hit.harness === "pi"));

  const wide = ["chain", "tomato", "compost"];
  assert.deepEqual(harnessesOf(hits(env.store, wide, { limit: 50 })), ["claude", "codex", "pi"]);
  assert.deepEqual(harnessesOf(hits(env.store, wide, { harness: "codex", limit: 50 })), ["codex"]);
  assert.deepEqual(harnessesOf(hits(env.store, wide, { cwd: "/Users/me/garden", limit: 50 })), ["codex", "pi"]);
  assert.deepEqual(harnessesOf(hits(env.store, wide, { cwd: "/Users/me/garden/compost", limit: 50 })), ["pi"]);
  assert.deepEqual(harnessesOf(hits(env.store, wide, { since: "2026-03-10", limit: 50 })), ["codex", "pi"]);
  assert.deepEqual(harnessesOf(hits(env.store, wide, { until: "2026-03-20", limit: 50 })), ["claude", "codex"]);
  assert.deepEqual(
    harnessesOf(hits(env.store, wide, { since: "2026-03-14T00:00:00Z", until: "2026-03-14T23:59:59Z", limit: 50 })),
    ["codex"],
  );
  // Query fusion ranks a hit matching both queries above one matching only one.
  const fused = hits(env.store, ["degreaser", "chain"]);
  assert.equal(fused[0]?.role, "assistant", "the entry matching both queries comes first");

  // Invalid arguments throw InvalidArgument before reading.
  for (const bad of [
    { queries: "chain" },
    { queries: Array.from({ length: 9 }, () => "x") },
    { harness: "cursor" },
    { since: "yesterday" },
    { until: "2026-13-01" },
    { limit: 0 },
    { project: "x" },
  ]) {
    throwsStoreError(() => env.store.searchSessions(bad as never), "InvalidArgument");
  }
});

// session keeps hits to one session, named as readSession takes it, and lifts the three-hit cap: inside one session the
// cap would only hide hits. limit then counts hits, also with group. The other filters still apply.
test("a session filter searches one session without the three-hit cap", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const pi = hits(env.store, ["compost"])[0]?.session ?? "";
  const ats = (found: readonly SessionHit[]) => found.map((hit) => hit.at).sort((a, b) => a - b);
  const inside = hits(env.store, ["compost"], { session: pi, limit: 50 });
  assert.deepEqual(ats(inside), [0, 2, 3, 5, 6, 7], "every matching entry of the session");
  assert.ok(inside.every((hit) => hit.session === pi));
  assert.deepEqual(
    hits(env.store, ["compost"], { session: "3c0e2d3c-0000-4000-8000-000000000003", limit: 50 }),
    inside,
  );
  assert.equal(hits(env.store, ["compost"], { session: pi, limit: 4 }).length, 4);
  const grouped = env.store.searchSessions({ queries: ["compost"], session: pi, group: "session", limit: 4 });
  assert.deepEqual(grouped.mode === "groups" ? grouped.groups.map((group) => group.hits.length) : grouped, [4]);
  assert.deepEqual(hits(env.store, ["compost"], { session: pi, harness: "claude" }), []);
  assert.deepEqual(hits(env.store, ["chain"], { session: pi }), []);
  // A child alias names a subagent session.
  const child = hits(env.store, ["spoke"], { session: "agent-a1b2c3" });
  assert.ok(child.length > 0 && child.every((hit) => hit.subagent), JSON.stringify(child));
  const listed = env.store.searchSessions({ session: pi });
  assert.deepEqual(listed.mode === "sessions" ? listed.sessions.map((s) => s.session) : listed, [pi]);
  throwsStoreError(
    () => env.store.searchSessions({ queries: ["compost"], session: "pi-0000000000000000" }),
    "NoSuchSession",
  );
  for (const session of ["", "x".repeat(513), 7]) {
    throwsStoreError(() => env.store.searchSessions({ queries: ["compost"], session } as never), "InvalidArgument");
  }
});

// Without queries, list sessions newest first. Titles use the first user message, excluding Claude isMeta
// and injected Codex guidance. Include provider, cwd, first/last times, and entry count.
// The Claude Code fixture holds a title Claude Code generated (an ai-title line), which wins over the first words.
test("without queries the sessions are listed newest first, titled by the source's title or the user's first words", (t: TestContext) => {
  const env = setup(t);
  const before = env.store.searchSessions({});
  assert.deepEqual(before, { mode: "sessions", syncedMs: null, sessions: [] }, "an index never synced lists nothing");
  env.store.syncSessions(env.roots);
  const listed = env.store.searchSessions({ queries: [] });
  assert.equal(listed.mode, "sessions");
  if (listed.mode !== "sessions") return;
  assert.equal(listed.syncedMs, NOW);
  assert.deepEqual(
    listed.sessions.map((s) => [s.harness, s.title, s.entries, s.subagent]),
    [
      ["pi", "How often should I turn the compost heap?", 9, false],
      ["codex", "Why are the leaves of my tomato plants curling upward?", 4, false],
      ["claude", "Fixing a squeaky chain", 4, false],
      ["claude", "Find every note that mentions spoke tension.", 2, true],
    ],
  );
  const pi = listed.sessions[0];
  assert.equal(pi?.cwd, "/Users/me/garden/compost");
  assert.equal(pi?.firstMs, Date.parse("2026-04-02T12:00:05.000Z"));
  assert.equal(pi?.lastMs, Date.parse("2026-04-02T12:04:30.000Z"));
  const limited = env.store.searchSessions({ limit: 1, harness: "claude" });
  assert.equal(limited.mode === "sessions" ? limited.sessions.length : -1, 1);
});

test("recent sessions page without gaps and reject invalid bounds and cursors", (t) => {
  const env = setup(t);
  const pi = join(env.roots.pi as string, PI_FILE);
  writeFileSync(join(dirname(pi), "tie.jsonl"), readFileSync(pi, "utf8").replaceAll("3c0e2d3c", "4c0e2d3c"));
  env.store.syncSessions(env.roots);
  const all = env.store.searchSessions({ limit: 50 });
  assert.equal(all.mode, "sessions");
  if (all.mode !== "sessions") return;
  // limit has no maximum; past the old 50 it still lists everything once, without next.
  assert.deepEqual(env.store.searchSessions({ limit: 51 }), all);
  assert.deepEqual(env.store.searchSessions({ limit: Number.MAX_SAFE_INTEGER }), all);
  assert.equal(all.sessions[0]?.lastMs, all.sessions[1]?.lastMs, "page boundary splits a timestamp tie");
  const ids: string[] = [];
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const found = env.store.searchSessions({ limit: 1, ...(after === undefined ? {} : { after }) });
    assert.equal(found.mode, "sessions");
    if (found.mode !== "sessions") return;
    ids.push(...found.sessions.map((s) => s.session));
    after = found.next;
    if (after === undefined) break;
  }
  assert.deepEqual(
    ids,
    all.sessions.map((s) => s.session),
  );
  for (const bad of [
    { after: "bad" },
    { after: "[]" },
    { after: JSON.stringify([0, ""]) },
    { after: "bad", queries: ["chain"] },
    { since: "2026-02-31" },
    { until: "2025-02-29" },
    { since: "2026-02-31T00:00:00Z" },
    { since: "2026-05-01", until: "2026-03-01" },
    { since: "2026-03-02T00:00:00.001Z", until: "2026-03-02T00:00:00.000Z" },
  ])
    throwsStoreError(() => env.store.searchSessions(bad), "InvalidArgument");
  // A valid cursor beside queries is ignored and named: a search has no pages.
  const { ignored, ...searched } = env.store.searchSessions({ after: JSON.stringify([0, "id"]), queries: ["chain"] });
  assert.deepEqual([ignored, searched], [["after"], env.store.searchSessions({ queries: ["chain"] })]);
  // A listing has no entries to filter, so it ignores role and names it; a search uses it.
  for (const role of ["dialogue", "user", "assistant", "tool"] as const) {
    const { ignored: named, ...listed } = env.store.searchSessions({ role, queries: [], limit: 50 });
    assert.deepEqual([named, listed], [["role"], all], role);
    assert.equal("ignored" in env.store.searchSessions({ role, queries: ["chain"] }), false, role);
  }
  assert.equal("ignored" in all, false, "a listing without role ignores nothing");
  const empty = env.store.searchSessions({ since: "2027-01-01" });
  assert.equal(empty.mode, "sessions");
  if (empty.mode === "sessions") {
    assert.deepEqual(empty.sessions, []);
    assert.equal(empty.next, undefined);
  }
  assert.doesNotThrow(() => env.store.searchSessions({ since: "2024-02-29", until: "2024-02-29" }));
  assert.doesNotThrow(() => env.store.searchSessions({ since: "2026-03-01T00:00:00Z", until: "2026-03-01T00:00:00Z" }));
});

test("existing retained stores keep listing before a regular sync adds the recent-session index", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const first = env.store.searchSessions({ limit: 1 });
  assert.equal(first.mode, "sessions");
  if (first.mode !== "sessions") return;
  assert.ok(first.next);
  const next = env.store.searchSessions({ limit: 1, after: first.next });

  using kept = new DatabaseSync(join(env.home, "truth", "sessions.db"));
  kept.exec("DROP INDEX sessions_recent");
  const recent = kept.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'sessions_recent'");
  const store = env.reopen();
  assert.deepEqual(store.searchSessions({ limit: 1 }), first);
  assert.deepEqual(store.searchSessions({ limit: 1, after: first.next }), next);
  assert.equal(recent.get(), undefined, "MCP-style reads do not install the index");

  store.syncSessions(env.roots);
  assert.equal(recent.get()?.name, "sessions_recent");
  assert.equal(kept.prepare("PRAGMA user_version").get()?.user_version, 2, "the index changes no version");
  assert.deepEqual(store.searchSessions({ limit: 1, after: first.next }), next);
  const plan = kept
    .prepare(
      `EXPLAIN QUERY PLAN
        SELECT s.id, s.harness, s.cwd, s.title, s.subagent, s.first_ms, s.last_ms, s.entries, f.gone_ms
        FROM sessions s CROSS JOIN files f USING(id)
        WHERE s.last_ms <= ? AND (s.last_ms < ? OR s.id > ?)
        ORDER BY s.last_ms DESC, s.id LIMIT ?`,
    )
    .all(first.sessions[0]?.lastMs ?? 0, first.sessions[0]?.lastMs ?? 0, first.sessions[0]?.session ?? "", 2)
    .map((row) => String(row.detail));
  assert.ok(
    plan.some((detail) => detail.includes("SEARCH s USING INDEX sessions_recent (last_ms<?)")),
    plan.join("\n"),
  );
  assert.ok(
    plan.every((detail) => !detail.includes("TEMP B-TREE")),
    plan.join("\n"),
  );
});

test("dialogue search filters before ranking, groups by titled session, and respects directory boundaries", (t) => {
  const env = setup(t);
  const file = join(env.roots.claude, CLAUDE_MAIN);
  const local = (content: string) => JSON.stringify({ type: "user", message: { role: "user", content } });
  appendFileSync(
    file,
    [
      local("<command-name>/model</command-name>\n<command-message>model</command-message>"),
      local("<local-command-stdout>hiddenmode</local-command-stdout>"),
      "",
    ].join("\n"),
  );
  env.store.syncSessions(env.roots);

  assert.ok(hits(env.store, ["derailleur"]).some(({ role }) => role === "tool"));
  assert.deepEqual(hits(env.store, ["derailleur"], { role: "dialogue" }), []);
  assert.ok(hits(env.store, ["spoke tension"]).some(({ subagent }) => subagent));
  assert.deepEqual(hits(env.store, ["spoke tension"], { subagents: false }), []);
  assert.deepEqual(hits(env.store, ["heap"], { cwd: "/Users/me/garden/comp" }), []);
  assert.deepEqual(hits(env.store, ["heap"], { cwd: "/Users/me/garden/" }), hits(env.store, ["heap"]));
  assert.deepEqual(hits(env.store, ["hiddenmode"]), []);
  const main = hits(env.store, ["derailleur"])[0];
  assert.ok(main);
  const read = (results: boolean) => env.store.readSession({ session: main.session, after: 100, results });
  // The local commands after entry 3 are not shown, so a window ending there has no next.
  assert.equal(env.store.readSession({ session: main.session, after: 3 }).next, null);
  assert.ok(read(false).items.every(({ text }) => !text.includes("local-command") && !text.includes("<command-name>")));
  assert.deepEqual(
    read(true).items.filter(({ role }) => role !== "result"),
    read(false).items,
  );

  const found = env.store.searchSessions({ queries: ["compost"], role: "dialogue", group: "session", limit: 1 });
  assert.equal(found.mode, "groups");
  if (found.mode !== "groups") return;
  assert.equal(found.groups.length, 1);
  const group = found.groups[0];
  assert.match(group?.title ?? "", /compost/i);
  assert.equal(group?.hits.length, 3);
  assert.ok(group?.hits.every(({ role }) => role !== "tool"));
});

// A read around an at that names a retained entry hidden from reads (a Claude Code local command) is not refused and
// shows none of its text: hiddenAt names it, and the window holds the nearest shown entries around it. A shown at, or
// no at, carries no hiddenAt; a role does not change it.
test("a read around a hidden entry names it in hiddenAt and holds the nearest shown entries", (t) => {
  const env = setup(t);
  const file = join(env.roots.claude, CLAUDE_MAIN);
  const said = (content: string) => JSON.stringify({ type: "user", message: { role: "user", content } });
  appendFileSync(
    file,
    [said("<local-command-stdout>hiddenmode</local-command-stdout>"), said("after the command"), ""].join("\n"),
  );
  env.store.syncSessions(env.roots);
  const session = hits(env.store, ["derailleur"])[0]?.session ?? "";
  const ats = (read: SessionReadResult) => read.items.flatMap(({ at }) => (at === null ? [] : [at]));
  const around = env.store.readSession({ session, at: 4, before: 1, after: 1 });
  assert.equal(around.hiddenAt, 4);
  assert.deepEqual(ats(around), [3, 5]);
  assert.ok(around.items.every(({ text }) => !text.includes("hiddenmode")));
  assert.equal(env.store.readSession({ session, at: 4, role: "user" }).hiddenAt, 4);
  for (const query of [{ at: 5 }, { at: 3 }, {}, { from: 4 }, { tail: 1 }]) {
    assert.equal(env.store.readSession({ session, ...query }).hiddenAt, undefined, JSON.stringify(query));
  }
});

test("broad session search filters local commands before top 50 and preserves final hit payloads", (t) => {
  const env = setup(t);
  const file = join(env.roots.claude, CLAUDE_MAIN);
  const local = ` \t<local-command-stdout>${"abacusword ".repeat(20)}</local-command-stdout>`;
  const texts = Array.from({ length: 54 }, (_, i) => `abacusword item${i.toString().padStart(2, "0")}`);
  appendFileSync(
    file,
    [...Array<string>(54).fill(local), ...texts, ""]
      .map((content) => content && JSON.stringify({ type: "user", message: { role: "user", content } }))
      .join("\n"),
  );
  env.store.syncSessions(env.roots);

  const query = { queries: ["abacusword"], role: "user", harness: "claude" } as const;
  const found = hits(env.store, [...query.queries], { role: query.role, harness: query.harness, limit: 50 });
  assert.deepEqual(
    found.map(({ excerpt }) => excerpt),
    texts.slice(0, 3),
  );
  assert.deepEqual(
    hits(env.store, [...query.queries], { role: query.role, harness: query.harness, limit: 1 }),
    found.slice(0, 1),
  );

  const { session, cwd, title, harness, nativeId, subagent, firstMs, lastMs, entries } = found[0] as SessionHit;
  assert.deepEqual(env.store.searchSessions({ ...query, group: "session", limit: 1 }), {
    mode: "groups",
    syncedMs: NOW,
    groups: [
      {
        session,
        cwd,
        title,
        harness,
        nativeId,
        subagent,
        firstMs,
        lastMs,
        entries,
        hits: found.map(({ at, role, timeMs, excerpt }) => ({ at, role, timeMs, excerpt })),
      },
    ],
    // The search read all 54 shown entries of the session; the cap of three per session left out the other 51.
    capped: { [session]: 51 },
  });
});

test("project history follows registered device-local paths, including an old directory", (t) => {
  const env = setup(t);
  const root = join(env.root, "renamed");
  mkdirSync(root);
  const { projectId } = env.store.addProject({ root, actor: "human", entry: "test" });
  const path = "/Users/me/garden/compost";
  const declare = (deviceId: string) =>
    env.store.append({
      scope: `project:${projectId}`,
      tier: "open",
      stream: "registry",
      kind: "project.alias",
      subject: projectId,
      actor: "human",
      entry: "test",
      payload: { alias: { type: "path", value: path, deviceId } },
    });
  env.store.syncSessions(env.roots);
  // A directory that no registered project matches keeps the sessions recorded in it or below it, and says so.
  const unregistered = env.store.searchSessions({ projectCwd: "/Users/me/garden" });
  assert.equal(unregistered.noProject, true);
  assert.ok(
    unregistered.mode === "sessions" &&
      unregistered.sessions.length > 0 &&
      unregistered.sessions.every(({ cwd }) => cwd.startsWith("/Users/me/garden/")),
    JSON.stringify(unregistered),
  );
  assert.deepEqual(hits(env.store, ["compost"], { projectCwd: env.root }), []);
  declare("another-device");
  assert.deepEqual(hits(env.store, ["compost"], { projectCwd: root }), []);
  declare(env.store.identity().deviceId);
  const found = hits(env.store, ["compost"], { projectCwd: root });
  assert.ok(found.length > 0 && found.every(({ cwd }) => cwd === path));
  assert.deepEqual(hits(env.store, ["compost"], { projectCwd: root, cwd: "/Users/me/bikes" }), []);
});

// readSession returns surrounding entries in file order with speaker/time/text and one-line tool calls.
// results=true adds the first 2 KB of each tool result after its call. Keep the full response <=24 KB,
// truncate with a continuation position, accept agent-whisker or native IDs, and throw NoSuchSession for unknown IDs.
test("readSession returns the entries around a hit in order, with tool results when asked, within 24 KB", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const hit = hits(env.store, ["degreaser"])[0] as SessionHit;
  const around = env.store.readSession({ session: hit.session, at: hit.at, before: 1, after: 1 });
  assert.equal(around.entries, 4);
  assert.equal(around.from, 0);
  assert.equal(around.to, 2);
  assert.deepEqual(
    around.items.map((item) => [item.at, item.role]),
    [
      [0, "user"],
      [1, "assistant"],
      [2, "tool"],
    ],
  );
  assert.match(around.items[2]?.text ?? "", /^Bash command: grep -r derailleur/);
  assert.equal(around.items[0]?.timeMs, Date.parse("2026-03-01T12:00:05.000Z"));
  assert.equal(around.truncated, false);
  assert.ok(!JSON.stringify(around).includes("zebrafish"), "no tool result without results");
  assert.ok(!JSON.stringify(around).includes("quokka"), "never the thinking");

  const withResults = env.store.readSession({ session: hit.session, results: true });
  assert.deepEqual(
    withResults.items.map((item) => [item.at, item.role]),
    [
      [0, "user"],
      [1, "assistant"],
      [2, "tool"],
      [null, "result"],
      [3, "user"],
    ],
  );
  assert.match(withResults.items[3]?.text ?? "", /zebrafish/);

  // Accept a provider-native ID when it uniquely identifies one main session.
  const pi = env.store.readSession({ session: "3c0e2d3c-0000-4000-8000-000000000003", after: 100, results: true });
  assert.equal(pi.harness, "pi");
  assert.equal(pi.items.filter((item) => item.role === "result").length, 2);
  throwsStoreError(() => env.store.readSession({ session: "claude-0000000000000000" }), "NoSuchSession");
  // Windows have no maximum; malformed counts and budgets are still refused, and a budget below 4 KiB is raised to it.
  assert.deepEqual(
    env.store.readSession({ session: hit.session, after: 101 }),
    env.store.readSession({ session: hit.session, after: 100 }),
  );
  for (const bad of [{ after: -1 }, { before: 1.5 }, { maxBytes: "24576" }, { maxBytes: null }, { maxBytes: 1.5 }])
    throwsStoreError(() => env.store.readSession({ session: hit.session, ...bad } as never), "InvalidArgument");
  for (const maxBytes of [4095, 1, 0, -1]) {
    const { raisedMaxBytes, ...raised } = env.store.readSession({ session: hit.session, maxBytes });
    assert.equal(raisedMaxBytes, 4096, `maxBytes ${maxBytes}`);
    assert.deepEqual(raised, env.store.readSession({ session: hit.session, maxBytes: 4096 }), `maxBytes ${maxBytes}`);
  }

  // Twenty 3 KB entries require paging: truncated/next identify continuation, which returns the remaining entries.
  const long = join(env.roots.pi, "--Users-me-long--", "2026-04-03T00-00-00-000Z_long.jsonl");
  const lines = [
    { type: "session", version: 3, id: "long", timestamp: "2026-04-03T00:00:00.000Z", cwd: "/Users/me/long" },
  ];
  for (let i = 0; i < 20; i++) {
    lines.push({
      type: "message",
      id: `l${i}`,
      timestamp: "2026-04-03T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: `paragraph ${i} ${"word ".repeat(600)}` }] },
    } as never);
  }
  writeLines(long, lines);
  env.store.syncSessions(env.roots);
  const first = env.store.readSession({ session: "long", after: 100 });
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 24 * 1024, "the whole answer is at most 24 KB");
  assert.equal(first.truncated, true);
  assert.equal(typeof first.next, "number");
  const rest = env.store.readSession({ session: "long", at: first.next ?? 0, before: 0, after: 100 });
  assert.equal(rest.items[0]?.at, first.next, "reading on starts where the first answer stopped");

  // The default budget given explicitly, or a window past the end, changes nothing; a larger budget fits all twenty.
  assert.deepEqual(env.store.readSession({ session: "long", after: 100, maxBytes: 24 * 1024 }), first);
  assert.deepEqual(env.store.readSession({ session: "long", after: Number.MAX_SAFE_INTEGER }), first);
  const all = env.store.readSession({ session: "long", after: Number.MAX_SAFE_INTEGER, maxBytes: 128 * 1024 });
  assert.equal(all.truncated, false);
  assert.deepEqual(
    all.items.map((item) => item.at),
    Array.from({ length: 20 }, (_, i) => i),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(all)) > 24 * 1024);
});

/**
 * Writes the pi session "wide": entry 0 an assistant answer of 40 KB (retained cut to 32 KB), entry 1 its tool call,
 * answered by a tool result of the same 40 KB text, which the source file holds whole. Returns that text.
 */
function writeWide(roots: SessionRoots): string {
  const file = join(roots.pi, "--Users-me-wide--", "2026-04-05T00-00-00-000Z_wide.jsonl");
  const text = `wide ${"q".repeat(40 * 1024)}`;
  writeLines(file, [
    { type: "session", version: 3, id: "wide", timestamp: "2026-04-05T00:00:00.000Z", cwd: "/Users/me/wide" },
    {
      type: "message",
      id: "w0",
      timestamp: "2026-04-05T00:00:01.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text },
          { type: "toolCall", id: "t0", name: "read", arguments: { path: "wide.md" } },
        ],
      },
    },
    {
      type: "message",
      id: "w1",
      timestamp: "2026-04-05T00:00:02.000Z",
      message: { role: "toolResult", toolCallId: "t0", toolName: "read", content: [{ type: "text", text }] },
    },
  ]);
  return text;
}

// Per-entry clipping scales with the budget: a third of maxBytes for dialogue, a twelfth for tool results, so the
// default is exactly 8 KB and 2 KB. Dialogue cut when it was retained comes whole from its source while the source is
// the version kept, and once it is gone it is never longer than the retained 32 KB text, which says it was cut then.
test("readSession per-entry clipping follows maxBytes", (t: TestContext) => {
  const env = setup(t);
  const text = writeWide(env.roots);
  env.store.syncSessions(env.roots);
  const sizes = (maxBytes?: number) =>
    env.store
      .readSession({ session: "wide", results: true, ...(maxBytes === undefined ? {} : { maxBytes }) })
      .items.map((item) => [item.role, Buffer.byteLength(item.text), item.cut]);
  assert.deepEqual(sizes(), [
    ["assistant", 8 * 1024, true],
    ["tool", Buffer.byteLength("read path: wide.md"), false],
    ["result", 2 * 1024, true],
  ]);
  assert.deepEqual(sizes(24 * 1024), sizes());
  assert.deepEqual(sizes(48 * 1024), [
    ["assistant", 16 * 1024, true],
    ["tool", Buffer.byteLength("read path: wide.md"), false],
    ["result", 4 * 1024, true],
  ]);
  assert.deepEqual(sizes(1024 * 1024), [
    ["assistant", Buffer.byteLength(text), false],
    ["tool", Buffer.byteLength("read path: wide.md"), false],
    ["result", Buffer.byteLength(text), false],
  ]);
  rmSync(join(env.roots.pi, "--Users-me-wide--", "2026-04-05T00-00-00-000Z_wide.jsonl"));
  env.store.syncSessions(env.roots);
  assert.deepEqual(sizes(1024 * 1024), [
    ["assistant", 32 * 1024, "retained"],
    ["tool", Buffer.byteLength("read path: wide.md"), false],
  ]);
});

// An item shown shortened says how much there is: cut true and bytes, the UTF-8 size of its whole text (an entry's
// retained text, or its source's where it was cut when retained and the source is the version kept; the source file's
// text of a tool result), which a read by at with that maxBytes shows. An entry cut when it was retained whose source
// is gone, shown whole as retained, says cut "retained" without bytes: no budget shows more of it. An item shown whole
// carries neither.
test("readSession says how large a shortened item is and which cuts come from the retained copy", (t: TestContext) => {
  const env = setup(t);
  const text = writeWide(env.roots);
  env.store.syncSessions(env.roots);
  const shape = (query: object) =>
    env.store
      .readSession({ session: "wide", results: true, ...query })
      .items.map(({ role, cut, bytes }) => [role, cut, bytes]);
  assert.deepEqual(shape({}), [
    ["assistant", true, Buffer.byteLength(text)],
    ["tool", false, undefined],
    ["result", true, Buffer.byteLength(text)],
  ]);
  for (const query of [{ maxBytes: 1 << 20 }, { whole: true }]) {
    assert.deepEqual(
      shape(query),
      [
        ["assistant", false, undefined],
        ["tool", false, undefined],
        ["result", false, undefined],
      ],
      JSON.stringify(query),
    );
  }
  // A read by at with maxBytes of the bytes an item gave shows that item whole.
  assert.deepEqual(shape({ at: 0, maxBytes: Buffer.byteLength(text) })[0], ["assistant", false, undefined]);
  assert.deepEqual(
    shape({ at: 1, maxBytes: Buffer.byteLength(text) }).filter(([role]) => role !== "assistant"),
    [
      ["tool", false, undefined],
      ["result", false, undefined],
    ],
  );
  assert.equal("bytes" in (env.store.readSession({ session: "wide", whole: true }).items[1] ?? {}), false);
  rmSync(join(env.roots.pi, "--Users-me-wide--", "2026-04-05T00-00-00-000Z_wide.jsonl"));
  env.store.syncSessions(env.roots);
  assert.deepEqual(shape({}), [
    ["assistant", true, 32 * 1024],
    ["tool", false, undefined],
  ]);
  for (const query of [{ maxBytes: 1 << 20 }, { whole: true }, { at: 0, maxBytes: 32 * 1024 }]) {
    assert.deepEqual(shape(query)[0], ["assistant", "retained", undefined], JSON.stringify(query));
  }
});

// The entry at names, and the tool output after it, is not clipped to a share of the budget: the entry takes up to
// maxBytes of text, and each of its tool outputs up to maxBytes more; the neighbours fill what is left of the budget,
// each clipped to its share as before. A read without a locator is not located by at and keeps the shares.
test("readSession at gives its entry and tool output the budget, not a share", (t: TestContext) => {
  const env = setup(t);
  const pad = "x".repeat(12 * 1024);
  writeRounds(env.roots, 4, pad);
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  const entry = (answer: SessionReadResult, at: number) => answer.items.find((item) => item.at === at);
  const around = read({ at: 6 });
  assert.equal(entry(around, 6)?.text, `answer 1${pad}`);
  const neighbours = around.items.filter((item) => item.at !== 6 && item.role === "assistant");
  assert.ok(neighbours.every((item) => Buffer.byteLength(item.text) <= 8 * 1024 && item.cut === true));
  assert.ok(Buffer.byteLength(read({}).items[1]?.text ?? "") <= 8 * 1024, "no locator: the share holds");
  // Each call of a round has its own result under it: the one at names is clipped only at maxBytes, those of its
  // neighbours to a twelfth of the budget.
  const results = (answer: SessionReadResult) =>
    Object.fromEntries(
      answer.items.flatMap((item, i) =>
        item.role === "result" ? [[answer.items[i - 1]?.at, Buffer.byteLength(item.text)]] : [],
      ),
    );
  const full = Buffer.byteLength(`result 1.3${pad}`);
  const byAt = results(read({ at: 9, results: true }));
  assert.equal(byAt[9], full);
  assert.ok(byAt[8] === undefined || byAt[8] === 2 * 1024, JSON.stringify(byAt));
  assert.equal(results(read({ at: 9, results: true, maxBytes: 8192 }))[9], 8192);
  assert.equal(results(read({ from: 9, after: 0, results: true }))[9], 2 * 1024, "not located: the share holds");
});

/**
 * Writes the pi session "rounds" under roots.pi: per round r a user question, then one assistant line with its answer
 * and three tool calls, each answered by a tool result, so round r holds user 5r, assistant 5r + 1 and tool calls
 * 5r + 2 to 5r + 4. pad lengthens every answer and result.
 */
function writeRounds(roots: SessionRoots, rounds: number, pad = ""): void {
  const time = (r: number, k: number) => `2026-04-06T00:${String(r).padStart(2, "0")}:0${k}.000Z`;
  const lines: unknown[] = [{ type: "session", version: 3, id: "rounds", timestamp: time(0, 0), cwd: "/x" }];
  for (let r = 0; r < rounds; r++) {
    const message = (k: number, message: unknown) => ({
      type: "message",
      id: `m${r}.${k}`,
      timestamp: time(r, k),
      message,
    });
    const calls = [1, 2, 3].map((k) => ({ type: "toolCall", id: `c${r}.${k}`, name: "read", arguments: { k } }));
    lines.push(
      message(0, { role: "user", content: [{ type: "text", text: `question ${r}` }] }),
      message(1, { role: "assistant", content: [{ type: "text", text: `answer ${r}${pad}` }, ...calls] }),
      ...[1, 2, 3].map((k) =>
        message(k + 1, {
          role: "toolResult",
          toolCallId: `c${r}.${k}`,
          toolName: "read",
          content: [{ type: "text", text: `result ${r}.${k}${pad}` }],
        }),
      ),
    );
  }
  writeLines(join(roots.pi, "--x--", "2026-04-06T00-00-00-000Z_rounds.jsonl"), lines);
}

// With role, before and after count only entries of that role, and at is shown whatever its role; from starts at the
// first such entry at or after it, next names the next one, and tool results follow only tool calls that are shown.
test("readSession with role counts its window in entries of that role", (t: TestContext) => {
  const env = setup(t);
  writeRounds(env.roots, 4);
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  const ats = (query: object) => read(query).items.map((item) => item.at ?? item.role);

  const around = read({ at: 12, role: "dialogue", after: 1 });
  assert.deepEqual([ats({ at: 12, role: "dialogue", after: 1 }), around.from, around.to], [[10, 11, 12, 15], 10, 15]);
  assert.deepEqual([around.truncated, around.next], [false, 16]);
  assert.deepEqual(ats({ at: 15, role: "user", before: 3, after: 0 }), [0, 5, 10, 15]);
  const onward = read({ from: 2, role: "dialogue", after: 1 });
  assert.deepEqual([onward.items.map((item) => item.at), onward.from, onward.next], [[5, 6], 5, 10]);
  assert.deepEqual([ats({ from: 17, role: "assistant" }), read({ from: 17, role: "assistant" }).next], [[], null]);

  // Each result comes directly after its own call, though the file holds a round's three results after its last call.
  const underEach = (calls: number[]) => calls.flatMap((at) => [at, "result"]);
  assert.deepEqual(ats({ at: 2, role: "tool", after: 5, results: true }), underEach([2, 3, 4, 7, 8, 9]));
  assert.deepEqual(ats({ at: 1, role: "dialogue", results: true }), [0, 1, 5, 6, 10, 11, 15, 16]);
  // Without role every entry counts, as before.
  assert.deepEqual(ats({ at: 12, after: 3 }), [10, 11, 12, 13, 14, 15]);
  throwsStoreError(() => read({ role: "result" }), "InvalidArgument");
});

// whole reads every entry (of role) from the first to the last in one answer, without a budget and at full retained
// text. It takes no window.
test("readSession whole returns every entry at its full retained text", (t: TestContext) => {
  const env = setup(t);
  const pad = "x".repeat(12 * 1024);
  writeRounds(env.roots, 4, pad);
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  const whole = read({ whole: true });
  assert.deepEqual(
    whole.items.map((item) => item.at),
    Array.from({ length: 20 }, (_, i) => i),
  );
  assert.deepEqual([whole.from, whole.to, whole.truncated, whole.next], [0, 19, false, null]);
  assert.deepEqual([whole.items[1]?.text, whole.items.some((item) => item.cut)], [`answer 0${pad}`, false]);
  assert.equal(read({}).items[1]?.cut, true, "a window still clips each entry to its share of the budget");
  assert.deepEqual(
    read({ whole: true, role: "dialogue" }).items.map((item) => item.at),
    [0, 1, 5, 6, 10, 11, 15, 16],
  );
  assert.equal(read({ whole: true, results: true }).items.filter((item) => item.role === "result").length, 12);
  for (const field of ["at", "from", "before", "after"]) {
    const { ignored, ...rest } = read({ whole: true, [field]: 4096 });
    assert.deepEqual([ignored, rest], [[field], whole], field);
  }
});

// Beside an explicit maxBytes, whole reads forward from the first entry with no limit on the number of entries, inside
// that budget, with next when the budget ended it; from beside it is where it reads on, so a caller that keeps whole
// and maxBytes while it passes next as from goes on. at and tail beside it are ignored, as beside whole alone.
test("readSession whole beside maxBytes reads forward within that budget", (t: TestContext) => {
  const env = setup(t);
  writeRounds(env.roots, 4, "x".repeat(12 * 1024));
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  for (const maxBytes of [4096, 100, 32 * 1024]) {
    const budgeted = read({ whole: true, maxBytes });
    assert.deepEqual(budgeted, read({ from: 0, after: Number.MAX_SAFE_INTEGER, maxBytes }), String(maxBytes));
    assert.deepEqual(
      [budgeted.from, budgeted.truncated, typeof budgeted.next, budgeted.ignored],
      [0, true, "number", undefined],
      String(maxBytes),
    );
  }
  const next = read({ whole: true, maxBytes: 32 * 1024 }).next ?? 0;
  assert.ok(next > 4, `next ${next}: more than the default window of entries`);
  assert.deepEqual(
    read({ whole: true, maxBytes: 32 * 1024, from: next }),
    read({ from: next, after: Number.MAX_SAFE_INTEGER, maxBytes: 32 * 1024 }),
  );
  assert.deepEqual(read({ whole: true, maxBytes: 32 * 1024, at: 3, tail: 2 }).ignored, ["at", "tail"]);
  const roomy = read({ whole: true, maxBytes: 1 << 20 });
  assert.deepEqual(
    [roomy.items.map((item) => item.at), roomy.truncated, roomy.next],
    [Array.from({ length: 20 }, (_, i) => i), false, null],
  );
});

// whole without a budget gives each tool result whole, as the source file holds it; a budgeted read still clips the
// tool results of the entries it was not located by to a twelfth of the budget.
test("readSession whole without a budget gives tool output unclipped", (t: TestContext) => {
  const env = setup(t);
  const pad = "x".repeat(12 * 1024);
  writeRounds(env.roots, 4, pad);
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  const results = read({ whole: true, results: true }).items.filter((item) => item.role === "result");
  assert.deepEqual(
    results.map((item) => [item.text, item.cut]),
    [0, 1, 2, 3].flatMap((r) => [1, 2, 3].map((k) => [`result ${r}.${k}${pad}`, false])),
  );
  const paged = read({ from: 0, maxBytes: 24 * 1024, results: true }).items.filter((item) => item.role === "result");
  assert.ok(paged.length > 0 && paged.every((item) => Buffer.byteLength(item.text) === 2 * 1024 && item.cut));
});

// tail reads the last entries (of role), counted as before and after count, after refreshing a changed source. When the
// budget cannot hold them all it keeps the end and leaves out the earliest, so the answer still shows how the session
// ended. It takes no other window argument and no whole.
test("readSession tail returns the last entries and keeps the end within the budget", (t: TestContext) => {
  const env = setup(t);
  writeRounds(env.roots, 4);
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  const shape = (query: object) => {
    const answer = read(query);
    return [answer.items.map((item) => item.at ?? item.role), answer.from, answer.to, answer.truncated, answer.next];
  };
  assert.deepEqual(shape({ tail: 3 }), [[17, 18, 19], 17, 19, false, null]);
  assert.deepEqual(shape({ tail: 3, role: "dialogue" }), [[11, 15, 16], 11, 16, false, null]);
  assert.deepEqual(shape({ tail: 2, role: "user" }), [[10, 15], 10, 15, false, null]);
  assert.deepEqual(
    shape({ tail: 500 })[0],
    Array.from({ length: 20 }, (_, i) => i),
  );
  assert.deepEqual(shape({ tail: 1, role: "tool", results: true })[0], [19, "result"]);

  // A line appended since the last sync is part of the tail without another sync.
  const file = join(env.roots.pi, "--x--", "2026-04-06T00-00-00-000Z_rounds.jsonl");
  appendFileSync(
    file,
    `${JSON.stringify({
      type: "message",
      id: "late",
      timestamp: "2026-04-06T00:59:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "late question" }] },
    })}\n`,
  );
  const late = read({ tail: 1 });
  assert.deepEqual([late.entries, late.items.map((item) => [item.at, item.text])], [21, [[20, "late question"]]]);

  // Hidden entries (Claude Code's local commands) do not count: a session ending in an exit still shows its last entry.
  const claude = env.store.readSession({ session: "1f0e2d3c-0000-4000-8000-000000000001", tail: 1 });
  appendFileSync(
    join(env.roots.claude, CLAUDE_MAIN),
    `${["<command-name>/exit</command-name>", "<local-command-stdout>Bye!</local-command-stdout>"]
      .map((content) => JSON.stringify({ type: "user", message: { role: "user", content } }))
      .join("\n")}\n`,
  );
  const exited = env.store.readSession({ session: "1f0e2d3c-0000-4000-8000-000000000001", tail: 1 });
  assert.deepEqual([exited.entries, exited.items], [claude.entries + 2, claude.items]);

  // Beside tail, before and after are ignored, and at and from come first; whole comes before tail.
  const last = read({ tail: 3 });
  for (const field of ["before", "after"])
    assert.deepEqual(read({ tail: 3, [field]: 1 }), { ...last, ignored: [field] });
  for (const field of ["at", "from"]) assert.deepEqual(read({ tail: 3, [field]: 1 }).ignored, ["tail"]);
  assert.deepEqual(read({ tail: 3, whole: true }).ignored, ["tail"]);
  for (const tail of [0, -1, 1.5, "3", null]) throwsStoreError(() => read({ tail }), "InvalidArgument");
});

// Twenty entries of about 8 KB each do not fit in 24 KB: tail keeps the last ones whole, marks truncated, starts from
// the first entry kept, and names no next because nothing follows. A larger budget holds them all.
test("readSession tail leaves out the earliest entries when the budget is full", (t: TestContext) => {
  const env = setup(t);
  writeRounds(env.roots, 4, "x".repeat(12 * 1024));
  env.store.syncSessions(env.roots);
  const cut = env.store.readSession({ session: "rounds", tail: 20 });
  assert.ok(Buffer.byteLength(JSON.stringify(cut)) <= 24 * 1024, "the whole answer is at most 24 KB");
  assert.deepEqual([cut.truncated, cut.next, cut.to, cut.items.at(-1)?.at], [true, null, 19, 19]);
  assert.ok(cut.from > 0, `from ${cut.from}`);
  assert.deepEqual(
    cut.items.map((item) => item.at),
    Array.from({ length: 20 - cut.from }, (_, i) => cut.from + i),
  );
  const all = env.store.readSession({ session: "rounds", tail: 20, maxBytes: 256 * 1024 });
  assert.deepEqual([all.truncated, all.from, all.items.length], [false, 0, 20]);
});

/** Native id of the Claude Code session writeEvidence writes. */
const CLAUDE_EVIDENCE = "5f0e2d3c-0000-4000-8000-000000000005";

/**
 * Writes two sessions of long entries, tool calls and tool results, each result's text starting with a receipt that
 * names it. pi "evidence": one call answered on the next line, three parallel calls answered after the last of them,
 * and a 2 KB call with a long result. Claude Code CLAUDE_EVIDENCE: one line holds a tool result and then the user's
 * next words, so a result shares a line with the entry after it.
 */
function writeEvidence(roots: SessionRoots): void {
  const time = (i: number) => new Date(Date.UTC(2026, 3, 7) + i * 1000).toISOString();
  let line = 0;
  const pi = (message: unknown) => ({ type: "message", id: `e${line}`, timestamp: time(line++), message });
  const said = (role: string, text: string) => pi({ role, content: [{ type: "text", text }] });
  const call = (id: string, args: unknown) => ({ type: "toolCall", id, name: "read", arguments: args });
  const result = (id: string, text: string) =>
    pi({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }] });
  writeLines(join(roots.pi, "--evidence--", "2026-04-07T00-00-00-000Z_evidence.jsonl"), [
    { type: "session", version: 3, id: "evidence", timestamp: time(0), cwd: "/evidence" },
    said("user", "u".repeat(1270)),
    pi({ role: "assistant", content: [call("c0", { path: "x".repeat(490) })] }),
    result("c0", `receipt-a ${"z".repeat(280)}`),
    said("assistant", "wrap-up"),
    said("user", "前文".repeat(950)),
    pi({
      role: "assistant",
      content: [
        { type: "text", text: "planning three reads" },
        call("c1", { k: 1 }),
        call("c2", { k: 2 }),
        call("c3", { k: "y".repeat(1900) }),
      ],
    }),
    ...[1, 2, 3].map((k) => result(`c${k}`, `receipt-b${k} ${"z".repeat(300)}`)),
    said("user", "third pending record ".repeat(100)),
    said("assistant", "selected receipt"),
    said("user", "続き".repeat(950)),
    pi({ role: "assistant", content: [call("c4", { command: "q".repeat(2100) })] }),
    result("c4", `receipt-c ${"z".repeat(3000)}`),
    said("assistant", "done"),
  ]);
  const claude = (type: "user" | "assistant", content: unknown) => ({
    type,
    sessionId: CLAUDE_EVIDENCE,
    timestamp: time(line++),
    cwd: "/evidence",
    isSidechain: false,
    message: { role: type, content },
  });
  const use = (id: string, input: unknown) => ({ type: "tool_use", id, name: "Bash", input });
  const answer = (id: string, text: string) => ({ type: "tool_result", tool_use_id: id, content: text });
  writeLines(join(roots.claude, "-evidence", `${CLAUDE_EVIDENCE}.jsonl`), [
    claude("user", `start ${"s".repeat(1500)}`),
    claude("assistant", [use("t1", { command: "ls" })]),
    claude("user", [
      answer("t1", `receipt-d ${"z".repeat(300)}`),
      { type: "text", text: `follow ${"f".repeat(1200)}` },
    ]),
    claude("assistant", [use("t2", { command: "p".repeat(600) })]),
    claude("user", [answer("t2", `receipt-e ${"z".repeat(300)}`)]),
    claude("assistant", [{ type: "text", text: "answer" }]),
  ]);
}

/** What an answer shows without its text: each entry's ordinal, and each tool result's receipt. */
function identities(items: readonly SessionItem[]): (number | string)[] {
  return items.map((item) => item.at ?? item.text.split(" ")[0] ?? "");
}

// Following next to the end gives every entry and tool result that one large read of the same range gives, in order and
// once each, whatever the budget, the role and the window: a tool result stays with its call, also when the file holds
// it after other calls or on one line with the entry after it.
test("readSession pages through a session without losing or repeating entries or tool results", (t: TestContext) => {
  const env = setup(t);
  writeEvidence(env.roots);
  env.store.syncSessions(env.roots);
  for (const session of ["evidence", CLAUDE_EVIDENCE]) {
    for (const role of [undefined, "dialogue", "tool"] as const) {
      const query = { session, results: true, ...(role === undefined ? {} : { role }) };
      const all = env.store.readSession({ ...query, from: 0, after: Number.MAX_SAFE_INTEGER, maxBytes: 1 << 20 });
      assert.equal(all.truncated, false);
      assert.equal(identities(all.items).filter((item) => typeof item === "string").length > 0, role !== "dialogue");
      for (const maxBytes of [4096, 4500, 5000, 6000, 8192]) {
        for (const after of [1, 3, Number.MAX_SAFE_INTEGER, undefined]) {
          const what = `${session}, role ${role}, maxBytes ${maxBytes}, after ${after}`;
          const seen: (number | string)[] = [];
          let from: number | null = 0;
          for (let round = 0; from !== null; round++) {
            assert.ok(round < 100, `the pages end: ${what}`);
            const window = after === undefined ? {} : { after };
            const page: SessionReadResult = env.store.readSession({ ...query, from, ...window, maxBytes });
            seen.push(...identities(page.items));
            assert.ok(page.next === null || page.next > from, `next moves on: ${what}`);
            from = page.next;
          }
          assert.deepEqual(seen, identities(all.items), what);
        }
      }
    }
  }
});

// An at or from at or past the entry count names no entry; the caller wants the end of the session, so the read takes
// the last entry that passes role (the last shown one without role) and says so in movedTo; otherwise the answer is
// that of the read of that entry. A session's hidden last entries (a local command) are not taken.
test("readSession at or from past the last entry reads the end and names the entry it read", (t: TestContext) => {
  const env = setup(t);
  writeRounds(env.roots, 4);
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  for (const [query, used] of [
    [{ at: 20 }, { at: 19 }],
    [
      { at: 1000, before: 3 },
      { at: 19, before: 3 },
    ],
    [{ from: 20 }, { from: 19 }],
    [
      { from: 1000, role: "user" },
      { from: 15, role: "user" },
    ],
    [
      { at: 1000, role: "dialogue", results: true },
      { at: 16, role: "dialogue", results: true },
    ],
  ] as const) {
    const { movedTo, ...rest } = read(query);
    assert.deepEqual([movedTo, rest], [Object.values(used)[0], read(used)], JSON.stringify(query));
  }
  assert.equal("movedTo" in read({ at: 19 }), false);
  const claude = join(env.roots.claude, CLAUDE_MAIN);
  appendFileSync(
    claude,
    `${JSON.stringify({ type: "user", message: { role: "user", content: "<command-name>/exit</command-name>" } })}\n`,
  );
  const session = "1f0e2d3c-0000-4000-8000-000000000001";
  const ended = env.store.readSession({ session, at: 99 });
  assert.deepEqual(
    [ended.movedTo, ended.hiddenAt, ended.items.at(-1)?.at],
    [ended.entries - 2, undefined, ended.entries - 2],
  );
  throwsStoreError(() => read({ at: -1 }), "InvalidArgument");
});

// A read around at holds the entry at in its first answer, whatever before, after and the budget: the budget goes to
// it first, then to its neighbours nearest first, each with the tool results after it. What the answer holds is one
// unbroken stretch of the window around at; when the budget left out entries the window asked for, truncated and
// leftOut say on which side, from is the first entry kept and next the first one left out after.
test("readSession around at holds the target and the nearest neighbours that fit", (t: TestContext) => {
  const env = setup(t);
  writeEvidence(env.roots);
  env.store.syncSessions(env.roots);
  const reads: { what: string; at: number; window: SessionReadResult; answer: SessionReadResult }[] = [];
  for (const session of ["evidence", CLAUDE_EVIDENCE]) {
    for (const { at } of env.store.readSession({ session, whole: true }).items) {
      for (const results of [false, true]) {
        for (const before of [0, 3, 100]) {
          for (const after of [0, 3, 100]) {
            const query = { session, at: at ?? 0, before, after, results };
            const window = env.store.readSession({ ...query, maxBytes: 1 << 20 });
            for (const maxBytes of [4096, 6000]) {
              const what = `${session}, at ${at}, before ${before}, after ${after}, results ${results}, ${maxBytes}`;
              reads.push({ what, at: at ?? 0, window, answer: env.store.readSession({ ...query, maxBytes }) });
            }
          }
        }
      }
    }
  }
  for (const { what, at, window, answer } of reads) {
    const asked = identities(window.items);
    const shown = identities(answer.items);
    assert.ok(shown.includes(at), `${what}: got ${JSON.stringify(shown)}, next ${answer.next}`);
    const first = asked.indexOf(shown[0] ?? -1);
    assert.deepEqual(asked.slice(first, first + shown.length), shown, what);
  }
  for (const { what, window, answer } of reads) {
    const asked = identities(window.items);
    const shown = identities(answer.items);
    const first = asked.indexOf(shown[0] ?? -1);
    const left = { before: first > 0, after: first + shown.length < asked.length };
    assert.deepEqual([answer.leftOut, answer.truncated], [left, left.before || left.after], what);
    if (left.before) assert.equal(answer.from, shown[0], what);
    if (left.after) assert.equal(answer.next, asked.slice(first + shown.length).find(Number.isInteger), what);
    else assert.equal(answer.next, window.next, what);
  }
});

// size: true adds bytes, the UTF-8 size of all of the session's retained entry text, to any read; without it the
// answer is as before. A call is retained with its arguments as JSON (`read {"k":1}`) and read without (`read k: 1`).
test("readSession size states how many bytes of text the session retains", (t: TestContext) => {
  const env = setup(t);
  writeRounds(env.roots, 4, "ü".repeat(1000));
  env.store.syncSessions(env.roots);
  const read = (query: object) => env.store.readSession({ session: "rounds", ...query });
  const whole = read({ whole: true });
  const retained = (text: string) => text.replace(/^read k: (\d)$/u, 'read {"k":$1}');
  const bytes = whole.items.reduce((sum, item) => sum + Buffer.byteLength(retained(item.text)), 0);
  assert.deepEqual(read({ whole: true, size: true }), { ...whole, bytes });
  assert.equal(read({ at: 12, role: "tool", size: true }).bytes, bytes);
  assert.equal("bytes" in read({}), false);
});

// Sync appended content, but exclude an unterminated final line until it is complete.
test("an appended line is found after the next sync, and a half line only once it is complete", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const file = join(env.roots.codex, CODEX_FILE);
  const line = JSON.stringify({
    timestamp: "2026-03-14T13:00:00.000Z",
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Should I prune the suckers?" }] },
  });
  const skippedBefore = skippedOf(env.store, "codex");
  appendFileSync(file, line.slice(0, 40));
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 4, parsed: 1, removed: 0, unchanged: 3, missing: [] });
  assert.deepEqual(hits(env.store, ["suckers"]), [], "the half line is not indexed yet");
  assert.deepEqual(skippedOf(env.store, "codex"), skippedBefore, "a half line is not counted as a broken line");
  // Even valid JSON without a trailing newline is partial because the writer may not have finished.
  appendFileSync(file, line.slice(40));
  env.store.syncSessions(env.roots);
  assert.deepEqual(hits(env.store, ["suckers"]), [], "a line without its newline is not indexed yet");
  appendFileSync(file, "\n");
  env.store.syncSessions(env.roots);
  const found = hits(env.store, ["suckers"]);
  assert.equal(found.length, 1);
  assert.equal(found[0]?.at, 4, "the earlier entries keep their numbers");
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 4, parsed: 0, removed: 0, unchanged: 4, missing: [] });
});

// Missing or shortened sources must not lose retained text; readSession still attempts refresh when the source changes.
test("a deleted file stays searchable and a shortened file cannot replace kept entries", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const pi = join(env.roots.pi, PI_FILE);
  const session = (hits(env.store, ["heap"])[0] as SessionHit).session;
  rmSync(pi);
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 3, parsed: 0, removed: 1, unchanged: 3, missing: [] });
  assert.equal(hits(env.store, ["heap"])[0]?.sourceGone, true);
  assert.equal(env.store.readSession({ session }).sourceGone, true);

  const codex = join(env.roots.codex, CODEX_FILE);
  const kept = readFileSync(codex, "utf8").split("\n").slice(0, 6).join("\n");
  // A size-only change with identical whole-second mtime must still trigger parsing.
  const stamp = new Date("2026-03-15T00:00:00.000Z");
  utimesSync(codex, stamp, stamp);
  env.store.syncSessions(env.roots);
  writeFileSync(codex, `${kept}\n`);
  utimesSync(codex, stamp, stamp);
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 3, parsed: 1, removed: 0, unchanged: 2, missing: [] });
  assert.equal(hits(env.store, ["curling"]).length, 1, "what is left is still found");
  assert.ok(hits(env.store, ["mulch"]).length > 0, "what was cut is still kept");
  const status = env.store.sessionStatus();
  assert.ok(status.present);
  assert.equal(status.rejected, 1);
  const codexHit = hits(env.store, ["mulch"])[0];
  assert.ok(codexHit);
  const retained = env.store.readSession({ session: codexHit.session });
  writeFileSync(codex, "");
  env.store.syncSessions(env.roots);
  env.store.syncSessions(env.roots);
  const afterEmpty = env.store.sessionStatus();
  assert.ok(afterEmpty.present);
  assert.equal(afterEmpty.rejected, 2, "one rejection per observed shortened source version");
  const unavailable = env.store.readSession({ session: codexHit.session, results: true });
  assert.deepEqual(unavailable.items, retained.items);
  assert.match(unavailable.resultsUnavailable ?? "", /does not match the kept copy/);

  // If the source changes after sync, readSession reparses and returns its current contents.
  const claude = join(env.roots.claude, CLAUDE_MAIN);
  const hit = hits(env.store, ["degreaser"])[0] as SessionHit;
  writeFileSync(claude, readFileSync(claude, "utf8").replace("degreaser", "citrus degreaser"));
  const read = env.store.readSession({ session: hit.session, at: hit.at, before: 0, after: 0 });
  assert.match(read.items[0]?.text ?? "", /citrus degreaser/);
  rmSync(claude);
  assert.equal(env.store.readSession({ session: hit.session }).sourceGone, true);
});

// Unknown types, malformed/missing-message rows, and lines over 32 MiB are skipped and counted in status without failing sync.
test("unknown, broken and oversized lines are skipped and counted", (t: TestContext) => {
  const env = setup(t);
  const pi = join(env.roots.pi, PI_FILE);
  const huge = JSON.stringify({
    type: "message",
    id: "h",
    message: { role: "user", content: "x".repeat(33 * 1024 * 1024) },
  });
  appendFileSync(
    pi,
    `${huge}\n${JSON.stringify({ type: "message", message: { role: "user", content: "after the huge line" } })}\n`,
  );
  env.store.syncSessions(env.roots);
  const status = env.store.sessionStatus();
  assert.equal(status.present, true);
  if (!status.present) return;
  const byHarness = Object.fromEntries(status.harnesses.map((h) => [h.harness, h]));
  assert.deepEqual(byHarness.claude?.skipped, { unknown: 1, bad: 2, huge: 0 });
  assert.deepEqual(byHarness.codex?.skipped, { unknown: 1, bad: 0, huge: 0 });
  assert.deepEqual(byHarness.pi?.skipped, { unknown: 0, bad: 0, huge: 1 });
  assert.equal(hits(env.store, ["huge"]).length, 1, "the line after the huge one is read");
  assert.equal(byHarness.claude?.files, 2);
  assert.equal(byHarness.claude?.sessions, 2);
  assert.equal(byHarness.claude?.subagents, 1);
  assert.equal(byHarness.claude?.entries, 6);
  assert.equal(byHarness.pi?.entries, 10);
  assert.equal(byHarness.claude?.firstMs, Date.parse("2026-03-01T12:00:05.000Z"));
  assert.equal(status.syncedMs, NOW);
});

// Missing provider directories are reported and skipped without affecting others; sync includes them when they return.
test("a missing session directory is skipped and reported", (t: TestContext) => {
  const env = setup(t);
  assert.deepEqual(env.store.sessionStatus(), { present: false }, "no index before the first sync");
  const roots = { ...env.roots, codex: join(env.root, "no-codex-here", "sessions") };
  assert.deepEqual(env.store.syncSessions(roots), {
    files: 3,
    parsed: 3,
    removed: 0,
    unchanged: 0,
    missing: ["codex"],
  });
  const status = env.store.sessionStatus();
  assert.ok(status.present);
  const codex = status.present ? status.harnesses.find((h) => h.harness === "codex") : undefined;
  assert.deepEqual(
    { root: codex?.root, present: codex?.present, files: codex?.files },
    { root: roots.codex, present: false, files: 0 },
  );
  assert.deepEqual(harnessesOf(hits(env.store, ["chain", "compost"], { limit: 50 })), ["claude", "pi"]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(harnessesOf(hits(env.store, ["tomato"])), ["codex"]);
  throwsStoreError(() => env.store.syncSessions({ ...env.roots, pi: "relative/dir" }), "InvalidArgument");
});

test("readSession refresh replaces only the changed session in a current index", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const hit = hits(env.store, ["degreaser"])[0];
  const pending = hits(env.store, ["heap"])[0];
  assert.ok(hit && pending);
  using kept = new DatabaseSync(join(env.home, "truth", "sessions.db"), { readOnly: true });
  using index = new DatabaseSync(join(env.home, "derived", "sessions.db"));
  const keyOf = (id: string) =>
    Number(kept.prepare("SELECT session_key FROM sessions WHERE id = ?").get(id)?.session_key);
  const tracked = index.prepare("SELECT first_entry, last_entry FROM indexed_sessions WHERE session_key = ?");
  const oldKey = keyOf(hit.session);
  const oldRange = tracked.get(oldKey);
  const pendingKey = keyOf(pending.session);
  const pendingRange = tracked.get(pendingKey);
  assert.ok(oldRange && pendingRange);
  const remove = index.prepare("DELETE FROM entry_fts WHERE rowid BETWEEN ? AND ?");
  const untrack = index.prepare("DELETE FROM indexed_sessions WHERE session_key = ?");
  remove.setReadBigInts(true);
  untrack.setReadBigInts(true);
  remove.run(Number(pendingRange.first_entry), Number(pendingRange.last_entry));
  untrack.run(pendingKey);
  index.exec("UPDATE session_meta SET value = '123' WHERE key = 'synced_ms'");

  const claude = join(env.roots.claude, CLAUDE_MAIN);
  writeFileSync(claude, readFileSync(claude, "utf8").replace("degreaser", "synthrefresh"));
  const read = env.store.readSession({ session: hit.session, at: hit.at, before: 0, after: 0 });
  assert.match(read.items[0]?.text ?? "", /synthrefresh/);
  assert.equal(hits(env.store, ["synthrefresh"])[0]?.session, hit.session);
  assert.deepEqual(hits(env.store, ["degreaser"]), []);
  assert.equal(tracked.get(oldKey), undefined);
  assert.equal(
    index
      .prepare("SELECT rowid FROM entry_fts WHERE rowid BETWEEN ? AND ?")
      .get(Number(oldRange.first_entry), Number(oldRange.last_entry)),
    undefined,
  );
  assert.equal(tracked.get(pendingKey), undefined, "a read must not reconcile another session");
  assert.equal(env.store.searchSessions({}).syncedMs, 123, "a read is not a full sync");
  env.store.syncSessions(env.roots);
  assert.equal(hits(env.store, ["heap"])[0]?.session, pending.session);
});

test("readSession refresh keeps new text without rebuilding an obsolete or missing index", (t) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const hit = hits(env.store, ["degreaser"])[0];
  assert.ok(hit);
  const file = join(env.home, "derived", "sessions.db");
  const claude = join(env.roots.claude, CLAUDE_MAIN);
  {
    using index = new DatabaseSync(file);
    index.exec("UPDATE session_meta SET value = 'obsolete' WHERE key = 'rev'");
    writeFileSync(claude, readFileSync(claude, "utf8").replace("degreaser", "obsoletefresh"));
    const read = env.store.readSession({ session: hit.session, at: hit.at, before: 0, after: 0 });
    assert.match(read.items[0]?.text ?? "", /obsoletefresh/);
    assert.equal(index.prepare("SELECT value FROM session_meta WHERE key = 'rev'").get()?.value, "obsolete");
    assert.equal(env.store.searchSessions({}).syncedMs, null);
  }
  env.store.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
  const store = env.reopen();
  writeFileSync(claude, readFileSync(claude, "utf8").replace("obsoletefresh", "missingindexfresh"));
  const read = store.readSession({ session: hit.session, at: hit.at, before: 0, after: 0 });
  assert.match(read.items[0]?.text ?? "", /missingindexfresh/);
  assert.throws(() => readFileSync(file), { code: "ENOENT" });
  store.syncSessions(env.roots);
  assert.equal(hits(store, ["missingindexfresh"])[0]?.session, hit.session);
});

// A read's refresh collects its file as a sync does, so the handle's session observer sees it: beforeFile runs once,
// with the file's path, when the read collects a grown file, and not at all when the file has not changed.
test("readSession refresh calls the session observer before it collects a grown file", (t) => {
  const root = tempDir(t);
  const roots = sessionRoots(
    { CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"), PI_CODING_AGENT_DIR: join(root, "pi") },
    root,
  );
  const seen: string[] = [];
  const observers = { host: { storeIO: { sessions: { beforeFile: (path: string) => seen.push(path) } } } };
  const store = openStore({ home: newStore(root), now: () => NOW, yieldCheck: false, observers });
  t.after(() => store.close());
  const cwd = "/made/up/orchard";
  const said = (time: string, text: string) => ({ time, say: "user" as const, text });
  const steps = [said("2026-04-01T10:00:00.000Z", "the lantern by the gate")];
  const file = writeClaude(roots, { id: "observed-read", cwd, steps });
  store.syncSessions(roots);
  const id = store.readSession({ session: "observed-read" }).session;
  seen.length = 0;
  store.readSession({ session: id });
  assert.deepEqual(seen, [], "an unchanged file is not collected");
  writeClaude(roots, { id: "observed-read", cwd, steps: [...steps, said("2026-04-01T10:05:00.000Z", "a medlar")] });
  const read = store.readSession({ session: id, tail: 1 });
  assert.match(read.items[0]?.text ?? "", /a medlar/);
  assert.deepEqual(seen, [file]);
});

// A sync collects file by file, each committed to truth/sessions.db, and brings the derived index up to date last. One
// that stops in between (here a failure at the second changed file; a crash there leaves the same files) leaves an
// index that opens as usable and lacks the session already kept: a listing shows it, a search misses it and gives the
// earlier sync's time. The next sync indexes it although its source has not changed since: the index is reconciled
// with every kept session's key, not with the files that changed.
test("a session kept by a sync that stopped before the index is indexed by the next sync, its source unchanged", (t) => {
  const root = tempDir(t);
  const roots = sessionRoots(
    { CLAUDE_CONFIG_DIR: join(root, "claude"), CODEX_HOME: join(root, "codex"), PI_CODING_AGENT_DIR: join(root, "pi") },
    root,
  );
  let stopAt: string | null = null;
  const clock = { now: NOW };
  const observers = {
    host: {
      storeIO: {
        sessions: {
          beforeFile: (path: string) => {
            if (stopAt !== null && path.endsWith(stopAt)) throw new Error("made-up stop before the index");
          },
        },
      },
    },
  };
  const store = openStore({ home: newStore(root), now: () => clock.now, yieldCheck: false, observers });
  t.after(() => store.close());
  const said = (time: string, text: string) => [{ time, say: "user" as const, text }];
  const cwd = "/made/up/orchard";
  writeClaude(roots, { id: "kept-first", cwd, steps: said("2026-04-01T10:00:00.000Z", "the lantern by the gate") });
  store.syncSessions(roots);
  const first = store.searchSessions({ queries: ["lantern"] });
  assert.ok(first.mode === "hits" && first.hits.length === 1);

  writeClaude(roots, { id: "kept-second", cwd, steps: said("2026-04-02T10:00:00.000Z", "the medlar tree in bloom") });
  const codex = writeCodex(roots, { id: "never-kept", cwd, steps: said("2026-04-03T10:00:00.000Z", "a quince") });
  stopAt = "never-kept.jsonl";
  clock.now = NOW + 60_000;
  assert.throws(() => store.syncSessions(roots), /made-up stop before the index/);
  stopAt = null;

  const listed = store.searchSessions({});
  assert.deepEqual(
    listed.mode === "sessions" && listed.sessions.map((s) => s.title),
    ["the medlar tree in bloom", "the lantern by the gate"],
    "truth/sessions.db holds the second session",
  );
  const behind = store.searchSessions({ queries: ["medlar"] });
  assert.deepEqual(
    [behind.mode === "hits" && behind.hits.length, behind.syncedMs],
    [0, first.syncedMs],
    "the index is used as it is and lacks it, with the earlier sync's time",
  );

  rmSync(codex);
  clock.now = NOW + 120_000;
  const next = store.syncSessions(roots);
  assert.deepEqual([next.parsed, next.unchanged], [0, 2], "no source changed since");
  const caught = store.searchSessions({ queries: ["medlar"] });
  assert.deepEqual(
    [caught.mode === "hits" && caught.hits.map((hit) => hit.title), caught.syncedMs],
    [["the medlar tree in bloom"], NOW + 120_000],
  );
});

// The session index records the Unicode version of the Node that built it after the tokenizer revision and compares
// only the tokenizer revision: built on another Unicode version, higher or lower, it is searched and caught up as it
// is. One of another tokenizer revision is rebuilt and records the running Node's value.
test("a session index built on a Node with another Unicode version is used as it is", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const before = env.store.searchSessions({ queries: ["chain"] });
  assert.ok(before.mode === "hits" && before.hits.length > 0 && before.syncedMs !== null);
  using index = new DatabaseSync(join(env.home, "derived", "sessions.db"));
  const rev = () => index.prepare("SELECT value FROM session_meta WHERE key = 'rev'").get()?.value;
  const setRev = (value: string) => index.prepare("UPDATE session_meta SET value = ? WHERE key = 'rev'").run(value);
  assert.equal(rev(), `${TOKENIZER_REV}/${process.versions.unicode}`);
  for (const built of [`${TOKENIZER_REV}/99.0`, `${TOKENIZER_REV}/1.0`]) {
    setRev(built);
    assert.deepEqual(env.store.searchSessions({ queries: ["chain"] }), before, `${built}: searched`);
    env.store.syncSessions(env.roots);
    assert.equal(rev(), built, `${built}: sync did not rebuild`);
    assert.deepEqual(env.store.searchSessions({ queries: ["chain"] }), before, `${built}: searched after sync`);
  }
  setRev("t0/1.0");
  assert.equal(env.store.searchSessions({ queries: ["chain"] }).syncedMs, null, "another tokenizer is not used");
  env.store.syncSessions(env.roots);
  assert.equal(rev(), `${TOKENIZER_REV}/${process.versions.unicode}`, "the rebuild records the running value");
  assert.deepEqual(env.store.searchSessions({ queries: ["chain"] }), before);
});

// Deleting sessions.db and auxiliary files then syncing must reproduce search/list results exactly; IDs derive from file location.
test("deleting the session index and syncing again gives the same results", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  // First update/sync a file so internal entry IDs are nonsequential; rebuilding must still return identical results.
  appendFileSync(
    join(env.roots.claude, CLAUDE_MAIN),
    `${JSON.stringify({ type: "user", timestamp: "2026-03-01T13:00:00.000Z", message: { role: "user", content: "One more chain question." } })}\n`,
  );
  env.store.syncSessions(env.roots);
  const queries = [["chain"], ["compost", "heap"], ["tomato", "mulch"], ["Bash"]];
  const before = queries.map((q) => env.store.searchSessions({ queries: q, limit: 50 }));
  const listedBefore = env.store.searchSessions({ limit: 50 });
  env.store.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(env.home, "derived", `sessions.db${suffix}`), { force: true });
  const store = env.reopen();
  store.syncSessions(env.roots);
  assert.deepEqual(
    queries.map((q) => store.searchSessions({ queries: q, limit: 50 })),
    before,
  );
  assert.deepEqual(store.searchSessions({ limit: 50 }), listedBefore);
});

// After source cleanup, all providers retain text and IDs; the retained database alone can rebuild full-text indexes.
test("all providers keep identical dialogue and rebuild the index without any original files", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const queries = ["degreaser", "tomato", "heap"];
  const before = queries.map((query) => {
    const hit = hits(env.store, [query])[0];
    assert.ok(hit);
    return { hit, items: env.store.readSession({ session: hit.session }).items };
  });
  for (const root of Object.values(env.roots)) rmSync(root, { recursive: true });
  env.store.syncSessions(env.roots);
  const check = (store: Store) => {
    for (const [i, { hit, items }] of before.entries()) {
      assert.deepEqual(hits(store, [queries[i] ?? ""])[0], { ...hit, sourceGone: true });
      const read = store.readSession({ session: hit.session, results: true });
      assert.deepEqual(read.items, items);
      assert.equal(read.sourceGone, true);
      assert.match(read.resultsUnavailable ?? "", /source file/i);
    }
    const listed = store.searchSessions({ limit: 50 });
    assert.equal(listed.mode, "sessions");
    assert.ok(listed.sessions.every((session) => session.sourceGone === true));
  };
  check(env.store);
  env.store.close();
  rmSync(join(env.home, "derived", "sessions.db"));
  const store = env.reopen();
  store.syncSessions(env.roots);
  check(store);
});

// A source returning at the same path must ingest new content and clear its missing flag.
test("a reappearing file with more entries replaces its kept version and clears sourceGone", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const file = join(env.roots.claude, CLAUDE_MAIN);
  const original = readFileSync(file, "utf8");
  const id = hits(env.store, ["degreaser"])[0]?.session;
  rmSync(file);
  env.store.syncSessions(env.roots);
  assert.equal(hits(env.store, ["degreaser"])[0]?.sourceGone, true);
  const line = { type: "user", message: { role: "user", content: "Made the bicycle brighter with reflectors." } };
  writeFileSync(file, `${original}\n${JSON.stringify(line)}\n`);
  env.store.syncSessions(env.roots);
  const hit = hits(env.store, ["reflectors"])[0];
  assert.ok(hit);
  assert.equal(hit.session, id);
  assert.equal(hit.sourceGone, undefined);
  assert.equal(env.store.readSession({ session: hit.session }).sourceGone, undefined);
});

// Retained text also respects truncation limits; parser revision changes reingest only available sources.
test("kept entry limits and cut flags survive source deletion and parser revision changes", (t: TestContext) => {
  const env = setup(t);
  const claude = join(env.roots.claude, CLAUDE_MAIN);
  const long = "longneedle ".repeat(4000);
  writeLines(claude, [
    { type: "user", message: { role: "user", content: long } },
    {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: long } }] },
    },
  ]);
  env.store.syncSessions(env.roots);
  const path = join(env.home, "truth", "sessions.db");
  using db = new DatabaseSync(path);
  const id = hits(env.store, ["longneedle"])[0]?.session;
  assert.ok(id);
  const sizes = db
    .prepare(`SELECT role, length(CAST(text AS BLOB)) AS bytes, cut FROM entries
    JOIN sessions USING(session_key) WHERE id = ? ORDER BY ordinal`)
    .all(id)
    .map((row) => [row.role, row.bytes, row.cut]);
  assert.deepEqual(sizes, [
    ["user", 32 * 1024, 1],
    ["tool", 2 * 1024, 1],
  ]);
  db.exec("UPDATE files SET parser_rev = 'old'");
  rmSync(claude);
  env.store.syncSessions(env.roots);
  assert.equal(db.prepare("SELECT parser_rev FROM files WHERE id = ?").get(id)?.parser_rev, "old");
  assert.notEqual(db.prepare("SELECT parser_rev FROM files WHERE harness = 'codex'").get()?.parser_rev, "old");
  // The user entry is clipped further by the budget, the tool call is shown as retained, cut when it was retained.
  const read = env.store.readSession({ session: id });
  assert.deepEqual(
    read.items.map(({ role, cut, bytes }) => [role, cut, bytes]),
    [
      ["user", true, 32 * 1024],
      ["tool", "retained", undefined],
    ],
  );
});

// Invalidating the entire version-1 index must preserve externally visible session IDs.
test("upgrading a version one index keeps the public ids for all provider fixtures", (t: TestContext) => {
  const env = setup(t);
  using old = new DatabaseSync(join(env.home, "derived", "sessions.db"));
  old.exec(`PRAGMA application_id = 1095586648; PRAGMA user_version = 1;
    CREATE TABLE session_meta(k TEXT) STRICT; CREATE TABLE harnesses(k TEXT) STRICT;
    CREATE TABLE files(k TEXT) STRICT; CREATE TABLE sessions(k TEXT) STRICT;
    CREATE TABLE entries(k TEXT) STRICT; CREATE VIRTUAL TABLE entry_fts USING fts5(terms);`);
  const listed = env.store.searchSessions({});
  assert.equal(listed.syncedMs, null);
  env.store.syncSessions(env.roots);
  const expected = new Map([
    ["degreaser", "claude-bfce2adbaba5d606"],
    ["tomato", "codex-32a5db78ce86a563"],
    ["heap", "pi-5ae1018ad76a6581"],
  ]);
  for (const [query, id] of expected) assert.equal(hits(env.store, [query])[0]?.session, id);
  assert.equal(old.prepare("PRAGMA user_version").get()?.user_version, 2);
});

// Release two collectors only after both read the first pending file; their actual interleaving must match one collection.
test("two concurrent collectors publish exactly the sessions and entries from a single sync", async (t: TestContext) => {
  const env = setup(t);
  const other = setup(t);
  other.store.syncSessions(other.roots);
  const gate = join(env.root, "release");
  const args = [env.home, JSON.stringify(env.roots), gate];
  const children = [startChild(t, "sync-sessions.ts", args), startChild(t, "sync-sessions.ts", args)];
  await Promise.all(children.map((child) => child.waitForLine((line) => line === "ready", 10_000)));
  writeFileSync(gate, "");
  const exits = await Promise.all(children.map((child) => child.exited));
  for (const [i, exit] of exits.entries()) assert.equal(exit.code, 0, children[i]?.stderr() ?? "");
  assert.deepEqual(env.store.searchSessions({ limit: 50 }), other.store.searchSessions({ limit: 50 }));
  assert.deepEqual(hits(env.store, ["chain", "tomato", "heap"]), hits(other.store, ["chain", "tomato", "heap"]));
  const inspect = (home: string) => {
    using db = new DatabaseSync(join(home, "truth", "sessions.db"), { readOnly: true });
    return db.prepare("SELECT count(*) AS entries, count(DISTINCT session_key) AS sessions FROM entries").get();
  };
  assert.deepEqual(inspect(env.home), inspect(other.home));
});

// Claude subagents under <session>/subagents with isSidechain=true are marked as subagents, including search hits.
test("a Claude Code subagent session is marked as one", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const found = hits(env.store, ["spoke tension"]);
  assert.ok(found.length > 0);
  assert.ok(found.every((hit) => hit.subagent && hit.harness === "claude"));
  assert.equal(hits(env.store, ["squeaks"])[0]?.subagent, false);
});

// Session writes affect only their truth database, never journal, blobs, or provider source bytes.
test("syncing, searching and reading sessions only adds the kept database and never touches the session files", (t: TestContext) => {
  const env = setup(t);
  env.store.close();
  const truth = join(env.home, "truth");
  const agents = join(env.root, "agents");
  const truthBefore = digestTree(truth);
  const agentsBefore = digestTree(agents);
  const store = env.reopen();
  store.syncSessions(env.roots);
  const hit = hits(store, ["chain"])[0] as SessionHit;
  store.readSession({ session: hit.session, results: true });
  store.searchSessions({});
  store.sessionStatus();
  store.libraryOverview();
  store.close();
  const { "sessions.db": kept, ...otherTruth } = digestTree(truth);
  assert.ok(kept);
  assert.deepEqual(otherTruth, truthBefore);
  assert.deepEqual(digestTree(agents), agentsBefore);
});

/** Relative paths and SHA-256 for every file, except WAL/SHM removed by SQLite when the last connection closes. */
function digestTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || /-(wal|shm)$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    out[relative(dir, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  return out;
}

/** Writes newline-terminated JSON session rows, creating parent directories as needed. */
function writeLines(path: string, lines: readonly unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

// Incremental parsing must match full parsing; replacing the session key lets old processes discover new versions.
test("a grown session file matches a full parse and gets a fresh index key", (t: TestContext) => {
  const env = setup(t);
  const later = join(env.roots.claude, "-tmp-later", "4f0e2d3c-0000-4000-8000-000000000004.jsonl");
  writeLines(later, [claudeSaid("2026-03-02T10:00:00.000Z", "<command-name>/clear</command-name>")]);
  env.store.syncSessions(env.roots);
  const before = keptRows(env.home);
  const grown = [join(env.roots.claude, CLAUDE_MAIN), join(env.roots.codex, CODEX_FILE), join(env.roots.pi, PI_FILE)];
  for (const path of grown) appendFileSync(path, readFileSync(path));
  appendFileSync(
    later,
    `${JSON.stringify(claudeSaid("2026-03-02T10:05:00.000Z", "Which loppers cut the hawthorn?", { cwd: "/tmp/later" }))}\n`,
  );
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 5, parsed: 4, removed: 0, unchanged: 1, missing: [] });
  const after = keptRows(env.home);
  assert.equal(
    [...before].filter(([id, key]) => after.get(id) !== key).length,
    4,
    "only the changed sessions get fresh keys",
  );
  assertOwnIndexRanges(env.home);
  {
    using kept = new DatabaseSync(join(env.home, "truth", "sessions.db"), { readOnly: true });
    const row = kept.prepare("SELECT title, cwd, entries FROM sessions WHERE native_id = ?").get(LATER_NATIVE);
    assert.deepEqual({ ...row }, { title: "Which loppers cut the hawthorn?", cwd: "/tmp/later", entries: 2 });
  }
  assertSameAsFresh(t, env);
});

// Changed parsed-prefix bytes force a full parse even if the file grew, preventing old content from lingering in the index.
test("a grown file whose earlier bytes changed is parsed again from the start", (t: TestContext) => {
  const env = setup(t);
  const file = join(
    env.roots.codex,
    "2026/03/15/rollout-2026-03-15T09-00-00-5c0e2d3c-0000-4000-8000-000000000005.jsonl",
  );
  const meta = {
    timestamp: "2026-03-15T09:00:00.000Z",
    type: "session_meta",
    payload: { id: "5c0e2d3c-0000-4000-8000-000000000005", cwd: "/tmp/orchard", timestamp: "2026-03-15T09:00:00.000Z" },
  };
  writeLines(file, [meta, codexSaid("2026-03-15T09:01:00.000Z", "graft the pearmain")]);
  env.store.syncSessions(env.roots);
  const key = keptRows(env.home).get(sessionOf(env.home, "5c0e2d3c-0000-4000-8000-000000000005"));
  writeLines(file, [
    meta,
    codexSaid("2026-03-15T09:01:00.000Z", "graft the russet!!"),
    codexSaid("2026-03-15T09:02:00.000Z", "and the bramley"),
  ]);
  env.store.syncSessions(env.roots);
  assert.notEqual(keptRows(env.home).get(sessionOf(env.home, "5c0e2d3c-0000-4000-8000-000000000005")), key);
  assert.deepEqual(hits(env.store, ["pearmain"]), []);
  assert.equal(hits(env.store, ["russet"]).length, 1);
  assert.equal(hits(env.store, ["bramley"]).length, 1);
  assertOwnIndexRanges(env.home);
  assertSameAsFresh(t, env);
});

// Old-writer rebuild ranges use each retained session's min/max entry IDs and must never span sessions.
test("sessions appended in turns stay searchable when one of them is replaced", (t: TestContext) => {
  const env = setup(t);
  env.store.syncSessions(env.roots);
  const codex = join(env.roots.codex, CODEX_FILE);
  const claude = join(env.roots.claude, CLAUDE_MAIN);
  const pairs = [
    ["gooseberry", "quince"],
    ["loganberry", "medlar"],
    ["boysenberry", "damson"],
  ] as const;
  for (const [i, [inCodex, inClaude]] of pairs.entries()) {
    appendFileSync(codex, `${JSON.stringify(codexSaid(`2026-03-14T14:0${i}:00.000Z`, `pick the ${inCodex}`))}\n`);
    appendFileSync(claude, `${JSON.stringify(claudeSaid(`2026-03-01T14:0${i}:00.000Z`, `prune the ${inClaude}`))}\n`);
    env.store.syncSessions(env.roots);
    assertOwnIndexRanges(env.home);
  }
  {
    using kept = new DatabaseSync(join(env.home, "truth", "sessions.db"), { readOnly: true });
    const crossed = kept
      .prepare(`SELECT owner.session_key FROM
        (SELECT session_key, min(entry_id) AS first, max(entry_id) AS last FROM entries GROUP BY session_key) owner
        JOIN entries other ON other.entry_id BETWEEN owner.first AND owner.last
          AND other.session_key != owner.session_key`)
      .all();
    assert.deepEqual(crossed, [], "a legacy rebuild can represent each kept session as one range");
  }
  const text = readFileSync(codex, "utf8");
  writeFileSync(codex, `${text.replace("gooseberry", "gooseBERRY")}`);
  appendFileSync(codex, `${JSON.stringify(codexSaid("2026-03-14T15:00:00.000Z", "store the cloudberry"))}\n`);
  env.store.syncSessions(env.roots);
  assertOwnIndexRanges(env.home);
  for (const [inCodex, inClaude] of pairs) {
    assert.equal(hits(env.store, [inCodex]).length, 1, inCodex);
    assert.equal(hits(env.store, [inClaude]).length, 1, inClaude);
  }
  assert.equal(hits(env.store, ["cloudberry"]).length, 1);
  assertSameAsFresh(t, env);
});

const LATER_NATIVE = "4f0e2d3c-0000-4000-8000-000000000004";

/** One synthetic Claude Code user-message row. */
function claudeSaid(timestamp: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "user",
    sessionId: LATER_NATIVE,
    timestamp,
    isSidechain: false,
    message: { role: "user", content: text },
    ...extra,
  };
}

/** One synthetic Codex user-message row. */
function codexSaid(timestamp: string, text: string): Record<string, unknown> {
  return {
    timestamp,
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  };
}

/** Agent-whisker session ID corresponding to a provider-native ID in the retained database. */
function sessionOf(home: string, nativeId: string): string {
  using kept = new DatabaseSync(join(home, "truth", "sessions.db"), { readOnly: true });
  return String(kept.prepare("SELECT id FROM sessions WHERE native_id = ?").get(nativeId)?.id);
}

/** Internal key of each retained session. */
function keptRows(home: string): Map<string, number> {
  using kept = new DatabaseSync(join(home, "truth", "sessions.db"), { readOnly: true });
  return new Map(
    kept
      .prepare("SELECT id, session_key FROM sessions")
      .all()
      .map((row) => [String(row.id), Number(row.session_key)]),
  );
}

/** Every derived range belongs to one retained session without foreign entries, and each session's entries fit one of its ranges. */
function assertOwnIndexRanges(home: string): void {
  using kept = new DatabaseSync(join(home, "truth", "sessions.db"), { readOnly: true });
  using index = new DatabaseSync(join(home, "derived", "sessions.db"), { readOnly: true });
  const ranges = index.prepare("SELECT session_key, first_entry, last_entry FROM indexed_sessions").all();
  const covered = new Map<number, number>();
  for (const range of ranges) {
    const key = Number(range.session_key);
    const bounds = [Number(range.first_entry), Number(range.last_entry)];
    const others = kept
      .prepare("SELECT count(*) AS n FROM entries WHERE entry_id BETWEEN ? AND ? AND session_key != ?")
      .get(...bounds, key)?.n;
    assert.equal(Number(others), 0, `range ${bounds} of session ${key} holds no other session's entries`);
    const own = kept
      .prepare("SELECT count(*) AS n FROM entries WHERE entry_id BETWEEN ? AND ? AND session_key = ?")
      .get(...bounds, key)?.n;
    covered.set(key, (covered.get(key) ?? 0) + Number(own));
  }
  const counts = kept.prepare("SELECT session_key, count(*) AS n FROM entries GROUP BY session_key").all();
  assert.deepEqual(
    new Map(counts.map((row) => [Number(row.session_key), Number(row.n)])),
    covered,
    "every entry is indexed once",
  );
}

/** Copies session files and mtimes to a fresh environment, then requires identical full-parse listings/search/reads/skipped counts. */
function assertSameAsFresh(t: TestContext, env: ReturnType<typeof setup>): void {
  const fresh = setup(t);
  rmSync(join(fresh.root, "agents"), { recursive: true, force: true });
  cpSync(join(env.root, "agents"), join(fresh.root, "agents"), { recursive: true, preserveTimestamps: true });
  fresh.store.syncSessions(fresh.roots);
  assert.deepEqual(env.store.searchSessions({ limit: 50 }), fresh.store.searchSessions({ limit: 50 }));
  for (const queries of [["chain", "tomato", "heap"], ["loppers"], ["berry"], ["the"]]) {
    assert.deepEqual(hits(env.store, queries), hits(fresh.store, queries), queries.join(" "));
  }
  for (const harness of ["claude", "codex", "pi"])
    assert.deepEqual(skippedOf(env.store, harness), skippedOf(fresh.store, harness));
  for (const id of keptRows(env.home).keys()) {
    assert.deepEqual(
      env.store.readSession({ session: id, results: true }),
      fresh.store.readSession({ session: id, results: true }),
    );
  }
}

// The rules a session-source row keeps that nothing checks at run time: ids enter stored rows, session ids and SQL text.
test("session source rows have unique ids and names, and ids of lowercase letters and digits", () => {
  const ids = SESSION_SOURCES.map((source) => source.id);
  const names = SESSION_SOURCES.map((source) => source.name);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(names).size, names.length);
  for (const id of ids) assert.match(id, /^[a-z][a-z0-9]*$/u);
});

/** An ISO time on a fixed day, minute minutes after 09:00 UTC. */
const time = (minute: number): string => new Date(Date.UTC(2026, 2, 3, 9, minute)).toISOString();

/** Empty session roots under root, one directory per source. */
function emptyRoots(root: string): SessionRoots {
  const roots: SessionRoots = {
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    pi: join(root, "pi"),
    antigravity: join(root, "gemini"),
    dsh: join(root, "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  return roots;
}

/** A new store under a temporary directory with empty session roots, closed after the test. */
function sessionStore(t: TestContext, now?: () => number) {
  const root = tempDir(t);
  const roots = emptyRoots(root);
  const home = newStore(root);
  const store = openStore({ home, yieldCheck: false, ...(now === undefined ? {} : { now }) });
  t.after(() => store.close());
  return { root, roots, home, store };
}

/** store.searchSessions, with what it throws turned into a failed assertion naming the query. */
function searchOf(store: Store, query: SessionSearchQuery): SessionSearchResult {
  try {
    return store.searchSessions(query);
  } catch (error) {
    assert.fail(`searchSessions(${JSON.stringify(query)}) threw: ${error instanceof Error ? error.message : error}`);
  }
}

/** The titles of the sessions a listing gives, or of the sessions of a search's hits, sorted. */
function titlesOf(result: SessionSearchResult): string[] {
  const titles =
    result.mode === "sessions"
      ? result.sessions.map((s) => s.title)
      : result.mode === "hits"
        ? result.hits.map((hit) => hit.title)
        : result.groups.map((group) => group.title);
  return [...new Set(titles)].sort();
}

/** Sessions that name src/vectors.ts in every way a path is written, and two that only come near it. */
function fileSessions(roots: SessionRoots, cwd: string): void {
  writeClaude(roots, {
    id: "touch-tool",
    cwd,
    steps: [
      { time: time(0), say: "user", text: "Tidy the quince module." },
      {
        time: time(1),
        tool: "Edit",
        input: { file_path: "/Users/me/repo/packages/core/src/vectors.ts", old_string: "a", new_string: "b" },
      },
      { time: time(2), say: "assistant", text: "The quince module is tidy." },
    ],
  });
  writeClaude(roots, {
    id: "touch-line",
    cwd,
    steps: [
      { time: time(3), say: "user", text: "Where does the quince guard fail?" },
      { time: time(4), say: "assistant", text: "See packages/core/src/vectors.ts:37 for the quince guard." },
    ],
  });
  writeClaude(roots, {
    id: "touch-dot",
    cwd,
    steps: [
      { time: time(5), say: "user", text: "Open ./src/vectors.ts and check the quince." },
      { time: time(6), say: "assistant", text: "Checked." },
    ],
  });
  writeClaude(roots, {
    id: "touch-json",
    cwd,
    steps: [
      { time: time(7), say: "user", text: 'Use {"file_path": "src/vectors.ts"} for the quince.' },
      { time: time(8), say: "assistant", text: "Noted." },
    ],
  });
  writeClaude(roots, {
    id: "near-miss",
    cwd,
    steps: [
      { time: time(9), say: "user", text: "The quince lives in my-vectors.ts and in src/vectors.tsx only." },
      { time: time(10), say: "assistant", text: "Then the quince is not in that file." },
    ],
  });
  writeClaude(roots, {
    id: "elsewhere",
    cwd,
    steps: [
      { time: time(11), say: "user", text: "A quince jam recipe, please." },
      { time: time(12), say: "assistant", text: "Simmer the quince slowly." },
    ],
  });
}

/** The titles of the four sessions that name src/vectors.ts. */
const TOUCHED = [
  "Open ./src/vectors.ts and check the quince.",
  "Tidy the quince module.",
  'Use {"file_path": "src/vectors.ts"} for the quince.',
  "Where does the quince guard fail?",
].sort();

test("searchSessions with file keeps the sessions naming that file at a path boundary, tool calls included", (t) => {
  const { roots, root, store } = sessionStore(t);
  fileSessions(roots, join(root, "repo"));
  store.syncSessions(roots);

  const everything = searchOf(store, { queries: [] });
  assert.equal(everything.mode === "sessions" ? everything.sessions.length : -1, 6);

  for (const file of ["src/vectors.ts", "./src/vectors.ts", "src\\vectors.ts", " src/vectors.ts "]) {
    assert.deepEqual(titlesOf(searchOf(store, { queries: [], file })), TOUCHED, `a listing with file ${file}`);
  }
  assert.deepEqual(
    titlesOf(searchOf(store, { queries: [], file: "/Users/me/repo/packages/core/src/vectors.ts" })),
    ["Tidy the quince module."],
    "an absolute path matches only where it is written whole",
  );
  assert.deepEqual(titlesOf(searchOf(store, { queries: [], file: "vectors.tsx" })), [
    "The quince lives in my-vectors.ts and in src/vectors.tsx only.",
  ]);

  const unfiltered = searchOf(store, { queries: ["quince"], role: "dialogue", limit: 20 });
  assert.equal(titlesOf(unfiltered).length, 6, "without file every session holds quince");
  const filtered = searchOf(store, { queries: ["quince"], role: "dialogue", limit: 20, file: "src/vectors.ts" });
  assert.equal(filtered.mode, "hits");
  assert.deepEqual(
    titlesOf(filtered),
    TOUCHED,
    "with file only those sessions answer, the one that touched it in a tool call included",
  );

  for (const file of ["", "   ", "./", "a\u0000b"]) {
    assert.throws(
      () => store.searchSessions({ queries: [], file }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: unknown }).code === "InvalidArgument" &&
        /file must be a non-empty path/.test(error.message),
      `file ${JSON.stringify(file)}`,
    );
  }
});
