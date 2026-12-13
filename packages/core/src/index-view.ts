// The view only inserts, never inside a stored token, so every query that matched the stored chunk still matches its
// view. Every scan is linear, because a converted document can hold megabytes of adversarial text.

/** Stored as index_meta's view_rev. Bump it whenever an operator, a guard, a threshold or the driver changes. */
export const INDEX_VIEW_REV = "v4";

type ViewOperator = "spaced-han" | "line-hyphens" | "tex-ligatures" | "invisible-breaks" | "small-caps";

export type ViewProfile = {
  texSignatureHits: number;
  texLigatures: boolean;
  smallCapsPairs: number;
  smallCaps: boolean;
};

/** word is written surrounded by single spaces; position is a UTF-16 index into the chunk. */
type ViewInsertion = { position: number; word: string; operator: ViewOperator };

// Signature hits needed before tex-ligatures may fire. Damaged documents measure 9 or more and clean ones 0, so one
// stray match in a clean document repairs nothing.
const TEX_SIGNATURE_MIN_HITS = 5;

// Only ¤ and ¢ count: … and ‡ are common in clean text as an ellipsis and a footnote mark. ASCII letters are required
// because ¤ also stands between math-italic letters. The lookahead keeps hits from consuming each other's letters.
const TEX_SIGNATURE = /[A-Za-z](?=[¤¢] ?[a-z])/g;

// Pairs needed before small-caps may fire: one stray "A COPY" in all-caps prose repairs nothing, while a document
// that sets words in small capitals holds hundreds.
const SMALL_CAPS_MIN_PAIRS = 3;

// pdftotext writes a word set in small capitals as its full-size capital, a space and the small capitals: "W ILD G UARD
// T EST" for WildGuardTest, "R ELATED W ORK" for Related Work. A pair is one capital, a space and two or more capitals,
// with no letter or digit on either side. The scans are linear: a pair starts only where no letter or digit precedes,
// and the capitals it reads never hold another start.
const SMALL_CAPS_PAIR = /(?<![\p{L}\p{N}\p{M}_'’-])[A-Z] ([A-Z]{2,})(?![\p{L}\p{N}\p{M}_'’-])/gu;
const SMALL_CAPS_IGNORED = /^(?:II|III|IV|VI|VII|VIII|IX|XI|XII|PREPRINT)$/;

