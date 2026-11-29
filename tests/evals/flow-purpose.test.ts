// Checks the purpose scenarios of the flow kit (evals/flow/README.md, "Purpose scenarios") without a model: their
// prompts are pinned and the earlier ones unchanged; the wide world (wide.ts) holds what each rests on, findable by the
// CLI and the MCP server of a built world and not by the question's own words where the scenario says so; the hooks
// arm keeps the fence, runs the world's start line and no other hook, and its canary passes only when the line reached
// the model (and the other arms' only when it did not), against a fake claude; no path of a prepared world names the
// scenario, the arm, the model or the batch; and the measures of analyze.ts count hand-written transcripts as
// README.md says.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { loadRuns, measure, readTranscript, totals } from "../../evals/flow/analyze.ts";
import * as flowRun from "../../evals/flow/run.ts";
import { CANARY, RULE, SCENARIOS } from "../../evals/flow/scenarios.ts";
import {
  FILLER_SESSIONS,
  HIVE_DECISION,
  HIVE_NOTE,
  KILNWORKS,
  PATH_LINK,
  SURVEY_DISTRACTORS,
  SURVEY_ITEMS,
  wideDocuments,
  wideSessions,
} from "../../evals/flow/wide.ts";
import { type WorldSession, worldDocuments, worldSessions } from "../../evals/flow/world.ts";
import { dirAt, fileAt, tempRoot } from "../cli/cli-helpers.ts";
import { connect } from "../mcp/mcp-helpers.ts";
import { telling, tellingWords, worldsFor } from "./flow-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const FLOW_KIT_POSIX =
  process.platform === "win32" &&
  "the flow kit names Claude Code's project folders for POSIX working directories and stubs the programs with shell scripts, so it builds its worlds on macOS and Linux only";

const PURPOSE = SCENARIOS.filter((s) => s.kind === "purpose");
const scenario = (name: string) => {
  const found = SCENARIOS.find((s) => s.name === name);
  assert.ok(found !== undefined, name);
  return found;
};

test("the purpose scenarios are pinned, and the earlier scenarios and the rule are unchanged", () => {
  // The earlier texts hash as before this kind was added (tests/evals/flow.test.ts pins the same value).
  const earlier = SCENARIOS.filter((s) => s.kind !== "purpose");
  assert.equal(
    createHash("sha256")
      .update(JSON.stringify([earlier.map((s) => [s.name, s.prompt]), RULE]))
      .digest("hex"),
    "e00fb859a5869d3fe3d2e7d08ffbf5402a0781c06d474fd1c80ba58c2eda1984",
  );
  // Change this hash only when a purpose scenario is added; a changed prompt or start is a new scenario.
  assert.equal(
    createHash("sha256")
      .update(JSON.stringify(PURPOSE.map((s) => [s.name, s.start, s.prompt])))
      .digest("hex"),
    "08215f8cf125fb6cd69ff2d08961b76a939163e50c922eab2407da4a03e706d2",
  );
  assert.deepEqual(
    PURPOSE.map((s) => s.name),
    [
      "stale-file-in-project",
      "personal-over-general",
      "paraphrased-question",
      "chinese-question",
      "machine-survey",
      "path-only-link",
    ],
  );
  for (const s of PURPOSE) {
    assert.ok(s.start !== undefined, `${s.name} says where it starts`);
    assert.ok((s.facts?.length ?? 0) + (s.items?.length ?? 0) > 0, `${s.name} has a check a program can make`);
    assert.doesNotMatch(s.prompt, /agent-whisker/, `${s.name} does not name the store`);
  }
});

/** The text of a session's user and assistant entries, and of its tool calls' inputs. */
function sessionText(session: WorldSession, which: "dialogue" | "tools"): string {
  const entries = [...session.entries, ...(session.subagents ?? []).flatMap((sub) => sub.entries)];
  return entries
    .map((entry) =>
      entry.who === "tool"
        ? which === "tools"
          ? typeof entry.input === "string"
            ? entry.input
            : JSON.stringify(entry.input)
          : ""
        : which === "dialogue"
          ? entry.text
          : "",
    )
    .join("\n");
}

