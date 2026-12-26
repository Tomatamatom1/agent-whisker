import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { StoreError } from "../../packages/core/src/errors.ts";
import { CHUNK_FTS_DDL } from "../../packages/core/src/schema.ts";
import {
  allWordsMatch,
  buildMatch,
  cjkCoverage,
  keywordCoverage,
  libraryMatches,
  MAX_QUERY_BYTES,
  MAX_QUERY_UNITS,
  queryWords,
  tokenizeForIndex,
} from "../../packages/core/src/tokenize.ts";

test("a whole quoted query requires adjacent tokens in order, including CJK and stop words", () => {
  const fts = ftsTable();
  try {
    const one = fts.add({ body: "To be or not to be. 同步协议v2。 parseHTTPResponse" });
    const two = fts.add({ body: "be to or not to be. 协议同步v2。 parse_http_response" });
    fts.add({ body: "to sometimes be. 同步 其他 协议v2。 parse HTTP unrelated response" });
    for (const query of ['"to be or"', "“同步协议v2”", '"同步协议"']) assert.deepEqual(fts.match(expr(query)), [one]);
    for (const word of ["parseHTTPResponse", "parse_http_response"])
      assert.deepEqual(fts.match(expr(word)), [one, two]);
    assert.deepEqual(fts.match(expr('"parseHTTPResponse"')), [one]);
    assert.deepEqual(fts.match(expr('"parse_http_response"')), [two]);
    assert.deepEqual(fts.match(expr('"be OR impossible*"')), []);
  } finally {
    fts.close();
  }
});

test("English questions match their content words without changing literal or technical searches", () => {
  const words = (query: string) => queryWords(query).map(({ word }) => word);
  const question = "What degree did I graduate with?";
  assert.deepEqual(words(question), ["degree", "graduate"]);
  assert.deepEqual(words("Which «lantern,» is (lit)?"), ["lantern", "lit"]);
  assert.deepEqual(words("the who?"), ["the", "who"]);
  assert.deepEqual(words("what?"), ["what"]);
  assert.deepEqual(words("协议 I"), ["协议"]);
  assert.deepEqual(words("a协议 I"), ["a", "协议"]);
  const literals = ["C++", ".env", "node:sqlite", "v1.2.3", "foo_bar", "--json", "./a/file.md", "x?"];
  assert.deepEqual(words(`Where is ${literals.join(" ")}`), literals);
  const fts = ftsTable();
  try {
    const found = fts.add({ body: "degree graduate" });
    fts.add({ body: "what did I do with it" });
    assert.deepEqual(fts.match(expr(question)), [found]);
    const required = allWordsMatch(queryWords(question));
    assert.ok(required);
    assert.deepEqual(fts.match(required), [found]);
  } finally {
    fts.close();
  }
});

test("CJK search respects word boundaries, PDF wraps, and the CJK portion of a mixed query", () => {
  const fts = ftsTable();
  try {
    fts.add({ body: "现时代管理人员" });
    const agent = fts.add({ body: "代理人" });
    const tax = fts.add({ body: "递延所得税资产" });
    const wrapped = fts.add({ body: "", title: "递延所 \t\r\n 得\n税资产" });
    const paragraph = fts.add({ body: "所得\n\n税资产" });
    assert.deepEqual(fts.match(expr("代理人")), [agent]);
    assert.deepEqual(fts.match(expr("所得税")), [tax, wrapped]);
    assert.deepEqual(fts.match(expr("税")), [tax, wrapped, paragraph]);
    assert.deepEqual(
      queryWords("ISA 240对舞弊风险的审计").map(({ word }) => word),
      ["ISA", "240", "舞弊", "风险", "审计"],
    );
    assert.deepEqual(
      queryWords("x? 的").map(({ word }) => word),
      ["x?", "的"],
    );
    assert.equal(cjkCoverage("ISA 240 舞弊风险", "ISA 240 风险"), 0.5);
    assert.equal(cjkCoverage("ISA 240 舞弊风险", "ISA 240"), 0);
    assert.equal(cjkCoverage("ISA 240", "ISA 240"), null);
  } finally {
    fts.close();
  }
});

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

// Use schema.ts's CHUNK_FTS_DDL, the exact index.db table and tokenizer configuration.
// Testing the shared constant prevents a separate test schema from silently diverging.

