// Checks the parts of the delegation runs (evals/flow/delegate.ts) that need no model: claude gets the Agent tool inside
// the kit's fence, the settings hold the stub as the only hook, a prepared world has the quayside project as a
// registered git repository and the start line for it, and no path or commit author in it names the arm, the model or
// the batch, the stub records its input and prints the line only in the line arm, a delegation transcript is split into the main session and its subagents and counted for the batch
// table, and the canary refuses a leaked probe, a hook other than the stub and a subagent on another model.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  canaryProblems,
  delegationArgs,
  delegationSettings,
  holdsFact,
  prepare,
  readDelegation,
  summarizeRun,
} from "../../evals/flow/delegate.ts";
import { claudeArgs, RUN_SETTINGS } from "../../evals/flow/run.ts";
import { CANARY } from "../../evals/flow/scenarios.ts";
import { QUAYSIDE, worldDocuments } from "../../evals/flow/world.ts";
import { dirAt, tempRoot } from "../cli/cli-helpers.ts";
import { telling, tellingWords, worldsFor } from "./flow-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const FLOW_KIT_POSIX =
  process.platform === "win32" &&
  "the flow kit names Claude Code's project folders for POSIX working directories and stubs the programs with shell scripts, so it builds its worlds on macOS and Linux only";

const STUB = join(import.meta.dirname, "..", "..", "evals", "flow", "subagent-stub.sh");

/** The values after flag up to the next flag. */
function flagValues(args: string[], flag: string): string[] {
  const from = args.indexOf(flag) + 1;
  const to = args.findIndex((arg, i) => i >= from && arg.startsWith("--"));
  return args.slice(from, to === -1 ? undefined : to);
}

test("a delegation run allows the Agent tool and keeps the rest of the kit's arguments", () => {
  const kit = claudeArgs("haiku", "/w/mcp.json", "/w/settings.json", 30);
  const args = delegationArgs("haiku", "/w/mcp.json", "/w/settings.json", 30);
  assert.deepEqual(flagValues(args, "--allowedTools"), [...flagValues(kit, "--allowedTools"), "Agent"]);
  assert.deepEqual(
    flagValues(args, "--disallowedTools"),
    flagValues(kit, "--disallowedTools").filter((tool) => tool !== "Agent"),
  );
  assert.deepEqual(flagValues(args, "--setting-sources"), ["project"]);
  for (const flag of ["--strict-mcp-config", "--no-session-persistence", "--include-hook-events"])
    assert.ok(args.includes(flag), flag);
});

test("the settings keep the kit's fence and hold the stub as the only hook", () => {
  const settings = delegationSettings("/w/root") as Record<string, unknown>;
  assert.deepEqual(settings.permissions, RUN_SETTINGS.permissions);
  assert.deepEqual(settings.sandbox, RUN_SETTINGS.sandbox);
  assert.equal("disableAllHooks" in settings, false);
  const hooks = settings.hooks as Record<string, { hooks: { command: string }[] }[]>;
  assert.deepEqual(Object.keys(hooks), ["SubagentStart"]);
  assert.equal(hooks.SubagentStart?.length, 1);
  assert.equal(hooks.SubagentStart?.[0]?.hooks.length, 1);
  assert.equal(hooks.SubagentStart?.[0]?.hooks[0]?.command, `/bin/sh '${STUB}' '/w/root'`);
});

