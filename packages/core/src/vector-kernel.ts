// The source is vector-kernel.wat beside this file; a test compiles it with wabt and requires it to equal
// KERNEL_WASM_BASE64. No JavaScript fallback: every Node core supports has WebAssembly SIMD.
// One instance per process; its memory only grows, to the largest document scored. Synchronous, so a scan never
// interleaves with another.
import { InternalError } from "./errors.ts";

/** Compiled by wabt 1.0.39 with SIMD. */
export const KERNEL_WASM_BASE64 =
  "AGFzbQEAAAABCgFgBn9/f39/fwADAgEABQMBAAEHEQIGbWVtb3J5AgAEZG90OAAACrQBAbEBAgN/A3sgASEIAkADQCAGIAJPDQH9DAAAAAAAAAAAAAAAAAAAAAAhCUEAIQcDQCAAIAdq/QAAACEKIAggB2r9AAAAIQsgCSAKIAv9nAH9fiAKIAv9nQH9fv2uAf2uASEJIAdBEGohByAHIANJDQALIAUgBkECdGogCf0bACAJ/RsBaiAJ/RsCIAn9GwNqarIgBCAGQQJ0aioAAJQ4AAAgCCADaiEIIAZBAWohBgwACwsL";

/** The kernel keeps the query in the first 4096 bytes of its memory. */
export const KERNEL_MAX_DIMS = 4096;

/** A multiple of 16, so the rows sit aligned. */
const ROWS_AT = KERNEL_MAX_DIMS;

const PAGE = 65_536;

/** Node's types do not declare these. */
declare namespace WebAssembly {
  class Memory {
    readonly buffer: ArrayBuffer;
    grow(pages: number): number;
  }
  class Module {
    constructor(bytes: Uint8Array);
  }
  class Instance {
    constructor(module: Module);
    readonly exports: Record<string, unknown>;
  }
}

type Kernel = { memory: WebAssembly.Memory; dot8: (...args: number[]) => void };

let loaded: Kernel | undefined;

function kernel(): Kernel {
  if (loaded !== undefined) return loaded;
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(KERNEL_WASM_BASE64, "base64")));
  const { memory, dot8 } = exports;
  if (!(memory instanceof WebAssembly.Memory) || typeof dot8 !== "function") {
    throw new InternalError("the vector kernel does not export memory and dot8");
  }
  loaded = { memory, dot8: (...args) => void dot8(...args) };
  return loaded;
}

/** Every later scoreRows reads this query. */
export function setKernelQuery(query: Int8Array): void {
  const { memory } = kernel();
  if (query.length === 0 || query.length % 16 !== 0 || query.length > KERNEL_MAX_DIMS) {
    throw new InternalError(`a kernel query has 16 to ${KERNEL_MAX_DIMS} bytes in whole sixteens, not ${query.length}`);
  }
  new Int8Array(memory.buffer, 0, query.length).set(query);
}

/**
 * block holds n rows of dims signed bytes, then n little-endian float32 inverse norms. Returns a view of the kernel's
 * memory, valid until the next call.
 */
export function scoreRows(block: Uint8Array, n: number, dims: number): Float32Array {
  const { memory, dot8 } = kernel();
  if (block.byteLength !== n * (dims + 4)) {
    throw new InternalError(
      `a block of ${n} rows of ${dims} bytes holds ${n * (dims + 4)} bytes, not ${block.byteLength}`,
    );
  }
  const outAt = ROWS_AT + block.byteLength;
  const need = outAt + n * 4;
  if (memory.buffer.byteLength < need) memory.grow(Math.ceil((need - memory.buffer.byteLength) / PAGE));
  new Uint8Array(memory.buffer, ROWS_AT, block.byteLength).set(block);
  dot8(0, ROWS_AT, n, dims, ROWS_AT + n * dims, outAt);
  return new Float32Array(memory.buffer, outAt, n);
}
