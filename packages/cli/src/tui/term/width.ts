// Display width of terminal text: grapheme clusters (Intl.Segmenter), East Asian Wide and Fullwidth as two columns,
// emoji sequences as two, combining marks and format characters as none, and East Asian Ambiguous characters
// (◆◇◎●◯ ─│ and the like) as the width the terminal was measured to draw them (term.ts asks it with a cursor
// position report). sliceColumns never cuts a wide character in half: a cluster crossing an edge becomes a space.
// Imports nothing but the language itself, so the kernel under term/ stays free of the product.

/** How wide this terminal draws East Asian Ambiguous characters: 1 (most terminals) or 2 (CJK-configured ones). */
export type Ambiguous = 1 | 2;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}\u200B]+$/u;
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;

/** East Asian Wide and Fullwidth ranges (Unicode 16, merged), sorted, as [first, last] code points. */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x231a, 0x231b],
  [0x2329, 0x232a],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe10, 0xfe19],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x16fe0, 0x16fe4],
  [0x17000, 0x18cff],
  [0x1b000, 0x1b2ff],
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f200, 0x1f251],
  [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f7e0, 0x1f7eb],
  [0x1f90c, 0x1f9ff],
  [0x1fa70, 0x1faff],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];

/** East Asian Ambiguous ranges that this interface draws or that commonly appear in text, as [first, last]. */
const AMBIGUOUS: readonly (readonly [number, number])[] = [
  [0x00a1, 0x00a1],
  [0x00a7, 0x00a8],
  [0x00b0, 0x00b4],
  [0x00b6, 0x00ba],
  [0x00bc, 0x00bf],
  [0x00d7, 0x00d7],
  [0x00f7, 0x00f7],
  [0x0391, 0x03a9],
  [0x03b1, 0x03c9],
  [0x0401, 0x0451],
  [0x2010, 0x2010],
  [0x2013, 0x2016],
  [0x2018, 0x2019],
  [0x201c, 0x201d],
  [0x2020, 0x2022],
  [0x2024, 0x2027],
  [0x2030, 0x2030],
  [0x2032, 0x2033],
  [0x2035, 0x2035],
  [0x203b, 0x203b],
  [0x2103, 0x2103],
  [0x2116, 0x2116],
  [0x2121, 0x2122],
  [0x2160, 0x216b],
  [0x2190, 0x2199],
  [0x21d2, 0x21d2],
  [0x21d4, 0x21d4],
  [0x2200, 0x22ff],
  [0x2460, 0x24e9],
  [0x24eb, 0x254b],
  [0x2550, 0x2573],
  [0x2580, 0x258f],
  [0x2592, 0x2595],
  [0x25a0, 0x25a1],
  [0x25a3, 0x25a9],
  [0x25b2, 0x25b3],
  [0x25b6, 0x25b7],
  [0x25bc, 0x25bd],
  [0x25c0, 0x25c1],
  [0x25c6, 0x25c8],
  [0x25cb, 0x25cb],
  [0x25ce, 0x25d1],
  [0x25e2, 0x25e5],
  [0x25ef, 0x25ef],
  [0x2605, 0x2606],
  [0x2609, 0x2609],
  [0x260e, 0x260f],
  [0x261c, 0x261c],
  [0x261e, 0x261e],
  [0x2640, 0x2640],
  [0x2642, 0x2642],
  [0x2660, 0x2661],
  [0x2663, 0x2665],
  [0x2667, 0x266a],
  [0x266c, 0x266d],
  [0x266f, 0x266f],
  [0x2713, 0x2713],
  [0x2715, 0x2715],
  [0x273d, 0x273d],
  [0x2776, 0x277f],
  [0x2b56, 0x2b59],
  [0x3248, 0x324f],
  [0xfffd, 0xfffd],
];

function inRanges(cp: number, ranges: readonly (readonly [number, number])[]): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid] as readonly [number, number];
    if (cp < range[0]) hi = mid - 1;
    else if (cp > range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** The columns one grapheme cluster takes: 0, 1 or 2. Control characters count 0 (sanitize removes them first). */
function clusterWidth(cluster: string, ambiguous: Ambiguous): 0 | 1 | 2 {
  const cp = cluster.codePointAt(0) ?? 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp < 0x7f) return 1;
  if (ZERO.test(cluster)) return 0;
  if (cluster.includes("\uFE0F") && EMOJI.test(cluster)) return 2;
  if (cluster.length > 1 && EMOJI.test(cluster) && (EMOJI_PRESENTATION.test(cluster) || cluster.includes("\u200D")))
    return 2;
  if (inRanges(cp, WIDE)) return 2;
  if (inRanges(cp, AMBIGUOUS)) return ambiguous;
  return 1;
}

