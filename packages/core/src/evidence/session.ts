import type { DatabaseSync } from "node:sqlite";
import { resolve } from "./graph.ts";
import { expandAliases, type Route } from "./query.ts";
import { digest, type EvidenceRecord, type Fact, topicKey, validity } from "./types.ts";

export function sessionRecords(
  db: DatabaseSync,
  base: Route,
  filter: string,
  params: (string | number)[],
  project?: string,
  history: EvidenceRecord[] = [],
) {
  const from = `FROM entry_units u JOIN kept.entries e ON e.entry_id=u.entry_id
  JOIN kept.sessions s ON s.session_key=e.session_key JOIN kept.files f USING(id)
  WHERE e.role IN ('assistant','user') ${filter}`;
  const aliases = db.prepare(`SELECT u.fact ${from} AND u.unit_id IN
    (SELECT unit_id FROM unit_aliases WHERE alias IN (SELECT value FROM json_each(?)))`);
  const route = expandAliases(base, (keys) =>
    aliases.all(...params, keys).map((row) => {
      const fact: Fact = JSON.parse(String(row.fact));
      return [fact.topic, ...(fact.aliases ?? [])];
    }),
  );
  const rows = db
    .prepare(`SELECT u.entry_id,u.start_byte,u.end_byte,u.at_ms,u.fact,e.ordinal,s.id,s.cwd,
   substr(CAST(e.text AS BLOB),u.start_byte+1,u.end_byte-u.start_byte) AS quote
   ${from} AND u.topic_key IN (SELECT value FROM json_each(?)) ORDER BY u.at_ms,u.entry_id,u.start_byte`)
    .all(...params, JSON.stringify(route.terms.map(topicKey)));
  const records: EvidenceRecord[] = [];
  const entries = new Map<string, number>();
  for (const row of rows) {
    const fact: Fact = JSON.parse(String(row.fact));
    const source = {
      session: String(row.id),
      at: Number(row.ordinal),
      start: Number(row.start_byte),
      end: Number(row.end_byte),
    };
    const quote = Buffer.from(row.quote as Uint8Array).toString();
    const id = digest([source, quote]);
    const scope = project ?? `session:${digest([row.cwd || source.session])}`;
    records.push({
      ...fact,
      id,
      scope,
      tier: "personal",
      timeMs: Number(row.at_ms),
      source,
      quote,
      origin: "harvested",
      validity: validity(fact),
    });
    entries.set(id, Number(row.entry_id));
  }
  const local = () => ({ ...resolve(records, route), entries });
  if (!history.length || !records.length) return local();
  const combined = resolve([...history.map((r) => ({ ...r })), ...records.map((r) => ({ ...r }))], route);
  const linked = new Set(entries.keys());
  // Only ancestors of a visible turn may enter its history.
  for (const row of combined.chain.toReversed()) if (linked.has(row.id) && row.link) linked.add(row.link.target);
  const earlier = history.filter((row) => linked.has(row.id));
  return earlier.length ? { ...resolve([...earlier, ...records], route), entries } : local();
}
