// Test deterministic UTF-8 chunk boundaries and heading paths with hand-calculated cases, the repository's own guides, and seeded synthetic documents.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  CHUNK_MAX_BYTES,
  CHUNKER_REV,
  type Chunk,
  chunkDocument,
  clipTitle,
  firstDocumentChunk,
  HEADING_TITLE_MAX_BYTES,
  headingPath,
} from "../../packages/core/src/chunk.ts";
import { StoreError } from "../../packages/core/src/errors.ts";
import type { Extraction, Outline, OutlineSection } from "../../packages/core/src/extract.ts";
import { extractFile, extractorFor } from "../../packages/core/src/extractors.ts";

// Test helpers

const encoder = new TextEncoder();
// Use a strict decoder to prove that each chunk is independently decodable.
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const utf8 = (s: string): Uint8Array => encoder.encode(s);

/** Extracts raw as ingestFile does for a file named path (Markdown and plain text, so no host). */
const extract = (path: string, raw: Uint8Array): Extraction => extractFile(extractorFor(path), path, raw);

/** Match StoreError with code InvalidEvent for assert.throws. */
function invalid(error: unknown): boolean {
  assert.ok(error instanceof StoreError, `expected StoreError(InvalidEvent), got ${String(error)}`);
  assert.equal(error.code, "InvalidEvent");
  return true;
}

/** Construct a section by hand. */
const sec = (level: number, title: string, start: number, end: number): OutlineSection => ({
  level,
  title,
  start,
  end,
});

/** Build an outline, defaulting bytes to the text's byte length. */
function outlineOf(text: Uint8Array, sections: OutlineSection[], bytes = text.byteLength): Outline {
  return { format: 1, bytes, sections };
}

/** A character boundary is the end of the text or a byte that is not a UTF-8 continuation byte. */
function boundary(text: Uint8Array, offset: number): boolean {
  if (offset === text.byteLength) return true;
  const byte = text[offset];
  return byte !== undefined && (byte & 0xc0) !== 0x80;
}

/** Chunking treats only space (0x20), tab (0x09), and newline (0x0A) as whitespace. */
const blankByte = (byte: number | undefined): boolean => byte === 0x20 || byte === 0x09 || byte === 0x0a;

function allBlank(text: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i++) if (!blankByte(text[i])) return false;
  return true;
}

/** Format a chunk as a compact {ordinal,start,end,section} literal for hand-calculated expectations. */
const ck = (ordinal: number, start: number, end: number, section: number): Chunk => ({ ordinal, start, end, section });

test("first-chunk lookup uses the same boundaries, skips blank chunks, and still validates the whole text", () => {
  const prefix = " ".repeat(4000);
  const body = "甲".repeat(2000);
  const text = utf8(`${prefix}${body}\n\nMore text.\n`);
  const start = prefix.length;
  const outline = outlineOf(text, [sec(1, "First", start, text.length), sec(2, "Nested", start, text.length)]);
  assert.deepEqual(firstDocumentChunk(text, outline), ck(0, start, start + 1998, 1));
  assert.deepEqual(firstDocumentChunk(text, outline), chunkDocument(text, outline)[0]);
  const blank = utf8(prefix);
  assert.equal(firstDocumentChunk(blank, outlineOf(blank, [])), undefined);
  text[text.length - 1] = 0xff;
  assert.throws(() => firstDocumentChunk(text, outline), invalid);
});

/** Decode a chunk so the hand-written cases can verify the actual characters at its bounds. */
const textOf = (text: Uint8Array, c: Chunk): string => strictDecoder.decode(text.subarray(c.start, c.end));

