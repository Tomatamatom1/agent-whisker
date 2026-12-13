import { clipBytes } from "./extract.ts";
import { identifierForms, quotedPhrase } from "./tokenize.ts";

export function densestStart(text: string, queries: readonly string[], span: number): number {
  return densestWord(text, queries, span)?.at ?? 0;
}

type Match = { at: number; length: number };

const WORD_PART = /[[\p{L}\p{M}\p{N}_]--[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]]/v;

function insideWord(text: string | readonly string[], at: number): boolean {
  return WORD_PART.test(text[at - 1] ?? "") && WORD_PART.test(text[at] ?? "");
}

function nextWord(text: string, word: string, from = 0): number {
  for (let at = text.indexOf(word, from); at >= 0; at = text.indexOf(word, at + 1)) {
    if (!insideWord(text, at) && !insideWord(text, at + word.length)) return at;
  }
  return -1;
}

function fold(text: string): string {
  const lower = text.toLowerCase().replaceAll("_", " ");
  return /[[\p{Script=Latin}\p{M}]--\p{ASCII}]/v.test(lower)
    ? lower
        .normalize("NFD")
        .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
        .normalize("NFC")
    : lower;
}

let graphemes: Intl.Segmenter | undefined;

/** Map normalized UTF-16 offsets back to code points in the original, including expansions such as ﬂ → fl. */
function offsets(text: string, normalized: string, folded: string) {
  if (
    normalized.length === folded.length &&
    (text === normalized || /^[\x20-\x7E\s\u4E00-\u9FFF\uFF01-\uFF5E]+$/u.test(text))
  ) {
    if (!/[\u{10000}-\u{10FFFF}]/u.test(text)) return (unit: number) => unit;
    const points = new Uint32Array(text.length);
    let point = 0;
    let unit = 0;
    for (const char of text) {
      points[unit++] = point;
      if (char.length === 2) points[unit++] = point;
      point++;
    }
    return (unit: number) => points[unit] ?? 0;
  }
  const starts = new Uint32Array(folded.length);
  const ends = new Uint32Array(folded.length);
  let point = 0;
  let unit = 0;
  graphemes ??= new Intl.Segmenter("und", { granularity: "grapheme" });
  for (const { segment } of graphemes.segment(text)) {
    const next =
      unit + (segment.length === 1 && segment.charCodeAt(0) < 128 ? 1 : fold(segment.normalize("NFKC")).length);
    starts.fill(point, unit, next);
    point += Array.from(segment).length;
    ends.fill(point - 1, unit, next);
    unit = next;
  }
  return (unit: number, end = false) => (end ? ends : starts)[unit] ?? 0;
}

