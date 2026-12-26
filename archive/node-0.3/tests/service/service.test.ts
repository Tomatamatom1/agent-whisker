// Tests background service lifecycle, launch-agent management, and CLI service/nudge behavior.
// Covers service runtime/launch-agent modules and CLI service/nudge commands.
// Homes and stores are temporary; cleanup stops and awaits services before directory removal.
// Fake commands answer launchctl/id without running them. Lock tests use real SQLite locks and children
// with forced-exit deadlines; host-only tests never start real processes.
// Waits are bounded, each runService is stopped and awaited, and tests kill/await children before cleanup.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import cliManifest from "../../packages/cli/package.json" with { type: "json" };
import { agentsSetting, nudgePath, nudgeStore, rebuildDerived, StoreError } from "../../packages/core/src/index.ts";
import * as service from "../../packages/service/src/index.ts";
import { assertConfined, assertExit, type CliResult, cli, fileAt, jsonOf, snapshotTree } from "../cli/cli-helpers.ts";
import { startChild } from "../core/store-helpers.ts";
import type { FakeHost } from "../helpers/fake-host.ts";
import { activeTimers, indexed, ingest, pause, setup, state, until } from "./helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const LAUNCH_AGENT = process.platform === "win32" && "the service is installed as a LaunchAgent, on macOS only for now";

/** The agent list of the services this file starts without setup's start: every program. */
const EVERY_PROGRAM = agentsSetting(undefined);

/** assert.rejects/assert.throws validator requiring StoreError with the given code. */
function storeError(code: string) {
  return (error: unknown) => error instanceof StoreError && error.code === code;
}

/**
 * Make derived/state.db look rebuilt by a newer agent-whisker (its user_version one above this code's) and return a
 * function that puts the version back. Between ticks the service holds no handle, so its next round meets the file.
 */
function newerState(home: string): () => void {
  const path = join(home, "derived", "state.db");
  const db = new DatabaseSync(path);
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  db.exec(`PRAGMA user_version = ${version + 1}`);
  db.close();
  return () => {
    const back = new DatabaseSync(path);
    back.exec(`PRAGMA user_version = ${version}`);
    back.close();
  };
}