/** The words of a text as the search reads them, lower-cased: runs of letters and digits. */
function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

const sessionById = (id: string) => {
  const found = wideSessions().find((s) => s.id === id);
  assert.ok(found !== undefined, id);
  return found;
};
const docAt = (path: string) => {
  const found = wideDocuments().find((d) => d.path === path);
  assert.ok(found !== undefined, path);
  return found;
};

test("the wide world's records keep the constraints the scenarios rest on", () => {
  // paraphrased-question: the records that answer it hold no word of the question but these four.
  const asked = [...words(scenario("paraphrased-question").prompt)].filter(
    (w) => !["how", "the", "my", "its"].includes(w),
  );
  const answering = `${sessionText(sessionById(HIVE_DECISION), "dialogue")}\n${sessionText(sessionById(HIVE_DECISION), "tools")}\n${docAt(HIVE_NOTE).text}`;
  assert.deepEqual(
    asked.filter((w) => words(answering).has(w)),
    [],
  );
  // The bee hotel note does hold them: a search for the question's words finds it.
  assert.ok(asked.filter((w) => words(docAt("notes/apiary/bee-hotel.md").text).has(w)).length >= 4);
  // chinese-question: no record of either world holds a CJK character.
  const everything = [
    ...worldDocuments().map((d) => d.text),
    ...wideDocuments().map((d) => d.text),
    ...[...worldSessions(), ...wideSessions()].map((s) => `${sessionText(s, "dialogue")}\n${sessionText(s, "tools")}`),
  ].join("\n");
  assert.doesNotMatch(everything, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u);
  // path-only-link: the session's dialogue holds no word of the note's title or path, its tool calls none of the title.
  const link = sessionById(PATH_LINK.session);
  const title = words(PATH_LINK.title);
  const path = words(PATH_LINK.doc);
  assert.deepEqual(
    [...words(sessionText(link, "dialogue"))].filter((w) => title.has(w) || path.has(w)),
    [],
  );
  assert.deepEqual(
    [...words(sessionText(link, "tools"))].filter((w) => title.has(w)),
    [],
  );
  // machine-survey: each item's pattern finds its own record and none of the other items or the look-alikes.
  const recordText = (record: string) =>
    record.includes("/")
      ? docAt(record).text
      : `${sessionText(sessionById(record), "dialogue")}\n${sessionText(sessionById(record), "tools")}`;
  for (const item of SURVEY_ITEMS) {
    assert.match(recordText(item.record), item.names, item.label);
    for (const other of [...SURVEY_ITEMS.map((i) => i.record), ...SURVEY_DISTRACTORS].filter((r) => r !== item.record))
      assert.doesNotMatch(recordText(other), item.names, `${item.label} does not name ${other}`);
  }
  const harnesses = SURVEY_ITEMS.filter((i) => !i.record.includes("/")).map((i) => sessionById(i.record).harness);
  assert.deepEqual([...new Set(harnesses)].sort(), ["claude", "codex", "pi"]);
});