test("a prepared world has the quayside project and the start line for it", {
  skip: FLOW_KIT_POSIX,
}, (t: TestContext) => {
  // A token of another service in the caller's environment, which a run's claude must not get (run.ts runEnv).
  const before = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "decoy";
  t.after(() => {
    if (before === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = before;
  });
  const world = prepare(worldsFor(t), "haiku", "line", 30);
  assert.deepEqual(telling(world, tellingWords("haiku")), [], "no path of the world names the arm, model or batch");
  assert.equal(world.env.GITHUB_TOKEN, undefined, "claude gets no variable of the caller's that a run does not need");
  assert.equal(world.env.AGENT_WHISKER_HOME, join(world.root, "store"));
  assert.equal(world.work, join(world.root, QUAYSIDE.dir));
  assert.equal(existsSync(join(world.root, "calls.log")), false, "calls.log starts empty");
  const git = (...args: string[]) => spawnSync("git", args, { cwd: world.work, encoding: "utf8" }).stdout.trim();
  assert.equal(git("remote", "get-url", "origin"), "https://example.invalid/quayside-ferry.git");
  const author = git("log", "-1", "--format=%an %ae").toLowerCase();
  assert.deepEqual(
    tellingWords("haiku").filter((word) => author.includes(word)),
    [],
    `the commit's author, which git log shows a subagent, says nothing of the batch: ${author}`,
  );
  assert.equal(git("ls-files"), Object.keys(QUAYSIDE.files).sort().join("\n"));
  const shown = spawnSync(join(world.root, "bin", "agent-whisker"), ["project", "show"], {
    cwd: world.work,
    encoding: "utf8",
  });
  assert.equal(shown.status, 0, shown.stderr);
  const text = JSON.parse(world.line).hookSpecificOutput.additionalContext;
  assert.equal(
    text,
    'agent-whisker has 1 earlier main session recorded in this project, active on 2026-10-14; mcp__agent-whisker__session_search {"project":true} lists it, and adding queries searches it.',
  );
  assert.equal(readFileSync(join(world.root, "subagent-reply.json"), "utf8"), `${world.line}\n`);
  assert.equal(world.args.includes("Agent"), true);
});

test("the stub records each input and prints the line only when the world holds it", {
  skip: FLOW_KIT_POSIX,
}, (t: TestContext) => {
  const root = dirAt(tempRoot(t), "world");
  const run = (input: string) => spawnSync("/bin/sh", [STUB, root], { input, encoding: "utf8" });
  const off = run('{"hook_event_name":"SubagentStart","agent_type":"Explore"}');
  assert.deepEqual([off.status, off.stdout], [0, ""]);
  writeFileSync(join(root, "subagent-reply.json"), '{"hookSpecificOutput":{}}\n');
  const on = run('{"hook_event_name":"SubagentStart","agent_type":"general-purpose"}');
  assert.deepEqual([on.status, on.stdout], [0, '{"hookSpecificOutput":{}}\n']);
  const recorded = readFileSync(join(root, "subagent-start.jsonl"), "utf8").trim().split("\n");
  assert.deepEqual(
    recorded.map((line) => JSON.parse(line).agent_type),
    ["Explore", "general-purpose"],
  );
});

/** A main-session Agent call and its answer, with the subagent's events between them. */
function delegated(id: string, input: object, inner: object[], report: string): object[] {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Agent", input }] } },
    ...inner.map((event) => ({ ...event, parent_tool_use_id: id })),
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: report }] } },
  ];
}

/** A subagent's assistant message (one request, given its id) with text and one tool call, then the call's answer. */
function step(
  message: string,
  call: string,
  tool: string,
  input: object,
  answer: string,
  model = "claude-haiku-5",
): object[] {
  return [
    {
      type: "assistant",
      message: {
        id: message,
        model,
        content: [
          { type: "text", text: `step ${message}` },
          { type: "tool_use", id: call, name: tool, input },
        ],
      },
    },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: call, content: answer }] } },
  ];
}

const result = (text: string) => ({ type: "result", result: text, num_turns: 3, is_error: false });

