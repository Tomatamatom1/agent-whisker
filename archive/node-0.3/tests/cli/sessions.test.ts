import assert from "node:assert/strict";
import { appendFileSync, cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { initStore, type SessionRoots, sessionRoots } from "../../packages/core/src/index.ts";
import { rewriteSteps, toolStep, userStep, writeConversation, writeSummaries } from "../core/antigravity-fixtures.ts";
import { fixtures } from "../core/store-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import {
  assertExit,
  type CliResult,
  cli,
  dirAt,
  hostTracker,
  initWithNotes,
  jsonOf,
  memoryKeyStore,
  tempRoot,
} from "./cli-helpers.ts";

/** An initialized data directory whose fake home holds made-up Claude Code and pi sessions (no Codex directory). */
function machine(t: TestContext) {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  initStore({ home: join(homeDir, ".agent-whisker"), deviceId: "cli-test" });
  cpSync(join(fixtures, "sessions", "claude"), join(homeDir, ".claude"), { recursive: true });
  cpSync(join(fixtures, "sessions", "pi"), join(homeDir, ".pi"), { recursive: true });
  return { homeDir, host: fakeHost({ homeDir, cwd: dirAt(root, "elsewhere") }), keyStore: memoryKeyStore() };
}

// CLI parent filtering, subagent markers and `from` continuation match MCP.
test("CLI exposes subagent parents and exact continuation", async (t: TestContext) => {
  const { host, keyStore } = machine(t);
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const child = jsonOf(await run(["sessions", "read", "a1b2c3", "--json"])) as { parent: string; subagent: boolean };
  assert.equal(child.subagent, true);
  assert.match(child.parent, /^claude-/);
  const text = await run(["sessions", "read", "agent-a1b2c3"]);
  assert.match(text.stdout, /\(subagent\)/);
  assert.match(text.stdout, new RegExp(`parent: ${child.parent}`));
  const list = jsonOf(await run(["sessions", "search", "--parent", child.parent, "--json"])) as {
    sessions: { parent: string }[];
  };
  assert.equal(list.sessions[0]?.parent, child.parent);
  const main = jsonOf(await run(["sessions", "read", child.parent, "--from", "2", "--json"])) as {
    from: number;
    subagent?: boolean;
  };
  assert.equal(main.from, 2);
  assert.equal(main.subagent, undefined);
});

// A listing and grouped hits carry each session's program-given id, the one taskstate records, so a caller maps it to
// the session without reading each.
test("sessions listings and grouped hits carry the native id that read resolves to the session", async (t: TestContext) => {
  const { host, keyStore } = machine(t);
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  type Row = { session: string; nativeId: string; subagent?: true };
  const { sessions } = jsonOf(await run(["sessions", "search", "--limit", "100", "--json"])) as { sessions: Row[] };
  const mains = sessions.filter((row) => !row.subagent);
  assert.ok(mains.length >= 2, "the fixtures hold several main sessions");
  for (const row of mains) {
    assert.equal(typeof row.nativeId, "string");
    const read = jsonOf(await run(["sessions", "read", row.nativeId, "--tail", "1", "--json"])) as { session: string };
    assert.equal(read.session, row.session, `${row.nativeId} reads ${row.session}`);
  }
  const { groups } = jsonOf(await run(["sessions", "search", "compost", "--group", "session", "--json"])) as {
    groups: Row[];
  };
  assert.ok(groups.length > 0);
  for (const group of groups) {
    assert.equal(group.nativeId, sessions.find((row) => row.session === group.session)?.nativeId);
  }
});

