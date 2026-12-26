// Tests for a session source left out by AGENT_WHISKER_AGENTS: a sync neither lists nor
// touches its directory and leaves its retained rows as they were; search, listing, count, read and status do not show
// it; a wrong value refuses every session call and never the library. Every session file and store is made up.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  AGENTS_ENV,
  type AgentsSetting,
  agentsSetting,
  openStore,
  type SessionRoots,
  type Store,
  StoreError,
  sessionRoots,
} from "../../packages/core/src/index.ts";
import { type MadeUp, writeClaude, writeCodex, writePi } from "../helpers/session-writers.ts";
import { newStore, tempDir } from "./store-helpers.ts";

const CWD = "/made/up/orchard";
const said = (time: string, text: string): MadeUp["steps"][number] => ({ time, say: "user", text });

/** A store and the made-up roots of every source under one temporary directory. */
function setup(t: TestContext): { home: string; roots: SessionRoots; open: (agents?: AgentsSetting) => Store } {
  const root = tempDir(t);
  const roots = sessionRoots(
    {
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      CODEX_HOME: join(root, "codex"),
      PI_CODING_AGENT_DIR: join(root, "pi"),
      DSH_HOME: join(root, "dsh"),
    },
    root,
  );
  const home = newStore(root);
  const open = (agents?: AgentsSetting) => {
    const store = openStore({ home, yieldCheck: false, ...(agents === undefined ? {} : { agents }) });
    t.after(() => store.close());
    return store;
  };
  return { home, roots, open };
}

/** Every retained row of one source, in each table that holds them, as JSON text. */
function rowsOf(home: string, harness: string): string {
  const db = new DatabaseSync(join(home, "truth", "sessions.db"), { readOnly: true });
  try {
    const ids = `(SELECT id FROM sessions WHERE harness = '${harness}')`;
    const tables = {
      files: `SELECT * FROM files WHERE harness = '${harness}' ORDER BY id`,
      sessions: `SELECT * FROM sessions WHERE harness = '${harness}' ORDER BY id`,
      entries: `SELECT e.* FROM entries e JOIN sessions s USING(session_key) WHERE s.harness = '${harness}' ORDER BY e.entry_id`,
      links: `SELECT * FROM session_links WHERE id IN ${ids} ORDER BY id`,
      prefixes: `SELECT * FROM session_prefixes WHERE id IN ${ids} ORDER BY id`,
      harnesses: `SELECT * FROM harnesses WHERE harness = '${harness}'`,
    };
    return JSON.stringify(
      Object.fromEntries(Object.entries(tables).map(([name, sql]) => [name, db.prepare(sql).all()])),
    );
  } finally {
    db.close();
  }
}

test("agentsSetting reads the list of programs to work with, all, and nothing given, and refuses other names", () => {
  assert.equal(AGENTS_ENV, "AGENT_WHISKER_AGENTS");
  for (const blank of [undefined, "", "  ", " , "]) {
    assert.deepEqual(agentsSetting(blank), {
      ok: true,
      on: ["claude", "codex", "pi", "antigravity", "dsh"],
      off: [],
      text: null,
    });
  }
  assert.deepEqual(agentsSetting(" ALL "), {
    ok: true,
    on: ["claude", "codex", "pi", "antigravity", "dsh"],
    off: [],
    text: "all",
  });
  assert.deepEqual(agentsSetting("pi, Claude"), {
    ok: true,
    on: ["claude", "pi"],
    off: ["codex", "antigravity", "dsh"],
    text: "claude,pi",
  });
  assert.deepEqual(agentsSetting("claud,codex"), {
    ok: false,
    why: "AGENT_WHISKER_AGENTS names 'claud', which is no agent program (claude, codex, pi, antigravity or dsh)",
  });
  assert.deepEqual(agentsSetting("all,codex"), {
    ok: false,
    why: "AGENT_WHISKER_AGENTS mixes all with program ids ('all,codex'): give all alone, or the ids of the programs to work with (claude, codex, pi, antigravity or dsh)",
  });
});

