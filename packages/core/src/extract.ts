// The text and outline rules every extractor shares. ExtractorSpec lives here, not in extractors.ts, so that
// convert.ts, which implements two rows, does not import the table that lists them.
// Ranges use UTF-8 bytes and decoding must be strict; text and outline hashes depend on deterministic output.
import { invalidEvent, StoreError } from "./errors.ts";
import type { Host } from "./host.ts";
import { checkString } from "./ids.ts";

/** Maximum non-PDF source size and extracted text ceiling, inclusive. */
export const MAX_SOURCE_FILE_BYTES = 64 * 1024 * 1024;

export const MAX_PDF_SOURCE_BYTES = 256 * 1024 * 1024;

/** Checked first, to keep the existing refusal for files over 512 MiB. */
export const MAX_CONVERTED_SOURCE_FILE_BYTES = 512 * 1024 * 1024;

/** start is a byte offset in the extracted UTF-8 text, on a character boundary; extractionOf computes end. */
export type ConvertedSection = { level: number; title: string; start: number };

/**
 * `{ markdown }` is decoded but not yet normalized; markdown@1 rules find its outline.
 * `{ text, sections }` is already normalized, with section offsets computed against it, and its sections are used as
 * given: `#` lines in PDF text (code comments in textbooks) must not become sections. Ties keep the extractor's order.
 */
export type Extracted = { markdown: string } | { text: string; sections: ConvertedSection[] };

type ExternalProgram = {
  /** Also `details.program` of NotAvailable and ConvertFailed. */
  readonly program: string;
  readonly versionFlag: string;
  /** Set only when the row can do without the program: what ingestion loses, as doctor reports it. Unset: absence is NotAvailable. */
  readonly ifMissing?: string;
  /**
   * Set only when the row passes an option an older version refuses. doctor warns about an older one, and a run the
   * program refuses for an unknown option is ConvertFailed saying so.
   */
  readonly oldest?: string;
};

export type SourceFile = {
  readonly raw: Uint8Array;
  readonly path: string;
  /** Throws InternalError for a program the row does not declare, so doctor's rows cover every program ingestion runs. */
  readonly run: (program: string, args: readonly string[]) => ReturnType<Host["run"]>;
  /** Computed on the first ask for the same Host and kept for later files. */
  readonly once: <T>(key: string, compute: () => T) => T;
};

export type ExtractorSpec = {
  /** `<method>@<n>`: enters the version of every document this row produces, so it never changes for a row. */
  readonly name: string;
  /** Lowercase with the leading dot, matched after ASCII case folding; one row each. */
  readonly extensions: readonly string[];
  /** In the order doctor lists them. */
  readonly programs: readonly ExternalProgram[];
  readonly deadlineMs: number;
  readonly title: "first-heading" | "file-stem";
  /** `pages`: physical pages, found by pages.ts's page breaks in the extracted text, in search hits and page reads. */
  readonly locator: "text" | "pages";
  /** Must be deterministic: the same bytes and program output must give the same result, or every ingest makes a new version. */
  readonly extract: (file: SourceFile, spec: ExtractorSpec) => Extracted;
};

const OUTLINE_FORMAT = 1;

export const MAX_HEADING_LEVEL = 6;

/**
 * If every line of 64 MiB text is a heading, outline text exceeds V8's string limit and serialization throws
 * RangeError (measured on Node 26.13.1). Ingestion is refused with UnsupportedFormat rather than truncated: a truncated
 * outline would look complete when it is not.
 */
export const MAX_OUTLINE_SECTIONS = 100_000;

/** end is the start of the next heading whose level is no greater, or outline.bytes; the section is [start, end). */
export type OutlineSection = { level: number; title: string; start: number; end: number };

export type Outline = { format: typeof OUTLINE_FORMAT; bytes: number; sections: OutlineSection[] };

export type Extraction = {
  extractor: string;
  text: string;
  textBytes: Uint8Array;
  outline: Outline;
  outlineText: string;
  outlineBytes: Uint8Array;
};

// fatal: true throws on overlong encodings, surrogate encodings, values beyond U+10FFFF, F5 through FF, lone
// continuation bytes and truncated sequences (each checked on Node 26.13.1). ignoreBOM: true keeps an initial EF BB BF
// as U+FEFF: the default silently consumes one BOM, breaking the remove-only-one rule and swallowing U+FEFF at the
// start of a sliced heading (fixture bom-in-title.md).
// Non-streaming decode calls retain no state, even after errors, so core shares this one instance.
export const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// TextEncoder.encode returns a newly allocated Uint8Array, unlike small Buffers sliced from a shared pool, so it can be returned directly.
const encoder = new TextEncoder();