/** Indexed passage body and heading; omitted headings default to empty for headingless chunks. */
type Passage = { body: string; title?: string };

/**
 * In-memory chunk_fts table.
 * add tokenizes body/heading into terms, pairs, h_terms, h_pairs and returns its rowid starting at 1.
 * addRaw inserts untokenized body columns with empty headings for control rows proving a rule matters.
 * match returns matching rowids ascending; SQLite syntax errors fail the test.
 * ranked uses fixed bm25 weights (1,1,2,2), breaking ties by rowid.
 */
function ftsTable() {
  const db = new DatabaseSync(":memory:");
  db.exec(CHUNK_FTS_DDL);
  const insert = db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (?, ?, ?, ?, ?)");
  const byRowid = db.prepare("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY rowid");
  const byScore = db.prepare(
    "SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY bm25(chunk_fts, 1.0, 1.0, 2.0, 2.0), rowid",
  );
  let next = 1;
  const write = (terms: string, pairs: string, hTerms: string, hPairs: string): number => {
    const rowid = next++;
    insert.run(rowid, terms, pairs, hTerms, hPairs);
    return rowid;
  };
  return {
    add(passage: Passage): number {
      const body = tokenizeForIndex(passage.body);
      const title = tokenizeForIndex(passage.title ?? "");
      return write(body.terms, body.pairs, title.terms, title.pairs);
    },
    addRaw(terms: string, pairs: string): number {
      return write(terms, pairs, "", "");
    },
    match(expr: string): number[] {
      return byRowid.all(expr).map((row) => Number(row.rowid));
    },
    ranked(expr: string): number[] {
      return byScore.all(expr).map((row) => Number(row.rowid));
    },
    close(): void {
      db.close();
    },
  };
}

/** Requires a non-null buildMatch string before querying. */
function expr(query: string): string {
  const result = buildMatch(query);
  assert.equal(typeof result, "string", `buildMatch(${JSON.stringify(query)}) should not be null`);
  return result as string;
}

/** assert.throws predicate requiring StoreError with code InvalidArgument. */
function invalidEvent(error: unknown): boolean {
  assert.ok(error instanceof StoreError, `expected StoreError(InvalidArgument), got ${String(error)}`);
  assert.equal(error.code, "InvalidArgument");
  return true;
}

// Independent copy of the specification's CJK predicate for checking randomized pairs units.
const CJK_CHAR = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC]`;

// One unit has one of two column filters and an FTS5 quoted string; interior quotes must be doubled.
// Alternatives in (?:[^"]|"")* start differently, preventing explosive backtracking;
// a single quote ends the string, while a doubled quote is literal, matching FTS5 lexing.
const UNIT_SOURCE = String.raw`\{(?:terms h_terms|pairs h_pairs)\} : "(?:[^"]|"")*"`;
/** Complete expression: one or more units separated by OR, with no surrounding content. */
const GROUP_SOURCE = `(?:${UNIT_SOURCE}|\\(${UNIT_SOURCE}(?: OR ${UNIT_SOURCE})+\\))`;
const EXPR_PATTERN = new RegExp(`^${GROUP_SOURCE}(?: OR ${GROUP_SOURCE})*$`, "u");
const GROUPS = new RegExp(GROUP_SOURCE, "gu");
const ATOMS = /\{(terms h_terms|pairs h_pairs)\} : "((?:[^"]|"")*)"/gu;

