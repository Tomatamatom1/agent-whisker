// A plain session_search answer with queries states each session once, in sessions, and its hits refer to it by
// session: the hits keep their order and only their own fields, and the flat
// hits the same search gave before the table are rebuilt from the new answer value for value. Made-up session files
// under a temporary home only.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

const ORCHARD = "7a2e0b1c-0000-4000-8000-0000000000a1";
const CELLAR = "7a2e0b1c-0000-4000-8000-0000000000a2";
const AGENT = "c4d5e6f7a8b90123";
const NURSERY = "5b3f1c2d-0000-4000-8000-0000000000a3";

type Said = readonly ["user" | "assistant", string];

/** Claude Code lines of one session: native id, working directory, day of May 2026, and fields for a subagent. */
function claudeLines(native: string, cwd: string, day: number, said: readonly Said[], extra = {}): string {
  const lines = said.map(([role, text], i) =>
    JSON.stringify({
      type: role,
      sessionId: native,
      cwd,
      timestamp: new Date(Date.UTC(2026, 4, day, 9, i)).toISOString(),
      ...extra,
      message: { role, content: role === "user" ? text : [{ type: "text", text }] },
    }),
  );
  return `${lines.join("\n")}\n`;
}

/**
 * The test library plus four made-up sessions on pears, synced: a Claude Code main session in /work/orchard whose four
 * entries match (three hits, the per-session cap), its subagent (two), another main session in /work/cellar (two), and
 * a pi session whose source file is removed after the sync and synced again (two, sourceGone).
 */
function orchard(t: TestContext) {
  const lib = library(t);
  const claude = join(lib.homeDir, ".claude", "projects");
  fileAt(
    join(claude, "-work-orchard", `${ORCHARD}.jsonl`),
    claudeLines(ORCHARD, "/work/orchard", 4, [
      ["user", "Plan the winter pruning of the pear trees along the north wall so the espalier keeps its shape."],
      ["assistant", "Prune the pear spurs in late winter and thin crowded spurs to two buds each."],
      ["user", "Two pear branches look cankered; should they go before the pruning?"],
      ["assistant", "Yes: cut the cankered pear branches back to clean wood first, then do the pruning."],
    ]),
  );
  fileAt(
    join(claude, "-work-orchard", ORCHARD, "subagents", `agent-${AGENT}.jsonl`),
    claudeLines(
      ORCHARD,
      "/work/orchard",
      4,
      [
        ["user", "Find every note that mentions pear canker."],
        ["assistant", "Three notes mention pear canker: wall.md, spurs.md and winter.md."],
      ],
      { agentId: AGENT, isSidechain: true },
    ),
  );
  fileAt(
    join(claude, "-work-cellar", `${CELLAR}.jsonl`),
    claudeLines(CELLAR, "/work/cellar", 6, [
      ["user", "How much pear juice goes into this year's perry?"],
      ["assistant", "One part pear juice to three parts apple keeps the perry dry."],
    ]),
  );
  const time = (i: number) => new Date(Date.UTC(2026, 4, 8, 9, i)).toISOString();
  const pi = fileAt(
    join(
      lib.homeDir,
      ".pi",
      "agent",
      "sessions",
      "--work-orchard-nursery--",
      `2026-05-08T09-00-00-000Z_${NURSERY}.jsonl`,
    ),
    `${[
      { type: "session", version: 3, id: NURSERY, timestamp: time(0), cwd: "/work/orchard/nursery" },
      ...[
        ["user", "When should the young pear rootstock be grafted?"],
        ["assistant", "Graft the pear rootstock in early spring, before the pruning of the old trees."],
      ].map(([role, text], i) => ({
        type: "message",
        id: `m${i}`,
        timestamp: time(i + 1),
        message: { role, content: [{ type: "text", text }] },
      })),
    ]
      .map((line) => JSON.stringify(line))
      .join("\n")}\n`,
  );
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  rmSync(pi);
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  return lib;
}

/** The search both answers come from: two queries, subagent sessions included, room for every hit. */
const SEARCH = { queries: ["pear", "pruning"], subagents: true, limit: 20 };

