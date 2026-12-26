import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { getBlob } from "../blobs.ts";
import type { CallContext } from "../context.ts";
import { peekIndexDb } from "../db.ts";
import { sha256, toHex } from "../encoding.ts";
import { asArgumentCheck, invalidArgument, StoreError } from "../errors.ts";
import { checkCharRange, decodeStrict } from "../extract.ts";
import { checkTier, type Tier } from "../ids.ts";
import { readIndex, storeSyncIndex } from "../index-db.ts";
import { checkScopes, isUnderFolder, onWindows } from "../library-filters.ts";
import { readCursor } from "../replay.ts";
import { readState } from "../state.ts";
import { checkQueryObject } from "../validation.ts";
import { resolveChain } from "./graph.ts";
import { expandAliases, type Route, routeQuery } from "./query.ts";
import {
  digest,
  docAnchor,
  type EvidenceQuery,
  type EvidenceRecord,
  type Fact,
  type Relation,
  topicKey,
  validity,
} from "./types.ts";

type View = EvidenceQuery & { folder?: string | undefined; docKinds?: readonly string[] | undefined };
type Row = Record<string, unknown>;
function permitted(ctx: CallContext, view: View, row: Row) {
  return (
    (!view.docKinds || view.docKinds.includes(String(row.doc_kind))) &&
    (!view.folder || isUnderFolder(String(row.source), view.folder, onWindows(ctx)))
  );
}

const lookup = `SELECT d.source,d.doc_kind,d.current_version,d.tier,v.text_hash
 FROM documents d JOIN versions v USING(max_tier,scope,doc_id)
 WHERE d.max_tier=? AND d.scope=? AND d.doc_id=? AND v.version=? AND d.deleted=0`;

function definitions(db: DatabaseSync, scopes: string, keys: string) {
  return db
    .prepare(`SELECT scope,doc_id,version,text_hash,fact FROM doc_units
 WHERE unit_id IN (SELECT unit_id FROM unit_aliases WHERE alias IN (SELECT value FROM json_each(?)))
 AND scope IN (SELECT value FROM json_each(?))`)
    .all(keys, scopes);
}

export function libraryAliases(ctx: CallContext, view: View, route: Route, session = false): Route {
  const scopes = JSON.stringify(view.scopes);
  return expandAliases(route, (keys) => {
    let glossary: Row[] = [];
    if (!session) glossary = readIndex(ctx, (db) => definitions(db, scopes, keys)).found ?? [];
    else if (existsSync(ctx.paths.index)) {
      try {
        const opened = ctx.openedIndex();
        const peek = opened ?? peekIndexDb(ctx.paths.index);
        if (peek)
          try {
            glossary = definitions(peek, scopes, keys);
          } finally {
            if (!opened) peek.close();
          }
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
      }
    }
    return readState(ctx, (db) => {
      const sets: string[][] = [];
      const add = (fact: Fact) => {
        if (!fact.proposed && fact.aliases?.length) sets.push([fact.topic, ...fact.aliases]);
      };
      if (glossary.length) {
        const doc = db.prepare(lookup);
        for (const row of glossary) {
          const fact: Fact = JSON.parse(String(row.fact));
          const d = doc.get(view.maxTier, String(row.scope), String(row.doc_id), String(row.version));
          if (d && d.current_version === row.version && d.text_hash === row.text_hash && permitted(ctx, view, d))
            add(fact);
        }
      }
      const records = db
        .prepare(`SELECT r.fact,d.source,d.doc_kind FROM concept_aliases a
   JOIN evidence_records r ON r.max_tier=a.max_tier AND r.scope=a.scope AND r.id=a.record_id
   JOIN documents d ON d.max_tier=r.max_tier AND d.scope=r.scope AND d.doc_id=r.doc_id
   WHERE a.max_tier=? AND a.scope IN (SELECT value FROM json_each(?)) AND a.alias IN (SELECT value FROM json_each(?))
   AND d.deleted=0 AND d.current_version=r.version`)
        .all(view.maxTier, scopes, keys);
      for (const row of records) if (permitted(ctx, view, row)) add(JSON.parse(String(row.fact)));
      return sets;
    });
  });
}

