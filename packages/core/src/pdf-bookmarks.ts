// Where pdf-poppler@1 starts the section of each PDF bookmark, and the title it stores for it: a section starts at
// the one line (or run of lines) of its target page that shows its
// title, compared by a key that ignores case, whitespace and a few extraction artefacts; anything ambiguous or missing
// starts at the page start, because a wrong line is worse than the top of the right page.
//
// These rules are part of format v1 and fix what pdf-poppler@1 stores: any change to an output changes outline and
// version hashes. Pure: no reads, no programs. Page breaks come from pages.ts, the only definition of a page.
// Each page is indexed once, and the work per bookmark is bounded by its page's lines times its title's length.

import { type ConvertedSection, MAX_HEADING_LEVEL } from "./extract.ts";
import { pageBreaks } from "./pages.ts";
import { isPlainObject as isRecord } from "./validation.ts";

/**
 * The whitespace the comparison key drops: U+0009–U+000D, U+0020, U+00A0, U+1680, U+2000–U+200A,
 * U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF. Spelled out rather than `\s` so the set cannot move with a newer
 * Unicode version.
 */
const WHITESPACE = /[\t-\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]/gu;

/** A first code point of general category Co (private use) followed by a run of whitespace: a bullet glyph. */
const LEADING_BULLET = /^\p{Co}[\t-\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+/u;

/** The Latin ligatures U+FB00–U+FB06 and their letters. */
const LIGATURE = /[\uFB00-\uFB06]/gu;
const LIGATURE_LETTERS: Readonly<Record<string, string>> = {
  "\uFB00": "ff",
  "\uFB01": "fi",
  "\uFB02": "fl",
  "\uFB03": "ffi",
  "\uFB04": "ffl",
  "\uFB05": "st",
  "\uFB06": "st",
};

/** The leading run of code points that are not letters (general category L). */
const LEADING_NON_LETTERS = /^\P{L}+/u;

/**
 * The key that a title and a line are compared by, in this order: (1) U+001E becomes U+002D (bookmark titles can
 * carry U+001E where the PDF shows a hyphen); (2) U+00AD and U+001F are deleted; (3) U+FB00–U+FB06 become their letters; (4) every whitespace
 * code point is deleted, so letter-spaced headings, CJK headings with or without spaces, and headings wrapped over
 * several lines compare equal; (5) lowercase with JavaScript's locale-independent full mapping, then U+03C2 (final
 * sigma) becomes U+03C3, so a sigma's position after whitespace is deleted does not matter. The fold must follow the
 * lowercasing: lowercasing itself turns a capital sigma at the end of a word into U+03C2.
 *
 * Parameters: any string. Returns the key, possibly empty. Throws nothing; no side effects.
 */
export function matchKey(text: string): string {
  return text
    .replaceAll("\u001E", "-")
    .replaceAll("\u00AD", "")
    .replaceAll("\u001F", "")
    .replace(LIGATURE, (ligature) => LIGATURE_LETTERS[ligature] ?? ligature)
    .replace(WHITESPACE, "")
    .toLowerCase()
    .replaceAll("\u03C2", "\u03C3");
}

/**
 * The loose key: a key without its leading run of code points that are not letters (general category L), which drops
 * section numbers, list labels and bullets: `looseKey(matchKey("3.2 Linear Maps"))` is `linearmaps`. Empty when the key
 * has no letter. Parameters: a key from matchKey. Throws nothing; no side effects.
 */
export function looseKey(key: string): string {
  return key.replace(LEADING_NON_LETTERS, "");
}

/**
 * The title stored for a bookmark: its qpdf `title`, or the empty string if that is not a string; then (a) a first
 * code point of category Co followed by whitespace is deleted with the run of whitespace after it (a bullet glyph from
 * a private-use font range); (b) every U+001E becomes U+002D. A private-use code point not followed by whitespace stays:
 * it can be a real character. Placement compares the stored title's key, so a removed bullet need not be on the line.
 *
 * Parameters: the bookmark's `title` field, of any type. Throws nothing; no side effects.
 */
export function storedTitle(title: unknown): string {
  return typeof title === "string" ? title.replace(LEADING_BULLET, "").replaceAll("\u001E", "-") : "";
}

/** A page's byte range [start, end) in the extracted text, excluding the page break that ends it. */
type Page = { start: number; end: number };

/** A non-empty line of a page: the byte offset where it starts, its key, and its loose key. */
type Line = { start: number; key: string; loose: string };

/** A page's non-empty lines in order, the starts of its lines by key and by non-empty loose key, and cached matches. */
type PageIndex = {
  lines: Line[];
  byKey: Map<string, number[]>;
  byLoose: Map<string, number[]>;
  cache: Map<string, number | null>;
};

/** Total inner-loop line comparisons allowed across one document's bookmarks before falling back to page starts. */
const MAX_RUN_STEPS = 250_000;

/** A visit of a qpdf outline entry: its depth (1 for top level) and the placed index of its section's parent. */
type Visit = { node: unknown; depth: number; parent: number | undefined };

/**
 * Derive pdf-poppler@1's sections from qpdf bookmarks (`qpdf --json --json-key=outlines`'s `outlines` array, unchanged).
 *
 * Visits bookmarks in preorder with an explicit stack, so deep nesting cannot overflow the call stack. A bookmark whose
 * `destpageposfrom1` is not an integer from 1 to B + 1 (B page breaks; page B + 1 is the usually empty segment after the
 * last one) makes no section, but its children are still visited at their own depth. Each section gets level =
 * depth capped at 6, the stored title, and the start of its heading line on its target page (headingStart), else the
 * page start. A section whose parent (the nearest ancestor that made a section) targets the same page and starts later
 * takes the parent's start, so a child never sorts before its parent's heading. Sections are then sorted by start;
 * equal starts keep bookmark order (Array.prototype.sort is stable).
 *
 * Parameters: `text` is the extracted text, `outlines` qpdf's array (entries that are not objects are skipped).
 * Returns sections whose starts are line starts on their bookmark's page. Throws nothing; no side effects.
 */
export function bookmarkSections(text: string, outlines: readonly unknown[]): ConvertedSection[] {
  const bytes = Buffer.from(text, "utf8");
  const pages = pageTable(bytes);
  const indexes: (PageIndex | undefined)[] = [];
  const placed: { page: number; section: ConvertedSection }[] = [];
  const budget = { left: MAX_RUN_STEPS };
  const stack: Visit[] = outlines.map((node) => ({ node, depth: 1, parent: undefined })).reverse();
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { node, depth, parent } = item;
    if (!isRecord(node)) continue;
    const target = node.destpageposfrom1;
    const page = typeof target === "number" && Number.isInteger(target) ? target : 0;
    const where = pages[page - 1]; // undefined outside 1..B + 1
    const kids = Array.isArray(node.kids) ? node.kids : [];
    const self = where === undefined ? parent : placed.length;
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], depth: depth + 1, parent: self });
    if (where === undefined) continue;
    const title = storedTitle(node.title);
    const index = indexes[page - 1] ?? indexPage(bytes, where);
    indexes[page - 1] = index;
    let start = headingStart(matchKey(title), index, budget) ?? where.start;
    const up = parent === undefined ? undefined : placed[parent];
    if (up !== undefined && up.page === page && up.section.start > start) start = up.section.start;
    placed.push({ page, section: { level: Math.min(depth, MAX_HEADING_LEVEL), title, start } });
  }
  return placed.map(({ section }) => section).sort((a, b) => a.start - b.start);
}

