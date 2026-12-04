// A Claude Code task notification over MCP: a session_search hit on
// one, plain and grouped, shows its summary, status and result and carries origin beside who; session_read gives the
// item its origin and its whole text; the first entries of library_search's session_search line carry the same
// origin and text, and the session's title without the wrapper tags of pasted content. With the subagent's own session
// kept, each of them names it in child. Made-up session files under a temporary home only.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

const NATIVE = "6d1f0b2c-0000-4000-8000-00000000000c";
const AGENT_ID = "a9e8d7c6b5a40312";
const SUMMARY = 'Agent "Check the tide gauge export" finished';
const TELLING = "The lighthouse column was shifted by one hour, which explains the old mismatch.";
const FILLER = "Each row was copied by hand into the shared sheet and checked twice. ".repeat(8);

/** A subagent's task notification as Claude Code writes it, its telling sentence far into the result. */
const NOTIFICATION = [
  "<task-notification>",
  `<task-id>${AGENT_ID}</task-id>`,
  `<tool-use-id>toolu_01${AGENT_ID}</tool-use-id>`,
  `<output-file>/private/tmp/claude-501/-Users-someone/0a1b2c3d-0000-4000-8000-000000000000/tasks/${AGENT_ID}.output</output-file>`,
  "<status>completed</status>",
  `<summary>${SUMMARY}</summary>`,
  "<note>A task-notification fires each time this agent stops with no live background children of its own.</note>",
  `<result>## Conclusion: the export matches\n\n${FILLER}\n${TELLING}\n${FILLER}</result>`,
  "<usage><subagent_tokens>9120</subagent_tokens><tool_uses>12</tool_uses><duration_ms>64210</duration_ms></usage>",
  "</task-notification>",
].join("\n");

/** The first user entry, the session's title: words around pasted content. */
const FIRST =
  'Compare these exports <pasted_content id="ab12">\ntide gauge export, April\n</pasted_content> with the log.';
/** The title as answers show it: the wrapper tags dropped, the words inside kept. */
const TITLE = "Compare these exports tide gauge export, April with the log.";

/**
 * The test library plus one made-up Claude Code session holding a task notification at entry 2, and the other files
 * given by their path below the Claude Code projects directory, synced.
 */
function harbour(t: TestContext, files: [string, string][] = []) {
  const lib = library(t);
  const entries: ["user" | "assistant", string][] = [
    ["user", FIRST],
    ["assistant", "Starting an agent to compare them."],
    ["user", NOTIFICATION],
    ["assistant", "The export matches; one column was off by an hour."],
  ];
  const lines = entries.map(([role, text], i) =>
    JSON.stringify({
      type: role,
      sessionId: NATIVE,
      cwd: "/work/harbour",
      timestamp: new Date(Date.UTC(2026, 3, 7, 9, i)).toISOString(),
      message: { role, content: role === "user" ? text : [{ type: "text", text }] },
    }),
  );
  fileAt(join(lib.homeDir, ".claude", "projects", "-work-harbour", `${NATIVE}.jsonl`), `${lines.join("\n")}\n`);
  for (const [rel, content] of files) fileAt(join(lib.homeDir, ".claude", "projects", rel), content);
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  return lib;
}

/** Text that only the envelope of the notification holds, never shown in a hit. */
const ENVELOPE = [AGENT_ID, "toolu_", "/private/tmp", "fires each time", "subagent_tokens", "<"];

/** Assert that a hit's text is the folded notification: its summary and status, then the telling sentence. */
function assertFolded(text: string): void {
  assert.ok(text.startsWith(`${SUMMARY} · status: completed · result: …`), text);
  assert.ok(text.includes("lighthouse column was shifted"), text);
  for (const part of ENVELOPE) assert.ok(!text.includes(part), `${part} is not in ${text}`);
}