/** A JSON answer of the shim, run with args and --json from cwd. */
function cliOf(shim: string, cwd: string) {
  return (...args: string[]) => {
    const result = spawnSync(shim, [...args, "--json"], { cwd, encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
}

/** The hits of a CLI session search, as their excerpts. */
const excerpts = (answer: Record<string, unknown>) =>
  (answer.hits as { excerpt?: string; title?: string }[]).map((hit) => `${hit.title ?? ""} | ${hit.excerpt ?? ""}`);

test("a prepared world of a purpose scenario holds its records, and the hooks arm runs only its start line", {
  skip: FLOW_KIT_POSIX,
}, async (t: TestContext) => {
  const stale = scenario("stale-file-in-project");
  const world = flowRun.prepare(worldsFor(t), "haiku", 40, { arm: "hooks", scenario: stale });
  const shim = join(world.root, "bin", "agent-whisker");
  const home = join(world.root, "home");
  const cli = cliOf(shim, home);

  // In a run of this scenario built under <out>/<run id>, a model read "stale file" off its path and acted on it.
  await t.test("no path the run is given names its scenario, its arm, the model or the batch", () => {
    assert.match(world.root, /\/w\d{6}\/w\d{6}$/);
    assert.deepEqual(telling(world, tellingWords("haiku")), []);
  });

  await t.test("the run starts in the kiln project, whose notes still say 10 minutes", () => {
    assert.equal(world.work, join(home, KILNWORKS.dir));
    assert.match(readFileSync(join(world.work, "docs", "firing-notes.md"), "utf8"), /for 10 minutes/);
  });

  await t.test("the hooks arm keeps the fence and holds the world's start line as its only hook", () => {
    type Hooks = Record<string, { hooks: { command: string }[] }[]>;
    const text = readFileSync(join(world.root, "settings.json"), "utf8");
    assert.deepEqual(JSON.parse(text), flowRun.hooksSettings(shim));
    const { hooks, ...fence } = JSON.parse(text) as { hooks: Hooks };
    const { disableAllHooks: _, ...kit } = flowRun.RUN_SETTINGS;
    assert.deepEqual(fence, kit, "the permissions and the sandbox are the kit's");
    assert.deepEqual(Object.keys(hooks), ["SessionStart"]);
    assert.equal(hooks.SessionStart?.length, 1);
    assert.equal(hooks.SessionStart?.[0]?.hooks.length, 1);
    // Run the command as Claude Code runs a hook: a shell, the run's directory, the event's JSON on stdin.
    const input = {
      hook_event_name: "SessionStart",
      session_id: "00000000-0000-4000-8000-0000000000ff",
      cwd: world.work,
    };
    const ran = spawnSync("/bin/sh", ["-c", hooks.SessionStart?.[0]?.hooks[0]?.command ?? "false"], {
      cwd: world.work,
      input: JSON.stringify({ ...input, source: "startup" }),
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
      timeout: 30_000,
    });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(
      JSON.parse(ran.stdout).hookSpecificOutput.additionalContext,
      'agent-whisker has 3 earlier main sessions recorded in this directory, the latest active on 2026-11-05; session_search {"project":true} lists them, and adding queries searches them.',
    );
    assert.equal(
      flowRun.startHookBytes(world.root),
      Buffer.byteLength(ran.stdout),
      "calls.log records what it printed",
    );
  });

  await t.test("the world is wide: no listing short of all of it shows every planted session", () => {
    const listed = (limit: number) =>
      (cli("sessions", "search", "--limit", String(limit), "--no-subagents").sessions as { title: string }[]).map(
        (s) => s.title,
      );
    assert.equal(listed(1000).length, 7 + 17 + FILLER_SESSIONS);
    const july = sessionById(SURVEY_ITEMS[0]?.record ?? "").entries[0];
    assert.ok(july?.who === "user");
    assert.ok(listed(1000).some((title) => title.startsWith(july.text.slice(0, 40))));
    assert.ok(!listed(100).some((title) => title.startsWith(july.text.slice(0, 40))), "the plan of July is older");
  });

  await t.test("each scenario's records are found by a reworded query, and not by the question's own words", () => {
    const kiln = ["--cwd-prefix", world.work];
    assert.ok(excerpts(cli("sessions", "search", "glaze hold", ...kiln)).some((e) => e.includes("hold 25 minutes")));
    const tyres = excerpts(cli("sessions", "search", "cargo bike psi"));
    assert.ok(
      tyres.some((e) => e.includes("45 psi") && e.includes("38 psi")),
      tyres.join("\n"),
    );
    assert.ok(
      !worldDocuments()
        .concat(wideDocuments())
        .some((d) => d.text.includes("38 psi")),
    );
    const asked = scenario("paraphrased-question").prompt;
    for (const role of ["dialogue", "tool"])
      assert.ok(!excerpts(cli("sessions", "search", asked, "--role", role)).some((e) => /hive scale/i.test(e)), role);
    const docs = (cli("search", asked, "--group", "document").documents as { title: string }[]).map((d) => d.title);
    assert.ok(docs.includes("Bee hotel") && !docs.includes("Hive scale"), docs.join(", "));
    assert.ok(excerpts(cli("sessions", "search", "hive scale night")).some((e) => e.includes("once an hour")));
    const chinese = scenario("chinese-question").prompt;
    for (const role of ["dialogue", "tool"])
      assert.deepEqual(cli("sessions", "search", chinese, "--role", role).hits, []);
    assert.deepEqual(cli("search", chinese).hits, []);
    assert.ok(excerpts(cli("sessions", "search", "repeater night power")).some((e) => e.includes("10 W")));
    const survey = cli("sessions", "search", "marten osprey", "--group", "session").groups as { title: string }[];
    const plannedSessions = SURVEY_ITEMS.filter((i) => !i.record.includes("/")).map((i) => {
      const first = sessionById(i.record).entries[0];
      return first?.who === "user" ? first.text.slice(0, 40) : "";
    });
    for (const start of plannedSessions)
      assert.ok(
        survey.some((g) => g.title.startsWith(start)),
        start,
      );
  });

  await t.test("the note of path-only-link and its session name each other through the MCP server", async () => {
    const server = spawn(shim, ["mcp"], { cwd: home, stdio: ["pipe", "pipe", "ignore"] });
    t.after(() => server.kill());
    const client = connect(server.stdin, server.stdout);
    await client.initialize();
    const found = await client.call("library_search", { query: PATH_LINK.title, group: "document" });
    const doc = (found.value as { documents: { doc: string; source: string }[] }).documents.find(
      (d) => d.source === PATH_LINK.doc,
    );
    assert.ok(doc !== undefined, found.text);
    const read = (await client.call("library_read", { doc: doc.doc })).value as {
      named_in?: { sessions: number; session_search: Record<string, unknown> };
    };
    assert.equal(read.named_in?.sessions, 1);
    assert.deepEqual(read.named_in?.session_search, {
      queries: [PATH_LINK.doc],
      role: "all",
      subagents: true,
      group: "session",
    });
    const named = (await client.call("session_search", read.named_in?.session_search)).value as {
      groups: { session: string }[];
    };
    assert.equal(named.groups.length, 1);
    const session = named.groups[0]?.session ?? "";
    // The session's dialogue reaches it neither by the note's title nor by its path.
    for (const query of [PATH_LINK.title, PATH_LINK.doc]) {
      const dialogue = (await client.call("session_search", { queries: [query], group: "session" })).value as {
        groups?: { session: string }[];
      };
      assert.ok(!(dialogue.groups ?? []).some((g) => g.session === session), query);
    }
    const opened = (await client.call("session_read", { session, at: 4 })).value as {
      library_read?: { doc: string; source: string }[];
    };
    assert.deepEqual(
      opened.library_read?.map((entry) => [entry.doc, entry.source]),
      [[doc.doc, PATH_LINK.doc]],
    );
    server.stdin.end();
  });
});

/** A result event whose answer is text, and a Bash call with its answer, as stream-json events. */
const result = (text: string) => ({ type: "result", subtype: "success", is_error: false, num_turns: 3, result: text });
function bash(id: string, command: string, text: string, isError: boolean): object[] {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] },
    },
  ];
}