// --tail and --session pass session_read's tail and session_search's session to core; a tail the 24 KB budget cut
// says which command reads the entries it left out.
test("sessions read --tail reads the end and sessions search --session searches one session", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const lines = [{ type: "session", version: 3, id: "tail-one", timestamp: "2026-04-03T00:00:00.000Z", cwd: "/x" }];
  for (let i = 0; i < 40; i++) {
    lines.push({
      type: "message",
      id: `m${i}`,
      timestamp: "2026-04-03T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: `${"ü".repeat(1500)} ${i}` }] },
    } as never);
  }
  writeFileSync(
    join(dirAt(homeDir, ".pi", "agent", "sessions", "--tail--"), "2026-04-03T00-00-00-000Z_tail.jsonl"),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const pi = "3c0e2d3c-0000-4000-8000-000000000003";
  const tail = jsonOf(await run(["sessions", "read", pi, "--tail", "2", "--json"])) as { items: { at: number }[] };
  assert.deepEqual(
    tail.items.map((item) => item.at),
    [7, 8],
  );
  const cut = await run(["sessions", "read", "tail-one", "--tail", "40"]);
  assertExit(cut, 0, "read --tail 40");
  const from = Number(/\(entries (\d+)-39 of 40\)/.exec(cut.stdout)?.[1]);
  assert.ok(from > 0, cut.stdout);
  assert.match(
    cut.stdout,
    new RegExp(
      `^note: stopped at 24 KB; earlier entries were left out; read them with: agent-whisker sessions read pi-[0-9a-f]{16} --at ${from - 1} --before ${from - 1} --after 0$`,
      "m",
    ),
  );
  // Around --at the entry asked for comes first; the earlier ones the budget left out are named the same way.
  const around = await run(["sessions", "read", "tail-one", "--at", "39", "--before", "39", "--after", "0"]);
  const kept = Number(/\(entries (\d+)-39 of 40\)/.exec(around.stdout)?.[1]);
  assert.ok(kept > 0 && around.stdout.includes("\n[39] user "), around.stdout);
  assert.match(
    around.stdout,
    new RegExp(
      `^note: stopped at 24 KB; earlier entries were left out; read them with: .* --at ${kept - 1} --after 0$`,
      "m",
    ),
  );
  // A --tail that --at won over does not shape that command: it is the same as without --tail, and it runs.
  const recovery = (stdout: string) => /read them with: agent-whisker (.*)$/m.exec(stdout)?.[1] ?? "";
  const ignoredTail = await run([
    "sessions",
    "read",
    "tail-one",
    "--at",
    "39",
    "--before",
    "39",
    "--after",
    "0",
    "--tail",
    "1",
  ]);
  assertExit(ignoredTail, 0, "read --at 39 --before 39 --after 0 --tail 1");
  assert.equal(recovery(ignoredTail.stdout), recovery(around.stdout));
  assertExit(await run(recovery(ignoredTail.stdout).split(" ")), 0, recovery(ignoredTail.stdout));
  const searched = jsonOf(await run(["sessions", "search", "compost", "--session", pi, "--limit", "50", "--json"])) as {
    hits: { session: string }[];
  };
  assert.equal(searched.hits.length, 5);
  assert.equal(
    (
      jsonOf(
        await run(["sessions", "search", "compost", "--session", pi, "--role", "all", "--json"]),
      ) as typeof searched
    ).hits.length,
    6,
  );
  // Given --at and --tail, the read is around --at and says it ignored --tail; --before beside --from is ignored too.
  const both = await run(["sessions", "read", pi, "--tail", "2", "--at", "1"]);
  assertExit(both, 0, "read --tail 2 --at 1");
  const [header, note, ...entries] = both.stdout.split("\n");
  assert.equal(note, "note: ignored --tail: a read uses the first given of --from, --at and --tail");
  const atOnly = (await run(["sessions", "read", pi, "--at", "1"])).stdout.split("\n");
  assert.deepEqual([header, ...entries], atOnly);
  const onward = await run(["sessions", "read", pi, "--from", "2", "--before", "1", "--json"]);
  assertExit(onward, 0, "read --from 2 --before 1");
  assert.deepEqual((jsonOf(onward) as { ignored: string[] }).ignored, ["before"]);
  assert.match(
    (await run(["sessions", "read", pi, "--from", "2", "--before", "1"])).stdout,
    /^note: ignored --before: --before counts entries before --at$/m,
  );
  assertExit(await run(["sessions", "read", pi, "--tail", "x"]), 2, "--tail x");
});

// --at on a hidden entry (a Claude Code local command) reads the nearest shown entries, and a note line says so;
// --json carries core's hiddenAt.
test("sessions read --at a hidden entry says it is not shown", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const said = (content: string) => JSON.stringify({ type: "user", message: { role: "user", content } });
  appendFileSync(
    join(homeDir, ".claude", "projects", "-Users-me-bikes", "1f0e2d3c-0000-4000-8000-000000000001.jsonl"),
    [said("<local-command-stdout>hiddenmode</local-command-stdout>"), said("after the command"), ""].join("\n"),
  );
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const session = "1f0e2d3c-0000-4000-8000-000000000001";
  const text = await run(["sessions", "read", session, "--at", "4", "--before", "1", "--after", "1"]);
  assertExit(text, 0, "read --at 4");
  assert.match(text.stdout, /^note: entry 4 is not shown \(a harness marker\); showing the nearest shown entries$/m);
  assert.doesNotMatch(text.stdout, /hiddenmode/);
  const json = jsonOf(await run(["sessions", "read", session, "--at", "4", "--json"])) as { hiddenAt?: number };
  assert.equal(json.hiddenAt, 4);
  assert.doesNotMatch((await run(["sessions", "read", session, "--at", "5"])).stdout, /not shown/);
});

// A read whose refresh meets another process writing the retained sessions answers from the retained copy, and a note
// line says so; --json carries core's notRefreshed. The writer is stood in for by the handle's session observer,
// which throws SQLite's busy error where the refresh would collect the grown file; the next read collects it.
test("sessions read that cannot refresh shows the retained copy and says why", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const session = "1f0e2d3c-0000-4000-8000-000000000001";
  const said = (content: string) => JSON.stringify({ type: "user", message: { role: "user", content } });
  let locked = true;
  const busy = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
  const observers = {
    host: {
      storeIO: {
        sessions: {
          beforeFile: () => {
            if (locked) throw busy;
          },
        },
      },
    },
  };
  const run = (argv: string[]) => cli(host, argv, { keyStore, observers });
  locked = false;
  await run(["sessions", "sync"]);
  locked = true;
  appendFileSync(
    join(homeDir, ".claude", "projects", "-Users-me-bikes", `${session}.jsonl`),
    `${said("the newest grownmarker words")}\n`,
  );
  const text = await run(["sessions", "read", session, "--tail", "1"]);
  assertExit(text, 0, "read while another process writes");
  assert.equal(
    text.stdout.split("\n")[1],
    "note: not refreshed: another process was writing the retained sessions; showing the retained copy, and a later read includes the newest entries",
  );
  assert.doesNotMatch(text.stdout, /grownmarker/);
  const json = jsonOf(await run(["sessions", "read", session, "--tail", "1", "--json"])) as { notRefreshed?: true };
  assert.equal(json.notRefreshed, true);
  locked = false;
  const fresh = await run(["sessions", "read", session, "--tail", "1"]);
  assert.match(fresh.stdout, /grownmarker/);
  assert.doesNotMatch(fresh.stdout, /not refreshed/);
});

