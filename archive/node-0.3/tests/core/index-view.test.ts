import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { indexView, profileText, type ViewProfile, viewInsertions } from "../../packages/core/src/index-view.ts";
import { CHUNK_FTS_DDL } from "../../packages/core/src/schema.ts";
import { buildMatch, tokenizeForIndex } from "../../packages/core/src/tokenize.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// Four signature hits: e¢ c, u¢ c, i¤e and e¤e (the optional space after ¢ counts).
const FOUR_HITS = "The coe¢ cient is su¢ cient, and di¤erent e¤ects follow.";
// One more hit, o¤e, reaches the threshold of five.
const FIVE_HITS = `${FOUR_HITS} We o¤er more.`;

/** The small-caps part of the profile of a document without letter-spaced pairs. */
const NO_SMALL_CAPS = { smallCapsPairs: 0, smallCaps: false };

/** A document that passes the tex-ligatures guard. */
const GUARDED: ViewProfile = profileText(FIVE_HITS);
/** A clean document: no signature hit, so only invisible-breaks may fire. */
const UNGUARDED: ViewProfile = profileText("A clean sentence without any extraction defect.");

/** Chunks repaired in a guarded document, with their expected views. Each insertion follows the word it repairs. */
const LIGATURE_CASES: [chunk: string, view: string][] = [
  // Word-internal: each of the four characters.
  ["the di¤erent paths", "the di¤erent different  paths"],
  ["we de…ne it", "we de…ne define  it"],
  ["the cash‡ow table", "the cash‡ow cashflow  table"],
  ["a su¢cient test", "a su¢cient sufficient  test"],
  // ¢ after a letter absorbs one following space.
  ["a coe¢ cient here", "a coe¢ cient coefficient  here"],
  // Word-initial: start of text, whitespace, an opening bracket, an opening quote. "¤ord" and "¢ne" are made-up forms.
  ["¤ord crossing", "¤ord fford  crossing"],
  ["the …rst step", "the …rst first  step"],
  ["a ‡ow chart", "a ‡ow flow  chart"],
  ["(¢ne print)", "(¢ne ffine  print)"],
  ["“…rst” said", "“…rst first ” said"],
  // Two characters in one word give one insertion.
  ["a ‡u¤y cat", "a ‡u¤y fluffy  cat"],
  // A word at the end of the chunk is followed by the insertion and nothing else.
  ["the …rst", "the …rst first "],
];

/** Chunks a guarded document leaves alone: after a digit, standing alone, at the end of a word. */
const LIGATURE_KEPT: string[] = [
  "costs 5¢ per unit",
  "costs 5 ¢ per unit",
  "a lone ¤ here",
  "the payo¤ is large",
  "the payo¤.",
  "the payo¤",
];

/** Chunks repaired in any converted document, with their expected views. */
const BREAK_CASES: [chunk: string, view: string][] = [
  // Soft hyphen without and with a line break.
  ["an inter\u00ADnational treaty", "an inter\u00ADnational international  treaty"],
  ["an inter\u00AD\nnational treaty", "an inter\u00AD\nnational international  treaty"],
  // Zero-width space.
  ["the data\u200Bbase file", "the data\u200Bbase database  file"],
  // Chains join into one word, including mixed break characters.
  [
    "an e\u200Bx\u200Ba\u200Bm\u200Bp\u200Bl\u200Be here",
    "an e\u200Bx\u200Ba\u200Bm\u200Bp\u200Bl\u200Be example  here",
  ],
  ["co\u00AD\nop\u00ADer\u00ADa\u200Btion works", "co\u00AD\nop\u00ADer\u00ADa\u200Btion cooperation  works"],
  // Latin script beyond ASCII.
  ["die Ver\u00ADträge gelten", "die Ver\u00ADträge Verträge  gelten"],
];

