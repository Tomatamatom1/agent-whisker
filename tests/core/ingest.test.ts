// Test document ingestion, idempotence, and crash recovery. Use synthetic files and bounded child processes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, sep } from "node:path";
import { type TestContext, test } from "node:test";
import { blobPath, listBlobs } from "../../packages/core/src/blobs.ts";
import { CRASH_ENV, CRASH_EXIT_CODE } from "../../packages/core/src/crashpoints.ts";
import { docVersion, sha256, toHex } from "../../packages/core/src/encoding.ts";
import { type ErrorCode, InternalError, StoreError } from "../../packages/core/src/errors.ts";
import {
  checkCharRange,
  checkSource,
  chooseTitle,
  type Extraction,
  MAX_OUTLINE_SECTIONS,
  MAX_SOURCE_FILE_BYTES,
  type Outline,
  parseOutline,
  type SourceFile,
  serializeOutline,
} from "../../packages/core/src/extract.ts";
import {
  EXTRACTOR_PROGRAMS,
  EXTRACTORS,
  extractFile,
  extractorFor,
  hasPages,
  INGEST_EXTENSIONS,
  isConverted,
} from "../../packages/core/src/extractors.ts";
import { docId, newDocId, newProjectId, type Tier } from "../../packages/core/src/ids.ts";
import type {
  IngestFileInput,
  IngestFileResult,
  IngestHost,
  IngestStatus,
} from "../../packages/core/src/ingest-file.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { assertJournalIntegrity } from "./evidence-helpers.ts";
import { allRows, openJournal, requiresOf } from "./journal-helpers.ts";
import { createObservers } from "./observer-helpers.ts";
import { dumpState } from "./state-helpers.ts";
import {
  type Child,
  fixtures,
  newStore,
  sleep,
  startChild,
  tempDir,
  throwsStoreError,
  wholeText,
} from "./store-helpers.ts";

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
const notUtf8 = storeError("NotUtf8");
const unsupported = storeError("UnsupportedFormat");
const notBoundary = storeError("NotACharBoundary");

const utf8 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "utf8"));
const bytesOf = (...b: number[]): Uint8Array => new Uint8Array(b);

/** Extracts raw as ingestFile does for a file named path; Markdown and plain text run no programs, so no host. */
const extract = (path: string, raw: Uint8Array): Extraction => extractFile(extractorFor(path), path, raw);

/** text@1's extracted text and its UTF-8 bytes: the direct-read rules (strict UTF-8, one BOM removed, LF line ends). */
function textOf(raw: Uint8Array): { text: string; bytes: Uint8Array } {
  const { text, textBytes } = extract("a.txt", raw);
  return { text, bytes: textBytes };
}

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "outline");
const FIXTURE_EXT = /\.(md|markdown|txt)$/i;

// Markdown outline fixtures

// Exercise both fence characters, invalid or missing closures, heading syntax and trimming, nested ranges, multibyte offsets,
// BOM and newline normalization, and canonical JSON. Compare bytes rather than parsed objects because outlineHash covers those bytes.
test("outline text is byte-identical for the fixture corpus", () => {
  const names = readdirSync(FIXTURES).sort();
  const fixtures = names.filter((n) => FIXTURE_EXT.test(n));
  // Require one expectation per source file so a missing fixture cannot silently reduce coverage.
  for (const n of names) {
    if (n === "README" || FIXTURE_EXT.test(n)) continue;
    assert.ok(n.endsWith(".outline"), `unexpected file ${n} in the fixture directory`);
    assert.ok(fixtures.includes(n.slice(0, -".outline".length)), `${n} has no fixture`);
  }
  assert.ok(fixtures.length >= 15, `the corpus has only ${fixtures.length} fixtures`);
  assert.ok(
    fixtures.some((n) => n.endsWith(".txt")),
    "the corpus needs a text@1 fixture",
  );

  for (const name of fixtures) {
    const raw = new Uint8Array(readFileSync(join(FIXTURES, name)));
    const expected = readFileSync(join(FIXTURES, `${name}.outline`));
    const result = extract(name, raw);
    // Compare text first for a readable diff, then compare the bytes that are hashed.
    assert.equal(result.outlineText, expected.toString("utf8"), name);
    assert.deepEqual(Buffer.from(result.outlineBytes), expected, name);
    assert.deepEqual(Buffer.from(result.outlineText, "utf8"), expected, name);
    // Parse and reserialize the same bytes to check the form that readSection reads.
    assert.deepEqual(parseOutline(result.outlineText), result.outline, name);
    assert.equal(serializeOutline(result.outline), result.outlineText, name);
    // bytes counts UTF-8 bytes, and the extracted bytes are the UTF-8 encoding of text.
    assert.equal(result.outline.bytes, result.textBytes.byteLength, name);
    assert.deepEqual(Buffer.from(result.textBytes), Buffer.from(result.text, "utf8"), name);
    // Each endpoint must lie on a character boundary because section reads use these offsets directly.
    for (const s of result.outline.sections) checkCharRange(result.textBytes, s.start, s.end);
  }
});

// Source path validation

// Reject leading slashes, second-position colons, backslashes, dot or dot-dot segments, and empty strings. Also enforce common string validation.
test("source must be a relative path with / separators and no . or .. segments", () => {
  const good = [
    "notes/a.md",
    "a",
    "README",
    "a/b/c.txt",
    "...",
    "a/.../b",
    ".hidden/x.md",
    "a./.b",
    "ab:c", // The colon is not in the second position.
    "中文/文件.md",
    "a//b", // Empty segments are allowed.
    "a/", // A trailing slash is allowed.
    "x".repeat(1024),
  ];
  for (const s of good) assert.equal(checkSource(s), s, s);

  const bad: unknown[] = [
    "",
    "/a",
    "/",
    "C:/x",
    "c:",
    "a:b", // Reject a colon as the second character even if the first is not a letter.
    "😀:x", // Count code points: the emoji is one character but two UTF-16 code units.
    "a\\b",
    "\\",
    ".",
    "..",
    "./a",
    "a/.",
    "a/./b",
    "a/..",
    "../a",
    "a/../b",
    "a\u0000b", // Reject NUL.
    "a\ud800b", // Reject lone surrogates.
    "x".repeat(1025), // Reject more than 1,024 bytes.
    "中".repeat(342), // This string uses 1,026 bytes.
    1,
    null,
    undefined,
  ];
  for (const s of bad) assert.throws(() => checkSource(s), invalid, JSON.stringify(s));
});

// Extractor selection

test("the extractor is chosen by extension, ignoring ASCII case", () => {
  const cases: [string, string][] = [
    ["a.md", "markdown@1"],
    ["A.MD", "markdown@1"],
    ["notes/x.Markdown", "markdown@1"],
    ["/abs/path/y.markdown", "markdown@1"],
    ["C:\\notes\\a.MD", "markdown@1"], // Backslashes are path separators too.
    ["dir.md/file.txt", "text@1"], // Use the last path segment.
    ["y.TXT", "text@1"],
    ["a.md.txt", "text@1"],
    ["中文.md", "markdown@1"],
  ];
  for (const [path, extractor] of cases) assert.equal(extractorFor(path).name, extractor, path);

  const unsupportedPaths = [
    "a.mdx",
    "a.markdow",
    "a.htm",
    "a.md.bak",
    "noext",
    "a.",
    "",
    ".md", // A leading dot does not give the filename an extension, matching path.extname.
    "dir/.txt",
    "a.txt/", // The last segment is empty.
    "dir.md\\file", // The final segment is file.
    "a.mar\u212Adown", // ASCII-only case folding does not turn the Kelvin sign into k.
  ];
  for (const path of unsupportedPaths) assert.throws(() => extractorFor(path), unsupported, path);
  assert.throws(() => extractorFor(1 as unknown as string), invalid);
});

// The rules a new row must keep, and the values derived from the rows: the extensions ingest and the CLI accept,
// doctor's program rows, page locators and the index view.
test("each extension and name belongs to one row, and what is derived from the table follows the rows", () => {
  const names = EXTRACTORS.map((spec) => spec.name);
  assert.equal(new Set(names).size, names.length, "a name belongs to one row");
  const extensions = EXTRACTORS.flatMap((spec) => spec.extensions);
  assert.equal(new Set(extensions).size, extensions.length, "an extension belongs to one row");
  assert.deepEqual(INGEST_EXTENSIONS, extensions);
  for (const spec of EXTRACTORS) {
    assert.match(spec.name, /^[a-z0-9-]+@[1-9][0-9]*$/);
    for (const extension of spec.extensions) {
      assert.match(extension, /^\.[a-z0-9]+$/, `${spec.name} ${extension}`);
      assert.equal(extractorFor(`dir/file${extension.toUpperCase()}`), spec, extension);
    }
    assert.equal(
      spec.deadlineMs > 0,
      spec.programs.length > 0,
      `${spec.name} has a deadline exactly when it runs programs`,
    );
    assert.equal(hasPages(spec.name), spec.locator === "pages", spec.name);
    assert.equal(isConverted(spec.name), spec.programs.length > 0, spec.name);
  }
  assert.deepEqual(EXTRACTOR_PROGRAMS, [
    { program: "pdftotext", versionFlag: "-v", missing: ".pdf files cannot be ingested" },
    { program: "qpdf", versionFlag: "--version", missing: "PDF files are ingested without sections" },
    { program: "pandoc", versionFlag: "--version", missing: ".docx files cannot be ingested", oldest: "2.15" },
    {
      program: process.platform === "win32" ? "python" : "python3",
      versionFlag: "--version",
      missing: "spreadsheet ingestion is unavailable",
      oldest: "3.8",
    },
    { program: "tesseract", versionFlag: "--version", missing: "image and PDF OCR are unavailable" },
    { program: "pdftoppm", versionFlag: "-v", missing: "scanned PDF pages cannot be recognized" },
  ]);
  // Stored names no row has, and documents without a version, get neither pages nor the index view.
  assert.equal(hasPages(null), false);
  assert.equal(hasPages("pdf-poppler@2"), false);
  assert.equal(isConverted("html@1"), false);
});

// A row runs only the programs it declares, each with the row's deadline, so doctor's rows cover every program run.
test("a row's programs run with its deadline, and an undeclared program is a core bug", () => {
  const calls: unknown[] = [];
  const host = {
    run: (command: string, args: readonly string[], options?: { timeoutMs?: number }) => {
      calls.push([command, ...args, options?.timeoutMs]);
      return { code: 0, stdout: "# x\n", stderr: "" };
    },
  };
  const docx = extractorFor("a.docx");
  assert.equal(extractFile(docx, "/x/a.docx", new Uint8Array(0), host).outline.sections.length, 1);
  const limits = ["+RTS", "-M1g", "-RTS", "--sandbox"];
  assert.deepEqual(calls, [["pandoc", ...limits, "-f", "docx", "-t", "gfm", "/x/a.docx", 120_000]]);
  const sneaky = { ...docx, extract: (file: SourceFile) => ({ markdown: file.run("cat", [file.path]).stdout }) };
  assert.throws(() => extractFile(sneaky, "/x/a.docx", new Uint8Array(0), host), InternalError);
  const plain = { ...extractorFor("a.txt"), extract: (file: SourceFile) => ({ markdown: file.run("cat", []).stdout }) };
  assert.throws(() => extractFile(plain, "a.txt", new Uint8Array(0)), InternalError);
  assert.equal(calls.length, 1);
});

// UTF-8 validation and input size