/** Earliest word opening a span containing the most distinct query words. */
export function densestWord(text: string, queries: readonly string[], span: number): Match | null {
  if (!queries.length || !text) return null;
  const normalized = text.normalize("NFKC");
  const folded = fold(normalized);
  const words = new Set<string>();
  for (const query of queries) {
    const raw = query.normalize("NFKC").trim();
    const phrase = fold(quotedPhrase(raw) ?? "");
    if (phrase && nextWord(folded, phrase) >= 0) {
      words.add(phrase);
      continue;
    }
    for (const block of raw.split(/\s+/u)) {
      const forms = identifierForms(block);
      const found = forms.length > 1 && forms.map(fold).find((form) => nextWord(folded, form) >= 0);
      if (found) words.add(found);
      else for (const word of fold(block).split(/[\s\p{P}\p{S}]+/u)) if (word) words.add(word);
    }
  }
  const locate = (words: Iterable<string>) => {
    const hits = [];
    for (const word of words) {
      const unit = nextWord(folded, word);
      if (unit >= 0) hits.push({ word, unit });
    }
    return hits;
  };
  let hits = locate(words);
  if (!hits.length) {
    const stems = [...words]
      .map((word) => Array.from(word))
      .filter((chars) => chars.length > 2 && !WORD_PART.test(chars[0] ?? ""));
    hits = locate(stems.map((chars) => chars.slice(0, 2).join("")));
  }
  if (!hits.length) return null;
  const pointAt = offsets(text, normalized, folded);
  const match = (unit: number, word: string) => {
    const at = pointAt(unit);
    return { at, length: pointAt(unit + word.length - 1, true) - at + 1 };
  };
  const first = hits.reduce((a, b) => (pointAt(a.unit) <= pointAt(b.unit) ? a : b));
  const start = pointAt(first.unit);
  if (span <= 0 || hits.every(({ unit }) => pointAt(unit) < start + span)) return match(first.unit, first.word);

  // Each occurrence votes for window starts in [at - span + 1, at]. Merge overlapping votes of the same word.
  const votes = new Int32Array(text.length + 1);
  const lengths = new Uint32Array(text.length);
  for (const { word, unit } of hits) {
    let next = 0;
    for (let pos = unit; pos >= 0; pos = nextWord(folded, word, pos + word.length)) {
      const at = pointAt(pos);
      const from = Math.max(next, at - span + 1);
      votes[from] = (votes[from] ?? 0) + 1;
      votes[at + 1] = (votes[at + 1] ?? 0) - 1;
      next = at + 1;
      if (!lengths[at]) lengths[at] = pointAt(pos + word.length - 1, true) - at + 1;
    }
  }
  let best = start;
  let count = 0;
  let most = 0;
  for (let at = 0; at < lengths.length; at++) {
    count += votes[at] ?? 0;
    if (lengths[at] && count > most) {
      best = at;
      most = count;
      if (most === hits.length) break;
    }
  }
  return { at: best, length: lengths[best] ?? 0 };
}

const EXCERPT_LEAD_BYTES = 40;
const ELLIPSIS_BYTES = 3;

/** Open near the densest match. Return null if the byte budget cannot hold the matched word. */
export function excerptWithin(
  text: string,
  queries: readonly string[],
  maxBytes: number,
  wholeWords = false,
): string | null {
  const total = Buffer.byteLength(text);
  if (total <= maxBytes) return text;
  if (maxBytes === 0) return null;
  const points = Array.from(text);
  const sizes = points.map((point) => Buffer.byteLength(point));
  const lead = Math.min(EXCERPT_LEAD_BYTES, Math.floor(maxBytes / 5));
  const word = densestWord(text, queries, Math.floor(((maxBytes - lead) * points.length) / total));
  const clipped = (from: number, budget: number) => {
    const head = clipBytes(points.slice(from, from + budget).join(""), budget);
    if (!wholeWords) return head;
    const end = from + Array.from(head).length;
    let stop = end;
    while (stop > from && insideWord(points, stop)) stop--;
    return stop === end ? head : points.slice(from, stop).join("");
  };
  if (word === null) return clipped(0, maxBytes);
  let wordBytes = 0;
  for (let i = word.at; i < word.at + word.length; i++) wordBytes += sizes[i] ?? 0;
  const room = maxBytes - wordBytes - (word.at === 0 ? 0 : ELLIPSIS_BYTES);
  if (room < 0) return null;
  let start = word.at;
  let before = 0;
  while (start > 0 && before + (sizes[start - 1] ?? 0) <= Math.min(lead, room)) {
    start--;
    before += sizes[start] ?? 0;
  }
  let tail = 0;
  for (let i = start; i < points.length; i++) tail += sizes[i] ?? 0;
  while (start > 0 && tail + (sizes[start - 1] ?? 0) <= maxBytes - ELLIPSIS_BYTES) {
    start--;
    tail += sizes[start] ?? 0;
  }
  if (start === 0) return clipped(0, maxBytes);
  if (wholeWords) {
    while (start < word.at && insideWord(points, start)) start++;
    while (start < word.at && points[start] === " ") start++;
  }
  return `…${clipped(start, maxBytes - ELLIPSIS_BYTES)}`;
}