/** Binary-search nondecreasing starts for the first index strictly after pos, or return starts.length. */
function firstStartAfter(starts: readonly number[], pos: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((starts[mid] ?? 0) <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Independently derive the section for a chunk beginning at c. A hard boundary is a section start or byte zero.
 * With nondecreasing starts, the last section starting at or before c identifies the nearest boundary and resolves ties by largest index.
 * If no section starts by c, the chunk is in the preamble and its section is -1.
 */
function expectedSection(starts: readonly number[], c: number): number {
  return firstStartAfter(starts, c) - 1;
}

/**
 * Each markdown@1 section starts at its own nonblank heading line, so at least one chunk survives whitespace removal.
 * Do not apply this assertion to loose outlines or text@1.
 */
function everySectionHasAChunk(name: string, outline: Outline, chunks: readonly Chunk[]): void {
  const seen = new Set(chunks.map((c) => c.section));
  for (let i = 0; i < outline.sections.length; i++) assert.ok(seen.has(i), `${name}: section ${i} has no chunk`);
}

/** Track coverage so a weakened generator cannot silently stop exercising chunking rules. */
type Coverage = {
  documents: number;
  chunks: number;
  /** Count documents with gaps before, between, or after chunks, where whitespace-only chunks were discarded. */
  withDroppedBlank: number;
  /** Count chunk ends inside a line and away from section boundaries; only byte-based line splitting can produce these. */
  byteCuts: number;
  /** Count splits that backed up to a character boundary, grouped by the following character's UTF-8 width (2, 3, or 4). */
  backedOff: Record<2 | 3 | 4, number>;
  /** Count chunks with and without an assigned section. */
  beforeFirstHeading: number;
  inSection: number;
};

function newCoverage(): Coverage {
  return {
    documents: 0,
    chunks: 0,
    withDroppedBlank: 0,
    byteCuts: 0,
    backedOff: { 2: 0, 3: 0, 4: 0 },
    beforeFirstHeading: 0,
    inSection: 0,
  };
}

/** Return the UTF-8 character width implied by its first byte. */
function charLength(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xf0) return 4;
  if (lead >= 0xe0) return 3;
  return 2;
}

/**
 * Chunk a document twice and check deterministic output. Assertion messages include the document name.
 *
 * Ordinals are contiguous, chunks are sorted and disjoint, and each nonempty range is in bounds and below or at the byte cap.
 * No chunk crosses a section start. Both endpoints are character boundaries, and strict decoding succeeds.
 * Every chunk contains non-whitespace, every uncovered byte is whitespace, and expectedSection independently checks the section.
 */
function checkProperties(name: string, text: Uint8Array, outline: Outline, coverage: Coverage): Chunk[] {
  const chunks = chunkDocument(text, outline);
  assert.deepEqual(chunkDocument(text, outline), chunks, `${name}: two runs differ`);
  const starts = outline.sections.map((s) => s.start);
  const sectionStarts = new Set(starts);
  const bytes = text.byteLength;
  let cursor = 0;
  let dropped = false;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i] as Chunk;
    const where = `${name}: chunk ${i} [${c.start}, ${c.end})`;
    assert.deepEqual(Object.keys(c).sort(), ["end", "ordinal", "section", "start"], where);
    assert.equal(c.ordinal, i, where);
    assert.ok(Number.isSafeInteger(c.start) && Number.isSafeInteger(c.end), where);
    assert.ok(c.start >= cursor, `${where} overlaps or is out of order (previous end ${cursor})`);
    assert.ok(c.start < c.end && c.end <= bytes, `${where} is empty or past the end (${bytes} bytes)`);
    assert.ok(c.end - c.start <= CHUNK_MAX_BYTES, `${where} is ${c.end - c.start} bytes`);
    // A chunk cannot cross a hard boundary, so no section starts strictly between its endpoints.
    const next = starts[firstStartAfter(starts, c.start)];
    assert.ok(next === undefined || next >= c.end, `${where} crosses the heading at ${next}`);
    assert.ok(boundary(text, c.start) && boundary(text, c.end), `${where} is not on character boundaries`);
    assert.doesNotThrow(() => strictDecoder.decode(text.subarray(c.start, c.end)), where);
    assert.ok(!allBlank(text, c.start, c.end), `${where} holds only blanks`);
    assert.equal(c.section, expectedSection(starts, c.start), `${where}: section`);
    // Only whitespace may appear in the gap between consecutive chunks.
    assert.ok(allBlank(text, cursor, c.start), `${name}: bytes [${cursor}, ${c.start}) are outside every chunk`);
    if (c.start > cursor) dropped = true;
    cursor = c.end;

    coverage.chunks++;
    if (c.section === -1) coverage.beforeFirstHeading++;
    else coverage.inSection++;
    if (c.end < bytes && text[c.end - 1] !== 0x0a && !sectionStarts.has(c.end)) {
      coverage.byteCuts++;
      // If adding the following multibyte character would exceed the cap, an early in-line cut backed off to a character boundary.
      // This also holds if the chunk contains pieces packed before the segment being split.
      const lead = text[c.end] ?? 0;
      const length = charLength(lead);
      if (length > 1 && c.end - c.start < CHUNK_MAX_BYTES && c.end - c.start + length > CHUNK_MAX_BYTES) {
        coverage.backedOff[length as 2 | 3 | 4]++;
      }
    }
  }
  assert.ok(allBlank(text, cursor, bytes), `${name}: bytes [${cursor}, ${bytes}) are outside every chunk`);
  if (cursor < bytes) dropped = true;
  if (dropped) coverage.withDroppedBlank++;
  coverage.documents++;
  return chunks;
}

// Seeded document generation

