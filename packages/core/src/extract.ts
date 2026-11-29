// The text and outline rules every extractor shares: decoding and normalizing text, scanning Markdown headings, turning
// an extractor's result into the three blobs' contents, canonical outline text, titles, character boundaries, and
// cutting text to a UTF-8 byte budget at one (clipBytes, lastBytes; session parsing and rerank excerpts use them too).
// No databases or external programs; which extractor handles a file is extractors.ts's table. The shape of a row of
// that table (ExtractorSpec, SourceFile) is declared here beside Extracted, so that convert.ts, which implements two
// rows, does not import the table that lists them.
// Ranges use UTF-8 bytes and decoding must be strict; text and outline hashes depend on deterministic output.
import { invalidEvent, StoreError } from "./errors.ts";
import type { Host } from "./host.ts";
import { checkString } from "./ids.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/** Maximum non-PDF source size and extracted text ceiling, inclusive. */
export const MAX_SOURCE_FILE_BYTES = 64 * 1024 * 1024;

/** Maximum PDF source size on disk, independent of its extracted text. */
export const MAX_PDF_SOURCE_BYTES = 256 * 1024 * 1024;

/** Outer binary-container guard, checked first to preserve the existing refusal for files over 512 MiB. */
export const MAX_CONVERTED_SOURCE_FILE_BYTES = 512 * 1024 * 1024;

/**
 * A section an extractor supplies with its text (in practice a converter: pdf-poppler@1's bookmarks): level 1 through 6, title,
 * and start as a byte offset in extracted UTF-8 text, on a character boundary. The extractor does not supply end; compute it
 * using outline rules (extractionOf).
 */
export type ConvertedSection = { level: number; title: string; start: number };

/**
 * What an extractor's extract function returns, in exactly one of two shapes:
 * - `{ markdown }`: Markdown, decoded but not yet normalized. Apply markdown@1 rules: remove one BOM, normalize line endings,
 *   and scan text for the outline.
 * - `{ text, sections }`: plain text plus the sections the extractor knows. text is already extracted text (BOM removed and line endings
 *   normalized, with section offsets computed against it). Use sections directly without scanning: lines starting with `#` in PDF text
 *   (such as code comments in textbooks) do not become sections. Sort sections by start, retaining the extractor's order for ties.
 */
export type Extracted = { markdown: string } | { text: string; sections: ConvertedSection[] };

/** An external program a row runs through Host.run. */
type ExternalProgram = {
  /** Command name, found on PATH by Host.run; also `details.program` of NotAvailable and ConvertFailed. */
  readonly program: string;
  /** The argument that makes the program print its version, for doctor. */
  readonly versionFlag: string;
  /**
   * Set only when the row can do without the program: what ingestion loses when it is missing, as doctor reports it.
   * Unset: the row's files cannot be ingested without it, and its absence is NotAvailable.
   */
  readonly ifMissing?: string;
  /**
   * Set only when the row passes an option an older version refuses: the oldest version it runs with (dotted numbers).
   * doctor warns about an older one, and a run the program refuses for an unknown option is ConvertFailed saying so.
   */
  readonly oldest?: string;
};

/** What a row's extract function is given. */
export type SourceFile = {
  /** Every byte of the file, read once before extraction; bounded by its format's source limit. */
  readonly raw: Uint8Array;
  /** The local path, handed unchanged to external programs. */
  readonly path: string;
  /**
   * Host.run for this row: runs one of the row's declared programs with the row's deadline and at most
   * convert.ts's CONVERTER_OUTPUT_MAX_BYTES of output, and returns Host.run's result.
   * Throws InternalError for a program the row does not declare, so doctor's rows cover every program ingestion runs.
   */
  readonly run: (program: string, args: readonly string[]) => ReturnType<Host["run"]>;
  /** The result of `compute` for `key`, computed on the first ask for the same Host and kept for later files. */
  readonly once: <T>(key: string, compute: () => T) => T;
};

