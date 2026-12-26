// Test blob storage, integrity checks, file layout and permissions, reference tracking, and crash durability.
// Stores live in temporary directories. Crash children have a 10-second deadline; concurrent writers have 30 seconds and are reaped at teardown.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { MAX_BLOB_BYTES } from "../../packages/core/src/blobs.ts";
import { CRASH_ENV } from "../../packages/core/src/crashpoints.ts";
import { pruneBlobs } from "../../packages/core/src/index.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { blobBytes } from "../fixtures/blob-bytes.ts";
import { observersFor } from "./observer-helpers.ts";
import { fixtures, newStore, startChild, tempDir, throwsStoreError } from "./store-helpers.ts";

const windows = process.platform === "win32";

/** Open a handle and close it at teardown. Disable the yield timer because these tests do not exercise yielding. */
function open(t: TestContext, home: string): Store {
  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  t.after(() => store.close());
  return store;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** List sorted paths of regular files relative to truth/blobs, excluding tmp. The layout is at most three levels deep. */
function blobFiles(home: string): string[] {
  const root = join(home, "truth", "blobs");
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    assert.ok(depth <= 3, "blob directories are deeper than expected");
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!(depth === 0 && entry.name === "tmp")) walk(path, depth + 1);
      } else {
        out.push(relative(root, path));
      }
    }
  };
  walk(root, 0);
  return out.sort();
}

/** List sorted filenames in truth/blobs/tmp. */
function tmpFiles(home: string): string[] {
  return readdirSync(join(home, "truth", "blobs", "tmp")).sort();
}

/** Resolve a blob path using the first and second pairs of hash characters as directory names. */
function targetOf(home: string, hash: string): string {
  return join(home, "truth", "blobs", hash.slice(0, 2), hash.slice(2, 4), hash);
}

// put returns a lowercase SHA-256 and stores the bytes under two hash-prefix directories.
// get returns the same bytes in a plain Uint8Array, has finds the file, and empty content is valid.
// Successful writes leave tmp empty, and mutating either the input or returned bytes cannot change the file.
test("put stores bytes under their sha256 and get reads them back", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const bytes = blobBytes("roundtrip", 0, 5000);
  const hash = store.blobs.put(bytes);
  assert.equal(hash, sha256Hex(bytes));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(blobFiles(home), [join(hash.slice(0, 2), hash.slice(2, 4), hash)]);
  assert.deepEqual(new Uint8Array(readFileSync(targetOf(home, hash))), bytes);
  assert.equal(store.blobs.has(hash), true);

  const read = store.blobs.get(hash);
  assert.equal(Object.getPrototypeOf(read), Uint8Array.prototype);
  assert.deepEqual(read, bytes);
  // Mutating the caller's input or the read copy must not affect the stored file.
  bytes[0] = (bytes[0] ?? 0) ^ 0xff;
  read[1] = (read[1] ?? 0) ^ 0xff;
  assert.deepEqual(store.blobs.get(hash), blobBytes("roundtrip", 0, 5000));

  // Buffer is a Uint8Array too, and empty content hashes to the SHA-256 of the empty string.
  const empty = store.blobs.put(new Uint8Array(0));
  assert.equal(empty, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.deepEqual(store.blobs.get(empty), new Uint8Array(0));
  assert.equal(store.blobs.put(Buffer.from("hello")), sha256Hex(Buffer.from("hello")));
  assert.deepEqual(tmpFiles(home), []);
});

// Storing identical content twice returns the same hash without rewriting or leaving a temporary file.
test("storing the same bytes twice keeps one file", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const bytes = blobBytes("twice", 0, 3000);
  const first = store.blobs.put(bytes);
  const mtime = statSync(targetOf(home, first)).mtimeMs;
  const second = store.blobs.put(blobBytes("twice", 0, 3000));
  assert.equal(second, first);
  assert.deepEqual(blobFiles(home), [join(first.slice(0, 2), first.slice(2, 4), first)]);
  assert.equal(statSync(targetOf(home, first)).mtimeMs, mtime, "the existing file was not rewritten");
  assert.deepEqual(tmpFiles(home), []);
});

