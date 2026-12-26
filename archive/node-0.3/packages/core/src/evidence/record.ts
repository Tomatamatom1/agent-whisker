import { appendInTx, withStoreWriteTx } from "../append.ts";
import { getBlob } from "../blobs.ts";
import type { CallContext } from "../context.ts";
import { sha256, toHex } from "../encoding.ts";
import { asArgumentCheck, invalidArgument } from "../errors.ts";
import { checkBlobHash, checkDocId, checkScope, type Tier, tierOfId, tierRank } from "../ids.ts";
import { checkedFact, checkedLink, type Locator, RECORD, recordId } from "../reducers/trace.ts";
import { readState, readStateInWriteTx } from "../state.ts";
import { checkQueryObject } from "../validation.ts";
import type { EvidenceInput, EvidenceReceipt } from "./types.ts";

const fields = new Set([
  "scope",
  "doc",
  "version",
  "start",
  "quote",
  "topic",
  "claim",
  "kind",
  "stance",
  "aliases",
  "alternatives",
  "rationale",
  "conditions",
  "reconsiderWhen",
  "proposed",
  "link",
]);
export function anchorFor(bytes: Buffer, doc: string, version: string, quote: unknown, offset: unknown): Locator {
  if (typeof quote !== "string" || !quote.trim() || !quote.isWellFormed() || Buffer.byteLength(quote) > 16384)
    throw invalidArgument("quote must be nonblank UTF-8 of at most 16384 bytes");
  const start = offset === undefined ? bytes.indexOf(quote) : offset;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 || bytes.indexOf(quote, start) !== start)
    throw invalidArgument("quote does not match this version at the requested byte offset");
  if (offset === undefined && bytes.indexOf(quote, start + 1) !== -1)
    throw invalidArgument("ambiguous quote: give its start byte");
  const end = start + Buffer.byteLength(quote);
  return { doc, version, start, end, hash: toHex(sha256(bytes.subarray(start, end))) };
}

const visible = `SELECT v.text_hash FROM versions v JOIN documents d USING(max_tier,scope,doc_id)
 WHERE v.max_tier='sensitive' AND d.deleted=0 AND v.scope=? AND v.doc_id=? AND v.version=?`;

export function storeRecordEvidence(ctx: CallContext, input: EvidenceInput): EvidenceReceipt {
  const { scope, doc, version, fact, link } = asArgumentCheck(() => {
    const raw = checkQueryObject(input, fields, "recordEvidence");
    const fact = checkedFact({ ...raw, claim: raw.claim ?? raw.quote });
    const link = checkedLink(raw.link);
    if (fact.proposed && link) throw invalidArgument("a proposal cannot change a settled record");
    return { scope: checkScope(raw.scope), doc: checkDocId(raw.doc), version: checkBlobHash(raw.version), fact, link };
  });
  const key = [scope, doc, version];
  const hash = readState(ctx, (state) => state.prepare(visible).get(...key)?.text_hash);
  if (typeof hash !== "string") throw invalidArgument("no visible document at this version");
  const source = anchorFor(Buffer.from(getBlob(ctx.paths.blobs, hash)), doc, version, input.quote, input.start);
  const origin = "recorded";
  const id = recordId(scope, source, fact, link, origin);
  return withStoreWriteTx(ctx, (tx) => {
    const { exists, tier } = readStateInWriteTx(tx, ctx, (db) => {
      if (db.prepare(visible).get(...key)?.text_hash !== hash)
        throw invalidArgument("source changed while recording evidence");
      let tier = tierOfId(doc);
      if (link) {
        const target = db
          .prepare(`SELECT r.tier FROM evidence_records r JOIN documents d USING(max_tier,scope,doc_id)
       WHERE r.max_tier='sensitive' AND r.scope=? AND r.id=? AND d.deleted=0 AND json_extract(r.fact,'$.proposed') IS NULL`)
          .get(scope, link.target);
        if (!target) throw invalidArgument("link target must be an earlier settled record in the same scope");
        const other = target.tier as Tier;
        if (tierRank(other) > tierRank(tier)) tier = other;
      }
      const exists = db
        .prepare("SELECT 1 FROM evidence_records WHERE max_tier='sensitive' AND scope=? AND id=?")
        .get(scope, id);
      return { exists, tier };
    });
    if (!exists)
      appendInTx(tx, {
        scope,
        tier,
        stream: "trace",
        kind: RECORD,
        subject: id,
        actor: "human",
        entry: "evidence",
        payload: { fact, origin, ...(link && { link }) },
        evidence: source,
      });
    return { id, changed: !exists };
  });
}