/** Mulberry32 yields values in [0, 1) from 32-bit state. A fixed seed makes its sequence repeatable. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Random = () => number;
const int = (r: Random, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T>(r: Random, items: readonly T[]): T => items[Math.floor(r() * items.length)] as T;

const ASCII_WORDS = [
  "agent",
  "store",
  "journal",
  "blob",
  "index",
  "chunk",
  "sync",
  "outline",
  "x",
  "API",
  "v0.5",
  "a#b",
];
// Cover two-byte Latin characters, three-byte CJK characters, and four-byte emoji and Extension B ideographs.
// Include emoji sequences and combining characters, such as e followed by U+0301.
const CJK = [..."同步协议怎么防重放索引检索大纲标题正文切块记忆日志哈希"];
const KANA = [..."ひらがなカタカナ"];
const HANGUL = [..."한국어문서"];
const FOUR_BYTE = ["😀", "🎉", "🚀", "👍🏽", "🧪", "𠀀", "𩸽"];
const TWO_BYTE = [..."éüñßøЖ"];

/** Generate a word from ASCII, CJK, kana, Hangul, emoji, two-byte characters, or combining sequences. */
function word(r: Random): string {
  const kind = int(r, 0, 9);
  if (kind <= 3) return pick(r, ASCII_WORDS);
  if (kind <= 5) return Array.from({ length: int(r, 1, 6) }, () => pick(r, CJK)).join("");
  if (kind === 6) return Array.from({ length: int(r, 1, 4) }, () => pick(r, r() < 0.5 ? KANA : HANGUL)).join("");
  if (kind === 7) return pick(r, FOUR_BYTE);
  if (kind === 8) return Array.from({ length: int(r, 1, 5) }, () => pick(r, TWO_BYTE)).join("");
  return "e\u0301";
}

/** Generate a line without a newline, slightly overshooting target bytes. */
function lineOf(r: Random, target: number): string {
  let s = "";
  while (Buffer.byteLength(s) < target) s += (s === "" ? "" : r() < 0.7 ? " " : "") + word(r);
  return s;
}

/**
 * Generate an unbroken run of multibyte characters near target bytes to exercise splits inside UTF-8 sequences.
 * Mix ASCII into the two- and four-byte alphabets because 2,000 is divisible by both widths.
 * Three-byte characters need no mixing: a 2,000-byte cut already falls inside a character.
 */
function denseLine(r: Random, target: number): string {
  const alphabet = pick(r, [CJK, [...FOUR_BYTE, "a"], [...TWO_BYTE, "a"], [...CJK, ...FOUR_BYTE, ...TWO_BYTE, "a"]]);
  let s = "";
  while (Buffer.byteLength(s) < target) s += pick(r, alphabet);
  return s;
}

/**
 * Generate Markdown with headings and near-misses, paragraphs, long lines and paragraphs, runs of blank lines,
 * leading and whitespace-only content, hashes inside fences, and paragraphs near the chunk cap.
 * Each document stays near or below 20 KB: a target of at most 14,000 bytes plus one element of about 6,000 bytes.
 */
function randomDocument(r: Random): string {
  const target = int(r, 0, 14_000);
  const parts: string[] = [];
  let size = 0;
  if (r() < 0.4) parts.push(`# ${lineOf(r, 10)}\n`);
  while (size < target) {
    const kind = int(r, 0, 13);
    let part: string;
    if (kind <= 1) {
      const level = r() < 0.9 ? int(r, 1, 6) : 7;
      part = `${r() < 0.05 ? " " : ""}${"#".repeat(level)}${r() < 0.05 ? "" : " "}${lineOf(r, int(r, 0, 40))}\n`;
    } else if (kind <= 4) {
      const lines = Array.from({ length: int(r, 1, 6) }, () => lineOf(r, int(r, 5, 200)));
      part = `${lines.join("\n")}\n\n`;
    } else if (kind === 5) {
      part = `${lineOf(r, int(r, 2001, 6000))}\n${r() < 0.5 ? "\n" : ""}`;
    } else if (kind === 6) {
      part = `${denseLine(r, int(r, 1990, 6000))}\n`;
    } else if (kind === 7) {
      let block = "";
      const length = int(r, 2001, 5000);
      while (Buffer.byteLength(block) < length) block += `${lineOf(r, int(r, 1, 300))}\n`;
      part = `${block}\n`;
    } else if (kind === 8) {
      part = "\n".repeat(int(r, 1, 5));
    } else if (kind === 9) {
      part = `${pick(r, ["  ", "\t", "    ", " \t "])}${lineOf(r, int(r, 1, 60))}\n${r() < 0.5 ? "  \t \n" : ""}`;
    } else if (kind === 10) {
      // A whitespace-only run can exceed the cap and split into multiple blank pieces.
      part = `${Array.from({ length: int(r, 200, 4500) }, () => (r() < 0.8 ? " " : "\t")).join("")}\n\n`;
    } else if (kind === 11) {
      part = `${pick(r, ["```", "~~~~"])}\n# not a heading\n${lineOf(r, 30)}\n${r() < 0.8 ? "```\n~~~~\n" : ""}`;
    } else if (kind === 12) {
      // Use paragraphs near the cap whose combined size may miss the cutoff by just a byte or two.
      part = `${"y".repeat(int(r, 995, 1002))}\n\n`;
    } else {
      part = `${lineOf(r, int(r, 1, 80))}\n`;
    }
    parts.push(part);
    size += Buffer.byteLength(part);
  }
  return parts.join("");
}