// get recomputes SHA-256 and reports CorruptBlob on changes, truncation, or extra bytes; has still sees the file.
test("get reports a file whose bytes were changed as CorruptBlob", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const bytes = blobBytes("corrupt", 0, 4096);
  const hash = store.blobs.put(bytes);
  const path = targetOf(home, hash);

  const flipped = Uint8Array.from(bytes);
  flipped[100] = (flipped[100] ?? 0) ^ 0x01;
  writeFileSync(path, flipped);
  throwsStoreError(() => store.blobs.get(hash), "CorruptBlob", { hash });
  assert.equal(store.blobs.has(hash), true);

  writeFileSync(path, bytes.subarray(0, 4095));
  throwsStoreError(() => store.blobs.get(hash), "CorruptBlob");
  writeFileSync(path, Buffer.concat([bytes, Buffer.from([0])]));
  throwsStoreError(() => store.blobs.get(hash), "CorruptBlob");
  writeFileSync(path, new Uint8Array(0));
  throwsStoreError(() => store.blobs.get(hash), "CorruptBlob");

  // Restoring the bytes makes the blob readable again because get does not cache integrity results.
  writeFileSync(path, bytes);
  assert.deepEqual(store.blobs.get(hash), bytes);
});

// An absent file gives MissingBlob from get and false from has, whether it was never stored or was removed.
test("get reports an absent blob as MissingBlob and has returns false", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const never = sha256Hex(Buffer.from("never stored"));
  assert.equal(store.blobs.has(never), false);
  throwsStoreError(() => store.blobs.get(never), "MissingBlob", { hash: never });

  const hash = store.blobs.put(Buffer.from("stored then removed"));
  unlinkSync(targetOf(home, hash));
  assert.equal(store.blobs.has(hash), false);
  throwsStoreError(() => store.blobs.get(hash), "MissingBlob");
});

// put accepts Uint8Array (including Buffer) up to 2 GiB. get and has require exactly 64 lowercase hex characters,
// so a hash cannot escape truth/blobs. Invalid inputs report InvalidEvent without writing.
test("put, get and has refuse what is not bytes or not a blob hash", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  assert.equal(MAX_BLOB_BYTES, 2 * 1024 * 1024 * 1024);
  for (const bad of ["text", [1, 2, 3], new ArrayBuffer(4), new DataView(new ArrayBuffer(4)), null, undefined, 7]) {
    throwsStoreError(() => store.blobs.put(bad as unknown as Uint8Array), "InvalidEvent");
  }
  // Override byteLength on a small array rather than allocating more than 2 GiB. put rejects it before reading any bytes.
  const huge = new Uint8Array(1);
  Object.defineProperty(huge, "byteLength", { value: MAX_BLOB_BYTES + 1 });
  throwsStoreError(() => store.blobs.put(huge), "InvalidEvent");
  const hash = sha256Hex(Buffer.from("x"));
  for (const bad of [hash.toUpperCase(), hash.slice(1), `${hash}0`, "../../journal.db", `../${hash.slice(3)}`, "", 5]) {
    throwsStoreError(() => store.blobs.get(bad as string), "InvalidEvent");
    throwsStoreError(() => store.blobs.has(bad as string), "InvalidEvent");
  }
  assert.deepEqual(blobFiles(home), []);
  assert.deepEqual(tmpFiles(home), []);
});

// Store directories, including the two hash-prefix directories, use mode 0700 and files use 0600.
// The modes are applied after creation and hold even with umask 0. Skip the check on Windows, where these bits do not apply.
test("blob files are 0600 and their directories 0700", { skip: windows && "Windows has no POSIX modes" }, (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const saved = process.umask(0);
  let hash: string;
  try {
    hash = store.blobs.put(blobBytes("modes", 0, 100));
  } finally {
    process.umask(saved);
  }
  const mode = (path: string) => statSync(path).mode & 0o777;
  assert.equal(mode(targetOf(home, hash)), 0o600);
  assert.equal(mode(join(home, "truth", "blobs", hash.slice(0, 2))), 0o700);
  assert.equal(mode(join(home, "truth", "blobs", hash.slice(0, 2), hash.slice(2, 4))), 0o700);
});