/** assert.throws validator requiring ServiceError with the given code and matching description. */
function serviceError(code: service.ServiceErrorCode, pattern: RegExp) {
  return (error: unknown) => {
    assert.ok(error instanceof service.ServiceError, `expected ServiceError ${code}, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    assert.match(error.message, pattern);
    return true;
  };
}

// Only one service may run. An uninitialized store throws NotAStore before locking or creating run/.
// A second runService immediately returns already-running without work, file changes, or logs;
// status/ensure report running without external commands, and run/ has mode 0700.
// Stopping releases the lock and all timers so another service can start.
// A separately held real SQLite lock also means already-running; SIGKILL releases it without PID checks or stale-lock cleanup.
test("a second service exits at once", { timeout: 30_000 }, async (t: TestContext) => {
  const missing = setup(t, { initialised: false });
  await assert.rejects(service.runService(missing.host(), { agents: EVERY_PROGRAM }), storeError("NotAStore"));
  assert.equal(existsSync(missing.home), false, "an uninitialised home is not created");

  const env = setup(t);
  const host = env.host();
  const run = join(env.home, "run");
  const timersBefore = activeTimers();
  const first = env.start(host);
  // runService acquires its lock and finishes setup synchronously before returning, so no wait is needed. Windows has
  // no POSIX modes.
  if (process.platform !== "win32") assert.equal(statSync(run).mode & 0o777, 0o700, "run/ is created 0700");
  const before = readFileSync(join(run, "service.json"), "utf8");
  const logLines = host.stderr.length;
  const started = performance.now();
  assert.equal(await service.runService(host, { agents: EVERY_PROGRAM }), "already-running");
  assert.ok(performance.now() - started < 1_000, "the second service does not wait for the lock");
  assert.equal(readFileSync(join(run, "service.json"), "utf8"), before, "the second service writes no state");
  assert.equal(host.stderr.length, logLines, "the second service writes no log line");
  assert.deepEqual(service.serviceStatus(host), { initialised: true, running: true, state: JSON.parse(before) });
  assert.deepEqual(service.ensureService(host), { status: "running" });
  assert.deepEqual(host.calls, [], "a running service never needs launchctl");
  assert.equal(await first.stop(), "stopped");
  assert.equal(activeTimers(), timersBefore, "a stopped service leaves no timer behind");
  assert.equal(service.serviceStatus(host).running, false, "stopping releases the lock");
  const again = env.start(host);
  assert.equal(service.serviceStatus(host).running, true);
  assert.equal(await again.stop(), "stopped");

  // The child independently opens BEGIN EXCLUSIVE; kill and await it inside the test before continuing or deleting directories.
  const child = startChild(t, "service-lock-holder.ts", [env.home], { lifetimeMs: 15_000 });
  try {
    await child.waitForLine((line) => line === "holding", 5_000);
    assert.equal(service.serviceStatus(host).running, true, "another process holding the lock counts as running");
    assert.equal(await service.runService(host, { agents: EVERY_PROGRAM }), "already-running");
    child.proc.kill("SIGKILL");
    assert.deepEqual(await child.exited, { code: null, signal: "SIGKILL" });
    assert.equal(service.serviceStatus(host).running, false, "the system released the lock of the killed process");
    const afterDeath = env.start(host);
    assert.equal(service.serviceStatus(host).running, true);
    assert.equal(await afterDeath.stop(), "stopped");
  } finally {
    if (child.alive()) child.proc.kill("SIGKILL");
    await child.exited;
  }
  assert.deepEqual(
    readdirSync(run).filter((name) => name.endsWith(".tmp")),
    [],
    "no temporary file is left behind",
  );
});

// Run once immediately at startup, recording lastRunMs and this process's pid.
// With a long idle interval and no nudge, ten ticks must leave a new document unindexed and service.json unchanged.
// A nudge indexes it within a bounded wait, records syncIndex's result, and is consumed exactly once.
// Successful rounds are silent: only started/stopped logs, no stdout.
// Without nudges, idle expiry also runs a round, no earlier than idleMs despite shorter ticks.
// nudge uses host.now(); uninitialized stores return false without writes.
// nudgeService and core.nudgeStore touch the same nudgePath, so core nudges used by pi must trigger the service too.
test("a nudge makes the service index what was just ingested", { timeout: 30_000 }, async (t: TestContext) => {
  const env = setup(t);
  const host = env.host();
  const running = env.start(host);
  const initial = state(env.home);
  assert.equal(initial.pid, process.pid);
  assert.ok(initial.lastRunMs !== null && initial.lastRunMs >= initial.startedMs, "the first round runs at start");
  assert.equal(initial.lastError, null);
  ingest(env.home, "nudged");
  await pause(200);
  assert.equal(indexed(env.home), 0, "without a nudge the service does no work at each tick");
  assert.deepEqual(state(env.home), initial);
  assert.equal(service.nudgeService(host), true);
  await until(() => indexed(env.home) === 1, "the nudged service to index the new document");
  const nudged = state(env.home);
  assert.deepEqual(nudged.lastResult, { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.ok((nudged.lastRunMs ?? 0) > (initial.lastRunMs ?? 0), "lastRunMs moves to the nudged round");
  assert.equal(nudged.lastError, null);
  assert.equal(nudged.startedMs, initial.startedMs);
  await pause(200);
  assert.deepEqual(state(env.home), nudged, "one change of the nudge time is worked on once");
  // Nudge through core alone; the service watches the same file and must run a round.
  ingest(env.home, "nudged by core");
  assert.equal(nudgeStore({ home: env.home, nowMs: Date.now() }), true);
  await until(() => indexed(env.home) === 2, "the service to answer a nudge made through core");
  assert.deepEqual(state(env.home).lastResult, { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.equal(await running.stop(), "stopped");
  assert.equal(host.stderr.filter((line) => line.includes("agent-whisker service started")).length, 1);
  assert.equal(host.stderr.filter((line) => line.includes("agent-whisker service stopped")).length, 1);
  assert.equal(host.stderr.length, 2, "successful rounds write no log line");
  assert.deepEqual(host.stdout, [], "the service writes nothing to standard output");

  const idle = setup(t);
  const idleHost = idle.host();
  const idleRun = idle.start(idleHost, { idleMs: 300 });
  const firstRun = state(idle.home).lastRunMs ?? Number.NaN;
  ingest(idle.home, "idle");
  await until(() => indexed(idle.home) === 1, "the idle deadline to index without a nudge");
  const afterIdle = state(idle.home);
  assert.ok(
    (afterIdle.lastRunMs ?? 0) - firstRun >= 300,
    `the idle round ran ${(afterIdle.lastRunMs ?? 0) - firstRun} ms after the first, not before idleMs`,
  );
  assert.deepEqual(afterIdle.lastResult, { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.equal(existsSync(join(idle.home, "run", "nudge")), false, "no nudge was involved");
  assert.equal(await idleRun.stop(), "stopped");

  const missing = setup(t, { initialised: false });
  assert.equal(service.nudgeService(missing.host()), false);
  assert.equal(existsSync(missing.home), false, "nudging an uninitialised home creates nothing");
  const atMs = 1_800_000_000_123;
  assert.equal(nudgePath(env.home), join(env.home, "run", "nudge"));
  assert.equal(service.nudgeService(env.host({ now: () => atMs })), true);
  assert.ok(Math.abs(statSync(nudgePath(env.home)).mtimeMs - atMs) < 1, "nudgeService sets nudgePath to host.now()");
});

// Round failures must not stop the service. MaintenanceInProgress records lastError, retains last successful
// lastResult, and clears the error after maintenance ends and the next round succeeds, which logs that it recovered.
// A corrupt index records Corrupt but leaves the service alive; rebuildDerived can acquire the exclusive lock
// between ticks, repair it, and allow catch-up. No store handle is held between ticks.
// A state.db that a newer version rebuilt still lets the service start and record StoreTooNew; pre-lock validation
// rejects only NotAStore.
// Non-StoreError failures propagate, whether during setup or the loop, and release the service lock;
// loop failures also log a stack trace.
test("the service keeps running through maintenance and a corrupt store", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  const host = env.host();
  ingest(env.home, "recoverable");
  const running = env.start(host);
  const successful = state(env.home).lastResult;
  assert.deepEqual(successful, { added: 1, replaced: 0, removed: 0, failed: 0 });

  const maintainer = startChild(t, "maintainer.ts", [env.home, "1000", "3000", "alone"], { lifetimeMs: 10_000 });
  try {
    await maintainer.waitForLine((line) => line === "holding", 5_000);
    assert.equal(service.nudgeService(host), true, "a nudge works during maintenance");
    await until(() => state(env.home).lastError?.code === "MaintenanceInProgress", "the maintenance error");
    assert.equal(service.serviceStatus(host).running, true);
    assert.deepEqual(state(env.home).lastResult, successful, "a failed round keeps the last successful result");
    assert.equal((await maintainer.exited).code, 0);
  } finally {
    if (maintainer.alive()) maintainer.proc.kill("SIGKILL");
    await maintainer.exited;
  }
  service.nudgeService(host);
  await until(() => state(env.home).lastError === null, "a successful round after maintenance");
  assert.equal(service.serviceStatus(host).running, true);

  // No handle holds index.db between ticks, so replace it with a corrupt file.
  const index = join(env.home, "derived", "index.db");
  rmSync(`${index}-wal`, { force: true });
  rmSync(`${index}-shm`, { force: true });
  writeFileSync(index, "not a SQLite database");
  service.nudgeService(host);
  await until(() => state(env.home).lastError?.code === "Corrupt", "the corrupt index error");
  assert.equal(service.serviceStatus(host).running, true);
  assert.ok((state(env.home).lastError?.atMs ?? 0) > 0);
  rebuildDerived({ home: env.home });
  service.nudgeService(host);
  await until(() => state(env.home).lastError === null && indexed(env.home) === 1, "the index after rebuildDerived");
  assert.equal(
    host.stderr.filter((line) => line.includes("service round failed")).length,
    2,
    "each failed round writes one log line when its failure differs from the one before",
  );
  assert.equal(
    host.stderr.filter((line) => / agent-whisker service round succeeded after 1 failed round since \d{4}-/.test(line))
      .length,
    2,
    `the first success after each failure writes one line: ${host.stderr.join("")}`,
  );
  assert.equal(await running.stop(), "stopped");

  let restore = newerState(env.home);
  const firstError = env.start(host);
  assert.equal(state(env.home).lastError?.code, "StoreTooNew", "the first round records the error");
  assert.equal(state(env.home).lastResult, null, "a new service starts without a result");
  assert.equal(service.serviceStatus(host).running, true, "a failing first round keeps the service running");
  restore();
  service.nudgeService(host);
  await until(() => state(env.home).lastError === null, "recovery from a failing first round");
  assert.equal(await firstError.stop(), "stopped");

  // Fail the first post-lock action, writing started: reject and release the lock.
  const brokenHost = env.host();
  brokenHost.err = () => {
    throw new Error("broken diagnostic sink");
  };
  await assert.rejects(service.runService(brokenHost, { tickMs: 20, agents: EVERY_PROGRAM }), /broken diagnostic sink/);
  assert.equal(service.serviceStatus(host).running, false, "a crash at start releases the lock");

  // Fail logging after recording StoreTooNew: the line is best effort, so state is written and the service keeps
  // running; the next round, the store readable again, clears the error.
  const sinkHost = env.host();
  sinkHost.err = (text: string) => {
    if (text.includes("round failed")) throw new Error("broken diagnostic sink");
    sinkHost.stderr.push(text);
  };
  const sinking = env.start(sinkHost);
  let sinkSettled = false;
  sinking.done.then(
    () => (sinkSettled = true),
    () => (sinkSettled = true),
  );
  restore = newerState(env.home);
  service.nudgeService(host);
  await until(() => state(env.home).lastError?.code === "StoreTooNew", "the failure the log could not take");
  restore();
  service.nudgeService(host);
  await until(() => state(env.home).lastError === null, "the round after it");
  assert.equal(sinkSettled, false, "a failure line the log refuses does not end the service");
  assert.equal(await sinking.stop(), "stopped");

  // A failure that is no StoreError in the loop (here an observer's): the promise rejects, the lock releases, and
  // crashed includes a stack.
  const crashHost = env.host();
  let armed = false;
  const observers = {
    index: {
      beforeFinish: () => {
        if (armed) throw new Error("broken observer");
      },
    },
  };
  const crashing = env.start(crashHost, { observers });
  armed = true;
  ingest(env.home, "crashing");
  service.nudgeService(host);
  await assert.rejects(crashing.done, /broken observer/);
  assert.equal(service.serviceStatus(host).running, false, "a crash in the loop releases the lock");
  const crashed = crashHost.stderr.find((line) => line.includes("service crashed"));
  assert.ok(crashed?.includes("broken observer") && crashed.includes("\n    at "), "the log keeps the stack");
});

/** Why the tests named with it are skipped: file modes do not stop Windows or root. */
const NO_MODES =
  process.platform === "win32"
    ? "file modes are not enforced on Windows"
    : process.getuid?.() === 0
      ? "root ignores file modes"
      : false;

// A store the file system will not let the round write (here a read-only derived/) is StorageFailed: recorded in
// lastError like any StoreError, the service keeps running, and the next round, the directory writable again, runs
// and clears it.
test("a round's StorageFailed is recorded in lastError and the next round runs", {
  timeout: 30_000,
  skip: NO_MODES,
}, async (t: TestContext) => {
  const env = setup(t);
  ingest(env.home, "first");
  const host = env.host();
  const running = env.start(host);
  assert.equal(state(env.home).lastError, null);
  const derived = join(env.home, "derived");
  chmodSync(derived, 0o555);
  try {
    service.nudgeService(host);
    await until(() => state(env.home).lastError?.code === "StorageFailed", "the storage failure");
  } finally {
    chmodSync(derived, 0o700);
  }
  assert.doesNotMatch(state(env.home).lastError?.message ?? "", /index repair/);
  assert.equal(service.serviceStatus(host).running, true);
  ingest(env.home, "second");
  service.nudgeService(host);
  await until(() => state(env.home).lastError === null && indexed(env.home) === 2, "the next round");
  assert.equal(await running.stop(), "stopped");
});

// A failed round whose own error path cannot write the state file (run/ read-only here; a full disk does the same)
// keeps the service running: the error is kept in memory, the log gets its line, and the next round that can write
// records it. The failure was kept, not lost: the same failure is not logged again, and the success after it counts
// both rounds.
test("a failed round whose state file cannot be written keeps the service running", {
  timeout: 30_000,
  skip: NO_MODES,
}, async (t: TestContext) => {
  const env = setup(t);
  ingest(env.home, "kept");
  const host = env.host();
  // The nudge file must exist before run/ is made read-only; the startup round takes this nudge.
  assert.equal(service.nudgeService(host), true);
  const running = env.start(host);
  let settled = false;
  running.done.then(
    () => (settled = true),
    () => (settled = true),
  );
  const run = join(env.home, "run");
  const restore = newerState(env.home);
  chmodSync(run, 0o555);
  try {
    service.nudgeService(host);
    await until(
      () => host.stderr.some((line) => line.includes("service round failed: StoreTooNew")),
      "the failure's log line",
    );
    await pause(100);
    assert.equal(settled, false, "the service is still running");
    assert.equal(state(env.home).lastError, null, "the state file could not be written");
  } finally {
    chmodSync(run, 0o700);
  }
  service.nudgeService(host);
  await until(() => state(env.home).lastError?.code === "StoreTooNew", "the next round's state");
  restore();
  service.nudgeService(host);
  await until(() => state(env.home).lastError === null, "the round after the store is readable");
  assert.equal(host.stderr.filter((line) => line.includes("service round failed")).length, 1);
  assert.match(host.stderr.join(""), /service round succeeded after 2 failed rounds since /);
  assert.equal(settled, false);
  assert.equal(await running.stop(), "stopped");
});

/**
 * Fake launchd via fakeHost fallback for id/launchctl, with no processes. loaded is local test state.
 * setFailure(verb) makes that launchctl subcommand exit 5; unexpected commands assert.
 */
function launchHost(env: ReturnType<typeof setup>) {
  let loaded = false;
  let fail = "";
  const host = env.host({
    fallback(call) {
      if (call.command === "/usr/bin/id" && call.args.join(" ") === "-u") return { stdout: "501\n" };
      assert.equal(call.command, "/bin/launchctl", `unexpected command ${call.command}`);
      const verb = call.args[0];
      if (verb === fail) return { code: 5, stderr: `${verb} failed: 5: Input/output error\n` };
      if (verb === "print") return { code: loaded ? 0 : 113 };
      if (verb === "bootstrap") {
        loaded = true;
        return {};
      }
      if (verb === "bootout") {
        loaded = false;
        return {};
      }
      if (verb === "kickstart") return { code: loaded ? 0 : 113 };
      assert.fail(`unexpected launchctl command ${verb}`);
    },
  });
  return {
    host,
    setLoaded(value: boolean) {
      loaded = value;
    },
    setFailure(verb: string) {
      fail = verb;
    },
  };
}

/** Full expected plist, with independently written escaping; never calls production templates or escape helpers. */
function expectedPlist(homeDir: string, home: string): string {
  const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const wrapper = xml(`${homeDir}/.local/bin/agent-whisker`);
  const log = xml(`${home}/run/service.log`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.agent-whisker.service</string>
  <key>ProgramArguments</key>
  <array>
    <string>${wrapper}</string>
    <string>service</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`;
}

/** Copies host.run records into plain objects including deadlines, exposing wrong paths, extra arguments, or timeout values. */
function calls(host: FakeHost): unknown[] {
  return host.calls.map((call) => ({ ...call, args: [...call.args] }));
}

/** First host.run argument (launchctl verb or id's -u), for order-only comparisons. */
function verbs(host: FakeHost): (string | undefined)[] {
  return host.calls.map((call) => call.args[0]);
}

const ID = (timeoutMs: number) => ({ command: "/usr/bin/id", args: ["-u"], timeoutMs });
const LAUNCHCTL = (args: string[], timeoutMs: number) => ({ command: "/bin/launchctl", args, timeoutMs });
const TARGET = "gui/501/dev.agent-whisker.service";

/** Service source with comment lines removed, used to check that external operations go only through Host. */
function serviceSources(): { file: string; code: string }[] {
  const dir = join(import.meta.dirname, "..", "..", "packages", "service", "src");
  return readdirSync(dir)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => ({
      file,
      code: readFileSync(join(dir, file), "utf8")
        .split("\n")
        .filter((line) => !/^\s*(\/\/|\/\*\*|\*)/.test(line))
        .join("\n"),
    }));
}

// Check plist bytes, including XML escaping of &, <, > in home names; mode 0644 and run/0700 before bootstrap.
// Check absolute id/launchctl paths, argument order, and deadlines for print/bootstrap/bootout/kickstart.
// An identical loaded installation is a no-op: bytes/mtime unchanged, only id and print queried.
// Missing wrapper, uninitialized store, or non-darwin platform must fail without unwanted writes/commands.
// Cover uninstall/ensure variants and retry completion after each launchctl failure.
// All commands are fake; service sources must not use child_process, process.env, or os.homedir.
// All file writes stay in the temporary home.
// Under umask 000 the folders install makes for the plist are 0755 and the plist stays 0644, so no other local user
// can put a LaunchAgent of their own beside it; ~/Library when it exists keeps its mode.
test("under umask 000 install makes ~/Library/LaunchAgents 0755 and leaves an existing ~/Library as it is", {
  skip: LAUNCH_AGENT,
}, (t: TestContext) => {
  const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);
  const install = (env: ReturnType<typeof setup>): void => {
    fileAt(join(env.homeDir, ".local", "bin", "agent-whisker"), "#!/bin/sh\n");
    const host = launchHost(env).host;
    const saved = process.umask(0);
    try {
      assert.equal(service.installService(host).status, "installed");
    } finally {
      process.umask(saved);
    }
  };
  const bare = setup(t);
  install(bare);
  const agents = (env: ReturnType<typeof setup>) => join(env.homeDir, "Library", "LaunchAgents");
  const plist = (env: ReturnType<typeof setup>) => join(agents(env), "dev.agent-whisker.service.plist");
  assert.deepEqual([dirname(agents(bare)), agents(bare), plist(bare)].map(mode), ["755", "755", "644"]);
  const kept = setup(t);
  mkdirSync(join(kept.homeDir, "Library"), { mode: 0o700 });
  install(kept);
  assert.deepEqual([dirname(agents(kept)), agents(kept), plist(kept)].map(mode), ["700", "755", "644"]);
});