test("a sync with a source off neither reads its directory nor changes its retained rows; on again, it catches up", (t) => {
  const { home, roots, open } = setup(t);
  writeClaude(roots, { id: "c1", cwd: CWD, steps: [said("2026-03-01T10:00:00.000Z", "the lantern by the gate")] });
  const gone = writeCodex(roots, {
    id: "x1",
    cwd: CWD,
    steps: [said("2026-03-02T10:00:00.000Z", "a lantern for the shed")],
  });
  const grows = writeCodex(roots, {
    id: "x2",
    cwd: CWD,
    steps: [said("2026-03-03T10:00:00.000Z", "the lantern wick is short")],
  });
  writePi(roots, { id: "p1", cwd: CWD, steps: [said("2026-03-04T10:00:00.000Z", "lantern oil on the list")] });
  assert.equal(open().syncSessions(roots).parsed, 4);
  const before = rowsOf(home, "codex");

  rmSync(gone);
  appendFileSync(grows, `${JSON.stringify({ timestamp: "2026-03-05T10:00:00.000Z", type: "event_msg" })}\n`);
  chmodSync(roots.codex, 0o000);
  t.after(() => {
    if (existsSync(roots.codex)) chmodSync(roots.codex, 0o755);
  });
  const off = open(agentsSetting("claude,pi,antigravity,dsh"));
  const result = off.syncSessions(roots);
  assert.deepEqual(result.off, ["codex"]);
  assert.equal(result.removed, 0);
  assert.equal(rowsOf(home, "codex"), before, "every retained Codex row is as it was");
  chmodSync(roots.codex, 0o755);

  const on = open().syncSessions(roots);
  assert.equal(on.removed, 1, "on again, the deleted file is marked gone");
  assert.equal(on.off, undefined);
});

test("sessions of a source that is off are not searched, listed, counted, read or shown in status", (t) => {
  const { roots, open } = setup(t);
  writeClaude(roots, { id: "c1", cwd: CWD, steps: [said("2026-03-01T10:00:00.000Z", "the lantern by the gate")] });
  writeCodex(roots, { id: "x1", cwd: CWD, steps: [said("2026-03-02T10:00:00.000Z", "a lantern for the shed")] });
  open().syncSessions(roots);
  const codex = open().searchSessions({ harness: "codex" });
  assert.equal(codex.mode, "sessions");
  const codexId = codex.mode === "sessions" ? codex.sessions[0]?.session : undefined;
  assert.ok(codexId !== undefined);

  const store = open(agentsSetting("claude"));
  const hits = store.searchSessions({ queries: ["lantern"], limit: 1 });
  assert.ok(hits.mode === "hits" && hits.hits.length === 1 && hits.hits[0]?.harness === "claude", JSON.stringify(hits));
  const listed = store.searchSessions({});
  assert.deepEqual(
    listed.mode === "sessions" ? listed.sessions.map((s) => s.harness) : [],
    ["claude"],
    "the listing leaves Codex out",
  );
  const named = store.searchSessions({ harness: "codex", queries: ["lantern"] });
  assert.ok(named.mode === "hits" && named.hits.length === 0);
  assert.equal(named.off, "codex");
  assert.equal(store.countSessions({ queries: ["lantern"] }).sessions, 1);
  assert.throws(
    () => store.readSession({ session: codexId }),
    (error: unknown) =>
      error instanceof StoreError &&
      error.code === "NoSuchSession" &&
      error.message.includes(
        "it is a Codex session, and Codex is off for agent-whisker on this machine (AGENT_WHISKER_AGENTS)",
      ),
  );
  assert.throws(() => store.searchSessions({ session: codexId }), /Codex is off for agent-whisker/);
  const rows = store.sessionStatus();
  assert.ok(rows.present);
  const row = rows.harnesses.find((h) => h.harness === "codex");
  assert.equal(row?.off, true);
  assert.equal(row?.sessions, 1, "the kept sessions are still counted");
  assert.equal(
    rows.harnesses.find((h) => h.harness === "claude")?.off,
    undefined,
    "a source that is on has no off field",
  );
});

test("a wrong AGENT_WHISKER_AGENTS refuses every session call and never the library", (t) => {
  const { roots, open } = setup(t);
  const store = open(agentsSetting("claud"));
  const refused =
    /AGENT_WHISKER_AGENTS names 'claud', which is no agent program \(claude, codex, pi, antigravity or dsh\): sessions are neither collected nor shown until it is fixed/;
  assert.throws(() => store.syncSessions(roots), refused);
  assert.throws(() => store.searchSessions({ queries: ["lantern"] }), refused);
  assert.throws(() => store.sessionStatus(), refused);
  assert.throws(() => store.countSessions({ queries: ["lantern"] }), refused);
  assert.doesNotThrow(() => store.indexStatus());
});