// If another writer installs the blob before rename, put still succeeds with the same hash and removes its temporary file.
// Use beforeRename to create that outcome after the initial existence check; actual process scheduling is nondeterministic.
test("a put that finds its target taken at rename time discards its temp file", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const bytes = blobBytes("taken", 0, 2048);
  const hash = sha256Hex(bytes);
  let calls = 0;
  observersFor(t).host.storeIO.blobs.beforeRename = (target) => {
    calls += 1;
    assert.equal(target, targetOf(home, hash));
    assert.equal(tmpFiles(home).length, 1, "the temp file is written before the rename");
    writeFileSync(target, bytes, { mode: 0o600 });
  };
  try {
    assert.equal(store.blobs.put(bytes), hash);
  } finally {
    observersFor(t).host.storeIO.blobs.beforeRename = () => {};
  }
  assert.equal(calls, 1);
  assert.deepEqual(tmpFiles(home), []);
  assert.deepEqual(blobFiles(home), [join(hash.slice(0, 2), hash.slice(2, 4), hash)]);
  assert.deepEqual(store.blobs.get(hash), bytes);
});

// Two children start together and write the same 30 blobs in the same order. Both get identical hashes and leave one complete file per blob and no temp files.
// Report observed rename races for diagnostics only; whether they happen depends on scheduling.
test("two processes storing the same bytes at once both succeed", async (t) => {
  const parent = tempDir(t);
  const home = newStore(parent);
  const go = join(parent, "go");
  const count = 30;
  const size = 64 * 1024;
  const children = [0, 1].map(() => startChild(t, "blob-put.ts", [home, "same", String(count), String(size), go]));
  for (const child of children) await child.waitForLine((line) => line === "ready", 10_000);
  writeFileSync(go, "");
  const results = await Promise.all(children.map((child) => child.exited));
  for (const [i, result] of results.entries()) {
    assert.deepEqual(result, { code: 0, signal: null }, children[i]?.stderr() ?? "");
  }
  const expected = Array.from({ length: count }, (_, i) => sha256Hex(blobBytes("same", i, size)));
  for (const child of children) {
    assert.deepEqual(
      child.lines.filter((line) => line.startsWith("put ")),
      expected.map((hash, i) => `put ${i} ${hash}`),
    );
    assert.equal(child.lines.at(-1), "done");
  }
  const races = children.flatMap((child) => child.lines.filter((line) => line.startsWith("race ")));
  t.diagnostic(`puts that found the target taken at rename time: ${races.length} of ${2 * count}`);

  assert.deepEqual(
    blobFiles(home),
    [...expected].sort().map((hash) => join(hash.slice(0, 2), hash.slice(2, 4), hash)),
  );
  assert.deepEqual(tmpFiles(home), []);
  const store = open(t, home);
  for (const [i, hash] of expected.entries()) assert.deepEqual(store.blobs.get(hash), blobBytes("same", i, size));
});

// unreferenced lists blobs absent from every requires row, sorted by hash. Insert a valid journal row first to satisfy the requires foreign key.
// append.test.ts covers the same behavior with a real append. Temporary files and paths outside the blob naming layout do not count.
test("unreferenced lists the blobs no requires row points at", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  assert.deepEqual(store.blobs.unreferenced(), []);
  const [a, b, c] = ["alpha", "beta", "gamma"].map((text) => store.blobs.put(Buffer.from(text))) as [
    string,
    string,
    string,
  ];
  assert.deepEqual(store.blobs.unreferenced(), [a, b, c].sort());

  const db = new DatabaseSync(join(home, "truth", "journal.db"), { timeout: 5000 });
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const insertRow = db.prepare(
      `INSERT INTO events(seq, at_ms, scope, tier, stream, actor, entry, kind, subject, payload, evidence)
       VALUES (?, 0, 'user', 'open', 'registry', 'human', 'test', 'test.event', 'subject', '{}', NULL)`,
    );
    const first = Number(insertRow.run(1).lastInsertRowid);
    const second = Number(insertRow.run(2).lastInsertRowid);
    const insertRequire = db.prepare("INSERT INTO requires(seq, blob) VALUES (?, ?)");
    insertRequire.run(first, a);
    insertRequire.run(second, a);
    insertRequire.run(second, c);
  } finally {
    db.close();
  }
  assert.deepEqual(store.blobs.unreferenced(), [b]);

  // Exclude temporary files, malformed hash names, and hashes in mismatched prefix directories.
  writeFileSync(join(home, "truth", "blobs", "tmp", "0".repeat(32)), "partial");
  writeFileSync(join(home, "truth", "blobs", a.slice(0, 2), a.slice(2, 4), "notes.txt"), "stray");
  const misplaced = sha256Hex(Buffer.from("misplaced"));
  writeFileSync(join(home, "truth", "blobs", a.slice(0, 2), a.slice(2, 4), misplaced), "misplaced");
  const expected = misplaced.startsWith(a.slice(0, 4)) ? [b, misplaced].sort() : [b];
  assert.deepEqual(store.blobs.unreferenced(), expected);
});

