// A child CLI exercises source-file waits and signals. New-session fixtures run the same CLI
// in-process so the initial listing always precedes the simulated service sync.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { releaseServiceLock, servicePaths, tryServiceLock } from "../../packages/service/src/files.ts";
import { addSteps, assistantStep, userStep, writeConversation, writeSummaries } from "../core/antigravity-fixtures.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertConfined, cli, dirAt } from "./cli-helpers.ts";
import {
  claudeSession,
  codexSession,
  grow,
  idsByTitle,
  MAIN,
  type SessionFile,
  sync,
  type World,
  world,
} from "./hook-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const KILL_RUNS_NO_HANDLER =
  process.platform === "win32" && "on Windows kill() ends a process at once, so no SIGTERM or SIGINT handler runs";

const BEDS = "2c2c2c2c-0000-4000-8000-00000000002c";

/** What a wait gave: its exit status or signal, its output, and how long it ran. */
type Ended = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; ms: number };

/**
 * Starts `agent-whisker sessions wait <args>` against the world's store, as a background command runs it, with HOME, the
 * store and the session roots in the temporary directory. Returns the child and a promise of how it ended; the child
 * is killed after 60 seconds whatever happens, and when the test ends.
 */
function startWait(
  t: TestContext,
  w: World,
  args: readonly string[],
  env: Record<string, string> = {},
): { child: ChildProcess; ended: Promise<Ended> } {
  const started = performance.now();
  const child = spawn(process.execPath, [MAIN, "sessions", "wait", ...args], {
    env: {
      // On Windows the home directory comes from USERPROFILE, not HOME.
      HOME: w.homeDir,
      USERPROFILE: w.homeDir,
      AGENT_WHISKER_HOME: w.store,
      AGENT_WHISKER_RERANK: "off",
      TZ: "UTC",
      PATH: "/usr/bin:/bin",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  t.after(() => {
    clearTimeout(killer);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const ended = new Promise<Ended>((resolve) => {
    child.on("close", (status, signal) => {
      clearTimeout(killer);
      resolve({ status, signal, stdout, stderr, ms: performance.now() - started });
    });
  });
  return { child, ended };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A directory with one Codex session of three entries, collected; its id. */
function beds(t: TestContext): World & { garden: string; file: SessionFile; id: string } {
  const w = world(t);
  const garden = dirAt(w.work, "garden");
  const file = codexSession(w, {
    native: BEDS,
    cwd: garden,
    title: "Measure the raised beds",
    entries: 3,
    start: "2026-11-24T22:00:00.000Z",
  });
  sync(w);
  const id = idsByTitle(w)["Measure the raised beds"];
  assert.ok(id !== undefined);
  return { ...w, garden, file, id };
}

const now = () => new Date().toISOString();

/**
 * Keeps a file changing every 400 ms by touch (a change that makes no entry) for ms, so that a wait for quiet cannot
 * end before the change a test means however late the wait's process starts; resolves when it stops.
 */
async function keepChanging(path: string, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 400) {
    const at = new Date();
    utimesSync(path, at, at);
    await sleep(400);
  }
}

test("wait: entries appended during the wait end it with 0 and one line naming the read", async (t) => {
  const w = beds(t);
  const { ended } = startWait(t, w, [w.id, "--timeout", "60"]);
  await sleep(1500);
  grow(w.file, 3, 2, now());
  const end = await ended;
  assert.equal(end.status, 0, end.stderr);
  assert.equal(
    end.stdout,
    `agent-whisker: the Codex session "Measure the raised beds" has 2 new entries (3 → 5); session_read {"session":"${w.id}","from":3} reads them.\n`,
  );
  assert.ok(end.ms < 20_000, `ended after ${end.ms} ms`);
});

test("wait: lines that make no entry do not end it, and the timeout gives 124 and its line", async (t) => {
  const w = beds(t);
  const { ended } = startWait(t, w, [w.id, "--timeout", "3"]);
  await sleep(1200);
  appendFileSync(
    w.file.path,
    `${JSON.stringify({ timestamp: now(), type: "event_msg", payload: { type: "token_count" } })}\n`,
  );
  appendFileSync(w.file.path, w.file.line(3, now()).slice(0, 30));
  const end = await ended;
  assert.equal(end.status, 124, end.stderr);
  assert.equal(
    end.stdout,
    `agent-whisker: the Codex session "Measure the raised beds" has no new entry after 3 seconds of waiting (3 entries); session_read {"session":"${w.id}","tail":1} reads its last.\n`,
  );
});

test("wait: --from below the count, or a store behind its source, ends it at once", async (t) => {
  const w = beds(t);
  const from = await startWait(t, w, [w.id, "--from", "1"]).ended;
  assert.equal(from.status, 0, from.stderr);
  assert.match(from.stdout, /has 2 new entries \(1 → 3\); session_read \{"session":"[^"]+","from":1\} reads them\.\n$/);
  // Two entries the store has not collected: the agent has not seen them either.
  grow(w.file, 3, 2, now());
  const behind = await startWait(t, w, [w.id, "--timeout", "60"]).ended;
  assert.equal(behind.status, 0, behind.stderr);
  assert.match(behind.stdout, /has 2 new entries \(3 → 5\)/);
  assert.ok(behind.ms < 20_000, `ended after ${behind.ms} ms`);
});

test("wait: --quiet ends once the session has stopped changing, with or without new entries", async (t) => {
  const w = beds(t);
  const { ended } = startWait(t, w, [w.id, "--quiet", "2", "--timeout", "60"]);
  await keepChanging(w.file.path, 3000);
  grow(w.file, 3, 2, now());
  const end = await ended;
  assert.equal(end.status, 0, end.stderr);
  assert.match(
    end.stdout,
    new RegExp(
      `^agent-whisker: the Codex session "Measure the raised beds" has not changed for [23] seconds and has 2 new entries since this wait began \\(3 → 5\\); session_read \\{"session":"${w.id}","from":3\\} reads them\\.\\n$`,
    ),
  );
  // A file unchanged for an hour is quiet when the wait begins.
  const old = new Date(Date.now() - 3600_000);
  utimesSync(w.file.path, old, old);
  const quiet = await startWait(t, w, [w.id, "--from", "5", "--quiet", "60", "--json"]).ended;
  assert.equal(quiet.status, 0, quiet.stderr);
  const result = JSON.parse(quiet.stdout) as Record<string, unknown>;
  assert.equal(result.result, "quiet");
  assert.deepEqual(
    {
      session: result.session,
      harness: result.harness,
      title: result.title,
      from: result.from,
      entries: result.entries,
    },
    { session: w.id, harness: "codex", title: "Measure the raised beds", from: 5, entries: 5 },
  );
  assert.ok(typeof result.unchanged === "number" && result.unchanged >= 3599, String(result.unchanged));
  const text = await startWait(t, w, [w.id, "--from", "5", "--quiet", "60"]).ended;
  assert.match(
    text.stdout,
    /has not changed for 36\d\d seconds and has no new entry since this wait began \(5 entries\); session_read \{"session":"[^"]+","tail":1\} reads its last\.\n$/,
  );
});

test("wait: a session still changing at the timeout gives 124 with what it added", async (t) => {
  const w = beds(t);
  const { ended } = startWait(t, w, [w.id, "--quiet", "3", "--timeout", "3"]);
  for (let i = 0; i < 8; i++) {
    await sleep(500);
    if (i === 2) grow(w.file, 3, 1, now());
    else appendFileSync(w.file.path, `${JSON.stringify({ timestamp: now(), type: "event_msg", payload: {} })}\n`);
  }
  const end = await ended;
  assert.equal(end.status, 124, end.stderr);
  assert.match(
    end.stdout,
    /^agent-whisker: the Codex session "Measure the raised beds" was still changing after 3 seconds of waiting and has 1 new entry since this wait began \(3 → 4\); session_read \{"session":"[^"]+","from":3\} reads it\.\n$/,
  );
});

test("wait: --json gives one object instead of the line", async (t) => {
  const w = beds(t);
  const { ended } = startWait(t, w, [w.id, "--json", "--timeout", "20"]);
  await sleep(1200);
  grow(w.file, 3, 1, now());
  const end = await ended;
  assert.equal(end.status, 0, end.stderr);
  const result = JSON.parse(end.stdout) as Record<string, unknown>;
  assert.equal(typeof result.waited, "number");
  delete result.waited;
  assert.deepEqual(result, {
    schema: 1,
    result: "entries",
    session: w.id,
    harness: "codex",
    title: "Measure the raised beds",
    from: 3,
    entries: 4,
  });
});

test("wait: an Antigravity conversation is followed through its database and -wal", async (t) => {
  const w = world(t);
  const garden = dirAt(w.work, "garden");
  const uuid = "a3000000-0000-4000-8000-000000000003";
  const install = join(w.homeDir, ".gemini", "antigravity-cli");
  const path = join(install, "conversations", `${uuid}.db`);
  const at = Date.now() - 600_000;
  writeConversation(path, [
    userStep(at, "Where do the bean poles go?"),
    assistantStep(at + 1000, { reply: "Along the fence." }),
  ]);
  writeSummaries(install, [{ id: uuid, title: "Bean poles", workspace: `file://${garden}` }]);
  sync(w);
  const id = idsByTitle(w)["Bean poles"];
  assert.ok(id !== undefined);
  const { ended } = startWait(t, w, [id, "--quiet", "3", "--timeout", "60"]);
  await keepChanging(path, 3000);
  addSteps(path, [userStep(Date.now(), "And the peas?"), assistantStep(Date.now() + 1, { reply: "Beside them." })]);
  const end = await ended;
  assert.equal(end.status, 0, end.stderr);
  assert.match(
    end.stdout,
    new RegExp(
      `^agent-whisker: the Antigravity session "Bean poles" has not changed for [34] seconds and has 2 new entries since this wait began \\(2 → 4\\); session_read \\{"session":"${id}","from":2\\} reads them\\.\\n$`,
    ),
  );
});

test("wait: it cannot tell, at once, for an unknown or ambiguous session, a file not found or gone", async (t) => {
  const w = beds(t);
  const unknown = await startWait(t, w, ["codex-0000000000000000"]).ended;
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /^error: NoSuchSession: /);
  assert.equal(unknown.stdout, "");
  // A native id that two sources share: the refusal session_read gives.
  claudeSession(w, {
    native: BEDS,
    cwd: w.garden,
    title: "Same id elsewhere",
    entries: 2,
    start: "2026-11-25T08:00:00.000Z",
  });
  sync(w);
  const shared = await startWait(t, w, [BEDS]).ended;
  const read = await new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [MAIN, "sessions", "read", BEDS], {
      env: {
        HOME: w.homeDir,
        USERPROFILE: w.homeDir,
        AGENT_WHISKER_HOME: w.store,
        AGENT_WHISKER_RERANK: "off",
        PATH: "/usr/bin:/bin",
      },
    });
    let err = "";
    child.stderr.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    child.on("close", () => resolve(err));
  });
  assert.equal(shared.status, 1);
  assert.match(read, /^error: NoSuchSession: /);
  assert.equal(shared.stderr, read);
  // Its roots from another environment: the file is not under them.
  const elsewhere = await startWait(t, w, [w.id], { CODEX_HOME: dirAt(w.root, "other-codex") }).ended;
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /^error: NoSource: /);
  assert.ok(elsewhere.ms < 20_000);
  // The file is removed while the wait runs, once it has had time to start and find the file (longer on Windows,
  // where Node and the CLI start more slowly, most of all beside the other test files).
  const { ended } = startWait(t, w, [w.id, "--timeout", "60"]);
  await sleep(process.platform === "win32" ? 5000 : 1200);
  rmSync(w.file.path);
  const gone = await ended;
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /^error: SourceGone: /);
  assert.equal(gone.stdout, "");
  assert.ok(gone.ms < 20_000, `ended after ${gone.ms} ms`);
});

