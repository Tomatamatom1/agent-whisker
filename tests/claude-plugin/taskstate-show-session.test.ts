// `taskstate show [--json] --session <id>`: the task a session belongs to, asked by a program outside the session
// (packages/claude-plugin/bin/taskstate). Every test uses its own made-up task home under the OS temp directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

const BIN = join(import.meta.dirname, "..", "..", "packages", "claude-plugin", "bin", "taskstate");

type Run = { status: number | null; stdout: string; stderr: string };

function mkhome(t: TestContext): string {
  const h = mkdtempSync(join(tmpdir(), "taskstate-show-session-"));
  t.after(() => rmSync(h, { recursive: true, force: true }));
  return h;
}
/** Runs taskstate in home h as session `as` (no session of its own when null). */
function ts(h: string, as: string | null, args: string[]): Run {
  const env: NodeJS.ProcessEnv = { ...process.env, AGENT_WHISKER_TASK_HOME: h, HOME: h };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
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
    delete env[k];
  if (as) env.AGENT_WHISKER_TASK_SESSION = as;
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", cwd: h, env });
  return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}
function ok(r: Run): string {
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
/** sess-a opens T1 and so has a session file; sess-b opens T2; sess-c wrote to T1 with --task and has no session file. */
function fixture(h: string): void {
  assert.equal(ok(ts(h, "sess-a", ["open", "first goal"])), "T1");
  assert.equal(ok(ts(h, "sess-b", ["open", "second goal"])), "T2");
  ok(ts(h, "sess-c", ["expect", "from c", "--task", "T1"]));
}
const snapshot = (h: string): string[] => [
  readFileSync(join(h, "state.jsonl"), "utf8"),
  ...readdirSync(h, { recursive: true }).map(String).sort(),
];

test("--session shows the open task the session is attached to, exactly as show <T> does", (t) => {
  const h = mkhome(t);
  fixture(h);
  assert.equal(ok(ts(h, null, ["show", "--session", "sess-a"])), ok(ts(h, null, ["show", "T1"])));
  assert.equal(ok(ts(h, null, ["show", "--json", "--session", "sess-b"])), ok(ts(h, null, ["show", "--json", "T2"])));
  assert.equal(
    (JSON.parse(ok(ts(h, null, ["show", "--json", "--session", "sess-b"]))) as { schema: number }).schema,
    1,
  );
});

test("the session file wins over the session's latest entry", (t) => {
  const h = mkhome(t);
  fixture(h);
  ok(ts(h, "sess-a", ["expect", "elsewhere", "--task", "T2"]));
  assert.equal(ok(ts(h, null, ["show", "--session", "sess-a"])), ok(ts(h, null, ["show", "T1"])));
});

test("without a session file the task of the session's last entry is shown, even when it is closed", (t) => {
  const h = mkhome(t);
  fixture(h);
  assert.equal(ok(ts(h, null, ["show", "--session", "sess-c"])), ok(ts(h, null, ["show", "T1"])));
  ok(ts(h, "sess-c", ["expect", "later, on T2", "--task", "T2"]));
  assert.equal(ok(ts(h, null, ["show", "--session", "sess-c"])), ok(ts(h, null, ["show", "T2"])));
  ok(ts(h, "sess-c", ["close", "T2"]));
  assert.equal(ok(ts(h, null, ["show", "--session", "sess-c"])), ok(ts(h, null, ["show", "T2"])));
});

test("a session with no task exits 1 naming it, however many tasks are open and whoever asks", (t) => {
  const h = mkhome(t);
  assert.equal(ok(ts(h, "sess-a", ["open", "only goal"])), "T1");
  for (const as of [null, "sess-a"]) {
    const r = ts(h, as, ["show", "--session", "sess-z"]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /session sess-z has no task/);
  }
});

test("an id that is not a safe id exits 1", (t) => {
  const h = mkhome(t);
  fixture(h);
  for (const id of ["../sessions/sess-a", "a/b", ".sess-a", "sess a", ""]) {
    const r = ts(h, null, ["show", "--session", id]);
    assert.equal(r.status, 1, id);
    assert.equal(r.stdout, "", id);
    assert.match(r.stderr, /not a safe session id/, id);
  }
});

test("a positional task id or --task together with --session exits 1", (t) => {
  const h = mkhome(t);
  fixture(h);
  for (const args of [
    ["show", "T1", "--session", "sess-a"],
    ["show", "--task", "T1", "--session", "sess-a"],
    ["show", "--json", "--task", "T2", "--session", "sess-a"],
  ]) {
    const r = ts(h, null, args);
    assert.equal(r.status, 1, args.join(" "));
    assert.equal(r.stdout, "", args.join(" "));
    assert.match(r.stderr, /--session takes no task id and no --task/, args.join(" "));
  }
});

test("--session writes nothing and ignores this shell's own session", (t) => {
  const h = mkhome(t);
  fixture(h);
  const before = snapshot(h);
  assert.equal(ok(ts(h, "sess-b", ["show", "--session", "sess-a"])), ok(ts(h, null, ["show", "T1"])));
  assert.equal(ts(h, "sess-b", ["show", "--session", "sess-z"]).status, 1);
  assert.equal(ts(h, "sess-new", ["show", "--session", "sess-z"]).status, 1);
  assert.deepEqual(snapshot(h), before);
});

test("only show takes --session", (t) => {
  const h = mkhome(t);
  fixture(h);
  const before = snapshot(h);
  for (const args of [
    ["log", "--session", "sess-a"],
    ["facts", "--session", "sess-a"],
    ["list", "--session", "sess-a"],
    ["where", "--session", "sess-a"],
    ["expect", "x", "--session", "sess-a"],
    ["attach", "T2", "--session", "sess-a"],
  ]) {
    const r = ts(h, "sess-a", args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, new RegExp(`${args[0]} does not take --session`), args.join(" "));
  }
  assert.deepEqual(snapshot(h), before);
});