/** Chunks invisible-breaks leaves alone: a non-Latin word, a break that is not between two letters. */
const BREAK_KEPT: string[] = ["до\u00ADговор", "word\u00AD 12", "end\u00AD", "a\u200B 1"];

/**
 * Chunks whose repair would land inside a stored token, so the driver drops it: before a non-ASCII letter, a digit,
 * a private-use character, and a character whose NFKC form starts with a letter (U+338F becomes "kg").
 */
const DROPPED: string[] = ["a …ancé arrived", "inter\u00ADnational2", "di¤erent\uE000x", "di¤erent㎏"];

/** Every fixture chunk, for the insert-only check. */
const ALL_CHUNKS: string[] = [
  ...LIGATURE_CASES.map(([chunk]) => chunk),
  ...LIGATURE_KEPT,
  ...BREAK_CASES.map(([chunk]) => chunk),
  ...BREAK_KEPT,
  ...DROPPED,
  "Wait…then we left.",
  "同步 di¤erent 协议",
  FIVE_HITS,
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * In-memory chunk_fts table with an fts5vocab view. add tokenizes a body into terms and pairs and returns its rowid;
 * tokens returns one row's tokens per column in their order; match returns matching rowids ascending.
 */
function ftsTable() {
  const db = new DatabaseSync(":memory:");
  db.exec(CHUNK_FTS_DDL);
  db.exec("CREATE VIRTUAL TABLE vocab USING fts5vocab(chunk_fts, 'instance')");
  const insert = db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (?, ?, ?, '', '')");
  const vocab = db.prepare("SELECT col, term FROM vocab WHERE doc = ? ORDER BY col, offset");
  const byRowid = db.prepare("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY rowid");
  let next = 1;
  return {
    add(body: string): number {
      const rowid = next++;
      const { terms, pairs } = tokenizeForIndex(body);
      insert.run(rowid, terms, pairs);
      return rowid;
    },
    tokens(rowid: number): { terms: string[]; pairs: string[] } {
      const out = { terms: [] as string[], pairs: [] as string[] };
      for (const row of vocab.all(rowid)) (row.col === "pairs" ? out.pairs : out.terms).push(String(row.term));
      return out;
    },
    match(query: string): number[] {
      const expression = buildMatch(query);
      assert.ok(expression !== null, `query ${query} has something to match`);
      return byRowid.all(expression).map((row) => Number(row.rowid));
    },
    close(): void {
      db.close();
    },
  };
}

/** Whether every item of part occurs in whole in the same order. */
function isSubsequence(part: readonly string[], whole: readonly string[]): boolean {
  let i = 0;
  for (const item of whole) if (i < part.length && item === part[i]) i++;
  return i === part.length;
}

// ---------------------------------------------------------------------------
// Profile and guard
// ---------------------------------------------------------------------------

test("a document with five ligature signature hits passes the guard and one with four does not", () => {
  assert.deepEqual(profileText(FOUR_HITS), { ...NO_SMALL_CAPS, texSignatureHits: 4, texLigatures: false });
  assert.deepEqual(profileText(FIVE_HITS), { ...NO_SMALL_CAPS, texSignatureHits: 5, texLigatures: true });
  // Not hits, even repeated: ¤ between math-italic letters (U+1D44E, U+1D44F) or other non-ASCII letters, ¢ after a
  // digit, an uppercase letter after the character, two spaces, and the two characters that are not signatures.
  const clean = "\u{1D44E}¤\u{1D44F} é¤à 5¢ each A¢B x¤  y the …rst cash‡ow ";
  assert.deepEqual(profileText(clean.repeat(5)), { ...NO_SMALL_CAPS, texSignatureHits: 0, texLigatures: false });
  assert.deepEqual(profileText(""), { ...NO_SMALL_CAPS, texSignatureHits: 0, texLigatures: false });
});

// ---------------------------------------------------------------------------
// tex-ligatures
// ---------------------------------------------------------------------------

test("in a guarded document each ligature character is repaired at a word start and inside a word", () => {
  for (const [chunk, view] of LIGATURE_CASES) {
    assert.equal(indexView(chunk, GUARDED), view, JSON.stringify(chunk));
  }
  // The insertion records its position in the chunk, the word, and the operator that produced it.
  assert.deepEqual(viewInsertions("a coe¢ cient here", GUARDED), [
    { position: 12, word: "coefficient", operator: "tex-ligatures" },
  ]);
  assert.deepEqual(viewInsertions("a ‡u¤y cat", GUARDED), [{ position: 6, word: "fluffy", operator: "tex-ligatures" }]);
});

test("in a guarded document a ligature character after a digit, standing alone, or ending a word is not repaired", () => {
  for (const chunk of LIGATURE_KEPT) {
    assert.deepEqual(viewInsertions(chunk, GUARDED), [], JSON.stringify(chunk));
    assert.equal(indexView(chunk, GUARDED), chunk, JSON.stringify(chunk));
  }
});

test("in an unguarded document the view equals the chunk, a real ellipsis before a word included", () => {
  for (const chunk of [...LIGATURE_CASES.map(([c]) => c), "Wait…then we left.", "and so on …rather"]) {
    assert.deepEqual(viewInsertions(chunk, UNGUARDED), [], JSON.stringify(chunk));
    assert.equal(indexView(chunk, UNGUARDED), chunk, JSON.stringify(chunk));
  }
});

// ---------------------------------------------------------------------------
// invisible-breaks
// ---------------------------------------------------------------------------

test("soft hyphens and zero-width spaces between Latin letters are joined into the word without a guard", () => {
  for (const [chunk, view] of BREAK_CASES) {
    assert.equal(indexView(chunk, UNGUARDED), view, JSON.stringify(chunk));
    assert.equal(indexView(chunk, GUARDED), view, JSON.stringify(chunk));
  }
  assert.deepEqual(viewInsertions("the data\u200Bbase file", UNGUARDED), [
    { position: 13, word: "database", operator: "invisible-breaks" },
  ]);
  for (const chunk of BREAK_KEPT) {
    assert.equal(indexView(chunk, UNGUARDED), chunk, JSON.stringify(chunk));
  }
});

test("insertions from both operators are applied in position order", () => {
  assert.deepEqual(viewInsertions("the data\u200Bbase of di¤erent …rms", GUARDED), [
    { position: 13, word: "database", operator: "invisible-breaks" },
    { position: 25, word: "different", operator: "tex-ligatures" },
    { position: 30, word: "firms", operator: "tex-ligatures" },
  ]);
  assert.equal(
    indexView("the data\u200Bbase of di¤erent …rms", GUARDED),
    "the data\u200Bbase database  of di¤erent different  …rms firms ",
  );
});

// ---------------------------------------------------------------------------
// Insert-only
// ---------------------------------------------------------------------------

test("the view only adds tokens and an insertion inside a stored token is dropped", () => {
  for (const chunk of DROPPED) {
    assert.deepEqual(viewInsertions(chunk, GUARDED), [], JSON.stringify(chunk));
    assert.equal(indexView(chunk, GUARDED), chunk, JSON.stringify(chunk));
  }
  const fts = ftsTable();
  try {
    for (const profile of [GUARDED, UNGUARDED]) {
      for (const chunk of ALL_CHUNKS) {
        const stored = fts.tokens(fts.add(chunk));
        const viewed = fts.tokens(fts.add(indexView(chunk, profile)));
        const label = `${JSON.stringify(chunk)} with ${profile.texLigatures ? "a guarded" : "an unguarded"} profile`;
        assert.ok(isSubsequence(stored.terms, viewed.terms), `${label}: ${stored.terms} in ${viewed.terms}`);
        // The view inserts no CJK text and never splits a CJK run, so the pairs column is unchanged.
        assert.deepEqual(viewed.pairs, stored.pairs, label);
      }
    }
    // The CJK fixture really has pairs, so the last check is not vacuous.
    assert.deepEqual(fts.tokens(fts.add("同步 di¤erent 协议")).pairs, ["同步", "0", "协议"]);
  } finally {
    fts.close();
  }
});

test("a query for the repaired word matches the row indexed through the view and not the stored text", () => {
  const fts = ftsTable();
  try {
    // The repaired word, and a fragment of the stored form that both rows keep.
    const cases: [chunk: string, word: string, fragment: string][] = [
      ["a coe¢ cient here", "coefficient", "cient"],
      ["the di¤erent paths", "different", "erent"],
      ["the cash‡ow table", "cashflow", "cash"],
      ["the …rst step", "first", "rst"],
      ["an inter\u00AD\nnational treaty", "international", "national"],
      ["the data\u200Bbase file", "database", "base"],
    ];
    for (const [chunk, word, fragment] of cases) {
      const viewed = fts.add(indexView(chunk, GUARDED));
      const control = fts.add(chunk);
      assert.deepEqual(fts.match(word), [viewed], `${word} in ${JSON.stringify(chunk)}`);
      assert.deepEqual(fts.match(fragment), [viewed, control], `${fragment} in ${JSON.stringify(chunk)}`);
    }
  } finally {
    fts.close();
  }
});

// ---------------------------------------------------------------------------
// small-caps
// ---------------------------------------------------------------------------

// Five pairs: W ILD, G UARD, T EST, R ELATED and W ORK.
const SMALL_CAPS_DOC = "W ILD G UARD T EST. R ELATED W ORK.";
/** A document that passes the small-caps guard. */
const SMALL: ViewProfile = profileText(SMALL_CAPS_DOC);

/** The words a chunk gains in a small-caps document, in insertion order, with the chunk text up to the insertion. */
function smallCapsWords(chunk: string, profile: ViewProfile = SMALL): { at: string; words: string[] }[] {
  const grouped: { at: string; words: string[] }[] = [];
  for (const insertion of viewInsertions(chunk, profile)) {
    assert.equal(insertion.operator, "small-caps");
    const at = chunk.slice(0, insertion.position);
    const last = grouped[grouped.length - 1];
    if (last?.at === at) last.words.push(insertion.word);
    else grouped.push({ at, words: [insertion.word] });
  }
  return grouped;
}

test("a document with three letter-spaced pairs passes the small-caps guard and one with two does not", () => {
  assert.deepEqual(profileText(SMALL_CAPS_DOC), {
    texSignatureHits: 0,
    texLigatures: false,
    smallCapsPairs: 5,
    smallCaps: true,
  });
  assert.equal(profileText("W ILD G UARD").smallCaps, false);
  assert.equal(profileText("W ILD G UARD T EST").smallCapsPairs, 3);
  assert.equal(profileText("W ILD G UARD T EST").smallCaps, true);
  const notPairs = ["A B", "AB CD", "xA BC", "A BCd", "A BC1", "1A BC", "A  BC", "A\nBC", "A bc", "éA BC", "A BCé"];
  for (const text of notPairs) {
    assert.equal(profileText(`${text}\n`.repeat(5)).smallCapsPairs, 0, JSON.stringify(text));
  }
  assert.equal(profileText('(A BC) "D EF"\nG HI, J KL').smallCapsPairs, 4);
});

test("small-caps joins each pair and every window of two to four words of a run, once, at the chunk's end", () => {
  assert.deepEqual(smallCapsWords("the W ILD G UARD T EST set"), [
    {
      at: "the W ILD G UARD T EST set",
      words: ["WILD", "GUARD", "TEST", "WILDGUARD", "GUARDTEST", "WILDGUARDTEST"],
    },
  ]);
  assert.equal(indexView("a R ELATED W ORK b", SMALL), "a R ELATED W ORK b RELATED  WORK  RELATEDWORK ");
  assert.deepEqual(smallCapsWords("see R ELATED here"), [{ at: "see R ELATED here", words: ["RELATED"] }]);
  assert.deepEqual(smallCapsWords("the AGENT B ENCH suite"), [
    { at: "the AGENT B ENCH suite", words: ["BENCH", "AGENTBENCH"] },
  ]);
  assert.deepEqual(smallCapsWords("A BB C DD E FF G HH I JJ."), [
    {
      at: "A BB C DD E FF G HH I JJ.",
      words: [
        "ABB",
        "CDD",
        "EFF",
        "GHH",
        "IJJ",
        "ABBCDD",
        "CDDEFF",
        "EFFGHH",
        "GHHIJJ",
        "ABBCDDEFF",
        "CDDEFFGHH",
        "EFFGHHIJJ",
        "ABBCDDEFFGHH",
        "CDDEFFGHHIJJ",
      ],
    },
  ]);
  assert.deepEqual(smallCapsWords("W ILD W ILD W ILD"), [
    { at: "W ILD W ILD W ILD", words: ["WILD", "WILDWILD", "WILDWILDWILD"] },
  ]);
  assert.deepEqual(smallCapsWords("W ILD G UARD and T EST"), [
    { at: "W ILD G UARD and T EST", words: ["WILD", "GUARD", "WILDGUARD", "TEST"] },
  ]);
});

test("small-caps leaves all-caps prose and unguarded documents alone", () => {
  assert.deepEqual(smallCapsWords("MAKE A COPY OF THE FILE"), [
    { at: "MAKE A COPY OF THE FILE", words: ["ACOPY", "MAKEACOPY"] },
  ]);
  assert.deepEqual(smallCapsWords("A COPY OF THE FILE"), [{ at: "A COPY OF THE FILE", words: ["ACOPY"] }]);
  for (const chunk of ["THE FILE OF AB CD", "W ild g uard", "W-ILD G-UARD", "WILD GUARD TEST"]) {
    assert.deepEqual(smallCapsWords(chunk), [], JSON.stringify(chunk));
  }
  const two = profileText("W ILD G UARD");
  assert.deepEqual(viewInsertions("W ILD G UARD T EST", two), []);
  assert.equal(indexView("W ILD G UARD T EST", two), "W ILD G UARD T EST");
  assert.equal(indexView("W ILD G UARD T EST", UNGUARDED), "W ILD G UARD T EST");
});

test("small-caps drops an insertion that would land inside a stored token", () => {
  assert.deepEqual(viewInsertions("W ILD\u0301 here", SMALL), []);
  assert.equal(indexView("W ILD\u0301 here", SMALL), "W ILD\u0301 here");
});

test("a query for the joined word matches the row indexed through the view and not the stored text", () => {
  const fts = ftsTable();
  try {
    const chunk = "the W ILD G UARD T EST set and the AGENT B ENCH suite";
    const viewed = fts.add(indexView(chunk, SMALL));
    const control = fts.add(chunk);
    for (const word of ["WildGuard", "WildGuardTest", "GuardTest", "AgentBench", "Bench", "Test"]) {
      assert.deepEqual(fts.match(word), [viewed], word);
    }
    assert.deepEqual(fts.match("ILD"), [viewed, control]);
    assert.ok(isSubsequence(fts.tokens(control).terms, fts.tokens(viewed).terms));
  } finally {
    fts.close();
  }
});

// ---------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------

test("a two-megabyte document is profiled and viewed in linear time", () => {
  // Each 64 KiB block ends at a newline and would cost seconds under a backtracking pattern that retries a long
  // letter run from every position: letter runs with no break after them (one ASCII, one Latin, one ending in a
  // dangling soft hyphen), chains that do join, and ligature characters that qualify always or never. Damaged prose
  // fills the rest up to 2 MiB.
  const fill = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  const units = [
    "a",
    "ä",
    `${"a".repeat(4095)}\u00AD`,
    "a\u00AD",
    "a\u200B",
    "a¤",
    "x¢ ",
    "¢ ",
    "5¤ ",
    `A ${"B".repeat(4095)}1 `,
    "A BC ",
    `${"A BC ".repeat(1000)}1 `,
    "AB ".repeat(100),
  ];
  const blocks = units.map((unit) => fill(unit, 64 * 1024));
  const prose = "The coe¢ cient of di¤erent cash‡ow …rst inter\u00AD\nnational e\u200Bx\u200Ba\u200Bmple. ";
  const text = [...blocks, fill(prose, 2 * 1024 * 1024 - blocks.length * (64 * 1024 + 1))].join("\n");
  assert.equal(text.length, 2 * 1024 * 1024);
  const started = performance.now();
  const profile = profileText(text);
  const view = indexView(text, profile);
  const elapsed = performance.now() - started;
  assert.equal(profile.texLigatures, true);
  assert.ok(view.length > text.length);
  assert.ok(elapsed < 1000, `profiling and viewing 2 MiB took ${Math.round(elapsed)} ms`);
});

test("small-caps index view preserves hyphenated and adjacent phrases while indexing joined small capitals", () => {
  const doc = "W ILD G UARD T EST. R ELATED W ORK.";
  const profile = profileText(doc);
  assert.equal(profile.smallCaps, true);

  // Compound/possessive/Roman-numeral noise alone does not trip the 3-pair document guard.
  const noisy = "A POST-COMPLETION SURVEY. USER'S GUIDE. SECTION I II AND V II. A PREPRINT.";
  assert.equal(profileText(noisy).smallCaps, false);

  const db = new DatabaseSync(":memory:");
  try {
    db.exec(CHUNK_FTS_DDL);
    const chunk = "A POST-COMPLETION SURVEY ON R ELATED W ORK OVERVIEW";
    const viewed = indexView(chunk, profile);
    const { terms, pairs } = tokenizeForIndex(viewed);
    db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (1, ?, ?, '', '')").run(
      terms,
      pairs,
    );
    for (const query of ["post-completion", "RelatedWork", "work overview"]) {
      const expr = buildMatch(query);
      assert.ok(expr !== null);
      const hits = db.prepare("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ?").all(expr);
      assert.equal(hits.length, 1, `expected ${query} to match viewed chunk: ${viewed}`);
    }

    // An FTS5 adjacent phrase right after a small-caps run: the joined words are appended at the chunk's end, so
    // nothing is inserted between the run's last token and the words after it.
    const phraseChunk = "A POST-COMPLETION SURVEY ON R ELATED W ORK OVERVIEW-SECTION";
    const phraseView = indexView(phraseChunk, profile);
    assert.ok(phraseView.startsWith(phraseChunk), `the stored chunk stays a prefix of its view: ${phraseView}`);
    const phraseTokens = tokenizeForIndex(phraseView);
    db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (2, ?, ?, '', '')").run(
      phraseTokens.terms,
      phraseTokens.pairs,
    );
    const phraseHits = (query: string): number[] => {
      const expr = buildMatch(query);
      assert.ok(expr !== null);
      assert.doesNotMatch(expr, / OR | AND /, `${query} is one FTS5 phrase, not separate words: ${expr}`);
      return db
        .prepare("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY rowid")
        .all(expr)
        .map((row) => Number(row.rowid));
    };
    assert.deepEqual(phraseHits("overview-section"), [2], `expected the phrase in ${phraseView}`);
    assert.deepEqual(
      phraseHits("ork-overview-section"),
      [2],
      `expected the phrase across the run's end: ${phraseView}`,
    );
    assert.deepEqual(phraseHits("section-overview"), [], "a phrase of the same words out of order does not match");
  } finally {
    db.close();
  }
});
