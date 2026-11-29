// Generation and validation of identifiers, scopes and tiers; formats and the document id's hash rule must stay
// compatible with existing journals.
// Does not handle clocks, payloads or projections; invalid arguments raise InvalidEvent.
import { randomBytes } from "node:crypto";
import { docIdDigest, toBase64url } from "./encoding.ts";
import { invalidEvent } from "./errors.ts";

// ---------------------------------------------------------------------------
// Value sets and types
// ---------------------------------------------------------------------------

/** The three tiers, lowest to highest. The index is the tierRank. */
export const TIERS = ["open", "personal", "sensitive"] as const;
/** Tier: open, personal, sensitive. */
export type Tier = (typeof TIERS)[number];

/** The three streams. */
export const STREAMS = ["library", "registry", "trace"] as const;
/** Stream: library, registry, trace. */
export type Stream = (typeof STREAMS)[number];

/** Tier letters: o for open, p for personal, s for sensitive. */
const TIER_LETTERS: Readonly<Record<Tier, string>> = { open: "o", personal: "p", sensitive: "s" };

// ---------------------------------------------------------------------------
// Strings
// ---------------------------------------------------------------------------

/** UTF-8 length cap for strings that enter hashes, primary keys or file names: 1024 bytes. */
export const MAX_STRING_BYTES = 1024;

/**
 * The general string check: a string for which `isWellFormed()` is true, without U+0000, at most 1024 bytes in
 * UTF-8.
 *
 * Parameters: `value` the value to check; `what` the field name used in error messages.
 * Returns `value` (narrowed to string). Throws InvalidEvent.
 * payload and evidence do not go through this check; their caps are separate (json.ts).
 */
export function checkString(value: unknown, what: string): string {
  if (typeof value !== "string") throw invalidEvent(`${what} must be a string`);
  if (!value.isWellFormed()) throw invalidEvent(`${what} contains a lone surrogate`);
  if (value.includes("\u0000")) throw invalidEvent(`${what} contains U+0000`);
  // UTF-8 byte count is at least the UTF-16 code-unit count, so if the code units already exceed the cap there is no need to count bytes.
  if (value.length > MAX_STRING_BYTES || Buffer.byteLength(value, "utf8") > MAX_STRING_BYTES) {
    throw invalidEvent(`${what} is longer than ${MAX_STRING_BYTES} bytes`);
  }
  return value;
}

/**
 * Whether value passes checkString (a string of well-formed Unicode without U+0000, at most 1024 UTF-8 bytes),
 * without throwing: the predicate form, for payload fields that enter keys or hashes, where a value that fails is
 * skipped rather than refused. Delegates to checkString so both enforce the same rules. Pure.
 */
