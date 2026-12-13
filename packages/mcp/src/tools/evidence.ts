import type { Assessment } from "@agent-whisker/core";
import { isoSecond } from "./text.ts";

/** What hits are worth when the question asked for a decision and no record of one was found. */
export function undecidedNote(evidence: Assessment["evidence"], hits: number): string | null {
  if (!hits || evidence?.chain.length || (evidence?.intent !== "decision" && evidence?.intent !== "evolution"))
    return null;
  return `No recorded decision about ${JSON.stringify(evidence.topic)} was found. These hits come from ordinary search and may still hold the answer.`;
}

export function evidenceFields(result: Assessment, cap = 480, secondary = false) {
  const e = result.evidence;
  if (!e || (secondary && e.intent === "lookup" && !e.chain.length)) return {};
  const chain = e.chain.map((r) => {
    let budget = Math.min(cap, 480);
    const keep = (s: string | undefined) => {
      if (!s || Buffer.byteLength(s) > budget) return false;
      budget -= Buffer.byteLength(s);
      return true;
    };
    return {
      id: r.id,
      kind: r.kind,
      stance: r.stance,
      validity: r.validity,
      source: r.source,
      origin: r.origin,
      tier: r.tier,
      time: isoSecond(r.timeMs),
      ...(r.link && { link: r.link }),
      ...(keep(r.quote) ? { quote: r.quote } : { quote_omitted: true }),
      ...(keep(r.rationale) && { rationale: r.rationale }),
      ...(keep(r.reconsiderWhen) && { reconsider_when: r.reconsiderWhen }),
      ...(keep(r.conditions) && { conditions: r.conditions }),
      ...(r.claim !== r.quote && keep(r.claim) && { claim: r.claim }),
    };
  });
  return { evidence: { ...e, chain }, ...(result.confident === false && { confident: false }) };
}