test("session_search and session_read mark a task notification and show what it reports", async (t) => {
  const lib = harbour(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const call = async (name: string, args: Record<string, unknown>) => {
    const outcome = await server.call(name, args);
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as Record<string, unknown>;
  };
  // No person typed a notification: role user leaves it out, the default (dialogue) and role all find it.
  const users = await call("session_search", { queries: ["tide", "lighthouse"], role: "user" });
  assert.equal(
    (users.hits as Record<string, unknown>[]).some((each) => each.at === 2),
    false,
  );
  for (const role of [undefined, "all"]) {
    const found = await call("session_search", { queries: ["tide", "lighthouse"], ...(role ? { role } : {}) });
    const hit = (found.hits as Record<string, unknown>[]).find((each) => each.at === 2);
    assert.ok(hit !== undefined, JSON.stringify(found));
    assertFolded(String(hit.text));
    // The result is longer than its window, so the hit gives the entry's length too.
    assert.deepEqual(Object.keys(hit), ["session", "time", "who", "origin", "at", "text", "chars"]);
    assert.equal(hit.who, "user", "who stays the stored role");
    assert.equal(hit.origin, "task-notification");
    const sessions = found.sessions as Record<string, unknown>[];
    assert.equal(sessions.find((each) => each.session === hit.session)?.title, TITLE);
  }
  const grouped = await call("session_search", { queries: ["tide", "lighthouse"], group: "session" });
  const group = (grouped.groups as { title: string; hits: Record<string, unknown>[] }[])[0];
  assert.equal(group?.title, TITLE);
  const inGroup = group?.hits.find((each) => each.at === 2);
  assertFolded(String(inGroup?.text));
  assert.equal(inGroup?.origin, "task-notification");
  const others = group?.hits.filter((each) => each.at !== 2) ?? [];
  assert.ok(others.length > 0 && others.every((each) => !("origin" in each)), "other hits carry no origin");

  const session = String((grouped.groups as { session: string }[])[0]?.session);
  const read = await call("session_read", { session, at: 2 });
  assert.equal(read.title, TITLE);
  const items = read.items as Record<string, unknown>[];
  assert.deepEqual(
    items.find((each) => each.at === 2),
    {
      at: 2,
      who: "user",
      origin: "task-notification",
      time: "2026-04-07T09:02:00.000Z",
      text: NOTIFICATION,
    },
  );
  assert.ok(
    items.filter((each) => each.at !== 2).every((each) => !("origin" in each)),
    "other items carry no origin",
  );
});

// library_search's line on the sessions takes its entries from session_search's first hits, so an entry on a task
// notification carries origin and the folded text, and the title shows no wrapper tags. The line's text starts near
// the first query word of the excerpt: in the summary for tide, in the result for lighthouse alone.
test("the session line of a library_search answer marks a task notification", async (t) => {
  const lib = harbour(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const entryOf = async (queries: string[]) => {
    const outcome = await server.call("library_search", { queries });
    assert.equal(outcome.isError, false, outcome.text);
    const line = (outcome.value as { session_search: { first: Record<string, unknown>[] } }).session_search;
    const entry = line.first.find((each) => each.at === 2);
    assert.ok(entry !== undefined, JSON.stringify(line));
    for (const part of ENVELOPE) assert.ok(!String(entry.text).includes(part), `${part} is not in ${entry.text}`);
    return entry;
  };
  const both = await entryOf(["tide", "lighthouse"]);
  assert.ok(String(both.text).startsWith(`${SUMMARY} · status: completed · result: …`), String(both.text));
  const entry = await entryOf(["lighthouse"]);
  assert.ok(String(entry.text).includes("lighthouse column was shifted"), String(entry.text));
  for (const each of [both, entry]) {
    assert.deepEqual(Object.keys(each), ["session", "at", "time", "who", "origin", "title", "text"]);
    assert.equal(each.who, "user");
    assert.equal(each.origin, "task-notification");
    assert.ok(String(each.title).startsWith("Compare these exports tide gauge"), String(each.title));
    assert.ok(!String(each.title).includes("pasted_content"), String(each.title));
  }
});

/** The prompt the notification's subagent was started with: its own session's first user entry, so its title. */
const CHILD_PROMPT = "Compare the tide gauge export with the harbour log, row by row.";

/** The subagent's own session at the path Claude Code gives it, its lines carrying the main session's id. */
const CHILD: [string, string] = [
  join("-work-harbour", NATIVE, "subagents", `agent-${AGENT_ID}.jsonl`),
  `${[CHILD_PROMPT, "The lighthouse column is one hour off; the rest matches."]
    .map((text, i) =>
      JSON.stringify({
        type: i === 0 ? "user" : "assistant",
        sessionId: NATIVE,
        agentId: AGENT_ID,
        isSidechain: true,
        cwd: "/work/harbour",
        timestamp: new Date(Date.UTC(2026, 3, 7, 9, 1, i)).toISOString(),
        message: i === 0 ? { role: "user", content: text } : { role: "assistant", content: [{ type: "text", text }] },
      }),
    )
    .join("\n")}\n`,
];

// With the subagent's own session kept, a hit on its notification, the same hit in a group, the read item of that
// entry and the entry of library_search's session line name that session in child, the id session_read takes; the
// harbour session without it (the first test) names none.
test("a notification whose subagent's session is kept names it in child", async (t) => {
  const lib = harbour(t, [CHILD]);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const call = async (name: string, args: Record<string, unknown>) => {
    const outcome = await server.call(name, args);
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as Record<string, unknown>;
  };
  const listed = (await call("session_search", { parent: NATIVE })).sessions as Record<string, unknown>[];
  assert.equal(listed.length, 1, JSON.stringify(listed));
  const child = String(listed[0]?.session);

  const found = await call("session_search", { queries: ["tide", "lighthouse"] });
  const hits = found.hits as Record<string, unknown>[];
  const hit = hits.find((each) => each.at === 2);
  assert.ok(hit !== undefined, JSON.stringify(found));
  assert.deepEqual(Object.keys(hit), ["session", "time", "who", "origin", "child", "at", "text", "chars"]);
  assert.equal(hit.child, child);
  assert.ok(
    hits.filter((each) => each.at !== 2).every((each) => !("child" in each)),
    "other hits carry no child",
  );
  const grouped = await call("session_search", { queries: ["tide", "lighthouse"], group: "session" });
  const group = (grouped.groups as Record<string, unknown>[])[0];
  assert.ok(group !== undefined && !("child" in group), "child is a hit's, not its group's");
  assert.equal((group.hits as Record<string, unknown>[]).find((each) => each.at === 2)?.child, child);

  const session = String(hit.session);
  const items = (await call("session_read", { session, at: 2 })).items as Record<string, unknown>[];
  assert.deepEqual(
    items.find((each) => each.at === 2),
    { at: 2, who: "user", origin: "task-notification", child, time: "2026-04-07T09:02:00.000Z", text: NOTIFICATION },
  );
  assert.ok(
    items.filter((each) => each.at !== 2).every((each) => !("child" in each)),
    "other items carry no child",
  );
  const opened = await call("session_read", { session: child });
  assert.equal(opened.title, CHILD_PROMPT);
  assert.equal(opened.subagent, true);
  assert.equal(opened.parent, session);

  const line = (
    (await server.call("library_search", { queries: ["lighthouse"] })).value as {
      session_search: { first: Record<string, unknown>[] };
    }
  ).session_search;
  const entry = line.first.find((each) => each.at === 2);
  assert.ok(entry !== undefined, JSON.stringify(line));
  assert.deepEqual(Object.keys(entry), ["session", "at", "time", "who", "origin", "child", "title", "text"]);
  assert.equal(entry.child, child);
});
