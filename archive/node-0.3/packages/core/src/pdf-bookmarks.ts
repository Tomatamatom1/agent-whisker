// Where pdf-poppler@1 starts the section of each PDF bookmark: at the one line (or run of lines) of its target page
// that shows its title. Anything ambiguous or missing starts at the page start, because a wrong line is worse than the
// top of the right page.
// These rules are part of format v1: any change to an output changes outline and version hashes.

import { type ConvertedSection, MAX_HEADING_LEVEL } from "./extract.ts";
import { pageBreaks } from "./pages.ts";
import { isPlainObject as isRecord } from "./validation.ts";

/** Spelled out rather than `\s` so the set cannot move with a newer Unicode version. */
const WHITESPACE = /[\t-\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]/gu;

/** A bullet glyph from a private-use font range. */
const LEADING_BULLET = /^\p{Co}[\t-\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+/u;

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

const LEADING_NON_LETTERS = /^\P{L}+/u;

/**
 * Bookmark titles can carry U+001E where the PDF shows a hyphen. Deleting all whitespace makes letter-spaced, CJK and
 * wrapped headings compare equal. The final-sigma fold must follow the lowercasing: lowercasing itself turns a capital
 * sigma at the end of a word into U+03C2.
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

/** Drops section numbers, list labels and bullets: `looseKey(matchKey("3.2 Linear Maps"))` is `linearmaps`. */
export function looseKey(key: string): string {
  return key.replace(LEADING_NON_LETTERS, "");
}

/**
 * A private-use code point not followed by whitespace stays: it can be a real character. Placement compares the stored
 * title's key, so a removed bullet need not be on the line.
 */
export function storedTitle(title: unknown): string {
  return typeof title === "string" ? title.replace(LEADING_BULLET, "").replaceAll("\u001E", "-") : "";
}

/** Excludes the page break that ends it. */
type Page = { start: number; end: number };

type Line = { start: number; key: string; loose: string };

type PageIndex = {
  lines: Line[];
  byKey: Map<string, number[]>;
  byLoose: Map<string, number[]>;
  cache: Map<string, number | null>;
};

/** Total inner-loop line comparisons allowed across one document's bookmarks before falling back to page starts. */
const MAX_RUN_STEPS = 250_000;

/** `parent` is the placed index of the nearest ancestor that made a section. */
type Visit = { node: unknown; depth: number; parent: number | undefined };

/**
 * An explicit stack, so deep nesting cannot overflow the call stack. A bookmark off the page table makes no section,
 * but its children are still visited. A child on its parent's page never starts before the parent's heading.
 * Equal starts keep bookmark order (Array.prototype.sort is stable).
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
 * A key of fewer than two code points never matches: one character equals bullet glyphs, list letters, footnote marks
 * and table cells. The tiers prefer the most literal match: a margin note repeating a heading over two lines does not
 * make the heading's own line ambiguous, and an exact match beats one that ignores a number prefix.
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
 * A loose run starts only on a line with a letter; on any other line its empty loose key would repeat the run that
 * starts on the next line.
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

/** Page bounds sit next to an ASCII form feed or at the ends of the text, so decoding the page alone is exact. */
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

/** Equal lines are separate candidates. */
function add(map: Map<string, number[]>, key: string, start: number): void {
  const starts = map.get(key);
  if (starts === undefined) map.set(key, [start]);
  else starts.push(start);
}

/** Undefined for an empty list, so tiers chain with `??`. */
function nonEmpty(list: number[] | undefined): number[] | undefined {
  return list !== undefined && list.length > 0 ? list : undefined;
}

function fewerThanTwoCodePoints(text: string): boolean {
  return text.length < 2 || (text.length === 2 && (text.codePointAt(0) ?? 0) > 0xffff);
}

/** The usually empty segment after the last break is a page too: bookmarks can target it. */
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
