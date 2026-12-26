// Library-search scoring, shared by the eval CLI and in-process tests. Owns the evaluation run (runLibraryEval: a
// disposable store built from evals/library/corpus/, each questions.jsonl entry searched and scored on its first
// eight hits), recall@1/@3/@8 and mrr@8 overall and by language and style, baseline serialization, and the record of
// core's parameters and revisions. CLI parsing and printing belong to eval.ts, baseline-regression assertions to
// tests/evals/library.test.ts, and retrieval and its tuning to core, whose constants are recorded here, not changed.
// Bad fields, languages, styles or evidence sources are rejected rather than turned into misleading scores.
//
// Reports are byte-identical across runs (tests/evals/library.test.ts runs twice; only the omitted temporary path
// varies): corpus paths are sorted, questions keep file order, metrics come from integer counts, and the store uses
// fixed user scope with the corpus directory as home, so each hit's source (its label) is its corpus-relative path
// and is matched to evidence by it, never by document ID. Chunks are assigned in scope/label/document order, so BM25
// ties, broken by chunk ID, follow labels. Fusion ties fall back to scope/document ID/ordinal, and user document IDs
// are random, so a fusion tie between two documents would follow them; this corpus and its questions produce none.
import { lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHUNK_MAX_BYTES, CHUNKER_REV } from "../packages/core/src/chunk.ts";
import { BM25_WEIGHTS, RRF_K } from "../packages/core/src/search.ts";
import { candidateDepth } from "../packages/core/src/search-budget.ts";
import { initStore, openStore, type Store } from "../packages/core/src/store.ts";
import { TOKENIZER_REV } from "../packages/core/src/tokenize.ts";

// ---------------------------------------------------------------------------
// Paths and constants
// ---------------------------------------------------------------------------

/** Repository root, one level above scripts/. */
const REPO_ROOT = join(import.meta.dirname, "..");
/** Evaluation directory: evals/library/. */
export const EVAL_DIR = join(REPO_ROOT, "evals", "library");
/** Seven Markdown corpus files; slash-separated corpus-relative paths are both ingest sources and evidence sources. */
export const CORPUS_DIR = join(EVAL_DIR, "corpus");
/** Questions: one JSON object per line. */
export const QUESTIONS_PATH = join(EVAL_DIR, "questions.jsonl");
/** Baseline scores, written by eval --write-baseline and read by the library regression test. */
export const BASELINE_PATH = join(EVAL_DIR, "baseline.json");

/** Results per question: 8, matching the deepest metric cutoff. */
export const EVAL_LIMIT = 8;
/** Four metric names in table, baseline and test order. */
export const METRICS = ["recall@1", "recall@3", "recall@8", "mrr@8"] as const;
/** Three language values and two style values, also defining group order. */
export const LANGS = ["zh", "en", "mixed"] as const;
export const STYLES = ["keyword", "question"] as const;
/** Baseline format version. Increment for shape/meaning changes; tests reject unknown versions with a regeneration hint. */
export const BASELINE_FORMAT = 1;

/** Ingest at open tier and search with a personal view, which includes open documents. */
const CORPUS_TIER = "open";
const SEARCH_MAX_TIER = "personal";
/** Event actor/entry values used only in this disposable store's journal. */
const EVAL_ACTOR = "system:library-eval";
const EVAL_ENTRY = "eval";
/** Disposable-store device ID; never contributes to scores. */
const EVAL_DEVICE_ID = "eval";
/**
 * Fixed user scope: with the corpus directory as home, labels are distinct corpus-relative paths, so chunk IDs,
 * assigned in scope/label/document order, repeat between runs. User document IDs are random and differ between runs.
 */
const EVAL_SCOPE = "user";

/**
 * Bound loops/recursion well above this fixture's 7 files, one directory level and 61 questions.
 * Reject excess files, directory cycles or oversized question files rather than truncate and mis-score.
 */