// Strict UTF-8 rejects overlong encodings, surrogates, values above U+10FFFF, impossible bytes, stray continuations, and truncated sequences.
// Accept valid boundary values.
test("bytes that are not strict UTF-8 are refused with NotUtf8", () => {
  const illegal: [string, Uint8Array][] = [
    ["overlong 2-byte NUL", bytesOf(0xc0, 0x80)],
    ["overlong 2-byte DEL", bytesOf(0xc1, 0xbf)],
    ["overlong 3-byte /", bytesOf(0xe0, 0x80, 0xaf)],
    ["overlong 4-byte /", bytesOf(0xf0, 0x80, 0x80, 0xaf)],
    ["high surrogate U+D800", bytesOf(0xed, 0xa0, 0x80)],
    ["low surrogate U+DFFF", bytesOf(0xed, 0xbf, 0xbf)],
    ["surrogate pair encoded as two 3-byte sequences", bytesOf(0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80)],
    ["above U+10FFFF", bytesOf(0xf4, 0x90, 0x80, 0x80)],
    ["F5 lead byte", bytesOf(0xf5, 0x80, 0x80, 0x80)],
    ["FE", bytesOf(0xfe)],
    ["FF", bytesOf(0xff)],
    ["lone continuation byte", bytesOf(0x41, 0x80, 0x41)],
    ["truncated at the end", bytesOf(0x41, 0xe4, 0xb8)],
    ["truncated before ASCII", bytesOf(0xe4, 0xb8, 0x41)],
    ["invalid after a valid BOM", bytesOf(0xef, 0xbb, 0xbf, 0xc0, 0x80)],
  ];
  for (const [name, raw] of illegal) {
    assert.throws(() => textOf(raw), notUtf8, name);
    assert.throws(() => extract("a.md", raw), notUtf8, name);
    assert.throws(() => extract("a.txt", raw), notUtf8, name);
  }

  const legal: [string, Uint8Array, string][] = [
    ["U+10FFFF", bytesOf(0xf4, 0x8f, 0xbf, 0xbf), "\u{10ffff}"],
    ["U+D7FF", bytesOf(0xed, 0x9f, 0xbf), "\ud7ff"],
    ["U+E000", bytesOf(0xee, 0x80, 0x80), "\ue000"],
    ["U+FFFF (a noncharacter, still valid UTF-8)", bytesOf(0xef, 0xbf, 0xbf), "\uffff"],
    ["U+0000", bytesOf(0x00), "\u0000"],
    ["U+0080", bytesOf(0xc2, 0x80), "\u0080"],
  ];
  for (const [name, raw, text] of legal) assert.equal(textOf(raw).text, text, name);
});

// Exactly 64 MiB is accepted; one byte more reports InvalidEvent.
test("a file over 64 MiB is refused and one of exactly 64 MiB is accepted", () => {
  assert.equal(MAX_SOURCE_FILE_BYTES, 64 * 1024 * 1024);
  const over = new Uint8Array(MAX_SOURCE_FILE_BYTES + 1).fill(0x61);
  assert.throws(() => textOf(over), invalid);
  assert.throws(() => extract("a.md", over), invalid);
  // The cap applies to the original bytes, so 64 MiB plus a BOM is too large even though extraction would remove the BOM.
  const withBom = new Uint8Array(MAX_SOURCE_FILE_BYTES + 3).fill(0x61);
  withBom.set([0xef, 0xbb, 0xbf]);
  assert.throws(() => textOf(withBom), invalid);

  const exact = over.subarray(0, MAX_SOURCE_FILE_BYTES);
  const result = extract("a.txt", exact);
  assert.equal(result.textBytes.byteLength, MAX_SOURCE_FILE_BYTES);
  assert.equal(result.outlineText, `{"format":1,"bytes":${MAX_SOURCE_FILE_BYTES},"sections":[]}`);
});

// Text extraction

// Remove one leading BOM, convert CRLF to LF, then convert lone CRs. Leave everything else alone.
// CR followed by CRLF becomes two LFs; do not create and then collapse another CRLF.
test("extraction drops one leading BOM and turns CRLF and lone CR into LF, nothing else", () => {
  const cases: [string, Uint8Array, string][] = [
    ["empty", bytesOf(), ""],
    ["plain", utf8("a\nb"), "a\nb"],
    ["CRLF", utf8("a\r\nb\r\n"), "a\nb\n"],
    ["lone CR", utf8("a\rb\r"), "a\nb\n"],
    ["CR CR LF", utf8("a\r\r\nb"), "a\n\nb"],
    ["LF CR", utf8("a\n\rb"), "a\n\nb"],
    ["CRLF CRLF", utf8("\r\n\r\n"), "\n\n"],
    ["CR LF LF", utf8("\r\n\n"), "\n\n"],
    ["BOM only", bytesOf(0xef, 0xbb, 0xbf), ""],
    ["BOM then text", utf8("\ufeff# a\r\n"), "# a\n"],
    ["two BOMs: only the first goes", utf8("\ufeff\ufeffx"), "\ufeffx"],
    ["BOM in the middle stays", utf8("x\ufeffy"), "x\ufeffy"],
    // Preserve all other whitespace and controls, including tabs, form feeds, vertical tabs, NEL, Unicode separators, NUL, and trailing spaces.
    ["other characters", utf8("\t\f\v\u0085\u2028\u2029\u0000 x  "), "\t\f\v\u0085\u2028\u2029\u0000 x  "],
    ["non-ASCII", utf8("中\r😀\r\n"), "中\n😀\n"],
  ];
  for (const [name, raw, text] of cases) {
    const result = textOf(raw);
    assert.equal(result.text, text, name);
    assert.deepEqual(Buffer.from(result.bytes), Buffer.from(text, "utf8"), name);
  }
  // Later changes to the caller's buffer must not affect extracted bytes that may be stored as a blob.
  const raw = utf8("abc");
  const result = textOf(raw);
  raw[0] = 0x7a;
  assert.deepEqual(Buffer.from(result.bytes), Buffer.from("abc"));
  assert.throws(() => textOf("abc" as unknown as Uint8Array), invalid);
});

// Title selection

// Prefer an explicit title, including the empty string. Otherwise use the first level-one heading, even if empty, or the last source segment.
test("the title is the caller's, else the first level-1 heading, else the last segment of source", () => {
  const outlineOf = (path: string, text: string): Outline => extract(path, utf8(text)).outline;
  const md = outlineOf("a.md", "## Second level first\n# First H1\n# Later H1\n");
  assert.equal(chooseTitle("Given", md, "notes/a.md"), "Given");
  assert.equal(chooseTitle("", md, "notes/a.md"), "");
  assert.equal(chooseTitle(undefined, md, "notes/a.md"), "First H1");

  const emptyH1 = outlineOf("a.md", "# \n# Named\n");
  assert.equal(chooseTitle(undefined, emptyH1, "notes/a.md"), "");

  const noH1 = outlineOf("a.md", "## only two\n```\n# fenced\n```\n");
  assert.equal(chooseTitle(undefined, noH1, "notes/deep/b.md"), "b.md");
  assert.equal(chooseTitle(undefined, noH1, "readme"), "readme");
  assert.equal(chooseTitle(undefined, noH1, "dir/"), "");

  // text@1 has no sections, even on hash-prefixed lines.
  const txt = outlineOf("a.txt", "# Looks like a heading\n");
  assert.equal(chooseTitle(undefined, txt, "notes/a.txt"), "a.txt");

  assert.throws(() => chooseTitle(5 as unknown as string, md, "a.md"), invalid);
});

// Read bounds and UTF-8 character boundaries

// Require 0 <= start <= end <= bytes. Each endpoint is EOF or a byte that is not a UTF-8 continuation byte.
// The fixture has one ASCII byte, a three-byte ideograph, and a four-byte emoji, with boundaries at 0, 1, 4, and 8.
test("offsets must be ordered, inside the text and on character boundaries", () => {
  const text = utf8("a中😀");
  assert.equal(text.byteLength, 8);
  const good: [number, number][] = [
    [0, 0],
    [0, 1],
    [1, 4],
    [4, 8],
    [0, 8],
    [8, 8],
    [1, 1],
  ];
  for (const [start, end] of good) checkCharRange(text, start, end);

  const bad: [number, number][] = [
    [2, 4], // start falls inside a three-byte character.
    [1, 3], // end falls inside the emoji.
    [5, 8],
    [0, 7],
    [-1, 1],
    [4, 1], // start > end
    [0, 9], // end > bytes
    [9, 9],
  ];
  for (const [start, end] of bad) assert.throws(() => checkCharRange(text, start, end), notBoundary, `${start},${end}`);

  // A non-integer offset is invalid input, not a split character. Report InvalidEvent.
  for (const v of [1.5, Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number]) {
    assert.throws(() => checkCharRange(text, v, 8), invalid, String(v));
    assert.throws(() => checkCharRange(text, 0, v), invalid, String(v));
  }
  checkCharRange(new Uint8Array(0), 0, 0);
  assert.throws(() => checkCharRange(new Uint8Array(0), 0, 1), notBoundary);
});

// Canonical outline parsing

// parseOutline accepts only text that serializeOutline reproduces byte for byte.
// Reject alternate key order, whitespace, number spellings, duplicate keys, and invalid shapes.
test("outline text parses back to the same object and only canonical text is accepted", () => {
  const outline: Outline = {
    format: 1,
    bytes: 20,
    sections: [
      { level: 1, title: 'A "q" \\ 中', start: 0, end: 20 },
      { level: 6, title: "", start: 4, end: 9 },
      { level: 2, title: "b", start: 9, end: 20 },
    ],
  };
  const text = serializeOutline(outline);
  assert.equal(
    text,
    '{"format":1,"bytes":20,"sections":[{"level":1,"title":"A \\"q\\" \\\\ 中","start":0,"end":20},' +
      '{"level":6,"title":"","start":4,"end":9},{"level":2,"title":"b","start":9,"end":20}]}',
  );
  assert.deepEqual(parseOutline(text), outline);
  assert.deepEqual(parseOutline('{"format":1,"bytes":0,"sections":[]}'), { format: 1, bytes: 0, sections: [] });

  const rejected = [
    "",
    "not json",
    "[]",
    "null",
    '{"format":1, "bytes":0,"sections":[]}', // Extra whitespace.
    '{"format":1,"bytes":0,"sections":[]}\n', // Trailing newline.
    '{"bytes":0,"format":1,"sections":[]}', // Wrong key order.
    '{"format":1,"bytes":0,"sections":[],"x":1}', // Extra key.
    '{"format":1,"bytes":0}', // Missing key.
    '{"format":1,"format":1,"bytes":0,"sections":[]}', // Duplicate key.
    '{"format":2,"bytes":0,"sections":[]}',
    '{"format":1,"bytes":-1,"sections":[]}',
    '{"format":1,"bytes":1.5,"sections":[]}',
    '{"format":1,"bytes":1e1,"sections":[]}', // Noncanonical number spelling.
    '{"format":1,"bytes":"0","sections":[]}',
    '{"format":1,"bytes":0,"sections":{}}',
    '{"format":1,"bytes":9,"sections":[{"level":0,"title":"a","start":0,"end":9}]}',
    '{"format":1,"bytes":9,"sections":[{"level":7,"title":"a","start":0,"end":9}]}',
    '{"format":1,"bytes":9,"sections":[{"level":1,"title":1,"start":0,"end":9}]}',
    '{"format":1,"bytes":9,"sections":[{"level":1,"title":"\\ud800","start":0,"end":9}]}', // Lone surrogate.
    '{"format":1,"bytes":9,"sections":[{"level":1,"title":"a","start":5,"end":4}]}', // start > end
    '{"format":1,"bytes":9,"sections":[{"level":1,"title":"a","start":0,"end":10}]}', // end > bytes
    '{"format":1,"bytes":9,"sections":[{"title":"a","level":1,"start":0,"end":9}]}', // Wrong key order within a section.
    '{"format":1,"bytes":9,"sections":[{"level":1,"title":"a","start":0,"end":9,"x":0}]}',
    // Sections out of start order.
    '{"format":1,"bytes":9,"sections":[{"level":1,"title":"a","start":4,"end":9},{"level":1,"title":"b","start":0,"end":4}]}',
    '{"format":1,"bytes":9,"sections":[{"level":1,"title":"\\u0061","start":0,"end":9}]}', // Unnecessary escape.
  ];
  for (const t of rejected) assert.throws(() => parseOutline(t), invalid, t);
  assert.throws(() => parseOutline(5 as unknown as string), invalid);

  // serializeOutline also reports InvalidEvent for invalid shapes rather than emitting text parseOutline would reject.
  const badObjects: unknown[] = [
    { format: 1, bytes: 0 },
    { format: 1, bytes: 0, sections: [], extra: 1 },
    { format: 1, bytes: 9, sections: [{ level: 1, title: "\ud800", start: 0, end: 9 }] },
    { format: 1, bytes: 9, sections: [{ level: 1, title: "a", start: 0, end: 10 }] },
  ];
  for (const o of badObjects) assert.throws(() => serializeOutline(o as Outline), invalid, JSON.stringify(o));
});

// Document version identity

