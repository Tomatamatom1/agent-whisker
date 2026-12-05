// Index and query tokenization share normalization and script boundaries, but use different Jieba modes.
import { cut, cut_for_search, tag } from "jieba-wasm";
import { invalidArgument } from "./errors.ts";

export const TOKENIZER_REV = "t3";
export const MAX_QUERY_BYTES = 1024;
export const MAX_QUERY_UNITS = 64;
export const CJK_WEAK_COVERAGE = 0.5;

const CJK_RUN = /[[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC]&&[\p{L}\p{N}]]+/gv;
const SOFT_BREAK =
  /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[ \t]*\r?\n[ \t]*(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu;
const CONTENT = /[\p{L}\p{N}]/u;
const MULTI_CONTENT = /[\p{L}\p{N}].*[\p{L}\p{N}]/u;
const SINGLE = /^.$/u;
const LONG_HAN = /^\p{Script=Han}{3,}$/u;
const PARTICLES = new Set([
  ..."的了呢吗吧呀啊哦着过得地是在和与或把被对给从到还会能",
  ..."怎么 如何 多少 多长 什么 为什么 哪些 哪个 哪里 是否 有没有 一个 正在 一下 怎样 时候 一次 通过 之后 之前 不让".split(
    " ",
  ),
]);
const EN_QUESTION_STOPWORDS = new Set(
  (
    "what which who whom whose when where why how is are was were be been being do does did have has had " +
    "can could will would shall should may might the a an to of in on at by for with from into about as " +
    "i me my mine you your yours we our"
  ).split(" "),
);

function sentenceWord(token: string): string {
  const match = /^([("'«“‘]*)([\p{L}\p{N}]+)([?"')»”’.,;:!]*)$/u.exec(token);
  if (!match) return token;
  const [, opening = "", word = "", closing = ""] = match;
  if (/[('"]/u.test(opening) !== /[)'"]/u.test(closing)) return token;
  return SINGLE.test(word) && !EN_QUESTION_STOPWORDS.has(word.toLowerCase()) ? token : word;
}

function normalized(text: string): string {
  return text.normalize("NFKC").replace(SOFT_BREAK, "").replaceAll("\u0000", " ");
}

function hanBigrams(word: string): string[] {
  if (!LONG_HAN.test(word)) return [];
  const points = Array.from(word);
  return points.slice(1).map((next, index) => points[index] + next);
}

function indexWords(run: string): string[] {
  if (SINGLE.test(run)) return [];
  const words = cut_for_search(run, true).filter((word) => !SINGLE.test(word));
  const extra = new Set(words.flatMap(hanBigrams));
  for (const word of words) extra.delete(word);
  return words.concat([...extra]);
}

/** The historical `pairs` columns hold Jieba words, dictionary subwords and Han bigrams; `terms` retains unigrams. */
export function tokenizeForIndex(text: string): { terms: string; pairs: string } {
  const runs: string[] = [];
  const terms = normalized(text).replace(CJK_RUN, (run) => {
    const words = indexWords(run);
    if (words.length) runs.push(words.join(" "));
    return ` ${[...run].join("  ")} `;
  });
  return { terms, pairs: runs.join(" 0 ") };
}

type Run = { cjk: boolean; text: string; substantive?: boolean };

/**
 * Segment mixed text into Jieba query words and non-CJK blocks, preserving technical identifiers as typed.
 * With tagCjk, each CJK word also says whether it can name a topic (substantiveReading).
 */
export function queryRuns(text: string, { tagCjk = false } = {}): Run[] {
  return splitQuery(text, undefined, tagCjk);
}

/**
 * Parts of speech that name no topic: pronouns, adverbs, conjunctions, particles, prepositions, numerals and measures,
 * set phrases, time and position words, interjections and modal particles. Verbs, nouns and adjectives stay open: the
 * dictionary tags many technical nouns as verbs (缓存, 配置, 并发) or as names (索引, 张量).
 */
const CLOSED_CLASS = /^(?:[rdcupmqltfyohk]|e$)/u;

/**
 * Whether a multi-character CJK word can name a topic. A dictionary word can unless its part of speech is closed.
 * A word the dictionary lacks is either a new term (熄屏, 会话库) or one the HMM fused from a function character and
 * what follows it (我过, 这版, 又些): it can unless its first character alone is a closed-class word.
 */
function substantiveReading(word: string, pos: string): boolean {
  if (SINGLE.test(word)) return false;
  const known = tag(word, false);
  if (known.length === 1 && known[0]?.word === word) return !CLOSED_CLASS.test(pos);
  const first = tag([...word][0] ?? "", false)[0];
  return first === undefined || !CLOSED_CLASS.test(first.tag);
}

function splitQuery(text: string, attached?: Set<Run>, tagCjk = false): Run[] {
  const runs: Run[] = [];
  const other = (block: string, leftCjk: boolean, rightCjk: boolean): void => {
    for (const match of block.matchAll(/\S+/gu)) {
      const word = match[0];
      if (!CONTENT.test(word)) continue;
      const run = { cjk: false, text: sentenceWord(word) };
      runs.push(run);
      if (word.length === 1 && ((leftCjk && match.index === 0) || (rightCjk && match.index + 1 === block.length)))
        attached?.add(run);
    }
  };
  const value = normalized(text);
  let end = 0;
  for (const match of value.matchAll(CJK_RUN)) {
    other(value.slice(end, match.index), end > 0, true);
    const run = match[0];
    if (tagCjk) {
      for (const token of tag(run, true))
        runs.push({ cjk: true, text: token.word, substantive: substantiveReading(token.word, token.tag) });
    } else {
      for (const word of SINGLE.test(run) ? [run] : cut(run, true)) runs.push({ cjk: true, text: word });
    }
    end = match.index + run.length;
  }
  other(value.slice(end), end > 0, false);
  return runs;
}

function contentRuns(text: string): Run[] {
  const attached = new Set<Run>();
  const runs = splitQuery(text, attached);
  const filterParticles = runs.some(({ text }) => MULTI_CONTENT.test(text));
  const content = runs.filter((run) =>
    run.cjk
      ? !filterParticles || !PARTICLES.has(run.text)
      : attached.has(run) || !EN_QUESTION_STOPWORDS.has(run.text.toLowerCase()),
  );
  return content.length ? content : runs;
}

/** Allow stems of HMM-fused determiner phrases, not arbitrary substrings of dictionary words such as 那不勒斯. */
function alternatives(word: string): string[] {
  if (!/^[那这每各]\p{Script=Han}{2,}$/u.test(word) || cut(word, false).length === 1) return [word];
  const stem = word.slice(1);
  return [word, ...new Set([stem, ...hanBigrams(stem)].filter((form) => !PARTICLES.has(form)))];
}

function matchOf(word: string, cjk: boolean): string {
  const columns = cjk && !SINGLE.test(word) ? "{pairs h_pairs}" : "{terms h_terms}";
  const forms = cjk ? alternatives(word) : [word];
  const match = forms.map((form) => `${columns} : "${form.replaceAll('"', '""')}"`).join(" OR ");
  return forms.length > 1 ? `(${match})` : match;
}

/** One complete, quoted FTS5 query word. */
export type QueryWord = { word: string; match: string; units: number };

export function queryWords(query: string): QueryWord[] {
  checkQuery(query);
  const words = new Map<string, QueryWord>();
  for (const { cjk, text } of contentRuns(query)) {
    if (words.has(text)) continue;
    words.set(text, { word: text, match: matchOf(text, cjk), units: 1 });
    if (words.size === MAX_QUERY_UNITS) break;
  }
  return [...words.values()];
}

export function buildMatch(query: string): string | null {
  return (
    queryWords(query)
      .map((word) => word.match)
      .join(" OR ") || null
  );
}

export function allWordsMatch(words: readonly QueryWord[]): string | null {
  if (words.length === 0 || (words.length === 1 && words[0]?.units === 1)) return null;
  return words.map((word) => word.match).join(" AND ");
}

/** Fraction of distinct CJK query words present in the hit, ignoring non-CJK terms in mixed queries. */
export function cjkCoverage(query: string, text: string): number | null {
  const wanted = new Set(
    contentRuns(query)
      .filter((run) => run.cjk)
      .map((run) => run.text),
  );
  if (!wanted.size) return null;
  const total = wanted.size;
  const singles = [...wanted].some((word) => SINGLE.test(word));
  const stems = new Map<string, string[]>();
  for (const word of wanted) {
    for (const stem of alternatives(word).slice(1)) {
      const parents = stems.get(stem);
      if (parents) parents.push(word);
      else stems.set(stem, [word]);
    }
  }
  for (const [run] of normalized(text).matchAll(CJK_RUN)) {
    for (const word of indexWords(run)) {
      wanted.delete(word);
      for (const parent of stems.get(word) ?? []) wanted.delete(parent);
    }
    if (singles) for (const char of run) wanted.delete(char);
    if (!wanted.size) break;
  }
  return (total - wanted.size) / total;
}

function checkQuery(query: unknown): asserts query is string {
  if (typeof query !== "string") throw invalidArgument("a query must be a string");
  if (query.length > MAX_QUERY_BYTES || Buffer.byteLength(query, "utf8") > MAX_QUERY_BYTES) {
    throw invalidArgument(`a query must be at most ${MAX_QUERY_BYTES} bytes of UTF-8`, { maxBytes: MAX_QUERY_BYTES });
  }
  if (!query.isWellFormed()) throw invalidArgument("a query must be well-formed Unicode (no lone surrogates)");
}
