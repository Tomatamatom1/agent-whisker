// Byte encoding and digest computation for the two derived identifiers: a project document's first id and a version id.
// Byte order, length prefixes, and domain separators are part of the on-disk format and must survive refactoring
// unchanged: every stored version id and derived document id is computed with them.
import { createHash } from "node:crypto";
import { StoreError } from "./errors.ts";
import type { Tier } from "./ids.ts";

export const MAX_FIELD_BYTES = 16 * 1024 * 1024;

const HASH_BYTES = 32;

// Versioned domain separators prefix each hash: an encoding change requires /2.
const DOC_DOMAIN = "agent-whisker/doc/1";
const VERSION_DOMAIN = "agent-whisker/version/1";

const TAG_BYTES = 0x01;
const TAG_TEXT = 0x02;

/** Validated at construction by bytesField or textField, so consumers need not revalidate. */
type Field = { readonly tag: number; readonly content: Uint8Array };

/** Copies content so later changes to the caller's array cannot affect the field. */
export function bytesField(value: Uint8Array): Field {
  if (!(value instanceof Uint8Array)) throw new StoreError("InvalidEvent", "a bytes field needs a Uint8Array");
  if (value.byteLength > MAX_FIELD_BYTES) {
    throw new StoreError("InvalidEvent", `a field is longer than ${MAX_FIELD_BYTES} bytes`);
  }
  return { tag: TAG_BYTES, content: Uint8Array.from(value) };
}

/**
 * Lone surrogates are refused: Node encodes them as U+FFFD, so different texts would hash alike. U+0000 is allowed:
 * payload text may contain it; checkString in ids.ts bans it in identifiers.
 */
export function textField(value: string): Field {
  if (typeof value !== "string") throw new StoreError("InvalidEvent", "a text field needs a string");
  if (!value.isWellFormed()) throw new StoreError("InvalidEvent", "a text field contains a lone surrogate");
  // UTF-8 uses at least as many bytes as UTF-16 code units; checking first avoids encoding oversized text.
  if (value.length > MAX_FIELD_BYTES) {
    throw new StoreError("InvalidEvent", `a field is longer than ${MAX_FIELD_BYTES} bytes`);
  }
  const content = plain(Buffer.from(value, "utf8"));
  if (content.byteLength > MAX_FIELD_BYTES) {
    throw new StoreError("InvalidEvent", `a field is longer than ${MAX_FIELD_BYTES} bytes`);
  }
  return { tag: TAG_TEXT, content };
}

/** The bytes hashFields hashes: tag (1) + big-endian length (4) + content per field. */
export function encodeFields(fields: readonly Field[]): Uint8Array {
  let total = 0;
  for (const f of fields) total += 5 + f.content.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const f of fields) {
    out[offset] = f.tag;
    view.setUint32(offset + 1, f.content.byteLength, false);
    out.set(f.content, offset + 5);
    offset += 5 + f.content.byteLength;
  }
  return out;
}

/** sha256(encodeFields(fields)) without concatenating: payload fields can reach 1 MiB. */
function hashFields(fields: readonly Field[]): Uint8Array {
  const hash = createHash("sha256");
  const head = new Uint8Array(5);
  const view = new DataView(head.buffer);
  for (const f of fields) {
    head[0] = f.tag;
    view.setUint32(1, f.content.byteLength, false);
    hash.update(head);
    hash.update(f.content);
  }
  return plain(hash.digest());
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return plain(createHash("sha256").update(bytes).digest());
}

export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

/** Lowercase only: a blob hash is a file name and a requires row, so different casing would name a different blob. */
export function fromHex(hex: unknown, byteLength: number): Uint8Array {
  if (typeof hex !== "string" || hex.length !== byteLength * 2 || !/^[0-9a-f]*$/.test(hex)) {
    throw new StoreError("InvalidEvent", `expected ${byteLength * 2} lowercase hex characters`);
  }
  return plain(Buffer.from(hex, "hex"));
}

export function toBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/** Includes tier: ingesting the same source at two tiers creates two documents. Prefer docId in ids.ts, which validates. */
export function docIdDigest(scope: string, tier: Tier, source: string): Uint8Array {
  return hashFields([textField(DOC_DOMAIN), textField(scope), textField(tier), textField(source)]).slice(0, 16);
}

/** Hashes the 32 decoded bytes of each blob hash, not the hex text. */
export function docVersion(sourceHash: string, textHash: string, outlineHash: string, extractor: string): string {
  return toHex(
    hashFields([
      textField(VERSION_DOMAIN),
      bytesField(fromHex(sourceHash, HASH_BYTES)),
      bytesField(fromHex(textHash, HASH_BYTES)),
      bytesField(fromHex(outlineHash, HASH_BYTES)),
      textField(extractor),
    ]),
  );
}

/**
 * node:sqlite returns plain Uint8Array for BLOBs; a Buffer fails strict equality because of its prototype, and small
 * Buffers are slices of a shared memory pool.
 */
function plain(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer);
}