/** A long specification-like Markdown document (about 60-80 KB, 40 or more sections). Deterministic for a given generator. */
function largeDocument(r: Random): string {
  const parts: string[] = [`# ${lineOf(r, 20)}\n\n${lineOf(r, 300)}\n\n`];
  for (let chapter = 1; chapter <= 12; chapter++) {
    parts.push(`## ${chapter}. ${lineOf(r, int(r, 6, 30))}\n\n`);
    for (let section = 1; section <= int(r, 2, 4); section++) {
      parts.push(`### ${chapter}.${section} ${lineOf(r, int(r, 6, 30))}\n\n`);
      for (let p = int(r, 2, 5); p > 0; p--) parts.push(`${lineOf(r, int(r, 200, 1200))}\n\n`);
      if (r() < 0.4) {
        const rows = Array.from({ length: int(r, 3, 12) }, () => `| ${word(r)} | ${lineOf(r, int(r, 10, 80))} |`);
        parts.push(`| a | b |\n| --- | --- |\n${rows.join("\n")}\n\n`);
      }
      if (r() < 0.3) parts.push(`\`\`\`\n# not a heading\n${lineOf(r, int(r, 50, 400))}\n\`\`\`\n\n`);
      if (r() < 0.2) parts.push(`#### ${lineOf(r, 12)}\n\n${lineOf(r, int(r, 2001, 4000))}\n\n`);
    }
  }
  return parts.join("");
}

/**
 * Build a valid but loose outline with sorted starts at arbitrary character boundaries, even within lines or newline runs.
 * Starts can tie or fall at EOF, and sections can be empty. This tests that chunking does not assume markdown@1 heading alignment.
 */
function looseOutline(r: Random, text: Uint8Array): Outline {
  const bytes = text.byteLength;
  const toBoundary = (p: number): number => {
    let q = p;
    while (!boundary(text, q)) q++;
    return q;
  };
  const starts: number[] = [];
  const count = int(r, 0, 12);
  for (let i = 0; i < count; i++) starts.push(r() < 0.1 ? bytes : toBoundary(int(r, 0, bytes)));
  starts.sort((a, b) => a - b);
  const sections: OutlineSection[] = [];
  for (const start of starts) {
    const s = sections.length > 0 && r() < 0.25 ? (sections.at(-1) as OutlineSection).start : start;
    sections.push(sec(int(r, 1, 6), lineOf(r, int(r, 0, 12)), s, toBoundary(int(r, s, bytes))));
  }
  sections.sort((a, b) => a.start - b.start);
  return outlineOf(text, sections);
}

