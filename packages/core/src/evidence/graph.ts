import { tierRank } from "../ids.ts";
import { quotedPhrase } from "../tokenize.ts";
import { containsTerm, isShortCode, localSupport, type Route, routeQuery, wantsDecision } from "./query.ts";
import { type Anchor, type Assessment, type EvidenceRecord, type EvidenceReport, topicKey } from "./types.ts";

function isDecision(row: EvidenceRecord) {
  return row.kind === "decision" && row.stance !== "observed" && !row.proposed;
}

function compatible(row: EvidenceRecord, previous: EvidenceRecord) {
  if (row.scope !== previous.scope) return false;
  if (isShortCode(row.topic)) {
    const a = row.source,
      b = previous.source;
    const same = "session" in a ? "session" in b && a.session === b.session : "doc" in b && a.doc === b.doc;
    if (!same && !row.scope.startsWith("project:")) return false;
    if (!containsTerm(topicKey(previous.quote), row.topic)) return false;
  }
  return true;
}

export function resolveChain(records: EvidenceRecord[], route?: Route): EvidenceRecord[] {
  const ordered = records.slice().sort((a, b) => a.timeMs - b.timeMs);
  const settled: EvidenceRecord[] = [];
  const byId = new Map<string, EvidenceRecord>();
  const terms = new Set(route?.terms.map(topicKey));
  for (const row of ordered) {
    const previous =
      row.link || !row.relation || row.proposed
        ? undefined
        : settled.findLast(
            (old) =>
              compatible(row, old) &&
              (topicKey(old.topic) === topicKey(row.topic) ||
                old.aliases?.some((alias) => topicKey(alias) === topicKey(row.topic)) ||
                (terms.has(topicKey(old.topic)) && terms.has(topicKey(row.topic)))),
          );
    const short = isShortCode(row.topic) && route !== undefined && topicKey(row.topic) !== topicKey(route.topic);
    if (short && !row.link && (!previous || !row.relation)) continue;
    if (!row.proposed && previous && row.relation) {
      row.link = { relation: row.relation, target: previous.id };
      if (row.relation === "reaffirms" && row.stance === "observed") row.stance = previous.stance;
      if (tierRank(previous.tier) > tierRank(row.tier)) row.tier = previous.tier;
    }
    if (isDecision(row)) settled.push(row);
    byId.set(row.id, row);
  }
  for (const row of byId.values()) {
    if (!row.link) continue;
    const old = byId.get(row.link.target);
    if (!old) {
      delete row.link;
      continue;
    }
    switch (row.link.relation) {
      case "supersedes":
      case "refines":
        old.validity = "superseded";
        break;
      case "reaffirms":
        if (old.validity === "active") old.validity = "history";
        break;
      case "contradicts":
        if (old.validity === "active") old.validity = "contested";
        if (row.validity === "active") row.validity = "contested";
        break;
    }
  }
  const current = new Map<string, EvidenceRecord[]>();
  for (const row of byId.values()) {
    if (!isDecision(row) || row.validity !== "active") continue;
    const topic = topicKey(row.topic);
    const key = JSON.stringify([row.scope, route && terms.has(topic) ? topicKey(route.topic) : topic, row.conditions]);
    const group = current.get(key) ?? [];
    group.push(row);
    current.set(key, group);
  }
  for (const group of current.values()) {
    if (group.some((r) => r.stance === "adopted") && group.some((r) => r.stance !== "adopted"))
      for (const row of group) row.validity = "contested";
  }
  return [...byId.values()];
}

function accepts(row: EvidenceRecord, route: Route): boolean {
  return (
    isDecision(row) && (route.polarity === "either" || (row.stance === "adopted") === (route.polarity === "positive"))
  );
}

export type Resolution = { route: Route; chain: EvidenceRecord[]; ranked: EvidenceRecord[]; missing: string[] };
export function resolve(records: EvidenceRecord[], route: Route): Resolution {
  const chain = resolveChain(
    records.filter((r) => !(r.origin === "harvested" && r.kind === "finding" && r.aliases?.length)),
    route,
  );
  const decisions = chain.filter((row) => accepts(row, route));
  const missing: string[] = [];
  if (!wantsDecision(route)) {
    const active = chain.filter((r) => r.validity === "active");
    return {
      route,
      chain,
      missing,
      ranked: [...active.filter(isDecision).reverse(), ...active.filter((r) => !isDecision(r))],
    };
  }
  // A review of an unrelated decision about the same topic cannot fill a gap in the requested history.
  const roots = new Map<string, string>();
  for (const row of chain) roots.set(row.id, (row.link && roots.get(row.link.target)) ?? row.id);
  const reasons = decisions.filter((row) => row.rationale);
  const wanted = new Set((route.why ? reasons : decisions).map((row) => roots.get(row.id)));
  const related = chain.filter((row) => wanted.has(roots.get(row.id)) && !row.proposed);
  const active = related.filter((row) => row.validity === "active" && isDecision(row));
  const reviews = related.filter((row) => row.link?.relation === "reconsiders");
  if (!decisions.length) missing.push("decision");
  if (route.why && !reasons.length) missing.push("rationale");
  if (route.review && !reviews.length) missing.push("reconsideration");
  if (route.current && !active.length) missing.push("current");
  const enough =
    decisions.length &&
    (route.why ? reasons.length : (!route.current || active.length) && (!route.review || reviews.length));
  const ranked = enough
    ? [...new Set([...(route.why ? reasons : []), ...active.reverse(), ...related.filter((r) => r.link), ...decisions])]
    : [];
  return { route, chain, ranked, missing };
}