const MAX_CORPUS_FILES = 200;
const MAX_WALK_DEPTH = 8;
const MAX_QUESTIONS = 2000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Lang = (typeof LANGS)[number];
export type Style = (typeof STYLES)[number];
export type Metric = (typeof METRICS)[number];

/** Evidence: source text from a slash-separated corpus-relative file. */
export type Evidence = { source: string; contains: string };

/** One questions.jsonl row. Pass queries unchanged to one search; hitting any evidence item counts as success. */
export type EvalQuestion = {
  id: string;
  lang: Lang;
  style: Style;
  queries: string[];
  evidence: Evidence[];
};

/**
 * Scores for a question group. questions is its size; firstHit has EVAL_LIMIT (8) integer counts,
 * where firstHit[k-1] counts first hits at rank k. Misses are questions minus their sum. Store
 * counts to avoid rounding drift. metricsFrom derives four full-precision doubles from these
 * counts; all are zero for an empty group.
 */
export type GroupScore = { questions: number; firstHit: number[]; metrics: Record<Metric, number> };

/** Groups: overall, three languages and two styles. */
export type EvalGroups = { all: GroupScore; lang: Record<Lang, GroupScore>; style: Record<Style, GroupScore> };

/** Tokenizer/chunker revisions; changes require regenerating the baseline. */
export type EvalRevs = { tokenizerRev: string; chunkerRev: string };

/** Scoring parameters; changing any requires regenerating the baseline. */
export type EvalParams = {
  /** Chunk byte limit from chunk.ts CHUNK_MAX_BYTES. */
  chunkMaxBytes: number;
  searchPerQuery: number;
  /** Fusion constant from search.ts RRF_K. */
  rrfK: number;
  /** BM25 weights for body terms/pairs and title terms/pairs, from search.ts BM25_WEIGHTS. */
  bm25Weights: number[];
  /** Per-search limit: EVAL_LIMIT. */
  limit: number;
};

/** One result block. Omit scope/ID: scope is fixed user and source uniquely identifies the document. */
export type EvalHit = {
  /** Document source: corpus-relative path. */
  source: string;
  /** Block ordinal within its document. */
  ordinal: number;
  /** Half-open UTF-8 byte range [start, end) in extracted text. */
  start: number;
  end: number;
  /** Unmodified fusion score. */
  score: number;
  /** Whether this block hits any evidence for the question. */
  evidence: boolean;
};

/** Question result: rank is the first hit (1..8), or null if absent; hits are search blocks in rank order. */
export type QuestionOutcome = {
  id: string;
  lang: Lang;
  style: Style;
  rank: number | null;
  hits: EvalHit[];
};

/**
 * Complete evaluation report: revs/params record the run's core revisions/settings; corpus.files
 * counts ingested files and corpus.chunks comes from indexStatus. questions counts inputs, groups
 * holds scores, missed lists IDs without top-eight hits in question order, and outcomes records
 * per-question ranks/top-eight blocks for verbose/JSON output, not baselines. Runs are byte-identical.
 */
export type EvalReport = {
  revs: EvalRevs;
  params: EvalParams;
  corpus: { files: number; chunks: number };
  questions: number;
  groups: EvalGroups;
  missed: string[];
  outcomes: QuestionOutcome[];
};

/**
 * baseline.json contents: copy shared EvalReport fields, but omit verbose block outcomes whose
 * ranges change with chunking. Store ranks as ID -> 1..8 or null so diffs show which questions
 * improved/regressed after tuning. format is BASELINE_FORMAT. Dates/commits belong in the eval README,
 * not the baseline; the commit does not yet exist when writing it.
 */
export type Baseline = {
  format: number;
  revs: EvalRevs;
  params: EvalParams;
  corpus: { files: number; chunks: number };
  questions: number;
  groups: EvalGroups;
  missed: string[];
  ranks: Record<string, number | null>;
};

