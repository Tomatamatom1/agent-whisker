// Read-only checks of corpus files, question schema/counts, and exactly one occurrence of each evidence string.
// Missing or duplicate evidence makes hit byte ranges ambiguous; scripts/eval.ts and library.test.ts own scoring.
import assert from "node:assert/strict";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/** Repository-root evals/library directory, two levels above tests/evals. */
const EVAL_DIR = join(import.meta.dirname, "..", "..", "evals", "library");
const CORPUS_DIR = join(EVAL_DIR, "corpus");

/**
 * Exactly these seven sorted, slash-separated paths relative to corpus/ must exist.
 * Extra files become scoring distractors, invalidating baseline comparisons; missing files leave questions unanswerable.
 */
const EXPECTED_CORPUS = [
  "architecture.md",
  "specs/context.md",
  "specs/cut-core-infra.md",
  "specs/real-files.md",
  "specs/sessions-keep.md",
  "specs/sessions.md",
  "specs/shared-primitives.md",
];

/** Exactly five question keys; unexpected keys likely indicate typos and must not be silently ignored. */
const QUESTION_KEYS = ["evidence", "id", "lang", "queries", "style"];
/** Exactly two evidence keys. */
const EVIDENCE_KEYS = ["contains", "source"];
const LANGS = ["zh", "en", "mixed"];
const STYLES = ["keyword", "question"];

/** Subquery limit matches store.search/buildMatch: at most 1024 UTF-8 bytes. */
const QUERY_MAX_BYTES = 1024;
/** Minimum required question counts. */
const MIN_QUESTIONS = 40;
const MIN_ZH_KEYWORD = 15;
const MIN_ZH_QUESTION = 10;
const MIN_EN_OR_MIXED = 10;
/** Minimum questions targeting each corpus file, so no file is effectively untested. */
const MIN_QUESTIONS_PER_FILE = 2;
/** Corpus walk depth limit: the corpus is at most one directory deep; eight allows headroom while bounding accidental recursion. */
const MAX_WALK_DEPTH = 8;

/** CJK-character regex used only to validate lang labels; the search rule's letter-or-digit clause is unnecessary here. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC]/u;
/** Latin letters indicate English content; digits alone do not make a Chinese query mixed-language. */
const LATIN = /[A-Za-z]/;

/**
 * Returns sorted, slash-separated file paths relative to corpus/.
 * Rejects symlinks and nonregular files: the corpus must be an actual snapshot, not links back to docs/.
 * Recursion is bounded by MAX_WALK_DEPTH.
 */
function listCorpus(): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string, depth: number): void => {
    assert.ok(depth <= MAX_WALK_DEPTH, `corpus/ is nested deeper than ${MAX_WALK_DEPTH} levels at ${prefix}`);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel, depth + 1);
      else if (entry.isFile()) found.push(rel);
      else assert.fail(`corpus/${rel} is neither a regular file nor a directory (symlink?)`);
    }
  };
  walk(CORPUS_DIR, "", 0);
  return found.sort();
}

/**
 * Counts bytewise occurrences of needle in haystack, including overlaps (aa occurs twice in aaa).
 * Overlapping matches still define distinct evidence ranges for scoring.
 * Iterations are bounded by haystack's byte length.
 */
function countOccurrences(haystack: Buffer, needle: Buffer): number {
  let count = 0;
  let at = haystack.indexOf(needle, 0);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + 1);
  }
  return count;
}

/** Asserts a non-null, non-array JSON object with exactly keys, regardless of order; includes where in failures. */
function assertExactKeys(value: unknown, keys: string[], where: string): asserts value is Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value), `${where}: not a JSON object`);
  assert.deepEqual(Object.keys(value).sort(), keys, `${where}: keys must be exactly ${keys.join(", ")}`);
}

/** Expected ID for one-based question n: q01 through q99, then q100, without duplicates or gaps. */
function expectedId(n: number): string {
  return `q${String(n).padStart(2, "0")}`;
}

