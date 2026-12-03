// A pure decoder of the protobuf wire format: the fields of a message read without a schema, for session sources
// whose records are protobuf messages with no published schema (Antigravity's).
// Core's only runtime dependency is jieba-wasm, so this is its own. It decodes the four wire types a message holds (varint,
// 64-bit, length-delimited, 32-bit) and nothing else: groups, a truncated field, a field number 0 or a varint of more
// than 64 bits make the message malformed, and text must be valid UTF-8. No function here throws, whatever the length
// of a message or of a repeated field. Text is checked with extract.ts's strict decoder, its only import.

import { STRICT_UTF8 } from "./extract.ts";

/** One field's value: a varint as a number (exact up to 2^53), or the bytes of a 64-bit, length-delimited or 32-bit field. */
type ProtoValue =
  | { readonly wire: 0; readonly value: number }
  | { readonly wire: 1 | 2 | 5; readonly value: Uint8Array };

/** A decoded message: each field number's values in the order they appear. */
export type ProtoMessage = ReadonlyMap<number, readonly ProtoValue[]>;

/** The longest varint: ten bytes hold 64 bits, nine of seven bits and a tenth that may hold the 64th bit only. */
const MAX_VARINT_BYTES = 10;

/**
 * The fields of the message in bytes, or null when bytes is no well-formed message (a group, a truncated field, a
 * field number 0, a varint of more than ten bytes or 64 bits). Length-delimited values are views into bytes, not
 * copies. Pure.
 */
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

/**
 * The values at a path of field numbers: the values of path[0] in message, then of path[1] in each of those decoded as
 * a message, and so on, in order. Empty when a field on the way is absent; null when one on the way is not a
 * well-formed message (not length-delimited, or malformed). Pure.
 */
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

/** The text of a length-delimited value, or null when it is another wire type or not valid UTF-8. Pure. */
export function textOf(value: ProtoValue): string | null {
  if (value.wire !== 2) return null;
  try {
    return STRICT_UTF8.decode(value.value);
  } catch {
    // Invalid UTF-8 is not text; what that means for the record is the caller's to decide.
    return null;
  }
}

/**
 * A varint at bytes[at] and the index after it, or null when it is truncated, longer than ten bytes, or holds more
 * than 64 bits (a tenth byte above 1). An encoder never writes those bits, and read past them the value would be no
 * 64-bit number at all.
 */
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
