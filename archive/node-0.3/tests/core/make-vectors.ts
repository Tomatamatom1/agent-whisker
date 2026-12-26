// Generates frozen encoding test vectors in tests/core/vectors.json: the payload and evidence text append stores for
// each event, project document ids, document versions, and encodeJson's accepted and refused inputs.
//
// Format 2 is the single-machine format: an event is named by its seq in the
// journal, so the vectors hold no writer id, clock, salt, hash or event id. Format 1 held those, a signing key and
// checkpoints.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { docVersion, sha256, toBase64url, toHex } from "../../packages/core/src/encoding.ts";
import { StoreError } from "../../packages/core/src/errors.ts";
import { docId, type Stream, type Tier } from "../../packages/core/src/ids.ts";
import { EVIDENCE_MAX_BYTES, encodeJson, encodePayload, MAX_JSON_DEPTH } from "../../packages/core/src/json.ts";

const out = join(import.meta.dirname, "vectors.json");
if (existsSync(out) && !process.argv.includes("--force")) {
  console.error(`${out} already exists. The vectors are frozen; pass --force only if the encoding changed on purpose.`);
  process.exit(1);
}

/** Returns n consecutive bytes from start, keeping the low eight bits, for a fixed project id. */
function run(start: number, n: number): Uint8Array {
  return Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff);
}
const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "utf8"));

const PROJECT = `p_${toBase64url(run(0x10, 16))}`;
const PROJECT_SCOPE = `project:${PROJECT}`;
const DOC_OPEN = docId(PROJECT_SCOPE, "open", "notes/a.md");

const SOURCE_HASH = toHex(sha256(utf8("# A note\n\nbody\n")));
const TEXT_HASH = toHex(sha256(utf8("# A note\n\nbody\n")));
const OUTLINE_HASH = toHex(
  sha256(utf8('{"format":1,"bytes":15,"sections":[{"level":1,"title":"A note","start":0,"end":15}]}')),
);
// Source and extracted text match (no BOM or CR), so the first two hashes match; deduplication leaves two requires.
const VERSION = docVersion(SOURCE_HASH, TEXT_HASH, OUTLINE_HASH, "markdown@1");

type EventInput = {
  name: string;
  scope: string;
  tier: Tier;
  stream: Stream;
  actor: string;
  entry: string;
  kind: string;
  subject: string;
  payloadValue: Record<string, unknown>;
  requires?: string[];
  evidenceValue: Record<string, unknown> | null;
};

type EventVector = EventInput & { seq: number; payload: string; evidence: string | null };

const events: EventVector[] = [];

/** Appends an event as the journal's next seq, with the payload and evidence text append would store. */
function add(input: EventInput): EventVector {
  const payload = encodePayload(input.payloadValue, input.requires ?? []);
  const evidence = input.evidenceValue === null ? null : encodeJson(input.evidenceValue, EVIDENCE_MAX_BYTES);
  const vector: EventVector = { seq: events.length + 1, ...input, payload, evidence };
  events.push(vector);
  return vector;
}

add({
  name: "doc.put, no evidence",
  scope: PROJECT_SCOPE,
  tier: "open",
  stream: "library",
  actor: "human",
  entry: "cli",
  kind: "doc.put",
  subject: DOC_OPEN,
  payloadValue: { docKind: "note", title: "A note" },
  evidenceValue: null,
});
add({
  name: "doc.meta with Chinese text and evidence",
  scope: PROJECT_SCOPE,
  tier: "open",
  stream: "library",
  actor: "agent:pi",
  entry: "pi",
  kind: "doc.meta",
  subject: DOC_OPEN,
  payloadValue: { meta: { 分类: "偏好", 摘要: "用户喜欢简洁的中文回答" } },
  evidenceValue: { quote: "以后回答简短一点", turn: 12 },
});
add({
  name: "doc.version with requires (given unsorted and with a duplicate)",
  scope: PROJECT_SCOPE,
  tier: "open",
  stream: "library",
  actor: "system:indexer",
  entry: "cli",
  kind: "doc.version",
  subject: DOC_OPEN,
  payloadValue: {
    version: VERSION,
    sourceHash: SOURCE_HASH,
    textHash: TEXT_HASH,
    outlineHash: OUTLINE_HASH,
    extractor: "markdown@1",
    bytes: 15,
  },
  requires: [OUTLINE_HASH, TEXT_HASH, SOURCE_HASH],
  evidenceValue: null,
});
const locate = add({
  name: "doc.locate of a project path",
  scope: PROJECT_SCOPE,
  tier: "open",
  stream: "library",
  actor: "human",
  entry: "cli",
  kind: "doc.locate",
  subject: DOC_OPEN,
  payloadValue: { location: { device: "", path: "notes/a.md" } },
  evidenceValue: null,
});
add({
  name: "doc.unlocate closing the doc.locate by its seq",
  scope: PROJECT_SCOPE,
  tier: "open",
  stream: "library",
  actor: "human",
  entry: "cli",
  kind: "doc.unlocate",
  subject: DOC_OPEN,
  payloadValue: { location: { device: "", path: "notes/a.md" }, closes: [locate.seq] },
  evidenceValue: null,
});
add({
  name: "doc.delete with evidence",
  scope: PROJECT_SCOPE,
  tier: "open",
  stream: "library",
  actor: "human",
  entry: "cli",
  kind: "doc.delete",
  subject: DOC_OPEN,
  payloadValue: {},
  evidenceValue: { reason: "a duplicate" },
});
add({
  name: "trace event with U+0000, an emoji and Chinese",
  scope: "user",
  tier: "sensitive",
  stream: "trace",
  actor: "agent:pi",
  entry: "pi",
  kind: "tool.call",
  subject: "turn-7",
  payloadValue: { tool: "bash", args: { cmd: "printf 'a\u0000b'" }, note: "含 NUL 和表情 😀" },
  evidenceValue: null,
});
add({
  name: "trace event with numbers in the payload",
  scope: "user",
  tier: "sensitive",
  stream: "trace",
  actor: "system:recorder",
  entry: "pi",
  kind: "tool.result",
  subject: "turn-7",
  payloadValue: { ok: true, n: [0, -1.5, 1e21, 1e-7], empty: {}, none: null },
  evidenceValue: { stdout: "a\nb\tc" },
});

