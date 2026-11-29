// Byte encoding and digest computation for the two derived identifiers: a project document's first id and a version id.
// Byte order, length prefixes, and domain separators are part of the on-disk format and must survive refactoring
// unchanged: every stored version id and derived document id is computed with them.
import { createHash } from "node:crypto";
import { StoreError } from "./errors.ts";
import type { Tier } from "./ids.ts";

/** Maximum field content size: 16 MiB = 16777216 bytes, inclusive. */
export const MAX_FIELD_BYTES = 16 * 1024 * 1024;

/** SHA-256 length: 32 bytes. */
const HASH_BYTES = 32;

// Versioned domain separators prefix each hash: an encoding change requires /2.
const DOC_DOMAIN = "agent-whisker/doc/1";
const VERSION_DOMAIN = "agent-whisker/version/1";

// Field byte-encoding tags.
const TAG_BYTES = 0x01;
const TAG_TEXT = 0x02;

/**
 * An encoded field: tag and content bytes. Constructed and validated by bytesField or textField, so consumers need not
 * revalidate. encodeFields and hashFields write the length prefix.
 */
type Field = { readonly tag: number; readonly content: Uint8Array };

/**
 * Byte field: tag 0x01, content unchanged.
 *
 * `value`: arbitrary bytes, length 0 through MAX_FIELD_BYTES.
 * Throws InvalidEvent if length exceeds MAX_FIELD_BYTES.
 * Copies content at construction so later changes to the caller's array cannot affect the field.
 */
export function bytesField(value: Uint8Array): Field {
  if (!(value instanceof Uint8Array)) throw new StoreError("InvalidEvent", "a bytes field needs a Uint8Array");
  if (value.byteLength > MAX_FIELD_BYTES) {
    throw new StoreError("InvalidEvent", `a field is longer than ${MAX_FIELD_BYTES} bytes`);
  }
  return { tag: TAG_BYTES, content: Uint8Array.from(value) };
}

/**
 * Text field: tag 0x02, UTF-8 content bytes.
 *
 * `value`: well-formed Unicode (`isWellFormed()` is true), at most MAX_FIELD_BYTES when UTF-8 encoded.
 * Throws InvalidEvent for non-strings, lone surrogates, or excess length.
 *
 * Reject lone surrogates because they have no UTF-8 representation: Node replaces them with U+FFFD, letting different
 * texts encode to identical bytes and hashes. Allow U+0000 here: payload text may contain it (escaped as \u0000 in JSON).
 * checkString in ids.ts enforces the ban on U+0000 in identifiers.
 */
export function textField(value: string): Field {
  if (typeof value !== "string") throw new StoreError("InvalidEvent", "a text field needs a string");
  if (!value.isWellFormed()) throw new StoreError("InvalidEvent", "a text field contains a lone surrogate");
  // UTF-8 uses at least as many bytes as UTF-16 code units; reject excess units before encoding to avoid allocating oversized text.
  if (value.length > MAX_FIELD_BYTES) {
    throw new StoreError("InvalidEvent", `a field is longer than ${MAX_FIELD_BYTES} bytes`);
  }
  const content = plain(Buffer.from(value, "utf8"));
  if (content.byteLength > MAX_FIELD_BYTES) {
    throw new StoreError("InvalidEvent", `a field is longer than ${MAX_FIELD_BYTES} bytes`);
  }
  return { tag: TAG_TEXT, content };
}

/**
 * Encode fields as bytes: each field writes tag (1) + big-endian length (4) + content.
 *
 * Returns a newly allocated Uint8Array. No side effects or errors (fields were validated at construction).
 * Use hashFields to hash without concatenating all bytes; this function shows tests the bytes hashFields hashes.
 */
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

/**
 * sha256(encodeFields(fields)), feeding fields individually without concatenating all bytes (payload fields can reach 1 MiB).
 * Returns 32 bytes. No side effects.
 */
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

/** SHA-256 of the supplied bytes; returns 32 bytes. */
export function sha256(bytes: Uint8Array): Uint8Array {
  return plain(createHash("sha256").update(bytes).digest());
}

/** Encode bytes as lowercase hex, the representation used in displays, filenames, and payloads. */
export function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");
}

/**
 * Decode lowercase hex to bytes.
 *
 * Parameters: `hex` contains only 0-9a-f; `byteLength` is the expected byte count, exactly half the length of `hex`.
 * Returns a newly allocated Uint8Array.
 * Throws InvalidEvent for non-strings, wrong length, uppercase, or other characters. Each hash needs one representation:
 * a blob hash is a file name and a requires row, so different casing would name a different blob.
 */
export function fromHex(hex: unknown, byteLength: number): Uint8Array {
  if (typeof hex !== "string" || hex.length !== byteLength * 2 || !/^[0-9a-f]*$/.test(hex)) {
    throw new StoreError("InvalidEvent", `expected ${byteLength * 2} lowercase hex characters`);
  }
  return plain(Buffer.from(hex, "hex"));
}

/** Encode bytes as unpadded base64url for identifiers. */
export function toBase64url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
}

/**
 * Hash portion of a document ID:
 * first 16 bytes of sha256( text("agent-whisker/doc/1") text(scope) text(tier) text(source) ).
 *
 * Includes tier: ingesting the same source at two tiers creates two documents.
 * Returns 16 bytes. Throws InvalidEvent for invalid text.
 * Prefer docId in ids.ts, which validates scope, tier, and source before assembling the full ID.
 */
export function docIdDigest(scope: string, tier: Tier, source: string): Uint8Array {
  return hashFields([textField(DOC_DOMAIN), textField(scope), textField(tier), textField(source)]).slice(0, 16);
}

/**
 * Document version:
 * sha256( text("agent-whisker/version/1") bytes(source hash) bytes(extracted text hash) bytes(outline hash) text(extractor name) )
 * as 64 lowercase hex characters.
 *
 * Parameters: three blob hashes, each 64 lowercase hex characters; hash their 32 decoded bytes, not the hex text.
 * `extractor` is the extractor name, e.g. "markdown@1".
 * Throws InvalidEvent if hashes are not 64 lowercase hex characters or text is invalid.
 */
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
 * Copy a Buffer to a plain Uint8Array, the binary type used throughout the interface and returned by node:sqlite for BLOBs.
 * Returning a Buffer would fail strict equality comparisons because of its different prototype;
 * small Buffers are also slices of a shared memory pool.
 */
function plain(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer);
}