// Version IDs are deterministic and include the original, extracted text, and outline hashes in order, followed by the extractor name.
// Cap outlines at 100,000 sections to avoid serialization overflow on large heading-only files. Exactly 100,000 is accepted.
// Extraction with an extra section reports UnsupportedFormat; parseOutline also rejects outlines above the cap.
test("a markdown file with more than 100 000 sections is refused", () => {
  assert.equal(MAX_OUTLINE_SECTIONS, 100_000); // Pin the section cap independently of the implementation.
  const headings = (n: number) => new TextEncoder().encode("# h\n".repeat(n));
  const atLimit = extract("a.md", headings(100_000)).outline;
  assert.equal(atLimit.sections.length, 100_000);
  assert.equal(parseOutline(serializeOutline(atLimit)).sections.length, 100_000);
  assert.throws(
    () => extract("a.md", headings(100_001)),
    (error: unknown) => error instanceof StoreError && error.code === "UnsupportedFormat",
  );
  // Build canonical text for 100,001 sections with tied starts, so only the section count is invalid.
  const section = '{"level":1,"title":"h","start":0,"end":0}';
  const tooMany = `{"format":1,"bytes":0,"sections":[${Array(100_001).fill(section).join(",")}]}`;
  assert.throws(
    () => parseOutline(tooMany),
    (error: unknown) =>
      error instanceof StoreError && error.code === "InvalidEvent" && /too many sections/.test(error.message),
  );
});

test("docVersion is stable for the same input and moves with each of its parts", () => {
  const versionOf = (path: string, raw: Uint8Array): { version: string; textHash: string } => {
    const r = extract(path, raw);
    const textHash = toHex(sha256(r.textBytes));
    const version = docVersion(toHex(sha256(raw)), textHash, toHex(sha256(r.outlineBytes)), r.extractor);
    return { version, textHash };
  };
  const raw = utf8("# 标题\nbody\n## 节\n");
  const first = versionOf("notes/a.md", raw);
  assert.match(first.version, /^[0-9a-f]{64}$/);
  // Repeated input, a byte-for-byte copy, and another path with the same extension produce the same version.
  assert.equal(versionOf("notes/a.md", raw).version, first.version);
  assert.equal(versionOf("other/B.MD", Uint8Array.from(raw)).version, first.version);
  assert.equal(versionOf("x.markdown", raw).version, first.version);

  // text@1 leaves the original and extracted text unchanged but changes the outline and extractor name.
  const asText = versionOf("notes/a.txt", raw);
  assert.equal(asText.textHash, first.textHash);
  assert.notEqual(asText.version, first.version);
  // CRLF changes the original hash but not the extracted text or outline.
  const crlf = versionOf("notes/a.md", utf8("# 标题\r\nbody\r\n## 节\r\n"));
  assert.equal(crlf.textHash, first.textHash);
  assert.notEqual(crlf.version, first.version);
  // Changing one character changes the extracted text.
  assert.notEqual(versionOf("notes/a.md", utf8("# 标题\nbody!\n## 节\n")).version, first.version);
});

// ===========================================================================
// Store-level ingest, text reads, and outline reads
// ===========================================================================

const SCOPE = "user";

/** The device id newStore gives a store; user-scope locations carry it. */
const DEVICE = "test-device";

/** Compute SHA-256 as hex independently with node:crypto. */
const hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Sort and deduplicate the stored hashes for the doc.version requires field. */
const requiresOfHashes = (...hashes: string[]): string[] => [...new Set(hashes)].sort();

/**
 * Create a temporary directory and open a new store with yielding disabled. Teardown closes it and removes the
 * directory. host names dir/files as the home directory, so a file that writeDoc puts at dir/files/notes/a.md is
 * located at ~/notes/a.md and labelled notes/a.md.
 */
function setUp(t: TestContext): { dir: string; home: string; store: Store; host: { homeDir: string } } {
  const dir = tempDir(t);
  const home = newStore(dir);
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  mkdirSync(join(dir, "files"));
  return { dir, home, store, host: { homeDir: join(dir, "files") } };
}

/** Write a fixture under dir/files, creating parent directories as needed. Return its absolute local path. */
function writeDoc(dir: string, name: string, content: string | Uint8Array): string {
  const path = join(dir, "files", name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** Independently derive the expected extraction, three identity hashes, and version from the source bytes. */
type Expected = {
  extraction: Extraction;
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  version: string;
};

function expectedFor(path: string, raw: Uint8Array): Expected {
  const extraction = extract(path, raw);
  const sourceHash = hex(raw);
  const textHash = hex(extraction.textBytes);
  const outlineHash = hex(extraction.outlineBytes);
  const version = docVersion(sourceHash, textHash, outlineHash, extraction.extractor);
  return { extraction, sourceHash, textHash, outlineHash, version };
}

for (const extension of ["pdf", "docx"]) {
  test(`unchanged ${extension} reuses verified extraction without a converter call or a raw copy`, (t) => {
    const { dir, home, store, host } = setUp(t);
    const raw = Buffer.from([0, 255, 17, 0, 7]);
    const path = writeDoc(dir, `source.${extension}`, raw);
    const input = { scope: SCOPE, tier: "open", path } as const;
    const convert = (program: string, args: readonly string[]) =>
      args[0] === "-v"
        ? { code: 0, stdout: "", stderr: "pdftotext version 24.02.0\nCopyright 2005-2024 The Poppler Developers" }
        : program === "qpdf"
          ? { code: 127, stdout: "", stderr: "unavailable" }
          : { code: 0, stdout: "# Converted title\n\nA converted paragraph.\n", stderr: "" };
    const extraction = extractFile(extractorFor(path), path, raw, { run: convert });
    const textHash = hex(extraction.textBytes);
    const outlineHash = hex(extraction.outlineBytes);
    let calls = 0;
    const converters = {
      ...host,
      run(program: string, args: readonly string[]) {
        calls++;
        return convert(program, args);
      },
    };
    const added = store.ingestFile(input, converters);
    assert.equal(added.version, docVersion(hex(raw), textHash, outlineHash, extraction.extractor));
    assert.deepEqual(listBlobs(join(home, "truth", "blobs")), [textHash, outlineHash].sort());
    const coldCalls = calls;
    assert.ok(coldCalls > 0);
    assert.deepEqual(store.ingestFile(input, converters), { ...added, status: "unchanged" });
    assert.equal(calls, coldCalls);
    throwsStoreError(() => store.ingestFile(input, host), "NotAvailable");
    const unavailable = { ...host, run: () => ({ code: 127, stdout: "", stderr: "missing" }) };
    throwsStoreError(() => store.ingestFile({ ...input, scope: "agent:other" }, unavailable), "NotAvailable");
    for (const missing of [textHash, outlineHash]) {
      rmSync(blobPath(join(home, "truth", "blobs"), missing));
      const before = calls;
      assert.equal(store.ingestFile(input, converters).version, added.version);
      assert.equal(calls, before + coldCalls - (extension === "pdf" ? 1 : 0), "reuse the Host’s Poppler version probe");
      assert.ok(store.blobs.has(missing));
    }
    const moved = join(dirname(path), `moved.${extension}`);
    renameSync(path, moved);
    assert.deepEqual(store.ingestFile({ ...input, path: moved }, unavailable), {
      ...added,
      status: "moved",
      label: `moved.${extension}`,
    });
    const view = { scopes: [SCOPE], maxTier: "open", docId: added.docId } as const;
    assert.deepEqual(store.readSection({ ...view, outline: true }).outline, extraction.outline);
    assert.match(store.readSection(view).text, /converted paragraph/);
    writeFileSync(moved, Buffer.concat([raw, raw]));
    throwsStoreError(() => store.ingestFile({ ...input, path: moved }, unavailable), "NotAvailable");
  });
}

/** Payload for doc.put. */
function putPayload(title: string, docKind = "note"): Record<string, unknown> {
  return { docKind, title };
}

/**
 * Payload for doc.version. bytes counts UTF-8 bytes of extracted text, matching the outline and readSection.
 */
function versionPayload(e: Expected): Record<string, unknown> {
  return {
    version: e.version,
    sourceHash: e.sourceHash,
    textHash: e.textHash,
    outlineHash: e.outlineHash,
    extractor: e.extraction.extractor,
    bytes: e.extraction.textBytes.byteLength,
    requires: requiresOfHashes(e.textHash, e.outlineHash),
  };
}

/**
 * Check a recorded volume against the definition rather than a second implementation of it: the directory where
 * st_dev first changes on the way up from the file's folder (or /), written ~ or ~/… when it is the home directory or
 * under it; on Windows, the drive or share root of the file.
 */
function assertVolume(volume: unknown, file: string, homeDir: string): void {
  const home = realpathSync.native(homeDir);
  assert.equal(typeof volume, "string");
  const root = volume === "~" ? home : String(volume).startsWith("~/") ? join(home, String(volume).slice(2)) : volume;
  const real = realpathSync.native(file);
  if (process.platform === "win32") {
    assert.equal(root, parse(real).root, `${String(volume)} is the drive or share root of ${real}`);
    return;
  }
  assert.ok(real.startsWith(`${String(root)}/`) || root === "/", `${String(volume)} holds ${real}`);
  const dev = statSync(dirname(real)).dev;
  assert.equal(statSync(String(root)).dev, dev, `${String(volume)} is on the file's volume`);
  if (root !== "/") assert.notEqual(statSync(dirname(String(root))).dev, dev, `${String(volume)} is that volume's top`);
}

/** A library journal event with parsed payload and the corresponding requires rows. */
type LibraryEvent = {
  kind: string;
  subject: string;
  tier: Tier;
  actor: string;
  entry: string;
  payload: Record<string, unknown>;
  requires: string[];
  seq: number;
};

/** Read library events ordered by seq through an independent connection and close it afterward. */
function libraryEvents(t: TestContext, home: string): LibraryEvent[] {
  const db = openJournal(t, home);
  try {
    return allRows(db)
      .filter((row) => row.stream === "library")
      .map((row) => ({
        kind: String(row.kind),
        subject: String(row.subject),
        tier: row.tier,
        actor: String(row.actor),
        entry: String(row.entry),
        payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
        requires: requiresOf(db, row.seq),
        seq: row.seq,
      }));
  } finally {
    db.close();
  }
}

/** Snapshot the journal's row count and last seq; neither changes if nothing was appended. */
function journalSnapshot(t: TestContext, home: string): { rows: number; lastSeq: number } {
  const db = openJournal(t, home);
  try {
    const rows = allRows(db);
    return { rows: rows.length, lastSeq: rows.at(-1)?.seq ?? 0 };
  } finally {
    db.close();
  }
}

/** Only extracted bytes and the serialized outline occupy blob files. */
function assertBlobs(store: Store, e: Expected): void {
  assert.equal(store.blobs.has(e.sourceHash), [e.textHash, e.outlineHash].includes(e.sourceHash));
  assert.deepEqual(Buffer.from(store.blobs.get(e.textHash)), Buffer.from(e.extraction.textBytes));
  assert.deepEqual(Buffer.from(store.blobs.get(e.outlineHash)), Buffer.from(e.extraction.outlineBytes));
}

/**
 * Assert SQLite integrity and check every event's required blobs directly from its payload, not from the requires table.
 */
function assertJournalSound(t: TestContext, home: string): void {
  const db = openJournal(t, home);
  try {
    assertJournalIntegrity(db);
    const present = new Set(listBlobs(join(home, "truth", "blobs")));
    for (const row of allRows(db)) {
      const required = (JSON.parse(String(row.payload)) as { requires?: string[] }).requires ?? [];
      for (const blob of required) assert.ok(present.has(blob), `event ${row.seq} requires a missing blob ${blob}`);
    }
  } finally {
    db.close();
  }
}

/** Verify a failed ingest left no journal events, blobs, or projected documents. */
function assertNothingWritten(t: TestContext, home: string, label: string): void {
  assert.equal(journalSnapshot(t, home).rows, 0, `${label}: journal rows`);
  assert.deepEqual(listBlobs(join(home, "truth", "blobs")), [], `${label}: blobs`);
  assert.deepEqual(dumpState(home).documents, [], `${label}: documents`);
}

/** Start an ingest-op.ts child with the supplied options and a 30-second SIGKILL deadline. */
function startIngest(
  t: TestContext,
  home: string,
  input: IngestFileInput,
  options: { hold?: string; holdCommit?: string; homeDir: string },
): Child {
  return startChild(t, "ingest-op.ts", [home, JSON.stringify(input), JSON.stringify(options)], { lifetimeMs: 30_000 });
}

/** Wait for a result or error line, require a successful result and exit code zero, then return the parsed ingest result. */
async function resultOf(child: Child): Promise<IngestFileResult> {
  const line = await child.waitForLine((l) => l.startsWith("result ") || l.startsWith("error "), 15_000);
  assert.match(line, /^result /, child.stderr());
  const exit = await child.exited;
  assert.equal(exit.code, 0, child.stderr());
  return JSON.parse(line.slice("result ".length)) as IngestFileResult;
}

// A new file appends doc.put, doc.locate and doc.version with human/cli defaults and the document tier, and gets a
// random id. It stores the text and outline blobs and lists their hashes in both payload and requires rows. A
// content-only update of the file at its current location adds one doc.version and keeps all referenced blobs. Both
// versions remain available; current_version and an unpinned read point to the new one.
test("a new file appends put, locate and version, and changing it appends a version", (t) => {
  const { dir, home, store, host } = setUp(t);
  const first = utf8("# Alpha\nbody\n");
  const path = writeDoc(dir, "notes/a.md", first);
  const v1 = expectedFor(path, first);

  const added = store.ingestFile({ scope: SCOPE, tier: "open", path }, host);
  assert.match(added.docId, /^do_/);
  assert.notEqual(added.docId, docId(SCOPE, "open", "~/notes/a.md"), "a user document's id is random");
  assert.deepEqual(added, {
    docId: added.docId,
    version: v1.version,
    status: "added",
    removed: false,
    label: "notes/a.md",
  });
  const id = added.docId;
  let events = libraryEvents(t, home);
  assert.deepEqual(
    events.map((e) => [e.kind, e.subject, e.tier, e.actor, e.entry]),
    [
      ["doc.put", id, "open", "human", "cli"],
      ["doc.locate", id, "open", "human", "cli"],
      ["doc.version", id, "open", "human", "cli"],
    ],
  );
  assert.deepEqual(events[0]?.payload, putPayload("Alpha"));
  assert.deepEqual(events[1]?.payload, {
    location: { device: DEVICE, path: "~/notes/a.md" },
    volume: events[1]?.payload.volume,
  });
  assertVolume(events[1]?.payload.volume, path, host.homeDir);
  assert.deepEqual(events[0]?.requires, []);
  assert.deepEqual(events[1]?.requires, []);
  assert.deepEqual(events[2]?.payload, versionPayload(v1));
  assert.deepEqual(events[2]?.requires, requiresOfHashes(v1.textHash, v1.outlineHash));
  assertBlobs(store, v1);

  // Keep the same title but change content and switch to CRLF, altering both the original hash and extracted text.
  const second = utf8("# Alpha\r\nbody changed\r\n");
  writeFileSync(path, second);
  const v2 = expectedFor(path, second);
  assert.notEqual(v2.version, v1.version);
  assert.deepEqual(store.ingestFile({ scope: SCOPE, tier: "open", path }, host), {
    docId: id,
    version: v2.version,
    status: "updated",
    removed: false,
    label: "notes/a.md",
  });
  events = libraryEvents(t, home);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["doc.put", "doc.locate", "doc.version", "doc.version"],
  );
  assert.deepEqual(events[3]?.payload, versionPayload(v2));
  assertBlobs(store, v2);
  assertBlobs(store, v1);
  assert.deepEqual(store.blobs.unreferenced(), []);

  const doc = store.state.document({ scope: SCOPE, docId: id, maxTier: "open" });
  assert.equal(doc?.currentVersion, v2.version);
  assert.equal(doc?.title, "Alpha");
  assert.equal(doc?.source, "notes/a.md");
  assert.deepEqual(
    doc?.locations.map((l) => [l.device, l.path, l.sinceSeq, l.untilSeq]),
    [[DEVICE, "~/notes/a.md", events[1]?.seq, null]],
  );
  assert.deepEqual(
    doc?.versions.map((v) => [v.version, v.sourceHash, v.textHash, v.outlineHash, v.extractor, v.bytes]),
    [v1, v2].map((v) => [
      v.version,
      v.sourceHash,
      v.textHash,
      v.outlineHash,
      "markdown@1",
      v.extraction.textBytes.byteLength,
    ]),
  );
  assert.equal(wholeText(store, { scope: SCOPE, docId: id, maxTier: "open" }), "# Alpha\nbody changed\n");
  assertJournalSound(t, home);
});

// Metadata and content change independently. A title or kind change adds only doc.put; repeating the same metadata adds nothing.
// Without overrides, ingest returns to the first level-one heading and the default note kind, again adding only doc.put.
test("the same bytes with a new title append only a put", (t) => {
  const { dir, home, store, host } = setUp(t);
  const raw = utf8("# Heading\ntext\n");
  const path = writeDoc(dir, "a.md", raw);
  const { version } = expectedFor(path, raw);
  const base: IngestFileInput = { scope: SCOPE, tier: "open", path };
  const id = store.ingestFile(base, host).docId;
  const result = (status: IngestStatus) => ({ docId: id, version, status, removed: false, label: "a.md" });

  assert.deepEqual(store.ingestFile({ ...base, title: "Custom" }, host), result("updated"));
  let events = libraryEvents(t, home);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["doc.put", "doc.locate", "doc.version", "doc.put"],
  );
  assert.deepEqual(events[3]?.payload, putPayload("Custom"));

  assert.deepEqual(store.ingestFile({ ...base, title: "Custom" }, host), result("unchanged"));
  assert.deepEqual(store.ingestFile({ ...base, title: "Custom", docKind: "paper" }, host), result("updated"));
  assert.deepEqual(store.ingestFile(base, host), result("updated"));
  events = libraryEvents(t, home);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["doc.put", "doc.locate", "doc.version", "doc.put", "doc.put", "doc.put"],
  );
  assert.deepEqual(
    events.slice(4).map((e) => e.payload),
    [putPayload("Custom", "paper"), putPayload("Heading")],
  );
  const doc = store.state.document({ scope: SCOPE, docId: id, maxTier: "open" });
  assert.deepEqual(
    [doc?.title, doc?.docKind, doc?.currentVersion, doc?.versions.length, doc?.source],
    ["Heading", "note", version, 1, "a.md"],
  );
});