/** Optional runLibraryEval settings; the CLI uses defaults. */
export type EvalOptions = {
  deep?: boolean;
  /** Parent for the disposable work directory, default os.tmpdir(). Tests provide an empty directory and assert cleanup. */
  tmpRoot?: string;
  /** Override questions.jsonl inputs; tests inject invalid questions to check error-path cleanup. */
  questions?: readonly EvalQuestion[];
};

// ---------------------------------------------------------------------------
// Revisions and parameters
// ---------------------------------------------------------------------------

/** Current TOKENIZER_REV and CHUNKER_REV from core. */
export function currentRevs(): EvalRevs {
  return { tokenizerRev: TOKENIZER_REV, chunkerRev: CHUNKER_REV };
}

/** Current core parameters plus evaluation limit. Return a fresh object, copying arrays. */
export function currentParams(deep = false): EvalParams {
  return {
    chunkMaxBytes: CHUNK_MAX_BYTES,
    searchPerQuery: candidateDepth(deep),
    rrfK: RRF_K,
    bm25Weights: [...BM25_WEIGHTS],
    limit: EVAL_LIMIT,
  };
}

// ---------------------------------------------------------------------------
// Read corpus and questions
// ---------------------------------------------------------------------------

/**
 * List all corpus files as slash-separated relative paths, string-sorted independently of filesystem
 * order. Reject symlinks/nonregular files: the corpus must be a real copy. Bound recursion by
 * MAX_WALK_DEPTH and file count by MAX_CORPUS_FILES, throwing on excess. Read-only.
 */
export function listCorpus(dir: string = CORPUS_DIR): string[] {
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  const found: string[] = [];
  const walk = (at: string, prefix: string, depth: number): void => {
    if (depth > MAX_WALK_DEPTH) throw new Error(`corpus is nested deeper than ${MAX_WALK_DEPTH} levels at ${prefix}`);
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(at, entry.name), rel, depth + 1);
      else if (entry.isFile()) found.push(rel);
      else throw new Error(`corpus/${rel} is neither a regular file nor a directory`);
      if (found.length > MAX_CORPUS_FILES) throw new Error(`corpus has more than ${MAX_CORPUS_FILES} files`);
    }
  };
  walk(dir, "", 0);
  return found.sort();
}

/** Whether value is a nonempty array of strings. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string");
}

/**
 * Read questions.jsonl in line order. Require JSON objects, unique string IDs, allowed lang/style,
 * nonempty string query arrays and nonempty evidence arrays with nonempty source/contains strings.
 * Throw Error with line number for invalid inputs or excess MAX_QUESTIONS. Read-only; detailed
 * fixture validation belongs to question tests.
 */