export function decodeStrict(bytes: Uint8Array, message = "a stored text is not valid UTF-8"): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch (cause) {
    throw new StoreError("NotUtf8", message, { cause });
  }
}

const LF = 0x0a;
const TAB = 0x09;
const SPACE = 0x20;
const HASH = 0x23;
const BACKTICK = 0x60;
const TILDE = 0x7e;

/**
 * The second-character `:` rule blocks drive prefixes (`C:/x`) and counts code points, so `😀:x` is refused too.
 * Anything not refused is accepted, including `a//b` and `a/`: do not add rules.
 */
export function checkSource(source: unknown): string {
  const s = checkString(source, "source");
  if (s === "") throw invalidEvent("source must not be empty");
  if (s.startsWith("/")) throw invalidEvent("source must not start with /");
  const first = s.codePointAt(0) ?? 0;
  if (s.charAt(first > 0xffff ? 2 : 1) === ":") throw invalidEvent("the second character of source must not be :");
  if (s.includes("\\")) throw invalidEvent("source must not contain \\");
  for (const segment of s.split("/")) {
    if (segment === "." || segment === "..") throw invalidEvent("source must not have a . or .. segment");
  }
  return s;
}

/** A leading BOM is kept as U+FEFF here: normalizeText removes exactly one. */
export function decodeSource(raw: Uint8Array): string {
  if (!(raw instanceof Uint8Array)) throw invalidEvent("the file bytes must be a Uint8Array");
  if (raw.byteLength > MAX_SOURCE_FILE_BYTES) {
    throw invalidEvent(`the file is larger than ${MAX_SOURCE_FILE_BYTES} bytes`, { bytes: raw.byteLength });
  }
  return decodeStrict(raw, "the file is not valid UTF-8");
}

/**
 * One /\r\n?/g pass, not two replaces: `\r\r\n` must give two `\n`, and a second pass would merge a CRLF the first
 * one created. Not idempotent (a second pass removes a second BOM), so each text is normalized exactly once.
 */
export function normalizeText(decoded: string): string {
  const withoutBom = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  return withoutBom.replace(/\r\n?/g, "\n");
}

type Fence = { char: number; count: number };

/** An unclosed fence extends to the end of the text, so no later `#` line is a heading. */
function markdownSections(text: Uint8Array): OutlineSection[] {
  const sections: OutlineSection[] = [];
  const open: OutlineSection[] = [];
  const bytes = text.byteLength;
  let fence: Fence | null = null;
  let lineStart = 0;
  for (;;) {
    const lf = text.indexOf(LF, lineStart);
    const lineEnd = lf === -1 ? bytes : lf;
    if (fence !== null) {
      if (closesFence(text, lineStart, lineEnd, fence)) fence = null;
    } else {
      fence = opensFence(text, lineStart, lineEnd);
      if (fence === null) {
        const heading = parseHeading(text, lineStart, lineEnd);
        if (heading !== null) {
          for (let top = open.at(-1); top !== undefined && top.level >= heading.level; top = open.at(-1)) {
            top.end = lineStart;
            open.pop();
          }
          if (sections.length >= MAX_OUTLINE_SECTIONS) {
            throw new StoreError(
              "UnsupportedFormat",
              `markdown@1 does not take a file with more than ${MAX_OUTLINE_SECTIONS} sections`,
              { details: { maxSections: MAX_OUTLINE_SECTIONS } },
            );
          }
          const section: OutlineSection = { level: heading.level, title: heading.title, start: lineStart, end: bytes };
          sections.push(section);
          open.push(section);
        }
      }
    }
    if (lf === -1) break;
    lineStart = lf + 1;
  }
  return sections;
}

/** U+0020 only, not tabs. */
function skipIndent(text: Uint8Array, start: number, end: number): number {
  let i = start;
  while (i < end && i - start < 3 && text[i] === SPACE) i++;
  return i;
}

function runLength(text: Uint8Array, i: number, end: number, char: number): number {
  let j = i;
  while (j < end && text[j] === char) j++;
  return j - i;
}

/** Unlike CommonMark, markdown@1 permits backticks in a backtick fence's info string (```js `x`). */
function opensFence(text: Uint8Array, start: number, end: number): Fence | null {
  const i = skipIndent(text, start, end);
  const char = text[i];
  if (i >= end || (char !== BACKTICK && char !== TILDE)) return null;
  const count = runLength(text, i, end, char);
  return count >= 3 ? { char, count } : null;
}

/** Only U+0020 may trail the run; a tab prevents closing. */
function closesFence(text: Uint8Array, start: number, end: number, fence: Fence): boolean {
  const i = skipIndent(text, start, end);
  const count = runLength(text, i, end, fence.char);
  if (count < fence.count) return false;
  for (let j = i + count; j < end; j++) if (text[j] !== SPACE) return false;
  return true;
}

