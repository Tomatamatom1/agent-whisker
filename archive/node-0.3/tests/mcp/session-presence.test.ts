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

test("session_read at opens just the hit and expands only the side asked for", async (t) => {
  const lib = sessions(t, [
    {
      said: [
        ["user", "one"],
        ["assistant", "two"],
        ["user", "three"],
        ["assistant", "four"],
      ],
    },
  ]);
  const client = startServer(t, lib.host("/work"));
  await client.initialize({ roots: false });
  const read = async (args: Record<string, unknown>) => {
    const answer = await client.call("session_read", { session: native(0), ...args });
    assert.equal(answer.isError, false, answer.text);
    return (answer.value as { items: { at: number }[] }).items.map((i) => i.at);
  };
  assert.deepEqual(await read({ at: 0 }), [0]);
  assert.deepEqual(await read({ at: 1 }), [1]);
  assert.deepEqual(await read({ at: 1, after: 1 }), [1, 2]);
  assert.deepEqual(await read({ at: 1, before: 1 }), [0, 1]);
  assert.deepEqual(await read({ at: 1, from: 2 }), [2, 3]);
  assert.deepEqual(await read({ at: 1, whole: true }), [0, 1, 2, 3]);
  assert.deepEqual(await read({ tail: 2 }), [2, 3]);
  assert.deepEqual(await read({}), [0, 1, 2, 3]);
});

test("session_search uses the same UTF-8 excerpt option in flat and grouped results", async (t) => {
  const lib = sessions(t, [{ said: [["user", `${"🍋味 ".repeat(160)}juniper ${"after ".repeat(90)}`]] }]);
  const client = startServer(t, lib.host("/work"));
  await client.initialize({ roots: false });
  type Hit = { at: number; text: string; chars?: number };
  const ask = async (args: Record<string, unknown>) => {
    const answer = await client.call("session_search", args);
    assert.equal(answer.isError, false, answer.text);
    return answer.value as { hits: Hit[]; groups: { hits: Hit[] }[]; note?: string };
  };
  for (const max_excerpt_bytes of [0, 5, 16, 201, 900, 3000]) {
    const params = { query: "juniper", max_excerpt_bytes };
    const hit = (await ask(params)).hits[0];
    const nested = (await ask({ ...params, group: "session" })).groups[0]?.hits[0];
    assert.ok(hit && nested);
    assert.equal(hit.text, nested.text);
    assert.equal(hit.at, 0);
    assert.ok(Buffer.byteLength(hit.text) <= max_excerpt_bytes);
    assert.doesNotMatch(hit.text, /�/u);
    if (max_excerpt_bytes >= 16) assert.match(hit.text, /juniper/);
    if (max_excerpt_bytes === 900) assert.ok(Buffer.byteLength(hit.text) > 800);
    if (max_excerpt_bytes < 2000) assert.ok(hit.chars);
    else assert.equal(hit.chars, undefined);
  }
  assert.match((await ask({ max_excerpt_bytes: 10 })).note ?? "", /max_excerpt_bytes/);
  assert.equal((await client.call("session_search", { query: "juniper", max_excerpt_bytes: -1 })).isError, true);
});

test("the calling session is out before ranking and in when explicitly named", async (t) => {
  const lib = sessions(t, [
    {
      said: [
        ["user", "Juniper Juniper Juniper"],
        ["assistant", "Juniper notes"],
      ],
    },
    { said: [["user", "Where does the juniper grow?"]] },
  ]);
  const client = startServer(t, lib.host("/work", { env: { CLAUDE_CODE_SESSION_ID: native(0) } }));
  await client.initialize({ roots: false });
  const ask = async (args: Record<string, unknown>) => {
    const answer = await client.call("session_search", args);
    assert.equal(answer.isError, false, answer.text);
    return answer.value as { hits: { session: string }[]; sessions: { session: string }[] };
  };
  const query = "juniper";
  const self = (await ask({ query, session: native(0) })).hits[0]?.session;
  const other = (await ask({ query, session: native(1) })).hits[0]?.session;
  assert.ok(self && other && self !== other);
  assert.equal((await ask({ query, session: self })).hits.length, 2);
  assert.deepEqual(
    (await ask({ query, limit: 1 })).hits.map((h) => h.session),
    [other],
  );
  assert.deepEqual((await ask({ query, except_session: other })).hits, []);
  assert.deepEqual(
    (await ask({})).sessions.map((s) => s.session),
    [other],
  );
  const response = await client.call("library_search", { query, rerank: false });
  const pointer = response.value as { session_search: { first: { session: string }[] } };
  assert.deepEqual(
    pointer.session_search.first.map((s) => s.session),
    [other],
  );
  const nested = startServer(t, lib.host("/work", { env: { PI_SESSION_ID: native(0) } }));
  await nested.initialize({ roots: false });
  const result = await nested.call("session_search", { query });
  assert.equal(
    (result.value as { hits: unknown[] }).hits.length,
    3,
    "the same native ID in another program is unrelated",
  );
});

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

