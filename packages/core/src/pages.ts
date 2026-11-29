// Find the page breaks in PDF text and map extracted-text offsets and ranges to physical PDF pages, and pages to byte ranges.
// This is the only definition of a page break: search, page reads, catalog and bookmark placement (pdf-bookmarks.ts) all use it.
//
// pdftotext (no -layout) ends each page's text with a newline and then writes a form feed \f (0x0C); a page without text
// is a lone form feed. Ingestion keeps the text verbatim. A form feed can also be text inside a page, written for a glyph
// whose Unicode text has several characters including U+000C (a glyph named uni0000000c gives U+0000 U+000C). So a
// form feed is a page break only at the start of the text or directly after a newline or another page break.
// An offset's page is one plus the count of page breaks before it. Pages are 1-based physical pages, not printed numbers.
// In UTF-8, 0x0C and 0x0A are only ever those characters (multibyte sequences use bytes >= 0x80), so scan bytes without decoding.
//
// Only documents whose extractor has pages (extractors.ts's hasPages) have them; search.ts, grep.ts and library-read.ts check that first.
// All functions are pure: no database or file reads.

/** Inclusive 1-based page span [first, last]; equal endpoints for a range within one page. */
export type PageSpan = [number, number];

const FORM_FEED = 0x0c;
const NEWLINE = 0x0a;

/**
 * Ascending byte offsets of the page breaks in extracted PDF text; compute once per text and share across functions.
 * A page break is a form feed at offset 0 or directly after a newline or another page break. Any other form feed is
 * text inside its page. A form feed that a glyph puts at the very start of a line cannot be told from a page break and
 * counts as one.
 */
export function pageBreaks(text: Uint8Array): number[] {
  const breaks: number[] = [];
  for (let at = text.indexOf(FORM_FEED); at !== -1; at = text.indexOf(FORM_FEED, at + 1)) {
    if (at === 0 || text[at - 1] === NEWLINE || breaks.at(-1) === at - 1) breaks.push(at);
  }
  return breaks;
}

/**
 * Count pages: the page-break count, plus one if non-whitespace follows the final page break.
 * pdftotext also terminates the final page with a form feed, so usually no extra page is needed.
 * Text with no page breaks is one page.
 */
export function pageCount(text: Uint8Array, breaks: readonly number[]): number {
  const last = breaks.at(-1);
  if (last === undefined) return 1;
  for (let at = last + 1; at < text.byteLength; at++) {
    if (!isBlank(text[at])) return breaks.length + 1;
  }
  return breaks.length;
}

/**
 * Pages spanned by [start, end), ignoring leading/trailing whitespace and form feeds: a block starting with
 * the previous page's page break starts on the page containing its actual content.
 * For whitespace-only or empty ranges, both endpoints are start's page. Caller ensures 0 <= start <= end <= text.byteLength.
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

/**
 * Byte range [start, end) for the 1-based page, between page breaks and excluding them; null outside 1..pageCount.
 * Form feeds inside the page are part of the range. Both endpoints are character boundaries: 0, end of text, or
 * adjacent to a page break.
 */
export function pageBounds(
  text: Uint8Array,
  breaks: readonly number[],
  page: number,
): { start: number; end: number } | null {
  if (!Number.isSafeInteger(page) || page < 1 || page > pageCount(text, breaks)) return null;
  const before = breaks[page - 2];
  return { start: before === undefined ? 0 : before + 1, end: breaks[page - 1] ?? text.byteLength };
}

/** Page at offset: one plus the count of page breaks strictly before it. Binary search requires ascending breaks. */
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

/** Space, tab, newline, carriage return, or form feed. */
function isBlank(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d || byte === FORM_FEED;
}
