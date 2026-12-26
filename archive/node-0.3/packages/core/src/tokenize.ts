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

function jiebaWords(run: string): string[] {
  if (SINGLE.test(run)) return [];
  return cut_for_search(run, true).filter((word) => !SINGLE.test(word));
}

function indexWords(run: string): string[] {
  const words = jiebaWords(run);
  const extra = new Set(words.flatMap(hanBigrams));
  for (const word of words) extra.delete(word);
  return words.concat([...extra]);
}

function unigrams(run: string): string {
  return ` ${[...run].join("  ")} `;
}

/** pairs holds Jieba words, subwords and Han bigrams with 0 between runs. terms retains unigrams. */
export function tokenizeForIndex(text: string): { terms: string; pairs: string } {
  const runs: string[] = [];
  const terms = normalized(text).replace(CJK_RUN, (run) => {
    const words = indexWords(run);
    if (words.length) runs.push(words.join(" "));
    return unigrams(run);
  });
  return { terms, pairs: runs.join(" 0 ") };
}

type Run = { cjk: boolean; text: string; substantive?: boolean };

export function queryRuns(text: string, { tagCjk = false } = {}): Run[] {
  return splitQuery(text, undefined, tagCjk);
}

/**
 * Parts of speech that name no topic. Verbs, nouns and adjectives stay open: the dictionary tags many technical nouns
 * as verbs (缓存, 配置, 并发) or as names (索引, 张量).
 */
const CLOSED_CLASS = /^(?:[rdcupmqltfyohk]|e$)/u;