/** Once per document, not per chunk: the guards must see the whole document. */
export function profileText(text: string): ViewProfile {
  let hits = 0;
  for (const _ of text.matchAll(TEX_SIGNATURE)) hits++;
  let pairs = 0;
  for (const match of text.matchAll(SMALL_CAPS_PAIR)) {
    if (!SMALL_CAPS_IGNORED.test(match[1] ?? "")) pairs++;
  }
  return {
    texSignatureHits: hits,
    texLigatures: hits >= TEX_SIGNATURE_MIN_HITS,
    smallCapsPairs: pairs,
    smallCaps: pairs >= SMALL_CAPS_MIN_PAIRS,
  };
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/** Operators read the stored chunk only and never see each other's output, so their order does not matter. */
export function viewInsertions(chunk: string, profile: ViewProfile): ViewInsertion[] {
  return [
    ...texLigatures(chunk, profile),
    ...invisibleBreaks(chunk),
    ...lineHyphens(chunk),
    ...spacedHan(chunk),
    ...smallCaps(chunk, profile),
  ]
    .filter((insertion) => !insideToken(chunk, insertion.position))
    .sort((a, b) => a.position - b.position);
}

export function indexView(chunk: string, profile: ViewProfile): string {
  const insertions = viewInsertions(chunk, profile);
  if (insertions.length === 0) return chunk;
  const parts: string[] = [];
  let from = 0;
  for (const { position, word } of insertions) {
    parts.push(chunk.slice(from, position), " ", word, " ");
    from = position;
  }
  parts.push(chunk.slice(from));
  return parts.join("");
}

// A character that can continue a token of the FTS tokenizer. unicode61 reads letters, digits and private-use
// characters as token characters and folds diacritics into the letter before them; all marks are included, which can
// only drop a repair, never split a token.
const TOKEN_START = /^[\p{L}\p{N}\p{M}\p{Co}]/u;
const TOKEN_END = /[\p{L}\p{N}\p{M}\p{Co}]$/u;

/**
 * Each side is judged after NFKC, which the tokenizer applies first: U+338F is a symbol but becomes "kg", so a letter
 * before it joins it into one token. Judging each side alone is enough because no canonical composition turns a
 * character that cannot continue a token into one that can.
 */
function insideToken(text: string, position: number): boolean {
  if (position <= 0 || position >= text.length) return false;
  const last = text.charCodeAt(position - 1);
  const pair = last >= 0xdc00 && last <= 0xdfff && position >= 2;
  const before = text.slice(pair ? position - 2 : position - 1, position).normalize("NFKC");
  const after = String.fromCodePoint(text.codePointAt(position) ?? 0).normalize("NFKC");
  return TOKEN_END.test(before) && TOKEN_START.test(after);
}

// ---------------------------------------------------------------------------
// tex-ligatures
// ---------------------------------------------------------------------------

// Old TeX fonts map the ff, fi, fl and ffi ligature glyphs to these characters in the PDF text layer.
const LIGATURES: Readonly<Record<string, string>> = { "¤": "ff", "…": "fi", "‡": "fl", "¢": "ffi" };
const LIGATURE_CHAR = /[¤…‡¢]/g;
const ASCII_LETTER = /^[A-Za-z]$/;
const LOWER_ASCII = /^[a-z]$/;
// What a word-initial ligature character may follow, besides the start of the text: whitespace, an opening bracket
// or an opening quote.
const WORD_START = /^[\s([{"'“‘«]$/u;

/** Linear: a word's left edge never moves back past the end of the previous word. */
function texLigatures(chunk: string, profile: ViewProfile): ViewInsertion[] {
  if (!profile.texLigatures) return [];
  const insertions: ViewInsertion[] = [];
  let done = 0;
  for (const match of chunk.matchAll(LIGATURE_CHAR)) {
    const at = match.index;
    if (at < done || ligatureLength(chunk, at) === 0) continue;
    let start = at;
    while (start > done && ASCII_LETTER.test(chunk[start - 1] ?? "")) start--;
    const pieces = [chunk.slice(start, at)];
    let end = at;
    while (end < chunk.length) {
      const c = chunk[end] ?? "";
      const length = LIGATURES[c] === undefined ? 0 : ligatureLength(chunk, end);
      if (length > 0) {
        pieces.push(LIGATURES[c] ?? "");
        end += length;
      } else if (ASCII_LETTER.test(c)) {
        pieces.push(c);
        end++;
      } else {
        break;
      }
    }
    insertions.push({ position: end, word: pieces.join(""), operator: "tex-ligatures" });
    done = end;
  }
  return insertions;
}

/**
 * 0 when not repairable. After a letter, `¢` may absorb one space, as in `coe¢ cient`; at a word start the letter must
 * follow at once, so a `¢` between two spaces stands alone and is kept.
 */
function ligatureLength(chunk: string, at: number): number {
  const previous = chunk[at - 1];
  const afterLetter = previous !== undefined && ASCII_LETTER.test(previous);
  if (!afterLetter && previous !== undefined && !WORD_START.test(previous)) return 0;
  let next = at + 1;
  if (afterLetter && chunk[at] === "¢" && chunk[next] === " ") next++;
  return LOWER_ASCII.test(chunk[next] ?? "") ? next - at : 0;
}

// ---------------------------------------------------------------------------
// invisible-breaks
// ---------------------------------------------------------------------------

// A run of Latin-script letters joined by soft hyphens (each optionally followed by one line break) or zero-width
// spaces. The lookbehind starts a run only at a word start: without it a long letter run without a break would be
// retried from every position, which is quadratic. Letters and breaks are disjoint, so the rest never backtracks
// more than one run.
const BROKEN_WORD =
  /(?<![\p{L}\p{N}\p{M}])[\p{Script=Latin}&&\p{L}]+(?:(?:\u00AD\n?|\u200B)+[\p{Script=Latin}&&\p{L}]+)+/gv;
const BREAK = /\u00AD\n?|\u200B/g;

/** No document guard: between two letters these characters have no other reading. */
function invisibleBreaks(chunk: string): ViewInsertion[] {
  const insertions: ViewInsertion[] = [];
  for (const match of chunk.matchAll(BROKEN_WORD)) {
    insertions.push({
      position: match.index + match[0].length,
      word: match[0].replace(BREAK, ""),
      operator: "invisible-breaks",
    });
  }
  return insertions;
}

/** Keep the printed fragments and add a joined form only across a single wrapped line. */
function lineHyphens(chunk: string): ViewInsertion[] {
  const words = new Set<string>();
  for (const match of chunk.matchAll(/(?<![\p{L}\p{N}])[A-Za-z]{2,}[-‐][ \t]*\n[ \t]*[a-z]{2,}(?![\p{L}\p{N}])/gu))
    words.add(match[0].replace(/[-‐]\s+/u, ""));
  return [...words].map((word) => ({ position: chunk.length, word, operator: "line-hyphens" }));
}

function spacedHan(chunk: string): ViewInsertion[] {
  const words = new Set<string>();
  for (const [run] of chunk.matchAll(/\p{Script=Han}(?:[ \u3000]\p{Script=Han}){2,}/gu))
    words.add(run.replace(/[ \u3000]/gu, ""));
  return [...words].map((word) => ({ position: chunk.length, word, operator: "spaced-han" }));
}

// ---------------------------------------------------------------------------
// small-caps
// ---------------------------------------------------------------------------

// A run: an optional all-caps word just before the first pair (AGENT B ENCH), then pairs separated by single spaces.
// Hyphens, underscores, apostrophes and combining marks keep compound or inflected words (A POST-COMPLETION, USER'S)
// from matching at their join.
const SMALL_CAPS_RUN =
  /(?<![\p{L}\p{N}\p{M}_'’-])(?:([A-Z]{2,}) )?([A-Z] [A-Z]{2,}(?: [A-Z] [A-Z]{2,})*)(?![\p{L}\p{N}\p{M}_'’-])/gu;
const SMALL_CAPS_WINDOW = 4;

/**
 * Appends at the chunk end, so no stored adjacent phrase is split, every pair joined (WILD, GUARD, TEST) and every
 * joined window of consecutive words (WILDGUARD, GUARDTEST, WILDGUARDTEST, AGENTBENCH).
 */
function smallCaps(chunk: string, profile: ViewProfile): ViewInsertion[] {
  if (!profile.smallCaps) return [];
  const joined = new Set<string>();
  for (const match of chunk.matchAll(SMALL_CAPS_RUN)) {
    const [, leading, pairs = ""] = match;
    const letters = pairs.split(" ");
    const words: string[] = leading === undefined ? [] : [leading];
    for (let i = 0; i < letters.length; i += 2) words.push(`${letters[i]}${letters[i + 1]}`);
    for (const word of leading === undefined ? words : words.slice(1)) joined.add(word);
    for (let size = 2; size <= SMALL_CAPS_WINDOW; size++) {
      for (let i = 0; i + size <= words.length; i++) joined.add(words.slice(i, i + size).join(""));
    }
  }
  const position = chunk.length;
  return [...joined].map((word) => ({ position, word, operator: "small-caps" as const }));
}
