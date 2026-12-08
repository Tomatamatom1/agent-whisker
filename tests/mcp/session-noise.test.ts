// What the session tools leave out of an answer, over MCP: a tool call's arguments come as the characters they carry,
// not as JSON inside the answer's JSON; listed titles that begin alike drop that start and are short; a session's
// summaries come as one, its latest; a listing of sessions has no empty matches. Made-up session files under a
// temporary home only.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

/** A Claude Code line of the session native at the given minute of a day of May 2026. */
function line(native: string, day: number, minute: number, role: "user" | "assistant", content: unknown, extra = {}) {
  const timestamp = new Date(Date.UTC(2026, 4, day, 9, minute)).toISOString();
  return JSON.stringify({
    type: role,
    sessionId: native,
    cwd: "/work/noise",
    timestamp,
    ...extra,
    message: { role, content },
  });
}

/** The test library with made-up Claude Code sessions, each a list of lines, synced. */
function sessions(t: TestContext, files: Record<string, readonly string[]>) {
  const lib = library(t);
  for (const [native, lines] of Object.entries(files))
    fileAt(join(lib.homeDir, ".claude", "projects", "-work-noise", `${native}.jsonl`), `${lines.join("\n")}\n`);
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  return lib;
}

const CALLER = "3c1d0e2f-0000-4000-8000-000000000001";

const COMMAND = 'echo "managername: $(launchctl managername)"; echo "--- keychain" > /tmp/keys\nsecurity list';

test("a tool call comes as the characters its arguments carry in grep, search and read", async (t) => {
  const lib = sessions(t, {
    [CALLER]: [
      line(CALLER, 1, 0, "user", "Which launchd domain is this shell in?"),
      line(CALLER, 1, 1, "assistant", [
        { type: "tool_use", id: "call-1", name: "Bash", input: { command: COMMAND, description: "Show the domain" } },
      ]),
    ],
  });
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const shown = 'Bash command: echo "managername: $(launchctl managername)"; echo "--- keychain" > /tmp/keys';

  const grep = await client.call("session_grep", { pattern: "launchctl managername" });
  assert.equal(grep.isError, false, grep.text);
  const [found] = (grep.value as { sessions: { matches: { at: number; text: string }[] }[] }).sessions;
  assert.equal(found?.matches[0]?.text, `${shown} security list · description: Show the domain`);

  const search = await client.call("session_search", { queries: ["launchctl managername"], role: "tool" });
  assert.equal(search.isError, false, search.text);
  const [hit] = (search.value as { hits: { text: string }[] }).hits;
  assert.equal(hit?.text, `${shown} security list · description: Show the domain`);

  const read = await client.call("session_read", { session: CALLER, at: found?.matches[0]?.at });
  assert.equal(read.isError, false, read.text);
  const item = (read.value as { items: { who: string; text: string }[] }).items.find((i) => i.who === "tool");
  assert.equal(item?.text, `${shown}\nsecurity list · description: Show the domain`);

  // The answers are JSON once: a quote of the command reaches the caller as \", never as \\\".
  for (const answer of [grep, search, read]) assert.ok(!answer.text.includes('\\\\\\"'), answer.text);
  await client.end();
});

test("listed titles drop the long start they share and are cut short", async (t) => {
  const start = `Read /work/noise/skills/house-style/worker.md before anything else. ${"Keep to the brief. ".repeat(3)}Goal:`;
  const asked = ["sweep the porch", "paint the shed door", "oil the gate hinges"].map(
    (goal) => `${start} ${goal} ${"and say what was done ".repeat(8)}`,
  );
  // A long title of its own: no start to drop, only cut.
  asked.push(`Count the seed packets in the potting shed ${"and list them by sowing month ".repeat(8)}`);
  const natives = asked.map((_, i) => `3c1d0e2f-0000-4000-8000-00000000001${i}`);
  const lib = sessions(
    t,
    Object.fromEntries(
      natives.map((native, i) => [
        native,
        [
          line(native, 2, i, "user", asked[i]),
          line(native, 2, i + 10, "assistant", [{ type: "text", text: "Done, and said what was done." }]),
        ],
      ]),
    ),
  );
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const expected = (title: string) =>
    title.startsWith("…") ? /^…(sweep|paint|oil) .{20,}…$/u.test(title) : /^Count the seed packets .+…$/u.test(title);
  const listing = await client.call("session_search", {});
  const grep = await client.call("session_grep", { pattern: "said what was done", list: "sessions" });
  for (const answer of [listing, grep]) {
    assert.equal(answer.isError, false, answer.text);
    const titles = (answer.value as { sessions: { title: string }[] }).sessions.map((s) => s.title);
    assert.equal(titles.length, 4, answer.text);
    assert.equal(titles.filter((title) => title.startsWith("…")).length, 3, answer.text);
    for (const title of titles) assert.ok(Array.from(title).length <= 100 && expected(title), title);
  }
  await client.end();
});

const SUMMED = "3c1d0e2f-0000-4000-8000-000000000020";

test("a session's summaries come as one hit, its latest, with how many earlier ones were left out", async (t) => {
  const summary = (n: number) => `Summary ${n}: the greenhouse heater was rewired and the thermostat recalibrated.`;
  const lib = sessions(t, {
    [SUMMED]: [
      line(SUMMED, 3, 0, "user", "Rewire the greenhouse heater."),
      ...[1, 2, 3, 4].flatMap((n) => [
        line(SUMMED, 3, n * 2 - 1, "user", summary(n), { isCompactSummary: true }),
        line(SUMMED, 3, n * 2, "assistant", [{ type: "text", text: `Carrying on, step ${n}.` }]),
      ]),
    ],
  });
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const search = await client.call("session_search", { queries: ["greenhouse thermostat recalibrated"] });
  assert.equal(search.isError, false, search.text);
  const summaries = (search.value as { hits: { origin?: string; text: string; earlier_summaries?: number }[] }).hits
    .filter((hit) => hit.origin === "summary")
    .map(({ text, earlier_summaries }) => ({ text, earlier_summaries }));
  assert.deepEqual(summaries, [{ text: summary(4), earlier_summaries: 3 }]);
  await client.end();
});

test("a session_grep listing of sessions has no matches and no returned count", async (t) => {
  const lib = sessions(t, { [CALLER]: [line(CALLER, 4, 0, "user", "Where did the trowel go?")] });
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const grep = await client.call("session_grep", { pattern: "trowel", list: "sessions" });
  assert.equal(grep.isError, false, grep.text);
  const answer = grep.value as Record<string, unknown> & { sessions: Record<string, unknown>[] };
  assert.equal("returned" in answer, false, grep.text);
  assert.deepEqual(
    answer.sessions.map((s) => Object.keys(s)),
    [["session", "harness", "cwd", "title", "time", "entries"]],
  );
  await client.end();
});