function recorded(db: DatabaseSync, view: View, keys: string | undefined) {
  const related = `WITH RECURSIVE related(scope,id) AS (
   SELECT scope,id FROM evidence_records WHERE max_tier=?1 AND scope IN (SELECT value FROM json_each(?2))
    AND topic_key IN (SELECT value FROM json_each(?3))
   UNION SELECT a.scope,e.older FROM related a JOIN evidence_edges e ON e.max_tier=?1 AND e.scope=a.scope AND e.newer=a.id
   UNION SELECT a.scope,e.newer FROM related a JOIN evidence_edges e ON e.max_tier=?1 AND e.scope=a.scope AND e.older=a.id
 )`;
  const sql = `${keys ? related : ""}
 SELECT r.*,d.source,d.doc_kind,d.current_version,v.text_hash,e.older,e.relation
 FROM evidence_records r JOIN documents d USING(max_tier,scope,doc_id)
 JOIN versions v USING(max_tier,scope,doc_id,version)
 LEFT JOIN evidence_edges e ON e.scope=r.scope AND e.max_tier=r.max_tier AND e.newer=r.id
 WHERE r.max_tier=?1 AND r.scope IN (SELECT value FROM json_each(?2)) AND d.deleted=0
 ${keys ? "AND (r.scope,r.id) IN related" : ""} ORDER BY r.seq`;
  return db.prepare(sql).all({ "?1": view.maxTier, "?2": JSON.stringify(view.scopes), ...(keys && { "?3": keys }) });
}

export function libraryRecords(ctx: CallContext, view: View, route?: Route) {
  const keys = route && JSON.stringify(route.terms.map(topicKey));
  const units =
    readIndex(ctx, (db) =>
      db
        .prepare(`SELECT u.*,d.version AS indexed FROM doc_units u
 JOIN docs d USING(scope,doc_id) WHERE u.scope IN (SELECT value FROM json_each(?))
 ${keys ? "AND u.topic_key IN (SELECT value FROM json_each(?))" : ""} ORDER BY seq,start_byte`)
        .all(JSON.stringify(view.scopes), ...(keys ? [keys] : [])),
    ).found ?? [];
  const { sources, head } = readState(ctx, (db) => {
    const sources: Row[] = recorded(db, view, keys).filter((row) => permitted(ctx, view, row));
    if (units.length) {
      const check = db.prepare(lookup);
      for (const u of units) {
        const d = check.get(view.maxTier, String(u.scope), String(u.doc_id), String(u.version));
        if (d && d.text_hash === u.text_hash && d.current_version === u.indexed && permitted(ctx, view, d))
          sources.push({ ...u, ...d });
      }
    }
    return { sources, head: readCursor(db) };
  });
  const records: EvidenceRecord[] = [];
  const seen = new Set<string>();
  let lastHash = "",
    bytes: Uint8Array = new Uint8Array();
  let unreadable = false;
  for (const row of sources) {
    const scope = String(row.scope),
      doc = String(row.doc_id),
      version = String(row.version);
    const source = docAnchor(doc, version, Number(row.start_byte), Number(row.end_byte));
    const hash = String(row.text_hash);
    const fact: Fact = JSON.parse(String(row.fact));
    const identity = JSON.stringify([scope, source]);
    if (!row.id && seen.has(identity)) continue;
    let quote: string;
    try {
      if (lastHash !== hash) {
        bytes = getBlob(ctx.paths.blobs, hash);
        lastHash = hash;
      }
      checkCharRange(bytes, source.start, source.end);
      const span = bytes.subarray(source.start, source.end);
      if (row.quote_hash && toHex(sha256(span)) !== row.quote_hash) {
        unreadable = true;
        continue;
      }
      quote = decodeStrict(span);
    } catch (error) {
      if (!(error instanceof StoreError) || error.code === "StorageFailed") throw error;
      unreadable = true;
      continue;
    }
    if (!fact.proposed) seen.add(identity);
    records.push({
      ...fact,
      id: row.id ? String(row.id) : digest([scope, source, quote]),
      scope,
      source,
      quote,
      origin: (row.origin ?? "harvested") as EvidenceRecord["origin"],
      timeMs: Number(row.at_ms),
      tier: row.tier as Tier,
      validity: row.current_version !== version && !fact.proposed ? "history" : validity(fact),
      ...(row.older ? { link: { target: String(row.older), relation: row.relation as Relation } } : {}),
    });
  }
  return { records, head, unreadable };
}

export function storeInspectEvidence(ctx: CallContext, query: EvidenceQuery) {
  const { view, topic } = asArgumentCheck(() => {
    const raw = checkQueryObject(query, new Set(["scopes", "maxTier", "topic"]), "inspectEvidence");
    const topic = raw.topic;
    if (topic !== undefined && (typeof topic !== "string" || !topic.trim() || Buffer.byteLength(topic) > 256))
      throw invalidArgument("expected a topic");
    return { view: { scopes: checkScopes(raw.scopes), maxTier: checkTier(raw.maxTier) }, topic };
  });
  storeSyncIndex(ctx);
  const base = topic ? routeQuery([topic]) : undefined;
  if (topic && !base) throw invalidArgument("expected an unquoted topic with letters");
  const route = base && libraryAliases(ctx, view, base);
  return resolveChain(libraryRecords(ctx, view, route).records, route);
}