/**
 * Seeded mulberry32 generator returning numbers in [0,1).
 * Avoid Math.random so a failing query sequence can be reproduced with the same seed.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 1. Index terms and pairs
// ---------------------------------------------------------------------------

test("the word index includes dictionary subwords and keeps single-code-point lookups", () => {
  assert.deepEqual(tokenizeForIndex("用node:sqlite存数据"), {
    terms: " 用 node:sqlite 存  数  据 ",
    pairs: "数据",
  });
  assert.deepEqual(tokenizeForIndex("现时代管理人员").pairs.split(" "), [
    "现时",
    "时代",
    "现时代",
    "管理",
    "人员",
    "管理人员",
    "理人",
  ]);
  assert.equal(tokenizeForIndex("无纺布无纺布").pairs, "无纺布 无纺布 无纺 纺布");
  assert.equal(tokenizeForIndex("同\0步").pairs, "");
  assert.equal(tokenizeForIndex("同\u2E80步").pairs, "");
  assert.equal(tokenizeForIndex("ﾃﾞｰﾀ").terms, " デ  ー  タ ");
  assert.equal(tokenizeForIndex("한국어").terms, " 한  국  어 ");
  assert.equal(tokenizeForIndex("𠮷野").terms, " 𠮷  野 ");
  assert.deepEqual(tokenizeForIndex("ＦＵＬＬ①"), { terms: "FULL1", pairs: "" });
});

test("question fillers drop only when there is content; HMM determiner stems remain one AND and coverage unit", () => {
  const fillers = "怎么 如何 多少 多长 什么 为什么 哪些 哪个 哪里 是否 有没有 一个 正在 一下";
  assert.deepEqual(
    queryWords(`文档 ${fillers}`).map(({ word }) => word),
    ["文档"],
  );
  assert.deepEqual(
    queryWords("怎么 一个").map(({ word }) => word),
    ["怎么", "一个"],
  );
  assert.deepEqual(
    queryWords("税 如何").map(({ word }) => word),
    ["税"],
  );
  const fts = ftsTable();
  try {
    const both = fts.add({ body: "没有换行的半行", title: "文档" });
    const original = fts.add({ body: "那半行" });
    const other = fts.add({ body: "文档" });
    for (const determiner of ["那半行", "这半行"]) {
      const query = `${determiner} 文档 怎么`;
      assert.deepEqual(fts.match(expr(query)), [both, original, other]);
      const required = allWordsMatch(queryWords(query));
      assert.ok(required);
      assert.deepEqual(fts.match(required), [both]);
      assert.equal(cjkCoverage(`API ${query}`, "半行"), 0.5);
      assert.equal(cjkCoverage(query, "那半行 文档"), 1);
    }
    assert.equal(cjkCoverage("那不勒斯", "勒斯"), 0);
  } finally {
    fts.close();
  }
});

test("a compound prefers one run of both words and characters, without narrowing the fallback", () => {
  const fts = ftsTable();
  try {
    const wrapped = fts.add({ body: "查看访问控制\n列表权限" });
    const across = fts.add({ body: "检查访问控制。列表中没有错误" });
    const apart = fts.add({ body: "检查访问控制的列表权限" });
    for (const query of ["访问控制列表", "“访问控制列表”"]) {
      const [preferred, fallback] = libraryMatches(query);
      assert.ok(preferred && fallback);
      assert.deepEqual(fts.match(preferred), [wrapped]);
      assert.deepEqual(fts.match(fallback), query.startsWith("“") ? [wrapped, across] : [wrapped, across, apart]);
    }
  } finally {
    fts.close();
  }
});

test("a word phrase crosses a PDF soft wrap but not punctuation or paragraph breaks", () => {
  const fts = ftsTable();
  try {
    const wrapped = fts.add({ body: "同步\n协议" });
    const punctuated = fts.add({ body: "同步，甲，协议" });
    const paragraph = fts.add({ body: "同步\n\n协议" });
    assert.deepEqual(fts.match('{pairs h_pairs} : "同步 协议"'), [wrapped]);
    assert.deepEqual(fts.match(expr("协议")), [wrapped, punctuated, paragraph]);
    assert.deepEqual(fts.match(expr("甲")), [punctuated]);
  } finally {
    fts.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Width, case, and diacritics
// ---------------------------------------------------------------------------

// Index and query both apply NFKC. The tokenizer handles case/diacritics but not fullwidth forms.
// An unnormalized fullwidth control row proves the successful match depends on NFKC.
test("full-width, case and diacritics do not matter", () => {
  const fts = ftsTable();
  try {
    const fullWidth = fts.add({ body: "ＦＵＬＬ ｗｉｄｔｈ ①" });
    const cafe = fts.add({ body: "Café au lait" });
    const hello = fts.add({ body: "HELLO World", title: "Ｇｒｅｅｔｉｎｇ" });
    const rawFullWidth = fts.addRaw("ＦＵＬＬ ｗｉｄｔｈ", "");

    const found: [query: string, rowids: number[]][] = [
      // The indexed fullwidth text has normalized to FULL width 1.
      ["full", [fullWidth]],
      ["ＦＵＬＬ", [fullWidth]],
      ["ｆｕｌｌ", [fullWidth]],
      ["WIDTH", [fullWidth]],
      ["①", [fullWidth]],
      ["1", [fullWidth]],
      // Composed, decomposed, and uppercase accented forms all match the indexed accented word.
      ["cafe", [cafe]],
      ["café", [cafe]],
      ["Cafe\u0301", [cafe]],
      ["CAFÉ", [cafe]],
      // Check case folding and fullwidth text in heading columns.
      ["hello", [hello]],
      ["ｗｏｒｌｄ", [hello]],
      ["greeting", [hello]],
      ["GREETING", [hello]],
    ];
    for (const [query, rowids] of found) {
      assert.deepEqual(fts.match(expr(query)), rowids, `query ${JSON.stringify(query)}`);
    }

    // Raw fullwidth text does not match full, proving normalization is responsible for the earlier match.
    assert.ok(!fts.match(expr("full")).includes(rawFullWidth));
    assert.equal(buildMatch("ＦＵＬＬ"), '{terms h_terms} : "FULL"');
  } finally {
    fts.close();
  }
});

// ---------------------------------------------------------------------------
// 4. Query units and expression safety
// ---------------------------------------------------------------------------

// Check validation/length, NFKC/NUL replacement, whitespace blocks and CJK/non-CJK runs,
// ordered deduplication, the 64-unit cap, and OR joining.
// Embedded quotes and operators stay literal.
test("a query becomes units by the table and is safe as a MATCH expression", () => {
  assert.equal(MAX_QUERY_BYTES, 1024);
  assert.equal(MAX_QUERY_UNITS, 64);

  // At least one literal expected expression for each query-table row.
  const table: [query: string, expression: string | null][] = [
    // Non-CJK runs containing letters/numbers produce a terms unit.
    ["alpha", '{terms h_terms} : "alpha"'],
    ["v2", '{terms h_terms} : "v2"'],
    ["node:sqlite", '{terms h_terms} : "node:sqlite"'],
    // Non-CJK runs without letters/numbers produce nothing; no units means null.
    ["!!!", null],
    ["，。", null],
    // A one-character CJK run produces a terms unit.
    ["甲", '{terms h_terms} : "甲"'],
    // A two-character CJK run produces a pairs unit.
    ["同步", '{pairs h_pairs} : "同步"'],
    ["同步协议", '{pairs h_pairs} : "同步" OR {pairs h_pairs} : "协议"'],
    ["同步同步", '{pairs h_pairs} : "同步"'],
    // Alternating CJK/non-CJK text splits into three runs, each following its own rule.
    ["协议v2版本", '{pairs h_pairs} : "协议" OR {terms h_terms} : "v2" OR {pairs h_pairs} : "版本"'],
    ["用node:sqlite", '{terms h_terms} : "用" OR {terms h_terms} : "node:sqlite"'],
    // NFKC narrows the comma; punctuation alone produces no unit.
    ["同步，", '{pairs h_pairs} : "同步"'],
    ["データ", '{terms h_terms} : "デ" OR {terms h_terms} : "ー" OR {terms h_terms} : "タ"'],
    ["𠮷野", '{terms h_terms} : "𠮷" OR {terms h_terms} : "野"'],
    ["alpha beta alpha", '{terms h_terms} : "alpha" OR {terms h_terms} : "beta"'],
    ["同步 同步协议", '{pairs h_pairs} : "同步" OR {pairs h_pairs} : "协议"'],
    // Deduplicate whole units, not case-folded units; differently cased units remain distinct.
    ["Alpha alpha", '{terms h_terms} : "Alpha" OR {terms h_terms} : "alpha"'],
    // All regex whitespace splits blocks, including tabs/newlines/U+2028/U+FEFF; NFKC first turns U+3000 into space.
    [
      "alpha\tbeta\n\ngamma\u2028delta\u3000epsilon\uFEFFzeta",
      '{terms h_terms} : "alpha" OR {terms h_terms} : "beta" OR {terms h_terms} : "gamma" OR {terms h_terms} : "delta" OR {terms h_terms} : "epsilon" OR {terms h_terms} : "zeta"',
    ],
    // NFKC narrows fullwidth forms.
    ["ＡＢＣ１２３", '{terms h_terms} : "ABC123"'],
    // Replace NUL rather than deleting it, matching indexing: otherwise two single-character runs would become an unmatchable pair.
    ["al\u0000pha", '{terms h_terms} : "al" OR {terms h_terms} : "pha"'],
    ["同\u0000步", '{terms h_terms} : "同" OR {terms h_terms} : "步"'],
    // U+2E80 is a non-CJK symbol run without letters/numbers, so contributes no unit.
    ["\u2E80同步", '{pairs h_pairs} : "同步"'],
    ["\u2E80", null],
    // Escape only quotes inside strings, by doubling them.
    ['say"hi"', '{terms h_terms} : "say""hi"""'],
    // Escape after NFKC so a fullwidth quotation mark also becomes a doubled quote.
    ["ａ＂ｂ", '{terms h_terms} : "a""b"'],
    // Empty, whitespace-only, NUL-only, quote-only, and emoji-only queries return null.
    ["", null],
    ["  \t\n ", null],
    ["\u0000", null],
    ['"', null],
    ['""', null],
    ["😀 👍🏽", null],
  ];
  for (const [query, expression] of table) {
    assert.equal(buildMatch(query), expression, `buildMatch(${JSON.stringify(query)})`);
  }

  // Keep only the first 64 units.
  const words = Array.from({ length: 70 }, (_, i) => `w${i}`);
  const termUnit = (w: string) => `{terms h_terms} : "${w}"`;
  assert.equal(buildMatch(words.join(" ")), words.slice(0, 64).map(termUnit).join(" OR "));
  // Deduplicate before truncating: repeated w0 consumes no extra slot, so w63 remains; truncating first would leave 63 units.
  assert.equal(buildMatch(`w0 w0 ${words.join(" ")}`), words.slice(0, 64).map(termUnit).join(" OR "));
  const han = Array.from({ length: 70 }, (_, i) => String.fromCodePoint(0x4e00 + i));
  assert.deepEqual(
    queryWords(han.join(" ")).map(({ word }) => word),
    han.slice(0, MAX_QUERY_UNITS),
  );

  // InvalidArgument covers nonstrings, lone surrogates at any position, and inputs exceeding 1024 UTF-8 bytes.
  for (const bad of [123, null, undefined, {}, ["alpha"], new String("alpha")]) {
    assert.throws(() => Reflect.apply(buildMatch, undefined, [bad]), invalidEvent, `buildMatch(${String(bad)})`);
  }
  for (const bad of ["\uD800", "a\uDC00b", "同步\uD83D", "\uDE00😀"]) {
    assert.throws(() => buildMatch(bad), invalidEvent, `buildMatch(${JSON.stringify(bad)})`);
  }
  assert.throws(() => buildMatch("a".repeat(1025)), invalidEvent);
  assert.throws(() => buildMatch("同".repeat(342)), invalidEvent); // 1026 bytes, 342 UTF-16 code units.
  assert.throws(() => buildMatch(`${"😀".repeat(256)}a`), invalidEvent); // 1025 bytes.
  // Exactly 1024 bytes is accepted.
  assert.equal(buildMatch("a".repeat(1024)), `{terms h_terms} : "${"a".repeat(1024)}"`);
  assert.ok(buildMatch(`a${"同".repeat(341)}`)?.startsWith('{terms h_terms} : "a" OR '));
  assert.equal(buildMatch("😀".repeat(256)), null);
  // Measure bytes before NFKC: 341 three-byte compatibility symbols fit in 1023 bytes even though normalization expands them far beyond 1024.
  assert.ok(buildMatch("㍿".repeat(341)));

  const fts = ftsTable();
  try {
    const alpha = fts.add({ body: "alpha" });
    const alphabet = fts.add({ body: "alphabet" });
    const beta = fts.add({ body: "beta" });
    const titleAlpha = fts.add({ body: "", title: "alpha" });
    const cjk = fts.add({ body: "同步协议，防重放", title: "协议" });

    // Every non-null expected expression above must execute.
    for (const [, expression] of table) if (expression !== null) assert.doesNotThrow(() => fts.match(expression));

    // Query FTS5 syntax is literal content: compare exact output and execute to prove OR-of-phrases semantics.
    const attacks: [query: string, expression: string | null, rowids: number[]][] = [
      // A quoted star is not a prefix operator; alphabet alone must not match.
      ["alpha*", '{terms h_terms} : "alpha*"', [alpha, titleAlpha]],
      // NOT and AND are ordinary word units joined by OR, so alpha alone matches.
      ["NOT alpha", '{terms h_terms} : "NOT" OR {terms h_terms} : "alpha"', [alpha, titleAlpha]],
      [
        "alpha AND beta",
        '{terms h_terms} : "alpha" OR {terms h_terms} : "AND" OR {terms h_terms} : "beta"',
        [alpha, beta, titleAlpha],
      ],
      // NEAR and parentheses stay quoted; the first block is a nonmatching phrase while the second matches beta.
      ["NEAR(alpha beta)", '{terms h_terms} : "NEAR(alpha" OR {terms h_terms} : "beta)"', [beta]],
      // h_terms: is not a column filter but part of a nonmatching phrase; a real filter would match titleAlpha.
      ["h_terms:alpha", '{terms h_terms} : "h_terms:alpha"', []],
      // Doubled quotes prevent input quotes from closing expression strings.
      [
        'alpha" OR "beta',
        '{terms h_terms} : "alpha""" OR {terms h_terms} : "OR" OR {terms h_terms} : """beta"',
        [alpha, beta, titleAlpha],
      ],
      ["(alpha", '{terms h_terms} : "(alpha"', [alpha, titleAlpha]],
      ["alpha)", '{terms h_terms} : "alpha)"', [alpha, titleAlpha]],
      ["^alpha", '{terms h_terms} : "^alpha"', [alpha, titleAlpha]],
      // {terms} is not a column filter; a real body-only filter would miss titleAlpha.
      ["{terms} : alpha", '{terms h_terms} : "{terms}" OR {terms h_terms} : "alpha"', [alpha, titleAlpha]],
      // Whitespace still splits blocks; brace-bearing names become terms phrases and the bare colon contributes no unit.
      [
        "{pairs h_pairs} : 协议",
        '{terms h_terms} : "{pairs" OR {terms h_terms} : "h_pairs}" OR {pairs h_pairs} : "协议"',
        [cjk],
      ],
      ['"', null, []],
      ['""', null, []],
    ];
    for (const [query, expression, rowids] of attacks) {
      assert.equal(buildMatch(query), expression, `buildMatch(${JSON.stringify(query)})`);
      if (expression !== null) assert.deepEqual(fts.match(expression), rowids, `match ${JSON.stringify(query)}`);
    }
    assert.ok(!fts.match(expr("alpha*")).includes(alphabet));

    // Seed 3000 bounded queries, each at most 300 blocks and 1024 UTF-8 bytes by construction, avoiding InvalidArgument.
    // Each result is null or passes the strict expression pattern, has <=64 distinct correctly shaped units,
    // and executes successfully in FTS5.
    const pieces = [
      // Characters and words with FTS5 query-syntax meaning.
      '"',
      '""',
      "*",
      "^",
      "(",
      ")",
      "{",
      "}",
      ":",
      "+",
      "-",
      ",",
      ".",
      "'",
      "_",
      "NEAR",
      "NEAR(",
      "AND",
      "OR",
      "NOT",
      "terms",
      "h_pairs",
      "{terms}",
      "{pairs h_pairs} :",
      // Regex whitespace includes characters NFKC converts into ordinary spaces.
      " ",
      "  ",
      "\t",
      "\n",
      "\r",
      "\u3000",
      "\u00a0",
      "\u2028",
      "\uFEFF",
      // Letters/numbers include composed and decomposed diacritics.
      "a",
      "b",
      "Z",
      "é",
      "e\u0301",
      "0",
      "9",
      "alpha",
      "beta",
      // Include Han, hiragana, katakana, prolonged marks, Korean, iteration/zero marks, and extension surrogate pairs.
      "同",
      "步",
      "协",
      "议",
      "甲",
      "那半行",
      "か",
      "カ",
      "ー",
      "한",
      "국",
      "々",
      "〇",
      "\u{20BB7}",
      "\u{30000}",
      // Include fullwidth forms and compatibility forms that expand to quotes, parenthesized text, multiple Han characters, or fullwidth katakana.
      "Ａ",
      "ｂ",
      "１",
      "＂",
      "（",
      "）",
      "＊",
      "｛",
      "｝",
      "：",
      "ｶ",
      "ﾞ",
      "ｰ",
      "㍿",
      "㈱",
      "⑴",
      // Include emoji surrogate pairs, skin-tone modifiers, regional-indicator flags, and NUL.
      "😀",
      "👍🏽",
      "\u{1F1E8}\u{1F1F3}",
      "\u0000",
    ];
    const pairsContent = new RegExp(`^${CJK_CHAR}{2,}$`, "u");
    const singleCjk = new RegExp(`^${CJK_CHAR}$`, "u");
    const anyCjk = new RegExp(CJK_CHAR, "u");
    const random = mulberry32(20261116);
    const stats = { queries: 0, nulls: 0, executed: 0, capped: 0, alternatives: 0 };
    for (let i = 0; i < 3000; i++) {
      const target = random() < 0.85 ? Math.floor(random() * 30) : 100 + Math.floor(random() * 200);
      let query = "";
      let bytes = 0;
      for (let k = 0; k < target; k++) {
        const piece = pieces[Math.floor(random() * pieces.length)] as string;
        const size = Buffer.byteLength(piece, "utf8");
        if (bytes + size > 1024) break;
        query += piece;
        bytes += size;
      }
      stats.queries++;
      const result = buildMatch(query);
      if (result === null) {
        stats.nulls++;
        continue;
      }
      const where = `random query #${i}: ${JSON.stringify(query)} -> ${JSON.stringify(result)}`;
      assert.match(result, EXPR_PATTERN, where);
      const units = result.match(GROUPS) ?? [];
      assert.ok(units.length >= 1 && units.length <= 64, where);
      assert.equal(new Set(units).size, units.length, `duplicate unit in ${where}`);
      if (units.length === 64) stats.capped++;
      if (units.some((unit) => unit.startsWith("("))) stats.alternatives++;
      for (const [, columns, escaped] of result.matchAll(ATOMS)) {
        assert.ok(escaped !== undefined);
        const content = escaped.replaceAll('""', '"');
        // NUL cannot survive normalization and whitespace splitting into unit contents.
        assert.ok(!content.includes("\u0000"), `NUL inside a unit in ${where}`);
        if (columns === "pairs h_pairs") {
          // The word column is queried with one multi-character CJK word per unit.
          assert.match(content, pairsContent, where);
        } else {
          // terms has no whitespace and contains either one CJK character or a non-CJK run with a letter/number.
          assert.ok(!/\s/u.test(content), `whitespace inside a terms unit in ${where}`);
          const ok = singleCjk.test(content) || (!anyCjk.test(content) && /[\p{L}\p{N}]/u.test(content));
          assert.ok(ok, `bad terms unit ${JSON.stringify(content)} in ${where}`);
        }
      }
      assert.doesNotThrow(() => fts.match(result), where);
      stats.executed++;
    }
    // Ensure randomized coverage includes null, executable expressions, and truncation to 64 units.
    assert.equal(stats.queries, 3000);
    assert.ok(stats.executed >= 2000, `only ${stats.executed} random queries were executed`);
    assert.ok(stats.nulls > 0, "no random query was null");
    assert.ok(stats.capped > 0, "no random query reached 64 units");
    assert.ok(stats.alternatives > 0, "no random query exercised a stem alternative");
  } finally {
    fts.close();
  }
});

// ---------------------------------------------------------------------------
// 5. Sentence queries find chunks containing only part
// ---------------------------------------------------------------------------

test("a long CJK question still finds the passage that holds part of it", () => {
  const fts = ftsTable();
  try {
    const protocol = fts.add({ body: "本文讲同步协议的设计。", title: "设计" });
    const replay = fts.add({ body: "重放攻击要用序号挡住。" });
    const unrelated = fts.add({ body: "别的内容，unrelated text" });

    const question = "同步协议怎么防重放";
    assert.deepEqual(
      queryWords(question).map(({ word }) => word),
      ["同步", "协议", "防重", "放"],
    );
    const ranked = fts.ranked(expr(question));
    assert.ok(ranked.includes(protocol), "the passage with 同步协议 is not found");
    assert.deepEqual(ranked, [protocol, replay]);
    assert.ok(!ranked.includes(unrelated));
  } finally {
    fts.close();
  }
});

// ---------------------------------------------------------------------------
// 6. Every pretokenized CJK code point is recognized by the tokenizer
// ---------------------------------------------------------------------------

// Pretokenization assumes each CJK code point is recognized as a word. Node regex properties and SQLite's
// tokenizer use independent Unicode data, so exhaustively check code points to catch silent failures after upgrades.
// With Node 26.13.1/Unicode 17.0/SQLite 3.54.1, 114171 unchanged code points match the four script properties;
// 115 unrecognized radical symbols and Korean tone marks are not letters/numbers.
// Requiring letters/numbers excludes them, leaving only tokenizer-recognized code points.
test("every code point treated as CJK is a token of the FTS tokenizer", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(CHUNK_FTS_DDL);
    // fts5vocab instance has one row per token occurrence; doc is the indexed row's rowid.
    db.exec("CREATE VIRTUAL TABLE vocab USING fts5vocab(chunk_fts, 'instance')");
    const insert = db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (?, ?, '', '', '')");
    const treated: number[] = [];
    db.exec("BEGIN");
    // Scan the fixed range through 0x10FFFF once, inserting each CJK code point with its code point as rowid.
    for (let cp = 1; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      // NFKC-rewritten code points never reach classification unchanged, so exclude them.
      if (c.normalize("NFKC") !== c) continue;
      const { terms } = tokenizeForIndex(c);
      // CJK code points receive spaces on both sides; other code points remain unchanged.
      if (terms !== ` ${c} `) continue;
      treated.push(cp);
      insert.run(cp, terms);
    }
    db.exec("COMMIT");

    const tokenOf = new Map<number, string>();
    for (const row of db.prepare("SELECT doc, term FROM vocab").iterate()) {
      tokenOf.set(Number(row.doc), String(row.term));
    }
    const hex = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
    const notTokens = treated.filter((cp) => tokenOf.get(cp) !== String.fromCodePoint(cp));
    assert.deepEqual(
      notTokens.slice(0, 20).map(hex),
      [],
      `${notTokens.length} code points are treated as CJK but the tokenizer does not read them as one token`,
    );

    // Require a lower bound so a broken predicate accepting nothing cannot pass vacuously; these scripts have over 110000 letters/numbers.
    assert.ok(treated.length > 110_000, `only ${treated.length} code points are treated as CJK`);
    // Required examples include Han, iteration/zero marks, kana, prolonged marks, Korean syllables, and extension B.
    for (const c of ["同", "々", "〇", "か", "カ", "ー", "한", "\u{20BB7}"]) {
      assert.ok(treated.includes(c.codePointAt(0) as number), `${c} must be treated as CJK`);
    }
    // Exclude tokenizer-unrecognized radicals/tone marks, plus Latin letters, digits, and punctuation.
    for (const c of ["\u2E80", "\u2EF3", "\u302E", "\u302F", "a", "1", "。"]) {
      assert.ok(
        !treated.includes(c.codePointAt(0) as number),
        `${hex(c.codePointAt(0) as number)} must not be treated as CJK`,
      );
    }
  } finally {
    db.close();
  }
});

test("a compound can span nearby words in one passage, but not isolated mentions", () => {
  const q = "仓库里的温度控制";
  assert.equal(keywordCoverage(q, ["仓库采用自动控制来调节温度。"]), null);
  for (const passages of [
    ["仓库温度。控制面板。"],
    ["仓库温度", "控制面板"],
    [`仓库温度${"无关文字".repeat(30)}控制面板`],
  ])
    assert.deepEqual(keywordCoverage(q, passages)?.missing, ["温度控制"]);
});

test("a repeated term can link two sentences but unrelated sentences cannot complete a query", () => {
  const query = "温室湿度调节";
  assert.equal(keywordCoverage(query, ["测量温室中的湿度。湿度可通过通风调节。"]), null);
  assert.ok(keywordCoverage(query, ["测量温室中的湿度。调节照明。"]));
});
