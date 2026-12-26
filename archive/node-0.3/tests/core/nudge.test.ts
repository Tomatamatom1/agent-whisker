// Tests nudgeStore/nudgePath without opening databases or taking locks.
// Checks return values, exact run/0700 and empty run/nudge/0600 permissions, and nowMs modification times.
// Store detection matches probeStore, including a layout whose truth/ is missing.
// Invalid home/nowMs throws InvalidEvent without writes; filesystem errors propagate unchanged.
// While another process holds the maintenance lock, nudging succeeds immediately and changes only run/nudge.
// After lock release it still does none of openStore's cleanup: creating derived/, removing
// derived.removing-* directories, or removing blob temporaries older than a day.
// Writes only to auto-cleaned temporary directories; children have kill deadlines and loops are bounded.
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { nudgePath, nudgeStore, StoreError } from "../../packages/core/src/index.ts";
import { newStore, startChild, tempDir, throwsStoreError } from "./store-helpers.ts";

/** Tree entry type, permissions, size, and mtime; snapshots expose creations, deletions, and changes. */
type Entry = { kind: "dir" | "file" | "symlink" | "other"; mode: number; size: number; mtimeMs: number };

/**
 * Maps paths relative to root (slash-separated, "." for root) to Entries; missing root returns {}.
 * Uses lstat without following symlinks. Fails above 10000 entries; these fixture trees contain only dozens.
 */
function snapshot(root: string): Record<string, Entry> {
  const result: Record<string, Entry> = {};
  if (!existsSync(root)) return result;
  const pending: [string, string][] = [[root, "."]];
  let seen = 0;
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === undefined) break;
    const [path, key] = next;
    seen += 1;
    assert.ok(seen <= 10_000, "the tree is unexpectedly large");
    const stats = lstatSync(path);
    const kind = stats.isDirectory() ? "dir" : stats.isFile() ? "file" : stats.isSymbolicLink() ? "symlink" : "other";
    result[key] = { kind, mode: stats.mode & 0o7777, size: kind === "dir" ? 0 : stats.size, mtimeMs: stats.mtimeMs };
    if (kind === "dir") {
      for (const name of readdirSync(path)) pending.push([join(path, name), key === "." ? name : `${key}/${name}`]);
    }
  }
  return result;
}

/** Requires file mtime within 1 ms of ms, allowing rounding through utimes' fractional seconds. */
function assertMtime(path: string, ms: number, message: string): void {
  const actual = statSync(path).mtimeMs;
  assert.ok(Math.abs(actual - ms) < 1, `${message}: mtime ${actual}, expected ${ms}`);
}

/** Creates only probeStore's layout: home, maintenance/ and an empty store.lock, without truth/ or derived/; returns home. */
function layoutOnly(home: string): string {
  mkdirSync(home);
  mkdirSync(join(home, "maintenance"));
  writeFileSync(join(home, "store.lock"), "");
  return home;
}