test("install, uninstall and ensure only talk to launchctl through the host", {
  skip: LAUNCH_AGENT,
}, async (t: TestContext) => {
  for (const { file, code } of serviceSources()) {
    for (const forbidden of ["child_process", "process.env", "homedir", "node:os"]) {
      assert.ok(
        !code.includes(forbidden),
        `${file} uses ${forbidden}; the service reaches the system only through Host`,
      );
    }
  }

  const env = setup(t, { name: "user&<fixture>" });
  const fake = launchHost(env);
  const host = fake.host;
  const plist = join(env.homeDir, "Library", "LaunchAgents", "dev.agent-whisker.service.plist");
  const run = join(env.home, "run");
  assert.throws(() => service.installService(host), serviceError("NoWrapper", /wrapper/));
  assert.equal(existsSync(plist), false, "no plist without the wrapper");
  assert.deepEqual(host.calls, []);

  fileAt(join(env.homeDir, ".local", "bin", "agent-whisker"), "#!/bin/sh\n");
  assert.equal(existsSync(run), false);
  assert.deepEqual(service.installService(host), { status: "installed", plistPath: plist });
  assert.equal(readFileSync(plist, "utf8"), expectedPlist(env.homeDir, env.home));
  assert.equal(statSync(plist).mode & 0o777, 0o644);
  assert.equal(statSync(run).mode & 0o777, 0o700, "the log directory exists before launchd opens the log");
  assert.deepEqual(calls(host), [
    ID(10_000),
    LAUNCHCTL(["print", TARGET], 10_000),
    LAUNCHCTL(["bootstrap", "gui/501", plist], 10_000),
  ]);

  const installed = snapshotTree(env.homeDir);
  const oldTime = new Date(1_700_000_000_000);
  utimesSync(plist, oldTime, oldTime);
  host.calls.length = 0;
  assert.deepEqual(service.installService(host), { status: "already-installed", plistPath: plist });
  assert.deepEqual(snapshotTree(env.homeDir), installed, "an installed agent is left as it is");
  assert.equal(statSync(plist).mtimeMs, oldTime.getTime(), "a matching loaded plist is not rewritten");
  assert.deepEqual(calls(host), [ID(10_000), LAUNCHCTL(["print", TARGET], 10_000)]);

  // launchAgentState is read-only: after install it reports correct, present, loaded plist; only id/print with 10-second deadlines, no writes.
  host.calls.length = 0;
  assert.deepEqual(service.launchAgentState(host), {
    plistPath: plist,
    installed: true,
    current: true,
    loaded: true,
    foreign: false,
  });
  assert.deepEqual(calls(host), [ID(10_000), LAUNCHCTL(["print", TARGET], 10_000)]);
  assert.deepEqual(snapshotTree(env.homeDir), installed, "launchAgentState writes nothing");

  host.calls.length = 0;
  assert.deepEqual(service.ensureService(host), { status: "kicked" });
  assert.deepEqual(calls(host), [ID(2_000), LAUNCHCTL(["kickstart", TARGET], 2_000)]);

  host.calls.length = 0;
  assert.deepEqual(service.uninstallService(host), { status: "uninstalled", plistPath: plist });
  assert.equal(existsSync(plist), false);
  assert.deepEqual(calls(host), [
    ID(10_000),
    LAUNCHCTL(["print", TARGET], 10_000),
    LAUNCHCTL(["bootout", TARGET], 10_000),
  ]);
  host.calls.length = 0;
  assert.deepEqual(service.uninstallService(host), { status: "not-installed", plistPath: plist });
  assert.deepEqual(calls(host), [ID(10_000), LAUNCHCTL(["print", TARGET], 10_000)], "nothing to boot out");
  // After uninstall, no plist and not loaded.
  assert.deepEqual(service.launchAgentState(host), {
    plistPath: plist,
    installed: false,
    current: false,
    loaded: false,
    foreign: false,
  });
  host.calls.length = 0;
  assert.deepEqual(service.ensureService(host), { status: "not-installed" });
  assert.deepEqual(host.calls, [], "ensure without a plist runs nothing");

  // Existing but unloaded plist: retry bootstrap without rewriting it.
  service.installService(host);
  fake.setLoaded(false);
  host.calls.length = 0;
  assert.equal(service.installService(host).status, "installed");
  assert.deepEqual(verbs(host), ["-u", "print", "bootstrap"]);
  // Changed and loaded: bootout the old definition, write the replacement, then bootstrap. The old one is install's,
  // for another launcher and data directory.
  writeFileSync(plist, expectedPlist(join(env.root, "earlier"), join(env.root, "earlier", "store")));
  // launchAgentState and installService agree on a present, mismatched, loaded plist.
  assert.deepEqual(service.launchAgentState(host), {
    plistPath: plist,
    installed: true,
    current: false,
    loaded: true,
    foreign: false,
  });
  host.calls.length = 0;
  assert.equal(service.installService(host).status, "installed");
  assert.deepEqual(verbs(host), ["-u", "print", "bootout", "bootstrap"]);
  assert.equal(readFileSync(plist, "utf8"), expectedPlist(env.homeDir, env.home));

  // Retrying after each failed step must complete successfully.
  fake.setFailure("bootout");
  assert.throws(
    () => service.uninstallService(host),
    serviceError("Launchd", /bootout gui\/501.* exited with 5: bootout failed/),
  );
  assert.equal(existsSync(plist), true, "a failed bootout keeps the plist for a retry");
  fake.setFailure("");
  fake.setLoaded(false);
  assert.equal(service.uninstallService(host).status, "uninstalled", "a stale unloaded plist is removed");
  fake.setLoaded(true);
  assert.equal(service.uninstallService(host).status, "uninstalled", "a loaded service without a plist is booted out");
  fake.setFailure("bootstrap");
  assert.throws(() => service.installService(host), serviceError("Launchd", /bootstrap/));
  assert.equal(
    readFileSync(plist, "utf8"),
    expectedPlist(env.homeDir, env.home),
    "a failed bootstrap leaves a whole plist",
  );
  fake.setFailure("");
  assert.equal(service.installService(host).status, "installed", "the retry only bootstraps");
  fake.setFailure("kickstart");
  assert.throws(() => service.ensureService(host), serviceError("Launchd", /kickstart .*service install/));
  fake.setFailure("print");
  assert.equal(service.uninstallService(host).status, "uninstalled", "a failing print means not loaded");
  assert.equal(verbs(host).at(-1), "print", "nothing to boot out when print fails");
  fake.setFailure("");

  // Timeout or failure to start launchctl is not evidence that the service is unloaded.
  const silent = env.host({
    commands: { "/usr/bin/id -u": { stdout: "501\n" }, [`/bin/launchctl print ${TARGET}`]: { code: null } },
  });
  assert.throws(() => service.uninstallService(silent), serviceError("Launchd", /did not finish in time/));
  // launchAgentState must likewise distinguish an unavailable query from an unloaded service.
  assert.throws(() => service.launchAgentState(silent), serviceError("Launchd", /did not finish in time/));
  const noId = env.host({ commands: { "/usr/bin/id -u": { code: 1 } } });
  assert.throws(() => service.uninstallService(noId), serviceError("Launchd", /\/usr\/bin\/id -u exited with 1/));

  // Non-darwin: all three functions fail without commands or writes.
  fileAt(plist, expectedPlist(env.homeDir, env.home));
  for (const platform of ["linux", "win32"] as const) {
    const other = env.host({ platform });
    const before = snapshotTree(env.root);
    // On Windows ensure starts the service itself (on-demand.test.ts), so only Linux refuses it.
    const refused = [service.installService, service.uninstallService];
    for (const fn of platform === "linux" ? [...refused, service.ensureService] : refused) {
      assert.throws(() => fn(other), serviceError("NotAvailable", /macOS/));
    }
    // launchAgentState returns three false flags without errors or commands, even though the plist exists.
    assert.deepEqual(service.launchAgentState(other), {
      plistPath: plist,
      installed: false,
      current: false,
      loaded: false,
      foreign: false,
    });
    assert.deepEqual(other.calls, []);
    assert.deepEqual(snapshotTree(env.root), before);
  }

  // Uninitialized store: ensure/status report calmly; install throws NotInitialised without commands or directory creation.
  const missing = setup(t, { initialised: false });
  const missingHost = missing.host();
  assert.deepEqual(service.ensureService(missingHost), { status: "not-initialised" });
  assert.deepEqual(service.serviceStatus(missingHost), { initialised: false, running: false, state: null });
  fileAt(join(missing.homeDir, ".local", "bin", "agent-whisker"), "#!/bin/sh\n");
  assert.throws(() => service.installService(missingHost), serviceError("NotInitialised", /agent-whisker init/));
  assert.deepEqual(missingHost.calls, []);
  assert.equal(existsSync(missing.home), false);

  for (const made of [host, silent, noId]) {
    assertConfined(made, env.root, { extraPaths: [plist], allowedCommands: ["/usr/bin/id -u", "/bin/launchctl"] });
  }
  assertConfined(missingHost, missing.root);
});

