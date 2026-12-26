// Test the retained crash-point registry and injected process exits. Children have a ten-second kill deadline.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import type { CrashPointName } from "../../packages/core/src/crashpoints.ts";
import { CRASH_ENV, CRASH_EXIT_CODE, CRASH_POINTS, crashPoint } from "../../packages/core/src/crashpoints.ts";
import { InternalError, StoreError } from "../../packages/core/src/errors.ts";

// Expected crash points in crash matrix order.
const EXPECTED = [
  "init.building",
  "init.filled",
  "init.renamed",
  "blob.tmp-written",
  "blob.tmp-synced",
  "blob.renamed",
  "blob.dir-synced",
  "append.inserted",
  "append.committed",
  "file.blobs-stored",
  "file.appended",
  "file.committed",
  "project.written",
  "project.committed",
  "derived.renamed",
  "derived.recreated",
];

const fixture = join(import.meta.dirname, "..", "fixtures", "crash-point.ts");

/** Start a child that calls crashPoint for each name in order. Remove the environment variable when crashAt is undefined. */
function run(crashAt: string | undefined, names: readonly string[]) {
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== CRASH_ENV));
  if (crashAt !== undefined) env[CRASH_ENV] = crashAt;
  const result = spawnSync(process.execPath, [fixture, ...names], {
    env,
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  // SIGKILL with ETIMEDOUT means the test timed out, not that crash injection worked.
  assert.equal(result.error, undefined, `child failed: ${String(result.error)}`);
  assert.equal(result.signal, null, `child was killed: ${result.stderr}`);
  return {
    status: result.status,
    lines: result.stdout.split("\n").filter((line) => line !== ""),
    stderr: result.stderr,
  };
}

const passed = (names: readonly string[]) => names.map((name) => `passed ${name}`);

test("a crash point exits only at its own name and refuses unknown names", () => {
  // Verify the registry matches the crash matrix without duplicates.
  assert.deepEqual([...CRASH_POINTS], EXPECTED);
  assert.equal(new Set(CRASH_POINTS).size, CRASH_POINTS.length);
  assert.equal(CRASH_ENV, "AGENT_WHISKER_CRASH_AT");
  assert.equal(CRASH_EXIT_CODE, 137);

  // Registered names return normally when the environment selects an unknown name.
  // An unknown call raises InternalError even if it matches the environment because registry validation comes first.
  const saved = process.env[CRASH_ENV];
  process.env[CRASH_ENV] = "not.a-crash-point";
  try {
    for (const name of CRASH_POINTS) assert.equal(crashPoint(name), undefined);
    for (const unknown of ["not.a-crash-point", "", "append.Inserted", "append.inserted "]) {
      assert.throws(
        () => crashPoint(unknown as CrashPointName),
        (error: unknown) => error instanceof InternalError && !(error instanceof StoreError),
        JSON.stringify(unknown),
      );
    }
  } finally {
    if (saved === undefined) delete process.env[CRASH_ENV];
    else process.env[CRASH_ENV] = saved;
  }

  // A matching point exits with code 137 after earlier calls but before later ones. Exercise the first, a middle, and the last point.
  for (const at of [0, EXPECTED.indexOf("file.appended"), EXPECTED.length - 1]) {
    const name = EXPECTED[at] ?? "";
    const child = run(name, EXPECTED);
    assert.equal(child.status, 137, `${name}: ${child.stderr}`);
    assert.deepEqual(child.lines, passed(EXPECTED.slice(0, at)), name);
  }

  // Unset, empty, and unvisited crash-point settings all allow normal completion.
  const rest = EXPECTED.slice(1);
  for (const [crashAt, names] of [
    [undefined, EXPECTED],
    ["", EXPECTED],
    [EXPECTED[0], rest],
  ] as const) {
    const child = run(crashAt, names);
    assert.equal(child.status, 0, `${String(crashAt)}: ${child.stderr}`);
    assert.deepEqual(child.lines, [...passed(names), "done"]);
  }

  // An unknown name in a child raises InternalError rather than exiting with code 137.
  const child = run("init.unknown", ["init.building", "init.unknown"]);
  assert.equal(child.status, 3, child.stderr);
  assert.deepEqual(child.lines, ["passed init.building", "internal init.unknown"]);
});