/** One row of the table: one kind of file. */
export type ExtractorSpec = {
  /** Name, `<method>@<n>`: enters the version of every document this row produces, so it never changes for a row. */
  readonly name: string;
  /** Extensions the row claims: lowercase with the leading dot, matched after ASCII case folding; one row each. */
  readonly extensions: readonly string[];
  /** External programs the row runs, in the order doctor lists them; empty for a row that reads the bytes itself. */
  readonly programs: readonly ExternalProgram[];
  /** Deadline for each program run, in milliseconds; 0 for a row without programs. */
  readonly deadlineMs: number;
  /**
   * Title when the caller gives none. `first-heading`: the outline's first level-1 heading, else the last component of
   * source (chooseTitle). `file-stem`: the last component of source without its extension (sourceStem).
   */
  readonly title: "first-heading" | "file-stem";
  /**
   * Locators besides byte ranges, outline sections and chunks, which every document has. `pages`: physical pages, found
   * by pages.ts's page breaks in the extracted text, in search hits and page reads. `text`: nothing more.
   */
  readonly locator: "text" | "pages";
  /**
   * Turns the file into one of the two Extracted shapes. Throws the row's errors (NotUtf8, NotAvailable, ConvertFailed,
   * NoTextLayer, ...); runs programs only through file.run. Must be deterministic: the same bytes and program output
   * must give the same result, or every ingest makes a new version.
   */
  readonly extract: (file: SourceFile, spec: ExtractorSpec) => Extracted;
};

/** Outline format value; the foundation supports only 1. */
const OUTLINE_FORMAT = 1;

/** Maximum heading level: 6 `#` characters. Levels are integers from 1 through 6. */
export const MAX_HEADING_LEVEL = 6;

/**
 * Maximum sections per outline: 100,000.
 *
 * If every line of 64 MiB text is a heading, there are over 16 million sections, and outline text exceeds V8's string limit,
 * throwing RangeError during serialization (measured on Node 26.13.1). Tens of millions of section objects may exhaust memory even earlier.
 * Outlines are therefore limited to this many sections, and ingestion is rejected with UnsupportedFormat rather than truncated:
 * a truncated outline would look complete when it is not. markdownSections stops at heading 100,001 instead of building all sections first.
 * parseOutline also rejects outlines exceeding this limit.
 */
export const MAX_OUTLINE_SECTIONS = 100_000;

/**
 * An outline section.
 *
 * - `level`: heading level, the number of initial `#` characters, 1 through 6.
 * - `title`: heading text extracted by the heading-text rules; may be empty, always well-formed Unicode.
 * - `start`: byte offset of the heading line's first byte in extracted UTF-8 text.
 * - `end`: start of the next heading whose level is no greater, or outline.bytes if none. The section is [start, end).
 */
export type OutlineSection = { level: number; title: string; start: number; end: number };

/**
 * Outline object.
 *
 * - `format`: always 1.
 * - `bytes`: extracted text's UTF-8 byte count.
 * - `sections`: ascending by start; always empty for text@1.
 */
export type Outline = { format: typeof OUTLINE_FORMAT; bytes: number; sections: OutlineSection[] };

/**
 * extractionOf result: all extraction products, in newly allocated byte arrays. ingest-file.ts uses them to store blobs and compute the version.
 *
 * - `extractor`: the extractor's name, included in the document version.
 * - `text`, `textBytes`: extracted text and its UTF-8 bytes; textBytes is the second blob's contents.
 * - `outline`: outline object.
 * - `outlineText`, `outlineBytes`: outline text and its UTF-8 bytes; outlineBytes is the third blob's contents, whose SHA-256 is outlineHash.
 */
export type Extraction = {
  extractor: string;
  text: string;
  textBytes: Uint8Array;
  outline: Outline;
  outlineText: string;
  outlineBytes: Uint8Array;
};

// Strict UTF-8 decoder. fatal: true throws TypeError instead of substituting U+FFFD for overlong encodings (C0 80, E0 80 AF,
// F0 80 80 AF), surrogate encodings (ED A0 80 through ED BF BF), values beyond U+10FFFF (from F4 90 80 80), F5 through FF, lone continuation bytes,
// and truncated sequences. Each was checked on Node 26.13.1 and is also covered in tests/core/ingest.test.ts.
// ignoreBOM: true preserves initial EF BB BF as U+FEFF. The default (false) silently consumes one BOM, preventing the rule to remove only one
// and also swallowing U+FEFF at the start of a sliced heading (fixture bom-in-title.md).
// Non-streaming decode calls retain no state, even after errors, so core shares this one instance: decodeStrict
// here, and the two checks that report invalid UTF-8 their own way (chunk.ts's InvalidEvent, protobuf.ts's null).
export const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// TextEncoder.encode returns a newly allocated Uint8Array, unlike small Buffers sliced from a shared pool, so it can be returned directly.
const encoder = new TextEncoder();