/**
 * The start of the one line where a title with key `target` begins on its page, or undefined for the page start.
 * A key of fewer than two code points never matches: one character equals bullet glyphs, list letters, footnote marks
 * and table cells. Otherwise candidates come from the first of four tiers that has any: lines whose key is the target;
 * runs of two or more consecutive lines whose keys join to it; lines whose loose key is the loose target; runs whose
 * first line's loose key and the following lines' keys join to it. The loose tiers need a non-empty loose target.
 * The tiers prefer the most literal match: a margin note repeating a heading over two lines does not make the heading's
 * own line ambiguous, and an exact match beats one that ignores a number prefix. Two or more candidates in the tier
 * mean the page start. `page` is the index of the bookmark's target page.
 */
function headingStart(target: string, page: PageIndex, budget: { left: number }): number | undefined {
  if (fewerThanTwoCodePoints(target)) return undefined;
  const cached = page.cache.get(target);
  if (cached !== undefined) return cached ?? undefined;
  const { lines, byKey, byLoose } = page;
  const loose = looseKey(target);
  const candidates =
    nonEmpty(byKey.get(target)) ??
    nonEmpty(runStarts(lines, target, false, budget)) ??
    (loose === "" ? undefined : (nonEmpty(byLoose.get(loose)) ?? nonEmpty(runStarts(lines, loose, true, budget))));
  const resolved = candidates?.length === 1 ? (candidates[0] ?? null) : null;
  page.cache.set(target, resolved);
  return resolved ?? undefined;
}

