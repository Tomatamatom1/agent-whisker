// What a session_search answer says about presence: a plain
// answer carries nothing new but each session's span and size; a partial hit names the words it holds, an excerpt of a
// longer entry its length, the answer the hits a larger limit adds and each session the hits the cap left out; hits
// that the defaults kept out are counted in a note when they hold every word, also the tool entries of a subagent session
// searched; a miss says in one sentence what was searched, what never is and what widens it, also when the caller
// widened it already; an index old enough to matter says so; a CJK-only query that matched scattered characters is
// named; and a session whose title holds a query's words is listed and marked. Made-up session files only.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { type Library, library, startServer, withStore } from "./mcp-helpers.ts";

type Said = readonly ["user" | "assistant", string] | readonly ["tool", string];

/** Claude Code lines of one session: entries a minute apart on 2026-05-04, a tool entry as a Bash call. */
function claudeLines(native: string, cwd: string, said: readonly Said[], extra: Record<string, unknown> = {}): string {
  return `${said
    .map(([role, text], i) => {
      const base = { sessionId: native, cwd, timestamp: new Date(Date.UTC(2026, 4, 4, 9, i)).toISOString(), ...extra };
      if (role === "tool") {
        const content = [{ type: "tool_use", id: `toolu_${i}`, name: "Bash", input: { command: text } }];
        return JSON.stringify({ type: "assistant", ...base, message: { role: "assistant", content } });
      }
      const content = role === "user" ? text : [{ type: "text", text }];
      return JSON.stringify({ type: role, ...base, message: { role, content } });
    })
    .join("\n")}\n`;
}