// Project first ids: the hash of scope, tier and NFC path. User and agent documents get random ids (newDocId).
const docIds = (
  [
    [PROJECT_SCOPE, "open", "notes/a.md"],
    [PROJECT_SCOPE, "sensitive", "notes/a.md"],
  ] as const
).map(([scope, tier, path]) => ({ scope, tier, path, docId: docId(scope, tier, path) }));

const docVersions = [
  { sourceHash: SOURCE_HASH, textHash: TEXT_HASH, outlineHash: OUTLINE_HASH, extractor: "markdown@1" },
  { sourceHash: SOURCE_HASH, textHash: TEXT_HASH, outlineHash: OUTLINE_HASH, extractor: "text@1" },
  {
    sourceHash: toHex(sha256(utf8("\ufeff中文\r\n"))),
    textHash: toHex(sha256(utf8("中文\n"))),
    outlineHash: toHex(sha256(utf8('{"format":1,"bytes":7,"sections":[]}'))),
    extractor: "text@1",
  },
].map((v) => ({ ...v, version: docVersion(v.sourceHash, v.textHash, v.outlineHash, v.extractor) }));

// encodeJson inputs are JSON text restored by JSON.parse, which can produce negative zero ("-0") and lone
// surrogates ("\ud800"), so both invalid inputs can be represented in a JSON fixture.
const nested = (levels: number): string => `${'{"a":'.repeat(levels - 1)}{}${"}".repeat(levels - 1)}`;
const accepted = [
  { input: "{}" },
  { input: '{"a":1,"b":[true,false,null],"c":{"d":"e"}}' },
  { input: '{ "spaced" : [ 1 , 2 ] ,\n "x" : { } }' },
  { input: '{"n":[1.0,1E21,1e-7,-0.5,123456789012345680000,5e-324,1.7976931348623157e308]}' },
  {
    input:
      '{"中文":"你好，世界","emoji":"😀","esc":"\\" \\\\ \\/ \\b \\f \\n \\r \\t \\u0000 \\u001f \\u2028 \\u00e9"}',
  },
  { input: '{"b":1,"2":2,"a":3,"1":4}' },
  { input: '{"__proto__":{"x":1},"constructor":"c"}' },
  { input: '{"a":"12"}', maxBytes: 10 },
  { input: nested(MAX_JSON_DEPTH) },
].map((a) => ({ ...a, text: encodeJson(JSON.parse(a.input), a.maxBytes) }));
const refused = [
  { input: "[1]", why: "the top level is an array" },
  { input: "null", why: "the top level is null" },
  { input: '"text"', why: "the top level is a string" },
  { input: "3", why: "the top level is a number" },
  { input: '{"a":-0}', why: "negative zero" },
  { input: '{"a":[1,-0.0]}', why: "negative zero inside an array" },
  { input: '{"a":"x\\ud800"}', why: "a lone surrogate in a value" },
  { input: '{"\\udc00":1}', why: "a lone surrogate in a key" },
  { input: nested(MAX_JSON_DEPTH + 1), why: "nested 65 levels" },
  { input: '{"a":[[[]]]}', maxBytes: 11, why: "longer than maxBytes" },
  { input: '{"a":"中"}', maxBytes: 10, why: "longer than maxBytes in UTF-8 bytes, not in characters" },
];
for (const r of refused) {
  assert.throws(
    () => encodeJson(JSON.parse(r.input), r.maxBytes),
    (error) => error instanceof StoreError && error.code === "InvalidEvent",
    r.why,
  );
}

const vectors = {
  format: 2,
  note: "Frozen by tests/core/make-vectors.ts. Do not edit by hand; see that script before regenerating.",
  events,
  docIds,
  docVersions,
  encodeJson: { accepted, refused },
};
writeFileSync(out, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`wrote ${out}: ${events.length} events`);
