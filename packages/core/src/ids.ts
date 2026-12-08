// Identifier, scope and tier formats. Formats and the document id's hash rule must stay compatible with existing
// journals.
import { randomBytes } from "node:crypto";
import { docIdDigest, toBase64url } from "./encoding.ts";
import { invalidEvent } from "./errors.ts";

/** Lowest to highest; the index is the tierRank. */
export const TIERS = ["open", "personal", "sensitive"] as const;
export type Tier = (typeof TIERS)[number];

export const STREAMS = ["library", "registry", "trace"] as const;
export type Stream = (typeof STREAMS)[number];

const TIER_LETTERS: Readonly<Record<Tier, string>> = { open: "o", personal: "p", sensitive: "s" };

/** UTF-8 cap for strings that enter hashes, primary keys or file names. */
export const MAX_STRING_BYTES = 1024;

/** payload and evidence skip this check; their caps are in json.ts. */
export function checkString(value: unknown, what: string): string {
  if (typeof value !== "string") throw invalidEvent(`${what} must be a string`);
  if (!value.isWellFormed()) throw invalidEvent(`${what} contains a lone surrogate`);
  if (value.includes("\u0000")) throw invalidEvent(`${what} contains U+0000`);
  // UTF-8 bytes are at least the UTF-16 code units, so a long string needs no byte count.
  if (value.length > MAX_STRING_BYTES || Buffer.byteLength(value, "utf8") > MAX_STRING_BYTES) {
    throw invalidEvent(`${what} is longer than ${MAX_STRING_BYTES} bytes`);
  }
  return value;
}

/** For payload fields that enter keys or hashes, where a failing value is skipped rather than refused. */
export function fitsStringRules(value: unknown): value is string {
  try {
    checkString(value, "payload field");
    return true;
  } catch {
    return false;
  }
}

// 16 bytes are 22 unpadded base64url characters; the last carries only 2 bits, so it is one of A, Q, g, w. Only this
// canonical spelling is accepted: any other either is not 16 bytes or names the same bytes with a different string.
const RANDOM_22 = "[A-Za-z0-9_-]{21}[AQgw]";
const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROJECT_ID = new RegExp(`^p_${RANDOM_22}$`);
const DOC_ID = new RegExp(`^d([ops])_${RANDOM_22}$`);
const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/; // agent name, task name
const ENTRY = /^[a-z][a-z0-9-]{0,30}$/;
const KIND = /^[a-z][a-z0-9_.]{0,62}$/;
const BLOB_HASH = /^[0-9a-f]{64}$/;

const LETTER_TIER: Readonly<Record<string, Tier>> = { o: "open", p: "personal", s: "sensitive" };

export function checkDeviceId(value: unknown): string {
  return checkPattern(value, DEVICE_ID, "device id");
}

export function checkProjectId(value: unknown): string {
  return checkPattern(value, PROJECT_ID, "project id");
}

export function checkDocId(value: unknown): string {
  return checkPattern(value, DOC_ID, "document id");
}

export function checkEntry(value: unknown): string {
  return checkPattern(value, ENTRY, "entry");
}

/** Unknown kinds are accepted: older versions must be able to store newer versions' kinds. */
export function checkKind(value: unknown): string {
  return checkPattern(value, KIND, "kind");
}

export function checkBlobHash(value: unknown): string {
  return checkPattern(value, BLOB_HASH, "blob hash");
}

export function isDocId(value: unknown): value is string {
  return typeof value === "string" && DOC_ID.test(value);
}

export function checkScope(value: unknown): string {
  const s = checkString(value, "scope");
  if (s === "user") return s;
  if (s.startsWith("agent:") && NAME.test(s.slice(6))) return s;
  if (s.startsWith("project:") && PROJECT_ID.test(s.slice(8))) return s;
  throw invalidEvent("scope must be user, agent:<name> or project:<project id>");
}

export function checkActor(value: unknown): string {
  const s = checkString(value, "actor");
  if (s === "human") return s;
  if (s.startsWith("agent:") && NAME.test(s.slice(6))) return s;
  if (s.startsWith("system:") && NAME.test(s.slice(7))) return s;
  throw invalidEvent("actor must be human, agent:<name> or system:<task>");
}

export function checkTier(value: unknown): Tier {
  if (!(TIERS as readonly unknown[]).includes(value)) throw invalidEvent("tier must be open, personal or sensitive");
  return value as Tier;
}

export function checkStream(value: unknown): Stream {
  if (!(STREAMS as readonly unknown[]).includes(value)) throw invalidEvent("stream must be library, registry or trace");
  return value as Stream;
}

export function tierRank(tier: Tier): number {
  return TIERS.indexOf(checkTier(tier));
}

/** A maxTier view can see events of tier `tier`. */
export function tierAtMost(tier: Tier, maxTier: Tier): boolean {
  return tierRank(tier) <= tierRank(maxTier);
}

export function tiersUpTo(maxTier: Tier): Tier[] {
  return TIERS.slice(0, tierRank(maxTier) + 1);
}

/** A document's tier is written in its id. */
export function tierOfId(id: string): Tier {
  const match = typeof id === "string" ? DOC_ID.exec(id) : null;
  const tier = match ? LETTER_TIER[match[1] ?? ""] : undefined;
  if (tier === undefined) throw invalidEvent("not a document id");
  return tier;
}

export function newProjectId(): string {
  return `p_${random22()}`;
}

/**
 * The first id of a project document, hashed from scope, tier and path (relative to the project root, NFC; ingestion
 * checks the path rules). When that id is already taken, removed documents included, the document gets newDocId. A
 * document keeps its id when its file moves, so nothing may read a path back out of an id.
 */
export function docId(scope: string, tier: Tier, path: string): string {
  checkScope(scope);
  checkTier(tier);
  checkString(path, "path");
  return `d${TIER_LETTERS[tier]}_${toBase64url(docIdDigest(scope, tier, path))}`;
}

export function newDocId(tier: Tier): string {
  return `d${TIER_LETTERS[checkTier(tier)]}_${random22()}`;
}

function random22(): string {
  return randomBytes(16).toString("base64url");
}

function checkPattern(value: unknown, pattern: RegExp, what: string): string {
  // The formats are ASCII and far below the cap; the general check runs first only to keep error messages consistent.
  const s = checkString(value, what);
  if (!pattern.test(s)) throw invalidEvent(`${what} has the wrong format`);
  return s;
}
