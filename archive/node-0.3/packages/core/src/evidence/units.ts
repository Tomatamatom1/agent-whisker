import type { DatabaseSync } from "node:sqlite";
import { type Extracted, topicKey } from "./types.ts";

export function unitWriter(db: DatabaseSync, documents: boolean) {
  const table = documents ? "doc_units" : "entry_units";
  const key = documents ? "scope,doc_id,version,text_hash,seq" : "entry_id";
  const where = documents ? "scope=? AND doc_id=?" : "entry_id BETWEEN ? AND ?";
  const insert = db.prepare(`INSERT OR IGNORE INTO ${table}(${key},start_byte,end_byte,topic_key,fact,at_ms)
    VALUES(${documents ? "?,?,?,?,?" : "?"},?,?,?,?,?)`);
  const alias = db.prepare("INSERT OR IGNORE INTO unit_aliases(unit_id,alias) VALUES(?,?)");
  const unlink = db.prepare(`DELETE FROM unit_aliases WHERE unit_id IN (SELECT unit_id FROM ${table} WHERE ${where})`);
  const remove = db.prepare(`DELETE FROM ${table} WHERE ${where}`);
  for (const stmt of [insert, alias, unlink, remove]) stmt.setReadBigInts(true);
  return {
    add({ fact, start, end, timeMs }: Extracted, at: number, ...identity: (string | number)[]) {
      const key = topicKey(fact.topic);
      const row = insert.run(...identity, start, end, key, JSON.stringify(fact), timeMs ?? at);
      if (!Number(row.changes) || !fact.aliases?.length || fact.proposed) return;
      for (const term of [key, ...fact.aliases.map(topicKey)]) if (term) alias.run(row.lastInsertRowid, term);
    },
    remove(first: number | string, last: number | string) {
      unlink.run(first, last);
      remove.run(first, last);
    },
  };
}