/** The hits SEARCH gave in orchard before sessions was added, recorded from that answer. */
const BEFORE: Record<string, unknown>[] = [
  {
    session: "claude-1bdd7998f05dacf9",
    harness: "claude",
    cwd: "/work/orchard",
    title: "Plan the winter pruning of the pear trees along the north wall so the espalier keeps its shape.",
    time: "2026-05-04T09:02:00.000Z",
    who: "user",
    at: 2,
    text: "Two pear branches look cankered; should they go before the pruning?",
  },
  {
    session: "pi-905d09ca1252fe7a",
    harness: "pi",
    cwd: "/work/orchard/nursery",
    title: "When should the young pear rootstock be grafted?",
    time: "2026-05-08T09:02:00.000Z",
    who: "assistant",
    at: 1,
    text: "Graft the pear rootstock in early spring, before the pruning of the old trees.",
    sourceGone: true,
  },
  {
    session: "claude-1bdd7998f05dacf9",
    harness: "claude",
    cwd: "/work/orchard",
    title: "Plan the winter pruning of the pear trees along the north wall so the espalier keeps its shape.",
    time: "2026-05-04T09:03:00.000Z",
    who: "assistant",
    at: 3,
    text: "Yes: cut the cankered pear branches back to clean wood first, then do the pruning.",
  },
  {
    session: "claude-1bdd7998f05dacf9",
    harness: "claude",
    cwd: "/work/orchard",
    title: "Plan the winter pruning of the pear trees along the north wall so the espalier keeps its shape.",
    time: "2026-05-04T09:00:00.000Z",
    who: "user",
    at: 0,
    text: "Plan the winter pruning of the pear trees along the north wall so the espalier keeps its shape.",
  },
  {
    session: "claude-139a70079bcffb7f",
    harness: "claude",
    cwd: "/work/orchard",
    title: "Find every note that mentions pear canker.",
    time: "2026-05-04T09:00:00.000Z",
    who: "user",
    at: 0,
    text: "Find every note that mentions pear canker.",
    subagent: true,
    parent: "claude-1bdd7998f05dacf9",
  },
  {
    session: "pi-905d09ca1252fe7a",
    harness: "pi",
    cwd: "/work/orchard/nursery",
    title: "When should the young pear rootstock be grafted?",
    time: "2026-05-08T09:01:00.000Z",
    who: "user",
    at: 0,
    text: "When should the young pear rootstock be grafted?",
    sourceGone: true,
  },
  {
    session: "claude-cfe191af8a58e330",
    harness: "claude",
    cwd: "/work/cellar",
    title: "How much pear juice goes into this year's perry?",
    time: "2026-05-06T09:00:00.000Z",
    who: "user",
    at: 0,
    text: "How much pear juice goes into this year's perry?",
  },
  {
    session: "claude-139a70079bcffb7f",
    harness: "claude",
    cwd: "/work/orchard",
    title: "Find every note that mentions pear canker.",
    time: "2026-05-04T09:01:00.000Z",
    who: "assistant",
    at: 1,
    text: "Three notes mention pear canker: wall.md, spurs.md and winter.md.",
    subagent: true,
    parent: "claude-1bdd7998f05dacf9",
  },
  {
    session: "claude-cfe191af8a58e330",
    harness: "claude",
    cwd: "/work/cellar",
    title: "How much pear juice goes into this year's perry?",
    time: "2026-05-06T09:01:00.000Z",
    who: "assistant",
    at: 1,
    text: "One part pear juice to three parts apple keeps the perry dry.",
  },
];

type Answer = {
  sessions: Record<string, unknown>[];
  hits: Record<string, unknown>[];
};

/**
 * The flat hits rebuilt from an answer: each hit with its session's entry in sessions, in the former key order, without
 * what the table gained since (the session's span and size, and the hits the cap left out of it).
 */
function flatHits(answer: Answer): Record<string, unknown>[] {
  const table = new Map(answer.sessions.map((entry) => [entry.session, entry]));
  return answer.hits.map(({ session: id, ...own }) => {
    const entry = table.get(id);
    assert.ok(entry !== undefined, `hit session ${String(id)} is in sessions`);
    const {
      session,
      harness,
      cwd,
      title,
      first: _first,
      last: _last,
      entries: _entries,
      more: _more,
      ...marks
    } = entry;
    return { session, harness, cwd, title, ...own, ...marks };
  });
}

test("session_search states each session once and its hits refer to it, in the same order", async (t) => {
  const lib = orchard(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const outcome = await server.call("session_search", SEARCH);
  assert.equal(outcome.isError, false, outcome.text);
  const answer = outcome.value as Answer;

  assert.deepEqual(Object.keys(answer), ["synced", "sessions", "hits", "library_search"]);
  for (const hit of answer.hits) assert.deepEqual(Object.keys(hit), ["session", "time", "who", "at", "text"]);
  assert.deepEqual(
    answer.sessions.map((entry) => entry.session),
    [...new Set(answer.hits.map((hit) => hit.session))],
    "each session once, in the order of its first hit",
  );
  const keys = answer.sessions.map((entry) => Object.keys(entry).join(","));
  // The orchard session has four hits, one more than the cap shows.
  assert.deepEqual([...new Set(keys)].sort(), [
    "session,harness,cwd,title,first,last,entries",
    "session,harness,cwd,title,first,last,entries,more",
    "session,harness,cwd,title,first,last,entries,sourceGone",
    "session,harness,cwd,title,first,last,entries,subagent,parent",
  ]);
  const child = answer.sessions.find((entry) => entry.subagent === true);
  assert.ok(
    answer.sessions.some((entry) => entry.session === child?.parent),
    "the subagent's parent is listed too",
  );
  assert.ok(
    answer.hits.length > answer.sessions.length,
    "the world has sessions with several hits, so the table states something once that hits repeated",
  );

  assert.deepEqual(flatHits(answer), BEFORE);
  await server.end();
});
