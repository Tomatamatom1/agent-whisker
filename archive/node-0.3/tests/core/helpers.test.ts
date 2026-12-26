// Test teardown ordering for tempDir and startChild even when a test fails.
// node:test runs teardown hooks in registration order, and tempDir is usually registered first. It must reap active writers before removing directories.
// Run a deliberately failing fixture outside the test glob in a child, and check its exit, error, stopped writer, and removed directory.
// The directory is removed after the hooks the test registers later, which close what was opened in it.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sleep, startChild, tempDir } from "./store-helpers.ts";

/** Probe whether pid belongs to this user without sending a signal. ESRCH and EPERM mean it is not a child we can own. */
function ownProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Deleting a directory before stopping the writer lets the child recreate it, leaving files behind after teardown.
test("a failing test's children have exited and its temporary directory is gone", { timeout: 90_000 }, async (t) => {
  const own = tempDir(t);
  const reportPath = join(own, "case.json");
  // Remove inherited NODE_TEST_CONTEXT so the fixture prints normal test output instead of the parent's runner protocol.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = startChild(t, "helper-cleanup-case.ts", [reportPath], { env, lifetimeMs: 60_000 });
  const { code, signal } = await run.exited;
  const output = `${run.lines.join("\n")}\n${run.stderr()}`;
  assert.equal(signal, null, `the case was killed at its deadline: ${output}`);
  assert.equal(code, 1, `the case fails through node:test: ${output}`);
  assert.match(output, /deliberate failure while the child is still writing/);
  const seen = JSON.parse(readFileSync(reportPath, "utf8")) as { pid: number; dir: string };
  try {
    assert.equal(ownProcessAlive(seen.pid), false, "the writer has exited");
    assert.equal(existsSync(seen.dir), false, `its directory is gone: ${output}`);
  } finally {
    // Only needed if the assertions fail: stop any surviving writer by the PID just recorded and remove leftovers.
    if (ownProcessAlive(seen.pid)) process.kill(seen.pid, "SIGKILL");
    for (let i = 0; i < 250 && ownProcessAlive(seen.pid); i++) await sleep(20);
    rmSync(seen.dir, { recursive: true, force: true });
  }
});

// Windows does not delete an open file: removing the directory before a later hook closes the store or server opened
// in it fails, and node:test then skips the hooks after it, so the server keeps the test file's process alive.
test("tempDir removes its directory after the hooks the test registers later", async (t) => {
  let dir = "";
  let seenByLaterHook = false;
  await t.test("a test that registers a hook after making its directory", (sub) => {
    dir = tempDir(sub);
    sub.after(() => {
      seenByLaterHook = existsSync(dir);
    });
  });
  assert.equal(seenByLaterHook, true, "the directory is still there when the later hook runs");
  assert.equal(existsSync(dir), false, "the directory is gone once the test's hooks have run");
});
