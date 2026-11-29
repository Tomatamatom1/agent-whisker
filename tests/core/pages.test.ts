// Page breaks in PDF text: which form feeds end a page, page counts, page lookup by byte offset, and page byte ranges.
// All texts are synthetic and shaped like `pdftotext -enc UTF-8` output: every page ends with its last newline and then
// a form feed, and a page without text is a lone form feed. Form feeds elsewhere come from glyph text inside a page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { pageBounds, pageBreaks, pageCount, pagesOf } from "../../packages/core/src/pages.ts";

const encoder = new TextEncoder();

/** UTF-8 byte offset of the first occurrence of part in text. */
function byteAt(text: string, part: string): number {
  const index = text.indexOf(part);
  assert.ok(index >= 0, `${JSON.stringify(part)} is not in the text`);
  return Buffer.byteLength(text.slice(0, index));
}

/** Text of the 1-based page by pageBounds, or null when the page does not exist. */
function pageText(text: string, page: number): string | null {
  const bytes = encoder.encode(text);
  const bounds = pageBounds(bytes, pageBreaks(bytes), page);
  return bounds === null ? null : Buffer.from(bytes.subarray(bounds.start, bounds.end)).toString("utf8");
}

/** Join page texts the way pdftotext does: a form feed after each page. */
const pdfText = (pages: readonly string[]): string => pages.map((page) => `${page}\f`).join("");

/** What pdftotext 26.03 writes for a glyph named uni0000000c (two UTF-16 units, U+0000 and U+000C): */
const GLYPH = "\u0000\f";

test("a form feed after U+0000 inside a page is page text, at the start, middle or end of the page", () => {
  const pages = {
    start: `${GLYPH}Figure axis label.\nCaption below the figure.\n\n`,
    middle: `Figure axis ${GLYPH}label.\nCaption below the figure.\n\n`,
    end: `Figure axis label.\nCaption below the figure.${GLYPH}\n\n`,
  };
  for (const [where, two] of Object.entries(pages)) {
    const text = pdfText(["Page one.\n\n", two, "Page three.\n\n"]);
    const bytes = encoder.encode(text);
    const breaks = pageBreaks(bytes);
    const ends: number[] = [];
    for (let at = text.indexOf("\n\f"); at !== -1; at = text.indexOf("\n\f", at + 1)) ends.push(at + 1);
    assert.equal(ends.length, 3, where);
    assert.deepEqual(breaks, ends, `${where}: only the form feeds that end a page`);
    assert.equal(pageCount(bytes, breaks), 3, where);
    assert.equal(pageText(text, 1), "Page one.\n\n", where);
    assert.equal(pageText(text, 2), two, `${where}: page two is whole`);
    assert.equal(pageText(text, 3), "Page three.\n\n", where);
    assert.equal(pageText(text, 4), null, where);
  }
});

test("a byte offset before or after a form feed inside a page is on the same page", () => {
  const two = `Garnet before the figure ${GLYPH}zircon after it.\n\n`;
  const text = pdfText(["Quartz on page one.\n\n", two, "Obsidian on page three.\n\n"]);
  const bytes = encoder.encode(text);
  const breaks = pageBreaks(bytes);
  const span = (word: string): [number, number] => [byteAt(text, word), byteAt(text, word) + word.length];
  assert.deepEqual(pagesOf(bytes, breaks, ...span("Garnet")), [2, 2], "before the glyph");
  assert.deepEqual(pagesOf(bytes, breaks, ...span("zircon")), [2, 2], "after the glyph");
  assert.deepEqual(pagesOf(bytes, breaks, byteAt(text, "Garnet"), byteAt(text, "after it.") + 9), [2, 2], "across it");
  assert.deepEqual(pagesOf(bytes, breaks, ...span("Obsidian")), [3, 3], "the next page keeps its number");
  assert.deepEqual(pagesOf(bytes, breaks, byteAt(text, "Quartz"), byteAt(text, "zircon")), [1, 2]);
  // An empty range at the in-page form feed itself is on that page too.
  const feed = byteAt(text, GLYPH) + 1;
  assert.deepEqual(pagesOf(bytes, breaks, feed, feed), [2, 2]);
});

// Other ways pdftotext 26.03 writes a form feed inside a page, measured on synthetic PDFs: a glyph named uni0041000c
// (letter, then form feed), an /ActualText span containing a form feed, and the U+0000 U+000C pair reversed inside a
// right-to-left run. None follows a newline, so none is a page break.
test("a form feed inside a page without U+0000 before it is page text too", () => {
  for (const two of [
    "gammaA\f delta\n\n",
    "Before\nX\fY\n\n",
    "\u202b\u05d1\u05d0\f\u0000\u05d1\u05d0\u202c\n\n",
    "two in a row x\f\f y\n\n",
  ]) {
    const text = pdfText(["Page one.\n\n", two, "Page three.\n\n"]);
    const bytes = encoder.encode(text);
    assert.equal(pageCount(bytes, pageBreaks(bytes)), 3, JSON.stringify(two));
    assert.equal(pageText(text, 2), two);
  }
});

test("in ordinary multi-page text every form feed after a newline or a page break ends a page", () => {
  // Page three has no text, so its form feed follows page two's; a PDF whose first page has no text starts with one.
  const text = pdfText(["One.\n\n", "Two.\nMore of two.\n\n", "", "Four.\n\n"]);
  const bytes = encoder.encode(text);
  const breaks = pageBreaks(bytes);
  assert.equal(breaks.length, 4);
  assert.equal(pageCount(bytes, breaks), 4);
  assert.deepEqual(
    [1, 2, 3, 4].map((page) => pageText(text, page)),
    ["One.\n\n", "Two.\nMore of two.\n\n", "", "Four.\n\n"],
  );
  assert.deepEqual(pagesOf(bytes, breaks, byteAt(text, "Four"), bytes.byteLength), [4, 4]);
  const blankFirst = encoder.encode(pdfText(["", "Two.\n\n"]));
  assert.deepEqual(pageBreaks(blankFirst), [0, 7]);
  assert.equal(pageCount(blankFirst, pageBreaks(blankFirst)), 2);
  // Text after the final form feed is one more page; whitespace there is not.
  const tail = encoder.encode("One.\n\n\fTwo without its form feed.\n");
  assert.equal(pageCount(tail, pageBreaks(tail)), 2);
  const blankTail = encoder.encode("One.\n\n\f\n");
  assert.equal(pageCount(blankTail, pageBreaks(blankTail)), 1);
});

test("text without a form feed is one page", () => {
  const text = "Only page, with U+0000 \u0000 but no form feed.\n";
  const bytes = encoder.encode(text);
  const breaks = pageBreaks(bytes);
  assert.deepEqual(breaks, []);
  assert.equal(pageCount(bytes, breaks), 1);
  assert.equal(pageText(text, 1), text);
  assert.equal(pageText(text, 2), null);
  assert.deepEqual(pagesOf(bytes, breaks, 0, bytes.byteLength), [1, 1]);
});