/**
 * bytes decoded as strict UTF-8 (STRICT_UTF8: a leading U+FEFF is kept). Invalid input throws NotUtf8 with message
 * (by default "a stored text is not valid UTF-8", what every reader of a stored blob reports) and the decoder's
 * TypeError as cause. Pure.
 */
export function decodeStrict(bytes: Uint8Array, message = "a stored text is not valid UTF-8"): string {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch (cause) {
    throw new StoreError("NotUtf8", message, { cause });
  }
}

// Bytes relevant to markdown@1, all ASCII.
const LF = 0x0a;
const TAB = 0x09;
const SPACE = 0x20;
const HASH = 0x23;
const BACKTICK = 0x60;
const TILDE = 0x7e;

// ---------------------------------------------------------------------------
// source validation
// ---------------------------------------------------------------------------

/**
 * Validate source: the caller-supplied canonical source identity. Project files use repository-relative paths separated by `/`.
 *
 * First apply general string validation (checkString in ids.ts: string, well-formed Unicode, no U+0000, at most 1024 UTF-8 bytes),
 * then reject any of these with InvalidEvent:
 * 1. Empty string.
 * 2. Starts with `/`.
 * 3. Second character is `:`, blocking drive prefixes such as `C:/x` and `c:`. Count Unicode code points, not UTF-16 code units:
 *    `😀:x` has `:` second and is rejected. The first character need not be a letter, so `a:b` is also rejected;
 *    `ab:c` has its colon third and is allowed.
 * 4. Contains `\`.
 * 5. Contains a `.` or `..` component when split on `/`.
 *
 * Accept anything not prohibited, including empty components (`a//b`) and trailing `/` (`a/`); do not add rules beyond these five.
 * Consequently, `a/` yields an empty fallback title if there is no level-1 heading.
 *
 * `source`: value to validate. Returns it unchanged, narrowed to string. No side effects.
 */
export function checkSource(source: unknown): string {
  const s = checkString(source, "source");
  if (s === "") throw invalidEvent("source must not be empty");
  if (s.startsWith("/")) throw invalidEvent("source must not start with /");
  // s is well-formed Unicode. Its first code point spans one or two code units; the second starts there. `:` is one code unit, so one-unit comparison suffices.
  const first = s.codePointAt(0) ?? 0;
  if (s.charAt(first > 0xffff ? 2 : 1) === ":") throw invalidEvent("the second character of source must not be :");
  if (s.includes("\\")) throw invalidEvent("source must not contain \\");
  for (const segment of s.split("/")) {
    if (segment === "." || segment === "..") throw invalidEvent("source must not have a . or .. segment");
  }
  return s;
}

// ---------------------------------------------------------------------------
// Extracted text
// ---------------------------------------------------------------------------

/**
 * Decode a file's bytes for an extractor that reads them directly (markdown@1 and text@1), which then normalizes the result:
 *
 * 1. Limit source to MAX_SOURCE_FILE_BYTES (64 MiB), before removing BOM or normalizing line endings.
 *    No error code is reserved for excess size, so it is InvalidEvent, the code for invalid input. Check before UTF-8 validation
 *    to avoid decoding a large file that will be rejected anyway.
 * 2. Require strict UTF-8 (see STRICT_UTF8), otherwise throw NotUtf8. U+0000 and noncharacters such as U+FFFF are valid UTF-8 and accepted.
 *    A leading BOM is kept as U+FEFF here: normalizeText removes exactly one.
 *
 * `raw`: all file bytes, left unchanged. Returns the decoded string. No side effects.
 * Throws InvalidEvent if raw is not Uint8Array or exceeds 64 MiB; NotUtf8 for invalid UTF-8.
 */
export function decodeSource(raw: Uint8Array): string {
  if (!(raw instanceof Uint8Array)) throw invalidEvent("the file bytes must be a Uint8Array");
  if (raw.byteLength > MAX_SOURCE_FILE_BYTES) {
    throw invalidEvent(`the file is larger than ${MAX_SOURCE_FILE_BYTES} bytes`, { bytes: raw.byteLength });
  }
  return decodeStrict(raw, "the file is not valid UTF-8");
}