const native = (n: number) => `6e1f2a3b-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FILLER = "The crates were stacked by the shed and counted twice before lunch. ";

/**
 * The test library plus these Claude Code sessions (a subagent beside the first when given, a title the user gave
 * after the entries when given), synced.
 */
function sessions(
  t: TestContext,
  made: readonly { said: readonly Said[]; subagent?: readonly Said[]; title?: string }[],
): Library {
  const lib = library(t);
  const claude = join(lib.homeDir, ".claude", "projects", "-work-ledger");
  made.forEach(({ said, subagent, title }, i) => {
    const named =
      title === undefined
        ? ""
        : `${JSON.stringify({ type: "custom-title", customTitle: title, sessionId: native(i) })}\n`;
    fileAt(join(claude, `${native(i)}.jsonl`), claudeLines(native(i), "/work/ledger", said) + named);
    if (subagent !== undefined)
      fileAt(
        join(claude, native(i), "subagents", "agent-f1a2b3.jsonl"),
        claudeLines(native(i), "/work/ledger", subagent, { agentId: "f1a2b3", isSidechain: true }),
      );
  });
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  return lib;
}

/** session_search over MCP from /work with a host clock offset by aheadMs from now. */
async function search(t: TestContext, lib: Library, args: Record<string, unknown>, aheadMs = 0) {
  const client = startServer(t, lib.host("/work", aheadMs === 0 ? {} : { now: () => Date.now() + aheadMs }));
  await client.initialize({ roots: false });
  const answer = await client.call("session_search", args);
  assert.equal(answer.isError, false, answer.text);
  return answer.value as Record<string, unknown> & {
    note?: string;
    sessions: Record<string, unknown>[];
    hits: Record<string, unknown>[];
  };
}

test("a plain answer carries no presence field but each session's span and size", async (t) => {
  const lib = sessions(t, [
    {
      said: [
        ["user", "Prune the pear trees in winter."],
        ["assistant", "Pear trees pruned."],
      ],
    },
  ]);
  const answer = await search(t, lib, { queries: ["pear"] });
  assert.deepEqual(Object.keys(answer), ["synced", "sessions", "hits", "library_search"]);
  assert.deepEqual(Object.keys(answer.sessions[0] ?? {}), [
    "session",
    "harness",
    "cwd",
    "title",
    "first",
    "last",
    "entries",
  ]);
  assert.deepEqual(
    [answer.sessions[0]?.first, answer.sessions[0]?.last, answer.sessions[0]?.entries],
    ["2026-05-04T09:00:00.000Z", "2026-05-04T09:01:00.000Z", 2],
  );
  for (const hit of answer.hits) assert.deepEqual(Object.keys(hit), ["session", "time", "who", "at", "text"]);
});

test("a partial answer says which words a hit holds, how long an excerpted entry is and what was left out", async (t) => {
  const long = `${FILLER.repeat(12)}So quorum reads are rejected: they double the latency.`;
  const lib = sessions(t, [
    {
      said: [
        ["assistant", long],
        ["tool", "rg 'quorum reads' src/replica"],
      ],
      subagent: [["assistant", "Quorum reads cost a second round trip."]],
    },
    { said: Array.from({ length: 5 }, (_, i): Said => ["assistant", `reads reads ${i}`]) },
    { said: [["user", "Check the reads list."]] },
  ]);
  const answer = await search(t, lib, { queries: ["quorum reads"], limit: 4 });
  const [first, ...rest] = answer.hits;
  assert.deepEqual(
    [first?.matched, first?.chars, first?.text?.toString().includes("quorum reads")],
    [undefined, [...long].length, true],
  );
  assert.ok(rest.every((hit) => JSON.stringify(hit.matched) === '["reads"]' && hit.chars === undefined));
  const partial = answer.sessions.find((s) => s.session !== first?.session);
  assert.deepEqual([answer.more, partial?.more], [1, 2]);
  assert.equal(
    answer.note,
    'Outside this search, 1 tool entry (role: "all") and 1 subagent-session entry (subagents: true) hold every word of a query.',
  );
});

test("a miss says what was searched, what never is and what widens it, also when the caller widened it", async (t) => {
  const lib = sessions(t, [
    {
      said: [
        ["user", "Profile the replica."],
        ["tool", "perf record --flamegraph"],
      ],
      subagent: [["assistant", "The flamegraph shows lock contention."]],
    },
  ]);
  const plain = await search(t, lib, { queries: ["flamegraph"] });
  assert.deepEqual(plain.hits, []);
  assert.equal(
    plain.note,
    'No user or assistant entry of a main Claude Code, Codex, pi, Antigravity or DeepSeek Harness session holds any of these words; of tool output at most failures and web lookups are kept, and a miss does not prove absence: widen with other word forms (whole words match, without stemming), role: "all" (1 tool entry holds every word of a query) or subagents: true (1 subagent-session entry holds every word of a query).',
  );
  const wide = await search(t, lib, { queries: ["zeppelin"], role: "all", subagents: true });
  assert.equal(
    wide.note,
    "No entry of any Claude Code, Codex, pi, Antigravity or DeepSeek Harness session, main or subagent, holds any of these words; of tool output at most failures and web lookups are kept, and a miss does not prove absence: widen with other word forms (whole words match, without stemming).",
  );
  const one = await search(t, lib, { queries: ["zeppelin"], harness: "codex", role: "user" });
  assert.equal(
    one.note,
    'No user entry of a main Codex session holds any of these words; of tool output at most failures and web lookups are kept, and a miss does not prove absence: widen with other word forms (whole words match, without stemming), role: "all" (assistant entries, tool entries and notices) or subagents: true (subagent sessions).',
  );
});

test("an index old enough to matter says so, a fresh one says nothing", async (t) => {
  const lib = sessions(t, [{ said: [["user", "Prune the pear trees in winter."]] }]);
  const old = await search(t, lib, { queries: ["pear"] }, 3 * 60 * 60 * 1000 + 60_000);
  assert.equal(
    old.note,
    "The session index was last caught up 3 hours ago, so entries written since then may be missing from this answer; the background service renews it about every minute while it runs.",
  );
  const fresh = await search(t, lib, { queries: ["pear"] });
  assert.equal(fresh.note, undefined);
});

test("a query that matched few of its CJK words is named", async (t) => {
  const lib = sessions(t, [{ said: [["assistant", "我们复制了文件，然后检查了日志。"]] }]);
  const answer = await search(t, lib, { queries: ["复制延迟告警"] });
  assert.equal(answer.hits.length, 1);
  assert.equal(
    answer.note,
    "queries [0] matched few of their CJK words in these hits; if the sessions are mostly in another language, add keyword queries in that language.",
  );
});

test("a search of a subagent session counts its tool entries, and a child's tool entry needs both widenings", async (t) => {
  const lib = sessions(t, [
    {
      said: [["user", "Profile the replica."]],
      subagent: [
        ["assistant", "Profiling now."],
        ["tool", "perf script --flamegraph"],
      ],
    },
  ]);
  const child = await search(t, lib, { queries: ["flamegraph"], session: "f1a2b3" });
  assert.equal(
    child.note,
    'No user or assistant entry of that session holds any of these words; of tool output at most failures and web lookups are kept, and a miss does not prove absence: widen with other word forms (whole words match, without stemming) or role: "all" (1 tool entry holds every word of a query).',
  );
  const both = await search(t, lib, { queries: ["flamegraph"] });
  assert.equal(
    both.note,
    'No user or assistant entry of a main Claude Code, Codex, pi, Antigravity or DeepSeek Harness session holds any of these words; of tool output at most failures and web lookups are kept, and a miss does not prove absence: widen with other word forms (whole words match, without stemming), role: "all" (tool entries), subagents: true (subagent sessions) or role: "all" with subagents: true (1 tool entry of a subagent session holds every word of a query).',
  );
  const named = await search(t, lib, { queries: ["zeppelin"], session: "f1a2b3", parent: native(0) });
  assert.match(
    String(named.note),
    /^No user or assistant entry of that session among the subagent sessions of that parent holds/,
  );
});

test("a session whose title holds a query's words is listed with titleMatch, also without a hit", async (t) => {
  const lib = sessions(t, [
    { title: "Ledger reconciliation", said: [["user", "Match the bank lines to the books."]] },
    { title: "Reconciliation script", said: [["user", "Run the reconciliation script nightly."]] },
  ]);
  const answer = await search(t, lib, { queries: ["reconciliation"] });
  assert.deepEqual(
    answer.sessions.map((s) => [s.title, s.titleMatch, answer.hits.filter((hit) => hit.session === s.session).length]),
    [
      ["Reconciliation script", undefined, 1],
      ["Ledger reconciliation", true, 0],
    ],
  );
  assert.deepEqual(Object.keys(answer.sessions[1] ?? {}), [
    "session",
    "harness",
    "cwd",
    "title",
    "titleMatch",
    "first",
    "last",
    "entries",
  ]);
  const grouped = (await search(t, lib, { queries: ["ledger"], group: "session" })) as unknown as {
    groups: { title: string; titleMatch?: true; hits: unknown[] }[];
  };
  assert.deepEqual(
    grouped.groups.map((group) => [group.title, group.titleMatch, group.hits.length]),
    [["Ledger reconciliation", true, 0]],
  );
});