test("wait: SIGTERM and SIGINT end it with nothing on stdout", { skip: KILL_RUNS_NO_HANDLER }, async (t) => {
  const w = beds(t);
  for (const [signal, status] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    const { child, ended } = startWait(t, w, [w.id, "--timeout", "60"]);
    // Time for the process to start and listen; a signal before that ends it by Node's default, not by the wait.
    await sleep(3000);
    child.kill(signal);
    const end = await ended;
    assert.equal(end.status, status, `${signal}: ${end.stderr}`);
    assert.equal(end.stdout, "");
    assert.equal(end.stderr, "");
    assert.ok(end.ms < 20_000);
  }
});

/** Holds the service lock in this process, as a running service does, until the test ends. */
function serviceRunning(t: TestContext, w: World): void {
  const paths = servicePaths(w.store);
  mkdirSync(paths.run, { recursive: true, mode: 0o700 });
  const lock = tryServiceLock(paths);
  assert.ok(lock !== null);
  t.after(() => releaseServiceLock(lock));
}

test("wait --new: an unknown --harness is a usage error naming every program and the value", async (t) => {
  const w = beds(t);
  const end = await startWait(t, w, ["--new", "--harness", "cursor", "--cwd", w.garden, "--timeout", "2"]).ended;
  assert.equal(end.status, 2, end.stderr);
  assert.ok(
    end.stderr.startsWith("error: Usage: --harness must be one of claude, codex, pi, antigravity, dsh, got 'cursor'\n"),
    end.stderr,
  );
  assert.equal(end.stdout, "");
});