test("GC keeps historical extraction and other dependencies, including unreadable version declarations", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const put = (text: string) => store.blobs.put(Buffer.from(text));
  const raw = put("legacy binary");
  const orphan = put("uncommitted");
  const textHash = put("extracted");
  const outlineHash = put("outline");
  const shared = put("also referenced elsewhere");
  const malformed = put("unrecognized payload");
  const db = new DatabaseSync(join(home, "truth", "journal.db"));
  try {
    const event =
      db.prepare(`INSERT INTO events(at_ms, scope, tier, stream, actor, entry, kind, subject, payload, evidence)
      VALUES (0, 'user', 'open', 'library', 'human', 'test', ?, 'subject', ?, NULL)`);
    const dep = db.prepare("INSERT INTO requires(seq,blob) VALUES (?,?)");
    const append = (kind: string, payload: string, hashes: string[]) => {
      const seq = event.run(kind, payload).lastInsertRowid;
      for (const hash of hashes) dep.run(seq, hash);
    };
    for (const sourceHash of [raw, shared])
      append("doc.version", JSON.stringify({ sourceHash, textHash, outlineHash }), [sourceHash, textHash, outlineHash]);
    append("test.event", "{}", [shared]);
    append("doc.version", JSON.stringify({ textHash: "bad", outlineHash }), [malformed]);
    append("doc.version", "null", [malformed]);
  } finally {
    db.close();
  }
  assert.deepEqual(store.blobs.unreferenced(), [raw, orphan].sort());
  store.close();
  const dir = join(home, "truth", "blobs");
  const stray = join(dir, "ff", "ff", "keep.txt");
  mkdirSync(join(dir, "ff", "ff"), { recursive: true });
  writeFileSync(stray, "leave me");
  writeFileSync(join(dir, "tmp", "0".repeat(32)), "partial");
  assert.deepEqual(pruneBlobs({ home }), {
    checked: 6,
    removed: 2,
    reclaimedBytes: Buffer.byteLength("legacy binaryuncommitted"),
  });
  for (const hash of [textHash, outlineHash, shared, malformed]) assert.ok(existsSync(targetOf(home, hash)));
  assert.ok(!existsSync(join(dir, raw.slice(0, 2), raw.slice(2, 4))));
  assert.ok(existsSync(stray));
  assert.deepEqual(tmpFiles(home), []);
  assert.deepEqual(pruneBlobs({ home }), { checked: 4, removed: 0, reclaimedBytes: 0 });
  throwsStoreError(() => pruneBlobs({ home: "  " }), "InvalidEvent");
});

test("GC refuses an unknown journal before touching any blobs or temporary files", (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const orphan = store.blobs.put(Buffer.from("not referenced"));
  store.close();
  const temp = join(home, "truth", "blobs", "tmp", "0".repeat(32));
  writeFileSync(temp, "incomplete");
  const journal = new DatabaseSync(join(home, "truth", "journal.db"));
  try {
    journal.exec("PRAGMA user_version = 99");
  } finally {
    journal.close();
  }
  throwsStoreError(() => pruneBlobs({ home }), "StoreTooNew");
  assert.ok(existsSync(targetOf(home, orphan)));
  assert.ok(existsSync(temp));
});

