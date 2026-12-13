import { invalidArgument, StoreError } from "../errors.ts";
import { digest, type Fact, kinds, type Link, relations, stances, topicKey } from "../evidence/types.ts";
import { isDocId, tierAtMost, tierOfId } from "../ids.ts";
import type { Reducer } from "../replay.ts";
import { isPlainObject } from "../validation.ts";

export const RECORD = "evidence.record";
export const SCAN = "evidence.scan";
export type Locator = { doc: string; version: string; start: number; end: number; hash: string };
const hex = /^[0-9a-f]{64}$/u;

function field(value: unknown, name: string, max: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !value.isWellFormed() ||
    value.includes("\0") ||
    Buffer.byteLength(value) > max
  )
    throw invalidArgument(`${name} must be nonblank UTF-8 of at most ${max} bytes`);
  return value;
}

function choice<T extends string>(value: unknown, options: readonly T[], name: string): T {
  const found = options.find((option) => option === value);
  if (!found) throw invalidArgument(`${name} must be one of ${options.join(", ")}`);
  return found;
}

function list(value: unknown, name: string) {
  if (!Array.isArray(value) || value.length > 16)
    throw invalidArgument(`${name} must be an array of at most 16 strings`);
  const strings = [...new Set(Array.from(value, (v) => field(v, name, 256).trim()))].sort();
  if (name === "aliases" && strings.some((v) => !/[\p{L}\p{N}]/u.test(v)))
    throw invalidArgument("aliases need a letter or number");
  return strings;
}

export function checkedFact(raw: Record<string, unknown>): Fact {
  const kind = choice(raw.kind, kinds, "kind");
  const stance = choice(raw.stance, stances, "stance");
  if (raw.proposed !== undefined && typeof raw.proposed !== "boolean")
    throw invalidArgument("proposed must be a boolean");
  const topic = field(raw.topic, "topic", 256).trim();
  if (!/[\p{L}\p{N}]/u.test(topic)) throw invalidArgument("topic needs a letter or number");
  return {
    kind,
    stance,
    topic,
    claim: field(raw.claim, "claim", 4096),
    ...(raw.proposed === true && { proposed: true }),
    ...(raw.rationale !== undefined && { rationale: field(raw.rationale, "rationale", 4096) }),
    ...(raw.conditions !== undefined && { conditions: field(raw.conditions, "conditions", 2048) }),
    ...(raw.reconsiderWhen !== undefined && { reconsiderWhen: field(raw.reconsiderWhen, "reconsiderWhen", 2048) }),
    ...(raw.alternatives !== undefined && { alternatives: list(raw.alternatives, "alternatives") }),
    ...(raw.aliases !== undefined && { aliases: list(raw.aliases, "aliases") }),
  };
}

export function checkedLink(raw: unknown): Link | undefined {
  if (raw === undefined) return;
  if (!isPlainObject(raw) || typeof raw.target !== "string" || !hex.test(raw.target))
    throw invalidArgument("link needs a target evidence id");
  return { relation: choice(raw.relation, relations, "relation"), target: raw.target };
}

export function recordId(scope: string, source: Locator, fact: Fact, link: Link | undefined, origin: string): string {
  return digest([
    "record/1",
    scope,
    source.doc,
    source.version,
    source.start,
    source.end,
    source.hash,
    fact,
    link,
    origin,
  ]);
}

function locator(raw: unknown): raw is Locator {
  if (
    !isPlainObject(raw) ||
    !isDocId(raw.doc) ||
    typeof raw.version !== "string" ||
    !hex.test(raw.version) ||
    typeof raw.hash !== "string" ||
    !hex.test(raw.hash)
  )
    return false;
  const { start, end } = raw;
  return (
    typeof start === "number" &&
    Number.isSafeInteger(start) &&
    start >= 0 &&
    typeof end === "number" &&
    Number.isSafeInteger(end) &&
    end > start
  );
}

export const traceReducer: Reducer = {
  stream: "trace",
  version: 1,
  tables: ["evidence_records", "concepts", "concept_aliases", "evidence_edges", "evidence_scans"],
  kinds: new Set([RECORD, SCAN]),
  apply(view, event, payload) {
    const { prepare, maxTier, scope } = view;
    let source: unknown;
    try {
      source = JSON.parse(event.evidenceText ?? "null");
    } catch {
      return "malformed";
    }
    if (!locator(source) || !tierAtMost(tierOfId(source.doc), event.tier)) return "malformed";
    const key = [maxTier, scope, event.subject];
    if (event.kind === SCAN) {
      if (!hex.test(event.subject)) return "malformed";
      prepare("INSERT OR IGNORE INTO evidence_scans VALUES(?,?,?)").run(...key);
      return "applied";
    }
    const { origin } = payload;
    if (!isPlainObject(payload.fact) || (origin !== "recorded" && origin !== "model")) return "malformed";
    let fact: Fact, link: Link | undefined;
    try {
      fact = checkedFact(payload.fact);
      link = checkedLink(payload.link);
    } catch (error) {
      if (error instanceof StoreError) return "malformed";
      throw error;
    }
    if (origin === "model" && (!fact.proposed || link || fact.aliases?.length)) return "malformed";
    if (event.subject !== recordId(scope, source, fact, link, origin)) return "malformed";
    if (
      link &&
      !prepare("SELECT 1 FROM evidence_records WHERE max_tier=? AND scope=? AND id=?").get(maxTier, scope, link.target)
    )
      return "malformed";
    const topic = topicKey(fact.topic);
    prepare("INSERT OR IGNORE INTO evidence_records VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      ...key,
      event.seq,
      event.atMs,
      event.tier,
      source.doc,
      source.version,
      source.start,
      source.end,
      source.hash,
      topic,
      JSON.stringify(fact),
      origin,
    );
    if (link) prepare("INSERT OR IGNORE INTO evidence_edges VALUES(?,?,?,?,?)").run(...key, link.target, link.relation);
    if (!fact.proposed) {
      prepare("INSERT OR IGNORE INTO concepts VALUES(?,?,?)").run(maxTier, scope, topic);
      for (const alias of [topic, ...(fact.aliases ?? [])])
        prepare("INSERT OR IGNORE INTO concept_aliases VALUES(?,?,?,?,?)").run(
          maxTier,
          scope,
          topicKey(alias),
          topic,
          event.subject,
        );
    }
    return "applied";
  },
};