test("a parent named by a native id that a session of a program that is off shares is not ambiguous", (t) => {
  const { roots, open } = setup(t);
  const shared = "shared-7";
  writeClaude(roots, { id: shared, cwd: CWD, steps: [said("2026-03-01T10:00:00.000Z", "the lantern by the gate")] });
  writeClaude(
    roots,
    { id: "child-7", cwd: CWD, steps: [said("2026-03-01T10:05:00.000Z", "check the lantern wick")] },
    { id: shared, agent: "a7" },
  );
  writeCodex(roots, { id: shared, cwd: CWD, steps: [said("2026-03-02T10:00:00.000Z", "a lantern for the shed")] });
  open().syncSessions(roots);
  // Both shown, the native id names two main sessions: refused, as before.
  assert.throws(() => open().searchSessions({ parent: shared }), /no primary session "shared-7"/);

  const children = open(agentsSetting("claude")).searchSessions({ parent: shared });
  assert.ok(children.mode === "sessions", JSON.stringify(children));
  assert.deepEqual(
    children.sessions.map((s) => [s.harness, s.subagent]),
    [["claude", true]],
    "the Codex session that is off neither answers to the id nor makes it ambiguous",
  );
  // Claude Code off: the id names the Codex session alone, which has no children.
  const codex = open(agentsSetting("codex")).searchSessions({ parent: shared });
  assert.deepEqual(codex.mode === "sessions" && codex.sessions, []);
  // A native id that only sessions of programs that are off answer to still says which program is off.
  assert.throws(
    () => open(agentsSetting("pi")).searchSessions({ parent: shared }),
    /it is a (Claude Code|Codex) session, and (Claude Code|Codex) is off for agent-whisker/,
  );
});

// A session named by its native id or a child alias, as session_read, session_search with session, sessions read,
// sessions wait and the start hook's pointer name it: the name is counted among the sessions shown. The world: a Claude
// Code main session and a Codex one share the native id shared-9; the Claude Code session has a subagent whose alias
// agent-a9 is the native id of a second Codex main session.
function sharedNames(t: TestContext): (agents?: AgentsSetting) => Store {
  const { roots, open } = setup(t);
  writeClaude(roots, {
    id: "shared-9",
    cwd: CWD,
    steps: [said("2026-03-01T10:00:00.000Z", "the lantern by the gate")],
  });
  writeClaude(
    roots,
    { id: "child-9", cwd: CWD, steps: [said("2026-03-01T10:05:00.000Z", "trim the lantern wick")] },
    { id: "shared-9", agent: "a9" },
  );
  writeCodex(roots, { id: "shared-9", cwd: CWD, steps: [said("2026-03-02T10:00:00.000Z", "a lantern for the shed")] });
  writeCodex(roots, { id: "agent-a9", cwd: CWD, steps: [said("2026-03-03T10:00:00.000Z", "a lantern on the boat")] });
  open().syncSessions(roots);
  return open;
}

test("shown among: with every program on, the names resolve as before", (t) => {
  const both = sharedNames(t)();
  assert.throws(() => both.readSession({ session: "shared-9" }), /no session "shared-9" in the session index/);
  assert.equal(both.readSession({ session: "agent-a9" }).harness, "codex", "a main session's native id comes first");
});

test("shown among: a read by a native id that a session of a program that is off shares", (t) => {
  const read = sharedNames(t)(agentsSetting("claude")).readSession({ session: "shared-9" });
  assert.deepEqual([read.harness, read.items.map((item) => item.text)], ["claude", ["the lantern by the gate"]]);
});

test("shown among: a search kept to a session named by such a native id", (t) => {
  const kept = sharedNames(t)(agentsSetting("claude")).searchSessions({ session: "shared-9", queries: ["lantern"] });
  assert.deepEqual(kept.mode === "hits" && kept.hits.map((hit) => [hit.harness, hit.excerpt]), [
    ["claude", "the lantern by the gate"],
  ]);
});

test("shown among: the lookups sessions wait and the start hook's pointer make", (t) => {
  const claude = sharedNames(t)(agentsSetting("claude"));
  const waited = claude.searchSessions({ session: "shared-9", limit: 1 });
  assert.deepEqual(waited.mode === "sessions" && waited.sessions.map((s) => s.harness), ["claude"]);
  const pointed = claude.searchSessions({ session: "shared-9", harness: "claude", subagents: false, limit: 1 });
  assert.deepEqual(pointed.mode === "sessions" && pointed.sessions.map((s) => s.harness), ["claude"]);
});

test("shown among: a child alias that a main session of a program that is off has as its native id", (t) => {
  const child = sharedNames(t)(agentsSetting("claude")).readSession({ session: "agent-a9" });
  assert.deepEqual([child.harness, child.items.map((item) => item.text)], ["claude", ["trim the lantern wick"]]);
});

test("shown among: a name only sessions of programs that are off answer to still names the program", (t) => {
  const pi = sharedNames(t)(agentsSetting("pi"));
  assert.throws(
    () => pi.readSession({ session: "agent-a9" }),
    /it is a Codex session, and Codex is off for agent-whisker/,
  );
  assert.throws(
    () => pi.searchSessions({ session: "shared-9", queries: ["lantern"] }),
    /it is a (Claude Code|Codex) session, and (Claude Code|Codex) is off for agent-whisker/,
  );
});
