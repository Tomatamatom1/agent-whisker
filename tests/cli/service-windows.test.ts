// The on-demand service on Windows, through the made-up Windows machine (fake-machine.ts's windowsHost): who starts
// it (nudge, the MCP server's start, `service install`), `service uninstall` and the version restart through the stop
// file, the install step's check and plan, and doctor's three states of the service row. Starts are recorded, never
// run. The last test starts a real detached service and runs on real Windows only.
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { type TestContext, test } from "node:test";
import cliManifest from "../../packages/cli/package.json" with { type: "json" };
import { wrapperPathOf } from "../../packages/cli/src/install/external.ts";
import { initStore, nudgeStore, systemHost } from "../../packages/core/src/index.ts";
import { ensureService, serviceStatus } from "../../packages/service/src/index.ts";
import { startChild } from "../core/store-helpers.ts";
import type { FakeHost } from "../helpers/fake-host.ts";
import { indexed, ingest, until } from "../service/helpers.ts";
import { fakeMachine, guardRealEnvironment, installJson, machineCli, windowsHost } from "./fake-machine.ts";

/** A Windows machine with the launcher and the data directory in place. */
async function ready(t: TestContext, overrides: Parameters<typeof windowsHost>[1] = {}) {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = windowsHost(machine, overrides);
  const applied = await installJson(host, ["--apply", "wrapper,init"]);
  assert.equal(applied.code, 0, JSON.stringify(applied.steps.filter((step) => step.status === "failed")));
  const home = join(machine.homeDir, ".agent-whisker");
  const launcher = join(machine.homeDir, ".local", "bin", "agent-whisker.mjs");
  return { machine, host, home, launcher };
}

/** The one start ensure records: the running Node, the launcher, the home directory as cwd, run/service.log as the log. */
function expectedStart(host: FakeHost, launcher: string, home: string) {
  return {
    command: host.execPath,
    args: [launcher, "service", "run"],
    options: { cwd: host.homeDir, log: join(home, "run", "service.log") },
  };
}

/**
 * Holds the service lock like a running service until the test ends; writes service.json as that service, with any
 * other field state gives (lastError, lastSessions).
 */