// --at or --from past the last entry reads the end of the session, and a note line names the entry read; --json
// carries core's movedTo.
test("sessions read --at or --from past the last entry reads the end and says which entry it read", async (t: TestContext) => {
  const { host, keyStore } = machine(t);
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const pi = "3c0e2d3c-0000-4000-8000-000000000003";
  for (const option of ["--at", "--from"]) {
    const text = await run(["sessions", "read", pi, option, "99"]);
    assertExit(text, 0, `read ${option} 99`);
    assert.equal(text.stdout.split("\n")[1], `note: ${option} 99 is past the last entry; 8 was used`);
    const json = jsonOf(await run(["sessions", "read", pi, option, "99", "--json"])) as { movedTo?: number };
    assert.equal(json.movedTo, 8);
  }
  assert.doesNotMatch((await run(["sessions", "read", pi, "--at", "8"])).stdout, /past the last entry/);
});

// A text shortened for the answer says after it how many bytes it has in all; one cut when it was kept says so.
test("sessions read says how large a shortened entry is and which entries were cut when kept", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const said = (i: number, message: unknown) =>
    JSON.stringify({ type: "message", id: `w${i}`, timestamp: `2026-04-04T00:00:0${i}.000Z`, message });
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "wide-cli", timestamp: "2026-04-04T00:00:00.000Z", cwd: "/x" }),
    said(0, { role: "user", content: [{ type: "text", text: `paste ${"p".repeat(40 * 1024)}` }] }),
    said(1, {
      role: "assistant",
      content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "c".repeat(3000) } }],
    }),
    said(2, {
      role: "toolResult",
      toolCallId: "tc1",
      toolName: "bash",
      content: [{ type: "text", text: "r".repeat(5000) }],
    }),
  ];
  writeFileSync(
    join(dirAt(homeDir, ".pi", "agent", "sessions", "--wide--"), "2026-04-04T00-00-00-000Z_wide.jsonl"),
    `${lines.join("\n")}\n`,
  );
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const marks = async (argv: string[]) => {
    const text = await run(["sessions", "read", "wide-cli", ...argv]);
    assertExit(text, 0, `read wide-cli ${argv.join(" ")}`);
    return text.stdout.split("\n").filter((line) => /\(cut/.test(line));
  };
  // The paste cut when it was kept comes from its source, which holds all of it. Without --results the tool call is
  // its kept 2 KB, cut when it was kept; with them it comes whole from the source. Once the source is gone the paste
  // gives its kept size.
  assert.deepEqual(await marks([]), [`(cut; ${6 + 40 * 1024} bytes in all)`, "(cut when it was kept)"]);
  assert.deepEqual(await marks(["--results"]), [
    `(cut; ${6 + 40 * 1024} bytes in all)`,
    `  result: ${"r".repeat(2048)} (cut; 5000 bytes in all)`,
  ]);
  rmSync(join(homeDir, ".pi", "agent", "sessions", "--wide--", "2026-04-04T00-00-00-000Z_wide.jsonl"));
  await run(["sessions", "sync"]);
  assert.deepEqual(await marks([]), ["(cut; 32768 bytes in all)", "(cut when it was kept)"]);
});

// Read with --results, a tool entry whose step its program has since reduced says so after its text, and in --json.
test("sessions read --results says which tool entries their program has since reduced", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const native = "a1000000-0000-4000-8000-00000000000f";
  const install = join(homeDir, ".gemini", "antigravity-cli");
  const path = join(install, "conversations", `${native}.db`);
  const lookup = { id: "w1", name: "search_web", args: '{"query": "wren nests"}' };
  writeConversation(path, [
    userStep(Date.UTC(2026, 3, 4), "Where do wrens nest?"),
    toolStep(Date.UTC(2026, 3, 4, 0, 1), 132, lookup, "Wrens: two sources"),
  ]);
  writeSummaries(install, [{ id: native }]);
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  rewriteSteps(path, 1, [toolStep(Date.UTC(2026, 3, 4, 0, 1), 132, lookup, undefined, { status: 5 })]);
  const text = await run(["sessions", "read", native, "--results"]);
  assertExit(text, 0, "read --results");
  const mark = "(its program has reduced this step: the source no longer holds its arguments or output)";
  assert.deepEqual(
    text.stdout.split("\n").filter((line) => line.startsWith("(its program")),
    [mark, mark],
  );
  const json = jsonOf(await run(["sessions", "read", native, "--results", "--json"])) as {
    items: { reduced?: true }[];
  };
  assert.deepEqual(
    json.items.map((item) => item.reduced),
    [undefined, true, true],
  );
});

// A hit and a read item on a Claude Code task notification name their origin after the role, in text and in --json;
// the hit's excerpt is the notification's summary and status.
test("sessions search and read mark a task notification", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const said = (content: string) => JSON.stringify({ type: "user", message: { role: "user", content } });
  const notification = [
    "<task-notification>",
    "<task-id>b1c2d3e4</task-id>",
    "<output-file>/private/tmp/claude-501/tasks/b1c2d3e4.output</output-file>",
    "<status>completed</status>",
    '<summary>Background command "Oil the sprocket chain" completed (exit code 0)</summary>',
    "</task-notification>",
  ].join("\n");
  appendFileSync(
    join(homeDir, ".claude", "projects", "-Users-me-bikes", "1f0e2d3c-0000-4000-8000-000000000001.jsonl"),
    [said(notification), ""].join("\n"),
  );
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const session = "1f0e2d3c-0000-4000-8000-000000000001";
  const text = await run(["sessions", "search", "sprocket", "--session", session]);
  assertExit(text, 0, "search sprocket");
  assert.match(text.stdout, /^ {4}user \(task-notification\), entry 4: agent-whisker sessions read \S+ --at 4$/m);
  assert.match(
    text.stdout,
    /^Background command "Oil the sprocket chain" completed \(exit code 0\) · status: completed$/m,
  );
  const json = jsonOf(await run(["sessions", "search", "sprocket", "--session", session, "--json"])) as {
    hits: { at: number; role: string; origin?: string }[];
  };
  assert.deepEqual(
    json.hits.map((hit) => [hit.at, hit.role, hit.origin]),
    [[4, "user", "task-notification"]],
  );
  const read = await run(["sessions", "read", session, "--at", "4"]);
  assertExit(read, 0, "read --at 4");
  assert.match(read.stdout, /^\[4\] user \(task-notification\) \S+$/m);
  assert.ok(read.stdout.includes(notification), "the read shows the whole text");
});

