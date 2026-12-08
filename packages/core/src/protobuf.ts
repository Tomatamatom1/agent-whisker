// A schemaless decoder of the protobuf wire format, for session records with no published schema (Antigravity's).
// Core's only runtime dependency is jieba-wasm, so this is its own. No function here throws, whatever the length of a
// message or of a repeated field.

import { STRICT_UTF8 } from "./extract.ts";

/** A varint is exact only up to 2^53. */
type ProtoValue =
  | { readonly wire: 0; readonly value: number }
  | { readonly wire: 1 | 2 | 5; readonly value: Uint8Array };

export type ProtoMessage = ReadonlyMap<number, readonly ProtoValue[]>;

/** Ten bytes hold 64 bits: nine of seven bits and a tenth that may hold the 64th bit only. */
const MAX_VARINT_BYTES = 10;

/** Length-delimited values are views into bytes, not copies. */
export function decodeMessage(bytes: Uint8Array): ProtoMessage | null {
  const fields = new Map<number, ProtoValue[]>();
  let at = 0;
  while (at < bytes.length) {
    const key = readVarint(bytes, at);
    if (key === null) return null;
    at = key.next;
    const number = Math.floor(key.value / 8);
    const wire = key.value % 8;
    if (number === 0) return null;
    let value: ProtoValue;
    if (wire === 0) {
      const varint = readVarint(bytes, at);
      if (varint === null) return null;
      value = { wire: 0, value: varint.value };
      at = varint.next;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (at + size > bytes.length) return null;
      value = { wire, value: bytes.subarray(at, at + size) };
      at += size;
    } else if (wire === 2) {
      const length = readVarint(bytes, at);
      if (length === null || length.next + length.value > bytes.length) return null;
      value = { wire: 2, value: bytes.subarray(length.next, length.next + length.value) };
      at = length.next + length.value;
    } else {
      // Wire types 3 and 4 (groups) and 6 and 7 (unused) have no place in a message read here.
      return null;
    }
    const list = fields.get(number);
    if (list === undefined) fields.set(number, [value]);
    else list.push(value);
  }
  return fields;
}

/** Empty when a field on the way is absent; null when one on the way is not a well-formed message. */
export function valuesAt(message: ProtoMessage, path: readonly number[]): ProtoValue[] | null {
  let current: readonly ProtoValue[] = message.get(path[0] ?? 0) ?? [];
  for (const number of path.slice(1)) {
    const next: ProtoValue[] = [];
    for (const value of current) {
      if (value.wire !== 2) return null;
      const inner = decodeMessage(value.value);
      if (inner === null) return null;
      // One by one: a spread of a long repeated field into push overflows the call stack.
      for (const found of inner.get(number) ?? []) next.push(found);
    }
    current = next;
  }
  return [...current];
}

export function textOf(value: ProtoValue): string | null {
  if (value.wire !== 2) return null;
  try {
    return STRICT_UTF8.decode(value.value);
  } catch {
    // Invalid UTF-8 is not text; what that means for the record is the caller's to decide.
    return null;
  }
}

/** A tenth byte above 1 holds more than 64 bits: an encoder never writes those, so the varint is malformed. */
function readVarint(bytes: Uint8Array, at: number): { value: number; next: number } | null {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < MAX_VARINT_BYTES; i++) {
    const byte = bytes[at + i];
    if (byte === undefined) return null;
    if (i === MAX_VARINT_BYTES - 1 && byte > 1) return null;
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0) return { value, next: at + i + 1 };
    scale *= 128;
  }
  return null;
}
