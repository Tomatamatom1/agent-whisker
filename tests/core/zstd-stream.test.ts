// The Zstandard reader of the rollouts Codex compressed (zstd-stream.ts): a file read front to back from synchronous
// code, through a worker thread and a ring of slots in shared memory, so that memory does not grow with the file; a
// damaged, cut-short, empty or foreign file is a ZstdError, and a reader closed early stops its worker. Made-up files in
// a temporary directory.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { openZstd, ZstdError } from "../../packages/core/src/zstd-stream.ts";
import { tempDir } from "./store-helpers.ts";

/** About `size` bytes of lines of random hex, which compress to half their size, each different from the last. */
function lines(size: number): Buffer {
  const hex = randomBytes(Math.ceil(size / 2)).toString("hex");
  return Buffer.from(hex.replace(/.{99}/gu, "$&\n"));
}

/** Writes bytes to a file, opens it, and hands its descriptor and size to fn; the descriptor is closed after. */
function withFile<T>(t: TestContext, bytes: Uint8Array, fn: (fd: number, size: number) => T): T {
  const path = join(tempDir(t), "file.zst");
  writeFileSync(path, bytes);
  const fd = openSync(path, "r");
  try {
    return fn(fd, fstatSync(fd).size);
  } finally {
    closeSync(fd);
  }
}

/** Every byte of the stream, taken in pieces of the given size. */
function drain(fd: number, size: number, piece: number): Buffer {
  const stream = openZstd(fd, size);
  try {
    const taken: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(piece);
    for (let n = stream.read(buffer); n > 0; n = stream.read(buffer)) taken.push(Buffer.from(buffer.subarray(0, n)));
    return Buffer.concat(taken);
  } finally {
    stream.close();
  }
}

test("a file several times the ring is read whole and exact, in pieces of any size", (t) => {
  const original = lines(9 * 1024 * 1024);
  const compressed = zstdCompressSync(original);
  assert.ok(compressed.length > 4 * 1024 * 1024 && original.length > 8 * 1024 * 1024);
  withFile(t, compressed, (fd, size) => {
    for (const piece of [3, 4093, 1024 * 1024, 5 * 1024 * 1024]) {
      assert.ok(drain(fd, size, piece).equals(original), `pieces of ${piece} bytes`);
    }
  });
});

test("a small file and a stream that ends are read to the end, and the end stays the end", (t) => {
  withFile(t, zstdCompressSync(Buffer.from("one line\n")), (fd, size) => {
    const stream = openZstd(fd, size);
    const buffer = Buffer.alloc(64);
    assert.equal(stream.read(buffer), 9);
    assert.equal(buffer.subarray(0, 9).toString(), "one line\n");
    assert.equal(stream.read(buffer), 0);
    assert.equal(stream.read(buffer), 0);
    stream.close();
    stream.close();
    assert.equal(stream.read(buffer), 0, "a closed reader gives nothing");
  });
  withFile(t, zstdCompressSync(Buffer.alloc(0)), (fd, size) => assert.equal(drain(fd, size, 16).length, 0));
});

test("a file cut short, damaged, empty or of another format is a ZstdError", (t) => {
  const compressed = zstdCompressSync(lines(2 * 1024 * 1024));
  const bad: [string, Uint8Array][] = [
    ["cut short", compressed.subarray(0, compressed.length - 100)],
    ["cut in the first block", compressed.subarray(0, 40)],
    ["empty", new Uint8Array(0)],
    ["not Zstandard", Buffer.from("these bytes are no frame\n".repeat(40))],
  ];
  for (const [name, bytes] of bad) {
    withFile(t, bytes, (fd, size) => assert.throws(() => drain(fd, size, 4096), ZstdError, name));
  }
});

test("only the bytes up to the size given are read, so a file that grew meanwhile is the version opened", (t) => {
  const first = lines(300_000);
  const compressed = zstdCompressSync(first);
  withFile(t, Buffer.concat([compressed, zstdCompressSync(lines(50_000))]), (fd) => {
    assert.ok(drain(fd, compressed.length, 65536).equals(first));
  });
});

test("a reader closed before the end stops its worker, and many readers in a row do not pile up", (t) => {
  const compressed = zstdCompressSync(lines(12 * 1024 * 1024));
  withFile(t, compressed, (fd, size) => {
    const buffer = Buffer.alloc(1000);
    for (let n = 0; n < 12; n++) {
      const stream = openZstd(fd, size);
      assert.equal(stream.read(buffer), 1000);
      stream.close();
    }
    // The descriptor is still the caller's and still reads the file from the start.
    assert.ok(drain(fd, size, 1024 * 1024).length >= 12 * 1024 * 1024);
  });
});