// --results puts each tool result of a batch under its own call; a failed result, which is kept as an entry of its own,
// reads `[<at>] result (error) <time>` in text, its whole output from the source, and carries error: true in --json.
test("sessions read --results puts each result under its call and marks an error", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const message = (i: number, body: unknown) =>
    JSON.stringify({ type: "message", id: `m${i}`, timestamp: `2026-04-08T00:00:0${i}.000Z`, message: body });
  const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: { path: `${id}.csv` } });
  const result = (i: number, id: string, text: string, isError: boolean) =>
    message(i, { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError });
  writeFileSync(
    join(dirAt(homeDir, ".pi", "agent", "sessions", "--gauges--"), "2026-04-08T00-00-00-000Z_gauges.jsonl"),
    `${[
      JSON.stringify({ type: "session", version: 3, id: "gauges", timestamp: "2026-04-08T00:00:00.000Z", cwd: "/g" }),
      message(1, { role: "user", content: [{ type: "text", text: "Compare the gauge exports." }] }),
      message(2, { role: "assistant", content: [call("a"), call("b")] }),
      result(3, "a", "96 rows", false),
      result(4, "b", "File does not exist.", true),
    ].join("\n")}\n`,
  );
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  for (const [pattern, expected] of [
    ["96 rows", 0],
    ["File does not exist.", 1],
  ] as const) {
    const result = jsonOf(
      await run(["sessions", "grep", "-F", pattern, "--role", "all", "--session", "gauges", "--json"]),
    ) as { matched: number };
    assert.equal(result.matched, expected, pattern);
  }
  const text = await run(["sessions", "read", "gauges", "--results"]);
  assertExit(text, 0, "read --results");
  const lines = text.stdout.split("\n");
  const at = (line: string) => lines.indexOf(line);
  assert.ok(
    at("read path: a.csv") < at("  result: 96 rows") &&
      at("  result: 96 rows") < at("read path: b.csv") &&
      at("read path: b.csv") < at("[3] result (error) 2026-04-08T00:00:04.000Z") &&
      at("[3] result (error) 2026-04-08T00:00:04.000Z") + 1 === at("File does not exist.") &&
      at("read path: a.csv") > 0,
    text.stdout,
  );
  const json = jsonOf(await run(["sessions", "read", "gauges", "--results", "--json"])) as {
    items: { at: number | null; role: string; error?: true }[];
  };
  assert.deepEqual(
    json.items.map((item) => [item.at, item.role, item.error]),
    [
      [0, "user", undefined],
      [1, "tool", undefined],
      [null, "result", undefined],
      [2, "tool", undefined],
      [3, "result", true],
    ],
  );
});

// A program's own summary reads `assistant (summary)` and a kept failed result `result (error)`, in a hit's line and a
// read item's header, and --json carries core's origin and error ("Harness summaries", "Kept tool results").
test("sessions search and read mark a summary and a kept failed result", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const line = (body: Record<string, unknown>) =>
    JSON.stringify({
      sessionId: "1f0e2d3c-0000-4000-8000-000000000001",
      timestamp: "2026-03-01T15:00:00.000Z",
      ...body,
    });
  appendFileSync(
    join(homeDir, ".claude", "projects", "-Users-me-bikes", "1f0e2d3c-0000-4000-8000-000000000001.jsonl"),
    `${[
      line({
        type: "user",
        isCompactSummary: true,
        message: { role: "user", content: "Summary: the cassette is worn (wornword)." },
      }),
      line({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "x1", name: "Bash", input: { command: "true" } }],
        },
      }),
      line({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "x1", content: "chainword snapped", is_error: true }],
        },
      }),
    ].join("\n")}\n`,
  );
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const session = "1f0e2d3c-0000-4000-8000-000000000001";
  const summary = await run(["sessions", "search", "wornword", "--session", session]);
  assert.match(summary.stdout, /^ {4}assistant \(summary\), entry 4: agent-whisker sessions read \S+ --at 4$/m);
  const failure = await run(["sessions", "search", "chainword", "--session", session, "--role", "tool"]);
  assert.match(failure.stdout, /^ {4}result \(error\), entry 6: agent-whisker sessions read \S+ --at 6$/m);
  const json = jsonOf(
    await run(["sessions", "search", "wornword", "chainword", "--session", session, "--role", "all", "--json"]),
  ) as {
    hits: { at: number; role: string; origin?: string; error?: true }[];
  };
  assert.deepEqual(json.hits.map((hit) => [hit.at, hit.role, hit.origin, hit.error]).sort(), [
    [4, "assistant", "summary", undefined],
    [6, "result", undefined, true],
  ]);
  const read = await run(["sessions", "read", session, "--at", "5"]);
  assert.match(read.stdout, /^\[4\] assistant \(summary\) \S+$/m);
  assert.match(read.stdout, /^\[6\] result \(error\) \S+\nchainword snapped$/m);
});