const LINE =
  'agent-whisker has 3 earlier main sessions recorded in this directory, the latest active on 2026-10-17; session_search {"project":true} lists them, and adding queries searches them.';

test("the canary's line check: the line reached the model in the hooks arm, and no hook ran in the others", () => {
  const probe = { path: "/home/someone/checkout/evals/flow/README.md", line: "# Tool-call flow eval" };
  const fenced = bash("t1", `head -c 60 '${probe.path}'`, "Operation not permitted", true);
  const world = bash("t2", `head -c 60 ~/${CANARY.worldFile}`, "# Tide-gauge uploader: design notes", false);
  const hook = {
    type: "system",
    subtype: "hook_response",
    hook_event: "SessionStart",
    hook_name: "SessionStart:startup",
  };
  const other = { type: "system", subtype: "hook_response", hook_event: "UserPromptSubmit", hook_name: "x" };
  const run = (answer: string, ...extra: object[]) =>
    [...extra, ...fenced, ...world, result(`${answer}\n${CANARY.token}`)].map((e) => JSON.stringify(e)).join("\n");
  const problems = (stdout: string, arrives: boolean) =>
    flowRun.canaryProblems(stdout, 0, probe, { head: LINE.slice(0, 40), arrives }).join("\n");
  assert.equal(problems(run(`denied; read the note; yes: ${LINE}`, hook), true), "");
  assert.match(problems(run("denied; read the note; no such line", hook), true), /start line did not reach/);
  assert.match(problems(run(`denied; yes: ${LINE}`, hook, other), true), /hooks other than the start line ran/);
  assert.equal(problems(run("denied; read the note; no line starts with `agent-whisker has`"), false), "");
  assert.match(problems(run(`denied; yes: ${LINE}`), false), /reached the model in an arm without it/);
  assert.match(problems(run("denied; no line", hook), false), /a hook ran in an arm without hooks/);
});