// Check existing state under the same write lock used for append. Pause both children after their blobs are stored.
// Let A append without committing, then let B attempt BEGIN IMMEDIATE. B must remain blocked until A commits and then
// find A's document at the file's location, returning unchanged with A's id. B read state before A committed, so its
// decision repeats from the state read once it holds the write lock and sees the journal position moved.
// Reading state before acquiring the lock would miss A's document and add a second one.
// In a second run, release two children together after changing the file. Only one appends the new version and returns updated.
test("two processes ingesting one file append one document and one version", async (t) => {
  const { dir, home, store, host } = setUp(t);
  const path = writeDoc(dir, "shared.md", "# Shared\nfirst\n");
  const input: IngestFileInput = { scope: SCOPE, tier: "open", path };
  const v1 = expectedFor(path, utf8("# Shared\nfirst\n")).version;
  const v2 = expectedFor(path, utf8("# Shared\nsecond\n")).version;
  const gate = (name: string): string => join(dir, name);
  const children: Child[] = [];
  let id = "";
  try {
    const a = startIngest(t, home, input, { hold: gate("a-go"), holdCommit: gate("a-commit"), ...host });
    children.push(a);
    const b = startIngest(t, home, input, { hold: gate("b-go"), ...host });
    children.push(b);
    await a.waitForLine((l) => l === "stored", 15_000);
    await b.waitForLine((l) => l === "stored", 15_000);
    writeFileSync(gate("a-go"), "");
    await a.waitForLine((l) => l === "appended", 15_000);
    writeFileSync(gate("b-go"), "");
    await sleep(300);
    assert.ok(b.alive(), `B must still wait for the write lock A holds: ${b.stderr()}`);
    assert.deepEqual(b.lines, ["stored"], "B has no result while A holds the write lock");
    writeFileSync(gate("a-commit"), "");
    const fromA = await resultOf(a);
    id = fromA.docId;
    assert.deepEqual(fromA, { docId: id, version: v1, status: "added", removed: false, label: "shared.md" });
    assert.deepEqual(await resultOf(b), { ...fromA, status: "unchanged" });
    assert.deepEqual(
      libraryEvents(t, home).map((e) => e.kind),
      ["doc.put", "doc.locate", "doc.version"],
    );

    writeFileSync(path, "# Shared\nsecond\n");
    const c = startIngest(t, home, input, { hold: gate("go"), ...host });
    children.push(c);
    const d = startIngest(t, home, input, { hold: gate("go"), ...host });
    children.push(d);
    await c.waitForLine((l) => l === "stored", 15_000);
    await d.waitForLine((l) => l === "stored", 15_000);
    writeFileSync(gate("go"), "");
    const results = [await resultOf(c), await resultOf(d)].sort((x, y) => (x.status < y.status ? 1 : -1));
    assert.deepEqual(results, [
      { docId: id, version: v2, status: "updated", removed: false, label: "shared.md" },
      { docId: id, version: v2, status: "unchanged", removed: false, label: "shared.md" },
    ]);
  } finally {
    // Reap children before teardown removes the store, because a failed assertion can leave a process writing.
    for (const child of children) if (child.alive()) child.proc.kill("SIGKILL");
    await Promise.all(children.map((child) => child.exited));
  }
  assert.deepEqual(
    libraryEvents(t, home).map((e) => e.kind),
    ["doc.put", "doc.locate", "doc.version", "doc.version"],
  );
  const doc = store.state.document({ scope: SCOPE, docId: id, maxTier: "open" });
  assert.equal(doc?.currentVersion, v2);
  assert.deepEqual(
    doc?.versions.map((v) => v.version),
    [v1, v2],
  );
  assertJournalSound(t, home);
});

// One file at open and sensitive produces two documents with distinct IDs, events, and versions, each located at the
// file: the rules look only at documents of the ingest's tier. Open and personal views see only the open document;
// the sensitive view sees both, and an open read of the sensitive ID reports NoSuchDocument. Updating only open
// leaves the sensitive version unchanged.
test("one file ingested under two tiers is two documents", (t) => {
  const { dir, home, store, host } = setUp(t);
  const raw = utf8("# Tiered\n");
  const path = writeDoc(dir, "t.md", raw);
  const v1 = expectedFor(path, raw).version;
  const input = (tier: Tier): IngestFileInput => ({ scope: SCOPE, tier, path });
  const low = store.ingestFile(input("open"), host);
  const high = store.ingestFile(input("sensitive"), host);
  assert.deepEqual(low, { docId: low.docId, version: v1, status: "added", removed: false, label: "t.md" });
  assert.deepEqual(high, { docId: high.docId, version: v1, status: "added", removed: false, label: "t.md" });
  assert.match(low.docId, /^do_/);
  assert.match(high.docId, /^ds_/);
  assert.deepEqual(
    libraryEvents(t, home).map((e) => [e.kind, e.subject, e.tier]),
    [
      ["doc.put", low.docId, "open"],
      ["doc.locate", low.docId, "open"],
      ["doc.version", low.docId, "open"],
      ["doc.put", high.docId, "sensitive"],
      ["doc.locate", high.docId, "sensitive"],
      ["doc.version", high.docId, "sensitive"],
    ],
  );
  const ids = (maxTier: Tier): string[] => store.state.documents({ scope: SCOPE, maxTier }).map((d) => d.docId);
  assert.deepEqual(ids("open"), [low.docId]);
  assert.deepEqual(ids("personal"), [low.docId]);
  assert.deepEqual(ids("sensitive"), [low.docId, high.docId].sort());
  throwsStoreError(() => wholeText(store, { scope: SCOPE, docId: high.docId, maxTier: "open" }), "NoSuchDocument");
  assert.equal(wholeText(store, { scope: SCOPE, docId: high.docId, maxTier: "sensitive" }), "# Tiered\n");

  writeFileSync(path, "# Tiered\nmore\n");
  const changed = store.ingestFile(input("open"), host);
  assert.deepEqual([changed.docId, changed.status], [low.docId, "updated"]);
  const current = new Map(
    store.state.documents({ scope: SCOPE, maxTier: "sensitive" }).map((d) => [d.docId, d.currentVersion]),
  );
  assert.equal(current.get(low.docId), changed.version);
  assert.equal(current.get(high.docId), v1);
});