/** The grapheme clusters of text with their widths. */
export function clusters(text: string, ambiguous: Ambiguous): { text: string; width: 0 | 1 | 2 }[] {
  const out: { text: string; width: 0 | 1 | 2 }[] = [];
  for (const { segment } of segmenter.segment(text))
    out.push({ text: segment, width: clusterWidth(segment, ambiguous) });
  return out;
}

/** The columns text takes on this terminal. */
export function displayWidth(text: string, ambiguous: Ambiguous): number {
  // ASCII fast path: most of what an interface draws.
  if (/^[ -~]*$/u.test(text)) return text.length;
  let width = 0;
  for (const { segment } of segmenter.segment(text)) width += clusterWidth(segment, ambiguous);
  return width;
}

/**
 * The part of text from column start, width columns wide at most. A wide cluster crossing either edge becomes a
 * space, so the result never holds half a character; it may be narrower than width when text ends first.
 */
export function sliceColumns(text: string, start: number, width: number, ambiguous: Ambiguous): string {
  let col = 0;
  let out = "";
  const end = start + width;
  for (const { segment } of segmenter.segment(text)) {
    const w = clusterWidth(segment, ambiguous);
    const next = col + w;
    if (next <= start) {
      col = next;
      if (w === 0 && col > start) out += segment;
      continue;
    }
    if (col < start) {
      out += " ".repeat(next - start);
      col = next;
      continue;
    }
    if (next > end) {
      if (col < end) out += " ".repeat(end - col);
      break;
    }
    out += segment;
    col = next;
  }
  return out;
}

/** text cut or padded with spaces to exactly width columns; a cut text ends in `…` when ellipsis is true. */
export function fit(text: string, width: number, ambiguous: Ambiguous, ellipsis = true): string {
  if (width <= 0) return "";
  const have = displayWidth(text, ambiguous);
  if (have <= width) return text + " ".repeat(width - have);
  // `…` is itself East Asian Ambiguous: two columns on a terminal that draws those wide.
  const mark = displayWidth("…", ambiguous);
  if (!ellipsis || width <= mark) return pad(sliceColumns(text, 0, width, ambiguous), width, ambiguous);
  const cut = sliceColumns(text, 0, width - mark, ambiguous);
  return pad(`${cut}…`, width, ambiguous);
}

/** text padded with spaces on the right to width columns (unchanged when it is already as wide or wider). */
function pad(text: string, width: number, ambiguous: Ambiguous): string {
  const have = displayWidth(text, ambiguous);
  return have >= width ? text : text + " ".repeat(width - have);
}

/**
 * text broken into lines of at most width columns: at spaces when a word fits, inside a word (between clusters,
 * never inside one) when it does not; CJK text breaks between any two characters. Newlines in text start new lines.
 */
export function wrap(text: string, width: number, ambiguous: Ambiguous): string[] {
  if (width <= 0) return [];
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    let lineWidth = 0;
    let lastSpace = -1;
    for (const { segment } of segmenter.segment(paragraph)) {
      const w = clusterWidth(segment, ambiguous);
      if (lineWidth + w > width) {
        if (segment !== " " && lastSpace > 0) {
          const head = line.slice(0, lastSpace);
          const tail = line.slice(lastSpace + 1);
          lines.push(head);
          line = tail;
          lineWidth = displayWidth(tail, ambiguous);
        } else {
          lines.push(line);
          line = "";
          lineWidth = 0;
        }
        lastSpace = -1;
        if (segment === " ") continue;
      }
      if (segment === " ") lastSpace = line.length;
      line += segment;
      lineWidth += w;
    }
    lines.push(line);
  }
  return lines;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what sanitize replaces.
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu;

/**
 * Untrusted text made safe to draw: C0, C1 and DEL control characters and the bidirectional overrides and isolates
 * become `?`, a tab a space, CR LF and a lone CR a newline. Newlines are kept for the wrapping views (a session's
 * entries, a claim) to break lines at; a row that draws text on one line shows each as a space (screen.ts). So a
 * session's text, a claim, a gap's command or a file name can never move the cursor, set the clipboard (OSC 52),
 * retitle the window, reset the terminal or reverse how a path reads. Lone surrogates become U+FFFD. Pure.
 */
export function sanitize(text: string): string {
  return String(text).toWellFormed().replace(/\r\n?/gu, "\n").replace(/\t/gu, " ").replace(CONTROL, "?");
}
