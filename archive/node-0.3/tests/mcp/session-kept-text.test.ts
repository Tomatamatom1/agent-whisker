// A program's own summary and a kept tool result over MCP: a session_search hit and a session_read item of a
// summary show who: "assistant" with
// origin: "summary" and are found by the default dialogue search; a kept failure shows who: "result" with at and
// error: true, found with role: "all", and read with results it shows the source's whole output in its place, once;
// read with results, the items of a step its program has since reduced show reduced: true, with a note on it.
// Made-up session files under a temporary home only.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { sessionIdOf } from "../../packages/core/src/session-files.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import {
  assistantStep,
  rewriteSteps,
  toolStep,
  userStep,
  writeConversation,
  writeSummaries,
} from "../core/antigravity-fixtures.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

const NATIVE = "8e1f0b2c-0000-4000-8000-00000000000e";
const SUMMARY = "Summary of the work so far: the hive scale drifts after rain (summaryword).";
const FAILURE = `Error: scale read failed failword\n${"retrying the hive scale\n".repeat(120)}gave up`;

/** The test library plus one made-up Claude Code session with a summary at entry 3 and a failed result at entry 5. */
function apiary(t: TestContext) {
  const lib = library(t);
  const line = (minute: number, type: "user" | "assistant", content: unknown, extra = {}) =>
    JSON.stringify({
      type,
      sessionId: NATIVE,
      cwd: "/work/apiary",
      timestamp: new Date(Date.UTC(2026, 3, 9, 9, minute)).toISOString(),
      message: { role: type, content },
      ...extra,
    });
  const lines = [
    line(0, "user", "Why does the hive scale drift?"),
    line(1, "assistant", [{ type: "text", text: "Reading the scale log." }]),
    line(2, "user", "Keep going"),
    line(3, "user", SUMMARY, { isCompactSummary: true }),
    line(4, "assistant", [{ type: "tool_use", id: "s1", name: "Bash", input: { command: "scale --read" } }]),
    line(5, "user", [{ type: "tool_result", tool_use_id: "s1", content: FAILURE, is_error: true }]),
    line(6, "assistant", [{ type: "text", text: "The scale needs a dry enclosure." }]),
  ];
  fileAt(join(lib.homeDir, ".claude", "projects", "-work-apiary", `${NATIVE}.jsonl`), `${lines.join("\n")}\n`);
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  return lib;
}

