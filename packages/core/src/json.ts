import { invalidEvent } from "./errors.ts";
import { checkBlobHash } from "./ids.ts";
import { isPlainObject } from "./validation.ts";

export const PAYLOAD_MAX_BYTES = 1024 * 1024;
export const EVIDENCE_MAX_BYTES = 256 * 1024;
export const MAX_JSON_DEPTH = 64;
const { isRawJSON } = JSON as JSON & { isRawJSON(value: unknown): boolean };

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value) || isRawJSON(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) && Object.getOwnPropertySymbols(value).length === 0;
}

function checkDepth(depth: number): void {
  if (depth > MAX_JSON_DEPTH) throw invalidEvent(`JSON nesting exceeds ${MAX_JSON_DEPTH} levels`);
}

function checkBytes(bytes: number, maxBytes: number): void {
  if (bytes > maxBytes) throw invalidEvent(`JSON text exceeds ${maxBytes} bytes`);
}

export function encodeJson(value: unknown, maxBytes: number = PAYLOAD_MAX_BYTES): string {
  if (!isPlainObject(value)) throw invalidEvent("the top level must be a plain JSON object");
  let minimumBytes = 0;
  function visit(item: unknown, depth: number): void {
    minimumBytes += typeof item === "string" ? item.length + 2 : 1;
    checkBytes(minimumBytes, maxBytes);
    if (item === null || typeof item === "boolean") return;
    if (typeof item === "string") {
      if (!item.isWellFormed()) throw invalidEvent("JSON strings must be well-formed Unicode");
      return;
    }
    if (typeof item === "number") {
      if (!Number.isFinite(item) || Object.is(item, -0))
        throw invalidEvent("JSON numbers must be finite and not negative zero");
      return;
    }
    checkDepth(depth);
    if (Array.isArray(item)) {
      checkBytes(item.length * 2 + 1, maxBytes);
      if (
        Object.getPrototypeOf(item) !== Array.prototype ||
        Object.getOwnPropertySymbols(item).length ||
        Object.getOwnPropertyNames(item).length !== item.length + 1
      ) {
        throw invalidEvent("JSON arrays must have only indexed elements");
      }
      for (let index = 0; index < item.length; index++) {
        if (!Object.hasOwn(item, index)) throw invalidEvent("JSON arrays must not contain holes");
        visit(item[index], depth + 1);
      }
    } else {
      if (!isPlainJsonObject(item)) throw invalidEvent("expected a plain JSON value");
      const keys = Object.keys(item);
      if (Object.getOwnPropertyNames(item).length !== keys.length) throw invalidEvent("JSON fields must be enumerable");
      for (const key of keys) {
        minimumBytes += key.length + 3;
        if (!key.isWellFormed()) throw invalidEvent("JSON keys must be well-formed Unicode");
        visit(item[key], depth + 1);
      }
    }
  }
  visit(value, 1);
  const text = JSON.stringify(value);
  checkBytes(Buffer.byteLength(text, "utf8"), maxBytes);
  return text;
}

export function parseObjectText(text: unknown, maxBytes: number, what: string): Record<string, unknown> {
  if (typeof text !== "string") throw invalidEvent(`${what} must be a JSON text`);
  checkBytes(Buffer.byteLength(text, "utf8"), maxBytes);
  if (!text.isWellFormed()) throw invalidEvent(`${what} contains a lone surrogate`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidEvent(`${what} is not valid JSON`);
    throw error;
  }
  if (!isPlainObject(parsed)) throw invalidEvent(`${what} must be a JSON object`);
  function visit(item: unknown, depth: number): void {
    if (typeof item !== "object" || item === null) return;
    checkDepth(depth);
    for (const child of Array.isArray(item) ? item : Object.values(item)) visit(child, depth + 1);
  }
  visit(parsed, 1);
  return parsed;
}

export function preparePayload(payload: unknown, requires: readonly string[] = []): { text: string; blobs: string[] } {
  if (!isPlainObject(payload)) throw invalidEvent("the payload must be a plain JSON object");
  if (Object.hasOwn(payload, "requires")) throw invalidEvent("pass requires separately from the payload");
  if (!Array.isArray(requires)) throw invalidEvent("requires must be an array of blob hashes");
  let text = encodeJson(payload);
  const unique = new Set<string>();
  for (const item of requires) {
    const hash = checkBlobHash(item);
    unique.add(hash);
    checkBytes(unique.size * hash.length, PAYLOAD_MAX_BYTES);
  }
  const blobs = [...unique].sort();
  if (blobs.length) {
    text = `${text.slice(0, -1)}${text === "{}" ? "" : ","}"requires":${JSON.stringify(blobs)}}`;
    checkBytes(Buffer.byteLength(text, "utf8"), PAYLOAD_MAX_BYTES);
  }
  return { text, blobs };
}

export function encodePayload(payload: unknown, requires: readonly string[] = []): string {
  return preparePayload(payload, requires).text;
}

export function requiredBlobs(payloadText: string): string[] {
  const payload = parseObjectText(payloadText, PAYLOAD_MAX_BYTES, "payload");
  if (!Object.hasOwn(payload, "requires")) return [];
  const list = payload.requires;
  if (!Array.isArray(list) || !list.length) throw invalidEvent("requires must be a nonempty array");
  let previous = "";
  return list.map((item) => {
    const hash = checkBlobHash(item);
    if (hash <= previous) throw invalidEvent("requires must be sorted ascending without duplicates");
    previous = hash;
    return hash;
  });
}