// A notification of the fixture's subagent (agent id a1b2c3) names that subagent's session: in --json as core's child,
// in text on a line of its own after the hit, as parent is shown, and after the time in a read item's header.
test("sessions search and read name the session of a notification's subagent", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const notification = [
    "<task-notification>",
    "<task-id>a1b2c3</task-id>",
    "<status>completed</status>",
    '<summary>Agent "Find the spoke tension notes" finished</summary>',
    "<result>Two notes mention spoke tension: wheels.md and tour.md.</result>",
    "</task-notification>",
  ].join("\n");
  appendFileSync(
    join(homeDir, ".claude", "projects", "-Users-me-bikes", "1f0e2d3c-0000-4000-8000-000000000001.jsonl"),
    `${JSON.stringify({ type: "user", message: { role: "user", content: notification } })}\n`,
  );
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const session = "1f0e2d3c-0000-4000-8000-000000000001";
  const child = (jsonOf(await run(["sessions", "read", "a1b2c3", "--json"])) as { session: string }).session;
  const json = jsonOf(await run(["sessions", "search", "spoke", "--session", session, "--json"])) as {
    hits: { at: number; origin?: string; child?: string }[];
  };
  assert.deepEqual(
    json.hits.map((hit) => [hit.at, hit.origin, hit.child]),
    [[4, "task-notification", child]],
  );
  const text = await run(["sessions", "search", "spoke", "--session", session]);
  assertExit(text, 0, "search spoke");
  assert.match(text.stdout, new RegExp(`^ {4}child: ${child}$`, "m"));
  const read = await run(["sessions", "read", session, "--at", "4"]);
  assertExit(read, 0, "read --at 4");
  assert.match(read.stdout, new RegExp(`^\\[4\\] user \\(task-notification\\) \\S+ {2}child: ${child}$`, "m"));
  const item = (
    jsonOf(await run(["sessions", "read", session, "--at", "4", "--json"])) as {
      items: { at: number | null; child?: string }[];
    }
  ).items.find((each) => each.at === 4);
  assert.equal(item?.child, child);
});

// status/sync/search/read go through the CLI boundary; JSON omits only false subagent markers; usage errors and
// unknown sessions exit with 2 and 1 respectively.
test("the sessions command syncs, reports, searches and reads", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const run = (argv: string[]) => cli(host, argv, { keyStore });

  const before = await run(["sessions", "status"]);
  assertExit(before, 0, "status before any sync");
  assert.match(before.stdout, /not been built yet.*agent-whisker sessions sync/);

  const synced = await run(["sessions", "sync"]);
  assertExit(synced, 0, "sync");
  assert.match(synced.stdout, /^synced 3 files: 3 parsed, 0 unchanged, 0 removed/m);
  assert.match(
    synced.stdout,
    new RegExp(`codex: no directory at ${RegExp.escape(join(homeDir, ".codex", "sessions"))}`),
  );
  assert.deepEqual(jsonOf(await run(["sessions", "sync", "--json"])), {
    files: 3,
    parsed: 0,
    removed: 0,
    unchanged: 3,
    missing: ["codex", "antigravity", "dsh"],
  });

  const status = await run(["sessions", "status"]);
  assertExit(status, 0, "status");
  assert.match(
    status.stdout,
    /^claude {6}2 files, 2 sessions \(1 subagent\), 6 entries; skipped 1 unknown, 2 bad, 0 huge lines/m,
  );
  assert.match(status.stdout, /^codex {7}no directory at .*\.codex[/\\]sessions/m);
  assert.match(status.stdout, /^antigravity no directory at .*\.gemini, 0 sessions/m);
  assert.match(status.stdout, /^dsh {9}no directory at .*\.dsh[/\\]sessions, 0 sessions/m);
  assert.match(status.stdout, /^pi {10}1 file, 1 session, 9 entries; skipped 0 unknown, 0 bad, 0 huge lines/m);
  assert.match(status.stdout, /^last synced 2026-01-01T00:00:00\.000Z$/m);
  const statusJson = jsonOf(await run(["sessions", "status", "--json"])) as { present: boolean; harnesses: unknown[] };
  assert.equal(statusJson.present, true);
  assert.equal(statusJson.harnesses.length, 5);

  const search = await run(["sessions", "search", "compost", "heap"]);
  assertExit(search, 0, "search");
  assert.match(search.stdout, /^\[1\] pi 2026-04-02T12:00:05\.000Z \/Users\/me\/garden\/compost$/m);
  const command = /agent-whisker sessions read (pi-[0-9a-f]{16}) --at (\d+)/.exec(search.stdout);
  assert.ok(command !== null, search.stdout);
  assert.match(search.stdout, /How often should I turn the compost heap\?/);
  const found = jsonOf(await run(["sessions", "search", "squeaks", "--json"])) as { mode: string; hits: unknown[] };
  assert.equal(found.mode, "hits");
  assert.equal(found.hits.length, 1);
  assert.match((await run(["sessions", "search", "nothing-like-this"])).stdout, /^no results$/m);
  const narrowed = await run([
    "sessions",
    "search",
    "chain",
    "compost",
    "--harness",
    "claude",
    "--cwd-prefix",
    "/Users/me",
  ]);
  assert.ok(!narrowed.stdout.includes("[1] pi"), narrowed.stdout);

  const listed = await run(["sessions", "search", "--limit", "2"]);
  assertExit(listed, 0, "list");
  const rows = listed.stdout
    .trimEnd()
    .split("\n")
    .filter((line) => /^(claude|codex|pi)-/.test(line));
  assert.equal(rows.length, 2);
  assert.match(
    rows[0] ?? "",
    /^pi-[0-9a-f]{16} {2}pi {2}2026-04-02T12:04:30\.000Z {2}9 entries {2}\/Users\/me\/garden\/compost {2}How often/,
  );
  // A listing has no entries for --role to filter: it lists the same sessions and a note line says so.
  const roleNote = "note: ignored --role: a listing has no entries to filter; --role filters the entries of a search";
  const byRole = await run(["sessions", "search", "--limit", "2", "--role", "tool"]);
  assertExit(byRole, 0, "list --role tool");
  const plain = listed.stdout.trimEnd().split("\n");
  assert.deepEqual(byRole.stdout.trimEnd().split("\n"), [...plain.slice(0, -1), roleNote, ...plain.slice(-1)]);
  assert.ok(!listed.stdout.includes("ignored"), listed.stdout);
  const byRoleJson = jsonOf(await run(["sessions", "search", "--role", "tool", "--json"])) as { ignored?: string[] };
  assert.deepEqual(byRoleJson.ignored, ["role"]);
  assert.ok(!(await run(["sessions", "search", "compost", "--role", "tool"])).stdout.includes("ignored"));

  const [, session, at] = command;
  const read = await run(["sessions", "read", session ?? "", "--at", at ?? "0", "--results"]);
  assertExit(read, 0, "read");
  assert.match(read.stdout, /^\[0\] user 2026-04-02T12:00:05\.000Z$/m);
  assert.match(read.stdout, /^How often should I turn the compost heap\?$/m);
  assert.match(read.stdout, /^\[2\] tool 2026-04-02T12:00:09\.000Z$/m);
  assert.match(read.stdout, /^ {2}result: The capybara turned the heap on March 3\.$/m);
  const readJson = jsonOf(await run(["sessions", "read", session ?? "", "--json"])) as { items: unknown[] };
  assert.ok(readJson.items.length > 0);
  // The CLI shares core's checks, so windows past the old 100 entries and limits past the old 50 are accepted.
  assertExit(await run(["sessions", "read", session ?? "", "--after", "500", "--json"]), 0, "read --after 500");
  assertExit(await run(["sessions", "search", "--limit", "51"]), 0, "search --limit 51");

  const missing = await run(["sessions", "read", "pi-0000000000000000"]);
  assertExit(missing, 1, "an unknown session");
  assert.match(missing.stderr, /^error: NoSuchSession: /);
  for (const argv of [
    ["sessions"],
    ["sessions", "nope"],
    ["sessions", "read"],
    ["sessions", "search", "--limit", "x"],
    ["sessions", "search", "x", "--harness", "cursor"],
  ]) {
    assertExit(await run(argv), 2, argv.join(" "));
  }
  // The --harness refusal names every program and the value given, the same for search and grep.
  for (const argv of [
    ["sessions", "search", "x", "--harness", "cursor"],
    ["sessions", "grep", "--harness", "cursor", "x"],
  ]) {
    const refused = await run(argv);
    assertExit(refused, 2, argv.join(" "));
    assert.ok(
      refused.stderr.startsWith(
        "error: Usage: --harness must be one of claude, codex, pi, antigravity, dsh, got 'cursor'\n",
      ),
      refused.stderr,
    );
  }
  const badDate = await run(["sessions", "search", "x", "--since", "soon"]);
  assertExit(badDate, 1, "a bad date is the core's InvalidArgument");
  assert.match(badDate.stderr, /^error: InvalidArgument: /);

  // --project where no project is registered keeps the sessions recorded in the working directory or below it.
  const unregistered = await run(["sessions", "search", "--project"]);
  assertExit(unregistered, 0, "search --project outside a project");
  assert.match(unregistered.stdout, /^no sessions$/m);
  assert.ok(
    unregistered.stdout.includes(
      `note: no registered project matches ${host.cwd}; searched the sessions recorded in it or below it\n`,
    ),
    unregistered.stdout,
  );
  const unregisteredJson = jsonOf(await run(["sessions", "search", "compost", "--project", "--json"])) as {
    noProject?: boolean;
    hits: unknown[];
  };
  assert.deepEqual([unregisteredJson.noProject, unregisteredJson.hits], [true, []]);
});

