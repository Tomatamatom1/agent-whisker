// The atomic file writer outside the store: what it leaves at the path (bytes, mode, place), that a failure leaves the
// old file and no temporary file, the moments its hooks run, the names its temporary files have, and the Windows
// retries of a rename onto a file a reader holds.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { atomicTempTarget, renameOver, writeFileAtomic } from "../../packages/core/src/atomic-file.ts";
import { tempDir } from "./store-helpers.ts";

const POSIX = process.platform !== "win32";

test("a write replaces the file whole, or creates it, with exactly the mode given, and leaves no temporary file", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "state.json");
  writeFileAtomic(path, "first\n", { mode: 0o600 });
  assert.equal(readFileSync(path, "utf8"), "first\n");
  writeFileSync(path, "old\n");
  writeFileAtomic(path, Buffer.from("new\n"), { mode: 0o644 });
  assert.equal(readFileSync(path, "utf8"), "new\n");
  assert.deepEqual(readdirSync(dir), ["state.json"]);
  if (POSIX) assert.equal(statSync(path).mode & 0o777, 0o644);

  if (!POSIX) return;
  const previous = process.umask(0o077);
  try {
    writeFileAtomic(join(dir, "exact"), "x", { mode: 0o755 });
    writeFileAtomic(join(dir, "narrowed"), "x", { mode: 0o644, umask: true });
  } finally {
    process.umask(previous);
  }
  assert.equal(statSync(join(dir, "exact")).mode & 0o777, 0o755, "the umask does not narrow an exact mode");
  assert.equal(statSync(join(dir, "narrowed")).mode & 0o777, 0o600, "with umask: true it does");
});

test("a new file is never put over one that is there: EEXIST, the old file kept, no temporary file", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "layer.yml");
  writeFileAtomic(path, "mine\n", { mode: 0o644, place: "new" });
  assert.equal(readFileSync(path, "utf8"), "mine\n");
  assert.throws(() => writeFileAtomic(path, "theirs\n", { mode: 0o644, place: "new" }), { code: "EEXIST" });
  assert.equal(readFileSync(path, "utf8"), "mine\n");
  assert.deepEqual(readdirSync(dir), ["layer.yml"]);
});

test("the hooks run on the empty temporary file and on the whole one, and a throw before the place keeps the old file", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "AGENTS.md");
  writeFileSync(path, "old\n");
  const seen: { hook: string; temp: string; size: number; at: string }[] = [];
  const look = (hook: string) => (temp: string) =>
    seen.push({ hook, temp, size: statSync(temp).size, at: readFileSync(path, "utf8") });
  writeFileAtomic(path, "new text\n", { mode: 0o644, beforeWrite: look("write"), beforePlace: look("place") });
  assert.deepEqual(
    seen.map(({ hook, size, at }) => [hook, size, at]),
    [
      ["write", 0, "old\n"],
      ["place", 9, "old\n"],
    ],
  );
  assert.equal(seen[0]?.temp, seen[1]?.temp);
  assert.equal(atomicTempTarget(basename(seen[0]?.temp ?? "")), "AGENTS.md");

  const refused = new Error("changed meanwhile");
  assert.throws(
    () =>
      writeFileAtomic(path, "newer\n", {
        mode: 0o644,
        beforePlace: () => {
          throw refused;
        },
      }),
    (error) => error === refused,
  );
  assert.equal(readFileSync(path, "utf8"), "new text\n");
  assert.deepEqual(readdirSync(dir), ["AGENTS.md"], "the temporary file is removed");
});

test("a temporary file's name tells which file it was written for, and nothing else is taken for one", () => {
  assert.equal(atomicTempTarget(".main.js.agent-whisker-0123456789ab.tmp"), "main.js");
  assert.equal(atomicTempTarget(".cordis.patch.yml.agent-whisker-abcdef012345.tmp"), "cordis.patch.yml");
  for (const name of [
    "main.js.agent-whisker-0123456789ab.tmp",
    ".main.js.agent-whisker-0123456789a.tmp",
    ".main.js.agent-whisker-0123456789AB.tmp",
    ".main.js.mine-0123456789ab.tmp",
    ".agent-whisker-0123456789ab.tmp",
    ".main.js.agent-whisker-0123456789ab.tmp.bak",
  ]) {
    assert.equal(atomicTempTarget(name), null, name);
  }
});

/** A rename that fails with code the first `failures` times it is called, then does nothing; `calls` counts them. */
function heldRename(code: string, failures: number): { rename: () => void; calls: { n: number } } {
  const calls = { n: 0 };
  const rename = () => {
    calls.n += 1;
    if (calls.n <= failures) throw Object.assign(new Error(`${code}: made up`), { code });
  };
  return { rename, calls };
}

test("on Windows a rename onto a file a reader holds is tried again until the reader lets go", () => {
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    const { rename, calls } = heldRename(code, 2);
    const pauses: number[] = [];
    renameOver("a", "b", { platform: "win32", rename, pause: (ms) => pauses.push(ms) });
    assert.equal(calls.n, 3, code);
    assert.deepEqual(pauses, [20, 20], code);
  }
});

test("a rename that stays held is given up after its bounded tries, and other errors and platforms get one try", () => {
  const stuck = heldRename("EPERM", Number.POSITIVE_INFINITY);
  let pauses = 0;
  assert.throws(() => renameOver("a", "b", { platform: "win32", rename: stuck.rename, pause: () => pauses++ }), {
    code: "EPERM",
  });
  assert.equal(stuck.calls.n, 50);
  assert.equal(pauses, 49);

  const missing = heldRename("ENOENT", 1);
  assert.throws(() => renameOver("a", "b", { platform: "win32", rename: missing.rename, pause: () => {} }), {
    code: "ENOENT",
  });
  assert.equal(missing.calls.n, 1, "an error that is not a held file is not tried again");

  const posix = heldRename("EPERM", 1);
  assert.throws(() => renameOver("a", "b", { platform: "darwin", rename: posix.rename, pause: () => {} }), {
    code: "EPERM",
  });
  assert.equal(posix.calls.n, 1, "elsewhere EPERM means what it says");
});

// Real Windows only: another process holds the destination open for 300 ms, as a reader of service.json does for an
// instant; the write waits it out. The child is this test's own, ends by itself, and is awaited.
test("on real Windows a file is replaced although a reader holds it open", {
  skip: process.platform !== "win32" && "real Windows only",
}, async (t) => {
  const dir = tempDir(t);
  const path = join(dir, "service.json");
  writeFileSync(path, "old\n");
  const holder = spawn(
    process.execPath,
    [
      "-e",
      "const fs=require('node:fs');const fd=fs.openSync(process.argv[1],'r');process.stdout.write('open\\n');setTimeout(()=>fs.closeSync(fd),300);",
      path,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  try {
    await once(holder.stdout, "data");
    writeFileAtomic(path, "new\n", { mode: 0o600 });
    assert.equal(readFileSync(path, "utf8"), "new\n");
    assert.deepEqual(readdirSync(dir), ["service.json"], "no temporary file is left");
  } finally {
    if (holder.exitCode === null) await once(holder, "exit");
  }
});