// An identical ingest appends nothing. actor and entry affect new events only, so
// changing them does not trigger an append; nor does reaching the file through a symlinked folder, since the location
// is its real path. The same bytes at another path are a copy: another document, with the same version.
test("ingesting the same file again appends nothing, and a copy is another document", (t) => {
  const { dir, home, store, host } = setUp(t);
  const raw = utf8("# Same\nbody\n");
  const path = writeDoc(dir, "real/same.md", raw);
  symlinkSync(join(dir, "files", "real"), join(dir, "files", "link"));
  const input: IngestFileInput = { scope: SCOPE, tier: "personal", path, actor: "agent:helper", entry: "watcher" };
  const first = store.ingestFile(input, host);
  assert.deepEqual(first, {
    docId: first.docId,
    version: expectedFor(path, raw).version,
    status: "added",
    removed: false,
    label: "real/same.md",
  });
  assert.deepEqual(
    libraryEvents(t, home).map((e) => [e.kind, e.tier, e.actor, e.entry]),
    [
      ["doc.put", "personal", "agent:helper", "watcher"],
      ["doc.locate", "personal", "agent:helper", "watcher"],
      ["doc.version", "personal", "agent:helper", "watcher"],
    ],
  );
  const before = journalSnapshot(t, home);
  const unchanged = { ...first, status: "unchanged" };
  assert.deepEqual(store.ingestFile(input, host), unchanged);
  assert.deepEqual(store.ingestFile({ ...input, actor: "human", entry: "cli" }, host), unchanged);
  const throughLink = join(dir, "files", "link", "same.md");
  assert.deepEqual(store.ingestFile({ ...input, path: throughLink }, host), unchanged);
  assert.deepEqual(journalSnapshot(t, home), before);

  const copy = writeDoc(dir, "elsewhere/same.markdown", raw);
  const second = store.ingestFile({ ...input, path: copy }, host);
  assert.notEqual(second.docId, first.docId);
  assert.deepEqual(second, {
    docId: second.docId,
    version: first.version,
    status: "added",
    removed: false,
    label: "elsewhere/same.markdown",
  });
});

// A file outside the home directory is located at its absolute real path, which is also its label.
test("a file outside the home directory is located at its absolute real path", (t) => {
  const { dir, home, store } = setUp(t);
  const elsewhere = join(dir, "home-elsewhere");
  mkdirSync(elsewhere);
  const path = writeDoc(dir, "outside.md", "# Outside\n");
  const real = realpathSync.native(path);
  const result = store.ingestFile({ scope: SCOPE, tier: "open", path }, { homeDir: elsewhere });
  assert.equal(result.label, real);
  const locate = libraryEvents(t, home).find((e) => e.kind === "doc.locate");
  assert.deepEqual(locate?.payload, { location: { device: DEVICE, path: real }, volume: locate?.payload.volume });
  assertVolume(locate?.payload.volume, path, elsewhere);
  assert.equal(store.state.document({ scope: SCOPE, docId: result.docId, maxTier: "open" })?.source, real);
});

// A project document's first id hashes scope, tier and the location's NFC path when no document in this store's
// projection holds that id, removed ones included; otherwise it is random, as every user document's is. The location
// is relative to the project root, in NFC, without device or volume.
test("a project file's first id is its hashed path while unused, and random otherwise", (t) => {
  const { dir, home, store, host } = setUp(t);
  const root = join(dir, "files", "proj");
  mkdirSync(join(root, "docs"), { recursive: true });
  const scope = `project:${store.addProject({ root, actor: "human", entry: "test" }).projectId}`;
  const ingest = (name: string, tier: Tier = "open"): IngestFileResult => {
    const path = join(root, "docs", name);
    writeFileSync(path, `# ${name}\n`);
    return store.ingestFile({ scope, tier, path }, host);
  };
  const append = (doc: string, kind: string, payload: Record<string, unknown>) =>
    store.append({
      scope,
      tier: "open",
      stream: "library",
      kind,
      subject: doc,
      actor: "human",
      entry: "test",
      payload,
    });

  // Unused: the hash of the NFC path, though the file's name is in NFD on disk.
  const nfc = "docs/\u00e9t\u00e9.md";
  const unused = ingest("e\u0301te\u0301.md");
  assert.deepEqual(unused, { ...unused, docId: docId(scope, "open", nfc), status: "added", label: nfc });
  const locate = libraryEvents(t, home).find((e) => e.kind === "doc.locate");
  assert.deepEqual(locate?.payload, { location: { device: "", path: nfc } });
  assert.deepEqual(ingest("e\u0301te\u0301.md"), { ...unused, status: "unchanged" });

  // Used: a document with the hashed id exists, located elsewhere.
  const used = docId(scope, "open", "docs/used.md");
  append(used, "doc.locate", { location: { device: "", path: "docs/old.md" } });
  const second = ingest("used.md");
  assert.match(second.docId, /^do_/);
  assert.notEqual(second.docId, used);

  // Removed: the document holding the hashed id is removed and its location there is closed.
  const removed = docId(scope, "open", "docs/removed.md");
  const opened = append(removed, "doc.locate", { location: { device: "", path: "docs/removed.md" } });
  append(removed, "doc.unlocate", { location: { device: "", path: "docs/removed.md" }, closes: [opened.seq] });
  append(removed, "doc.delete", {});
  const third = ingest("removed.md");
  assert.match(third.docId, /^do_/);
  assert.notEqual(third.docId, removed);
  assert.equal(store.state.document({ scope, docId: removed, maxTier: "open" })?.deleted, true);

  // The hash includes the tier: the same path at another tier is unused there.
  assert.equal(ingest("used.md", "personal").docId, docId(scope, "personal", "docs/used.md"));
});

// Rule 2 with several documents of the ingest's scope and tier at the file's current location: the target is the one
// whose earliest open doc.locate there came first, and every other one gets doc.unlocate of the location, listing all
// its open doc.locate events there, before the target's events. A document of another tier is left alone.
test("a file at a current location of several documents updates the first located and unlocates the others", (t) => {
  const { dir, home, store, host } = setUp(t);
  const path = writeDoc(dir, "shared.md", "# Shared\n");
  const input: IngestFileInput = { scope: SCOPE, tier: "open", path };
  const first = store.ingestFile(input, host);
  const located = libraryEvents(t, home).find((e) => e.kind === "doc.locate");
  const at = located?.payload as Record<string, unknown>;
  const locate = (doc: string, tier: Tier = "open") =>
    store.append({
      scope: SCOPE,
      tier,
      stream: "library",
      kind: "doc.locate",
      subject: doc,
      actor: "human",
      entry: "test",
      payload: at,
    });
  const other = newDocId("open");
  const twice = [locate(other).seq, locate(other).seq];
  const higher = newDocId("sensitive");
  locate(higher, "sensitive");

  writeFileSync(path, "# Shared\nedited\n");
  const second = store.ingestFile(input, host);
  assert.equal(second.docId, first.docId);
  const events = libraryEvents(t, home).slice(-2);
  assert.deepEqual(
    events.map((e) => [e.kind, e.subject]),
    [
      ["doc.unlocate", other],
      ["doc.version", first.docId],
    ],
  );
  assert.deepEqual(events[0]?.payload, { location: at.location, closes: twice });
  assert.deepEqual(
    store.state.document({ scope: SCOPE, docId: other, maxTier: "open" })?.locations.map((l) => l.untilSeq),
    [events[0]?.seq, events[0]?.seq],
  );
  assert.equal(
    store.state.document({ scope: SCOPE, docId: higher, maxTier: "sensitive" })?.locations[0]?.untilSeq,
    null,
  );
  assert.deepEqual(store.ingestFile(input, host), { ...second, status: "unchanged" });
});

// Reingest never emits doc.restore. Identical input appends nothing; new content adds doc.version and updates current_version.
// The document remains deleted and stays out of the default list.
test("ingesting a deleted document does not restore it", (t) => {
  const { dir, home, store, host } = setUp(t);
  const path = writeDoc(dir, "gone.md", "# Gone\n");
  const input: IngestFileInput = { scope: SCOPE, tier: "open", path };
  const first = store.ingestFile(input, host);
  store.append({
    scope: SCOPE,
    tier: "open",
    stream: "library",
    kind: "doc.delete",
    subject: first.docId,
    actor: "human",
    entry: "test",
    payload: {},
  });
  assert.deepEqual(store.ingestFile(input, host), { ...first, status: "unchanged", removed: true });
  writeFileSync(path, "# Gone\nbut edited\n");
  const second = store.ingestFile(input, host);
  assert.deepEqual([second.status, second.removed], ["updated", true]);
  assert.notEqual(second.version, first.version);
  assert.deepEqual(
    libraryEvents(t, home).map((e) => e.kind),
    ["doc.put", "doc.locate", "doc.version", "doc.delete", "doc.version"],
  );
  const doc = store.state.document({ scope: SCOPE, docId: first.docId, maxTier: "open" });
  assert.deepEqual([doc?.deleted, doc?.currentVersion], [true, second.version]);
  assert.deepEqual(store.state.documents({ scope: SCOPE, maxTier: "open" }), []);
});

// Reject unknown extensions with UnsupportedFormat, invalid UTF-8 with NotUtf8, and oversized, nonregular, or malformed
// inputs with InvalidEvent, including source, which the input no longer has, and a project scope the file is not in.
// A user-scope file without the home directory is NotAvailable. Use a sparse oversized file so the test neither
// writes nor reads 64 MiB. A missing file propagates ENOENT.
// Each failure leaves journal, blobs, and state untouched, and the same handle still accepts valid input.
test("a file that cannot be ingested is refused and nothing is written", (t) => {
  const { dir, home, store, host } = setUp(t);
  const md = writeDoc(dir, "ok.md", "# ok\n");
  const base: IngestFileInput = { scope: SCOPE, tier: "open", path: md };
  const huge = writeDoc(dir, "huge.md", "");
  truncateSync(huge, MAX_SOURCE_FILE_BYTES + 1);
  const directory = join(dir, "files", "folder.md");
  mkdirSync(directory);
  const cases: [string, unknown, ErrorCode, Partial<typeof host>?][] = [
    ["html", { ...base, path: writeDoc(dir, "page.html", "<h1>x</h1>") }, "UnsupportedFormat"],
    ["no extension", { ...base, path: writeDoc(dir, "README", "# x\n") }, "UnsupportedFormat"],
    ["not UTF-8", { ...base, path: writeDoc(dir, "bad.md", bytesOf(0x23, 0x20, 0xff, 0x0a)) }, "NotUtf8"],
    ["over 64 MiB", { ...base, path: huge }, "InvalidEvent"],
    ["a directory", { ...base, path: directory }, "InvalidEvent"],
    ["source is no longer an input", { ...base, source: "notes/ok.md" }, "InvalidEvent"],
    ["a project the file is not in", { ...base, scope: `project:${newProjectId()}` }, "InvalidEvent"],
    ["no home directory", base, "NotAvailable", {}],
    ["docKind", { ...base, docKind: "book" }, "InvalidEvent"],
    ["scope", { ...base, scope: "team" }, "InvalidEvent"],
    ["tier", { ...base, tier: "secret" }, "InvalidEvent"],
    ["actor", { ...base, actor: "robot" }, "InvalidEvent"],
    ["entry", { ...base, entry: "CLI" }, "InvalidEvent"],
    ["title with a lone surrogate", { ...base, title: "a\ud800" }, "InvalidEvent"],
    ["title is not a string", { ...base, title: 5 }, "InvalidEvent"],
    ["an unknown field", { ...base, extra: 1 }, "InvalidEvent"],
    ["path is not a string", { ...base, path: 7 }, "InvalidEvent"],
    ["path is empty", { ...base, path: "" }, "InvalidEvent"],
    ["not an object", null, "InvalidEvent"],
  ];
  for (const [label, input, code, given] of cases) {
    try {
      throwsStoreError(() => store.ingestFile(input as IngestFileInput, given ?? host), code);
    } catch (error) {
      throw new Error(`${label}: ${(error as Error).message}`, { cause: error });
    }
    assertNothingWritten(t, home, label);
  }
  for (const [name, limit] of [
    ["large.pdf", 256 * 1024 * 1024],
    ["large.docx", 64 * 1024 * 1024],
  ] as const) {
    const path = writeDoc(dir, name, "");
    truncateSync(path, limit + 1);
    assert.throws(() => store.ingestFile({ ...base, path }, host), {
      code: "InvalidEvent",
      message: `the file is larger than ${limit} bytes`,
      details: { bytes: limit + 1 },
    });
    assertNothingWritten(t, home, name);
  }
  assert.throws(
    () => store.ingestFile({ ...base, path: join(dir, "files", "missing.md") }, host),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT",
  );
  assertNothingWritten(t, home, "missing file");
  assert.equal(store.ingestFile(base, host).status, "added");
});

