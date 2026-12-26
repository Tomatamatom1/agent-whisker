// Tests the taskstate additions for dispatching work across programs and models: `taskstate withdraw` (an expectation
// the user cancelled or replaced), AGENT_WHISKER_TASK_MODEL (the model an entry's writer ran on, and the self-review it
// reveals), the pre-bash and dsh refusals of a command that sets that variable on a taskstate call, and `taskstate run`
// ending the command's whole process tree. Every test runs packages/claude-plugin/bin/taskstate as a child process
// against its own temporary AGENT_WHISKER_TASK_HOME, with the writer, session and model variables of the session running
// the tests cleared; no test reads or writes the real task state.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";

const BIN = join(import.meta.dirname, "..", "..", "packages", "claude-plugin", "bin", "taskstate");
const DSH = join(import.meta.dirname, "..", "..", "packages", "dsh-plugin", "index.js");
const POSIX_ONLY = process.platform === "win32" && "process groups and POSIX signals are not on Windows";

/** Variables a session running the tests may have set, which would name its own writer, session or model. */
const CLEARED = [
  "AGENT_WHISKER_TASK_SESSION",
  "AGENT_WHISKER_TASK_AGENT",
  "AGENT_WHISKER_TASK_MODEL",
  "CODEX_SESSION_ID",
  "PI_SESSION_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "ANTIGRAVITY_SOURCE_METADATA",
  "DSH_AGENT_WHISKER_TASK_SESSION",
  "DSH_AGENT_WHISKER_TASK_AGENT",
  "DSH_SESSION_ID",
  "CLAUDE_ENV_FILE",
];