// For a store, create missing run/ (0700) and empty run/nudge (0600), set mtime to nowMs, and return true.
// Otherwise return false without changes; store detection matches probeStore's layout checks.
test("nudging a store touches a private nudge file, and a directory that is not a store is left alone", (t: TestContext) => {
  const base = realpathSync(tempDir(t));
  const home = newStore(base);
  const run = join(home, "run");
  const file = join(run, "nudge");
  assert.equal(nudgePath(home), file, "the nudge file is <home>/run/nudge");
  assert.equal(existsSync(run), false, "initStore does not make run/");

  // Invalid arguments throw InvalidEvent before filesystem access; run/ stays absent.
  // home is a nonempty string without U+0000, as in probeStore; nowMs must be finite and nonnegative.
  const invalid: unknown[] = [
    null,
    "not an object",
    {},
    { home: "", nowMs: 0 },
    { home: "with\u0000nul", nowMs: 0 },
    { home: 42, nowMs: 0 },
    { home },
    { home, nowMs: Number.NaN },
    { home, nowMs: Number.POSITIVE_INFINITY },
    { home, nowMs: -1 },
    { home, nowMs: "1800000000000" },
  ];
  for (const options of invalid) {
    throwsStoreError(() => nudgeStore(options as never), "InvalidEvent");
  }
  assert.equal(existsSync(run), false, "a rejected nudge creates nothing");
  throwsStoreError(() => nudgePath(""), "InvalidEvent");
  throwsStoreError(() => nudgePath("with\u0000nul"), "InvalidEvent");

  // Permissions must not depend on umask: even a restrictive umask must leave exactly 0700/0600.
  const first = 1_800_000_000_123;
  const umask = process.umask(0o277);
  let nudged: boolean;
  try {
    nudged = nudgeStore({ home, nowMs: first });
  } finally {
    process.umask(umask);
  }
  assert.equal(nudged, true, "a store is nudged");
  // Windows has no POSIX modes; there a file is as private as the folders above it.
  if (process.platform !== "win32") assert.equal(statSync(run).mode & 0o777, 0o700, "run/ is created 0700");
  const created = statSync(file);
  assert.ok(created.isFile(), "the nudge is a regular file");
  if (process.platform !== "win32") assert.equal(created.mode & 0o777, 0o600, "the nudge file is created 0600");
  assert.equal(created.size, 0, "the nudge file is empty");
  assertMtime(file, first, "the first nudge sets nowMs");

  // Nudging again updates the same file to nowMs, even if the clock moved backward.
  // The service detects changes, not increases, so choosing the later timestamp would be incorrect.
  const earlier = first - 60_000;
  assert.equal(nudgeStore({ home, nowMs: earlier }), true);
  assert.equal(statSync(file).ino, created.ino, "the same file is touched again, not replaced");
  assertMtime(file, earlier, "a later nudge sets its own nowMs, even an earlier one");
  assert.equal(statSync(file).size, 0);

  // Non-stores return false with identical trees; nonexistent paths stay absent.
  const cases: { name: string; path: string; make(path: string): void }[] = [
    { name: "a path that does not exist", path: join(base, "missing"), make() {} },
    { name: "an empty directory", path: join(base, "empty"), make: (path) => mkdirSync(path) },
    {
      name: "a directory with maintenance/ but no store.lock",
      path: join(base, "partial"),
      make(path) {
        mkdirSync(path);
        mkdirSync(join(path, "maintenance"));
      },
    },
    {
      name: "a directory whose store.lock is a directory",
      path: join(base, "lockdir"),
      make(path) {
        mkdirSync(path);
        mkdirSync(join(path, "maintenance"));
        mkdirSync(join(path, "store.lock"));
      },
    },
    { name: "a regular file", path: join(base, "plain-file"), make: (path) => writeFileSync(path, "not a store") },
  ];
  for (const item of cases) {
    item.make(item.path);
    const before = snapshot(item.path);
    assert.equal(nudgeStore({ home: item.path, nowMs: first }), false, item.name);
    assert.deepEqual(snapshot(item.path), before, `${item.name}: nothing is created or changed`);
  }
  assert.equal(existsSync(join(base, "missing")), false, "nudging a missing home does not create it");

  // Like probeStore, an otherwise valid layout without truth/ still counts as a store.
  const bare = layoutOnly(join(base, "bare"));
  assert.equal(nudgeStore({ home: bare, nowMs: first }), true, "the layout without truth/ counts as a store");
  assertMtime(join(bare, "run", "nudge"), first, "the bare layout is nudged");
  assert.equal(existsSync(join(bare, "truth")), false, "a nudge does not complete the layout");

  // Filesystem errors propagate, not StoreError: a regular file at run causes ENOTDIR (ENOENT on Windows, which
  // reports a file in a folder's place so); layout-only setup suffices.
  const blocked = layoutOnly(join(base, "blocked"));
  writeFileSync(join(blocked, "run"), "not a directory");
  const code = process.platform === "win32" ? "ENOENT" : "ENOTDIR";
  assert.throws(
    () => nudgeStore({ home: blocked, nowMs: first }),
    (error: unknown) => !(error instanceof StoreError) && (error as NodeJS.ErrnoException).code === code,
  );
});