// Guards the extra sessions line in doctor: whether each of the three directories exists and how far the index has
// caught up. Before the first catch-up it says the index is not built yet; afterwards it shows the time and the
// session count. The line is always ok: an agent that is not installed is not a problem, and the background
// service builds the index. It does not create sessions.db or change any file.
test("doctor reports the session directories and the session index", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const doctor = async () => {
    const result = await cli(host, ["doctor", "--json"], { keyStore });
    const checks = (jsonOf(result) as { checks: { id: string; status: string; detail: string }[] }).checks;
    const line = checks.find((check) => check.id === "sessions");
    assert.ok(line !== undefined, "doctor has a sessions line");
    assert.deepEqual(
      checks.slice(-3).map((check) => check.id),
      ["sessions", "rerank", "embed"],
      "sessions precedes the rerank and embed probes",
    );
    return line;
  };
  const first = await doctor();
  assert.equal(first.status, "ok");
  assert.ok(first.detail.includes(`claude ${join(homeDir, ".claude", "projects")} found`), first.detail);
  assert.ok(first.detail.includes(`codex ${join(homeDir, ".codex", "sessions")} not found`), first.detail);
  assert.match(first.detail, /the session index has not been built yet/);
  await cli(host, ["sessions", "sync"], { keyStore });
  const second = await doctor();
  assert.equal(second.status, "ok");
  assert.match(second.detail, /index synced 2026-01-01T00:00:00\.000Z: 3 sessions/);
});