// Corpus: exactly the files in EXPECTED_CORPUS; neither corpus/ nor its entries may be symlinks.
// Questions: UTF-8 JSONL, one object per line, no blank lines, and a final newline; exactly id/lang/style/queries/evidence.
// IDs are consecutive and unique; lang is zh/en/mixed, style keyword/question.
// Each question has 1..3 unique, nonempty, valid-Unicode queries of at most 1024 UTF-8 bytes.
// Evidence is nonempty; each source is a slash-separated corpus-relative path that cannot escape via ..;
// contains stays on one line and occurs exactly once bytewise in its source.
// Require >=40 questions: >=15 Chinese keywords, >=10 Chinese questions, >=10 English or mixed;
// every corpus file must have >=2 questions.
// Validate lang labels for trustworthy grouping: every zh query has CJK and no Latin; en has no CJK;
// mixed covers the rest, including separate Chinese and English subqueries.
// This test validates fixtures only, never searches, so invalid evidence cannot pollute retrieval scores.
test("every question points at evidence that occurs exactly once in the corpus", () => {
  // Check exactly the expected corpus files; inspect corpus/ itself because readdir follows its symlink invisibly to child Dirents.
  assert.ok(lstatSync(CORPUS_DIR).isDirectory(), "evals/library/corpus must be a real directory, not a link");
  const corpus = listCorpus();
  assert.deepEqual(corpus, EXPECTED_CORPUS, "corpus/ must hold exactly the expected files");
  const corpusBytes = new Map<string, Buffer>();
  for (const rel of corpus) corpusBytes.set(rel, readFileSync(join(CORPUS_DIR, ...rel.split("/"))));

  // Check questions.jsonl's overall shape.
  const raw = readFileSync(join(EVAL_DIR, "questions.jsonl"));
  // Fatal UTF-8 decoding throws on invalid bytes instead of silently substituting U+FFFD.
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  assert.ok(!text.startsWith("\uFEFF"), "questions.jsonl must not start with a byte order mark");
  assert.ok(!text.includes("\r"), "questions.jsonl must use \\n line endings only");
  assert.ok(text.endsWith("\n"), "questions.jsonl must end with a newline");
  const lines = text.slice(0, -1).split("\n");

  // Count by (lang, style) and by corpus file.
  const byLangStyle = new Map<string, number>();
  const byFile = new Map<string, number>(corpus.map((rel) => [rel, 0]));

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    assert.ok(line.trim() !== "", `questions.jsonl line ${lineNo} is empty`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      assert.fail(`questions.jsonl line ${lineNo} is not valid JSON: ${String(error)}`);
    }
    assertExactKeys(parsed, QUESTION_KEYS, `line ${lineNo}`);
    const q = parsed;

    // Consecutive IDs also guarantee uniqueness: line n must have ID n.
    assert.equal(q.id, expectedId(lineNo), `line ${lineNo}: id must be ${expectedId(lineNo)}, got ${String(q.id)}`);
    const id = expectedId(lineNo);

    assert.ok(typeof q.lang === "string" && LANGS.includes(q.lang), `${id}: lang ${String(q.lang)}`);
    assert.ok(typeof q.style === "string" && STYLES.includes(q.style), `${id}: style ${String(q.style)}`);
    const lang = q.lang;

    // Queries: 1..3 nonempty, unique, valid-Unicode strings, each <=1024 UTF-8 bytes.
    const queries = q.queries;
    assert.ok(Array.isArray(queries), `${id}: queries is not an array`);
    assert.ok(queries.length >= 1 && queries.length <= 3, `${id}: ${queries.length} queries, expected 1 to 3`);
    queries.forEach((query: unknown, qi: number) => {
      const where = `${id} queries[${qi}]`;
      assert.ok(typeof query === "string", `${where}: not a string`);
      // Whitespace-only queries produce null in buildMatch, so count them as empty.
      assert.ok(query.trim() !== "", `${where}: empty`);
      assert.ok(query.isWellFormed(), `${where}: not well-formed Unicode (lone surrogate)`);
      const bytes = Buffer.byteLength(query, "utf8");
      assert.ok(bytes <= QUERY_MAX_BYTES, `${where}: ${bytes} UTF-8 bytes, limit ${QUERY_MAX_BYTES}`);
    });
    assert.equal(new Set(queries).size, queries.length, `${id}: duplicate sub-queries`);

    // Validate language labels as described above.
    const strings = queries as string[];
    const hasCjk = strings.map((s) => CJK.test(s));
    const hasLatin = strings.map((s) => LATIN.test(s));
    if (lang === "zh") {
      assert.ok(
        strings.every((_, i) => hasCjk[i] === true && hasLatin[i] === false),
        `${id}: lang zh but a query lacks Chinese or contains Latin letters: ${JSON.stringify(strings)}`,
      );
    } else if (lang === "en") {
      assert.ok(
        hasCjk.every((c) => !c),
        `${id}: lang en but a query contains Chinese: ${JSON.stringify(strings)}`,
      );
    } else {
      const someMixedQuery = strings.some((_, i) => hasCjk[i] === true && hasLatin[i] === true);
      const zhAndEnQueries = hasCjk.some((c) => c) && hasCjk.some((c) => !c);
      assert.ok(
        someMixedQuery || zhAndEnQueries,
        `${id}: lang mixed but no query mixes Chinese and English and the queries are not split between them: ${JSON.stringify(strings)}`,
      );
    }

    // Evidence: nonempty; source belongs to the corpus; contains stays on one line and occurs exactly once bytewise.
    const evidence = q.evidence;
    assert.ok(Array.isArray(evidence) && evidence.length >= 1, `${id}: evidence must be a non-empty array`);
    const filesHit = new Set<string>();
    const seen = new Set<string>();
    evidence.forEach((item: unknown, ei: number) => {
      const where = `${id} evidence[${ei}]`;
      assertExactKeys(item, EVIDENCE_KEYS, where);
      const { source, contains } = item;
      assert.ok(typeof source === "string", `${where}: source is not a string`);
      // Paths are corpus-relative and slash-separated, with no empty, dot, or dot-dot components, leading slash, or backslash.
      // Corpus membership below already prevents escape; this check gives a clearer syntax error.
      const segments = source.split("/");
      assert.ok(
        !source.includes("\\") && segments.every((s) => s !== "" && s !== "." && s !== ".."),
        `${where}: source ${JSON.stringify(source)} must be a plain relative path under corpus/ with / separators`,
      );
      const file = corpusBytes.get(source);
      assert.ok(file !== undefined, `${where}: source ${JSON.stringify(source)} is not a file in corpus/`);

      assert.ok(typeof contains === "string" && contains !== "", `${where}: contains must be a non-empty string`);
      assert.ok(contains.isWellFormed(), `${where}: contains is not well-formed Unicode`);
      // Multiline evidence could be split at blank-line chunk boundaries and is unlike a phrase an agent would recall.
      assert.ok(!/[\r\n]/.test(contains), `${where}: contains spans more than one line`);
      const count = countOccurrences(file, Buffer.from(contains, "utf8"));
      assert.equal(
        count,
        1,
        `${where}: ${JSON.stringify(contains)} occurs ${count} times in ${source}, expected exactly once`,
      );

      const key = `${source}\u0000${contains}`;
      assert.ok(!seen.has(key), `${where}: the same evidence is listed twice`);
      seen.add(key);
      filesHit.add(source);
    });

    const ls = `${lang}/${String(q.style)}`;
    byLangStyle.set(ls, (byLangStyle.get(ls) ?? 0) + 1);
    // Count a source only once per question even when multiple evidence items target it.
    for (const rel of filesHit) byFile.set(rel, (byFile.get(rel) ?? 0) + 1);
  });

  // Check minimum counts.
  const n = (key: string): number => byLangStyle.get(key) ?? 0;
  const summary = JSON.stringify(Object.fromEntries(byLangStyle));
  assert.ok(lines.length >= MIN_QUESTIONS, `${lines.length} questions, at least ${MIN_QUESTIONS} required`);
  assert.ok(n("zh/keyword") >= MIN_ZH_KEYWORD, `zh keyword: ${n("zh/keyword")} < ${MIN_ZH_KEYWORD} (${summary})`);
  assert.ok(n("zh/question") >= MIN_ZH_QUESTION, `zh question: ${n("zh/question")} < ${MIN_ZH_QUESTION} (${summary})`);
  const enOrMixed = n("en/keyword") + n("en/question") + n("mixed/keyword") + n("mixed/question");
  assert.ok(enOrMixed >= MIN_EN_OR_MIXED, `en or mixed: ${enOrMixed} < ${MIN_EN_OR_MIXED} (${summary})`);
  for (const [rel, count] of byFile) {
    assert.ok(
      count >= MIN_QUESTIONS_PER_FILE,
      `${rel}: ${count} questions point at it, at least ${MIN_QUESTIONS_PER_FILE} required`,
    );
  }
});
