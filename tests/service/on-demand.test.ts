// The service on Windows, through the made-up Windows host (fakeHost with platform win32): what ensure starts, the stop
// file, the stale stop file, the writer of the stop file and the version restart. Nothing starts a process: the start
// is recorded. Services run in-process with 20 ms ticks, stopped and awaited by setup's cleanup.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { nudgeStore } from "../../packages/core/src/index.ts";
import * as service from "../../packages/service/src/index.ts";
import { startChild } from "../core/store-helpers.ts";
import { indexed, ingest, setup, until } from "./helpers.ts";

const NODE = "C:\\pinned\\node.exe";

/** Writes the launcher's settings file, a made-up one, and returns its path. */
function launcher(homeDir: string): string {
  const path = join(homeDir, ".local", "bin", "agent-whisker.mjs");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "// made up\n");
  return path;
}

test("ensure on Windows starts one detached process, the running Node with the launcher, and returns", (t: TestContext) => {
  const env = setup(t);
  const host = env.host({ platform: "win32", execPath: NODE });
  assert.deepEqual(service.ensureService(host), { status: "no-launcher" }, "no launcher: nothing started");
  assert.deepEqual(host.started, []);

  const file = launcher(env.homeDir);
  assert.deepEqual(service.ensureService(host), { status: "started" });
  assert.deepEqual(
    host.started,
    [
      {
        command: NODE,
        args: [file, "service", "run"],
        options: { cwd: env.homeDir, log: join(env.home, "run", "service.log") },
      },
    ],
    "one process, no second Node, in the home directory (nobody's project), its output in run/service.log",
  );
  assert.deepEqual(host.calls, [], "no command was run");

  const refused = env.host({ platform: "win32", execPath: NODE, startsDetached: false });
  assert.throws(
    () => service.ensureService(refused),
    (error: unknown) => error instanceof service.ServiceError && error.code === "NotStarted",
  );
});

test("ensure on Windows starts nothing when the lock is held or the store is not initialised", async (t: TestContext) => {
  const env = setup(t);
  launcher(env.homeDir);
  const host = env.host({ platform: "win32", execPath: NODE });
  const running = env.start(host);
  assert.deepEqual(service.ensureService(host), { status: "running" });
  assert.equal(await running.stop(), "stopped");

  const bare = setup(t, { initialised: false });
  launcher(bare.homeDir);
  const idle = bare.host({ platform: "win32", execPath: NODE });
  assert.deepEqual(service.ensureService(idle), { status: "not-initialised" });
  assert.deepEqual([...host.started, ...idle.started], []);
});

test("on macOS and Linux ensure starts no process", (t: TestContext) => {
  const env = setup(t);
  launcher(env.homeDir);
  const mac = env.host({ platform: "darwin" });
  assert.deepEqual(service.ensureService(mac), { status: "not-installed" });
  const linux = env.host({ platform: "linux" });
  assert.throws(() => service.ensureService(linux), /only available on macOS/);
  assert.deepEqual([...mac.started, ...linux.started], []);
});

test("a service on Windows finishes at the stop file: file removed, lock free, outcome stopped", async (t: TestContext) => {
  const env = setup(t);
  const host = env.host({ platform: "win32" });
  const running = env.start(host);
  const stop = join(env.home, "run", "stop");
  writeFileSync(stop, "");
  const ended = await Promise.race([
    running.done,
    new Promise<string>((resolve) => setTimeout(resolve, 5_000, "still running after 5 s")),
  ]);
  assert.equal(ended, "stopped");
  assert.equal(existsSync(stop), false);
  assert.equal(service.serviceStatus(host).running, false);
});

test("a stop file left from before is removed when a service starts, and the service runs", async (t: TestContext) => {
  const env = setup(t);
  mkdirSync(join(env.home, "run"), { recursive: true });
  const stop = join(env.home, "run", "stop");
  writeFileSync(stop, "");
  const running = env.start(env.host({ platform: "win32" }));
  assert.equal(existsSync(stop), false, "removed at the start");
  ingest(env.home, "after-stale");
  nudge(env.home);
  await until(() => indexed(env.home) === 1, "the service to index after a stale stop file");
  assert.equal(service.serviceStatus(env.host({ platform: "win32" })).running, true);
  assert.equal(await running.stop(), "stopped");
});

test("off Windows the service does not read run/stop", async (t: TestContext) => {
  const env = setup(t);
  const running = env.start(env.host({ platform: "darwin" }));
  const stop = join(env.home, "run", "stop");
  writeFileSync(stop, "");
  ingest(env.home, "mac");
  nudge(env.home);
  await until(() => indexed(env.home) === 1, "a round after the stray file");
  assert.equal(existsSync(stop), true, "a stray file stays, and the service runs on");
  assert.equal(await running.stop(), "stopped");
});

/** Nudges the store so the service runs a round. */
function nudge(home: string): void {
  nudgeStore({ home, nowMs: Date.now() });
}

test("stopService writes the file only while the lock is held, and waits a bounded time", async (t: TestContext) => {
  const env = setup(t);
  const host = env.host({ platform: "win32" });
  const stop = join(env.home, "run", "stop");
  assert.equal(service.stopService(host), "not-running");
  assert.equal(existsSync(stop), false, "no service: no file");

  // A lock holder that ignores the stop file: the service that is still in its round.
  const holder = startChild(t, "service-lock-holder.ts", [env.home], { lifetimeMs: 20_000 });
  await holder.waitForLine((line) => line === "holding", 5_000);
  const slept: number[] = [];
  assert.equal(service.stopService(host, { waitMs: 500, sleep: (ms) => slept.push(ms) }), "requested");
  assert.deepEqual(slept, [100, 100, 100, 100, 100], "five looks of 100 ms, then it gives up");
  assert.equal(existsSync(stop), true, "left for the service to remove");
  holder.proc.kill("SIGKILL");
  await holder.exited;
  rmSync(stop);
  assert.equal(service.stopService(host), "not-running");

  const again = startChild(t, "stop-file-holder.ts", [env.home], { lifetimeMs: 20_000 });
  await again.waitForLine((line) => line === "holding", 5_000);
  // The wait is a real one here: the child answers within a few of its own 20 ms looks.
  assert.equal(service.stopService(host, { waitMs: 10_000 }), "stopped");
  await again.exited;
  assert.throws(
    () => service.stopService(env.host({ platform: "darwin" })),
    (error: unknown) => error instanceof service.ServiceError && error.code === "NotAvailable",
  );
});

test("the version restart stops by the file, starts through ensure, and says when the stop is still pending", async (t: TestContext) => {
  const env = setup(t);
  const file = launcher(env.homeDir);
  const host = env.host({ platform: "win32", execPath: NODE });
  const holder = startChild(t, "stop-file-holder.ts", [env.home], { lifetimeMs: 20_000 });
  await holder.waitForLine((line) => line === "holding", 5_000);
  service.restartService(host);
  assert.deepEqual(
    host.started.map((start) => [start.command, start.args]),
    [[NODE, [file, "service", "run"]]],
  );
  await holder.exited;

  const slow = startChild(t, "service-lock-holder.ts", [env.home], { lifetimeMs: 20_000 });
  await slow.waitForLine((line) => line === "holding", 5_000);
  assert.throws(
    () => service.restartService(host, { waitMs: 100, sleep: () => {} }),
    (error: unknown) => error instanceof service.ServiceError && error.code === "StopPending",
  );
  assert.equal(host.started.length, 1, "nothing is started over a service that is still finishing");
  slow.proc.kill("SIGKILL");
  await slow.exited;
});
