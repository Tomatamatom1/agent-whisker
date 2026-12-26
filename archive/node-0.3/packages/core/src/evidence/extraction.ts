import { appendInTx, withStoreWriteTx } from "../append.ts";
import { getBlob } from "../blobs.ts";
import type { CallContext } from "../context.ts";
import { asArgumentCheck, invalidArgument } from "../errors.ts";
import { decodeStrict } from "../extract.ts";
import { checkBlobHash, checkDocId, checkScope, tierOfId, tiersUpTo } from "../ids.ts";
import { readIndex } from "../index-db.ts";
import { checkedFact, RECORD, recordId, SCAN } from "../reducers/trace.ts";
import { readState, readStateInWriteTx } from "../state.ts";
import { isPlainObject } from "../validation.ts";
import { anchorFor } from "./record.ts";
import { digest, type Fact } from "./types.ts";

const positions = new WeakMap<object, { revision: string; after: number }>();
export type ExtractionOptions = { profile: string; maxTier: "open" | "personal"; after: number; cursor?: object };
export type ExtractionWork = {
  scope: string;
  doc: string;
  version: string;
  start: number;
  ordinal: number;
  text: string;
  scan: string;
};

const current = `SELECT v.text_hash FROM versions v JOIN documents d USING(max_tier,scope,doc_id)
 WHERE d.max_tier='personal' AND d.deleted=0 AND d.scope=? AND d.doc_id=? AND v.version=? AND d.current_version=v.version
 AND NOT EXISTS (SELECT 1 FROM evidence_scans WHERE max_tier='personal' AND scope=d.scope AND scan=?)`;

export function planExtraction(ctx: CallContext, options: ExtractionOptions): ExtractionWork | null {
  if (options.maxTier !== "personal" && options.maxTier !== "open")
    throw invalidArgument("evidence extraction needs open or personal");
  const saved = options.cursor && positions.get(options.cursor);
  let revision = saved?.revision;
  let after = Math.max(options.after, saved?.after ?? 0);
  for (;;) {
    const page = readIndex(ctx, (db) => {
      if (options.cursor) {
        const sync = db.prepare("SELECT build_id,generation FROM sync WHERE id=1").get();
        const next = JSON.stringify([sync?.build_id, sync?.generation, options.profile, options.maxTier]);
        if (revision !== undefined && revision !== next) after = 0;
        revision = next;
      }
      return db
        .prepare(`SELECT c.chunk_id,c.start_byte,c.end_byte,c.scope,c.doc_id,d.version,d.text_hash
    FROM chunks c JOIN docs d USING(scope,doc_id)
    WHERE c.chunk_id>? AND c.noise=0 AND d.tier IN (SELECT value FROM json_each(?))
    ORDER BY c.chunk_id LIMIT 256`)
        .all(after, JSON.stringify(tiersUpTo(options.maxTier)));
    }).found;
    if (!page) return null;
    if (!page.length) {
      if (options.cursor && revision) positions.set(options.cursor, { revision, after: Number.MAX_SAFE_INTEGER });
      return null;
    }
    const work = readState(ctx, (db) => {
      const statement = db.prepare(current);
      for (const row of page) {
        const scope = String(row.scope),
          doc = String(row.doc_id),
          version = String(row.version);
        const start = Number(row.start_byte),
          end = Number(row.end_byte);
        after = Number(row.chunk_id);
        const scan = digest(["extract/1", options.profile, scope, doc, version, start, end]);
        if (!tiersUpTo(options.maxTier).includes(tierOfId(doc))) continue;
        if (statement.get(scope, doc, version, scan)?.text_hash !== row.text_hash) continue;
        return { scope, doc, version, start, end, ordinal: after, scan, hash: String(row.text_hash) };
      }
      return;
    });
    if (work) {
      // Recheck the selected row until the journal confirms its scan.
      if (options.cursor && revision) positions.set(options.cursor, { revision, after: work.ordinal - 1 });
      const { hash, end, ...fields } = work;
      const text = decodeStrict(getBlob(ctx.paths.blobs, hash).subarray(fields.start, end));
      return { ...fields, text };
    }
  }
}

export function proposals(value: unknown, text: string): Fact[] {
  if (!Array.isArray(value) || value.length > 8) throw invalidArgument("expected up to eight proposals");
  const bytes = Buffer.from(text);
  return value.map((raw) => {
    if (!isPlainObject(raw)) throw invalidArgument("expected a proposal");
    const fact = checkedFact({
      kind: raw.kind,
      stance: raw.stance,
      topic: raw.topic,
      claim: raw.quote,
      proposed: true,
    });
    const pos = bytes.indexOf(fact.claim);
    if (pos < 0 || bytes.indexOf(fact.claim, pos + 1) >= 0) throw invalidArgument("expected a unique verbatim passage");
    return fact;
  });
}

export function applyExtraction(ctx: CallContext, work: ExtractionWork, facts: readonly Fact[]): number {
  const { scope, doc, version, scan } = asArgumentCheck(() => ({
    scope: checkScope(work.scope),
    doc: checkDocId(work.doc),
    version: checkBlobHash(work.version),
    scan: checkBlobHash(work.scan),
  }));
  const args = [scope, doc, version, scan];
  const hash = readState(ctx, (db) => db.prepare(current).get(...args)?.text_hash);
  if (typeof hash !== "string") return 0;
  const bytes = Buffer.from(getBlob(ctx.paths.blobs, hash));
  const window = anchorFor(bytes, doc, version, work.text, work.start);
  const checked = proposals(
    facts.map((f) => ({ ...f, quote: f.claim })),
    work.text,
  );
  const tier = tierOfId(doc);
  return withStoreWriteTx(ctx, (tx) => {
    const pending = readStateInWriteTx(tx, ctx, (db) => {
      if (db.prepare(current).get(...args)?.text_hash !== hash) return;
      const known = db.prepare("SELECT 1 FROM evidence_records WHERE max_tier='personal' AND scope=? AND id=?");
      const added = new Map<string, { fact: Fact; evidence: ReturnType<typeof anchorFor> }>();
      for (const fact of checked) {
        const offset = Buffer.from(work.text).indexOf(fact.claim);
        const evidence = anchorFor(bytes, doc, version, fact.claim, work.start + offset);
        const id = recordId(scope, evidence, fact, undefined, "model");
        if (!known.get(scope, id)) added.set(id, { fact, evidence });
      }
      return added;
    });
    if (!pending) return 0;
    const common = { scope, tier, stream: "trace", actor: "system:extract", entry: "evidence" } as const;
    for (const [id, { fact, evidence }] of pending)
      appendInTx(tx, { ...common, kind: RECORD, subject: id, payload: { fact, origin: "model" }, evidence });
    appendInTx(tx, { ...common, kind: SCAN, subject: scan, payload: {}, evidence: window });
    return pending.size;
  });
}
