// Tests for the file key store's housekeeping: `delete` syncs the key directory after removing the file, and `set`
// first removes this account's temporary files an interrupted write left (older than a minute), leaving younger ones
// and every other name alone. The directory sync is observed by wrapping fs.fsyncSync (the descriptor's file type
// says whether a directory was synced) and made to fail the same way. Every key here is made up.
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileKeyStore } from "../../packages/cli/src/keystore.ts";
import { tempRoot } from "./cli-helpers.ts";

const KEY = "madeupkey-AAA_bbb-CCC";
const POSIX_ONLY = process.platform === "win32" && "Windows skips directory sync and POSIX chmod permission bits";

/** A temporary file name as the atomic writer makes it for `file`. */
const temp = (file: string, hex: string) => `.${file}.agent-whisker-${hex}.tmp`;

function setup(t: TestContext): { dir: string; store: ReturnType<typeof fileKeyStore> } {
  const dir = join(tempRoot(t), "keys");
  return { dir, store: fileKeyStore(dir) };
}

/** Wraps fsyncSync; `dirSyncs` counts the calls on a directory descriptor, and `fail` makes them throw EIO. */
function watchSync(t: TestContext): { dirSyncs: () => number; fail: (on: boolean) => void } {
  const real = fs.fsyncSync;
  let count = 0;
  const state = { failing: false };
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) {
      count++;
      if (state.failing) throw Object.assign(new Error("made-up sync failure"), { code: "EIO" });
    }
    return real(fd);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return {
    dirSyncs: () => count,
    fail: (on) => {
      state.failing = on;
    },
  };
}

test("delete of an existing key syncs the directory after the file is gone", { skip: POSIX_ONLY }, (t) => {
  const { dir, store } = setup(t);
  store.set("acct", KEY);
  const sync = watchSync(t);
  store.set("acct", KEY);
  assert.ok(sync.dirSyncs() > 0, "the watch sees the directory sync a set makes");
  const before = sync.dirSyncs();
  store.delete("acct");
  assert.equal(existsSync(join(dir, "acct.key")), false);
  assert.ok(sync.dirSyncs() > before, "the directory was synced");
  assert.equal(store.get("acct"), null);
});

test("a failing directory sync is reported by delete, after the file is gone", { skip: POSIX_ONLY }, (t) => {
  const { dir, store } = setup(t);
  store.set("acct", KEY);
  const sync = watchSync(t);
  sync.fail(true);
  assert.throws(
    () => store.delete("acct"),
    (error: Error) => !error.message.includes(KEY) && (error as { code?: string }).code === "EIO",
  );
  assert.equal(existsSync(join(dir, "acct.key")), false, "the file was removed before the sync failed");
});

test("delete of a missing key is no error, and a real I/O failure still is", { skip: POSIX_ONLY }, (t) => {
  const { dir, store } = setup(t);
  assert.doesNotThrow(() => store.delete("absent"), "no directory yet");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assert.doesNotThrow(() => store.delete("absent"), "directory, no file");

  store.set("acct", KEY);
  chmodSync(dir, 0o500);
  t.after(() => chmodSync(dir, 0o700));
  assert.throws(
    () => store.delete("acct"),
    (error: Error) => (error as { code?: string }).code === "EACCES" && !error.message.includes(KEY),
  );
  chmodSync(dir, 0o700);
  assert.equal(existsSync(join(dir, "acct.key")), true, "the key is still there after the failure");
});

test("set removes this account's temporary files older than a minute, and only those", (t) => {
  const { dir, store } = setup(t);
  store.set("acct", "first-AAA");
  const now = Date.now() / 1000;
  const files: Record<string, number> = {
    [temp("acct.key", "0123456789ab")]: now - 120,
    [temp("acct.key", "ba9876543210")]: now - 3600,
    [temp("acct.key", "aaaaaaaaaaaa")]: now - 10,
    [temp("other.key", "0123456789ab")]: now - 3600,
    "notes.txt": now - 3600,
    ".acct.key.leftover": now - 3600,
  };
  for (const [name, mtime] of Object.entries(files)) {
    writeFileSync(join(dir, name), "x", { mode: 0o600 });
    utimesSync(join(dir, name), mtime, mtime);
  }
  store.set("acct", KEY);
  const left = readdirSync(dir).sort();
  assert.deepEqual(
    left,
    [
      ".acct.key.leftover",
      temp("acct.key", "aaaaaaaaaaaa"),
      temp("other.key", "0123456789ab"),
      "acct.key",
      "notes.txt",
    ].sort(),
  );
  assert.equal(store.get("acct"), KEY);
});

test("no key store error holds the key", { skip: POSIX_ONLY }, (t) => {
  const { dir, store } = setup(t);
  store.set("acct", KEY);
  chmodSync(dir, 0o500);
  t.after(() => chmodSync(dir, 0o700));
  for (const action of [() => store.set("acct", KEY), () => store.delete("acct")]) {
    assert.throws(action, (error: Error) => !error.message.includes(KEY) && !String(error.stack).includes(KEY));
  }
});