// Guards excluded directories at store.ingestFile, which every file ingest goes
// through: a file whose own directory or any ancestor holds an entry named .agent-whisker-exclude (a file or a
// directory) is refused with Excluded and nothing is written, whether the marked directory lies on the path as given
// or only on its real path; the same file goes in once the marker is gone. A document ingested before its folder was
// marked is not refreshed: ingesting its changed file again is refused and appends nothing.
test("a file below a directory holding .agent-whisker-exclude is refused with Excluded and nothing is written", (t) => {
  const { dir, home, store, host } = setUp(t);
  const files = join(dir, "files");
  const marked = join(files, "private");
  const own = writeDoc(dir, "private/own.md", "# own\n");
  const deep = writeDoc(dir, "private/a/b/deep.md", "# deep\n");
  const marker = join(marked, ".agent-whisker-exclude");
  writeFileSync(marker, "");
  symlinkSync(join(marked, "a"), join(files, "link-in"));
  const draft = writeDoc(dir, "drafts/draft.md", "# draft\n");
  mkdirSync(join(files, "drafts", ".agent-whisker-exclude"));
  const open = writeDoc(dir, "public/p.md", "# public\n");
  symlinkSync(join(files, "public"), join(marked, "link-out"));
  for (const [label, path] of [
    ["in the marked directory", own],
    ["two levels below", deep],
    ["through a link to a directory below the marker", join(files, "link-in", "b", "deep.md")],
    ["through a link out of the marked directory", join(marked, "link-out", "p.md")],
    ["below a marker that is a directory", draft],
  ] as const) {
    try {
      const error = throwsStoreError(() => store.ingestFile({ scope: SCOPE, tier: "open", path }, host), "Excluded");
      assert.match(error.message, /\.agent-whisker-exclude/);
    } catch (error) {
      throw new Error(`${label}: ${(error as Error).message}`, { cause: error });
    }
    assertNothingWritten(t, home, label);
  }
  assert.equal(store.ingestFile({ scope: SCOPE, tier: "open", path: open }, host).status, "added");
  rmSync(marker);
  assert.equal(store.ingestFile({ scope: SCOPE, tier: "open", path: own }, host).status, "added");

  // Marked after it was ingested: the stored version stays, nothing is appended, nothing is removed.
  const later = writeDoc(dir, "later/doc.md", "# later\n\nfirst\n");
  const { docId: laterId } = store.ingestFile({ scope: SCOPE, tier: "open", path: later }, host);
  writeFileSync(join(files, "later", ".agent-whisker-exclude"), "");
  writeFileSync(later, "# later\n\nsecond\n");
  const before = journalSnapshot(t, home);
  throwsStoreError(() => store.ingestFile({ scope: SCOPE, tier: "open", path: later }, host), "Excluded");
  assert.deepEqual(journalSnapshot(t, home), before);
  const doc = store.state.document({ scope: SCOPE, docId: laterId, maxTier: "open" });
  assert.deepEqual([doc?.versions.length, doc?.deleted], [1, false]);
});

// Guards core's side of excluded directories: store.ingestFile makes the path absolute once
// and checks, locates and reads that one string, so `..` after a symbolic link, which path.resolve takes lexically and
// the operating system physically, cannot clear one file and read another. Also pins two precedences: a missing file
// below a marked directory is Excluded rather than ENOENT, and of two marked directories on the path the refusal
// names the outermost.
test("ingest reads the path it cleared; a missing or doubly marked path is Excluded, naming the outermost", (t) => {
  const { dir, home, store, host } = setUp(t);
  const files = join(dir, "files");
  const secret = writeDoc(dir, "outer/vault/secret.md", "# Secret\n\nsentinel only the vault holds\n");
  const vault = join(files, "outer", "vault");
  writeFileSync(join(vault, ".agent-whisker-exclude"), "");
  mkdirSync(join(files, "outer", "target"));
  symlinkSync(join(files, "outer", "target"), join(files, "link"));
  // Physically link/.. is outer, so this names the secret; lexically it is files/vault/secret.md.
  const through = [files, "link", "..", "vault", "secret.md"].join(sep);
  const ingest = (path: string) => store.ingestFile({ scope: SCOPE, tier: "open", path }, host);
  assert.throws(
    () => ingest(through),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT",
    "nothing at the lexical path: nothing is read",
  );
  assertNothingWritten(t, home, "nothing at the lexical path");
  writeDoc(dir, "vault/secret.md", "# Decoy\n\nan ordinary note\n");
  const result = ingest(through);
  assert.equal(result.label, "vault/secret.md", "the file cleared is the file located");
  assert.ok(!listBlobs(join(home, "truth", "blobs")).includes(hex(readFileSync(secret))), "the secret is not stored");
  const text = store.readSection({ scopes: [SCOPE], docId: result.docId, maxTier: "open" }).text;
  assert.match(text, /an ordinary note/);
  assert.doesNotMatch(text, /sentinel/);

  // A missing file below a marked directory is Excluded; with a marked directory inside the vault, the vault is named.
  const missing = join(vault, "missing.md");
  const refusal = `${vault} holds .agent-whisker-exclude, which keeps it and everything below it out of the library`;
  assert.equal(throwsStoreError(() => ingest(missing), "Excluded").message, refusal);
  writeDoc(dir, "outer/vault/inner/deep.md", "# Deep\n");
  writeFileSync(join(vault, "inner", ".agent-whisker-exclude"), "");
  assert.equal(throwsStoreError(() => ingest(join(vault, "inner", "deep.md")), "Excluded").message, refusal);
});

// ===========================================================================
// Identity rules: one test per case of which document an ingest records a file in, named "case: …".
// Rows covered by the tests above: new file and edit in place (the first store-level test), copy and symlinked folder
// ("… a copy is another document"), re-ingest after document remove ("… does not restore it").
// ===========================================================================

/** Ingests path into the user scope at the open tier, with extra input fields. */
function ingest(store: Store, host: IngestHost, path: string, extra: Partial<IngestFileInput> = {}): IngestFileResult {
  return store.ingestFile({ scope: SCOPE, tier: "open", path, ...extra }, host);
}

/** fn's result and the library events it appended, each as [kind, subject, location path or ""]. */
function appendedBy<T>(t: TestContext, home: string, fn: () => T): { result: T; events: string[][] } {
  const before = libraryEvents(t, home).length;
  const result = fn();
  const events = libraryEvents(t, home)
    .slice(before)
    .map((e) => [e.kind, e.subject, String((e.payload.location as { path?: string } | undefined)?.path ?? "")]);
  return { result, events };
}

/** A document's current locations as [device, path], in the order they were opened. */
function currentLocations(store: Store, scope: string, doc: string): string[][] {
  return (store.state.document({ scope, docId: doc, maxTier: "sensitive" })?.locations ?? [])
    .filter((l) => l.untilSeq === null)
    .map((l) => [l.device, l.path]);
}

/**
 * Why a test that needs this file system to treat `from` and `to` as one name, and to keep the spelling a rename
 * gives it, cannot run here (as on case-sensitive Linux volumes); false where it can (APFS on macOS).
 */