// Forgetting blocks later catch-ups; after cancelling, only source files that still exist can be taken back in.
test("sessions forget hides a kept session across syncs and undo reports whether it can return", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const run = (argv: string[]) => cli(host, ["sessions", ...argv], { keyStore });
  const id = "1f0e2d3c-0000-4000-8000-000000000001";
  await run(["sync"]);
  const forgot = await run(["forget", id]);
  assertExit(forgot, 0, "forget");
  // The made-up main session has one subagent session, which is forgotten with it.
  assert.match(forgot.stdout, /^forgot claude-[0-9a-f]{16} and 1 subagent session with it\n$/);
  const stable = forgot.stdout.split(" ")[1] as string;
  for (const key of [id, stable]) assert.match((await run(["forget", key])).stdout, /already forgot/);
  await run(["sync"]);
  assert.match((await run(["search", "degreaser"])).stdout, /^no results$/m);
  assert.match((await run(["read", id])).stderr, /NoSuchSession/);
  assert.match((await run(["read", "a1b2c3"])).stderr, /NoSuchSession/);
  assert.match((await run(["status"])).stdout, /2 forgotten/);
  assertExit(await run(["forget", id, "--undo"]), 0, "undo with source");
  assert.match((await run(["forget", id, "--undo"])).stdout, /nothing to undo/);
  await run(["sync"]);
  assert.match((await run(["search", "degreaser"])).stdout, /degreaser/);
  assertExit(
    await run(["read", "a1b2c3"]),
    0,
    "the Claude Code subagent session, which shares the main one's id, is back",
  );
  assertExit(await run(["forget", id]), 0, "forget again");
  rmSync(join(homeDir, ".claude"), { recursive: true });
  const undo = await run(["forget", id, "--undo"]);
  assertExit(undo, 0, "undo without source");
  assert.match(undo.stdout, /cannot be collected again/i);
  await run(["sync"]);
  assert.match((await run(["read", id])).stderr, /NoSuchSession/);
});

// Status still counts sessions whose source has disappeared; doctor must not report a damaged truth store as ok.
test("status and doctor count kept and gone sessions, and doctor fails when the kept database is unreadable", async (t: TestContext) => {
  const { host, keyStore, homeDir } = machine(t);
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  const path = join(homeDir, ".agent-whisker", "truth", "sessions.db");
  assertExit(await run(["sessions", "sync"]), 0, "create kept database");
  rmSync(join(homeDir, ".pi"), { recursive: true });
  assertExit(await run(["sessions", "sync"]), 0, "record vanished sources");
  const status = await run(["sessions", "status"]);
  assert.match(status.stdout, /pi +no directory at .*1 session, 9 entries.*1 source gone/m);
  assert.match(status.stdout, /truth\/sessions\.db: [1-9]\d* bytes; 0 rejected.*0 forgotten/);
  const doctor = async () => {
    const result = jsonOf(await run(["doctor", "--json"])) as {
      checks: { id: string; status: string; detail: string }[];
    };
    return result.checks.find((item) => item.id === "sessions");
  };
  assert.match((await doctor())?.detail ?? "", /3 sessions kept, 1 source gone/);
  writeFileSync(path, "not a database");
  const broken = await doctor();
  assert.equal(broken?.status, "fail");
  assert.match(broken?.detail ?? "", /Corrupt/);
});

// sessions search prints what core says it left out, as the JSON carries it: the session's span and size on its title
// line, the hits a larger --limit adds, and the hits the cap of three left out of a session with the --session that
// shows them.
test("sessions search says what it left out", async (t: TestContext) => {
  const { host, keyStore } = machine(t);
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const json = jsonOf(await run(["sessions", "search", "compost", "--limit", "1", "--json"])) as {
    hits: { session: string; firstMs: number; lastMs: number; entries: number }[];
    more?: number;
    capped?: Record<string, number>;
  };
  const [hit] = json.hits;
  assert.ok(
    hit !== undefined && json.more !== undefined && json.capped?.[hit.session] !== undefined,
    JSON.stringify(json),
  );
  const text = await run(["sessions", "search", "compost", "--limit", "1"]);
  assertExit(text, 0, "search compost");
  assert.match(
    text.stdout,
    new RegExp(
      `^    .+ \\(${new Date(hit.firstMs).toISOString()} to ${new Date(hit.lastMs).toISOString()}, ${hit.entries} entries\\)$`,
      "m",
    ),
  );
  assert.match(text.stdout, new RegExp(`^note: ${json.more} more hits?: raise --limit$`, "m"));
  assert.match(
    text.stdout,
    new RegExp(
      `^note: ${json.capped[hit.session]} more hits? in ${hit.session} than shown: --session ${hit.session}$`,
      "m",
    ),
  );
});

// A session whose title the agent program gave holds a word no entry holds: sessions search finds it by the title and
// prints the command that reads it.
test("sessions search finds a session by the title its agent program gave", async (t: TestContext) => {
  const { host, keyStore } = machine(t);
  const run = (argv: string[]) => cli(host, argv, { keyStore });
  await run(["sessions", "sync"]);
  const json = jsonOf(await run(["sessions", "search", "fixing", "--json"])) as {
    hits: unknown[];
    titled?: { session: string; title: string; titleMatch?: true; subagent?: true }[];
  };
  assert.deepEqual(
    [json.hits, json.titled?.map((s) => [s.title, s.titleMatch, s.subagent])],
    [[], [["Fixing a squeaky chain", true, undefined]]],
  );
  const text = await run(["sessions", "search", "fixing"]);
  assertExit(text, 0, "search fixing");
  assert.doesNotMatch(text.stdout, /^no results$/m);
  assert.match(
    text.stdout,
    new RegExp(
      `^    the title holds every word of a query: agent-whisker sessions read ${json.titled?.[0]?.session}$`,
      "m",
    ),
  );
});

const BASE_ENV = { AGENT_WHISKER_RERANK: "off" };

/** An ISO time on a fixed day, minute minutes after 09:00 UTC. */
const time = (minute: number): string => new Date(Date.UTC(2026, 2, 3, 9, minute)).toISOString();

/** A CLI on a new temporary home with notes ingested and indexed, the stage off, and that home's session roots. */
async function cliWorld(t: TestContext, noteTexts: Readonly<Record<string, string>>) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir, env: BASE_ENV });
  const keyStore = memoryKeyStore();
  const run = (argv: readonly string[]): Promise<CliResult> => cli(host, argv, { keyStore });
  await initWithNotes(run, homeDir, noteTexts);
  return { root, hosts, homeDir, host, run, roots: sessionRoots({}, homeDir), work: dirAt(root, "work") };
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

