// Builds the index view of a stored chunk: the chunk plus inserted words that repair extraction defects of converted
// text layers (TeX ligature glyphs, invisible line breaks, letter-spaced small capitals), so a search for the correctly
// spelled word finds it.
// The view only inserts: no stored character is removed or replaced and no insertion may land inside a stored token,
// so every query that matched the stored chunk still matches its view. Pure functions without I/O or dependencies;
// every scan is linear in the input, because a converted document can hold megabytes of adversarial text.

/**
 * Revision of the view rules, stored in index.db's index_meta as view_rev; a different value rebuilds the index.
 * Bump it whenever an operator, a guard, a threshold or the driver changes.
 * - v1: the operators tex-ligatures and invisible-breaks.
 * - v2: adds the operator small-caps.
 * - v3: appends small-caps words at the chunk end and tightens compound and Roman-numeral guards.
 */
export const INDEX_VIEW_REV = "v3";

/** The repair operators, in the order their insertions are collected. */
type ViewOperator = "tex-ligatures" | "invisible-breaks" | "small-caps";

/**
 * Evidence about one document, read once from its whole extracted text by profileText.
 * - texSignatureHits: places where an ASCII letter is followed by `¤` or `¢`, an optional single space and a
 *   lowercase ASCII letter (the trace old TeX fonts leave of the ff and ffi ligatures).
 * - texLigatures: whether the tex-ligatures operator may repair this document (at least five signature hits).
 * - smallCapsPairs: letter-spaced pairs (SMALL_CAPS_PAIR): one capital, a space, then two or more capitals.
 * - smallCaps: whether the small-caps operator may repair this document (at least three pairs).
 */
export type ViewProfile = {
  texSignatureHits: number;
  texLigatures: boolean;
  smallCapsPairs: number;
  smallCaps: boolean;
};

/**
 * One repair: write word, surrounded by single spaces, at position. position is a UTF-16 index into the chunk
 * string (0 to chunk.length); operator names the operator that produced it.
 */
type ViewInsertion = { position: number; word: string; operator: ViewOperator };

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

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

/**
 * Reads the whole extracted text of one document and returns the evidence the operator guards need (ViewProfile).
 * Call it once per document, on the stored text, not per chunk: the guard must see the whole document. Pure; linear
 * in the text length.
 */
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

/**
 * Returns the repairs for one chunk, sorted by position: the insertions of every operator, minus those that would
 * land inside a stored token (insideToken). Operators read the stored chunk only and never see each other's output,
 * so their order does not matter; equal positions keep operator order. Parameters: chunk is the stored chunk text;
 * profile is profileText of the whole document the chunk belongs to. Pure.
 */
export function viewInsertions(chunk: string, profile: ViewProfile): ViewInsertion[] {
  return [...texLigatures(chunk, profile), ...invisibleBreaks(chunk), ...smallCaps(chunk, profile)]
    .filter((insertion) => !insideToken(chunk, insertion.position))
    .sort((a, b) => a.position - b.position);
}

/**
 * Returns the index view of one chunk: the chunk with each insertion of viewInsertions written at its position as the
 * word surrounded by single spaces. Returns the chunk itself when there is nothing to repair. The tokens of the chunk
 * are a subsequence of the tokens of its view. Pure.
 */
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
 * Whether an insertion at position would land inside a stored token: the code points on both sides of it continue a
 * token. Each is judged after NFKC, which the tokenizer applies first: U+338F is a symbol but becomes "kg", so a letter
 * before it joins it into one token. Judging each side alone is enough because no canonical composition turns a
 * character that cannot continue a token into one that can. position lies on a code point boundary: the operators
 * take it from regular-expression matches and ASCII scans.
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

/**
 * Inserts, after each word that holds a repairable ligature character, the word with every such character replaced
 * by its letters. The word is the run of ASCII letters and repairable characters around it; the insertion goes right
 * after its last letter. Fires only when the profile passes the guard. Linear: each character is visited a bounded
 * number of times, because a word's left edge never moves back past the end of the previous word.
 */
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
 * The number of chunk characters the ligature character at `at` stands for when it is repairable, otherwise 0.
 * Repairable: it follows an ASCII letter or stands at a word start (WORD_START or the start of the text), and a
 * lowercase ASCII letter follows it. After a letter, `¢` may absorb one space before that letter (length 2), as in
 * `coe¢ cient`. At a word start the letter must follow at once, so a `¢` between two spaces stands alone and is kept.
 * A character after a digit, standing alone, or ending a word is never repaired.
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

/**
 * Inserts, after each run of Latin letters joined by soft hyphens or zero-width spaces, the run with those characters
 * removed. No document guard: between two letters these characters have no other reading.
 */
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

// ---------------------------------------------------------------------------
// small-caps
// ---------------------------------------------------------------------------

// A run: an optional all-caps word just before the first pair (AGENT B ENCH), then pairs separated by single spaces.
// Hyphens, underscores, apostrophes and combining marks keep compound or inflected words (A POST-COMPLETION, USER'S)
// from matching at their join.
const SMALL_CAPS_RUN =
  /(?<![\p{L}\p{N}\p{M}_'’-])(?:([A-Z]{2,}) )?([A-Z] [A-Z]{2,}(?: [A-Z] [A-Z]{2,})*)(?![\p{L}\p{N}\p{M}_'’-])/gu;
// The most consecutive words of a run that one joined window spans.
const SMALL_CAPS_WINDOW = 4;

/**
 * Appends, at the end of the chunk so no stored adjacent phrase is split, every pair joined (WILD, GUARD, TEST) and
 * every joined window of two to four consecutive words of each run, the leading all-caps word included (WILDGUARD,
 * GUARDTEST, WILDGUARDTEST, AGENTBENCH), each word once in encounter order. Fires only when the profile passes the
 * guard.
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