test("session_search finds an intact Chinese compound before the candidate cutoff and session_read opens it", async (t) => {
  const exact = "缓存失效后需要重新生成索引，恢复前应检查磁盘空间和本地目录权限。";
  const text = `${FILLER.repeat(30)}${exact}`;
  const lib = sessions(t, [
    { said: [["assistant", text]] },
    ...Array.from({ length: 20 }, (_, i) => ({
      said: [
        ...Array.from({ length: 6 }, (_, n): Said => ["user", `检查 ${i} 的第 ${n} 项。`]),
        ...["令牌", "口令", "证书"].map((word): Said => ["assistant", `清理缓存 ${i}，${word}失效。`]),
        ...["令牌", "口令", "证书"].map((word): Said => ["assistant", `清理第 ${i} 个缓存。失效的${word}需更新。`]),
      ],
    })),
  ]);
  const client = startServer(t, lib.host("/work"));
  await client.initialize();
  const found = await client.call("session_search", { queries: ["缓存失效"] });
  assert.equal(found.isError, false, found.text);
  const { hits } = found.value as { hits: { text: string; session: string; at: number }[] };
  const first = hits[0];
  assert.ok(first);
  assert.ok(first.text.includes(exact), first.text);
  assert.equal(hits.length, 8);
  const quoted = await client.call("session_search", { queries: ["“缓存失效”"] });
  assert.equal(quoted.isError, false, quoted.text);
  assert.equal((quoted.value as { hits: typeof hits }).hits[0]?.session, first.session);
  const read = await client.call("session_read", { session: first.session, at: first.at });
  assert.equal(read.isError, false, read.text);
  const { items } = read.value as { items: { text: string; at: number }[] };
  assert.equal(items.find((item) => item.at === first.at)?.text, text);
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
    'No matching dialogue in main sessions. Outside this search, 1 tool entry (role: "all") and 1 subagent-session entry (subagents: true) hold every word of a query. Index only. Tool output is limited to failures and web lookups.',
  );
  const wide = await search(t, lib, { queries: ["zeppelin"], role: "all", subagents: true });
  assert.equal(
    wide.note,
    "No matching entries in main and child sessions. Try other terms. Index only. Tool output is limited to failures and web lookups.",
  );
  const one = await search(t, lib, { queries: ["zeppelin"], harness: "codex", role: "user" });
  assert.equal(
    one.note,
    'No matching user entries in main Codex sessions. Try other terms or role: "all". Index only. Tool output is limited to failures and web lookups.',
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
  assert.ok("confident" in answer && answer.confident === false);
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
    'No matching dialogue in that session. Outside this search, 1 tool entry (role: "all") holds every word of a query. Index only. Tool output is limited to failures and web lookups.',
  );
  const both = await search(t, lib, { queries: ["flamegraph"] });
  assert.equal(
    both.note,
    'No matching dialogue in main sessions. Outside this search, 1 tool entry of a subagent session (role: "all" with subagents: true) holds every word of a query. Index only. Tool output is limited to failures and web lookups.',
  );
  const named = await search(t, lib, { queries: ["zeppelin"], session: "f1a2b3", parent: native(0) });
  assert.match(String(named.note), /^No matching dialogue in that child of the requested parent/);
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