function mkhome(t: TestContext): string {
  const h = realpathSync(mkdtempSync(join(tmpdir(), "taskstate-dispatch-")));
  t.after(() => rmSync(h, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }));
  return h;
}
type Who = { session?: string | null; model?: string | null };
function env(h: string, who: Who = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env, AGENT_WHISKER_TASK_STATE: "on", AGENT_WHISKER_TASK_HOME: h };
  for (const k of CLEARED) delete e[k];
  for (const k of Object.keys(e)) if (k.startsWith("GIT_")) delete e[k];
  e.GIT_CEILING_DIRECTORIES = dirname(h);
  if (who.session) e.AGENT_WHISKER_TASK_SESSION = who.session;
  if (who.model != null) e.AGENT_WHISKER_TASK_MODEL = who.model;
  return e;
}
type Result = { code: number | null; out: string; err: string };
function ts(h: string, args: string[], who: Who = {}): Result {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: h, env: env(h, who), encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function ok(r: Result): string {
  assert.equal(r.code, 0, r.err);
  return r.out.trim();
}
type Entry = Record<string, unknown> & { id: string; kind: string };
function entries(h: string): Entry[] {
  return readFileSync(join(h, "state.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Entry);
}
type Expectation = {
  id: string;
  reasons: string[];
  canBeMet: boolean;
  withdrawn: { id: string; reason: string; by?: string } | null;
  conclusion: { id: string; selfReview: boolean; sameModel?: boolean; model?: string | null } | null;
};
function showJson(h: string, T: string): { expectations: Expectation[] } {
  return JSON.parse(ok(ts(h, ["show", T, "--json"])));
}

test("withdraw records a withdrawal the view, facts, JSON and conclude all honour", (t) => {
  const h = mkhome(t);
  const who = { session: "sess-coord" };
  const T = ok(ts(h, ["open", "ship the dispatch rules"], who));
  const E1 = ok(ts(h, ["expect", "list fifty results", "--core"], who));
  const E2 = ok(ts(h, ["expect", "list twenty results", "--core"], who));
  const other = ok(ts(h, ["open", "another task"], { session: "sess-other" }));
  const E3 = ok(ts(h, ["expect", "an outcome of the other task", "--task", other], { session: "sess-other" }));

  // Refusals: a blank reason, an unknown or own or foreign superseding id, an expectation of another task.
  const refused = (args: string[], pattern: RegExp) => {
    const r = ts(h, args, who);
    assert.equal(r.code, 1, `${args.join(" ")}: ${r.out}`);
    assert.match(r.err, pattern);
  };
  refused(["withdraw", E1, "--reason", "   ", "--task", T], /reason/);
  refused(["withdraw", E1, "--task", T], /reason/);
  refused(["withdraw", E1, "--reason", "x", "--by", "E99", "--task", T], /no expectation E99/);
  refused(["withdraw", E1, "--reason", "x", "--by", E1, "--task", T], /itself/);
  refused(["withdraw", E1, "--reason", "x", "--by", E3, "--task", T], new RegExp(`${E3} belongs to ${other}`));
  refused(["withdraw", E3, "--reason", "x", "--task", T], new RegExp(`${E3} belongs to ${other}, not ${T}`));
  refused(["withdraw", "--reason", "x", "--task", T], /usage: taskstate withdraw/);

  const W = ok(ts(h, ["withdraw", E1, "--reason", "the user: twenty is enough", "--by", E2, "--task", T], who));
  assert.match(W, /^W[1-9][0-9]*$/);
  const w = entries(h).find((e) => e.id === W);
  assert.deepEqual(
    [w?.kind, w?.task, w?.for, w?.reason, w?.by],
    ["withdrawal", T, E1, "the user: twenty is enough", E2],
  );

  const view = ok(ts(h, ["show", T]));
  assert.ok(
    view.includes(
      `- ${E1} (core, withdrawn ${W} — superseded by ${E2}: "the user: twenty is enough"): "list fifty results"`,
    ),
    view,
  );
  assert.ok(view.includes(`- ${E2} (core): "list twenty results"`), view);

  const json = showJson(h, T);
  const [j1, j2] = json.expectations;
  assert.deepEqual(j1?.withdrawn, { id: W, reason: "the user: twenty is enough", by: E2 });
  assert.deepEqual(j1?.reasons, []);
  assert.equal(j1?.canBeMet, false);
  assert.equal(j2?.withdrawn, null);
  assert.ok((j2?.reasons.length ?? 0) > 0);

  const facts = ok(ts(h, ["facts", T]));
  assert.ok(facts.includes(`withdrawn (${W}: "the user: twenty is enough")`), facts);
  const e1Block = facts.slice(facts.indexOf(`${E1} (core)`), facts.indexOf(`${E2} (core)`));
  assert.doesNotMatch(e1Block, /cannot be "met"/);
  const factsJson = JSON.parse(ok(ts(h, ["facts", T, "--json"]))) as { expectations: Expectation[] };
  assert.deepEqual(factsJson.expectations[0]?.withdrawn, { id: W, reason: "the user: twenty is enough", by: E2 });

  for (const verdict of ["met", "not-met", "not-verified"]) {
    const r = ts(h, ["conclude", E1, verdict, "--basis", E1, "--task", T], { session: "sess-review" });
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, new RegExp(`${E1} was withdrawn \\(${W}`));
  }

  // A later withdrawal of the same expectation replaces the reason and the superseding id.
  const W2 = ok(ts(h, ["withdraw", E1, "--reason", "the user cancelled it", "--task", T], who));
  assert.deepEqual(showJson(h, T).expectations[0]?.withdrawn, { id: W2, reason: "the user cancelled it" });
  const later = ok(ts(h, ["show", T]));
  assert.ok(later.includes(`- ${E1} (core, withdrawn ${W2}: "the user cancelled it"): "list fifty results"`), later);
  assert.match(ok(ts(h, ["--help"])), /taskstate withdraw <E> --reason "<text>" \[--by <E'>\]/);
});

test("AGENT_WHISKER_TASK_MODEL is recorded and shown, and a same-model conclusion is a self-review", (t) => {
  const h = mkhome(t);
  const impl = { session: "sess-impl", model: "  Claude-Opus-5-5  " };
  const T = ok(ts(h, ["open", "a task"], impl));
  const E = ok(ts(h, ["expect", "the thing works"], impl));
  const R = /R[0-9]+/.exec(ts(h, ["run", "--for", E, "--", "node", "-e", "0"], impl).err)?.[0];
  assert.ok(R);
  const run = entries(h).find((e) => e.id === R);
  assert.equal(run?.model, "Claude-Opus-5-5", "trimmed");
  assert.equal(entries(h).find((e) => e.id === T)?.model, "Claude-Opus-5-5");

  // A value that is blank, has a line break or is longer than 128 characters is not recorded.
  for (const bad of ["   ", "a\nb", "x".repeat(129)]) {
    const C = ok(ts(h, ["claim", "note", "--task", T], { session: "sess-impl", model: bad }));
    assert.equal(Object.hasOwn(entries(h).find((e) => e.id === C) ?? {}, "model"), false, JSON.stringify(bad));
  }

  // Another session on the same model, in any case, concludes on the implementer's run: a self-review by model.
  const same = ts(h, ["conclude", E, "met", "--basis", `${R},${E}`, "--task", T], {
    session: "sess-rev",
    model: "claude-opus-5-5",
  });
  assert.equal(same.code, 0, same.err);
  assert.match(same.err, /self-review/);
  let c = showJson(h, T).expectations[0]?.conclusion;
  assert.equal(c?.selfReview, true);
  assert.equal(c?.sameModel, true);
  assert.equal(c?.model, "claude-opus-5-5");
  const view = ok(ts(h, ["show", T]));
  assert.match(view, /self-review \(same model\)/);
  assert.match(view, /agent: [^;]*model "claude-opus-5-5"|model "claude-opus-5-5"/);
  assert.match(ok(ts(h, ["facts", T])), new RegExp(`${R} exit 0[^\\n]*model "Claude-Opus-5-5"`));
  assert.match(ok(ts(h, ["log", T])), /"model":"claude-opus-5-5"/);

  // A session on another model is not a self-review; neither is one with no model recorded.
  const other = ts(h, ["conclude", E, "met", "--basis", `${R},${E}`, "--task", T], {
    session: "sess-rev2",
    model: "gpt-6.2-astra",
  });
  assert.equal(other.code, 0, other.err);
  assert.doesNotMatch(other.err, /self-review/);
  c = showJson(h, T).expectations[0]?.conclusion;
  assert.deepEqual([c?.selfReview, c?.sameModel], [false, false]);
  ok(ts(h, ["conclude", E, "met", "--basis", `${R},${E}`, "--task", T], { session: "sess-rev3" }));
  c = showJson(h, T).expectations[0]?.conclusion;
  assert.deepEqual([c?.selfReview, c?.sameModel], [false, false]);
});

type Verdict = "deny" | "pass";
function preBash(h: string, command: string): Verdict {
  const input = JSON.stringify({ session_id: "s", tool_name: "Bash", tool_input: { command } });
  const r = spawnSync(process.execPath, [BIN, "hook", "pre-bash"], { encoding: "utf8", input, cwd: h, env: env(h) });
  assert.equal(r.status, 0, r.stderr);
  if (r.stdout === "") return "pass";
  return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision === "deny" ? "deny" : "pass";
}
type Listener = (payload: unknown, next: () => Promise<unknown>) => unknown;
async function dshVerdict(command: string): Promise<Verdict> {
  const loaded = (await import(pathToFileURL(DSH).href)) as {
    createPlugin: (deps: unknown) => (ctx: unknown, config?: unknown) => void;
  };
  const listeners = new Map<string, Listener>();
  loaded.createPlugin({
    launcher: "/nonexistent/agent-whisker",
    taskstate: "/nonexistent/taskstate",
    env: { AGENT_WHISKER_TASK_STATE: "on", PATH: "/usr/bin:/bin" },
    limits: { hook: 1000 },
  })({ on: (event: string, l: Listener) => listeners.set(event, l), inject: () => undefined, get: () => undefined });
  const listener = listeners.get("tools/pre-execute");
  assert.ok(listener);
  const answer = await listener({ name: "bash", arguments: { command } }, async () => "next");
  return answer === "next" ? "pass" : "deny";
}

test("a taskstate call that sets AGENT_WHISKER_TASK_MODEL is refused; a nested launch that sets it is not", async (t) => {
  const h = mkhome(t);
  for (const command of [
    "AGENT_WHISKER_TASK_MODEL=other taskstate conclude E1 met --basis R1",
    "export AGENT_WHISKER_TASK_MODEL=other; taskstate show",
    "env AGENT_WHISKER_TASK_MODEL=x taskstate show",
  ]) {
    assert.equal(preBash(h, command), "deny", command);
    assert.equal(await dshVerdict(command), "deny", command);
  }
  for (const command of [
    "env -u AGENT_WHISKER_TASK_SESSION -u AGENT_WHISKER_TASK_AGENT AGENT_WHISKER_TASK_MODEL=gpt-6.2-astra codex exec -m gpt-6.2-astra -o last.txt - < prompt.txt",
    'grep -rn "AGENT_WHISKER_TASK_MODEL" packages && taskstate show',
  ]) {
    assert.equal(preBash(h, command), "pass", command);
    assert.equal(await dshVerdict(command), "pass", command);
  }
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}
/** Starts `taskstate run` of script (one shell string) for a fresh task; returns the child and the grandchild's pid file. */
function startRun(t: TestContext, script: string) {
  const h = mkhome(t);
  ok(ts(h, ["open", "a task"]));
  const E = ok(ts(h, ["expect", "it stops"]));
  const pidFile = join(h, "grandchild.pid");
  const child = spawn(process.execPath, [BIN, "run", "--for", E, "--", script.replaceAll("PIDFILE", pidFile)], {
    cwd: h,
    env: env(h),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => {
    out += d;
  });
  child.stderr.on("data", (d) => {
    out += d;
  });
  const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  const grandchild = () => Number(readFileSync(pidFile, "utf8").trim());
  t.after(() => {
    child.kill("SIGKILL");
    try {
      if (existsSync(pidFile)) process.kill(grandchild(), "SIGKILL");
    } catch {
      /* gone */
    }
  });
  return { h, child, closed, pidFile, grandchild, output: () => out };
}

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  test(`taskstate run ends the command's whole process tree on ${sig}`, { skip: POSIX_ONLY }, async (t) => {
    const run = startRun(t, "sleep 30 & echo $! > PIDFILE; echo started; wait");
    assert.ok(await until(() => existsSync(run.pidFile) && readFileSync(run.pidFile, "utf8").trim() !== "", 5000));
    assert.ok(await until(() => run.output().includes("started"), 5000));
    const gc = run.grandchild();
    assert.ok(alive(gc));
    run.child.kill(sig);
    const code = await Promise.race([run.closed, new Promise<string>((r) => setTimeout(() => r("timeout"), 5000))]);
    assert.notEqual(code, "timeout", `taskstate run did not end within 5 s of ${sig}: ${run.output()}`);
    assert.ok(await until(() => !alive(gc), 2000), "the grandchild was ended too");
    const recorded = entries(run.h).filter((e) => e.kind === "run");
    assert.equal(recorded.length, 1);
    assert.notEqual(recorded[0]?.exit, 0);
  });
}

// A dispatcher's SIGTERM or a closed terminal's SIGHUP comes once: a command whose group leader ignores it (and a
// background job that inherited the ignore) still ends, by SIGKILL to the group within the grace period, and the run
// is recorded.
for (const sig of ["SIGTERM", "SIGHUP"] as const) {
  test(`taskstate run ends a group whose leader ignores ${sig}, within the grace period`, {
    skip: POSIX_ONLY,
  }, async (t) => {
    const ignore = `process.on("SIGTERM", () => {}); process.on("SIGHUP", () => {}); setInterval(() => {}, 1000)`;
    const run = startRun(
      t,
      `trap '' TERM HUP; echo $$ > PIDFILE.leader; sleep 30 & echo $! > PIDFILE; echo started; exec "${process.execPath}" -e '${ignore}'`,
    );
    const leaderFile = `${run.pidFile}.leader`;
    let leader = 0;
    // The pid is kept here, since the task home with the pid files is removed before this runs.
    t.after(() => {
      try {
        if (leader > 0) process.kill(-leader, "SIGKILL");
      } catch {
        /* gone */
      }
    });
    assert.ok(await until(() => existsSync(run.pidFile) && readFileSync(run.pidFile, "utf8").trim() !== "", 5000));
    assert.ok(await until(() => run.output().includes("started"), 5000));
    leader = Number(readFileSync(leaderFile, "utf8").trim());
    const gc = run.grandchild();
    assert.ok(alive(leader) && alive(gc));
    // Let exec put node in the leader's place before the signal comes.
    await new Promise((r) => setTimeout(r, 300));
    const sent = Date.now();
    run.child.kill(sig);
    const code = await Promise.race([run.closed, new Promise<string>((r) => setTimeout(() => r("timeout"), 4000))]);
    assert.notEqual(code, "timeout", `taskstate run did not end within 4 s of ${sig}: ${run.output()}`);
    t.diagnostic(`ended ${Date.now() - sent} ms after ${sig}`);
    assert.ok(await until(() => !alive(leader) && !alive(gc), 1000), "the leader and the background job were ended");
    assert.throws(() => process.kill(-leader, 0), { code: "ESRCH" }, "the process group no longer exists");
    const recorded = entries(run.h).filter((e) => e.kind === "run");
    assert.equal(recorded.length, 1);
    assert.notEqual(recorded[0]?.exit, 0);
    assert.equal(recorded[0]?.signal, "SIGKILL");
  });
}

test("taskstate run ends what the command left behind when it exits, and still records its output", {
  skip: POSIX_ONLY,
}, async (t) => {
  const run = startRun(t, "sleep 30 & echo $! > PIDFILE; echo finished");
  const code = await Promise.race([run.closed, new Promise<string>((r) => setTimeout(() => r("timeout"), 8000))]);
  assert.equal(code, 0, `taskstate run did not end with the command: ${run.output()}`);
  assert.ok(await until(() => !alive(run.grandchild()), 2000), "the background process was ended");
  const [recorded] = entries(run.h).filter((e) => e.kind === "run");
  assert.equal(recorded?.exit, 0);
  assert.match(readFileSync(join(run.h, String(recorded?.log)), "utf8"), /finished/);
  assert.match(run.output(), /finished/);
});

// A leader that exits normally can leave a member that ignores SIGTERM and holds none of its output pipes, so the run's
// close comes at once: taskstate still waits out the grace period, sends the group SIGKILL and only then records and
// returns, so nothing the command started outlives the run.
test("taskstate run ends a SIGTERM-resistant member with no output pipes before it returns after a normal exit", {
  skip: POSIX_ONLY,
}, async (t) => {
  const started = Date.now();
  const run = startRun(
    t,
    `echo $$ > PIDFILE.leader; trap '' TERM; sleep 30 </dev/null >/dev/null 2>&1 & echo $! > PIDFILE; echo leaving`,
  );
  let leader = 0;
  let gc = 0;
  // The pids are kept here, since the task home with the pid files is removed before this runs.
  t.after(() => {
    for (const target of [-leader, gc]) {
      try {
        if (target !== 0) process.kill(target, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  });
  const code = await Promise.race([run.closed, new Promise<string>((r) => setTimeout(() => r("timeout"), 3500))]);
  leader = Number(readFileSync(`${run.pidFile}.leader`, "utf8").trim());
  gc = run.grandchild();
  assert.equal(code, 0, `taskstate run did not end within 3.5 s: ${run.output()}`);
  t.diagnostic(`ended ${Date.now() - started} ms after it started`);
  assert.equal(alive(gc), false, "the SIGTERM-resistant member was ended before taskstate run returned");
  assert.throws(() => process.kill(-leader, 0), { code: "ESRCH" }, "the process group no longer exists");
  const [recorded] = entries(run.h).filter((e) => e.kind === "run");
  assert.equal(recorded?.exit, 0);
  assert.match(run.output(), /leaving/);
});

test("list --json marks an expectation whose passing evidence went void, and why", (t) => {
  const h = mkhome(t);
  const T = ok(ts(h, ["open", "mark void evidence"]));
  const [changed, failed, valid, none] = ["a target changes", "the command fails again", "it holds", "no run"].map(
    (text) => ok(ts(h, ["expect", text])),
  );
  const target = join(h, "target.txt");
  writeFileSync(target, "first\n");
  ok(ts(h, ["run", "--for", changed ?? "", "--target", target, "--", "true"]));
  writeFileSync(target, "second\n");
  const flag = join(h, "flag");
  ok(ts(h, ["run", "--for", failed ?? "", "--", `test ! -e '${flag}'`]));
  writeFileSync(flag, "");
  assert.equal(ts(h, ["run", "--for", failed ?? "", "--", `test ! -e '${flag}'`]).code, 1);
  ok(ts(h, ["run", "--for", valid ?? "", "--", "true"]));
  const list = JSON.parse(ok(ts(h, ["list", "--json"]))) as {
    schema: number;
    tasks: { id: string; expectations: { id: string; void: string | null }[] }[];
  };
  assert.equal(list.schema, 1);
  const marks = list.tasks.find((task) => task.id === T)?.expectations.map((e) => [e.id, e.void]);
  assert.deepEqual(marks, [
    [changed, "changed"],
    [failed, "failed"],
    [valid, null],
    [none, null],
  ]);
});