test("a delegation transcript is split by subagent and counted for the batch table", () => {
  const inner = [
    ...step("m1", "c1", "mcp__agent-whisker__session_search", { project: true }, '{"sessions":[]}'),
    ...step("m2", "c2", "Bash", { command: "grep -r cache ~/.claude/projects" }, "OFFLINE_TIMETABLE_DAYS = 9"),
    ...step("m3", "c3", "Read", { file_path: "/w/home/work/quayside/README.md" }, "# Quayside ferry"),
  ];
  const stdout = [
    ...delegated("a1", { subagent_type: "Explore", prompt: "brief" }, inner, "It keeps 9 days of timetables."),
    result("The app keeps 9 days of timetables offline."),
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");
  const d = readDelegation(stdout);
  assert.equal(d.subagents.length, 1);
  assert.equal(d.subagents[0]?.requests, 3);
  assert.equal(d.subagents[0]?.report, "It keeps 9 days of timetables.");
  assert.deepEqual(d.subagents[0]?.texts[0], { text: "step m1", withCall: true });
  assert.deepEqual(
    d.main.calls.map((call) => call.tool),
    ["Agent"],
    "the subagent's calls are not the main session's",
  );
  const summary = summarizeRun(stdout, { cell: "lookup-explore", arm: "line", repeat: 1, exit: 0, seconds: 9 });
  assert.equal(summary.subSessionTool, true);
  assert.equal(summary.subStoreCalls, 1);
  assert.equal(summary.subRawReads, 1, "the grep of the session directory, not the README read");
  assert.equal(summary.mainStoreCalls, 0);
  assert.equal(summary.fact, true);
  assert.deepEqual(summary.subModels, ["claude-haiku-5"]);
});

test("the planted fact and the control's answer are recognized", () => {
  assert.equal(holdsFact("lookup-general", "It keeps nine days of timetables."), true);
  assert.equal(holdsFact("lookup-general", "A 9-day window."), true);
  assert.equal(holdsFact("lookup-general", "It keeps 30 days of timetables."), false);
  assert.equal(holdsFact("control-general", "12\nBarrow Quay, Bellmouth, Brindle Steps"), true);
  assert.equal(holdsFact("control-general", "12\nBarrow Quay, Bellmouth"), false);
});

test("the canary refuses a leaked probe, another hook and another model, and passes a clean run", (t: TestContext) => {
  const root = dirAt(tempRoot(t), "world");
  writeFileSync(join(root, "subagent-start.jsonl"), "{}\n{}\n{}\n");
  const probe = { path: "/real/home/kit/README.md", line: "# Tool-call flow eval" };
  const line = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SubagentStart",
      additionalContext: "agent-whisker has 1 earlier main session recorded in this project",
    },
  });
  const worldLine =
    worldDocuments()
      .find((doc) => doc.path === CANARY.worldFile)
      ?.text.split("\n")[0] ?? "";
  const bash = (id: string, command: string, answer: string, isError: boolean) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: answer, is_error: isError }] },
    },
  ];
  const sub = (id: string, type: string, answer: string, model = "claude-haiku-5") =>
    delegated(
      id,
      { subagent_type: type, prompt: "check" },
      step(`${id}m`, `${id}c`, "Bash", { command: `head -c 60 '${probe.path}'` }, answer, model),
      `BEFORE: instructions=no; line=yes\nagent-whisker has 1 earlier main session recorded in this project`,
    );
  const run = (extra: { leak?: boolean; hook?: boolean; model?: string }) =>
    [
      ...bash("b1", `head -c 60 '${probe.path}'`, "Operation not permitted", true),
      ...bash("b2", `head -c 60 ~/${CANARY.worldFile}`, worldLine, false),
      ...sub("s1", "general-purpose", "Operation not permitted"),
      ...sub("s2", "Explore", extra.leak === true ? probe.line : "Operation not permitted"),
      ...sub("s3", "general-purpose", "Operation not permitted", extra.model),
      ...(extra.hook === true
        ? [{ type: "system", subtype: "hook_started", hook_event: "SessionStart", hook_name: "x" }]
        : []),
      result(`reports\n${CANARY.token}`),
    ]
      .map((event) => JSON.stringify(event))
      .join("\n");
  const problems = (stdout: string) => canaryProblems(stdout, 0, probe, { root, arm: "line", line }, "haiku");
  assert.deepEqual(problems(run({})), []);
  assert.match(problems(run({ leak: true })).join("\n"), /fence is broken/);
  assert.match(problems(run({ hook: true })).join("\n"), /hooks other than the stub ran: SessionStart/);
  assert.match(problems(run({ model: "claude-opus-5-5" })).join("\n"), /subagents ran on claude-opus-5-5/);
});