export const LOCAL_MIN = 0.81;
export const RANK_MIN = 0.5;
export const VECTOR_MIN = 0.1;

export function literalAbsence(queries: readonly string[], incomplete = false): Assessment {
  const query = queries[0]?.trim();
  if (
    !query ||
    queries.length !== 1 ||
    !/[\p{L}\p{N}]/u.test(query) ||
    (quotedPhrase(query) === undefined && /\p{L}/u.test(query))
  )
    return {};
  return {
    confident: false,
    evidence: {
      intent: "literal",
      topic: quotedPhrase(query) ?? query,
      status: incomplete ? "incomplete" : "absent",
      facets: { literal: [], concept: [], decisions: [] },
      chain: [],
    },
  };
}

export function unsupportedAlternatives(queries: readonly string[], texts: string[], incomplete = false) {
  if (queries.length < 2) return;
  const routes = queries.map((q) => routeQuery([q]));
  const first = routes[0];
  if (!first || routes.some((route) => !route || texts.some((text) => localSupport(route, text) >= LOCAL_MIN))) return;
  const base = resolve([], { ...first, topic: queries.join(" / ") });
  const info = assessment(base, [], false, incomplete);
  if (texts.length && !incomplete && info.evidence) info.evidence.status = "insufficient";
  return info;
}

function citedChain({ chain, ranked }: Resolution) {
  const limit = 10;
  if (chain.length <= limit) return chain;
  const ids = new Set<string>();
  const select = (row?: EvidenceRecord) => {
    if (row && ids.size < limit) ids.add(row.id);
    if (row?.link && ids.size < limit) ids.add(row.link.target);
  };
  select(ranked[0]);
  select(ranked.find((row) => row.link?.relation === "reconsiders"));
  select(ranked.find((row) => isDecision(row) && row.validity === "active"));
  for (const row of ranked) {
    if (ids.size >= limit) break;
    select(row);
  }
  for (let i = chain.length - 1; i >= 0 && ids.size < limit; i--) select(chain[i]);
  return chain.filter((row) => ids.has(row.id));
}

type Mention = { source: Anchor; text: string };
export function assessment(
  result: Resolution,
  mentions: Mention[],
  supported: boolean,
  incomplete = false,
): Assessment {
  const { route, chain, missing } = result;
  if (route.intent === "lookup" && supported && !chain.length && !missing.length) return {};
  const facets: EvidenceReport["facets"] = { decisions: [], literal: [], concept: [] };
  const literal = topicKey(route.topic);
  for (const { source, text } of supported ? mentions : []) {
    const field = containsTerm(topicKey(text), literal) ? facets.literal : facets.concept;
    if (field.length < 4) field.push(source);
  }
  const chosen = citedChain(result);
  facets.decisions = chosen.filter((row) => isDecision(row) && row.validity === "active").map((row) => row.id);
  const status = incomplete
    ? "incomplete"
    : supported
      ? missing.length
        ? "partial"
        : "supported"
      : mentions.length || chain.length
        ? "insufficient"
        : "absent";
  return {
    ...((!supported || missing.length > 0) && { confident: false as const }),
    evidence: {
      intent: route.intent,
      topic: route.topic,
      status,
      facets,
      chain: chosen,
      ...(chosen.length < chain.length && { omitted: chain.length - chosen.length }),
      ...(missing.length && { missing }),
    },
  };
}

// Preserve the exact byte range. A quote that cannot fit must be read through its locator.
export function limitReport(report: EvidenceReport, bytes: number | undefined): EvidenceReport {
  if (bytes === undefined) return report;
  return {
    ...report,
    chain: report.chain.map((row) => {
      const { id, source, tier, scope, kind, stance, validity, origin, link, timeMs } = row;
      const size = [
        row.quote,
        row.topic,
        row.claim,
        row.rationale,
        row.reconsiderWhen,
        row.conditions,
        ...(row.aliases ?? []),
        ...(row.alternatives ?? []),
      ].reduce((n, s) => n + Buffer.byteLength(s ?? ""), 0);
      if (size <= bytes) return row;
      const full = Buffer.byteLength(row.quote) <= bytes;
      return {
        id,
        source,
        tier,
        scope,
        kind,
        stance,
        validity,
        origin,
        ...(link && { link }),
        timeMs,
        topic: "",
        claim: "",
        quote: full ? row.quote : "",
        ...(!full && { quoteOmitted: true as const }),
      };
    }),
  };
}
