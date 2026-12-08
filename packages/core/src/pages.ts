// The only definition of a PDF page break, mapping extracted-text offsets to physical pages (1-based, not printed
// numbers) and back.
//
// pdftotext (no -layout) ends each page's text with a newline and then a form feed (0x0C); a page without text is a
// lone form feed. A form feed can also be text inside a page, written for a glyph whose Unicode text includes U+000C (a
// glyph named uni0000000c gives U+0000 U+000C). So a form feed is a page break only at the start of the text or
// directly after a newline or another page break.
// In UTF-8, 0x0C and 0x0A are only ever those characters, so bytes are scanned without decoding.

/** Inclusive. */
export type PageSpan = [number, number];

const FORM_FEED = 0x0c;
const NEWLINE = 0x0a;

/** A form feed that a glyph puts at the very start of a line cannot be told from a page break and counts as one. */
export function pageBreaks(text: Uint8Array): number[] {
  const breaks: number[] = [];
  for (let at = text.indexOf(FORM_FEED); at !== -1; at = text.indexOf(FORM_FEED, at + 1)) {
    if (at === 0 || text[at - 1] === NEWLINE || breaks.at(-1) === at - 1) breaks.push(at);
  }
  return breaks;
}

/** pdftotext also ends the final page with a form feed, so text after the last break is usually blank. */
export function pageCount(text: Uint8Array, breaks: readonly number[]): number {
  const last = breaks.at(-1);
  if (last === undefined) return 1;
  for (let at = last + 1; at < text.byteLength; at++) {
    if (!isBlank(text[at])) return breaks.length + 1;
  }
  return breaks.length;
}

/**
 * Leading and trailing blanks are ignored, so a block starting with the previous page's break starts on the page of its
 * content.
 */
export function pagesOf(text: Uint8Array, breaks: readonly number[], start: number, end: number): PageSpan {
  let first = start;
  while (first < end && isBlank(text[first])) first++;
  let last = end;
  while (last > first && isBlank(text[last - 1])) last--;
  if (first === last) {
    const page = pageAt(breaks, start);
    return [page, page];
  }
  return [pageAt(breaks, first), pageAt(breaks, last - 1)];
}

/** Excludes the page breaks; both endpoints are character boundaries. */
export function pageBounds(
  text: Uint8Array,
  breaks: readonly number[],
  page: number,
): { start: number; end: number } | null {
  if (!Number.isSafeInteger(page) || page < 1 || page > pageCount(text, breaks)) return null;
  const before = breaks[page - 2];
  return { start: before === undefined ? 0 : before + 1, end: breaks[page - 1] ?? text.byteLength };
}

function pageAt(breaks: readonly number[], offset: number): number {
  let low = 0;
  let high = breaks.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((breaks[middle] ?? 0) < offset) low = middle + 1;
    else high = middle;
  }
  return low + 1;
}

function isBlank(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === FORM_FEED;
}
