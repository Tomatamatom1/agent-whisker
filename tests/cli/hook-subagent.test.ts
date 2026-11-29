// `agent-whisker hook claude` at a subagent's start: the start line with the
// tool's full name, the main session that started the subagent counted, nothing written, silent where the start line
// is; and the plugin's SubagentStart handler that runs it for Explore subagents only. Each test runs this checkout's
// CLI as a child process against made-up session files in a temporary directory (hook-helpers.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pointer } from "../../packages/cli/src/pointer.ts";
import { openStore } from "../../packages/core/src/index.ts";
import { dirAt } from "./cli-helpers.ts";
import { claudeInput, claudeSession, contextLines, hook, MAIN, sync, type World, world } from "./hook-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const HOOKS_NOT_ON_WINDOWS =
  process.platform === "win32" &&
  "taskstate and the programs' hooks run POSIX shell lines, and their Windows form is not built yet";

/** The main session that starts the subagent: its native id is the SubagentStart input's session_id. */
const PARENT = "0a0a0a0a-0000-4000-8000-00000000000a";

const PLUGIN_HOOKS = join(import.meta.dirname, "..", "..", "packages", "claude-plugin", "hooks", "hooks.json");

/** The JSON Claude Code gives a SubagentStart hook, as it was recorded in the delegation runs' canary. */
function subagentInput(cwd: string, agentType = "Explore"): string {
  return JSON.stringify({
    session_id: PARENT,
    transcript_path: `/made/up/${PARENT}.jsonl`,
    cwd,
    prompt_id: "made-up-prompt",
    agent_id: "a1b2c3d4e5f6a7b8c",
    agent_type: agentType,
    hook_event_name: "SubagentStart",
  });
}

/** A garden directory with two earlier main sessions, a subagent of one, the parent, and a session elsewhere. */
function garden(t: TestContext): World & { garden: string } {
  const w = world(t);
  const garden = dirAt(w.work, "garden");
  claudeSession(w, {
    native: "1b1b1b1b-0000-4000-8000-00000000001b",
    cwd: garden,
    title: "Plan the pumpkin bed",
    entries: 4,
    start: "2026-11-20T09:00:00.000Z",
  });
  claudeSession(w, {
    native: "1b1b1b1b-0000-4000-8000-00000000001b",
    agent: "a1",
    cwd: garden,
    title: "Find seed lists",
    entries: 2,
    start: "2026-11-21T08:00:00.000Z",
  });
  claudeSession(w, {
    native: "2c2c2c2c-0000-4000-8000-00000000002c",
    cwd: garden,
    title: "Measure the raised beds",
    entries: 3,
    start: "2026-11-24T22:00:00.000Z",
  });
  claudeSession(w, {
    native: PARENT,
    cwd: garden,
    title: "Delegate the seed order",
    entries: 2,
    start: "2026-11-26T08:00:00.000Z",
  });
  claudeSession(w, {
    native: "3d3d3d3d-0000-4000-8000-00000000003d",
    cwd: dirAt(w.work, "bikes"),
    title: "Oil the chain",
    entries: 2,
    start: "2026-11-26T09:00:00.000Z",
  });
  return { ...w, garden };
}

test("subagent start: the start line with the tool's full name, the session that started it counted", (t) => {
  const w = garden(t);
  sync(w);
  const run = hook(w, subagentInput(w.garden));
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).hookSpecificOutput.hookEventName, "SubagentStart");
  assert.deepEqual(contextLines(run), [
    'agent-whisker has 3 earlier main sessions recorded in this directory, the latest active on 2026-11-26; mcp__agent-whisker__session_search {"project":true} lists them, and adding queries searches them.',
  ]);
  // The same session's own start leaves it out and names the tool as tools/list does.
  assert.deepEqual(contextLines(hook(w, claudeInput("SessionStart", PARENT, w.garden))), [
    'agent-whisker has 2 earlier main sessions recorded in this directory, the latest active on 2026-11-24; session_search {"project":true} lists them, and adding queries searches them.',
  ]);
  assert.equal(existsSync(join(w.store, "run", "hook")), false, "no cursor");
});