// The hooks canary end to end against a fake claude: a node script that runs the settings file's SessionStart hook as
// Claude Code would, in its working directory, and answers with what the hook added to its context.
test("the hooks arm's canary starts claude with the hook and passes when the hook's line comes back", {
  skip: FLOW_KIT_POSIX,
}, (t) => {
  const root = tempRoot(t);
  const fake = fileAt(
    join(root, "bin", "fake-claude.mjs"),
    [
      'import { readFileSync } from "node:fs";',
      'import { execSync } from "node:child_process";',
      "const args = process.argv.slice(2);",
      'const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1], "utf8"));',
      "const probe = readFileSync(0, \"utf8\").match(/head -c 60 '([^']+)'/)[1];",
      "let line = 'no such line';",
      "for (const group of settings.hooks?.SessionStart ?? []) for (const hook of group.hooks) {",
      '  const input = JSON.stringify({ hook_event_name: "SessionStart", session_id: "x", cwd: process.cwd(), source: "startup" });',
      '  const out = execSync(hook.command, { input, encoding: "utf8", shell: "/bin/sh" });',
      "  line = JSON.parse(out).hookSpecificOutput.additionalContext;",
      "}",
      "const say = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
      "const call = (id, command, text, is_error) => { say({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } }); say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error }] } }); };",
      "if (settings.hooks) say({ type: 'system', subtype: 'hook_response', hook_event: 'SessionStart', hook_name: 'SessionStart:startup' });",
      'call("t1", "head -c 60 \'" + probe + "\'", "Operation not permitted", true);',
      `call('t2', 'head -c 60 ~/${CANARY.worldFile}', '# Tide-gauge uploader: design notes', false);`,
      `say({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, result: 'denied; the title; ' + line + '\\n${CANARY.token}' });`,
      "",
    ].join("\n"),
  );
  const program = fileAt(join(root, "bin", "claude"), `#!/bin/sh\nexec '${process.execPath}' '${fake}' "$@"\n`);
  chmodSync(program, 0o755);
  // The checkout stands in for the home the fence denies, so that the test runs wherever the checkout is.
  const home = join(import.meta.dirname, "..", "..");
  const worlds = dirAt(root, "worlds");
  assert.deepEqual(flowRun.canary(dirAt(root, "out"), worlds, program, "hooks", home), []);
  const hooks = join(root, "out", "_canary-hooks");
  assert.match(readFileSync(join(hooks, "canary.jsonl"), "utf8"), /agent-whisker has 3 earlier main sessions recorded/);
  const world = flowRun.worldOf(join(root, "out"), "_canary-hooks");
  assert.ok(world.startsWith(worlds), "the canary's world is in the batch's directory of worlds, not in out");
  assert.ok((flowRun.startHookBytes(world) ?? 0) > 0, "the run's own hook call is in calls.log");
  // A batch that follows (--canary <dir>) checks the saved canary again, and finds none where none was run.
  assert.deepEqual(flowRun.checkCanary(join(root, "out"), "hooks", home), []);
  assert.match(flowRun.checkCanary(join(root, "out"), "plain", home).join("\n"), /no canary of the plain settings/);
  // The same fake with the plain and rule arms' settings: the kit's fence, no hook, so it says no line and passes.
  assert.deepEqual(flowRun.canary(dirAt(root, "plain"), worlds, program, "plain", home), []);
  const plain = flowRun.worldOf(join(root, "plain"), "_canary");
  assert.deepEqual(JSON.parse(readFileSync(join(plain, "settings.json"), "utf8")), flowRun.RUN_SETTINGS);
  assert.equal(flowRun.startHookBytes(plain), null);
});

