// Deterministic byte generator shared by blobs.test.ts and its blob-put.ts child.
// Both independently derive identical bytes from (seed, index, size), so the parent can check stored
// blobs without sending their contents. Start with sha256("<seed>/<index>"), repeatedly hash the last
// block, concatenate, and truncate to size bytes. Uses only node:crypto; ceil(size / 32) bounds the loop.
import { createHash } from "node:crypto";

/** Generates size deterministic bytes (0..16 MiB); throws above the limit to prevent accidental huge allocations. */
export function blobBytes(seed: string, index: number, size: number): Uint8Array {
  if (!Number.isInteger(size) || size < 0 || size > 16 * 1024 * 1024) throw new Error(`bad size ${size}`);
  const out = new Uint8Array(size);
  let block: Uint8Array = createHash("sha256").update(`${seed}/${index}`).digest();
  for (let offset = 0; offset < size; offset += 32) {
    out.set(block.subarray(0, Math.min(32, size - offset)), offset);
    block = createHash("sha256").update(block).digest();
  }
  return out;
}
