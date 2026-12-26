// How taskstate compares the directories of a session, a task and its entries (packages/claude-plugin/bin/task-dirs.mjs):
// on Windows one folder in any case and with either separator, as VS Code's terminal (`c:\Users\…`) and Git Bash or
// Explorer (`C:\Users\…`) report the same directory; elsewhere exactly. The Windows rules run on every platform with
// made-up paths; the real file system is read only through a temporary directory.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
// @ts-expect-error Standalone JavaScript beside taskstate, without declarations.
import { dirInside, dirKey, nearDir, openedIn, resolveDir } from "../../packages/claude-plugin/bin/task-dirs.mjs";
import { tempRoot } from "../cli/cli-helpers.ts";

test("on Windows a directory's key folds case, separators and a trailing separator; elsewhere it is the path", () => {
  assert.equal(dirKey("c:\\Users\\Me\\api\\", "win32"), dirKey("C:/USERS/me/api", "win32"));
  assert.equal(dirKey("C:\\", "win32"), "c:\\", "a drive root keeps its separator");
  assert.equal(dirKey("\\\\NAS\\Share\\Work", "win32"), dirKey("\\\\nas\\share\\work\\", "win32"));
  assert.notEqual(dirKey("/Users/Me/api", "darwin"), dirKey("/Users/me/api", "darwin"));
  assert.equal(dirKey("/Users/Me/api", "linux"), "/Users/Me/api");
});

test("openedIn: a write from the task's directory or below it, in another case on Windows only", () => {
  const home = "C:\\Users\\me";
  assert.equal(openedIn("c:\\users\\me\\api", "C:\\Users\\me\\api", home, "win32"), true, "VS Code vs Git Bash");
  assert.equal(openedIn("c:\\users\\ME\\api\\src", "C:\\Users\\me\\api", home, "win32"), true, "below it");
  assert.equal(openedIn("C:/Users/me/api/src", "C:\\Users\\me\\api", home, "win32"), true, "either separator");
  assert.equal(openedIn("C:\\Users\\me\\api2", "C:\\Users\\me\\api", home, "win32"), false, "a sibling");
  assert.equal(openedIn("C:\\Users\\me\\web", "C:\\Users\\me\\api", home, "win32"), false);
  assert.equal(openedIn("C:\\Users\\me\\api", "c:\\users\\ME", home, "win32"), false, "home counts only as itself");
  assert.equal(openedIn("c:\\users\\me", "C:\\Users\\me", home, "win32"), true, "home is itself");
  assert.equal(openedIn("C:\\work", "c:\\", home, "win32"), false, "the root counts only as itself");

  assert.equal(openedIn("/home/me/api/src", "/home/me/api", "/home/me", "linux"), true);
  assert.equal(openedIn("/home/me/API", "/home/me/api", "/home/me", "linux"), false, "POSIX is case-sensitive");
  assert.equal(openedIn("/home/me/api2", "/home/me/api", "/home/me", "linux"), false);
  assert.equal(openedIn("/home/me/api", "/home/me", "/home/me", "linux"), false);
  assert.equal(openedIn("/home/me/api", "/", null, "linux"), false);
});

test("nearDir: an entry's recorded directory is near in another case on Windows, never through home or the root", () => {
  const near = nearDir("C:\\Users\\me\\api", "C:\\Users\\me", "win32");
  for (const d of ["c:\\users\\me\\api", "c:\\users\\me\\API\\src", "C:/Users/me/api/", "C:\\Users\\me\\api\\src\\x"]) {
    assert.equal(near(d), true, d);
  }
  for (const d of ["c:\\users\\me", "C:\\", "C:\\Users\\me\\api2", "D:\\Users\\me\\api"]) {
    assert.equal(near(d), false, d);
  }
  assert.equal(nearDir("c:\\users\\ME", "C:\\Users\\me", "win32")("C:\\Users\\me\\api"), false, "home is wide");
  assert.equal(nearDir("C:\\Users\\me\\api\\src", null, "win32")("c:\\users\\me\\api"), true, "one above it");

  const posix = nearDir("/home/me/api", "/home/me", "linux");
  assert.equal(posix("/home/me/api/src"), true);
  assert.equal(posix("/home/me/API"), false, "POSIX is case-sensitive");
  assert.equal(posix("/home/me"), false);
  assert.equal(dirInside("/home/me/api", "/", "linux"), true);
});

test("resolveDir resolves links with the native realpath and a missing directory lexically", (t: TestContext) => {
  const root = realpathSync.native(tempRoot(t));
  const real = join(root, "Real");
  mkdirSync(real);
  symlinkSync(real, join(root, "link"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(resolveDir(join(root, "link")), real);
  assert.equal(resolveDir(join(root, "gone", "..", "missing")), join(root, "missing"));
  assert.equal(resolveDir("relative/dir"), null);
  assert.equal(resolveDir(undefined), null);
  // On Windows a cwd in another case comes back with the case on disk; a missing one keeps its own.
  const calls: string[] = [];
  const native = (p: string) => {
    calls.push(p);
    if (p.toLowerCase() === "c:\\users\\me\\api") return "C:\\Users\\me\\api";
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  assert.equal(resolveDir("c:\\users\\me\\api", "win32", native), "C:\\Users\\me\\api");
  assert.equal(resolveDir("c:\\users\\me\\gone\\", "win32", native), "c:\\users\\me\\gone");
  assert.equal(resolveDir("api", "win32", native), null);
  assert.deepEqual(calls, ["c:\\users\\me\\api", "c:\\users\\me\\gone\\"]);
});
