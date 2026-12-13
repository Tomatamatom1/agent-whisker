import type { Assessment } from "@agent-whisker/core";
import { isoSecond } from "./text.ts";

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