/**
 * The closing `#` run is removed once (`x ## ##` becomes `x ##`), only after a space (`foo→##` stays), and not when it is
 * the whole text (`### ###` keeps `###`). The second leading trim does nothing; it is kept to match the markdown@1 steps.
 */
function parseHeading(text: Uint8Array, start: number, end: number): { level: number; title: string } | null {
  const level = runLength(text, start, end, HASH);
  if (level < 1 || level > MAX_HEADING_LEVEL) return null;
  if (start + level >= end || text[start + level] !== SPACE) return null;
  let a = start + level + 1;
  let b = end;
  while (a < b && isSpaceOrTab(text[a])) a++;
  while (b > a && isSpaceOrTab(text[b - 1])) b--;
  let k = b;
  while (k > a && text[k - 1] === HASH) k--;
  if (k < b && k > a && text[k - 1] === SPACE) {
    b = k - 1;
    while (a < b && text[a] === SPACE) a++;
    while (b > a && text[b - 1] === SPACE) b--;
  }
  // Both endpoints of [a, b) adjoin ASCII or line edges, so slicing valid UTF-8 preserves validity.
  return { level, title: decodeStrict(text.subarray(a, b), "a heading is not valid UTF-8") };
}

function isSpaceOrTab(byte: number | undefined): boolean {
  return byte === SPACE || byte === TAB;
}

/** Canonical outline text: its UTF-8 SHA-256 is outlineHash, so the format must never change. */
export function serializeOutline(outline: Outline): string {
  const checked = checkOutline(outline);
  const parts: string[] = [];
  for (const s of checked.sections) {
    parts.push(`{"level":${s.level},"title":${JSON.stringify(s.title)},"start":${s.start},"end":${s.end}}`);
  }
  return `{"format":${OUTLINE_FORMAT},"bytes":${checked.bytes},"sections":[${parts.join(",")}]}`;
}

/**
 * Accepts only text serializeOutline could produce (reserialize and compare), so each content-addressed outline has
 * exactly one byte representation.
 */
export function parseOutline(text: string): Outline {
  if (typeof text !== "string") throw invalidEvent("outline text must be a string");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new StoreError("InvalidEvent", "outline text is not JSON", { cause });
  }
  const outline = checkOutline(value);
  if (serializeOutline(outline) !== text) throw invalidEvent("outline text is not in its canonical form");
  return outline;
}

/**
 * Do not check end against "the next heading with no greater level": that is a markdown@1 rule, and the outline does
 * not know which extractor produced it. The well-formed title check refuses JSON `\ud800`, which has no UTF-8 form.
 */
function checkOutline(value: unknown): Outline {
  const top = exactKeys(value, ["format", "bytes", "sections"], "an outline");
  if (top.format !== OUTLINE_FORMAT) throw invalidEvent("outline format must be 1");
  const bytes = top.bytes;
  if (!isUint(bytes)) throw invalidEvent("outline bytes must be a non-negative safe integer");
  if (!Array.isArray(top.sections)) throw invalidEvent("outline sections must be an array");
  if (top.sections.length > MAX_OUTLINE_SECTIONS) throw invalidEvent("an outline has too many sections");
  let previousStart = 0;
  for (const item of top.sections as unknown[]) {
    const s = exactKeys(item, ["level", "title", "start", "end"], "an outline section");
    if (typeof s.level !== "number" || !Number.isInteger(s.level) || s.level < 1 || s.level > MAX_HEADING_LEVEL) {
      throw invalidEvent("a section level must be an integer from 1 to 6");
    }
    if (typeof s.title !== "string" || !s.title.isWellFormed()) {
      throw invalidEvent("a section title must be a well-formed string");
    }
    if (!isUint(s.start) || !isUint(s.end) || s.start > s.end || s.end > bytes) {
      throw invalidEvent("a section must satisfy 0 <= start <= end <= bytes");
    }
    if (s.start < previousStart) throw invalidEvent("outline sections must be sorted by start");
    previousStart = s.start;
  }
  return value as Outline;
}

function exactKeys(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw invalidEvent(`${what} must be an object`);
  const own = Object.keys(value);
  if (own.length !== keys.length || !keys.every((k) => Object.hasOwn(value, k))) {
    throw invalidEvent(`${what} must have exactly the keys ${keys.join(", ")}`);
  }
  return value as Record<string, unknown>;
}