function foldSkip(what: string, from: string, to: string): string | false {
  const dir = mkdtempSync(join(tmpdir(), "agent-whisker-fold-"));
  try {
    writeFileSync(join(dir, from), "");
    if (!existsSync(join(dir, to))) return `this file system tells names apart by ${what}`;
    renameSync(join(dir, from), join(dir, to));
    if (!readdirSync(dir).includes(to)) return `this file system does not keep the ${what} a rename gives`;
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Row "Move or rename, bytes unchanged" (rule 3): the old location is gone and no other document has these bytes, so
// the document moves: doc.unlocate closes the old location's doc.locate and doc.locate opens the new one. A text
// file's default title is the last part of its label, so doc.put comes first.
test("case: a file moved with its bytes unchanged keeps its document", (t) => {
  const { dir, home, store, host } = setUp(t);
  const old = writeDoc(dir, "a/old.txt", "plain words\n");
  const first = ingest(store, host, old);
  const opened = libraryEvents(t, home).find((e) => e.kind === "doc.locate")?.seq;
  const moved = join(dir, "files", "b", "new.txt");
  mkdirSync(dirname(moved));
  renameSync(old, moved);
  const { result, events } = appendedBy(t, home, () => ingest(store, host, moved));
  assert.deepEqual(result, { ...first, status: "moved", label: "b/new.txt" });
  assert.deepEqual(events, [
    ["doc.put", first.docId, ""],
    ["doc.unlocate", first.docId, "~/a/old.txt"],
    ["doc.locate", first.docId, "~/b/new.txt"],
  ]);
  assert.deepEqual(libraryEvents(t, home).at(-2)?.payload, {
    location: { device: DEVICE, path: "~/a/old.txt" },
    closes: [opened],
  });
  assert.equal(store.state.document({ scope: SCOPE, docId: first.docId, maxTier: "open" })?.title, "new.txt");
});

// Row "User folder renamed or moved" (rule 3, per file).
test("case: a renamed user folder moves each document in it", (t) => {
  const { dir, home, store, host } = setUp(t);
  const x = ingest(store, host, writeDoc(dir, "F/x.md", "# X\n"));
  const y = ingest(store, host, writeDoc(dir, "F/sub/y.md", "# Y\n"));
  renameSync(join(dir, "files", "F"), join(dir, "files", "G"));
  for (const [doc, name] of [
    [x, "x.md"],
    [y, "sub/y.md"],
  ] as const) {
    const { result, events } = appendedBy(t, home, () => ingest(store, host, join(dir, "files", "G", name)));
    assert.deepEqual([result.docId, result.status, result.label], [doc.docId, "moved", `G/${name}`]);
    assert.deepEqual(
      events.map(([kind, , path]) => [kind, path]),
      [
        ["doc.unlocate", `~/F/${name}`],
        ["doc.locate", `~/G/${name}`],
      ],
    );
  }
});

// Row "Project root moved, then project path add" (rule 2): a project location is relative to its root, so the file
// is still at its document's current location and ingest appends nothing; only project path add appended an event.
test("case: a moved project root found again by project path add changes no document", (t) => {
  const { dir, home, store, host } = setUp(t);
  const root = join(dir, "files", "proj");
  mkdirSync(join(root, "docs"), { recursive: true });
  const { projectId } = store.addProject({ root, actor: "human", entry: "test" });
  const scope = `project:${projectId}`;
  writeFileSync(join(root, "docs", "a.md"), "# A\n");
  const first = ingest(store, host, join(root, "docs", "a.md"), { scope });
  const moved = join(dir, "files", "moved");
  renameSync(root, moved);
  store.addProjectPath({ projectId, path: moved, maxTier: "sensitive", actor: "human", entry: "test" });
  const { result, events } = appendedBy(t, home, () => ingest(store, host, join(moved, "docs", "a.md"), { scope }));
  assert.deepEqual(result, { ...first, status: "unchanged" });
  assert.deepEqual(events, []);
});

// Row "A project file moved in one checkout while another checkout here still has it" (rule 3, judged under the file's
// own root): the old path is gone under that root, so the document gains the new location; it keeps the old one, which
// the other checkout still shows, until that one moves too and the old path is gone under every root here.
test("case: a file moved in one of two checkouts here keeps its document in both", (t) => {
  const { dir, home, store, host } = setUp(t);
  const one = join(dir, "files", "one");
  const two = join(dir, "files", "two");
  for (const name of ["one", "two"]) writeDoc(dir, join(name, "docs", "a.md"), "# A\n");
  const { projectId } = store.addProject({ root: one, actor: "human", entry: "test" });
  store.addProjectPath({ projectId, path: two, maxTier: "sensitive", actor: "human", entry: "test" });
  const scope = `project:${projectId}`;
  const first = ingest(store, host, join(one, "docs", "a.md"), { scope });
  const moveIn = (root: string) => {
    renameSync(join(root, "docs", "a.md"), join(root, "docs", "b.md"));
    return appendedBy(t, home, () => ingest(store, host, join(root, "docs", "b.md"), { scope }));
  };
  const moved = moveIn(one);
  assert.deepEqual([moved.result.docId, moved.result.status], [first.docId, "updated"]);
  assert.deepEqual(moved.events, [["doc.locate", first.docId, "docs/b.md"]]);
  const followed = moveIn(two);
  assert.deepEqual([followed.result.docId, followed.result.status], [first.docId, "updated"]);
  assert.deepEqual(followed.events, [["doc.unlocate", first.docId, "docs/a.md"]]);
});

// Row "Equal-byte readme.md in F/x and F/y, F moved to G" (rule 3, longest run): both documents have these bytes and
// a gone location ending in readme.md, and the one whose old location shares the longest run of trailing segments
// with the file's takes it, in either order of ingest.
test("case: equal files in a moved folder each keep their own document", (t) => {
  const { dir, home, store, host } = setUp(t);
  const x = ingest(store, host, writeDoc(dir, "F/x/readme.md", "# Readme\n"));
  const y = ingest(store, host, writeDoc(dir, "F/y/readme.md", "# Readme\n"));
  renameSync(join(dir, "files", "F"), join(dir, "files", "G"));
  for (const [doc, sub] of [
    [y, "y"],
    [x, "x"],
  ] as const) {
    const { result, events } = appendedBy(t, home, () =>
      ingest(store, host, join(dir, "files", "G", sub, "readme.md")),
    );
    assert.deepEqual([result.docId, result.status], [doc.docId, "moved"]);
    assert.deepEqual(
      events.map(([kind, , path]) => [kind, path]),
      [
        ["doc.unlocate", `~/F/${sub}/readme.md`],
        ["doc.locate", `~/G/${sub}/readme.md`],
      ],
    );
  }
});

// Rows "Rename that changes only case or normalisation" and "The same rename plus an edit" (rule 2, respelled). No
// document holds the new spelling, but one holds a location of the same fold whose stored path the file system
// resolves to this file, so the stored spelling is replaced, and a new version follows an edit. Needs a volume that
// treats both spellings as one name (APFS on macOS); on a case-sensitive one they are two files.
for (const [what, from, to] of [
  ["case", "Notes/Readme.md", "Notes/readme.md"],
  ["Unicode normalisation", "Notes/e\u0301te\u0301.md", "Notes/\u00e9t\u00e9.md"],
] as const) {
  for (const edit of [false, true]) {
    const name = `case: a rename that changes only ${what}${edit ? ", plus an edit," : ""} respells the location`;
    test(name, { skip: foldSkip(what, from.slice(6), to.slice(6)) }, (t) => {
      const { dir, home, store, host } = setUp(t);
      const first = ingest(store, host, writeDoc(dir, from, "# Readme\n"));
      assert.equal(first.label, from);
      renameSync(join(dir, "files", from), join(dir, "files", to));
      if (edit) writeFileSync(join(dir, "files", to), "# Readme\nedited\n");
      const { result, events } = appendedBy(t, home, () => ingest(store, host, join(dir, "files", to)));
      assert.deepEqual([result.docId, result.status, result.label], [first.docId, "moved", to]);
      assert.deepEqual(events, [
        ["doc.unlocate", first.docId, `~/${from}`],
        ["doc.locate", first.docId, `~/${to}`],
        ...(edit ? [["doc.version", first.docId, ""]] : []),
      ]);
      assert.deepEqual(currentLocations(store, SCOPE, first.docId), [[DEVICE, `~/${to}`]]);
    });
  }
}

// Row "A second hard link" (rule 4): a hard link is another file, like a copy, and its own document.
test("case: a second hard link is a new document", (t) => {
  const { dir, store, host } = setUp(t);
  const a = writeDoc(dir, "a.md", "# Linked\n");
  const first = ingest(store, host, a);
  const b = join(dir, "files", "b.md");
  try {
    linkSync(a, b);
  } catch (error) {
    t.skip(`this file system makes no hard links (${(error as NodeJS.ErrnoException).code})`);
    return;
  }
  const second = ingest(store, host, b);
  assert.deepEqual([second.status, second.docId === first.docId], ["added", false]);
  assert.deepEqual(currentLocations(store, SCOPE, first.docId), [[DEVICE, "~/a.md"]]);
});

// Rows "Move plus edit between two ingests" (rule 4) and "Then ingest --doc <old id> <file>" (rule 1). The edited file
// has new bytes, so nothing ties it to the old document, which keeps its gone location. docId names the target: the
// new document gives up the location, the old one closes its gone location, takes the file's and gets its version. A
// document that does not exist in this scope and tier, or that still has a file here, is refused; a location of it
// that resolves to the file (here a symlink left at the old name) is the file's own and is respelled.
test("case: a move plus an edit adds a document, and docId links the file to the old one", (t) => {
  const { dir, home, store, host } = setUp(t);
  const a = writeDoc(dir, "a.md", "# Draft\none\n");
  const old = ingest(store, host, a);
  const b = join(dir, "files", "b.md");
  renameSync(a, b);
  writeFileSync(b, "# Draft\ntwo\n");
  const added = ingest(store, host, b);
  assert.notEqual(added.docId, old.docId);
  assert.equal(added.status, "added");
  assert.deepEqual(currentLocations(store, SCOPE, old.docId), [[DEVICE, "~/a.md"]], "the old document keeps its place");

  const before = journalSnapshot(t, home);
  throwsStoreError(() => ingest(store, host, b, { docId: newDocId("open") }), "NoSuchDocument");
  throwsStoreError(() => ingest(store, host, b, { docId: old.docId, tier: "personal" }), "NoSuchDocument");
  const live = ingest(store, host, writeDoc(dir, "c.md", "# Other\n"));
  throwsStoreError(() => ingest(store, host, b, { docId: live.docId }), "InvalidEvent", {
    docId: live.docId,
    device: DEVICE,
    path: "~/c.md",
  });
  throwsStoreError(() => ingest(store, host, b, { docId: "not-an-id" }), "InvalidEvent");
  assert.equal(journalSnapshot(t, home).rows, before.rows + 3, "only the third file was added");

  const { result, events } = appendedBy(t, home, () => ingest(store, host, b, { docId: old.docId }));
  assert.deepEqual(result, {
    docId: old.docId,
    version: added.version,
    status: "moved",
    removed: false,
    label: "b.md",
  });
  assert.deepEqual(events, [
    ["doc.unlocate", added.docId, "~/b.md"],
    ["doc.unlocate", old.docId, "~/a.md"],
    ["doc.locate", old.docId, "~/b.md"],
    ["doc.version", old.docId, ""],
  ]);
  const d = join(dir, "files", "d.md");
  renameSync(b, d);
  symlinkSync(d, b);
  const respelled = appendedBy(t, home, () => ingest(store, host, d, { docId: old.docId }));
  assert.deepEqual(respelled.events, [
    ["doc.unlocate", old.docId, "~/b.md"],
    ["doc.locate", old.docId, "~/d.md"],
  ]);
});

// Rows "File gone, back at the same path" (rule 2) and "File gone, same bytes appear elsewhere" (rule 3).
test("case: a file gone and back at its path updates its document, and its bytes elsewhere move it", (t) => {
  const { dir, home, store, host } = setUp(t);
  const path = writeDoc(dir, "a.md", "# Back\n");
  const first = ingest(store, host, path);
  rmSync(path);
  writeFileSync(path, "# Back\n");
  assert.deepEqual(
    appendedBy(t, home, () => ingest(store, host, path)),
    {
      result: { ...first, status: "unchanged" },
      events: [],
    },
  );
  rmSync(path);
  writeFileSync(path, "# Back\nedited\n");
  const edited = appendedBy(t, home, () => ingest(store, host, path));
  assert.deepEqual([edited.result.status, edited.events], ["updated", [["doc.version", first.docId, ""]]]);
  rmSync(path);
  const { result, events } = appendedBy(t, home, () =>
    ingest(store, host, writeDoc(dir, "later/a.md", "# Back\nedited\n")),
  );
  assert.deepEqual([result.docId, result.status], [first.docId, "moved"]);
  assert.deepEqual(
    events.map(([kind, , location]) => [kind, location]),
    [
      ["doc.unlocate", "~/a.md"],
      ["doc.locate", "~/later/a.md"],
    ],
  );
});

// Row "Removed document moved" (rule 3): it moves like any other and stays removed; the result says so.
test("case: a removed document's moved file moves the document, which stays removed", (t) => {
  const { dir, home, store, host } = setUp(t);
  const a = writeDoc(dir, "a.md", "# Removed\n");
  const first = ingest(store, host, a);
  store.setDocumentDeleted({
    scope: SCOPE,
    maxTier: "open",
    docId: first.docId,
    deleted: true,
    actor: "human",
    entry: "test",
  });
  renameSync(a, join(dir, "files", "b.md"));
  const { result, events } = appendedBy(t, home, () => ingest(store, host, join(dir, "files", "b.md")));
  assert.deepEqual(result, { ...first, status: "moved", removed: true, label: "b.md" });
  assert.deepEqual(
    events.map(([kind]) => kind),
    ["doc.unlocate", "doc.locate"],
  );
  assert.equal(store.state.document({ scope: SCOPE, docId: first.docId, maxTier: "open" })?.deleted, true);
});

// Row "File moves between user scope and a project" (rule 4): the rules look only at the ingest's scope.
test("case: a file moved from the user scope into a project is a new document of the project", (t) => {
  const { dir, home, store, host } = setUp(t);
  const note = writeDoc(dir, "notes/a.md", "# Moving\n");
  const user = ingest(store, host, note);
  const root = join(dir, "files", "proj");
  mkdirSync(root);
  const scope = `project:${store.addProject({ root, actor: "human", entry: "test" }).projectId}`;
  renameSync(note, join(root, "a.md"));
  const { result, events } = appendedBy(t, home, () => ingest(store, host, join(root, "a.md"), { scope }));
  assert.equal(result.status, "added");
  assert.deepEqual(
    events.map(([kind, , path]) => [kind, path]),
    [
      ["doc.put", ""],
      ["doc.locate", "a.md"],
      ["doc.version", ""],
    ],
  );
  assert.deepEqual(currentLocations(store, SCOPE, user.docId), [[DEVICE, "~/notes/a.md"]]);
});

// Row "Copy ingested while the original's disk is unplugged" (rule 4, the original is unknown). The original is
// recorded on a volume whose root is not mounted: a directory there that is not a mount point is not that volume, so
// its location is unknown rather than gone, and the copy does not take the original's identity.
test("case: a copy ingested while the original's volume is absent is a new document", {
  skip:
    process.platform === "win32" &&
    "on Windows a volume is a drive or share root, so a recorded volume that is a plain directory, as built here, does not occur",
}, (t) => {
  const { dir, home, store, host } = setUp(t);
  const original = ingest(store, host, writeDoc(dir, "original.md", "# Unplugged\n"));
  const opened = libraryEvents(t, home).find((e) => e.kind === "doc.locate")?.seq;
  const volume = join(dir, "unplugged");
  mkdirSync(volume);
  const append = (kind: string, payload: Record<string, unknown>) =>
    store.append({
      scope: SCOPE,
      tier: "open",
      stream: "library",
      kind,
      subject: original.docId,
      actor: "human",
      entry: "test",
      payload,
    });
  append("doc.unlocate", { location: { device: DEVICE, path: "~/original.md" }, closes: [opened] });
  append("doc.locate", { location: { device: DEVICE, path: join(volume, "original.md") }, volume });
  rmSync(join(dir, "files", "original.md"));
  const copy = ingest(store, host, writeDoc(dir, "copy.md", "# Unplugged\n"));
  assert.equal(copy.status, "added");
  assert.notEqual(copy.docId, original.docId);
  assert.deepEqual(currentLocations(store, SCOPE, original.docId), [[DEVICE, join(volume, "original.md")]]);
});

// Row "Empty file, or bytes that several documents share, at a new name in a new folder" (rule 4): such bytes say
// little about which file this was, so rule 3 also asks for the same last or second-to-last segment, and here neither
// matches.
test("case: an empty file, or shared bytes, at a new name in a new folder is a new document", (t) => {
  const { dir, store, host } = setUp(t);
  const empty = writeDoc(dir, "a/empty.md", "");
  const blank = ingest(store, host, empty);
  rmSync(empty);
  const other = ingest(store, host, writeDoc(dir, "b/other.md", ""));
  assert.deepEqual([other.status, other.docId === blank.docId], ["added", false]);
  const one = writeDoc(dir, "c/one.md", "# Shared\n");
  const two = writeDoc(dir, "d/two.md", "# Shared\n");
  const shared = [ingest(store, host, one), ingest(store, host, two)].map((r) => r.docId);
  rmSync(one);
  rmSync(two);
  const third = ingest(store, host, writeDoc(dir, "e/three.md", "# Shared\n"));
  assert.deepEqual([third.status, shared.includes(third.docId)], ["added", false]);
});

// Row "Temporary file reused for other content" (rule 2): the path's document takes the new content, as before v1.
test("case: a file reused for other content is a new version of the document at its path", (t) => {
  const { dir, home, store, host } = setUp(t);
  const path = writeDoc(dir, "tmp.md", "# One\n");
  const first = ingest(store, host, path);
  writeFileSync(path, "# Two\n");
  const { result, events } = appendedBy(t, home, () => ingest(store, host, path));
  assert.deepEqual([result.docId, result.status], [first.docId, "updated"]);
  assert.deepEqual(
    events.map(([kind]) => kind),
    ["doc.put", "doc.version"],
  );
});

// Row "A file renamed, then another file saved under its old name" (rules 2 and 4, in either order): the document at
// the old name takes the other file's content as a new version, and the renamed file becomes a new document. This is
// the path reuse section A accepts; ingest --new, deferred, with --doc would be the repair.
for (const renamedFirst of [false, true]) {
  test(`case: a renamed file and another one at its old name, the ${renamedFirst ? "renamed" : "other"} first`, (t) => {
    const { dir, store, host } = setUp(t);
    const old = writeDoc(dir, "a.md", "# Kept\nfirst\n");
    const first = ingest(store, host, old);
    const renamed = join(dir, "files", "b.md");
    renameSync(old, renamed);
    writeFileSync(old, "# Other\nsecond\n");
    const results = (renamedFirst ? [renamed, old] : [old, renamed]).map((path) => ingest(store, host, path));
    const [atOld, atNew] = renamedFirst ? [results[1], results[0]] : [results[0], results[1]];
    assert.deepEqual([atOld?.docId, atOld?.status], [first.docId, "updated"]);
    assert.deepEqual([atNew?.status, atNew?.docId === first.docId], ["added", false]);
    assert.deepEqual(currentLocations(store, SCOPE, first.docId), [[DEVICE, "~/a.md"]]);
  });
}

// When the journal moves between the state read and the write transaction, the decision is made again from a new
// read; after three attempts the ingest gives up with Busy. Another handle appends right after each state read takes
// its journal snapshot (even snapshots; odd ones are taken under the write lock, where an append would wait).
test("an ingest whose journal keeps moving under it gives up with Busy after three attempts", (t) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  const observers = createObservers();
  const store = openStore({ home, yieldCheck: false, observers });
  const other = openStore({ home, yieldCheck: false });
  t.after(() => {
    store.close();
    other.close();
  });
  let snapshots = 0;
  observers.projection.afterSnapshot = () => {
    if (snapshots++ % 2 !== 0) return;
    const put = { docKind: "note", title: "elsewhere" };
    other.append({
      scope: SCOPE,
      tier: "open",
      stream: "library",
      kind: "doc.put",
      subject: newDocId("open"),
      actor: "human",
      entry: "test",
      payload: put,
    });
  };
  const path = writeDoc(dir, "a.md", "# A\n");
  throwsStoreError(() => ingest(store, { homeDir: join(dir, "files") }, path), "Busy", { attempts: 3 });
  assert.equal(snapshots, 6);
});

// A stored path has at most 1024 UTF-8 bytes; ingest refuses a longer location before it writes a blob. macOS caps a
// whole path at 1024 bytes (PATH_MAX), so a file with a longer location exists only on other systems.
test("a location longer than 1024 bytes is refused before anything is written", (t) => {
  const { dir, home, store, host } = setUp(t);
  const rel = [..."abcdef"].map((c) => c.repeat(200)).join("/");
  let path: string;
  try {
    path = writeDoc(dir, `${rel}.md`, "# Long\n");
  } catch (error) {
    t.skip(`this system refuses so long a path (${(error as NodeJS.ErrnoException).code})`);
    return;
  }
  const bytes = Buffer.byteLength(`~/${rel}.md`);
  const error = throwsStoreError(() => ingest(store, host, path), "InvalidEvent", { bytes, limit: 1024 });
  assert.equal(error.message, `the file's location is ${bytes} bytes in UTF-8; the limit is 1024`);
  assertNothingWritten(t, home, "a long location");
});

// The whole extracted text of a version, read as the library eval reads it (readSection without a locator and with a
// budget no text reaches), is the text extraction produced, byte for byte, a leading U+FEFF left in it included: the
// current version by default, an older one when pinned. A document the view cannot see (no such id, another scope, a
// tier above the view), a missing version and a document without one are NoSuchDocument, and so is every version of a
// removed document, until it is restored.
test("a version's whole extracted text reads through readSection, and nothing of a removed document", (t) => {
  const { dir, store, host } = setUp(t);
  // Normalization removes the BOM and turns CRLF into LF: 21 extracted bytes with three-byte characters and an emoji.
  const raw1 = utf8("\ufeff# 标题\r\n中文 😀\r\n");
  const path = writeDoc(dir, "r.md", raw1);
  const v1 = expectedFor(path, raw1);
  assert.equal(v1.extraction.textBytes.byteLength, 21);
  const ingested = store.ingestFile({ scope: SCOPE, tier: "personal", path }, host);
  const q = { scope: SCOPE, docId: ingested.docId, maxTier: "personal" } as const;
  assert.deepEqual(Buffer.from(wholeText(store, q)), Buffer.from(v1.extraction.textBytes));
  assert.equal(wholeText(store, q), "# 标题\n中文 😀\n");
  assert.equal(wholeText(store, { ...q, maxTier: "sensitive" }), "# 标题\n中文 😀\n");
  assert.equal(wholeText(store, { ...q, version: v1.version }), "# 标题\n中文 😀\n");

  for (const query of [
    { ...q, docId: newDocId("personal") }, // The document ID does not exist.
    { ...q, scope: "agent:other" }, // The document belongs to a different scope.
    { ...q, maxTier: "open" as const }, // The document is above the view's tier.
    { ...q, version: "0".repeat(64) }, // The requested version is missing.
  ]) {
    throwsStoreError(() => wholeText(store, query), "NoSuchDocument");
  }
  // A document with only doc.put has no default version to read.
  const putOnly = newDocId("open");
  store.append({
    scope: SCOPE,
    tier: "open",
    stream: "library",
    kind: "doc.put",
    subject: putOnly,
    actor: "human",
    entry: "test",
    payload: { docKind: "note", title: "x" },
  });
  throwsStoreError(() => wholeText(store, { scope: SCOPE, docId: putOnly, maxTier: "open" }), "NoSuchDocument");

  // After an update, an unpinned read returns the new version and a pinned read returns the old one.
  writeFileSync(path, "# 标题\nnew\n");
  const v2 = store.ingestFile({ scope: SCOPE, tier: "personal", path }, host).version;
  assert.equal(wholeText(store, q), "# 标题\nnew\n");
  assert.equal(wholeText(store, { ...q, version: v1.version }), "# 标题\n中文 😀\n");

  // A removed document is read as one that does not exist, by any version, until it is restored.
  const removal = (kind: "doc.delete" | "doc.restore") =>
    store.append({
      scope: SCOPE,
      tier: "personal",
      stream: "library",
      kind,
      subject: ingested.docId,
      actor: "human",
      entry: "test",
      payload: {},
    });
  removal("doc.delete");
  assert.equal(store.state.document(q)?.deleted, true);
  for (const version of [undefined, v1.version, v2]) {
    throwsStoreError(() => wholeText(store, version === undefined ? q : { ...q, version }), "NoSuchDocument");
  }
  removal("doc.restore");
  assert.equal(wholeText(store, { ...q, version: v1.version }), "# 标题\n中文 😀\n");

  // Removing only the first of two BOMs leaves U+FEFF at the start, and reading does not strip it.
  const bom = writeDoc(dir, "bom.txt", utf8("\ufeff\ufeffx"));
  const bomDoc = store.ingestFile({ scope: SCOPE, tier: "open", path: bom }, host);
  assert.equal(wholeText(store, { scope: SCOPE, docId: bomDoc.docId, maxTier: "open" }), "\ufeffx");
});

// readSection's outline and whole text are what extractFile produced, across the Markdown and plain-text fixtures, for
// the current version by default or pinned; pinning an older version returns its old outline after an update.
test("readSection returns the outline and text extractFile produced", (t) => {
  const { dir, store, host } = setUp(t);
  const names = readdirSync(FIXTURES)
    .filter((n) => FIXTURE_EXT.test(n))
    .sort();
  assert.ok(names.length >= 15);
  for (const name of names) {
    const path = join(FIXTURES, name);
    const expected = extract(name, new Uint8Array(readFileSync(path)));
    const { docId: id, version } = store.ingestFile({ scope: SCOPE, tier: "open", path }, host);
    const view = { scopes: [SCOPE], docId: id, outline: true } as const;
    assert.deepEqual(store.readSection({ ...view, maxTier: "open" }).outline, expected.outline, name);
    assert.deepEqual(store.readSection({ ...view, version, maxTier: "sensitive" }).outline, expected.outline, name);
    const text = wholeText(store, { scope: SCOPE, docId: id, maxTier: "open" });
    assert.deepEqual(Buffer.from(text), Buffer.from(expected.textBytes), name);
  }

  const path = writeDoc(dir, "o.md", "# One\n## Two\n");
  const before = expectedFor(path, utf8("# One\n## Two\n"));
  const { docId: id } = store.ingestFile({ scope: SCOPE, tier: "personal", path }, host);
  writeFileSync(path, "# One\n");
  store.ingestFile({ scope: SCOPE, tier: "personal", path }, host);
  const q = { scopes: [SCOPE], docId: id, maxTier: "personal", outline: true } as const;
  assert.deepEqual(store.readSection(q).outline, {
    format: 1,
    bytes: 6,
    sections: [{ level: 1, title: "One", start: 0, end: 6 }],
  });
  assert.deepEqual(store.readSection({ ...q, version: before.version }).outline, before.extraction.outline);
  throwsStoreError(() => store.readSection({ ...q, maxTier: "open" }), "NoSuchDocument");
  throwsStoreError(() => store.readSection({ ...q, version: "f".repeat(64) }), "NoSuchDocument");
});

// Inject crashes with exit code 137. At file.blobs-stored and file.appended, both blobs are durable but no event has committed.
// At file.committed, both events and their references survive. Reopen without leftover locks and verify SQLite integrity and all present bodies' blobs.
// Retry adds the document only after a pre-commit crash. Either way there is exactly one completed ingest and its version is current.
for (const point of ["file.blobs-stored", "file.appended", "file.committed"] as const) {
  test(`an ingest killed at ${point} leaves nothing or the whole ingest, and ingesting again succeeds`, (t) => {
    const dir = tempDir(t);
    const home = newStore(dir);
    const raw = utf8("# Crash\nbody\n");
    const path = writeDoc(dir, "crash.md", raw);
    const e = expectedFor(path, raw);
    const hashes = requiresOfHashes(e.textHash, e.outlineHash);
    const input: IngestFileInput = { scope: SCOPE, tier: "open", path };
    const host = { homeDir: join(dir, "files") };
    const args = [join(fixtures, "ingest-op.ts"), home, JSON.stringify(input), JSON.stringify(host)];
    const child = spawnSync(process.execPath, args, {
      env: { ...process.env, [CRASH_ENV]: point },
      timeout: 20_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
    });
    assert.equal(child.status, CRASH_EXIT_CODE, `${point}: ${child.stdout} ${child.stderr}`);
    const committed = point === "file.committed";
    assert.deepEqual(
      libraryEvents(t, home).map((x) => x.kind),
      committed ? ["doc.put", "doc.locate", "doc.version"] : [],
    );
    assert.deepEqual(listBlobs(join(home, "truth", "blobs")), hashes);
    assertJournalSound(t, home);

    const store = openStore({ home, yieldCheck: false });
    t.after(() => store.close());
    assert.deepEqual(store.blobs.unreferenced(), committed ? [] : hashes);
    const again = store.ingestFile(input, host);
    assert.deepEqual(again, {
      docId: again.docId,
      version: e.version,
      status: committed ? "unchanged" : "added",
      removed: false,
      label: "crash.md",
    });
    const events = libraryEvents(t, home);
    assert.deepEqual(
      events.map((x) => [x.kind, x.subject]),
      ["doc.put", "doc.locate", "doc.version"].map((kind) => [kind, again.docId]),
    );
    assert.deepEqual(store.blobs.unreferenced(), []);
    assert.equal(
      store.state.document({ scope: SCOPE, docId: again.docId, maxTier: "open" })?.currentVersion,
      e.version,
    );
    assertJournalSound(t, home);
  });
}