/**
 * Normalize extracted text, the same rules for every extractor (direct reads, pdftotext in convert.ts, and Markdown in extractionOf):
 * 1. Remove one initial BOM (U+FEFF). If two are present, retain the second; leave noninitial U+FEFF unchanged.
 * 2. Replace `\r\n` with `\n`, then remaining lone `\r` with `\n`. "Lone" means not part of an original CRLF pair:
 *    `\r\r\n` is one lone CR plus one CRLF, yielding two `\n`; `\n\r` also yields two.
 *    Use one /\r\n?/g pass: replace each CR and its immediately following LF, if any, with one LF. This gives the result of the two steps above
 *    without accidentally consuming another line if the first replacement creates a new CRLF.
 * 3. Leave everything else unchanged: tabs, form feeds, NEL, U+2028, trailing spaces, and U+0000.
 * Not idempotent (a second pass removes a second BOM), so each text is normalized exactly once.
 * `decoded` is already decoded text. Returns a new string. Pure function.
 */
export function normalizeText(decoded: string): string {
  const withoutBom = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  return withoutBom.replace(/\r\n?/g, "\n");
}

// ---------------------------------------------------------------------------
// Outlines
// ---------------------------------------------------------------------------

/** Character (backtick or tilde) and count used by the opening fence line. */
type Fence = { char: number; count: number };

/**
 * Scan markdown@1's four outline rules over extracted UTF-8 bytes.
 *
 * Lines are separated by LF, which is not part of their content. The segment after the last LF is also a line:
 * the last content line if no trailing LF, otherwise an empty line with no meaning. An empty file has one empty line and no sections.
 *
 * Check each line in order:
 * 1. Inside a fence: only check for a closing line (closesFence), and leave the fence if found. Fenced lines are not headings and cannot open fences.
 * 2. Outside a fence: enter a fence on opensFence, otherwise check parseHeading.
 *    The two cannot overlap: headings start with #, fences with backticks or tildes after at most three spaces.
 * An unclosed fence extends to end of text, excluding all subsequent # lines.
 *
 * Compute section ends with a stack of sections awaiting an end, with strictly increasing levels from bottom to top.
 * For a new heading at level L, pop sections with level >= L, setting their end to this line's start (the next heading with no greater level).
 * Then push the new section. At end of scan, remaining sections keep their initial end = bytes. The full scan is O(bytes).
 */