function runningService(
  t: TestContext,
  home: string,
  state: { startedMs: number; version?: string } & Record<string, unknown>,
): void {
  mkdirSync(join(home, "run"), { recursive: true });
  writeFileSync(
    join(home, "run", "service.json"),
    `${JSON.stringify({ pid: 4242, lastRunMs: null, lastResult: null, lastError: null, ...state })}\n`,
  );
  const lock = join(home, "run", "service.lock");
  closeSync(openSync(lock, "a", 0o600));
  const db = new DatabaseSync(lock, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  t.after(() => db.close());
}

const doctorRow = async (host: FakeHost, id: string) => {
  const checks = (
    JSON.parse((await machineCli(host, ["doctor", "--json"])).stdout) as {
      checks: { id: string; status: string; detail: string }[];
    }
  ).checks;
  return checks.find((check) => check.id === id) ?? assert.fail(id);
};

test("nudge on Windows starts the service when it is not running, and reports whether it is running yet", async (t: TestContext) => {
  const { machine, host, home, launcher } = await ready(t);
  const nudged = await machineCli(host, ["nudge", "--json"]);
  assert.equal(nudged.code, 0);
  assert.deepEqual(JSON.parse(nudged.stdout), { schema: 1, nudged: true, running: false });
  assert.deepEqual(host.started, [expectedStart(host, launcher, home)]);
  assert.equal(host.started[0]?.args[0], wrapperPathOf(host), "the service package builds the path the CLI does");

  const refusing = windowsHost(machine, { startsDetached: false });
  const failed = await machineCli(refusing, ["nudge", "--json"]);
  assert.deepEqual(
    [failed.code, JSON.parse(failed.stdout)],
    [0, { schema: 1, nudged: true, running: false }],
    "a failed start changes nothing",
  );

  const mac = machine.host();
  assert.equal((await machineCli(mac, ["nudge"])).code, 0);
  assert.deepEqual(mac.started, [], "on macOS a nudge starts nothing");
});

test("nudge starts nothing when the lock is held or the data directory is not initialised", async (t: TestContext) => {
  const { host, home } = await ready(t);
  runningService(t, home, { startedMs: Date.now() + 60_000, version: cliManifest.version });
  await machineCli(host, ["nudge"]);
  assert.deepEqual(host.started, []);

  guardRealEnvironment(t);
  const bare = windowsHost(fakeMachine(t));
  const result = await machineCli(bare, ["nudge", "--json"]);
  assert.deepEqual([result.code, JSON.parse(result.stdout), bare.started], [0, { schema: 1, nudged: false }, []]);
});

/** Runs `mcp` with a standard input that ends at once, so the server returns. */
async function startMcp(host: FakeHost): Promise<number> {
  const real = Object.getOwnPropertyDescriptor(process, "stdin");
  Object.defineProperty(process, "stdin", { value: Readable.from([]), configurable: true });
  try {
    return (await machineCli(host, ["mcp"])).code;
  } finally {
    if (real !== undefined) Object.defineProperty(process, "stdin", real);
  }
}

test("the MCP server's start on Windows starts the service; on macOS it does not", async (t: TestContext) => {
  const { machine, host, home, launcher } = await ready(t);
  assert.equal(await startMcp(host), 0);
  assert.deepEqual(host.started, [expectedStart(host, launcher, home)]);
  const mac = machine.host();
  assert.equal(await startMcp(mac), 0);
  assert.deepEqual(mac.started, []);
});

test("service install, ensure and uninstall on Windows", async (t: TestContext) => {
  const { machine, host, launcher } = await ready(t);
  const installed = await machineCli(host, ["service", "install"]);
  assert.equal(installed.code, 0);
  assert.match(installed.stdout, /started the service; nothing is installed on Windows: it starts when it is needed/);
  assert.equal(host.started.length, 1);
  assert.match((await machineCli(host, ["service", "uninstall"])).stdout, /the service is not running; nothing to do/);

  const holder = startChild(t, "stop-file-holder.ts", [join(machine.homeDir, ".agent-whisker")], {
    lifetimeMs: 20_000,
  });
  await holder.waitForLine((line) => line === "holding", 5_000);
  assert.match((await machineCli(host, ["service", "install"])).stdout, /the service is running; nothing is installed/);
  assert.equal(host.started.length, 1, "nothing is started over a running service");
  assert.match((await machineCli(host, ["service", "uninstall"])).stdout, /stopped the service/);
  await holder.exited;

  rmSync(launcher);
  const missing = await machineCli(host, ["service", "install"]);
  assert.equal(missing.code, 1);
  assert.match(
    missing.stderr,
    /NoWrapper: the launcher .* does not exist; write it first with agent-whisker install --apply wrapper/,
  );
  assert.equal(host.started.length, 1, "no launcher: nothing started");
  assert.match(
    (await machineCli(host, ["service", "ensure"])).stdout,
    /the launcher does not exist; run: agent-whisker install --apply wrapper/,
  );
});

test("the install step on Windows passes when the launcher exists and the service is not stale, and restarts a stale one", async (t: TestContext) => {
  const { host, home, launcher } = await ready(t);
  const idle = await installJson(host, ["--dry-run"]);
  assert.equal(idle.byId.service?.status, "ok", `${idle.byId.service?.detail}`);
  assert.match(idle.byId.service?.detail ?? "", /nothing is installed for the service on Windows/);

  // A service that started before the launcher was written, and one of another version.
  const long = new Date(Date.now() - 3_600_000);
  utimesSync(launcher, long, long);
  runningService(t, home, { startedMs: Date.now() - 7_200_000 });
  const plan = await installJson(host, ["--dry-run"]);
  assert.equal(plan.byId.service?.status, "pending");
  assert.match(plan.byId.service?.detail ?? "", /started before .* was written/);
  assert.deepEqual(plan.byId.service?.commands, [
    ["agent-whisker", "service", "uninstall"],
    ["agent-whisker", "service", "ensure"],
  ]);
});

test("the install step's restart stops the stale service by the stop file and starts it again", async (t: TestContext) => {
  const { host, home, launcher } = await ready(t);
  const long = new Date(Date.now() - 3_600_000);
  utimesSync(launcher, long, long);
  mkdirSync(join(home, "run"), { recursive: true });
  writeFileSync(
    join(home, "run", "service.json"),
    `${JSON.stringify({ pid: 1, startedMs: Date.now() - 7_200_000, lastRunMs: null, lastResult: null, lastError: null })}\n`,
  );
  const holder = startChild(t, "stop-file-holder.ts", [home], { lifetimeMs: 20_000 });
  await holder.waitForLine((line) => line === "holding", 5_000);
  const applied = await installJson(host, ["--apply", "service"]);
  assert.equal(applied.byId.service?.status, "applied", `${applied.byId.service?.detail}`);
  assert.deepEqual(host.started, [expectedStart(host, launcher, home)]);
  await holder.exited;
});

test("doctor's service row on Windows: running, idle (ok, not a warning) and stale", async (t: TestContext) => {
  const { host, home, launcher } = await ready(t);
  const idle = await doctorRow(host, "service");
  assert.equal(idle.status, "ok");
  assert.equal(idle.detail, "not running; it starts at the next nudge or when a program starts the MCP server");

  const long = new Date(Date.now() - 3_600_000);
  utimesSync(launcher, long, long);
  runningService(t, home, { startedMs: Date.now() - 60_000, version: cliManifest.version });
  const running = await doctorRow(host, "service");
  assert.equal(running.status, "ok", running.detail);
  assert.match(
    running.detail,
    new RegExp(`running \\(pid 4242, version ${cliManifest.version.replaceAll(".", "\\.")}\\)`),
  );

  writeFileSync(
    join(home, "run", "service.json"),
    `${JSON.stringify({ pid: 4242, startedMs: Date.now() - 60_000, lastRunMs: null, lastResult: null, lastError: null, version: "0.0.1" })}\n`,
  );
  const stale = await doctorRow(host, "service");
  assert.equal(stale.status, "warn");
  assert.match(
    stale.detail,
    /runs version 0\.0\.1 of agent-whisker.*restart it with: agent-whisker install --apply service/,
  );
});

// The last round's failures, from service.json: a session half that failed warns even when the service is not running
// (the row is otherwise ok then), and a failed document half beside a running service; each gives the code, the
// message on one line and the local time, and names run/service.log. A healthy last round leaves the row as it was.
test("doctor's service row on Windows warns when the last round failed, running or not", async (t: TestContext) => {
  const { host, home, launcher } = await ready(t);
  const at = Date.UTC(2026, 10, 28, 12, 34, 56, 789);
  const local = localText(at);
  const log = join(home, "run", "service.log");
  mkdirSync(join(home, "run"), { recursive: true });
  const stopped = { pid: 1, startedMs: at - 60_000, lastRunMs: at, lastResult: null, lastError: null, lastRoundMs: 9 };
  writeFileSync(
    join(home, "run", "service.json"),
    `${JSON.stringify({ ...stopped, lastSessions: { atMs: at, files: 1, parsed: 1, removed: 0, unchanged: 0, missing: [] } })}\n`,
  );
  const healthy = await doctorRow(host, "service");
  assert.deepEqual(
    { status: healthy.status, detail: healthy.detail },
    { status: "ok", detail: "not running; it starts at the next nudge or when a program starts the MCP server" },
  );
  writeFileSync(
    join(home, "run", "service.json"),
    `${JSON.stringify({ ...stopped, lastSessions: { atMs: at, error: { code: "Busy", message: "sessions.db\nstayed locked" } } })}\n`,
  );
  const idle = await doctorRow(host, "service");
  assert.equal(idle.status, "warn");
  assert.equal(
    idle.detail,
    `not running; it starts at the next nudge or when a program starts the MCP server; collecting sessions failed at ${local} with Busy: sessions.db stayed locked; see ${log}`,
  );

  const long = new Date(Date.now() - 3_600_000);
  utimesSync(launcher, long, long);
  runningService(t, home, {
    startedMs: Date.now() - 60_000,
    version: cliManifest.version,
    lastError: { code: "Corrupt", message: "index.db is damaged", atMs: at },
  });
  const running = await doctorRow(host, "service");
  assert.equal(running.status, "warn");
  assert.equal(
    running.detail,
    `the service is running (pid 4242, version ${cliManifest.version}); the last round failed at ${local} with Corrupt: index.db is damaged; see ${log}`,
  );
});

/** Unix milliseconds as doctor gives a time, local and to the second: `2026-11-28 20:34:56`. */
function localText(ms: number): string {
  const at = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

// What a made-up machine cannot show: a real detached service started by ensure, windowless and without pipes, indexes
// a made-up note and stops by the stop file, leaving no process. The store is made up under os.tmpdir(). The service's
// pid comes from this store's own run/service.json; the finally block ends exactly that pid if it is still alive after
// the deadline, never a process by name. Every wait is counted: 300 looks of 100 ms at most.
test("on real Windows ensure starts a detached service that indexes a note and stops by the stop file", {
  skip: process.platform !== "win32" && "real Windows only",
}, async (t: TestContext) => {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const home = join(machine.root, "real store");
  const homeDir = join(machine.root, "real home");
  mkdirSync(homeDir, { recursive: true });
  const env = {
    AGENT_WHISKER_HOME: home,
    AGENT_WHISKER_RERANK: "off",
    AGENT_WHISKER_KEYSTORE: `file:${join(machine.root, "keys")}`,
  };
  initStore({ home, deviceId: "on-demand-test" });
  const maker = windowsHost(machine, { homeDir, execPath: process.execPath, nodeVersion: process.versions.node, env });
  const written = await installJson(maker, ["--apply", "wrapper"]);
  assert.equal(written.byId.wrapper?.status, "applied", `${written.byId.wrapper?.detail}`);
  const real = Object.freeze({ ...systemHost(), homeDir, env: { ...process.env, ...env } });
  // The caller's working directory is a folder of its own; a process that kept it would stop its removal.
  const project = join(machine.root, "a project");
  mkdirSync(project);
  const startedIn = process.cwd();
  let pid: number | null = null;
  try {
    process.chdir(project);
    const began = performance.now();
    assert.deepEqual(ensureService(real), { status: "started" });
    const returned = performance.now() - began;
    process.chdir(startedIn);
    console.log(`ensure returned in ${returned.toFixed(0)} ms`);
    assert.ok(returned < 1000, `the parent returned in ${returned} ms`);
    for (let look = 0; look < 300 && pid === null; look++) {
      try {
        pid = (JSON.parse(readFileSync(join(home, "run", "service.json"), "utf8")) as { pid: number }).pid;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.notEqual(pid, null, "the service wrote service.json within 30 s");
    assert.notEqual(pid, process.pid);
    assert.deepEqual(ensureService(real), { status: "running" }, "a second ensure starts nothing");
    // The service is up and does not hold the caller's folder: Windows refuses to remove a process's working directory.
    try {
      rmdirSync(project);
      console.log("removing the caller's folder while the service runs: succeeded");
    } catch (error) {
      console.log(`removing the caller's folder while the service runs: ${(error as NodeJS.ErrnoException).code}`);
      throw error;
    }
    ingest(home, "on-demand-note");
    nudgeStore({ home, nowMs: Date.now() });
    await until(() => indexed(home) === 1, "the detached service to index the note");
    const asked = performance.now();
    writeFileSync(join(home, "run", "stop"), "");
    for (let look = 0; look < 300 && alive(pid); look++) await new Promise((resolve) => setTimeout(resolve, 100));
    console.log(`the stop file took ${(performance.now() - asked).toFixed(0)} ms to end the process`);
    assert.equal(alive(pid), false, "the process is gone");
    assert.equal(existsSync(join(home, "run", "stop")), false);
    // The service's own lines went to run/service.log, as under launchd.
    const lines = readFileSync(join(home, "run", "service.log"), "utf8")
      .split("\n")
      .filter((line) => line !== "");
    console.log(
      `service.log first lines: ${lines
        .slice(0, 2)
        .map((line) => line.replaceAll(home, "<store>"))
        .join(" | ")}`,
    );
    assert.match(lines[0] ?? "", /^\d{4}-\d\d-\d\dT[\d:.]+Z agent-whisker service started: pid \d+, home /);
    assert.match(lines.at(-1) ?? "", / agent-whisker service stopped$/);
  } finally {
    process.chdir(startedIn);
    // A service that came up after the wait ended must not be left running: look once more, counted, and end that pid.
    for (let look = 0; look < 50 && pid === null; look++) {
      try {
        pid = (JSON.parse(readFileSync(join(home, "run", "service.json"), "utf8")) as { pid: number }).pid;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (pid !== null && alive(pid)) process.kill(pid);
  }
  for (let look = 0; look < 50 && serviceStatus(real).running; look++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(serviceStatus(real).running, false, "the service lock is free at the end");
});

/** Whether a process with this pid exists (signal 0 only asks). */
function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
