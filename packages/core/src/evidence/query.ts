import { cjkCoverage, identifierForms, keywordCoverage, phraseMatch, queryWords, quotedPhrase } from "../tokenize.ts";
import { isNoise } from "./harvest.ts";
import { type EvidenceReport, topicKey } from "./types.ts";

const dictionary = [
  ["Axiomatic Design", "公理设计", "公理化设计", "FR-DP independence"],
  [
    "sentence-aware chunking",
    "sentence chunking",
    "sentence-based chunking",
    "按句切块",
    "按句子切块",
    "按句分块",
    "按句切分",
    "句子感知切块",
    "C1",
  ],
];

export type Route = {
  intent: EvidenceReport["intent"];
  topic: string;
  terms: string[];
  polarity: "positive" | "negative" | "either";
  why: boolean;
  review: boolean;
  current: boolean;
  learned: boolean;
};

const why = /\bwhy\b|为什么|为何|原因|理由/iu;
const review = /re[- ]?(?:consider|test|visit|evaluat)|reviewed|重审|重新考虑|重新评估|复测|重新测试|再考虑|再议/iu;
const current =
  /\bstill (?:valid|active|in (?:use|force)|true|applicable)|\bstill using\b|\bcurrent (?:status|decision)|现在(?:是否|还|仍|的决策|采用|用什么|有效)|仍[然旧]?(?:有效|适用|成立|在用)|还有效|目前(?:是否|仍|的决策|采用)|现行(?:决策|规则)/iu;
const decision =
  /\b(?:adopt(?:ed|ing)?|reject(?:ed|ing)?|defer(?:red|ring)?|use|choose|chose|decision|decide|accept(?:ed)?|postpone|select(?:ed)?)\b|采用|选择|选了|决定|决策|暂缓|推迟|拒绝|采纳|否决|放弃|没用|不用|不先做|不做|不上/iu;
