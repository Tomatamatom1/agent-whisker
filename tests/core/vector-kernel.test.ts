// Tests the dot-product kernel (core/src/vector-kernel.ts): that its checked-in bytes are the compiled vector-kernel.wat,
// and that what it scores equals a plain loop over made-up vectors, for several dimensions, row counts and growth of
// its memory.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { InternalError } from "../../packages/core/src/errors.ts";
import {
  KERNEL_MAX_DIMS,
  KERNEL_WASM_BASE64,
  scoreRows,
  setKernelQuery,
} from "../../packages/core/src/vector-kernel.ts";

const source = join(import.meta.dirname, "..", "..", "packages", "core", "src", "vector-kernel.wat");

test("the checked-in kernel bytes are what wabt compiles vector-kernel.wat to", async () => {
  const wabt = await createRequire(import.meta.url)("wabt")();
  const compiled = wabt.parseWat("vector-kernel.wat", readFileSync(source, "utf8"), { simd: true }).toBinary({});
  assert.equal(Buffer.from(compiled.buffer).toString("base64"), KERNEL_WASM_BASE64);
  assert.equal(Buffer.from(KERNEL_WASM_BASE64, "base64").byteLength, 231);
});

/** A repeatable stream of signed bytes from -127 to 127. */
function bytes(seed: number, length: number): Int8Array {
  let state = seed;
  return Int8Array.from({ length }, () => {
    state = (state * 1103515245 + 12345) >>> 0;
    return (state % 255) - 127;
  });
}

/** n rows of dims signed bytes and their float32 inverse norms, laid out as the kernel reads them. */
function block(rows: Int8Array, inverse: Float32Array): Uint8Array {
  const out = new Uint8Array(rows.byteLength + inverse.byteLength);
  out.set(new Uint8Array(rows.buffer, rows.byteOffset, rows.byteLength));
  out.set(new Uint8Array(inverse.buffer, inverse.byteOffset, inverse.byteLength), rows.byteLength);
  return out;
}

test("the kernel scores rows as a plain loop does, exactly, from small to large blocks", () => {
  for (const [dims, n] of [
    [16, 1],
    [384, 37],
    [768, 500],
    [1024, 2],
    [KERNEL_MAX_DIMS, 40],
    [384, 3000],
  ] as const) {
    const query = bytes(7 + dims, dims);
    const rows = bytes(11 + n, dims * n);
    const inverse = Float32Array.from({ length: n }, (_, i) => 1 / (1000 + i));
    setKernelQuery(query);
    const scores = scoreRows(block(rows, inverse), n, dims);
    assert.equal(scores.length, n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = 0; j < dims; j++) sum += (query[j] ?? 0) * (rows[i * dims + j] ?? 0);
      assert.equal(scores[i], Math.fround(Math.fround(sum) * (inverse[i] ?? 0)), `row ${i} of ${n} at ${dims}`);
    }
  }
});

test("the kernel refuses a query or a block that is not the shape it reads", () => {
  assert.throws(() => setKernelQuery(new Int8Array(15)), InternalError);
  assert.throws(() => setKernelQuery(new Int8Array(0)), InternalError);
  assert.throws(() => setKernelQuery(new Int8Array(KERNEL_MAX_DIMS + 16)), InternalError);
  setKernelQuery(new Int8Array(16));
  assert.throws(() => scoreRows(new Uint8Array(19), 1, 16), InternalError);
});