test("a summary hit shows origin summary, and a kept failure shows who result with at and error", async (t) => {
  const lib = apiary(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const call = async (name: string, args: Record<string, unknown>) => {
    const outcome = await server.call(name, args);
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as Record<string, unknown>;
  };
  const found = await call("session_search", { queries: ["summaryword"] });
  const hits = found.hits as Record<string, unknown>[];
  assert.deepEqual(
    hits.map(({ who, origin, at }) => ({ who, origin, at })),
    [{ who: "assistant", origin: "summary", at: 3 }],
  );
  assert.deepEqual(Object.keys(hits[0] ?? {}), ["session", "time", "who", "origin", "at", "text"]);

  const dialogue = await call("session_search", { queries: ["failword"] });
  assert.deepEqual(dialogue.hits, [], "the default dialogue search does not find a kept result");
  assert.match(String(dialogue.note), /1 tool entry \(role: "all"\) holds every word of a query/);
  for (const role of ["all", "tool"]) {
    const widened = await call("session_search", { queries: ["failword"], role });
    const hit = (widened.hits as Record<string, unknown>[])[0] ?? {};
    assert.deepEqual(Object.keys(hit), ["session", "time", "who", "error", "at", "text", "chars"], role);
    assert.deepEqual([hit.who, hit.error, hit.at], ["result", true, 5], role);
  }

  const session = String(hits[0]?.session);
  const read = await call("session_read", { session, at: 5, before: 2, after: 0 });
  const items = read.items as Record<string, unknown>[];
  assert.deepEqual(
    items.map(({ at, who, origin, error, cut }) => ({ at, who, origin, error, cut })),
    [
      { at: 3, who: "assistant", origin: "summary", error: undefined, cut: undefined },
      { at: 4, who: "tool", origin: undefined, error: undefined, cut: undefined },
      { at: 5, who: "result", origin: undefined, error: true, cut: "retained" },
    ],
  );
  assert.equal(items[0]?.text, SUMMARY);
  assert.ok(String(items[2]?.text).startsWith("Error: scale read failed failword"));
  assert.ok(String(items[2]?.text).endsWith("gave up"), "the kept excerpt ends with the output's end");
  const sourced = await call("session_read", { session, at: 5, before: 2, after: 0, results: true });
  const shown = sourced.items as Record<string, unknown>[];
  assert.deepEqual(
    shown.map(({ at, who, error }) => [at, who, error]),
    [
      [3, "assistant", undefined],
      [4, "tool", undefined],
      [5, "result", true],
    ],
    "the source's result once, in place of the kept excerpt",
  );
  assert.equal(shown[2]?.text, FAILURE);
});

test("read with results, the items of a step its program has since reduced show reduced, with a note", async (t) => {
  const lib = library(t);
  const install = join(lib.homeDir, ".gemini", "antigravity-cli");
  const rel = "antigravity-cli/conversations/a1000000-0000-4000-8000-00000000000e.db";
  const path = join(lib.homeDir, ".gemini", rel);
  const minute = (m: number) => Date.UTC(2026, 3, 9, 9, m);
  const lookup = { id: "w1", name: "search_web", args: '{"query": "hive humidity"}' };
  writeConversation(path, [
    userStep(minute(0), "How humid should the hive be?"),
    toolStep(minute(1), 132, lookup, "Hive humidity: two sources"),
    assistantStep(minute(2), { reply: "About sixty percent." }),
  ]);
  writeSummaries(install, [{ id: "a1000000-0000-4000-8000-00000000000e" }]);
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  // The client reduces the lookup's step: its arguments and output are gone from the database.
  rewriteSteps(path, 1, [toolStep(minute(1), 132, lookup, undefined, { status: 5 })]);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const outcome = await server.call("session_read", {
    session: sessionIdOf("antigravity", rel),
    whole: true,
    results: true,
  });
  assert.equal(outcome.isError, false, outcome.text);
  const read = outcome.value as Record<string, unknown>;
  assert.deepEqual(
    (read.items as Record<string, unknown>[]).map(({ at, who, text, reduced }) => ({ at, who, text, reduced })),
    [
      { at: 0, who: "user", text: "How humid should the hive be?", reduced: undefined },
      { at: 1, who: "tool", text: "search_web query: hive humidity", reduced: true },
      { at: 2, who: "result", text: "Hive humidity: two sources", reduced: true },
      { at: 3, who: "assistant", text: "About sixty percent.", reduced: undefined },
    ],
  );
  assert.equal(
    read.note,
    "Items with reduced: true belong to steps their program has since reduced: the source no longer holds their arguments or output, so what is shown is all there is.",
  );
});

// What session_read gives is redacted as the kept copy is: what the user said, a tool call's whole text from the source,
// a kept result's whole output and a result under its call show [redacted] for a token shape.
test("session_read with results gives the user's text and tool text from the source redacted", async (t) => {
  const lib = library(t);
  const native = "8e1f0b2c-0000-4000-8000-00000000000f";
  /** Made-up tokens of two shapes, plainly fake, built in pieces so that no complete token is in the repository. */
  const fake = { github: ["gh", "p_", "FAKE".repeat(9)].join(""), aws: ["AK", "IA", "FAKE".repeat(4)].join("") };
  const line = (minute: number, type: "user" | "assistant", content: unknown) =>
    JSON.stringify({
      type,
      sessionId: native,
      cwd: "/work/hush",
      timestamp: new Date(Date.UTC(2026, 3, 9, 9, minute)).toISOString(),
      message: { role: type, content },
    });
  const use = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
  const lines = [
    line(0, "user", `The key is ${fake.github}`),
    line(1, "assistant", [use("h1", `push --token ${fake.github}`), use("h2", "status")]),
    line(2, "user", [
      { type: "tool_result", tool_use_id: "h1", content: `rejected ${fake.aws}`, is_error: true },
      { type: "tool_result", tool_use_id: "h2", content: `signed in as ${fake.aws}` },
    ]),
    line(3, "assistant", [{ type: "text", text: "Pushed." }]),
  ];
  const rel = `-work-hush/${native}.jsonl`;
  fileAt(join(lib.homeDir, ".claude", "projects", rel), `${lines.join("\n")}\n`);
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const outcome = await server.call("session_read", {
    session: sessionIdOf("claude", rel),
    whole: true,
    results: true,
  });
  assert.equal(outcome.isError, false, outcome.text);
  const items = (outcome.value as Record<string, unknown>).items as Record<string, unknown>[];
  const holds = (text: unknown) => Object.values(fake).filter((token) => String(text).includes(token)).length;
  assert.deepEqual(
    items.map(({ at, who, text }) => [at, who, holds(text), String(text).includes("[redacted]")]),
    [
      [0, "user", 0, true],
      [1, "tool", 0, true],
      [2, "tool", 0, false],
      [undefined, "result", 0, true],
      [3, "result", 0, true],
      [4, "assistant", 0, false],
    ],
  );
});
