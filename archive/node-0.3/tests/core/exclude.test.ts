// Tests core's exclusion check (checkNotExcluded in packages/core/src/exclude.ts)
// through an observed PathFs: the marker lookups go from the file-system root down and stop
// at the first marked directory, which the refusal names; the ENAMETOOLONG case; and an error other than absence is
// not taken as "no marker". Synthetic trees in temporary directories only.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkNotExcluded, type PathFs } from "../../packages/core/src/exclude.ts";
import { tempDir, throwsStoreError } from "./store-helpers.ts";

const MARKER = ".agent-whisker-exclude";

/** One file-system call the check made: which function, on which path. */
type Call = { op: "lstat" | "stat" | "realpath" | "readdir"; path: string };

/** A PathFs that records every call before making it; a call for which fail returns an error throws that instead. */
function recorded(calls: Call[], fail: (call: Call) => Error | null = () => null): PathFs {
  const watched = <F extends (...args: never[]) => unknown>(op: Call["op"], call: F): F =>
    ((...args: Parameters<F>) => {
      const entry: Call = { op, path: String(args[0]) };
      calls.push(entry);
      const error = fail(entry);
      if (error !== null) throw error;
      return call(...args);
    }) as F;
  return {
    lstatSync: watched("lstat", fs.lstatSync),
    statSync: watched("stat", fs.statSync),
    readdirSync: watched("readdir", fs.readdirSync),
    realpathSync: Object.assign(watched("realpath", fs.realpathSync), {
      native: watched("realpath", fs.realpathSync.native),
    }),
  };
}

/** The marker lookups of path and each directory above it, from the file-system root down to path. */
function lookupsDownTo(path: string): Call[] {
  const dirs = [path];
  for (let dir = path; dirname(dir) !== dir; dir = dirname(dir)) dirs.unshift(dirname(dir));
  return dirs.map((dir) => ({ op: "lstat", path: join(dir, MARKER) }));
}

/** An error with a file-system error code, as node:fs throws it. */
function errno(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

// Two marked directories on the path: the walk from the root finds the outer one first and stops there, so nothing
// inside it is looked up but its own marker, and the refusal names it. Nothing is resolved or statted.
test("the marker walk goes from the root down and stops at the outermost marked directory", (t) => {
  const dir = realpathSync.native(tempDir(t));
  const outer = join(dir, "outer");
  const inner = join(outer, "inner");
  mkdirSync(join(inner, "deep"), { recursive: true });
  const file = join(inner, "deep", "file.md");
  writeFileSync(file, "# file\n");
  writeFileSync(join(outer, MARKER), "");
  writeFileSync(join(inner, MARKER), "");
  for (const path of [file, join(inner, "deep"), inner, join(inner, "missing.md")]) {
    const calls: Call[] = [];
    const error = throwsStoreError(() => checkNotExcluded(path, recorded(calls)), "Excluded");
    assert.equal(error.message, `${outer} holds ${MARKER}, which keeps it and everything below it out of the library`);
    assert.deepEqual(calls, lookupsDownTo(outer), path);
  }
  // A path that is not excluded: every directory from the root down, then the path itself, then its real path.
  const open = join(dir, "open", "note.md");
  mkdirSync(dirname(open));
  writeFileSync(open, "# note\n");
  const calls: Call[] = [];
  checkNotExcluded(open, recorded(calls));
  assert.deepEqual(calls, [...lookupsDownTo(open), { op: "realpath", path: open }]);
});

// When the marker path inside the path itself is too long to look up, the path is statted, after every directory
// above it was cleared: a file has no marker, and for a directory the error stands.
test("a marker path too long to look up clears a file and not a directory", (t) => {
  const dir = realpathSync.native(tempDir(t));
  const file = join(dir, "note.md");
  writeFileSync(file, "# note\n");
  const sub = join(dir, "sub");
  mkdirSync(sub);
  const tooLong = (call: Call) =>
    call.op === "lstat" && [join(file, MARKER), join(sub, MARKER)].includes(call.path)
      ? errno("ENAMETOOLONG", call.path)
      : null;
  const calls: Call[] = [];
  checkNotExcluded(file, recorded(calls, tooLong));
  assert.deepEqual(calls, [...lookupsDownTo(file), { op: "stat", path: file }, { op: "realpath", path: file }]);
  assert.throws(
    () => checkNotExcluded(sub, recorded([], tooLong)),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "ENAMETOOLONG",
  );
});

// A marker that cannot be looked up (here EACCES on a directory above the path) is not taken as absent: the error
// propagates and nothing below that directory is looked up.
test("an error other than absence while looking for a marker is not taken as no marker", (t) => {
  const dir = realpathSync.native(tempDir(t));
  const file = join(dir, "a", "note.md");
  mkdirSync(dirname(file));
  writeFileSync(file, "# note\n");
  const calls: Call[] = [];
  const denied = (call: Call) => (call.path === join(dir, MARKER) ? errno("EACCES", call.path) : null);
  assert.throws(
    () => checkNotExcluded(file, recorded(calls, denied)),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EACCES",
  );
  assert.deepEqual(calls, lookupsDownTo(dir));
});