test("wait --new: refused at once without a running service", async (t) => {
  const w = beds(t);
  const end = await startWait(t, w, ["--new", "--cwd", w.garden, "--timeout", "60"]).ended;
  assert.equal(end.status, 1);
  assert.match(end.stderr, /^error: ServiceNotRunning: /);
  assert.ok(end.ms < 20_000);
});

function startNewWait(t: TestContext, w: World & { garden: string }, harness?: string) {
  serviceRunning(t, w);
  const timeout = 10;
  let time = Date.now();
  const host = fakeHost({ homeDir: w.homeDir, env: { AGENT_WHISKER_HOME: w.store }, now: () => time });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = cli(host, [
    "sessions",
    "wait",
    "--new",
    "--cwd",
    w.garden,
    "--timeout",
    String(timeout),
    ...(harness ? ["--harness", harness] : []),
  ]);
  return async () => {
    sync(w);
    time += timeout * 1000;
    t.mock.timers.tick(timeout * 1000);
    const end = await result;
    assertConfined(host, w.root);
    return end;
  };
}

test("wait --new: names a main session that began here, not an old one collected late or a subagent", async (t) => {
  const w = beds(t);
  const finish = startNewWait(t, w);
  const start = now();
  claudeSession(w, {
    native: "3d3d3d3d-0000-4000-8000-00000000003d",
    cwd: w.garden,
    title: "Copied in late",
    entries: 2,
    start: "2026-10-01T08:00:00.000Z",
  });
  claudeSession(w, {
    native: "3d3d3d3d-0000-4000-8000-00000000003d",
    agent: "b2",
    cwd: w.garden,
    title: "A subagent now",
    entries: 2,
    start,
  });
  codexSession(w, {
    native: "4e4e4e4e-0000-4000-8000-00000000004e",
    cwd: w.garden,
    title: "Review the bed layout",
    entries: 2,
    start,
  });
  const end = await finish();
  assert.equal(end.code, 0, end.stderr);
  const id = idsByTitle(w)["Review the bed layout"];
  assert.equal(
    end.stdout,
    `agent-whisker: a new Codex session "Review the bed layout" in this directory has 2 entries; session_read {"session":"${id}","from":0} reads them.\n`,
  );
});