const negative =
  /\b(?:reject|defer|postpone|declin|not |never |wasn['’]t|didn['’]t|haven['’]t)|(?:没[有]?|未|不)(?:采用|用|选|采纳|先做|做|上)|暂缓|推迟|拒绝|否决|放弃/iu;
const positive = /\b(?:adopt|accept|choose|chose|use|select)|采用|选择|选了|采纳/iu;
const presence =
  /^(?:is there|are there|do we have|have we (?:ever )?(?:mentioned|discussed)|有没有|是否有|有无|提到过|记录过)|(?:提到过|讨论过|记录过|有记录)吗/iu;
const definition = /^(?:what (?:is|are)|什么是|请解释|介绍一下)|是什么[?？]?$/iu;

function subjectOf(query: string): string {
  return (
    query
      .normalize("NFKC")
      .trim()
      .replace(
        /^(?:请问|我们|项目|团队|当时|当初|后来|之前|关于|对|曾经|最初|为什么|为何|有没有|是否有|是否|有无|有过|什么是|请解释|介绍一下|重新考虑|重新评估|重审|复测|讨论|提到|记录|现在|目前|还在使用|仍在使用|还在用|仍在用|还在|仍然|继续|曾|过|不先做|不做|不上|[没不未]有?|拒绝|选择|选了|暂缓|推迟|决定|采纳|采用|放弃|否决|用|了|的|\s)+/u,
        "",
      )
      .replace(
        /^(?:(?:is there|are there|do we have|what is|what[’']s|what are|wasn[’']t|was not|have we|has the team|did we|did the team|should we|are we still using|is|was|why|didn't we|didn’t we|haven't we|we|not|never|a|an|any|the|ever|records? of|mentions? of|information about|mentioned|discussed|what did we decide (?:on|about)|end up|adopt(?:ed|ing)?|use|choose|reject(?:ed)?|defer(?:red)?|revisit(?:ed)?|reconsider(?:ed)?|retest(?:ed)?|review(?:ed)?|accept(?:ed)?|select|current (?:status|decision) (?:on|of)|decision (?:on|about))\s+)+/iu,
        "",
      )
      .split(
        /[?？。]|[,，]\s*(?:为什么|为何|有没有|是否)|(?:现在|目前|后来|的(?:相关)?决策|的记录|的资料|的原因|的理由|还有效|仍然|是否|有没有|有记录吗|是什么|提到过吗|讨论过吗)|\s+(?:still (?:valid|in use)|(?:ever )?re(?:considered|visited|tested)|(?:been )?(?:adopted|rejected|deferred|accepted|reviewed)|and (?:did|have|why|was|what|is))\b/iu,
      )[0]
      ?.replace(/(?:吗|呢|了|的|[.!,:，；;“”"'’\s])+$/gu, "")
      .replace(/^[“”"'\s]+/gu, "")
      .trim() ?? ""
  );
}

export function routeQuery(queries: readonly string[]): Route | undefined {
  const query = queries[0]?.trim();
  if (!query || quotedPhrase(query) !== undefined || !/\p{L}/u.test(query)) return;
  const asksWhy = why.test(query);
  const asksReview = review.test(query);
  const asksCurrent = current.test(query);
  const asksDecision =
    decision.test(query) &&
    (asksWhy ||
      /[?？]|^(?:did|have|was|has|is|why|we (?:adopted|rejected|deferred)|是否|我们|项目)|的(?:相关)?决策|decision (?:on|about)/iu.test(
        query,
      ));
  const intent =
    asksReview || asksCurrent
      ? "evolution"
      : asksDecision
        ? "decision"
        : presence.test(query)
          ? "presence"
          : definition.test(query)
            ? "concept"
            : "lookup";
  const topic = intent === "lookup" ? query : subjectOf(query) || query;
  const route: Route = {
    intent,
    topic,
    terms: [topic],
    polarity: /有没有(?:采用|选择|采纳|用)/u.test(query)
      ? "either"
      : negative.test(query)
        ? "negative"
        : positive.test(query)
          ? "positive"
          : "either",
    why: asksWhy,
    review: asksReview,
    current: asksCurrent,
    learned: false,
  };
  const compact = topic.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
  if (compact !== topic && dictionary.some((group) => group.includes(compact))) route.terms.push(compact);
  const expanded = expand(route, dictionary, false);
  if (
    queries.length > 1 &&
    (expanded.intent !== "concept" || !queries.every((q) => expanded.terms.some((t) => topicKey(t) === topicKey(q))))
  )
    return;
  return expanded;
}

// Only an exact term can open a concept. Short codes such as C1 need a contextual link.
function expand(route: Route, sets: readonly (readonly string[])[], learned = true): Route {
  const terms = new Map(route.terms.map((term) => [topicKey(term), term]));
  for (const group of sets) {
    if (
      !group.some(
        (alias) => terms.has(topicKey(alias)) && (!isShortCode(alias) || topicKey(alias) === topicKey(route.topic)),
      )
    )
      continue;
    for (const alias of group) if (terms.size < 32 && !terms.has(topicKey(alias))) terms.set(topicKey(alias), alias);
  }
  if (terms.size === route.terms.length) return route;
  return {
    ...route,
    terms: [...terms.values()],
    intent: route.intent === "lookup" ? "concept" : route.intent,
    learned: learned || route.learned,
  };
}

export function expandAliases(base: Route, lookup: (keys: string) => string[][]): Route {
  let route = base;
  let pending = base.terms;
  for (let depth = 0; depth < 3 && pending.length && route.terms.length < 32; depth++) {
    const keys = pending.filter((term) => !isShortCode(term) || topicKey(term) === topicKey(base.topic)).map(topicKey);
    if (!keys.length) break;
    const next = expand(route, [...lookup(JSON.stringify(keys)), ...dictionary]);
    pending = next.terms.slice(route.terms.length);
    route = next;
  }
  return route;
}

export function isShortCode(term: string) {
  return /^[a-z]\d{1,3}$/iu.test(term);
}

export function wantsDecision(route?: Route) {
  return route?.intent === "evolution" || route?.intent === "decision";
}

function lexicalTerms(route: Route): string[] {
  return route.terms.filter((term) => !isShortCode(term) || term === route.topic);
}

export function conceptMatches(route: Route): string[] {
  const clauses = lexicalTerms(route)
    .map(phraseMatch)
    .filter((s): s is string => s !== null);
  return clauses.length > 1 ? [clauses[0] as string, clauses.slice(1).join(" OR ")] : clauses;
}

export function containsTerm(text: string, term: string) {
  const needle = topicKey(term);
  if (!needle) return false;
  const word = (c: string) => /[a-z0-9]/iu.test(c);
  for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + 1)) {
    if (word(needle[0] ?? "") && word(text[index - 1] ?? "")) continue;
    if (word(needle.at(-1) ?? "") && word(text[index + needle.length] ?? "")) continue;
    return true;
  }
  return false;
}

function measurementTerms(text: string) {
  const units = [
    [/\d\s*(?:[kMGm]?W|watts?)\b/u, "power"],
    [/\d\s*(?:psi|bar|kPa)\b/iu, "pressure"],
    [/\d\s*(?:m|k)?(?:hz|hertz)\b/iu, "frequency"],
    [/\d\s*(?:°[CF]|kelvin)\b/iu, "temperature"],
  ] as const;
  const terms: string[] = units.filter(([pattern]) => pattern.test(text)).map(([, word]) => word);
  const range = /\b(\d{1,2}):\d\d\s*(?:to|[-–—])\s*(\d{1,2}):\d\d\b/iu.exec(text);
  if (range && Number(range[1]) > Number(range[2])) terms.push("night");
  return [text, ...terms].join(" ");
}

export function parallelTerms(route: Route, texts: string[]) {
  if (
    route.intent !== "lookup" ||
    texts.length < 2 ||
    !/\p{Script=Han}/u.test(route.topic) ||
    !/[a-z]/iu.test(route.topic)
  )
    return false;
  const words = route.topic.trim().split(/\s+/u);
  if (words.length < 2 || words.some((word) => !/^[\p{Script=Han}a-z0-9_-]+$/iu.test(word))) return false;
  return words.every((word) => texts.some((text) => !isNoise(text) && containsTerm(topicKey(text), word)));
}

function subjectSupport(query: string, text: string) {
  if (/^\p{Script=Han}+(?:\s+\p{Script=Han}+)+$/u.test(query) && keywordCoverage(query, [text])?.best === 0) return 0;
  const terms = queryWords(query)
    .map((w) => w.word)
    .filter((w) => w.length > 1 && !/^(?:long|many|much|that|and|the|its|last)$/iu.test(w));
  if (terms.length < 2) return 1;
  const body = topicKey(text);
  const found = terms.map((word) => identifierForms(word).some((form) => containsTerm(body, form)));
  if (terms.some((term, i) => found[i] && (/[a-z][A-Z]|[_./]/u.test(term) || text.includes(`\x60${term}\x60`))))
    return 1;
  const count = found.filter(Boolean).length;
  if (terms.length > 3 && ((found[0] && found[1]) || count >= 3)) return 0.9;
  return count / terms.length;
}

export function localSupport(route: Route, text: string): number {
  if (isNoise(text)) return 0;
  const body = topicKey(text);
  if (lexicalTerms(route).some((term) => containsTerm(body, term))) return 1;
  if (route.intent !== "lookup") return 0;
  if (/(?:吗|呢|多少|怎么|如何|哪[一几些个种]|什么|怎样|多大|多久)[?？]?$/u.test(route.topic)) {
    const keywords = queryWords(route.topic)
      .map((w) => w.word)
      .filter((w) => w.length >= 2);
    if (keywords.length >= 2 && keywords.length <= 3 && /^\p{Script=Han}+[?？]?$/u.test(route.topic))
      return Math.max(
        0,
        ...text
          .slice(0, 16384)
          .split(/[.!?。！？\n]/u)
          .map((sentence) => keywords.filter((w) => sentence.includes(w)).length / keywords.length),
      );
    const count = keywords.filter((w) => body.includes(topicKey(w)) || cjkCoverage(w, text) === 1).length;
    return count >= Math.min(2, keywords.length) && count > 0 ? 0.9 : 0;
  }
  if (/^\p{Script=Han}{3,16}$/u.test(route.topic)) {
    const core = route.topic.replace(
      /^(?:查看|寻找|查找|观察|介绍|说明|解释|搜索|查询|了解|分析)(?=\p{Script=Han}{4})/u,
      "",
    );
    const compact = body.replace(/中的|的|和|与|(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
    if (compact.includes(core)) return 0.95;
    let best = 0;
    for (const sentence of text.split(/[.!?。！？\n]/u)) {
      if (!/\p{Script=Han}/u.test(sentence)) continue;
      best = Math.max(best, cjkCoverage(core, sentence) ?? 0);
    }
    return best;
  }
  const symbols = route.topic.split(/\s+/u).filter((s) => /[a-z][A-Z]/u.test(s));
  if (symbols.length && symbols.every((symbol) => containsTerm(body, symbol))) return 1;
  if (/^[a-z0-9]+(?:\s+[a-z0-9]+){1,2}$/iu.test(route.topic)) {
    const coverage = keywordCoverage(route.topic, [measurementTerms(text)]);
    return coverage ? coverage.best / coverage.total : 1;
  }
  return subjectSupport(route.topic, text);
}