export function fitsStringRules(value: unknown): value is string {
  try {
    checkString(value, "payload field");
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Identifier formats
// ---------------------------------------------------------------------------

// 16 bytes in base64url (unpadded) are 22 characters. 128 bits fit in 22 × 6 = 132 bits, so the last character
// carries only 2 bits and its low 4 bits must be 0: it can only be one of A, Q, g, w. Only this canonical form is
// accepted: the 22 characters always encode 16 bytes (random, or hashed for a project document's first id),
// and any other spelling either does not decode to 16 bytes or decodes
// to the same bytes as the canonical form while being a different string.
const RANDOM_22 = "[A-Za-z0-9_-]{21}[AQgw]";
const DEVICE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROJECT_ID = new RegExp(`^p_${RANDOM_22}$`);
const DOC_ID = new RegExp(`^d([ops])_${RANDOM_22}$`);
const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/; // agent name, task name
const ENTRY = /^[a-z][a-z0-9-]{0,30}$/;
const KIND = /^[a-z][a-z0-9_.]{0,62}$/;
const BLOB_HASH = /^[0-9a-f]{64}$/;

const LETTER_TIER: Readonly<Record<string, Tier>> = { o: "open", p: "personal", s: "sensitive" };

/** Device id: `[a-z0-9][a-z0-9-]{0,62}`. Throws InvalidEvent. */
export function checkDeviceId(value: unknown): string {
  return checkPattern(value, DEVICE_ID, "device id");
}

/** Project id: `p_` plus 22 base64url characters. Throws InvalidEvent. */
export function checkProjectId(value: unknown): string {
  return checkPattern(value, PROJECT_ID, "project id");
}

/** Document id: `d`, a tier letter, `_`, then 22 base64url characters, e.g. `ds_…`. Throws InvalidEvent. */
export function checkDocId(value: unknown): string {
  return checkPattern(value, DOC_ID, "document id");
}

/** entry: `[a-z][a-z0-9-]{0,30}`. Values are not restricted further. Throws InvalidEvent. */
export function checkEntry(value: unknown): string {
  return checkPattern(value, ENTRY, "entry");
}

/** kind: `[a-z][a-z0-9_.]{0,62}`. Unknown kinds are accepted too (older versions must be able to store newer versions' kinds). Throws InvalidEvent. */
export function checkKind(value: unknown): string {
  return checkPattern(value, KIND, "kind");
}

/** Blob hash: the content's sha256, 64 lowercase hex characters. Throws InvalidEvent. */
export function checkBlobHash(value: unknown): string {
  return checkPattern(value, BLOB_HASH, "blob hash");
}

/** Whether this is a valid document id. Does not throw; the library reducer uses it to skip bad events. */
export function isDocId(value: unknown): value is string {
  return typeof value === "string" && DOC_ID.test(value);
}

/**
 * scope: `user`, `agent:<agent name>` or `project:<project id>`.
 * Returns `value`. Throws InvalidEvent.
 */
export function checkScope(value: unknown): string {
  const s = checkString(value, "scope");
  if (s === "user") return s;
  if (s.startsWith("agent:") && NAME.test(s.slice(6))) return s;
  if (s.startsWith("project:") && PROJECT_ID.test(s.slice(8))) return s;
  throw invalidEvent("scope must be user, agent:<name> or project:<project id>");
}

/**
 * actor: `human`, `agent:<agent name>` or `system:<task name>`.
 * Returns `value`. Throws InvalidEvent.
 */
export function checkActor(value: unknown): string {
  const s = checkString(value, "actor");
  if (s === "human") return s;
  if (s.startsWith("agent:") && NAME.test(s.slice(6))) return s;
  if (s.startsWith("system:") && NAME.test(s.slice(7))) return s;
  throw invalidEvent("actor must be human, agent:<name> or system:<task>");
}

/** tier: one of open, personal, sensitive. Throws InvalidEvent. */
export function checkTier(value: unknown): Tier {
  if (!(TIERS as readonly unknown[]).includes(value)) throw invalidEvent("tier must be open, personal or sensitive");
  return value as Tier;
}

/** stream: one of library, registry, trace. Throws InvalidEvent. */
export function checkStream(value: unknown): Stream {
  if (!(STREAMS as readonly unknown[]).includes(value)) throw invalidEvent("stream must be library, registry or trace");
  return value as Stream;
}

// ---------------------------------------------------------------------------
// Tiers
// ---------------------------------------------------------------------------

/** Tier rank: open 0, personal 1, sensitive 2. Throws InvalidEvent when it is not a tier. */
export function tierRank(tier: Tier): number {
  return TIERS.indexOf(checkTier(tier));
}

/** `tier` is no higher than `maxTier`: a maxTier view can see events of tier `tier`. */
export function tierAtMost(tier: Tier, maxTier: Tier): boolean {
  return tierRank(tier) <= tierRank(maxTier);
}

/**
 * The tiers up to and including maxTier, lowest first: the tiers a maxTier view sees. A new array each call. Throws
 * InvalidEvent when maxTier is not a tier.
 */
export function tiersUpTo(maxTier: Tier): Tier[] {
  return TIERS.slice(0, tierRank(maxTier) + 1);
}

/**
 * Reads the tier of a document id (a document's tier is written in its id). Publicly exported.
 *
 * Parameter `id`: `d<letter>_…`, fully valid in format.
 * Returns open, personal or sensitive.
 * Throws InvalidEvent when it is not a valid document id (e.g. a project id).
 */
export function tierOfId(id: string): Tier {
  const match = typeof id === "string" ? DOC_ID.exec(id) : null;
  const tier = match ? LETTER_TIER[match[1] ?? ""] : undefined;
  if (tier === undefined) throw invalidEvent("not a document id");
  return tier;
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

/** A new project id: `p_` plus 16 random bytes in base64url. */
export function newProjectId(): string {
  return `p_${random22()}`;
}

/**
 * The first id of a project document: `d`, a tier letter, `_`, then the 16 bytes of docIdDigest(scope, tier, path)
 * in base64url. Ingest uses it for a new project document when no document with this id exists in the store's
 * projection, removed ones included, so two devices that ingest one project file before they first sync usually
 * converge on one document; otherwise, and in other scopes, a document gets newDocId. A document keeps its id when
 * its file moves, so nothing may read a path back out of an id.
 *
 * Parameters: `scope` a valid scope; `tier` the tier; `path` the location's path, relative to the project root in
 * NFC, passing the general string check. The path rules (no leading /, no . or .. segments, ...) belong to
 * ingestion, which checks them before calling this.
 * Throws InvalidEvent.
 */
export function docId(scope: string, tier: Tier, path: string): string {
  checkScope(scope);
  checkTier(tier);
  checkString(path, "path");
  return `d${TIER_LETTERS[tier]}_${toBase64url(docIdDigest(scope, tier, path))}`;
}

/**
 * A new random document id: `d`, the tier letter, `_`, then 16 random bytes in base64url. User and agent documents
 * get one at creation, and so does a project document whose hashed first id (docId) is already taken. Reads the
 * system random source; no other side effects. Throws InvalidEvent when tier is not a tier.
 */
export function newDocId(tier: Tier): string {
  return `d${TIER_LETTERS[checkTier(tier)]}_${random22()}`;
}

function random22(): string {
  return randomBytes(16).toString("base64url");
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function checkPattern(value: unknown, pattern: RegExp, what: string): string {
  // Run the general check first, then the character set: these formats are all ASCII and far below 1024 characters, so the general check only keeps error messages consistent.
  const s = checkString(value, what);
  if (!pattern.test(s)) throw invalidEvent(`${what} has the wrong format`);
  return s;
}