/** A pattern that matches exactly text. */
function exactly(text: string): RegExp {
  return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

// A plist at the label that renderPlist could not have written (one a person edited, a text of their own, a link, a
// folder) is neither written over nor deleted, and nothing is booted out or in, by install or by uninstall; the CLI
// says so with exit 1. One install wrote for another launcher and data directory is still rewritten.
test("install and uninstall leave a plist install did not write as it is", {
  skip: LAUNCH_AGENT,
}, async (t: TestContext) => {
  const env = setup(t);
  const plist = join(env.homeDir, "Library", "LaunchAgents", "dev.agent-whisker.service.plist");
  fileAt(join(env.homeDir, ".local", "bin", "agent-whisker"), "#!/bin/sh\n");
  const ours = expectedPlist(env.homeDir, env.home);
  const elsewhere = join(env.root, "elsewhere.plist");
  const added =
    "  <key>EnvironmentVariables</key>\n  <dict>\n    <key>AGENT_WHISKER_RERANK</key>\n    <string>off</string>\n  </dict>\n";
  const refused = `${plist} was not written by install, so install does not write over it, and any service launchd runs from it is left as it is; move it away, then run agent-whisker install --apply service`;
  const kept = `${plist} was not written by install, so service uninstall neither stops any service launchd runs from it nor deletes it; stop it with launchctl bootout gui/$(id -u)/dev.agent-whisker.service, then delete it yourself`;
  for (const [what, make] of [
    [
      "a plist a person edited",
      () => fileAt(plist, ours.replace("  <key>RunAtLoad</key>\n", `${added}  <key>RunAtLoad</key>\n`)),
    ],
    ["a text of a person's own", () => fileAt(plist, "old plist")],
    [
      "a link to install's plist",
      () => {
        fileAt(elsewhere, ours);
        mkdirSync(dirname(plist), { recursive: true });
        symlinkSync(elsewhere, plist);
      },
    ],
    ["a folder", () => mkdirSync(plist, { recursive: true })],
  ] as const) {
    rmSync(plist, { recursive: true, force: true });
    make();
    const fake = launchHost(env);
    fake.setLoaded(true);
    const before = snapshotTree(env.homeDir);
    assert.deepEqual(
      service.launchAgentState(fake.host),
      { plistPath: plist, installed: true, current: false, loaded: true, foreign: true },
      what,
    );
    assert.throws(() => service.installService(fake.host), serviceError("Foreign", exactly(refused)), what);
    assert.throws(() => service.uninstallService(fake.host), serviceError("Foreign", exactly(kept)), what);
    const uninstall = await cli(fake.host, ["service", "uninstall"]);
    assertExit(uninstall, 1, what);
    assert.equal(uninstall.stderr, `error: Foreign: ${kept}\n`, what);
    assert.deepEqual(
      verbs(fake.host).filter((verb) => verb !== "-u" && verb !== "print"),
      [],
      `${what}: nothing is booted out or in`,
    );
    assert.deepEqual(snapshotTree(env.homeDir), before, `${what}: left as it was`);
  }

  rmSync(plist, { recursive: true, force: true });
  fileAt(plist, expectedPlist(join(env.root, "earlier"), join(env.root, "earlier", "store")));
  const fake = launchHost(env);
  fake.setLoaded(true);
  assert.equal(service.launchAgentState(fake.host).foreign, false);
  fake.host.calls.length = 0;
  assert.equal(service.installService(fake.host).status, "installed");
  assert.deepEqual(verbs(fake.host), ["-u", "print", "bootout", "bootstrap"]);
  assert.equal(readFileSync(plist, "utf8"), ours);
});

/** Requires exit 0, exactly one JSON stdout line, and empty stderr for --json; returns the parsed object. */
function quietJson(result: CliResult, what: string): Record<string, unknown> {
  assertExit(result, 0, what);
  assert.equal(result.stderr, "", `${what} writes nothing to standard error`);
  return jsonOf(result) as Record<string, unknown>;
}

// service run exits 3 for NotAStore, or 0 with a message if already running.
// SIGTERM/SIGINT stop it with exit 0; listeners must be removed afterward.
// status/ensure/install/uninstall/nudge report one JSON line with --json, otherwise one sentence.
// ensure/nudge always exit 0 even on failure so Herdr hooks remain undisturbed; invalid usage still exits 2.
// install/uninstall failures exit 1 with error: <code>: … for NoWrapper/NotInitialised/NotAvailable/Launchd.
test("the service and nudge commands report every outcome and never fail a caller that must not be disturbed", async (t: TestContext) => {
  const missing = setup(t, { initialised: false });
  const missingHost = missing.host();
  const notAStore = await cli(missingHost, ["service", "run"]);
  assertExit(notAStore, 3, "service run without init");
  assert.match(notAStore.stderr, /^error: NotAStore: [^\n]+\nrun: agent-whisker init\n$/);
  assert.deepEqual(quietJson(await cli(missingHost, ["service", "status", "--json"]), "status"), {
    initialised: false,
    running: false,
    state: null,
  });
  assert.match((await cli(missingHost, ["service", "status"])).stdout, /^[^\n]*not initialised[^\n]*\n$/);
  assert.deepEqual(quietJson(await cli(missingHost, ["service", "ensure", "--json"]), "ensure"), {
    status: "not-initialised",
  });
  assert.deepEqual(quietJson(await cli(missingHost, ["nudge", "--from-herdr", "--json"]), "nudge"), { nudged: false });
  assert.match((await cli(missingHost, ["nudge"])).stdout, /^[^\n]*not initialised[^\n]*\n$/);
  const noWrapper = await cli(missingHost, ["service", "install"]);
  assertExit(noWrapper, 1, "install without the wrapper");
  assert.match(noWrapper.stderr, /^error: NoWrapper: /);
  fileAt(join(missing.homeDir, ".local", "bin", "agent-whisker"), "#!/bin/sh\n");
  const noStore = await cli(missingHost, ["service", "install"]);
  assertExit(noStore, 1, "install without init");
  assert.match(noStore.stderr, /^error: NotInitialised: /);
  const missingLaunch = launchHost(missing);
  assertExit(await cli(missingLaunch.host, ["service", "uninstall"]), 0, "uninstall when nothing is installed");
  assert.equal(existsSync(missing.home), false, "no command created the data directory");

  const env = setup(t);
  const fake = launchHost(env);
  const host = fake.host;
  const plist = join(env.homeDir, "Library", "LaunchAgents", "dev.agent-whisker.service.plist");
  /**
   * Runs the same subcommand with and without --json, requiring expected status, exit 0, and empty stderr.
   * prepare resets the environment before each call so state-changing install/uninstall commands
   * see the same starting state rather than producing a different second result.
   */
  const outcome = async (argv: string[], status: string, sentence: RegExp, prepare = () => {}) => {
    prepare();
    const value = quietJson(await cli(host, [...argv, "--json"]), argv.join(" "));
    assert.equal(value.status, status, argv.join(" "));
    prepare();
    const text = await cli(host, argv);
    assertExit(text, 0, argv.join(" "));
    assert.equal(text.stderr, "");
    assert.match(text.stdout, /^[^\n]+\n$/, "each outcome is one sentence");
    assert.match(text.stdout, sentence);
    return value;
  };
  await outcome(["service", "ensure"], "not-installed", /not installed.*agent-whisker service install/);
  fileAt(join(env.homeDir, ".local", "bin", "agent-whisker"), "#!/bin/sh\n");
  const notInstalled = () => {
    rmSync(plist, { force: true });
    fake.setLoaded(false);
  };
  await outcome(["service", "install"], "installed", /^installed .*and loaded it/, notInstalled);
  await outcome(["service", "install"], "already-installed", /already installed/);
  await outcome(["service", "ensure"], "kicked", /launchd/);
  fake.setFailure("kickstart");
  const failed = await outcome(["service", "ensure"], "failed", /could not start the service: Launchd: /);
  assert.equal((failed.error as { code: string }).code, "Launchd");
  fake.setFailure("bootout");
  const refused = await cli(host, ["service", "uninstall"]);
  assertExit(refused, 1, "uninstall when bootout fails");
  assert.match(refused.stderr, /^error: Launchd: \/bin\/launchctl bootout /);
  fake.setFailure("");
  await outcome(["service", "uninstall"], "uninstalled", /^removed/, () => service.installService(host));
  await outcome(["service", "uninstall"], "not-installed", /not installed/);
  assert.deepEqual(quietJson(await cli(host, ["nudge", "--json"]), "nudge"), { nudged: true, running: false });
  const herdr = await cli(host, ["nudge", "--from-herdr"]);
  assertExit(herdr, 0, "nudge from herdr");
  assert.equal(herdr.stdout, "");
  assert.match((await cli(host, ["nudge"])).stdout, /queued a nudge; the service is not running/);
  const badLock = setup(t);
  mkdirSync(join(badLock.home, "run", "service.lock"), { recursive: true });
  const queued = quietJson(await cli(badLock.host(), ["nudge", "--json"]), "unreadable service lock");
  assert.equal(queued.nudged, true);
  assert.ok(queued.error);
  assert.ok(existsSync(nudgePath(badLock.home)));

  // Already running: service run prints a message, exits 0, and removes listeners.
  const running = env.start(host);
  assert.deepEqual(quietJson(await cli(host, ["nudge", "--json"]), "nudge"), { nudged: true, running: true });
  const listeners = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const counts = listeners();
  assert.deepEqual(quietJson(await cli(host, ["service", "run", "--json"]), "run"), { status: "already-running" });
  const second = await cli(host, ["service", "run"]);
  assertExit(second, 0, "a second service run");
  assert.match(second.stdout, /^[^\n]*already running[^\n]*\n$/);
  assert.deepEqual(listeners(), counts, "service run removes its signal listeners");
  await outcome(["service", "ensure"], "running", /running/);
  const status = quietJson(await cli(host, ["service", "status", "--json"]), "status");
  assert.deepEqual(status, { initialised: true, running: true, state: state(env.home) });
  assert.match((await cli(host, ["service", "status"])).stdout, /^[^\n]*is running.*last run.*result[^\n]*\n$/);
  assert.equal(await running.stop(), "stopped");
  assert.match((await cli(host, ["service", "status"])).stdout, /^[^\n]*not running[^\n]*\n$/);

  // Run the service itself; invoke its SIGTERM/SIGINT listeners directly, without real signals, then check exit 0 and listener removal.
  for (const [signal, json] of [
    ["SIGTERM", true],
    ["SIGINT", false],
  ] as const) {
    const before = process.listeners(signal);
    const pending = cli(host, ["service", "run", ...(json ? ["--json"] : [])]);
    const added = process.listeners(signal).filter((listener) => !before.includes(listener));
    assert.equal(added.length, 1, `service run listens to ${signal}`);
    assert.equal(service.serviceStatus(host).running, true);
    assert.equal(service.serviceStatus(host).state?.version, cliManifest.version, "service run keeps its version");
    added[0]?.(signal);
    const stopped = await pending;
    assertExit(stopped, 0, `service run stopped by ${signal}`);
    if (json) assert.equal(stopped.stdout, `${JSON.stringify({ schema: 1, status: "stopped" })}\n`);
    else assert.equal(stopped.stdout, "", "the stop line is the service's own log line");
    assert.match(stopped.stderr, /agent-whisker service started[^\n]*\n.*agent-whisker service stopped\n$/s);
    assert.deepEqual(process.listeners(signal), before, `service run removes its ${signal} listener`);
    assert.equal(service.serviceStatus(host).running, false);
  }

  // Even nudge failure from a regular file at run exits 0 to protect Herdr; usage errors still exit 2 because parsing is outside the catch.
  rmSync(join(env.home, "run"), { recursive: true });
  writeFileSync(join(env.home, "run"), "not a directory");
  const swallowed = quietJson(await cli(host, ["nudge", "--json"]), "nudge with a filesystem failure");
  assert.equal(swallowed.nudged, false);
  assert.ok(typeof (swallowed.error as { code?: unknown }).code === "string");
  const swallowedText = await cli(host, ["nudge"]);
  assertExit(swallowedText, 0, "nudge text with a filesystem failure");
  assert.match(swallowedText.stdout, /^could not nudge the service: [^\n]+\n$/);
  for (const argv of [
    ["service"],
    ["service", "frob"],
    ["service", "status", "extra"],
    ["nudge", "--bad"],
    ["nudge", "extra"],
  ]) {
    const usage = await cli(host, argv);
    assertExit(usage, 2, argv.join(" "));
    assert.match(usage.stderr, /^error: Usage: /);
  }

  // Other platforms: install/uninstall exit 1 with NotAvailable; ensure still exits 0 with a message.
  const linux = env.host({ platform: "linux" });
  for (const sub of ["install", "uninstall"]) {
    const result = await cli(linux, ["service", sub]);
    assertExit(result, 1, `${sub} on linux`);
    assert.match(result.stderr, /^error: NotAvailable: /);
  }
  const linuxEnsure = quietJson(await cli(linux, ["service", "ensure", "--json"]), "ensure on linux");
  assert.equal(linuxEnsure.status, "failed");
  assert.equal((linuxEnsure.error as { code: string }).code, "NotAvailable");
  assert.deepEqual(linux.calls, []);

  const allowedCommands = ["/usr/bin/id -u", "/bin/launchctl"];
  assertConfined(host, env.root, { extraPaths: [plist], allowedCommands });
  assertConfined(missingLaunch.host, missing.root, { allowedCommands });
  assertConfined(missingHost, missing.root);
  assertConfined(linux, env.root);
});
