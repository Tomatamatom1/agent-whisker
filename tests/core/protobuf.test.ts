// The protobuf wire decoder (packages/core/src/protobuf.ts) on hand-made bytes: the four wire types, nested paths, a
// repeated field of any length, and every malformed form it refuses (a group, a truncated field, field number 0, a
// varint of more than ten bytes or 64 bits, invalid UTF-8).
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeMessage, textOf, valuesAt } from "../../packages/core/src/protobuf.ts";
import { encode } from "./antigravity-fixtures.ts";

test("a message's fields of each wire type are decoded in order", () => {
  const bytes = Uint8Array.from([
    // field 1, varint 300
    0x08, 0xac, 0x02,
    // field 2, 64-bit
    0x11, 1, 2, 3, 4, 5, 6, 7, 8,
    // field 3, length-delimited "hi"
    0x1a, 2, 0x68, 0x69,
    // field 4, 32-bit
    0x25, 9, 8, 7, 6,
    // field 1 again, varint 1
    0x08, 1,
  ]);
  const message = decodeMessage(bytes);
  assert.ok(message !== null);
  assert.deepEqual(
    message.get(1)?.map((value) => value.value),
    [300, 1],
  );
  const bytesOf = (field: number): number[] => {
    const value = message.get(field)?.[0];
    return value === undefined || value.wire === 0 ? [] : [...value.value];
  };
  assert.deepEqual(bytesOf(2), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(textOf(message.get(3)?.[0] ?? { wire: 0, value: 0 }), "hi");
  assert.deepEqual(bytesOf(4), [9, 8, 7, 6]);
  assert.equal(decodeMessage(new Uint8Array())?.size, 0);
});

test("valuesAt follows nested messages and keeps repeated values in order", () => {
  const message = decodeMessage(
    encode([
      [19, [[3, [[1, "first"]]]]],
      [
        13,
        [
          [4, [[3, "a"]]],
          [4, [[3, "b"]]],
        ],
      ],
      [7, 5],
    ]),
  );
  assert.ok(message !== null);
  assert.deepEqual(valuesAt(message, [19, 3, 1])?.map(textOf), ["first"]);
  assert.deepEqual(valuesAt(message, [13, 4, 3])?.map(textOf), ["a", "b"]);
  assert.deepEqual(valuesAt(message, [19, 9, 1]), []);
  // A varint on the way is not a message.
  assert.equal(valuesAt(message, [7, 1]), null);
  // A length-delimited value that is not a message.
  const text = decodeMessage(encode([[2, "\u0001\u0002"]]));
  assert.ok(text !== null);
  assert.equal(valuesAt(text, [2, 1]), null);
});

test("valuesAt returns a repeated field of any length", () => {
  // More values than a call's arguments can spread.
  const message = decodeMessage(encode([[15, Array.from({ length: 300_000 }, () => [3, [[1, "f"]]] as const)]]));
  assert.ok(message !== null);
  assert.equal(valuesAt(message, [15, 3, 1])?.length, 300_000);
});

test("malformed messages and invalid text are refused", () => {
  // A group (wire type 3), and the unused wire types 6 and 7.
  assert.equal(decodeMessage(Uint8Array.from([0x0b, 0x0c])), null);
  assert.equal(decodeMessage(Uint8Array.from([0x0e])), null);
  assert.equal(decodeMessage(Uint8Array.from([0x0f])), null);
  // Field number 0.
  assert.equal(decodeMessage(Uint8Array.from([0x00, 0x01])), null);
  // A truncated varint, 64-bit, 32-bit and length-delimited value.
  assert.equal(decodeMessage(Uint8Array.from([0x08, 0x80])), null);
  assert.equal(decodeMessage(Uint8Array.from([0x11, 1, 2, 3])), null);
  assert.equal(decodeMessage(Uint8Array.from([0x25, 1, 2])), null);
  assert.equal(decodeMessage(Uint8Array.from([0x1a, 5, 0x68])), null);
  // A varint of eleven bytes, and one of ten whose last byte holds bits past the 64th.
  assert.equal(decodeMessage(Uint8Array.from([0x08, ...new Array(10).fill(0x80), 0x01])), null);
  assert.equal(decodeMessage(Uint8Array.from([0x08, ...new Array(9).fill(0xff), 0x02])), null);
  // Ten bytes whose last holds the 64th bit only is a varint.
  assert.equal(decodeMessage(Uint8Array.from([0x08, ...new Array(9).fill(0x80), 0x01]))?.get(1)?.[0]?.value, 2 ** 63);
  // Invalid UTF-8 is no text; another wire type neither.
  assert.equal(textOf({ wire: 2, value: Uint8Array.from([0xc3, 0x28]) }), null);
  assert.equal(textOf({ wire: 0, value: 1 }), null);
});