// Chunking tests

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "outline");
const FIXTURE_EXT = /\.(md|markdown|txt)$/i;
/** The repository's own guides, read only: real Markdown that both the private and the public tree hold. */
const ROOT = join(import.meta.dirname, "..", "..");
const GUIDES = [
  "README.md",
  "README.zh-CN.md",
  ...["README", "architecture", "roadmap"].flatMap((name) => [`docs/${name}.md`, `docs/${name}.zh-CN.md`]),
  ...readdirSync(join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .flatMap((name) => [`packages/${name}/README.md`, `packages/${name}/README.zh-CN.md`]),
];

// Verify deterministic, sorted, disjoint, bounded chunks that respect hard and UTF-8 boundaries, omit only whitespace,
// and have contiguous ordinals and correct sections.
// Check the outline fixtures, the repository's guides, a generated large document, and generated documents.
// Also run 200 seeded documents through markdown@1 and text@1, then reuse them with loose outlines.
test("chunks are disjoint, ordered, bounded, cut on character boundaries and cover all text", () => {
  // Pin the revision and byte limit so a rule or limit change prompts a revision bump.
  assert.equal(CHUNKER_REV, "c2");
  assert.equal(CHUNK_MAX_BYTES, 2000);

  const fixtureCoverage = newCoverage();
  const fixtures = readdirSync(FIXTURES)
    .filter((n) => FIXTURE_EXT.test(n))
    .sort();
  assert.ok(fixtures.length >= 15, `the fixture corpus has only ${fixtures.length} files`);
  for (const name of fixtures) {
    const e = extract(name, new Uint8Array(readFileSync(join(FIXTURES, name))));
    checkProperties(name, e.textBytes, e.outline, fixtureCoverage);
  }

  // Every guide uses markdown@1, so each section must produce a chunk.
  assert.ok(GUIDES.length >= 20, `only ${GUIDES.length} guides`);
  for (const name of GUIDES) {
    const coverage = newCoverage();
    const e = extract(name, new Uint8Array(readFileSync(join(ROOT, name))));
    assert.equal(e.extractor, "markdown@1", name);
    const chunks = checkProperties(name, e.textBytes, e.outline, coverage);
    everySectionHasAChunk(name, e.outline, chunks);
    assert.ok(chunks.length > 0 && coverage.inSection > 0, `${name} has no chunk under a heading`);
  }

  // A large, structured Markdown document like a long specification: many nested sections, CJK and ASCII prose,
  // tables, code fences and over-long blocks, so the chunker is checked on more than 50 KB and dozens of sections.
  {
    const name = "generated/large.md";
    const coverage = newCoverage();
    const e = extract(name, utf8(largeDocument(mulberry32(0x1a59_e0d0))));
    assert.ok(e.textBytes.byteLength > 50_000 && e.outline.sections.length > 20, `${name} is not a large document`);
    assert.equal(e.extractor, "markdown@1", name);
    const chunks = checkProperties(name, e.textBytes, e.outline, coverage);
    everySectionHasAChunk(name, e.outline, chunks);
    assert.ok(coverage.inSection > 0, name);
  }

  const random = mulberry32(0x5eed_c1c1);
  const byExtractor: Record<"markdown@1" | "text@1", Coverage> = {
    "markdown@1": newCoverage(),
    "text@1": newCoverage(),
  };
  const loose = newCoverage();
  for (let n = 0; n < 200; n++) {
    let doc = randomDocument(random);
    // Feed some CRLF documents through extraction to verify chunking always receives LF.
    if (random() < 0.15) doc = doc.replaceAll("\n", "\r\n");
    const raw = utf8(doc);
    assert.ok(raw.byteLength <= 20_480, `random document ${n} is ${raw.byteLength} bytes`);
    for (const extractor of ["markdown@1", "text@1"] as const) {
      const e = extract(extractor === "markdown@1" ? `r${n}.md` : `r${n}.txt`, raw);
      assert.equal(e.extractor, extractor);
      const chunks = checkProperties(`random ${n} (${extractor})`, e.textBytes, e.outline, byExtractor[extractor]);
      everySectionHasAChunk(`random ${n} (${extractor})`, e.outline, chunks);
    }
    const text = extract(`r${n}.txt`, raw).textBytes;
    checkProperties(`random ${n} (loose outline)`, text, looseOutline(random, text), loose);
  }

  // Require nonzero coverage of every generated case without pinning the counts.
  for (const [what, c] of [
    ["markdown@1", byExtractor["markdown@1"]],
    ["text@1", byExtractor["text@1"]],
    ["loose", loose],
  ] as const) {
    assert.equal(c.documents, 200, what);
    assert.ok(c.withDroppedBlank > 0, `${what}: no document dropped a blank chunk`);
    assert.ok(c.byteCuts > 0, `${what}: no line was cut by bytes`);
    for (const length of [2, 3, 4] as const) {
      assert.ok(c.backedOff[length] > 0, `${what}: no cut backed off before a ${length}-byte character`);
    }
    assert.ok(c.beforeFirstHeading > 0, `${what}: no chunk before the first heading`);
  }
  assert.ok(byExtractor["markdown@1"].inSection > 0 && loose.inSection > 0);
  assert.equal(byExtractor["text@1"].inSection, 0, "text@1 has no sections");
});

// Small documents isolate hard boundaries from size limits: handle preambles, text@1, tied or empty sections, and heading ancestry.
// A heading ancestor must have a lower level and extend beyond the child's start. Offsets are calculated by hand.
test("a chunk never crosses a heading and carries its heading path", () => {
  // Nested headings start at 5, 12, 20, and 29. The preamble [0,5) has section -1.
  // D skips C and B because their levels are not lower; A qualifies because its level is 1 and its end at 37 is after 29.
  {
    const text = utf8("pre\n\n# A\na1\n## B\nb1\n### C\nc1\n## D\nd1\n");
    const { outline } = extract("nested.md", text);
    assert.deepEqual(outline.sections, [
      sec(1, "A", 5, 37),
      sec(2, "B", 12, 29),
      sec(3, "C", 20, 29),
      sec(2, "D", 29, 37),
    ]);
    const chunks = chunkDocument(text, outline);
    assert.deepEqual(chunks, [ck(0, 0, 5, -1), ck(1, 5, 12, 0), ck(2, 12, 20, 1), ck(3, 20, 29, 2), ck(4, 29, 37, 3)]);
    assert.deepEqual(
      chunks.map((c) => headingPath(outline, c.section)),
      [[], ["A"], ["A", "B"], ["A", "B", "C"], ["A", "D"]],
    );
    assert.deepEqual(
      chunks.map((c) => textOf(text, c)),
      ["pre\n\n", "# A\na1\n", "## B\nb1\n", "### C\nc1\n", "## D\nd1\n"],
    );
  }

  // A heading at byte zero leaves no preamble. Preserve the CJK and emoji titles in the path; headings span [0,9) and [16,31).
  {
    const text = utf8("# 总览\n正文\n## 细节 😀\n内容\n");
    const { outline } = extract("cjk.md", text);
    assert.deepEqual(outline.sections, [sec(1, "总览", 0, 38), sec(2, "细节 😀", 16, 38)]);
    const chunks = chunkDocument(text, outline);
    assert.deepEqual(chunks, [ck(0, 0, 16, 0), ck(1, 16, 38, 1)]);
    assert.deepEqual(headingPath(outline, 1), ["总览", "细节 😀"]);
  }

  // text@1 has no sections, so hash-prefixed lines do not split the document. Its section is -1 and its heading path is empty.
  {
    const text = utf8("# A\n\nbody\n## B\nmore\n");
    const { extractor, outline } = extract("plain.txt", text);
    assert.equal(extractor, "text@1");
    assert.deepEqual(outline.sections, []);
    assert.deepEqual(chunkDocument(text, outline), [ck(0, 0, 20, -1)]);
    assert.deepEqual(headingPath(outline, -1), []);
    assert.throws(() => headingPath(outline, 0), invalid);
  }

  // Tied starts are valid in a hand-built outline. The empty range [5,5) disappears, and [5,14) uses the larger section index, 1.
  {
    const text = utf8("lead\n# T\nbody\n");
    const outline = outlineOf(text, [sec(1, "one", 5, 14), sec(2, "two", 5, 14)]);
    assert.deepEqual(chunkDocument(text, outline), [ck(0, 0, 5, -1), ck(1, 5, 14, 1)]);
    assert.deepEqual(headingPath(outline, 1), ["one", "two"]);
    assert.deepEqual(headingPath(outline, 0), ["one"]);
  }

  // Tied starts at zero give the whole document section 1; the section at EOF is empty.
  // The EOF heading z has no ancestors: x and y end exactly at z's start, not after it.
  {
    const text = utf8("lead\n# T\nbody\n");
    const outline = outlineOf(text, [sec(1, "x", 0, 14), sec(2, "y", 0, 14), sec(3, "z", 14, 14)]);
    assert.deepEqual(chunkDocument(text, outline), [ck(0, 0, 14, 1)]);
    assert.deepEqual(headingPath(outline, 2), ["z"]);
    assert.deepEqual(headingPath(outline, 1), ["x", "y"]);
  }

  // A lower-level heading is not an ancestor if it ended before or at the child's start. Here x ends at 2, where y begins.
  {
    const text = utf8("x\ny\nz\n");
    const closed = outlineOf(text, [sec(1, "S0", 0, 2), sec(2, "S1", 2, 6)]);
    assert.deepEqual(chunkDocument(text, closed), [ck(0, 0, 2, 0), ck(1, 2, 6, 1)]);
    assert.deepEqual(headingPath(closed, 1), ["S1"]);
    const open = outlineOf(text, [sec(1, "S0", 0, 6), sec(2, "S1", 2, 6)]);
    assert.deepEqual(headingPath(open, 1), ["S0", "S1"]);
  }

  // headingPath returns an empty path for -1 and reports InvalidEvent for every other index outside the valid integer range.
  {
    const text = utf8("# A\n## B\n");
    const { outline } = extract("two.md", text);
    assert.equal(outline.sections.length, 2);
    assert.deepEqual(headingPath(outline, -1), []);
    assert.deepEqual(headingPath(outline, 1), ["A", "B"]);
    for (const bad of [2, 3, -2, 0.5, Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number]) {
      assert.throws(() => headingPath(outline, bad), invalid, String(bad));
    }
  }

  // Cap each title at the last complete UTF-8 character within 200 bytes: 66 three-byte characters, 50 four-byte characters, or 200 ASCII bytes.
  // An exact fit is unchanged. The cap prevents a long ancestor title from being copied into every descendant chunk.
  {
    assert.equal(HEADING_TITLE_MAX_BYTES, 200);
    const text = utf8(
      `# ${"标".repeat(100)}\n## ${"😀".repeat(60)}\n### ${"a".repeat(200)}\n#### ${"b".repeat(201)}\n`,
    );
    const { outline } = extract("long.md", text);
    assert.equal(outline.sections.length, 4);
    assert.deepEqual(headingPath(outline, 3), ["标".repeat(66), "😀".repeat(50), "a".repeat(200), "b".repeat(200)]);
    assert.equal(clipTitle("短标题"), "短标题");
    assert.equal(clipTitle(""), "");
  }
});

// Use text@1 to isolate packing within one hard segment. Paragraph breaks follow runs of two or more newlines.
// Oversized paragraphs split into lines; oversized lines split at the last UTF-8 boundary within the cap.
// Pack pieces in order without forcing a fresh chunk at each line, and assign ordinals after dropping whitespace-only chunks.
test("an over-long block is cut by lines and an over-long line by bytes", () => {
  const plain = (s: string): { text: Uint8Array; chunks: Chunk[] } => {
    const text = utf8(s);
    return { text, chunks: chunkDocument(text, outlineOf(text, [])) };
  };

  // The paragraphs occupy [0,1000) and [1000,2000): together they fit exactly.
  assert.deepEqual(plain(`${"a".repeat(998)}\n\n${"b".repeat(999)}\n`).chunks, [ck(0, 0, 2000, -1)]);
  // One extra byte starts a new chunk: adding [1000,2001) would make the first chunk 2,001 bytes.
  assert.deepEqual(plain(`${"a".repeat(998)}\n\n${"b".repeat(1000)}\n`).chunks, [
    ck(0, 0, 1000, -1),
    ck(1, 1000, 2001, -1),
  ]);
  // The newline run in "a\n\n\n\nb" has one boundary, yielding [0,5) and [5,6), which fit in one chunk.
  assert.deepEqual(plain("a\n\n\n\nb").chunks, [ck(0, 0, 6, -1)]);
  // A single resulting chunk cannot reveal exactly where the paragraph was split. Use [0,1000), [1000,2001), and [2001,2003) instead.
  // The second paragraph's entire newline run belongs to it, so the 1,001-byte piece cannot fit after the first.
  // Splitting midway through that run would let the second paragraph's prefix fit and change the result.
  assert.deepEqual(plain(`${"a".repeat(998)}\n\n${"b".repeat(997)}\n\n\n\nc\n`).chunks, [
    ck(0, 0, 1000, -1),
    ck(1, 1000, 2003, -1),
  ]);
  // A single newline does not separate paragraphs. [1500,2500) moves as a unit because it cannot fit after [0,1500).
  // Packing by line would wrongly keep [1500,1800) in the first chunk.
  assert.deepEqual(plain(`${"a".repeat(1498)}\n\n${"b".repeat(299)}\n${"c".repeat(699)}\n`).chunks, [
    ck(0, 0, 1500, -1),
    ck(1, 1500, 2500, -1),
  ]);

  // The oversized paragraph [0,3251) splits into lines. The first two fill [0,1200) and [1200,3150) separately.
  // The remaining line and blank line fit with the next paragraph, yielding [3150,4052).
  {
    const { text, chunks } = plain(
      `${"p".repeat(1199)}\n${"q".repeat(1949)}\n${"r".repeat(99)}\n\n${"s".repeat(800)}\n`,
    );
    assert.equal(text.byteLength, 4052);
    assert.deepEqual(chunks, [ck(0, 0, 1200, -1), ck(1, 1200, 3150, -1), ck(2, 3150, 4052, -1)]);
    assert.equal(textOf(text, chunks[2] as Chunk), `${"r".repeat(99)}\n\n${"s".repeat(800)}\n`);
  }
  // The first line of the oversized paragraph fits with the preceding paragraph, producing [0,600).
  // The next line includes its newline and fits exactly in [600,2600); the final line starts [2600,2610).
  assert.deepEqual(plain(`${"i".repeat(98)}\n\n${"p".repeat(499)}\n${"q".repeat(1999)}\n${"r".repeat(9)}\n`).chunks, [
    ck(0, 0, 600, -1),
    ck(1, 600, 2600, -1),
    ck(2, 2600, 2610, -1),
  ]);

  // The first 2,000-byte cut hits a three-byte character starting at 1999, so back up to 1999.
  // The second cut hits a four-byte character starting at 3997, so back up two bytes to 3997.
  // The remaining [3997,4502) fits on its own. No two pieces fit together.
  {
    const { text, chunks } = plain(`${"a".repeat(1999)}中${"b".repeat(1995)}😀${"c".repeat(500)}\n`);
    assert.equal(text.byteLength, 4502);
    assert.deepEqual(chunks, [ck(0, 0, 1999, -1), ck(1, 1999, 3997, -1), ck(2, 3997, 4502, -1)]);
    assert.ok(textOf(text, chunks[1] as Chunk).startsWith("中"));
    assert.ok(textOf(text, chunks[2] as Chunk).startsWith("😀"));
  }
  // The same rule applies to a two-byte character: the cut at 2000 backs up to the start of é at 1999.
  assert.deepEqual(plain(`${"a".repeat(1999)}é${"a".repeat(10)}`).chunks, [ck(0, 0, 1999, -1), ck(1, 1999, 2011, -1)]);
  // No backtracking is needed when the cut lands on a boundary. The first line splits into [0,2000) and [2000,2501).
  // Its final piece packs with the following line [2501,2602).
  assert.deepEqual(plain(`${"z".repeat(2500)}\n${"w".repeat(100)}\n`).chunks, [
    ck(0, 0, 2000, -1),
    ck(1, 2000, 2602, -1),
  ]);

  // The three paragraphs [0,2000), [2000,3502), and [3502,4503) cannot share a chunk.
  // Discard the middle, whitespace-only chunk and number the survivors 0 and 1.
  assert.deepEqual(plain(`${"a".repeat(1998)}\n\n${" \t".repeat(750)}\n\n${"b".repeat(1000)}\n`).chunks, [
    ck(0, 0, 2000, -1),
    ck(1, 3502, 4503, -1),
  ]);
  // The long blank line yields [0,2000), [2000,4000), and [4000,4501). Drop the first two.
  // The last fits with "x\n" at [4501,4503), so it survives with ordinal 0.
  assert.deepEqual(plain(`${" ".repeat(4500)}\nx\n`).chunks, [ck(0, 4000, 4503, -1)]);
  // Empty or whitespace-only text yields no chunks. U+3000 is not chunking whitespace and survives.
  assert.deepEqual(plain("").chunks, []);
  assert.deepEqual(plain("  \n\n\t\n \t").chunks, []);
  assert.deepEqual(plain("\u3000\n").chunks, [ck(0, 0, 4, -1)]);
  // Drop chunks from an entire whitespace-only hard segment too, here [4,10) after "abc\n".
  {
    const text = utf8("abc\n   \n\t\n");
    assert.deepEqual(chunkDocument(text, outlineOf(text, [sec(1, "w", 4, 10)])), [ck(0, 0, 4, -1)]);
  }

  // Reject bad text or mismatched outlines with InvalidEvent and produce no chunks.
  // Invalid UTF-8 cases include bad bytes, truncation, surrogate encodings, and overlong encodings.
  for (const raw of [[0xff], [0xe4, 0xb8], [0xed, 0xa0, 0x80], [0xc0, 0x80], [0x61, 0x80]]) {
    const text = new Uint8Array(raw);
    assert.throws(() => chunkDocument(text, outlineOf(text, [])), invalid, JSON.stringify(raw));
  }
  // Reject outline byte counts one above or below the real byte length.
  {
    const text = utf8("abc");
    assert.throws(() => chunkDocument(text, outlineOf(text, [], 4)), invalid);
    assert.throws(() => chunkDocument(text, outlineOf(text, [], 2)), invalid);
  }
  // A three-byte character at [0,3) cannot have a section boundary at 1 or 2.
  {
    const text = utf8("中");
    assert.throws(() => chunkDocument(text, outlineOf(text, [sec(1, "x", 1, 3)])), invalid);
    assert.throws(() => chunkDocument(text, outlineOf(text, [sec(1, "x", 0, 2)])), invalid);
    // Valid character boundaries allow chunking to proceed.
    assert.deepEqual(chunkDocument(text, outlineOf(text, [sec(1, "x", 0, 3)])), [ck(0, 0, 3, 0)]);
  }
  // With the overall byte count correct, reject section ends past EOF, inverted ranges, negative offsets, and fractional offsets.
  {
    const text = utf8("abc");
    for (const [start, end] of [
      [0, 4],
      [2, 1],
      [-1, 2],
      [0.5, 2],
      [0, Number.NaN],
    ] as const) {
      assert.throws(() => chunkDocument(text, outlineOf(text, [sec(1, "x", start, end)])), invalid, `${start},${end}`);
    }
  }
  // Invalid argument types also report InvalidEvent.
  assert.throws(() => chunkDocument("abc" as unknown as Uint8Array, outlineOf(utf8("abc"), [])), invalid);
});