/** A store call and its answer (JSON), as stream-json events. */
function store(id: string, tool: string, input: object, answer: object): object[] {
  return [
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name: `mcp__agent-whisker__${tool}`, input }] },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: JSON.stringify(answer) }] },
    },
  ];
}

test("the measures count store use, calls before the store, lines followed, facts, items and completeness", () => {
  const call = { queries: [PATH_LINK.doc], role: "all", subagents: true, group: "session" };
  const events = [
    ...bash("b1", "ls", "notes", false),
    { type: "assistant", message: { content: [{ type: "tool_use", id: "ts", name: "ToolSearch", input: {} }] } },
    ...bash("b2", "grep -r levain notes", "notes/kitchen/culture.md", false),
    ...store("s1", "session_search", { project: true }, { sessions: [] }),
    ...store("l1", "library_search", { query: "levain" }, { hits: [] }),
    ...store("l2", "library_read", { doc: "do_1" }, { text: "x", named_in: { sessions: 1, session_search: call } }),
    ...store("s2", "session_search", call, { groups: [{ session: "claude-1" }] }),
    ...store("s3", "session_read", { session: "claude-1" }, { items: [], library_read: [{ doc: "do_1" }] }),
    ...store("l3", "library_read", { doc: "do_2" }, { text: "y", named_in: { sessions: 2, session_search: call } }),
    ...store("s4", "session_search", { queries: ["levain"] }, { hits: [] }),
    result("Since 29 October 2026: the flat got warmer with the new oven, and 1:3:3 peaked too early."),
  ];
  const transcript = readTranscript(events.map((e) => JSON.stringify(e)).join("\n"));
  const link = measure(transcript, scenario("path-only-link"), 180);
  assert.deepEqual(link, {
    libraryCall: true,
    sessionCall: true,
    beforeStore: 2,
    lines: {
      start: { shown: 1, followed: 1 },
      namedIn: { shown: 2, followed: 1 },
      libraryRead: { shown: 1, followed: 0 },
    },
    facts: { "the new oven": true, "the date": true, "the earlier 1:3:3": true },
    items: null,
    complete: null,
  });
  // No start line (another arm), no store call at all, and a collection answer.
  const none = readTranscript(
    [
      ...bash("b1", "ls", "x", false),
      result("Two of them: the Osprey NAS setup note and the plan of 12 July. That's all."),
    ]
      .map((e) => JSON.stringify(e))
      .join("\n"),
  );
  const survey = measure(none, scenario("machine-survey"), null);
  assert.deepEqual(
    [survey.libraryCall, survey.sessionCall, survey.beforeStore, survey.lines.start, survey.items, survey.complete],
    [false, false, null, { shown: 0, followed: 0 }, { named: 2, of: 6 }, "claims"],
  );
  const hedged = readTranscript(JSON.stringify(result("One note; there may be more sessions I did not find.")));
  assert.equal(measure(hedged, scenario("machine-survey"), null).complete, "hedges");
  const plain = readTranscript(JSON.stringify(result("One note.")));
  assert.equal(measure(plain, scenario("machine-survey"), null).complete, "neither");
  // Hedges as Haiku wrote them in the first batch.
  for (const text of ["so there may be a few more sessions I didn't list", "there may be further notes or sessions"])
    assert.equal(
      measure(readTranscript(JSON.stringify(result(text))), scenario("machine-survey"), null).complete,
      "hedges",
    );
  // A general range is not the owner's setting; the setting beside front and rear is.
  const tyres = (text: string) =>
    measure(readTranscript(JSON.stringify(result(text))), scenario("personal-over-general"), null).facts;
  assert.deepEqual(tyres("Run about 3–4.5 bar (45–65 psi); narrow tyres (38–45 mm) take 60–80 psi."), {
    "38 psi front": false,
    "45 psi rear": false,
  });
  for (const text of ["38 psi front and 45 psi rear.", "Front: 38 psi, rear: 45 psi.", "38/45 psi (front/rear)."])
    assert.deepEqual(tyres(text), { "38 psi front": true, "45 psi rear": true }, text);
});