test("wait --new: --harness keeps to one program, and the timeout gives 124", async (t) => {
  const w = beds(t);
  const finish = startNewWait(t, w, "pi");
  codexSession(w, {
    native: "4e4e4e4e-0000-4000-8000-00000000004e",
    cwd: w.garden,
    title: "Not pi",
    entries: 2,
    start: now(),
  });
  const end = await finish();
  assert.equal(end.code, 124, end.stderr);
  assert.equal(
    end.stdout,
    `agent-whisker: no new pi session in this directory after 10 seconds of waiting; session_search ${JSON.stringify({ cwd: w.garden })} lists the sessions there.\n`,
  );
});

test("wait --new: past three new sessions, one line counts the rest and names the call with the wait's directory", async (t) => {
  const w = beds(t);
  const finish = startNewWait(t, w);
  const start = now();
  for (const n of [1, 2, 3, 4]) {
    codexSession(w, {
      native: `5f5f5f5f-0000-4000-8000-00000000005${n}`,
      cwd: w.garden,
      title: `Sow row ${n}`,
      entries: 2,
      start,
    });
  }
  const end = await finish();
  assert.equal(end.code, 0, end.stderr);
  const lines = end.stdout.split("\n");
  assert.equal(lines.length, 5, end.stdout);
  assert.equal(
    lines[3],
    `agent-whisker: 1 more new session in this directory; session_search ${JSON.stringify({ cwd: w.garden })} lists them with the others, newest first.`,
  );
});