export function loadQuestions(path: string = QUESTIONS_PATH): EvalQuestion[] {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n").filter((line) => line !== "");
  if (lines.length > MAX_QUESTIONS) throw new Error(`${path} has more than ${MAX_QUESTIONS} questions`);
  const seen = new Set<string>();
  return lines.map((line, index) => {
    const where = `${path} line ${index + 1}`;
    const q = JSON.parse(line) as Record<string, unknown>;
    const { id, lang, style, queries, evidence } = q;
    if (typeof id !== "string" || id === "" || seen.has(id)) throw new Error(`${where}: missing or duplicate id`);
    seen.add(id);
    if (!(LANGS as readonly unknown[]).includes(lang)) throw new Error(`${where}: lang ${String(lang)}`);
    if (!(STYLES as readonly unknown[]).includes(style)) throw new Error(`${where}: style ${String(style)}`);
    if (!isStringArray(queries)) throw new Error(`${where}: queries must be a non-empty array of strings`);
    if (!Array.isArray(evidence) || evidence.length === 0)
      throw new Error(`${where}: evidence must be a non-empty array`);
    const checked = evidence.map((item: unknown, i: number): Evidence => {
      const e = item as Record<string, unknown>;
      if (typeof e.source !== "string" || e.source === "" || typeof e.contains !== "string" || e.contains === "") {
        throw new Error(`${where}: evidence[${i}] needs a non-empty source and contains`);
      }
      return { source: e.source, contains: e.contains };
    });
    return { id, lang: lang as Lang, style: style as Style, queries: [...queries], evidence: checked };
  });
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

/**
 * lcm(1..8) = 840: express rank-k reciprocal as (840/k)/840, with integer 840/k.
 * One final division yields a correctly rounded double independent of summation order.
 */
const MRR_DENOMINATOR = 840;

/**
 * Compute four metrics from questions and firstHit (GroupScore). recall@k is top-k first hits
 * divided by questions; mrr@8 averages reciprocal first-hit rank, with misses zero. Each uses one
 * integer division, making results bit-stable and baseline comparisons free of accumulation drift:
 * with equal denominators, correctly rounded results are monotonic in the numerator.
 * Return four zeros for no questions, never NaN. Pure.
 */
export function metricsFrom(questions: number, firstHit: readonly number[]): Record<Metric, number> {
  if (questions === 0) return { "recall@1": 0, "recall@3": 0, "recall@8": 0, "mrr@8": 0 };
  const within = (k: number): number => firstHit.slice(0, k).reduce((sum, n) => sum + n, 0);
  const rrNumerator = firstHit.reduce((sum, n, i) => sum + n * (MRR_DENOMINATOR / (i + 1)), 0);
  return {
    "recall@1": within(1) / questions,
    "recall@3": within(3) / questions,
    "recall@8": within(EVAL_LIMIT) / questions,
    "mrr@8": rrNumerator / (MRR_DENOMINATOR * questions),
  };
}

/** Count firstHit for one group and compute its GroupScore through metricsFrom. Pure. */
function scoreGroup(outcomes: readonly QuestionOutcome[]): GroupScore {
  const firstHit = new Array<number>(EVAL_LIMIT).fill(0);
  for (const o of outcomes) {
    if (o.rank !== null) firstHit[o.rank - 1] = (firstHit[o.rank - 1] ?? 0) + 1;
  }
  return { questions: outcomes.length, firstHit, metrics: metricsFrom(outcomes.length, firstHit) };
}

/** Compute overall, per-language and per-style scores. Pure. */
function scoreGroups(outcomes: readonly QuestionOutcome[]): EvalGroups {
  const byLang = (lang: Lang) => scoreGroup(outcomes.filter((o) => o.lang === lang));
  const byStyle = (style: Style) => scoreGroup(outcomes.filter((o) => o.style === style));
  return {
    all: scoreGroup(outcomes),
    lang: { zh: byLang("zh"), en: byLang("en"), mixed: byLang("mixed") },
    style: { keyword: byStyle("keyword"), question: byStyle("question") },
  };
}

/**
 * Return [name, score] rows in order: all, lang=zh/en/mixed, style=keyword/question.
 * Tables/tests use this order and names for failure messages. Pure.
 */
export function groupList(groups: EvalGroups): [string, GroupScore][] {
  return [
    ["all", groups.all],
    ...LANGS.map((lang): [string, GroupScore] => [`lang=${lang}`, groups.lang[lang]]),
    ...STYLES.map((style): [string, GroupScore] => [`style=${style}`, groups.style[style]]),
  ];
}

// ---------------------------------------------------------------------------
// Hits
// ---------------------------------------------------------------------------

/** Evidence range [start, end) in extracted UTF-8 bytes. */
type EvidenceRange = { source: string; start: number; end: number };

/**
 * Find every bytewise needle start in haystack, including overlaps, matching question tests. At most haystack.length
 * iterations.
 */
function occurrences(haystack: Buffer, needle: Buffer): number[] {
  const found: number[] = [];
  let at = haystack.indexOf(needle, 0);
  while (at !== -1) {
    found.push(at);
    at = haystack.indexOf(needle, at + 1);
  }
  return found;
}

/**
 * Locate evidence contains in source's extracted UTF-8 bytes from the texts map, not original-file
 * bytes: extraction strips BOM and normalizes newlines, so offsets can differ. Throw Error if source
 * was not ingested or contains occurs other than once: zero makes success impossible; multiple
 * occurrences make the range ambiguous.
 */
function evidenceRange(id: string, evidence: Evidence, texts: ReadonlyMap<string, Buffer>): EvidenceRange {
  const text = texts.get(evidence.source);
  if (text === undefined) throw new Error(`${id}: evidence source ${evidence.source} is not a corpus file`);
  const needle = Buffer.from(evidence.contains, "utf8");
  const at = occurrences(text, needle);
  if (at.length !== 1 || at[0] === undefined) {
    throw new Error(
      `${id}: ${JSON.stringify(evidence.contains)} occurs ${at.length} times in the extracted text of ${evidence.source}, expected exactly once`,
    );
  }
  return { source: evidence.source, start: at[0], end: at[0] + needle.byteLength };
}

/**
 * A block hits evidence if source matches and their half-open byte ranges overlap.
 * All corpus sources are distinct within one scope, so source uniquely identifies the document.
 */
function hitsEvidence(hit: { source: string; start: number; end: number }, ranges: readonly EvidenceRange[]): boolean {
  return ranges.some((r) => r.source === hit.source && hit.start < r.end && r.start < hit.end);
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/**
 * Run evaluation and return EvalReport; options supplies the temporary parent and optional questions.
 * Create agent-whisker-eval-XXXXXX under tmpRoot (default system temp), initialize with a generated
 * public key (private key unused/unrecorded), and open without yield timers because no other
 * process uses this store. Ingest sorted corpus files at open tier in fixed user scope, without
 * project registration. Build the index and require every document indexed without failures. Read
 * each evidence source once and locate its extracted-byte ranges. Search each question with
 * user scope, personal tier and limit 8; reject stale or dropped results, find first hits and score groups.
 * The same code/corpus/questions produce byte-identical reports, including outcomes. Always close
 * and remove the work directory on success or error. Throws Error for invalid corpus/questions,
 * ambiguous evidence, incomplete index or stale/dropped results; core/filesystem errors propagate.
 * Writes only inside the disposable directory, removed before return/throw; never touches ~/.agent-whisker
 * or reads external source files. Usually takes a second or two, mostly indexing.
 */
export function runLibraryEval(options: EvalOptions = {}): EvalReport {
  const questions = options.questions === undefined ? loadQuestions() : [...options.questions];
  const files = listCorpus();
  const work = mkdtempSync(join(options.tmpRoot ?? tmpdir(), "agent-whisker-eval-"));
  let store: Store | undefined;
  try {
    const home = join(work, "home");
    initStore({ home, deviceId: EVAL_DEVICE_ID });
    store = openStore({ home, yieldCheck: false });
    const scope = EVAL_SCOPE;

    const docIds = new Map<string, string>();
    for (const source of files) {
      const { docId } = store.ingestFile(
        {
          scope,
          tier: CORPUS_TIER,
          path: join(CORPUS_DIR, ...source.split("/")),
          actor: EVAL_ACTOR,
          entry: EVAL_ENTRY,
        },
        { homeDir: CORPUS_DIR },
      );
      docIds.set(source, docId);
    }

    store.syncIndex();
    const status = store.indexStatus();
    if (!status.present || status.docs !== files.length || status.failedTotal !== 0) {
      throw new Error(`the evaluation index is incomplete: ${JSON.stringify(status)}`);
    }

    // Read extracted text only for evidence sources, once per file.
    const texts = new Map<string, Buffer>();
    for (const q of questions) {
      for (const e of q.evidence) {
        const docId = docIds.get(e.source);
        if (docId === undefined) throw new Error(`${q.id}: evidence source ${e.source} is not a corpus file`);
        if (texts.has(e.source)) continue;
        // No locator and a budget no text reaches: the whole extracted text of the current version.
        const { text } = store.readSection({
          scopes: [scope],
          docId,
          maxTier: SEARCH_MAX_TIER,
          maxBytes: Number.MAX_SAFE_INTEGER,
        });
        texts.set(e.source, Buffer.from(text, "utf8"));
      }
    }

    const outcomes: QuestionOutcome[] = [];
    for (const q of questions) {
      const ranges = q.evidence.map((e) => evidenceRange(q.id, e, texts));
      const result = store.search({
        scopes: [scope],
        maxTier: SEARCH_MAX_TIER,
        queries: q.queries,
        limit: EVAL_LIMIT,
        deep: options.deep ?? false,
      });
      if (result.stale || result.dropped !== 0) {
        throw new Error(
          `${q.id}: search returned stale=${result.stale} dropped=${result.dropped}; the evaluation index must be caught up and complete`,
        );
      }
      const hits = result.hits.map(
        (h): EvalHit => ({
          source: h.source,
          ordinal: h.ordinal,
          start: h.start,
          end: h.end,
          score: h.score,
          evidence: hitsEvidence(h, ranges),
        }),
      );
      const first = hits.findIndex((h) => h.evidence);
      outcomes.push({ id: q.id, lang: q.lang, style: q.style, rank: first === -1 ? null : first + 1, hits });
    }

    return {
      revs: currentRevs(),
      params: currentParams(options.deep),
      corpus: { files: files.length, chunks: status.chunks },
      questions: questions.length,
      groups: scoreGroups(outcomes),
      missed: outcomes.filter((o) => o.rank === null).map((o) => o.id),
      outcomes,
    };
  } finally {
    // Close connections/release shared locks before removing the directory; even a close failure must not prevent cleanup.
    try {
      store?.close();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

/** Convert a report into baseline.json content (Baseline). Pure. */
export function toBaseline(report: EvalReport): Baseline {
  return {
    format: BASELINE_FORMAT,
    revs: report.revs,
    params: report.params,
    corpus: report.corpus,
    questions: report.questions,
    groups: report.groups,
    missed: report.missed,
    ranks: Object.fromEntries(report.outcomes.map((o) => [o.id, o.rank])),
  };
}

/**
 * Serialize JSON with two-space indentation, one object key per line and compact arrays of
 * numbers/strings/null (short firstHit, bm25Weights and missed arrays are easier to read/diff).
 * End with newline. JSON.stringify preserves double precision without rounding, so JSON.parse
 * round-trips the value. Pure; recursion matches nesting depth (at most four in the baseline).
 */
export function formatJson(value: unknown, indent = ""): string {
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || typeof v !== "object")) {
      return `[${value.map((v) => JSON.stringify(v)).join(", ")}]`;
    }
    const inner = `${indent}  `;
    return `[\n${value.map((v) => `${inner}${formatJson(v, inner)}`).join(",\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    const inner = `${indent}  `;
    return `{\n${entries.map(([k, v]) => `${inner}${JSON.stringify(k)}: ${formatJson(v, inner)}`).join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

/**
 * Write a report as a baseline via sibling baseline.json.tmp-<pid>, then rename to path
 * (default BASELINE_PATH), preventing partial baselines. Remove temp files on failure and rethrow.
 * Return the content written. Side effect: replace path.
 */
export function writeBaseline(report: EvalReport, path: string = BASELINE_PATH): Baseline {
  const baseline = toBaseline(report);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${formatJson(baseline)}\n`);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  return baseline;
}

/**
 * Read baseline JSON from path (default BASELINE_PATH), returning parsed content without validation;
 * tests check individual fields for clearer failures. Throw Error with generation instructions if
 * missing, or propagate SyntaxError for malformed JSON. Read-only.
 */
export function readBaseline(path: string = BASELINE_PATH): Baseline {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`${path} does not exist: run \`node scripts/eval.ts --write-baseline\` to create it`);
    }
    throw error;
  }
  return JSON.parse(text) as Baseline;
}