// Nudging under an exclusive lock returns true immediately without derived/. Also check after lock release:
// openStore would fail early during maintenance without cleanup, so that case alone could accept an implementation
// that opens the store and catches MaintenanceInProgress. Once unlocked, openStore would create derived/,
// remove derived.removing-* directories, and remove old blob temporaries; verify none of those happen.
test("a store locked for maintenance is nudged at once, and nothing else in it changes", {
  timeout: 30_000,
}, async (t: TestContext) => {
  const base = realpathSync(tempDir(t));
  const home = newStore(base);
  // Arrange three openStore cleanup targets: missing derived/, a leftover removal directory, and a two-day-old blob temporary.
  rmSync(join(home, "derived"), { recursive: true });
  const leftover = join(home, "derived.removing-0123456789abcdef");
  mkdirSync(leftover, { mode: 0o700 });
  const oldTemp = join(home, "truth", "blobs", "tmp", "old.tmp");
  writeFileSync(oldTemp, "partial blob", { mode: 0o600 });
  const twoDaysAgo = (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000;
  utimesSync(oldTemp, twoDaysAgo, twoDaysAgo);

  const maintainer = startChild(t, "maintainer.ts", [home, "3000", "10000", "alone"], { lifetimeMs: 20_000 });
  try {
    await maintainer.waitForLine((line) => line === "holding", 10_000);
    // Snapshot after the maintainer takes the lock, with its request and lock journal present; fn only sleeps synchronously.
    const before = snapshot(home);
    const nowMs = 1_800_000_000_000;
    const started = performance.now();
    assert.equal(nudgeStore({ home, nowMs }), true, "a store under maintenance is still a store");
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1_000, `the nudge does not wait for the lock: ${elapsed} ms`);
    assert.equal(maintainer.alive(), true, "the maintainer still holds the lock after the nudge");
    const after = snapshot(home);
    assert.equal(after.run?.kind, "dir");
    assert.equal(after["run/nudge"]?.kind, "file");
    assertMtime(join(home, "run", "nudge"), nowMs, "the nudge time is nowMs");
    // Ignore home's mtime because run/ was added; every other entry must be unchanged, with no additions.
    delete before["."];
    delete after["."];
    delete after.run;
    delete after["run/nudge"];
    assert.deepEqual(after, before, "nothing but run/nudge changes while maintenance holds the lock");
    const done = await maintainer.exited;
    assert.equal(done.code, 0, `the maintainer finished undisturbed: ${maintainer.stderr()}`);
    assert.equal(JSON.parse(maintainer.lines.at(-1) ?? "{}").ok, true, "the maintenance itself succeeded");
  } finally {
    if (maintainer.alive()) maintainer.proc.kill("SIGKILL");
    await maintainer.exited;
  }

  // Nudge after releasing the lock: still no database open or openStore cleanup.
  const before = snapshot(home);
  const later = 1_800_000_001_000;
  assert.equal(nudgeStore({ home, nowMs: later }), true);
  assertMtime(join(home, "run", "nudge"), later, "the second nudge time is its nowMs");
  assert.equal(existsSync(join(home, "derived")), false, "a nudge does not create derived/");
  assert.equal(existsSync(leftover), true, "a nudge does not remove derived.removing-* directories");
  assert.equal(existsSync(oldTemp), true, "a nudge does not remove old blob temporaries");
  const after = snapshot(home);
  delete before["run/nudge"];
  delete after["run/nudge"];
  assert.deepEqual(after, before, "only the nudge file's time changes");
});