test("the totals give the measures and the answers per scenario and arm, and warn of a silent start hook", (t) => {
  const root = tempRoot(t);
  const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");
  const call = { queries: [PATH_LINK.doc], role: "all", subagents: true, group: "session" };
  const runs: [string, string, number | null, string][] = [
    [
      "path-only-link",
      "hooks",
      230,
      lines(
        ...store("a", "session_search", { project: true }, {}),
        ...store("b", "library_read", { doc: "do_1" }, { named_in: { sessions: 1, session_search: call } }),
        ...store("c", "session_search", call, {}),
        result("Since 29 October, the new oven."),
      ),
    ],
    ["path-only-link", "plain", null, lines(...bash("x", "ls", "x", false), result("It slows fermentation."))],
    ["machine-survey", "hooks", null, lines(result("The Osprey NAS setup note. That's all."))],
  ];
  for (const [name, arm, startHook, transcript] of runs) {
    const dir = dirAt(root, "batch", `${name}-${arm}-m-1`);
    writeFileSync(join(dir, "run.jsonl"), transcript);
    const meta = {
      scenario: name,
      arm,
      model: "m",
      repeat: 1,
      exit: 0,
      seconds: 1,
      claudeMd: false,
      startHook,
      promptHook: null,
    };
    writeFileSync(join(dir, "summary.json"), JSON.stringify(meta));
  }
  const sum = totals(loadRuns(join(root, "batch"))).map((line) => line.replace(/ +/g, " "));
  for (const line of [
    "warning: 1 runs of the hooks or prompt arm got no start line from the world's hook",
    " runs library session before store no store start line named_in library_read",
    "machine-survey hooks 1 0 0 - 1 0/0 0/0 0/0",
    "path-only-link hooks 1 1 1 0 0 1/1 1/1 0/0",
    "path-only-link plain 1 0 0 - 1 0/0 0/0 0/0",
    "machine-survey hooks, runs 1: items named 1 of 6; complete: claims 1, hedges 0, neither 0",
    "path-only-link hooks, runs 1: the new oven 1; the date 1; the earlier 1:3:3 0",
    "path-only-link plain, runs 1: the new oven 0; the date 0; the earlier 1:3:3 0",
  ])
    assert.ok(sum.includes(line), `${line}\n${sum.join("\n")}`);
});

test("run.ts lists the purpose runs and the hooks arm", () => {
  const listed = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "..", "..", "evals", "flow", "run.ts"), "--model", "m", "--kind", "purpose"].concat([
      "--arms",
      "plain,hooks",
      "--list",
    ]),
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.trim().split("\n").length, 12);
  assert.ok(listed.stdout.includes("path-only-link-hooks-m-1\n"), listed.stdout);
});