/**
 * A word the dictionary lacks is either a new term (熄屏, 会话库) or one the HMM fused from a function character and
 * what follows it (我过, 这版, 又些): it names a topic unless its first character alone is a closed-class word.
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

export function identifierForms(word: string): string[] {
  if (!/^[a-zA-Z][a-zA-Z0-9]*(_[a-zA-Z0-9]+)*$/u.test(word)) return [word];
  const parts = word.split(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/u);
  if (parts.length < 2 || parts.some((part) => part.length < 2)) return [word];
  return [word, word.includes("_") ? parts.join("") : parts.join("_")];
}

function matchOf(word: string, cjk: boolean): string {
  const columns = cjk && !SINGLE.test(word) ? "{pairs h_pairs}" : "{terms h_terms}";
  const forms = cjk ? alternatives(word) : identifierForms(word);
  const match = forms.map((form) => `${columns} : "${form.replaceAll('"', '""')}"`).join(" OR ");
  return forms.length > 1 ? `(${match})` : match;
}

export type QueryWord = { word: string; match: string; units: number };

export function quotedPhrase(query: string): string | undefined {
  const quoted = /^(?:"([^"]+)"|“([^“”]+)”)$/u.exec(query.trim());
  return quoted?.[1] ?? quoted?.[2];
}

export function phrasesOnly(queries: readonly string[]): boolean {
  const present = queries.filter((q) => typeof q === "string" && q.trim());
  return present.length > 0 && present.every((q) => quotedPhrase(q) !== undefined);
}

function phrase(text: string): string {
  return `"${normalized(text).replace(CJK_RUN, unigrams).replaceAll('"', '""')}"`;
}

export function nearWordsMatch(words: readonly QueryWord[], all: string): string {
  return `(${all}) AND terms : NEAR(${words.map(({ word }) => phrase(word)).join(" ")}, 40)`;
}

export function phraseMatch(text: string): string | null {
  return CONTENT.test(normalized(text)) ? `{terms h_terms} : ${phrase(text)}` : null;
}

export function queryWords(query: string): QueryWord[] {
  checkQuery(query);
  const word = quotedPhrase(query);
  if (word) {
    const match = phraseMatch(word);
    return match ? [{ word, match, units: 1 }] : [];
  }
  const words = new Map<string, QueryWord>();
  for (const { cjk, text } of contentRuns(query)) {
    if (words.has(text)) continue;
    words.set(text, { word: text, match: matchOf(text, cjk), units: 1 });
    if (words.size === MAX_QUERY_UNITS) break;
  }
  return [...words.values()];
}

export function buildMatch(query: string): string | null {
  return anyWordMatch(queryWords(query));
}

export function anyWordMatch(words: readonly QueryWord[]): string | null {
  return words.map((word) => word.match).join(" OR ") || null;
}

export function allWordsMatch(words: readonly QueryWord[]): string | null {
  if (words.length === 0 || (words.length === 1 && words[0]?.units === 1)) return null;
  return words.map((word) => word.match).join(" AND ");
}

export function hanCompoundMatch(query: string, words: readonly QueryWord[]): string | null {
  const quoted = quotedPhrase(query);
  const text = quoted ?? query.trim();
  if (!LONG_HAN.test(text)) return null;
  const parts = quoted ? queryWords(text) : words;
  if (
    parts.length < 2 ||
    parts.some(({ word }) => SINGLE.test(word)) ||
    parts.map(({ word }) => word).join("") !== text
  )
    return !quoted && text.length <= 16 ? phraseMatch(text) : null;
  return `{pairs h_pairs} : "${jiebaWords(text).join(" ")}" AND ${phraseMatch(text)}`;
}

export function libraryMatches(query: string, fused = false): string[] {
  const words = queryWords(query);
  const any = anyWordMatch(words);
  if (!any) return [];
  const only = words.length === 1 ? words[0]?.word : undefined;
  const identifier = only && identifierForms(only).length > 1 ? phraseMatch(only) : null;
  if (identifier) return [identifier, any];
  const fallback = [any];
  if (fused) {
    const typed = words.map(({ word, match }) => (identifierForms(word).length > 1 ? phraseMatch(word) : match));
    const exact = typed.join(" OR ");
    if (exact !== any) fallback.unshift(exact);
  }
  const all = words.some(({ word }) => SINGLE.test(word)) ? null : allWordsMatch(words);
  const compound = hanCompoundMatch(query, words);
  if (!all) return compound ? [compound, ...fallback] : fallback;
  const phrase = /^[a-zA-Z0-9_\s]+$/u.test(query) ? phraseMatch(query) : null;
  if (phrase) return [`(${all}) OR ${phrase}`, ...fallback];
  return compound ? [compound, all, ...fallback] : [all, ...fallback];
}

function closeWords(text: string, words: string[]): boolean {
  const [only] = words;
  if (words.length === 1 && only && only.length >= 4) {
    const parts = jiebaWords(only).filter((part) => part !== only);
    if (parts.join("") === only) words = parts;
  }
  if (words.length < 2 || words.length > MAX_QUERY_UNITS || !words.every((word) => text.includes(word))) return false;
  // Nearby words connect within a sentence. Only a repeated word can connect two sentences.
  const parent = words.map((_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i] as number;
    return i;
  };
  let remaining = words.length - 1;
  for (const sentence of text.split(/[。！？!?]|(?<!\d)\.(?!\d)/u)) {
    const positions = words.map((word) => sentence.indexOf(word));
    let previous = -1,
      end = -Infinity;
    for (;;) {
      let next = -1;
      for (const [i, at] of positions.entries())
        if (at >= 0 && (next < 0 || at < (positions[next] as number))) next = i;
      if (next < 0) break;
      const start = positions[next] as number;
      if (start - end < 40 && root(previous) !== root(next)) {
        parent[root(previous)] = root(next);
        if (--remaining === 0) return true;
      }
      previous = next;
      end = start;
      positions[next] = sentence.indexOf(words[next] as string, start + 1);
    }
  }
  return false;
}

export function keywordCoverage(query: string, passages: readonly string[]) {
  if (!passages.length || quotedPhrase(query) !== undefined) return null;
  const key = normalized(query).trim();
  if (!/[\s\p{Script=Han}]/u.test(key)) return null;
  const terms = new Map<string, { label: string; forms: string[]; words?: string[] }>();
  const fold = (text: string) =>
    text
      .normalize("NFD")
      .toLowerCase()
      .replace(/(?<=\p{Script=Latin})\p{M}+/gu, "")
      .normalize("NFC")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  for (const [run] of key.matchAll(CJK_RUN)) {
    let group = "";
    let words: string[] = [];
    const flush = () => {
      if (group) terms.set(group, { label: group, forms: [group], words: [...new Set(words)] });
      group = "";
      words = [];
    };
    for (const { word, tag: pos } of tag(run, true)) {
      if (
        PARTICLES.has(word) ||
        /^r/u.test(pos) ||
        (pos === "l" && word.startsWith("怎么")) ||
        (SINGLE.test(word) && (pos === "v" || (CLOSED_CLASS.test(pos) && !/^[dm]/u.test(pos))))
      ) {
        flush();
        continue;
      }
      group += word;
      if (!SINGLE.test(word) || /^[dm]/u.test(pos)) words.push(word);
    }
    flush();
  }
  const cjk = terms.size;
  for (const run of contentRuns(query)) {
    if (run.cjk) continue;
    const word = fold(run.text);
    if (word) terms.set(word, { label: run.text, forms: identifierForms(run.text).map((form) => ` ${fold(form)} `) });
  }
  if (terms.size === 1 && !/^\p{Script=Han}{2,}$/u.test(terms.keys().next().value ?? "")) return null;
  if (!terms.size || terms.size > MAX_QUERY_UNITS) return null;
  const compound =
    terms.size > 1 && /^\p{Script=Han}+$/u.test(key) && [...terms.values()].every((t) => t.words?.length)
      ? [...new Set([...terms.values()].flatMap((t) => t.words ?? []))]
      : [];
  const covered = new Set<string>();
  let best = 0;
  for (const text of passages) {
    const passage = normalized(text);
    const body = ` ${fold(passage.replace(CJK_RUN, (run) => ` ${run} `))} `;
    let count = 0;
    for (const [word, { forms, words }] of terms) {
      if (forms.some((form) => body.includes(form)) || (words && closeWords(passage, words))) {
        covered.add(word);
        count++;
      }
    }
    if (count === terms.size || closeWords(passage, compound)) return null;
    best = Math.max(best, count);
  }
  // Parallel translations can be in different passages.
  if (cjk && cjk < terms.size && covered.size === terms.size) return null;
  const missing = [...terms].flatMap(([word, term]) => (covered.has(word) ? [] : [term.label]));
  return { best, total: terms.size, missing };
}

/** Fraction of distinct CJK query words present in the hit, ignoring non-CJK terms in mixed queries. */
export function cjkCoverage(query: string, text: string): number | null {
  if (quotedPhrase(query) !== undefined) return null;
  if (text && /^\p{Script=Han}+$/u.test(query) && normalized(text).includes(query)) return 1;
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

export function checkQuery(query: unknown): asserts query is string {
  if (typeof query !== "string") throw invalidArgument("a query must be a string");
  if (query.length > MAX_QUERY_BYTES || Buffer.byteLength(query, "utf8") > MAX_QUERY_BYTES) {
    throw invalidArgument(`a query must be at most ${MAX_QUERY_BYTES} bytes of UTF-8`, { maxBytes: MAX_QUERY_BYTES });
  }
  if (!query.isWellFormed()) throw invalidArgument("a query must be well-formed Unicode (no lone surrogates)");
}
