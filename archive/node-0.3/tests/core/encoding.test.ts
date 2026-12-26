// Test wire encoding, identifiers and error types.
// Frozen vectors are read-only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  bytesField,
  docIdDigest,
  docVersion,
  encodeFields,
  fromHex,
  MAX_FIELD_BYTES,
  textField,
  toHex,
} from "../../packages/core/src/encoding.ts";
import { ERROR_CODES, InternalError, StoreError } from "../../packages/core/src/errors.ts";
import {
  checkActor,
  checkBlobHash,
  checkDeviceId,
  checkEntry,
  checkKind,
  checkProjectId,
  checkScope,
  checkStream,
  checkString,
  docId,
  isDocId,
  newProjectId,
  STREAMS,
  type Stream,
  type Tier,
  tierAtMost,
  tierOfId,
  tierRank,
} from "../../packages/core/src/ids.ts";
import * as publicApi from "../../packages/core/src/index.ts";
import {
  EVIDENCE_MAX_BYTES,
  encodeJson,
  encodePayload,
  MAX_JSON_DEPTH,
  PAYLOAD_MAX_BYTES,
  parseObjectText,
  requiredBlobs,
} from "../../packages/core/src/json.ts";

// Test helpers

/** Match a StoreError with the expected code for assert.throws. */
function storeError(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof StoreError, `expected StoreError(${code}), got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

const invalid = storeError("InvalidEvent");

/**
 * Independently encode fields as one tag byte, a four-byte big-endian length, and the payload.
 * This checks production encoding against the format rather than against itself.
 */
function field(tag: number, content: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(tag, 0);
  head.writeUInt32BE(content.length, 1);
  return Buffer.concat([head, content]);
}
const handText = (s: string): Buffer => field(0x02, Buffer.from(s, "utf8"));
const handBytes = (b: Uint8Array): Buffer => field(0x01, b);
const handSha256 = (parts: Buffer[]): string => createHash("sha256").update(Buffer.concat(parts)).digest("hex");

const H1 = "1".repeat(64);
const H2 = "2".repeat(64);
const H3 = "a".repeat(64);
// An id of the right length under a prefix no object uses: the retired writer ids looked like this.
const OTHER_ID = `w_${"A".repeat(22)}`;
const PROJECT = `p_${"Q".repeat(21)}g`;

// Frozen test vectors

type EventVector = {
  name: string;
  seq: number;
  scope: string;
  tier: Tier;
  stream: Stream;
  actor: string;
  entry: string;
  kind: string;
  subject: string;
  payloadValue: unknown;
  requires?: string[];
  evidenceValue: unknown;
  payload: string;
  evidence: string | null;
};

type Vectors = {
  format: number;
  events: EventVector[];
  docIds: { scope: string; tier: Tier; path: string; docId: string }[];
  docVersions: { sourceHash: string; textHash: string; outlineHash: string; extractor: string; version: string }[];
  encodeJson: {
    accepted: { input: string; maxBytes?: number; text: string }[];
    refused: { input: string; maxBytes?: number; why: string }[];
  };
};

function loadVectors(): Vectors {
  return JSON.parse(readFileSync(join(import.meta.dirname, "vectors.json"), "utf8")) as Vectors;
}

// Pin the payload and evidence text append stores, document IDs and versions, and encodeJson's results. Check that
// required cases are represented so removing vectors cannot silently weaken coverage.
test("encodings match the frozen vectors", () => {
  const vectors = loadVectors();
  assert.equal(vectors.format, 2);

  for (const v of vectors.events) {
    const payload = encodePayload(v.payloadValue, v.requires ?? []);
    assert.equal(payload, v.payload, `${v.name}: payload text`);
    const evidence = v.evidenceValue === null ? null : encodeJson(v.evidenceValue, EVIDENCE_MAX_BYTES);
    assert.equal(evidence, v.evidence, `${v.name}: evidence text`);
    assert.deepEqual(requiredBlobs(payload), [...new Set(v.requires ?? [])].sort(), `${v.name}: requires`);
  }
  // The vectors are one journal: seqs run from 1 without a gap, and a doc.unlocate closes an earlier doc.locate.
  for (const [i, v] of vectors.events.entries()) assert.equal(v.seq, i + 1, v.name);

  // Required vector cases.
  const events = vectors.events;
  const cjk = /[\u4e00-\u9fff]/u;
  const has = (what: string, ok: (v: EventVector) => boolean) => assert.ok(events.some(ok), what);
  has("a vector with evidence", (v) => v.evidence !== null);
  has("a vector without evidence", (v) => v.evidence === null);
  has("a vector with Chinese text", (v) => cjk.test(v.payload) || cjk.test(v.evidence ?? ""));
  has("a vector with requires", (v) => requiredBlobs(v.payload).length > 0);
  has("a doc.locate vector", (v) => v.kind === "doc.locate");
  has("a doc.unlocate vector closing an earlier doc.locate", (v) => {
    const closes = (v.payloadValue as { closes?: unknown }).closes;
    return (
      v.kind === "doc.unlocate" &&
      Array.isArray(closes) &&
      closes.every((seq) => events.some((e) => e.seq === seq && e.seq < v.seq && e.kind === "doc.locate"))
    );
  });

  for (const d of vectors.docIds) assert.equal(docId(d.scope, d.tier, d.path), d.docId, d.path);
  const paths = vectors.docIds.map((d) => `${d.scope}|${d.path}`);
  assert.ok(new Set(paths).size < paths.length, "one path under two tiers");
  for (const d of vectors.docVersions) {
    assert.equal(docVersion(d.sourceHash, d.textHash, d.outlineHash, d.extractor), d.version);
  }

  assert.ok(vectors.encodeJson.accepted.length > 0 && vectors.encodeJson.refused.length > 0);
  for (const a of vectors.encodeJson.accepted) {
    const value: unknown = JSON.parse(a.input);
    assert.equal(encodeJson(value, a.maxBytes ?? PAYLOAD_MAX_BYTES), a.text, a.input);
    assert.equal(a.text, JSON.stringify(value), a.input);
  }
  for (const r of vectors.encodeJson.refused) {
    const value: unknown = JSON.parse(r.input);
    assert.throws(() => encodeJson(value, r.maxBytes ?? PAYLOAD_MAX_BYTES), invalid, r.why);
  }
});

// Type tags and lengths distinguish identical concatenated content with different field boundaries or types.
// Check hand-calculated bytes and use the independent encoder to derive document IDs and versions.
test("field boundaries cannot be shifted between adjacent fields", () => {
  // Hand-calculated tag, big-endian length, and payload bytes:
  //   Text "ab"        02 00000002 6162
  //   Byte ff          01 00000001 ff
  //   Three-byte text  02 00000003 e4b8ad          (UTF-8 bytes, not characters)
  const expected = "02000000026162" + "0100000001ff" + "0200000003e4b8ad";
  const actual = encodeFields([textField("ab"), bytesField(Uint8Array.of(0xff)), textField("中")]);
  assert.equal(toHex(actual), expected);

  // Both pairs concatenate to "abc", but their hand-calculated encodings differ.
  const abC = toHex(encodeFields([textField("ab"), textField("c")]));
  const aBc = toHex(encodeFields([textField("a"), textField("bc")]));
  assert.equal(abC, "02000000026162" + "020000000163");
  assert.equal(aBc, "020000000161" + "02000000026263");
  assert.notEqual(abC, aBc);

  // Equal content with different types must have distinct encodings.
  assert.deepEqual([encodeFields([textField("")]), encodeFields([bytesField(new Uint8Array(0))])].map(toHex), [
    "0200000000",
    "0100000000",
  ]);

  // The document ID uses the first 16 SHA-256 bytes of four tagged text fields.
  const digest = handSha256([handText("agent-whisker/doc/1"), handText("user"), handText("open"), handText("a/b.md")]);
  assert.equal(toHex(docIdDigest("user", "open", "a/b.md")), digest.slice(0, 32));
  assert.equal(docId("user", "open", "a/b.md"), `do_${Buffer.from(digest.slice(0, 32), "hex").toString("base64url")}`);

  // A document version encodes each of the three hashes as 32 decoded bytes, not hex text.
  const version = handSha256([
    handText("agent-whisker/version/1"),
    handBytes(Buffer.from(H1, "hex")),
    handBytes(Buffer.from(H2, "hex")),
    handBytes(Buffer.from(H3, "hex")),
    handText("markdown@1"),
  ]);
  assert.equal(docVersion(H1, H2, H3, "markdown@1"), version);
});

test("encodeJson validates plain data without rejecting shared values", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const item of [
    undefined,
    () => 1,
    Symbol(),
    1n,
    NaN,
    Infinity,
    -Infinity,
    -0,
    new Date(0),
    new Map(),
    /x/,
    new (class {})(),
    Array(2),
    Object.assign([1], { extra: 2 }),
    { [Symbol()]: 1 },
    cyclic,
  ]) {
    assert.throws(() => encodeJson({ item }), invalid);
  }
  const child = Object.assign(Object.create(null), { text: "雪", list: [null, true] });
  assert.equal(encodeJson({ first: child, second: child }), JSON.stringify({ first: child, second: child }));
  assert.ok("rawJSON" in JSON && typeof JSON.rawJSON === "function");
  const raw = JSON.rawJSON("1");
  assert.throws(() => encodeJson(raw), invalid);
  assert.throws(() => encodeJson({ raw }), invalid);
});

test("JSON object text and local values share inclusive UTF-8 and container-depth caps", () => {
  assert.deepEqual([PAYLOAD_MAX_BYTES, EVIDENCE_MAX_BYTES, MAX_JSON_DEPTH], [1048576, 262144, 64]);
  for (const limit of [PAYLOAD_MAX_BYTES, EVIDENCE_MAX_BYTES]) {
    const value = { a: `雪${"x".repeat(limit - 11)}` };
    const text = JSON.stringify(value);
    assert.equal(Buffer.byteLength(text), limit);
    assert.equal(encodeJson(value, limit), text);
    assert.deepEqual(parseObjectText(text, limit, "body"), value);
    assert.throws(() => encodeJson({ a: `${value.a}!` }, limit), invalid);
    assert.throws(() => parseObjectText(`${text} `, limit, "body"), invalid);
  }
  for (const levels of [64, 65]) {
    const text = `{"a":${"[".repeat(levels - 1)}0${"]".repeat(levels - 1)}}`;
    const value = JSON.parse(text);
    if (levels === MAX_JSON_DEPTH) {
      assert.equal(encodeJson(value), text);
      assert.deepEqual(parseObjectText(text, PAYLOAD_MAX_BYTES, "payload"), value);
    } else {
      assert.throws(() => encodeJson(value), invalid);
      assert.throws(() => parseObjectText(text, PAYLOAD_MAX_BYTES, "payload"), invalid);
    }
  }
});

test("requires is reserved, sorted and unique, and counts toward the payload cap", () => {
  assert.throws(() => encodePayload({ requires: [] }), invalid);
  const text = encodePayload({ b: 1, 2: "x", a: [] }, [H2, H1, H2]);
  assert.equal(text, `{"2":"x","b":1,"a":[],"requires":["${H1}","${H2}"]}`);
  assert.deepEqual(requiredBlobs(text), [H1, H2]);
  assert.equal(encodePayload({}, [H3]), `{"requires":["${H3}"]}`);
  assert.equal(encodePayload({}, []), "{}");
  assert.deepEqual(requiredBlobs("{}"), []);
  for (const bad of [H3.toUpperCase(), H1.slice(1), 7, null]) {
    assert.throws(() => encodePayload({}, [bad as string]), invalid);
  }
  for (const requires of [[H2, H1], [H1, H1], [H3.toUpperCase()], [], H1, null, {}, [1], [H1.slice(2)]]) {
    assert.throws(() => requiredBlobs(JSON.stringify({ requires })), invalid);
  }
  const room = PAYLOAD_MAX_BYTES - Buffer.byteLength(encodePayload({ a: "" }, [H1]));
  assert.equal(Buffer.byteLength(encodePayload({ a: "x".repeat(room) }, [H1])), PAYLOAD_MAX_BYTES);
  assert.throws(() => encodePayload({ a: "x".repeat(room + 1) }, [H1]), invalid);
});

// StoreError carries a code; InternalError is a separate class. Check the full set of codes against an explicit list.
test("StoreError carries a spec code and InternalError is a different class", () => {
  assert.deepEqual(
    [...ERROR_CODES],
    [
      "NotAStore",
      "StoreTooNew",
      "AlreadyInitialized",
      "Busy",
      "MaintenanceInProgress",
      "BarrierTimeout",
      "Closed",
      "InvalidEvent",
      "InvalidArgument",
      "MissingBlob",
      "MissingSource",
      "CorruptBlob",
      "NoSuchDocument",
      "Corrupt",
      "StorageFailed",
      "UnsupportedFormat",
      "NotUtf8",
      "NotACharBoundary",
      "NotAvailable",
      "ConvertFailed",
      "NoTextLayer",
      "Excluded",
      "NoSuchSession",
    ],
  );
  const error = new StoreError("Corrupt", "journal.db failed quick_check", { details: { file: "journal.db" } });
  assert.ok(error instanceof Error);
  assert.equal(error.name, "StoreError");
  assert.equal(error.code, "Corrupt");
  assert.deepEqual(error.details, { file: "journal.db" });
  const cause = new Error("inner");
  assert.equal(new StoreError("Busy", "x", { cause }).cause, cause);
  assert.equal(new StoreError("Busy", "x").details, undefined);
  const internal = new InternalError("bug");
  assert.ok(internal instanceof Error);
  assert.equal(internal instanceof StoreError, false);
  assert.equal(internal.name, "InternalError");
});

// Strings used in hashes, keys, or paths must be valid Unicode without NUL, and at most 1,024 UTF-8 bytes.
test("strings that enter hashes are well formed, free of U+0000 and at most 1024 bytes", () => {
  assert.equal(checkString("a".repeat(1024), "s"), "a".repeat(1024));
  assert.equal(checkString("中".repeat(341), "s").length, 341); // 1,023 bytes.
  for (const bad of ["a".repeat(1025), "中".repeat(342), "x\u0000", "\ud800", "a\udfffb", 1, null, undefined]) {
    assert.throws(() => checkString(bad, "s"), invalid, String(bad).slice(0, 20));
  }
});

// Check allowed characters for identifiers, scopes, tiers and streams.
test("identifiers accept their formats and refuse everything else", () => {
  const accept = (check: (v: unknown) => string, values: string[]) => {
    for (const v of values) assert.equal(check(v), v, v);
  };
  const refuse = (check: (v: unknown) => string, values: unknown[]) => {
    for (const v of values) assert.throws(() => check(v), invalid, String(v));
  };

  accept(checkDeviceId, ["macbook", "a", "0-mini", `a${"b".repeat(62)}`]);
  refuse(checkDeviceId, ["", "-a", "Mac", "a_b", "a.b", `a${"b".repeat(63)}`, 7]);

  // Sixteen bytes encode to 22 base64url characters; the last carries two bits and can only be A, Q, g, or w.
  accept(checkProjectId, [PROJECT, newProjectId(), `p_${"-".repeat(21)}w`]);
  refuse(checkProjectId, [OTHER_ID, `p_${"A".repeat(21)}`, `p_${"A".repeat(23)}`, `p_${"A".repeat(21)}B`]);
  refuse(checkProjectId, [`p_${"A".repeat(21)}=`, `p-${"A".repeat(22)}`, `p_${"A".repeat(20)}+A`]);

  accept(checkScope, ["user", "agent:pi", `project:${PROJECT}`]);
  refuse(checkScope, [
    "",
    "users",
    "agent:",
    "agent:Pi",
    "project:p_short",
    `project:${OTHER_ID}`,
    "system:x",
    "human",
  ]);
  accept(checkActor, ["human", "agent:pi", "system:indexer"]);
  refuse(checkActor, ["", "Human", "user", "agent:", "system:", "system:-x", `project:${PROJECT}`]);
  accept(checkEntry, ["cli", "a", "mcp-tool", `a${"b".repeat(30)}`]);
  refuse(checkEntry, ["", "0cli", "-cli", "Cli", "c_li", `a${"b".repeat(31)}`]);
  accept(checkKind, ["redact", "doc.put", "human_edit", "a0", `a${"b".repeat(62)}`]);
  refuse(checkKind, ["", "0a", ".a", "Doc", "doc-put", `a${"b".repeat(63)}`]);
  accept(checkBlobHash, [H1, H3, "0123456789abcdef".repeat(4)]);
  refuse(checkBlobHash, [H3.toUpperCase(), H1.slice(1), `${H1}0`, "g".repeat(64)]);

  // The retired memory stream is no longer a stream: it fails like any unknown name.
  assert.deepEqual(STREAMS, ["library", "registry", "trace"]);
  accept(checkStream, ["library", "registry", "trace"]);
  refuse(checkStream, ["memory", "journal", "", "Library", null]);
});

// Document IDs encode their tier for tierOfId. A document ID derives from scope, tier, and source, so changing the tier
// changes the ID. The retired memory-item form (`m<letter>_…`) is not an object ID.
test("object ids carry their tier and doc ids differ by tier", () => {
  const tiers: Tier[] = ["open", "personal", "sensitive"];
  const letters = ["o", "p", "s"];
  tiers.forEach((tier, i) => {
    const doc = docId(`project:${PROJECT}`, tier, "notes/a.md");
    assert.match(doc, new RegExp(`^d${letters[i]}_[A-Za-z0-9_-]{21}[AQgw]$`));
    assert.ok(isDocId(doc));
    assert.equal(tierOfId(doc), tier);
  });
  // Identical inputs produce the same ID across devices, and distinct tiers produce distinct IDs.
  assert.equal(docId("user", "open", "a.md"), docId("user", "open", "a.md"));
  const perTier = new Set(tiers.map((tier) => docId("user", tier, "a.md")));
  assert.equal(perTier.size, 3);
  assert.notEqual(docId("user", "open", "a.md"), docId("agent:pi", "open", "a.md"));
  assert.notEqual(docId("user", "open", "a.md"), docId("user", "open", "b.md"));

  for (const bad of [
    OTHER_ID,
    PROJECT,
    `mo_${"A".repeat(22)}`,
    `mx_${"A".repeat(22)}`,
    `do_${"A".repeat(21)}`,
    `md_${"A".repeat(22)}`,
    "",
  ]) {
    assert.throws(() => tierOfId(bad), invalid, bad);
  }
  assert.equal(isDocId(`mo_${"A".repeat(22)}`), false);
  assert.throws(() => docId("user", "open", "x\u0000"), invalid);
  assert.throws(() => docId("nobody", "open", "a.md"), invalid);

  // Tiers are ordered from lowest to highest; a view includes tiers up to its maxTier.
  assert.deepEqual(tiers.map(tierRank), [0, 1, 2]);
  assert.equal(tierAtMost("open", "personal"), true);
  assert.equal(tierAtMost("personal", "personal"), true);
  assert.equal(tierAtMost("sensitive", "personal"), false);
});

// Encode only fields up to 16 MiB. UTF-8 conversion must be lossless: reject lone surrogates because replacing them
// with U+FFFD could encode distinct strings identically.
test("text and field sizes stay inside the encoding's limits", () => {
  assert.equal(MAX_FIELD_BYTES, 16777216); // Pin the 16 MiB field limit.
  assert.throws(() => encodeFields([textField("a\ud800")]), invalid);
  assert.equal(encodeFields([bytesField(new Uint8Array(MAX_FIELD_BYTES))]).length, MAX_FIELD_BYTES + 5);
  assert.throws(() => encodeFields([bytesField(new Uint8Array(MAX_FIELD_BYTES + 1))]), invalid);
  assert.throws(() => encodeFields([textField("x".repeat(MAX_FIELD_BYTES + 1))]), invalid);
  assert.throws(() => fromHex("ab", 2), invalid);
  assert.throws(() => fromHex("AB", 1), invalid);
  assert.deepEqual(fromHex("00ff", 2), Uint8Array.of(0, 255));
  assert.throws(() => docVersion(H3.toUpperCase(), H2, H3, "markdown@1"), invalid);
});

test("the public entry exposes only the implemented part of the spec's interface", () => {
  assert.deepEqual(
    Object.keys(publicApi).sort(),
    [
      "AGENTS_ENV",
      "CJK_WEAK_COVERAGE",
      "DEFAULT_PASSAGE_TEMPLATE",
      "DOC_KINDS",
      "EMBED_ENV",
      "EVIDENCE_ENV",
      "EVIDENCE_KINDS",
      "EVIDENCE_RELATIONS",
      "EVIDENCE_STANCES",
      "EXTRACTOR_PROGRAMS",
      "EXTRACT_ENV",
      "EXTRACT_MAX_ITEM_BYTES",
      "EXTRACT_MAX_MEDIA",
      "EXTRACT_MAX_TOTAL_BYTES",
      "GREP_DEFAULT_LIMIT",
      "GREP_MAX_CONTEXT",
      "HARNESSES",
      "HARNESS_NAMES",
      "IMAGE_EXTENSIONS",
      "INGEST_EXTENSIONS",
      "POPPLER_NEEDED",
      "RERANK_DEFAULT_POOL",
      "RERANK_ENV",
      "SEARCH_CANDIDATES",
      "SEARCH_MAX_LIMIT",
      "SEARCH_MAX_QUERIES",
      "SESSION_MAX_QUERIES",
      "SESSION_READ_DEFAULT_BYTES",
      "SQLITE_BUSY",
      "StoreError",
      "agentsSetting",
      "atomicTempTarget",
      "canEmbedLibraryQuery",
      "candidateDepth",
      "checkNotExcluded",
      "cjkCoverage",
      "embedSettings",
      "envValue",
      "evidenceSettings",
      "extractConfigured",
      "extractFromFiles",
      "extractFromLibrary",
      "findProgram",
      "finishLibrarySearch",
      "followSessionFile",
      "fsyncDir",
      "harnessHome",
      "holdsExcludeMarker",
      "initCreatesStore",
      "initStore",
      "isErrno",
      "isPlainObject",
      "isoTime",
      "keywordCoverage",
      "markSource",
      "nudgePath",
      "nudgeStore",
      "onDiskPath",
      "oneLine",
      "openStore",
      "passagePreview",
      "pdftotextMaker",
      "prepareSemantic",
      "probeEmbed",
      "probeExtract",
      "probeRerank",
      "probeStore",
      "pruneBlobs",
      "queryRuns",
      "queryWords",
      "rebuildDerived",
      "reclassifyDocumentKinds",
      "resolveHome",
      "resultLimit",
      "scoringLimit",
      "sessionRoots",
      "sessionSource",
      "sourceMarks",
      "sqliteErrcode",
      "startLibrarySearch",
      "storeStamp",
      "syncEvidence",
      "syncVectors",
      "systemHost",
      "tierOfId",
      "unreadSessions",
      "validOcrLang",
      "validateExtractFields",
      "vectorFit",
      "writeFileAtomic",
    ],
    "core's public entry changed: an export there is API every package may use; keep a helper inside the package that needs it, or add a deliberate export to this list",
  );
  assert.equal(publicApi.tierOfId(`dp_${"A".repeat(22)}`), "personal");
});