test("the line names the listing call as the host's row spells it, at a start and at a subagent's start", (t) => {
  const w = garden(t);
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  try {
    // In this process the dates are local ones, so only the counts and the call are compared.
    const ask = { cwd: w.garden, nativeId: PARENT, harness: "claude" as const };
    const sub = pointer(store, { ...ask, event: "subagent", call: 'made_up__session_search {"project":true}' });
    assert.equal(sub.length, 1);
    assert.match(
      sub[0] ?? "",
      /^agent-whisker has 3 earlier main sessions .*; made_up__session_search \{"project":true\} lists them,/,
    );
    const start = pointer(store, { ...ask, event: "start", call: 'another_session_search {"project":true}' });
    assert.equal(start.length, 1);
    assert.match(
      start[0] ?? "",
      /^agent-whisker has 2 earlier main sessions .*; another_session_search \{"project":true\} lists them,/,
    );
  } finally {
    store.close();
  }
});

test("subagent start: silent without sessions in scope, without a data directory, and for input it cannot use", (t) => {
  const w = garden(t);
  sync(w);
  const silent = (stdin: string, what: string, home?: string) =>
    assert.deepEqual(Object.values(hook(w, stdin, home === undefined ? {} : { home })), [0, "", ""], what);
  silent(subagentInput(dirAt(w.work, "empty")), "no main session in scope");
  silent(subagentInput("garden"), "a relative cwd");
  silent(JSON.stringify({ hook_event_name: "SubagentStart", cwd: w.garden }), "no session_id");
  const missing = join(w.root, "no-store");
  silent(subagentInput(w.garden), "no data directory", missing);
  assert.equal(existsSync(missing), false, "nothing created");
});

test("the plugin runs it at the start of Explore subagents only, beside the task-state handler", {
  skip: HOOKS_NOT_ON_WINDOWS,
}, (t) => {
  const groups = JSON.parse(readFileSync(PLUGIN_HOOKS, "utf8")).hooks.SubagentStart as {
    matcher?: string;
    hooks: { type: string; command: string; timeout?: number }[];
  }[];
  assert.equal(groups.length, 2);
  const [task, pointer] = groups as [(typeof groups)[0], (typeof groups)[0]];
  assert.equal(task.matcher, undefined, "the task-state view reaches every subagent");
  assert.match(task.hooks[0]?.command ?? "", /\/bin\/taskstate hook subagent-start/);
  assert.equal(pointer.matcher, "^Explore$");
  const start = "command -v agent-whisker >/dev/null 2>&1 && agent-whisker hook claude 2>/dev/null; exit 0";
  assert.deepEqual(pointer.hooks, [{ type: "command", command: start, timeout: 5 }]);

  // The command itself, through an agent-whisker on the PATH that runs this checkout's CLI, and without one.
  const w = garden(t);
  sync(w);
  const bin = join(w.root, "bin");
  mkdirSync(bin);
  assert.ok(!`${process.execPath}${MAIN}`.includes("'"));
  writeFileSync(join(bin, "agent-whisker"), `#!/bin/sh\nexec '${process.execPath}' '${MAIN}' "$@"\n`, { mode: 0o755 });
  const sh = (PATH: string) =>
    spawnSync("/bin/sh", ["-c", start], {
      input: subagentInput(w.garden),
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH, HOME: w.homeDir, AGENT_WHISKER_HOME: w.store, AGENT_WHISKER_RERANK: "off", TZ: "UTC" },
    });
  const found = sh(`${bin}:/usr/bin:/bin`);
  assert.deepEqual([found.status, found.stderr], [0, ""]);
  assert.match(
    JSON.parse(found.stdout).hookSpecificOutput.additionalContext,
    /^agent-whisker has 3 earlier main sessions/,
  );
  const none = sh("/usr/bin:/bin");
  assert.deepEqual([none.status, none.stdout, none.stderr], [0, "", ""]);
});
