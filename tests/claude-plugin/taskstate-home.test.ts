// Where taskstate keeps its state (packages/claude-plugin/bin/taskstate): AGENT_WHISKER_TASK_HOME counts only when it
// is an absolute path. A relative value would be taken against each process's working directory, and a hook runs in the
// session's project, so it is ignored: the default (under HOME) is used, a taskstate command says so on stderr once, and
// a hook says nothing. Empty means the default, as it always did. Everything is made up under the OS temp directory,
// with HOME pointed there; the real home and the real task state are never touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

const BIN = join(import.meta.dirname, "..", "..", "packages", "claude-plugin", "bin", "taskstate");
const VAR = "AGENT_WHISKER_TASK_HOME";
const skip = process.platform === "win32" && "the hooks and HOME of these tests are POSIX";

/** A made-up HOME, a made-up working directory beside it, and a made-up absolute task home. */
function dirs(t: TestContext): { root: string; home: string; work: string; abs: string; fallback: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "taskstate-home-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(home);
  mkdirSync(work);
  return {
    root,
    home,
    work,
    abs: join(root, "abs-tasks"),
    fallback: join(home, ".local", "state", "agent-whisker-task"),
  };
}
/** The environment of a child: HOME and the task home as given (undefined: not set), no session, no git variables. */
function env(home: string, value: string | undefined): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, AGENT_WHISKER_TASK_STATE: "on", HOME: home };
  for (const k of Object.keys(e)) if (k.startsWith("GIT_")) delete e[k];
  for (const k of [
    "AGENT_WHISKER_TASK_SESSION",
    "AGENT_WHISKER_TASK_AGENT",
    "CLAUDE_ENV_FILE",
    "CODEX_SESSION_ID",
    "PI_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "DSH_SESSION_ID",
    "DSH_AGENT_WHISKER_TASK_SESSION",
  ])
    delete e[k];
  if (value === undefined) delete e[VAR];
  else e[VAR] = value;
  return e;
}
function run(d: { home: string; work: string }, value: string | undefined, args: string[], input = "") {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    cwd: d.work,
    input,
    env: env(d.home, value),
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
/** The lines of stderr that name the variable. */
const naming = (err: string): string[] => err.split("\n").filter((l) => l.includes(VAR));

test("an absolute value is the task home: entries are written under it", { skip }, (t) => {
  const d = dirs(t);
  const r = run(d, d.abs, ["open", "goal under the absolute home"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), "T1");
  assert.equal(r.err, "");
  assert.match(readFileSync(join(d.abs, "state.jsonl"), "utf8"), /goal under the absolute home/);
  assert.ok(!existsSync(d.fallback), "the default location is not used");
  assert.deepEqual(readdirSync(d.work), []);
});

for (const value of ["rel/tasks", ".", "tasks", "./tasks", "../tasks"]) {
  test(`a relative value (${value}) is ignored: nothing under the working directory, the default is used`, {
    skip,
  }, (t) => {
    const d = dirs(t);
    const r = run(d, value, ["open", "goal under the default home"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), "T1");
    assert.deepEqual(readdirSync(d.work), [], "the working directory holds nothing");
    assert.deepEqual(readdirSync(d.root).sort(), ["home", "work"], "nothing was made beside it either");
    assert.match(readFileSync(join(d.fallback, "state.jsonl"), "utf8"), /goal under the default home/);
    // Said once, on stderr, with the value.
    const lines = naming(r.err);
    assert.equal(lines.length, 1, `stderr: ${JSON.stringify(r.err)}`);
    assert.ok(lines[0]?.includes(value), `the message names the value ${value}: ${lines[0]}`);
    assert.equal(r.out.includes(VAR), false, "stdout does not carry the message");
  });
}

test("a second taskstate command with the relative value says so again, once each, and shares the default", {
  skip,
}, (t) => {
  const d = dirs(t);
  const first = run(d, "rel/tasks", ["open", "first"]);
  const second = run(d, "rel/tasks", ["claim", "second", "--task", "T1"]);
  assert.equal(second.code, 0, second.err);
  assert.equal(naming(first.err).length, 1);
  assert.equal(naming(second.err).length, 1);
  assert.equal(readFileSync(join(d.fallback, "state.jsonl"), "utf8").trim().split("\n").length, 2);
  assert.deepEqual(readdirSync(d.work), []);
});

test("reading commands with a relative value work on the default and say so", { skip }, (t) => {
  const d = dirs(t);
  assert.equal(run(d, undefined, ["open", "kept in the default"]).code, 0);
  const shown = run(d, "rel/tasks", ["show", "T1"]);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /kept in the default/);
  assert.equal(naming(shown.err).length, 1);
  assert.deepEqual(readdirSync(d.work), []);
});

test("an empty value or none is the default, with nothing said", { skip }, (t) => {
  const d = dirs(t);
  for (const value of ["", undefined]) {
    const r = run(d, value, ["open", `goal ${String(value)}`]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, "", `stderr for ${String(value)}`);
  }
  assert.equal(readFileSync(join(d.fallback, "state.jsonl"), "utf8").trim().split("\n").length, 2);
  assert.deepEqual(readdirSync(d.work), []);
});

test("a hook run with a relative value uses the default and prints nothing about it", { skip }, (t) => {
  const d = dirs(t);
  // A task in the default home, written without the variable, so that the start hook has something to say.
  assert.equal(run(d, undefined, ["open", "task for the hook"]).code, 0);
  const inputs: [string, string][] = [
    ["session-start", JSON.stringify({ session_id: "s-hook", cwd: d.work, source: "startup" })],
    ["prompt", JSON.stringify({ session_id: "s-hook" })],
    ["subagent-start", JSON.stringify({ session_id: "s-hook", agent_type: "Explore" })],
    [
      "pre-bash",
      JSON.stringify({ session_id: "s-hook", tool_name: "Bash", tool_input: { command: "taskstate show" } }),
    ],
  ];
  for (const value of ["rel/tasks", "."]) {
    for (const [name, input] of inputs) {
      const r = run(d, value, ["hook", name], input);
      assert.equal(r.code, 0, `${name}: ${r.err}`);
      assert.equal(r.err, "", `${name} ${value}: stderr`);
      assert.ok(!r.out.includes(VAR), `${name} ${value}: stdout names the variable`);
    }
  }
  assert.deepEqual(readdirSync(d.work), [], "no hook wrote under the working directory");
  assert.deepEqual(readdirSync(d.root).sort(), ["home", "work"]);
});

test("the start hook with a relative value reads the default home, as without the variable", { skip }, (t) => {
  const d = dirs(t);
  assert.equal(run(d, undefined, ["open", "offered at the start"]).code, 0);
  const input = JSON.stringify({ session_id: "s-hook", cwd: d.work, source: "startup" });
  const without = run(d, undefined, ["hook", "session-start"], input);
  const relative = run(d, "rel/tasks", ["hook", "session-start"], input);
  assert.equal(relative.out, without.out);
});