/**
 * Starts of the lines where a run of two or more consecutive non-empty lines spells `target`: the first line's key
 * (its loose key when `loose`) followed by the following lines' keys, joined. A loose run starts only on a line with a
 * letter; on any other line its empty loose key would repeat the run that starts on the next line. Stops as soon as two
 * starts are found (ambiguous) or the document's step budget runs out.
 */
function runStarts(lines: readonly Line[], target: string, loose: boolean, budget: { left: number }): number[] {
  if (budget.left <= 0) return [];
  const starts: number[] = [];
  for (const [i, line] of lines.entries()) {
    if (--budget.left <= 0) return [];
    const first = loose ? line.loose : line.key;
    if (first === "" || first.length >= target.length || !target.startsWith(first)) continue;
    let length = first.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (--budget.left <= 0) return [];
      const next = lines[j]?.key ?? "";
      if (!target.startsWith(next, length)) break;
      length += next.length;
      if (length === target.length) {
        starts.push(line.start);
        if (starts.length > 1) return starts;
        break;
      }
    }
  }
  return starts;
}

/**
 * Index one page: split it at U+000A (a line starts at the page start or after a newline inside the page) and keep the
 * lines whose key is not empty, so runs skip blank lines. Page bounds sit next to an ASCII form feed or at the ends of
 * the text, so decoding the page alone is exact. One pass over the page's bytes.
 */
function indexPage(bytes: Buffer, page: Page): PageIndex {
  const index: PageIndex = { lines: [], byKey: new Map(), byLoose: new Map(), cache: new Map() };
  let start = page.start;
  for (const text of bytes.toString("utf8", page.start, page.end).split("\n")) {
    const key = matchKey(text);
    if (key !== "") {
      const loose = looseKey(key);
      index.lines.push({ start, key, loose });
      add(index.byKey, key, start);
      if (loose !== "") add(index.byLoose, loose, start);
    }
    start += Buffer.byteLength(text) + 1;
  }
  return index;
}

/** Append a line start to the list under key: equal lines are separate candidates. */
function add(map: Map<string, number[]>, key: string, start: number): void {
  const starts = map.get(key);
  if (starts === undefined) map.set(key, [start]);
  else starts.push(start);
}

/** The list if it has any entries, else undefined, so tiers chain with `??`. */
function nonEmpty(list: number[] | undefined): number[] | undefined {
  return list !== undefined && list.length > 0 ? list : undefined;
}

/** True for strings of zero or one code point (a supplementary code point is two UTF-16 units). */
function fewerThanTwoCodePoints(text: string): boolean {
  return text.length < 2 || (text.length === 2 && (text.codePointAt(0) ?? 0) > 0xffff);
}

/**
 * Split the extracted text's UTF-8 bytes at pages.ts's page breaks, including the usually empty segment after the last
 * break as a page, so page B + 1 exists. One pass, O(text length).
 */
function pageTable(bytes: Uint8Array): Page[] {
  const pages: Page[] = [];
  let start = 0;
  for (const end of pageBreaks(bytes)) {
    pages.push({ start, end });
    start = end + 1;
  }
  pages.push({ start, end: bytes.byteLength });
  return pages;
}