function markdownSections(text: Uint8Array): OutlineSection[] {
  const sections: OutlineSection[] = [];
  const open: OutlineSection[] = [];
  const bytes = text.byteLength;
  let fence: Fence | null = null;
  let lineStart = 0;
  // Each iteration advances lineStart at least 1 (past LF), or exits if none is found; at most bytes + 1 iterations.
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

/** Skip at most 3 spaces from start (U+0020 only, not tabs) and return the resulting position. */
function skipIndent(text: Uint8Array, start: number, end: number): number {
  let i = start;
  while (i < end && i - start < 3 && text[i] === SPACE) i++;
  return i;
}

/** Count consecutive occurrences of char from i, without passing end. */
function runLength(text: Uint8Array, i: number, end: number, char: number): number {
  let j = i;
  while (j < end && text[j] === char) j++;
  return j - i;
}

/**
 * A code fence opens after at most three leading spaces with three or more consecutive backticks or three or more consecutive tildes.
 * Return its character and the full run length, or null if not an opening fence.
 *
 * Anything may follow the run (the info string); markdown@1 places no restriction on it, so backticks in an info string
 * (such as ```js `x`) still open a fence. Unlike CommonMark, markdown@1 permits backticks in backtick-fence info strings.
 */
function opensFence(text: Uint8Array, start: number, end: number): Fence | null {
  const i = skipIndent(text, start, end);
  const char = text[i];
  if (i >= end || (char !== BACKTICK && char !== TILDE)) return null;
  const count = runLength(text, i, end, char);
  return count >= 3 ? { char, count } : null;
}

/**
 * A code fence closes after at most three leading spaces with a run of the same character, at least as long as the opening run,
 * followed only by spaces.
 *
 * Count the full run of matching characters. Only U+0020 counts as a trailing space, and zero is allowed; tabs or other characters prevent closing.
 * More than three leading spaces leave a space after skipping three, so the line cannot close the fence.
 */
function closesFence(text: Uint8Array, start: number, end: number, fence: Fence): boolean {
  const i = skipIndent(text, start, end);
  const count = runLength(text, i, end, fence.char);
  if (count < fence.count) return false;
  for (let j = i + count; j < end; j++) if (text[j] !== SPACE) return false;
  return true;
}

/**
 * Outside fences, a heading starts with 1 through 6 `#` characters followed immediately by a space.
 * Return level and heading text, or null if not a heading. The caller guarantees the line is outside a fence.
 *
 * - Count the full initial # run: `####### x` has seven, not one through six; it is not "six # plus something else".
 * - Only U+0020 counts as the following space: `#→x` (tab after #), `#x`, and a line of only # are not headings.
 * - A line starting with a space or tab does not start with # and is not a heading.
 *
 * Extract heading text in this order:
 * 1. Take everything after # and the following space; trim spaces and tabs (U+0020, U+0009 only).
 * 2. If it ends with "one space plus a run of #", remove that suffix, then trim spaces again. Count the full trailing # run;
 *    its immediately preceding character must be a space: `foo ##` loses ` ##`, yielding `foo`; `bar#` and `foo→##` (tab) stay unchanged.
 *    If the whole text is # (`###` in `### ###`), there is no preceding character: keep title `###`.
 *    Remove only once: `x ## ##` becomes `x ##`. This second trim removes only U+0020, not tabs:
 *    `bar→ ##` becomes `bar→`. Initial spaces/tabs were already removed, so the second leading trim does nothing;
 *    it is kept so the code follows these steps one for one.
 * The result may be empty (only spaces or tabs after `# `).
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

// ---------------------------------------------------------------------------
// Outline text (canonical serialization)
// ---------------------------------------------------------------------------

/**
 * Outline text: canonical serialization of an outline object. Its UTF-8 SHA-256 is outlineHash.
 *
 * Format: keys in order `format`, `bytes`, `sections` at the top level, then `level`, `title`, `start`, `end` per section.
 * No whitespace or trailing newline. Integers use decimal (String() of safe integers has no exponent or decimal point).
 * Escape strings as JSON.stringify does: escape `"`, `\`, and U+0000 through U+001F (short forms \b \t \n \f \r,
 * otherwise lowercase \u00XX). Write all other characters, including non-ASCII, U+2028, U+2029, and U+007F, directly as UTF-8.
 * Example: `{"format":1,"bytes":1234,"sections":[{"level":1,"title":"Heading","start":0,"end":800}]}`.
 *
 * Validate shape with the same rules as parseOutline before writing (checkOutline), ensuring parseOutline accepts every output.
 *
 * `outline`: outline object; input key order does not matter, output always follows canonical order.
 * Returns outline text. No side effects. Throws InvalidEvent for invalid shape.
 * checkOutline enforces MAX_OUTLINE_SECTIONS, keeping serialized text below V8's string limit.
 */
export function serializeOutline(outline: Outline): string {
  const checked = checkOutline(outline);
  const parts: string[] = [];
  for (const s of checked.sections) {
    parts.push(`{"level":${s.level},"title":${JSON.stringify(s.title)},"start":${s.start},"end":${s.end}}`);
  }
  return `{"format":${OUTLINE_FORMAT},"bytes":${checked.bytes},"sections":[${parts.join(",")}]}`;
}

/**
 * Parse outline text back to an object (used by readSection). Accept only text serializeOutline could produce:
 * parse, validate shape with checkOutline, then reserialize and require character-for-character equality.
 * Reject extra whitespace, trailing newlines, reordered/extra/missing/duplicate keys, number forms like `1e1`, and unnecessary escapes (`\u0061`).
 * This strictness gives each content-addressed outline exactly one byte representation; serializeOutline never wrote other forms.
 *
 * `text`: outline text decoded from blob bytes as UTF-8.
 * Returns a new, freely mutable outline object. No side effects.
 * Throws InvalidEvent for non-strings, invalid JSON, invalid shape, or noncanonical representation.
 * No error code is reserved for a malformed stored outline; "invalid input" is the closest fit. readSection uses hash-verified blobs,
 * so normally this cannot occur.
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
 * Outline shape, shared by serializeOutline and parseOutline:
 * - Exactly three own top-level keys: format, bytes, sections. format is 1, bytes a non-negative safe integer, sections an array.
 * - Each section has exactly level, title, start, end. level is an integer from 1 through 6; title is well-formed Unicode
 *   (reject JSON `\ud800`, which decodes to a lone surrogate with no UTF-8 representation); start/end are integers with 0 <= start <= end <= bytes.
 * - Starts are nondecreasing; sections may share a start. Do not check end against "the next heading with no greater level":
 *   that is a markdown@1 rule, and the outline object does not know which extractor produced it.
 * Returns the same value, narrowed to Outline. Throws InvalidEvent.
 */
function checkOutline(value: unknown): Outline {
  const top = exactKeys(value, ["format", "bytes", "sections"], "an outline");
  if (top.format !== OUTLINE_FORMAT) throw invalidEvent("outline format must be 1");
  const bytes = top.bytes;
  if (!isUint(bytes)) throw invalidEvent("outline bytes must be a non-negative safe integer");
  if (!Array.isArray(top.sections)) throw invalidEvent("outline sections must be an array");
  // markdownSections cannot exceed MAX_OUTLINE_SECTIONS; such outline text was not produced here.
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

/** Return value if it is an object (not null or an array) with exactly the own enumerable keys in keys, regardless of order; otherwise throw InvalidEvent. */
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

// ---------------------------------------------------------------------------
// Extraction products
// ---------------------------------------------------------------------------

/**
 * Produce extracted text, outline, and outline text from an extractor's result.
 *
 * - `{ markdown }`: normalizeText(markdown) removes one BOM and normalizes line endings; scan its outline using markdown@1 rules
 *   (markdownSections). More than 100,000 headings throws UnsupportedFormat.
 * - `{ text, sections }`: preserve text unchanged (offsets were computed against it; processing again would misalign them).
 *   Use sections for the outline; each end is the next section's start whose level is no greater, or text end if none
 *   (same rule as markdown@1; see sectionEnds). text@1 gives no sections, so its outline is always empty.
 *
 * Parameters: `extractor` is the name to record (it enters the version); `extracted` is the result, sections sorted by start with
 * every start on a text character boundary (the extractor guarantees this).
 * Returns Extraction with newly allocated byte arrays. Text decoded from valid UTF-8 has no lone surrogates, so encoding is exact.
 * No side effects.
 * Throws UnsupportedFormat for over 100,000 Markdown headings. Throws InvalidEvent for malformed sections (level outside 1 through 6,
 * out-of-range or unsorted starts, over 100,000 sections), detected by shape validation during serialization.
 */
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

/**
 * Fill ends for sections sorted by start: each end is the next section's start whose level is no greater, or bytes if none.
 * Like markdownSections, use a stack of sections awaiting an end, with strictly increasing levels from bottom to top.
 * One pass, O(sections). Returns a new array.
 */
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

/** Serialize the outline and combine it with extracted text as Extraction (both shapes of extractionOf). Throws InvalidEvent for invalid outline shape. */
function withOutlineText(extractor: string, text: string, textBytes: Uint8Array, outline: Outline): Extraction {
  const outlineText = serializeOutline(outline);
  return { extractor, text, textBytes, outline, outlineText, outlineBytes: encoder.encode(outlineText) };
}

// ---------------------------------------------------------------------------
// Titles
// ---------------------------------------------------------------------------

/**
 * Choose the document title by the `first-heading` rule (extractors.ts): use supplied title, otherwise the first level-1
 * heading text; if none, use source after its last / (the whole source if no /).
 *
 * - "Supplied" means not undefined. An empty string is supplied and used unchanged.
 * - The first level-1 heading is the one with the smallest start, regardless of earlier level-2 headings.
 *   If its text is empty (`# `), use empty text without looking further or falling back to source:
 *   the rule falls back only when there is no level-1 heading, and an empty heading is still a heading.
 * - text@1 outlines have no sections and always use the last source component.
 *
 * Parameters: title is caller-supplied or undefined; outline is the generated outline; source has passed checkSource.
 * Returns the title. Length and U+0000 are checked elsewhere: the title enters the doc.put payload, handled by ingest-file.ts and payload encoding.
 * Throws InvalidEvent if title is supplied but not a string. No side effects.
 */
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
 * Source filename without extension: take the component after the last /, then remove from its last dot onwards
 * (unless the dot is first, matching extractors.ts's extension rule). `papers/Smith 2020.v2.pdf` becomes `Smith 2020.v2`;
 * `notes/.env` stays `.env`.
 *
 * Used twice: as the `file-stem` default title of converted PDF and DOCX documents (PDF metadata titles are often
 * `Microsoft Word - xxx.docx`, and first top-level bookmarks often `Cover` or `Contents`, so use neither); and in indexed chunk heading text for filename search
 * (headingText in index-db.ts). source has passed checkSource. Returns a string, possibly empty for trailing /. Pure function.
 */
export function sourceStem(source: string): string {
  const name = source.slice(source.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

// ---------------------------------------------------------------------------
// Source-read offsets
// ---------------------------------------------------------------------------

/**
 * Validate a readSection range: 0 <= start <= end <= bytes, both offsets on character boundaries.
 * An offset is a boundary if it equals bytes or its byte is not 10xxxxxx (a UTF-8 continuation byte).
 *
 * Parameters:
 * - bytes: extracted UTF-8 text (blob contents); bytes.byteLength is the `bytes` of the range rule.
 * - start/end: byte offsets, end exclusive. readSection fills defaults first (start 0, end bytes).
 * Returns nothing. No side effects.
 * Throws NotACharBoundary for wrong order, out-of-range offsets (including negatives or above bytes), or an offset inside a character.
 * The check itself is strict: readSection moves a byte range's offsets out of a split character before calling it,
 * while section and page ranges keep the error.
 * Throws InvalidEvent if bytes is not Uint8Array or an offset is not an integer (fraction, NaN, infinity, non-number).
 * Non-integers are a type error ("invalid input"), not NotACharBoundary: the character-boundary rule only makes sense
 * for byte positions. Negative or oversized integers are valid numbers at invalid positions, so throw NotACharBoundary.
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

/**
 * Whether offset is a character boundary in UTF-8 bytes: at the end, or at a byte whose high two bits are not 10 (not a continuation byte).
 *
 * Parameters: bytes is UTF-8; offset is an integer from 0 through bytes.byteLength. The caller must validate range first:
 * beyond-end and negative offsets read undefined and would count as boundaries (checkCharRange checks range before calling).
 * Returns boolean. No errors or side effects. Does not validate UTF-8: on invalid input, "boundary" means only "this byte is not 10xxxxxx".
 *
 * Exported for chunk.ts to validate outline boundaries and split oversized lines, and library-read.ts to clip section reads exceeding maxBytes.
 * All three uses share one definition rather than independently implementing potentially different checks.
 */
export function isCharBoundary(bytes: Uint8Array, offset: number): boolean {
  const byte = bytes[offset];
  return byte === undefined || (byte & 0xc0) !== 0x80;
}

/**
 * The head of text in at most maxBytes UTF-8 bytes (a lone surrogate counted as the 3 bytes of U+FFFD), cut at a
 * character boundary; text itself when it fits. A high surrogate left at the end by cutting the UTF-16 units is
 * dropped; when the cut is made in the encoded bytes, a lone surrogate before it comes back as U+FFFD. Session
 * parsing stores what it returns (entries and titles in truth/sessions.db), so the rule must not change; chunk.ts's
 * clipTitle differs from it on lone surrogates. Pure.
 */
export function clipBytes(text: string, maxBytes: number): string {
  if (text.length <= maxBytes / 3) return text;
  let head = text.length > maxBytes ? text.slice(0, maxBytes) : text;
  // Drop a lone leading surrogate created by the initial cut instead of encoding it as U+FFFD.
  if (head.length < text.length && /[\uD800-\uDBFF]$/u.test(head)) head = head.slice(0, -1);
  const bytes = Buffer.from(head, "utf8");
  if (bytes.length <= maxBytes) return head;
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes (10xxxxxx) to a character boundary.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/**
 * The tail of text in at most maxBytes UTF-8 bytes, starting at a character boundary. A low surrogate at the start of
 * the candidate tail (the last maxBytes UTF-16 units, or all of a shorter text) is dropped, even when nothing else is
 * cut. Session parsing stores what it returns (the end of a failed tool result), as for clipBytes. Pure.
 */
export function lastBytes(text: string, maxBytes: number): string {
  // Each UTF-16 unit takes at least one byte, so the last maxBytes units hold at least maxBytes bytes.
  let tail = text.length > maxBytes ? text.slice(-maxBytes) : text;
  if (/^[\uDC00-\uDFFF]/u.test(tail)) tail = tail.slice(1);
  const bytes = Buffer.from(tail, "utf8");
  if (bytes.length <= maxBytes) return tail;
  let start = bytes.length - maxBytes;
  // Skip UTF-8 continuation bytes (10xxxxxx) to the next character boundary.
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}