/** A Windows path, written as a person types it; JSON tool arguments hold it with every backslash doubled. */
const WINDOWS_VECTORS = "C:\\repo\\packages\\core\\src\\vectors.ts";

/** A session whose only mention of a file is path, the file_path of a tool call's structured arguments. */
function toolOnly(roots: SessionRoots, cwd: string, id: string, title: string, path: string, minute: number): void {
  writeClaude(roots, {
    id,
    cwd,
    steps: [
      { time: time(minute), say: "user", text: title },
      { time: time(minute + 1), tool: "Edit", input: { file_path: path, old_string: "a", new_string: "b" } },
      { time: time(minute + 2), say: "assistant", text: "Done." },
    ],
  });
}

/**
 * Sessions naming C:\repo\packages\core\src\vectors.ts only in tool arguments, plainly and inside a JSON string an
 * argument holds (quotes escaped, backslashes doubled twice), two whose tool arguments only come near it (.bak and
 * my-vectors.ts), and one whose text holds the drive path inside another path.
 */
function windowsSessions(roots: SessionRoots, cwd: string): void {
  toolOnly(roots, cwd, "win-target", "Tidy the Windows module.", WINDOWS_VECTORS, 0);
  writeClaude(roots, {
    id: "win-nested",
    cwd,
    steps: [
      { time: time(3), say: "user", text: "Apply the queued patch." },
      { time: time(4), tool: "mcp__patch__apply", input: { request: JSON.stringify({ file_path: WINDOWS_VECTORS }) } },
      { time: time(5), say: "assistant", text: "Applied." },
    ],
  });
  toolOnly(roots, cwd, "win-bak", "Keep a backup.", `${WINDOWS_VECTORS}.bak`, 6);
  toolOnly(roots, cwd, "win-prefix", "Tidy the other module.", "C:\\repo\\packages\\core\\src\\my-vectors.ts", 9);
  writeClaude(roots, {
    id: "win-inside",
    cwd,
    steps: [
      { time: time(12), say: "user", text: "Mirror /other/C:/repo/packages/core/src/vectors.ts here." },
      { time: time(13), say: "assistant", text: "Mirrored." },
    ],
  });
}

test("sessions search --file lists and searches the sessions that name the file", async (t) => {
  const w = await cliWorld(t, { kumquat: "# Kumquat\n\nA note.\n" });
  fileSessions(w.roots, w.work);
  assertExit(await w.run(["sessions", "sync"]), 0, "sessions sync");

  const listed = await w.run(["sessions", "search", "--file", "src/vectors.ts", "--json"]);
  assertExit(listed, 0, "sessions search --file");
  const sessions = (jsonOf(listed) as { sessions: { title: string }[] }).sessions.map((s) => s.title).sort();
  assert.deepEqual(sessions, TOUCHED);

  const searched = await w.run(["sessions", "search", "quince", "--file", "src/vectors.ts", "--limit", "20", "--json"]);
  assertExit(searched, 0, "sessions search quince --file");
  const hits = (jsonOf(searched) as { hits: { title: string }[] }).hits.map((hit) => hit.title);
  assert.deepEqual([...new Set(hits)].sort(), TOUCHED);

  const text = await w.run(["sessions", "search", "--file", "src/vectors.ts"]);
  assertExit(text, 0, "sessions search --file as text");
  assert.doesNotMatch(text.stdout, /my-vectors/);
  const usage = await w.run(["sessions", "search", "--file"]);
  assertExit(usage, 2, "--file without a path");
  assert.match(usage.stderr, /sessions search \[<query>…\].*\[--file <path>\]/);
  w.hosts.assertAll();
});

test("--file finds a Windows path that only JSON tool arguments name, its backslashes doubled", async (t) => {
  const w = await cliWorld(t, { kumquat: "# Kumquat\n\nA note.\n" });
  windowsSessions(w.roots, w.work);
  assertExit(await w.run(["sessions", "sync"]), 0, "sessions sync");
  // A read shows the call's arguments as their characters; what is kept, and what --file searches, is their JSON.
  const kept = new DatabaseSync(join(w.homeDir, ".agent-whisker", "truth", "sessions.db"), { readOnly: true });
  try {
    const calls = kept.prepare("SELECT text FROM entries WHERE role = 'tool'").all();
    assert.ok(
      calls.some((call) => String(call.text).includes(JSON.stringify(WINDOWS_VECTORS))),
      `the kept tool call holds the path with doubled backslashes: ${JSON.stringify(calls)}`,
    );
  } finally {
    kept.close();
  }
  const titles = async (file: string) => {
    const listed = await w.run(["sessions", "search", "--file", file, "--json"]);
    assertExit(listed, 0, `sessions search --file ${file}`);
    return (jsonOf(listed) as { sessions: { title: string }[] }).sessions.map((s) => s.title).sort();
  };
  const both = ["Apply the queued patch.", "Tidy the Windows module."];
  assert.deepEqual(await titles(WINDOWS_VECTORS), both, "the drive path, named only where it is written whole");
  assert.deepEqual(await titles("C:/repo/packages/core/src/vectors.ts"), both, "the drive path with slashes");
  const relative = [...both, "Mirror /other/C:/repo/packages/core/src/vectors.ts here."].sort();
  assert.deepEqual(await titles("packages/core/src/vectors.ts"), relative, "the relative path, at a / boundary");
  assert.deepEqual(await titles("packages\\core\\src\\vectors.ts"), relative, "the relative path with backslashes");
  assert.deepEqual(await titles(`${WINDOWS_VECTORS}.bak`), ["Keep a backup."]);
  assert.deepEqual(await titles("src/my-vectors.ts"), ["Tidy the other module."]);
  w.hosts.assertAll();
});