/** Run a child that writes a blob and crashes at crashAt. Return its exit code and stdout lines. */
function putInChild(home: string, crashAt: string, seed: string, size: number) {
  const env: NodeJS.ProcessEnv = { ...process.env, [CRASH_ENV]: crashAt };
  const result = spawnSync(process.execPath, [join(fixtures, "blob-put.ts"), home, seed, "1", String(size)], {
    env,
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, result.stderr);
  return { status: result.status, lines: result.stdout.split("\n").filter((line) => line !== "") };
}

// A crash before rename leaves only a temp file; a crash after rename leaves a complete, readable blob.
// The random temp name lets a retry store the same bytes successfully without changing the orphan.
// openStore removes that orphan once it is more than a day old.
test("a put killed at any blob crash point leaves the blob absent or whole, and the next put succeeds", (t) => {
  const cases = [
    { point: "blob.tmp-written", stored: false },
    { point: "blob.tmp-synced", stored: false },
    { point: "blob.renamed", stored: true },
    { point: "blob.dir-synced", stored: true },
  ];
  const parent = tempDir(t);
  for (const { point, stored } of cases) {
    const home = newStore(parent, point);
    const size = 300 * 1024;
    const bytes = blobBytes(point, 0, size);
    const hash = sha256Hex(bytes);
    const child = putInChild(home, point, point, size);
    assert.equal(child.status, 137, `${point}: ${JSON.stringify(child.lines)}`);
    assert.deepEqual(child.lines, ["ready"], point);

    const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
    try {
      assert.equal(store.blobs.has(hash), stored, point);
      if (stored) assert.deepEqual(store.blobs.get(hash), bytes, point);
      else throwsStoreError(() => store.blobs.get(hash), "MissingBlob");
      const leftovers = tmpFiles(home);
      assert.equal(leftovers.length, stored ? 0 : 1, `${point}: ${JSON.stringify(leftovers)}`);

      assert.equal(store.blobs.put(bytes), hash, point);
      assert.deepEqual(store.blobs.get(hash), bytes, point);
      assert.deepEqual(blobFiles(home), [join(hash.slice(0, 2), hash.slice(2, 4), hash)], point);
      assert.deepEqual(tmpFiles(home), leftovers, `${point}: the next put leaves only the old leftover`);
    } finally {
      store.close();
    }
  }
});

// Blob calls on a closed handle fail with Closed before doing any work.
test("a closed handle refuses blob calls", (t) => {
  const home = newStore(tempDir(t));
  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  const hash = store.blobs.put(Buffer.from("before close"));
  store.close();
  throwsStoreError(() => store.blobs.put(Buffer.from("after close")), "Closed");
  throwsStoreError(() => store.blobs.get(hash), "Closed");
  throwsStoreError(() => store.blobs.has(hash), "Closed");
  throwsStoreError(() => store.blobs.unreferenced(), "Closed");
});

// Only regular files count as blobs. A directory or symlink at the expected path gives false from has and MissingBlob from get.
// In particular, get must not follow links outside truth/blobs.
test("a directory or a symlink where a blob file should be is not a blob", {
  skip:
    windows &&
    "making a symbolic link on Windows needs Developer Mode or an administrator, which a test cannot count on",
}, (t) => {
  const home = newStore(tempDir(t));
  const store = open(t, home);
  const asDir = sha256Hex(Buffer.from("dir"));
  mkdirSync(targetOf(home, asDir), { recursive: true });
  assert.equal(store.blobs.has(asDir), false);
  throwsStoreError(() => store.blobs.get(asDir), "MissingBlob");

  const outside = join(tempDir(t), "outside");
  writeFileSync(outside, "link");
  const asLink = sha256Hex(Buffer.from("link"));
  mkdirSync(join(home, "truth", "blobs", asLink.slice(0, 2), asLink.slice(2, 4)), { recursive: true });
  symlinkSync(outside, targetOf(home, asLink));
  assert.equal(store.blobs.has(asLink), false);
  throwsStoreError(() => store.blobs.get(asLink), "MissingBlob");
});