function isUint(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** `{ text, sections }` text is not normalized again: its section offsets were computed against it. */
export function extractionOf(extractor: string, extracted: Extracted): Extraction {
  if ("markdown" in extracted) {
    const text = normalizeText(extracted.markdown);
    const bytes = encoder.encode(text);
    return withOutlineText(extractor, text, bytes, {
      format: OUTLINE_FORMAT,
      bytes: bytes.byteLength,
      sections: markdownSections(bytes),
    });
  }
  const bytes = encoder.encode(extracted.text);
  const sections = sectionEnds(extracted.sections, bytes.byteLength);
  return withOutlineText(extractor, extracted.text, bytes, {
    format: OUTLINE_FORMAT,
    bytes: bytes.byteLength,
    sections,
  });
}

function sectionEnds(sections: readonly ConvertedSection[], bytes: number): OutlineSection[] {
  const result: OutlineSection[] = [];
  const open: OutlineSection[] = [];
  for (const { level, title, start } of sections) {
    for (let top = open.at(-1); top !== undefined && top.level >= level; top = open.at(-1)) {
      top.end = start;
      open.pop();
    }
    const section: OutlineSection = { level, title, start, end: bytes };
    result.push(section);
    open.push(section);
  }
  return result;
}

function withOutlineText(extractor: string, text: string, textBytes: Uint8Array, outline: Outline): Extraction {
  const outlineText = serializeOutline(outline);
  return { extractor, text, textBytes, outline, outlineText, outlineBytes: encoder.encode(outlineText) };
}

/** An empty level-1 heading (`# `) is still a heading: its empty title is used, with no fallback to source. */
export function chooseTitle(title: string | undefined, outline: Outline, source: string): string {
  if (title !== undefined) {
    if (typeof title !== "string") throw invalidEvent("title must be a string");
    return title;
  }
  const first = outline.sections.find((s) => s.level === 1);
  if (first !== undefined) return first.title;
  return source.slice(source.lastIndexOf("/") + 1);
}

/**
 * `notes/.env` stays `.env`, matching extractors.ts's extension rule. The default title of PDF and DOCX documents:
 * PDF metadata titles are often `Microsoft Word - xxx.docx`, and first bookmarks often `Cover` or `Contents`.
 */
export function sourceStem(source: string): string {
  const name = source.slice(source.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * A non-integer offset is InvalidEvent; a negative or oversized integer is a valid number at an invalid position, so
 * NotACharBoundary.
 */
export function checkCharRange(bytes: Uint8Array, start: number, end: number): void {
  if (!(bytes instanceof Uint8Array)) throw invalidEvent("the text bytes must be a Uint8Array");
  if (!Number.isInteger(start) || !Number.isInteger(end)) throw invalidEvent("start and end must be integers");
  if (!(start >= 0 && start <= end && end <= bytes.byteLength)) {
    throw new StoreError("NotACharBoundary", "the range must satisfy 0 <= start <= end <= bytes", {
      details: { start, end, bytes: bytes.byteLength },
    });
  }
  if (!isCharBoundary(bytes, start) || !isCharBoundary(bytes, end)) {
    throw new StoreError("NotACharBoundary", "the range does not fall on character boundaries", {
      details: { start, end },
    });
  }
}

/** The caller checks the range first: beyond-end and negative offsets read undefined and would count as boundaries. */
export function isCharBoundary(bytes: Uint8Array, offset: number): boolean {
  const byte = bytes[offset];
  return byte === undefined || (byte & 0xc0) !== 0x80;
}

/**
 * A lone surrogate counts as the 3 bytes of U+FFFD. Session parsing stores what it returns (entries and titles in
 * truth/sessions.db), so the rule must not change; chunk.ts's clipTitle differs from it on lone surrogates.
 */
export function clipBytes(text: string, maxBytes: number): string {
  if (text.length <= maxBytes / 3) return text;
  let head = text.length > maxBytes ? text.slice(0, maxBytes) : text;
  // Drop a high surrogate left by the cut instead of encoding it as U+FFFD.
  if (head.length < text.length && /[\uD800-\uDBFF]$/u.test(head)) head = head.slice(0, -1);
  const bytes = Buffer.from(head, "utf8");
  if (bytes.length <= maxBytes) return head;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/**
 * A low surrogate at the start of the candidate tail is dropped, even when nothing else is cut. Session parsing
 * stores what it returns (the end of a failed tool result), so the rule must not change.
 */
export function lastBytes(text: string, maxBytes: number): string {
  // Each UTF-16 unit takes at least one byte, so the last maxBytes units hold at least maxBytes bytes.
  let tail = text.length > maxBytes ? text.slice(-maxBytes) : text;
  if (/^[\uDC00-\uDFFF]/u.test(tail)) tail = tail.slice(1);
  const bytes = Buffer.from(tail, "utf8");
  if (bytes.length <= maxBytes) return tail;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}
