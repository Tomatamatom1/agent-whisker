import { createHash } from "node:crypto";
import type { Tier } from "../ids.ts";

export const kinds = ["decision", "finding", "constraint", "rule", "reconsider_trigger"] as const;
export const stances = ["adopted", "rejected", "deferred", "observed"] as const;
export const relations = ["supersedes", "reaffirms", "refines", "reconsiders", "contradicts"] as const;
export type Relation = (typeof relations)[number];
export type Link = { relation: Relation; target: string };

export type Fact = {
  kind: (typeof kinds)[number];
  stance: (typeof stances)[number];
  topic: string;
  claim: string;
  rationale?: string;
  alternatives?: readonly string[];
  conditions?: string;
  reconsiderWhen?: string;
  aliases?: readonly string[];
  proposed?: true;
  relation?: Relation;
};
type Span = { start: number; end: number };
export type DocAnchor = Span & { doc: string; version: string; from: string };
export type SessionAnchor = Span & { session: string; at: number };
export type Anchor = DocAnchor | SessionAnchor;
export type EvidenceRecord = Fact & {
  id: string;
  scope: string;
  tier: Tier;
  source: Anchor;
  timeMs: number;
  quote: string;
  quoteOmitted?: true;
  origin: "recorded" | "harvested" | "model";
  validity: "active" | "history" | "superseded" | "contested" | "proposed";
  link?: Link;
};
export type EvidenceReport = {
  intent: "concept" | "decision" | "evolution" | "presence" | "lookup" | "literal";
  topic: string;
  status: "supported" | "partial" | "insufficient" | "absent" | "incomplete";
  facets: { decisions: string[]; concept: Anchor[]; literal: Anchor[] };
  chain: EvidenceRecord[];
  omitted?: number;
  missing?: string[];
  coverage?: { best: number; total: number };
};
export type Assessment = { evidence?: EvidenceReport; confident?: false };
export type EvidenceInput = Omit<Fact, "claim" | "relation"> & {
  scope: string;
  doc: string;
  version: string;
  quote: string;
  start?: number;
  claim?: string;
  link?: Link;
};
export type EvidenceQuery = { scopes: readonly string[]; maxTier: Tier; topic?: string };
export type EvidenceReceipt = { id: string; changed: boolean };
export type Extracted = Span & { fact: Fact; timeMs?: number };

export function docAnchor(doc: string, version: string, start: number, end: number): DocAnchor {
  return { doc, version, start, end, from: `${start}-${end}@${version.slice(0, 12)}` };
}

export function digest(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function topicKey(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s‐‑–—_-]+/gu, " ")
    .trim();
}

export function validity(fact: Fact): EvidenceRecord["validity"] {
  return fact.proposed ? "proposed" : fact.kind === "reconsider_trigger" ? "history" : "active";
}
