// Manually reclassify old default notes from retained text under the exclusive barrier, appending ordinary doc.put events.
// History, versions, and blobs stay intact; the atomic batch is safe to rerun without source files or converters.
import { appendInTx, withWriteTx } from "./append.ts";
import { withMaintenance } from "./barrier.ts";
import { getBlob, hasBlob } from "./blobs.ts";
import { ensurePrivateDir, fsyncDir, openJournalDb, openStateDb, requireLayout } from "./db.ts";
import { inferDocKind } from "./doc-kind.ts";
import { StoreError } from "./errors.ts";
import { tierOfId } from "./ids.ts";
import { projectAndQuery } from "./replay.ts";
import { REDUCERS } from "./state.ts";

/**
 * Reclassify notes across all scopes and tiers in home, including hidden documents; return checked and changed counts.
 * The caller must not hold a store handle. Acquire the exclusive maintenance lock, read current-version text,
 * and append doc.put events only if the entire batch succeeds. Old explicit notes cannot be distinguished from
 * old defaults: this is an opt-in reassessment, leaving other kinds unchanged.
 * Throw InvalidEvent for invalid home, barrier/open/projection/append errors, MissingBlob, CorruptBlob, or
 * StorageFailed (a blob that cannot be read);
 * no events commit on failure. Side effects: maintenance request files, derived/state.db catch-up,
 * and truth/journal.db appends. Do not write blobs or versions.
 */
export function reclassifyDocumentKinds(options: { home: string }): { checked: number; changed: number } {
  if (typeof options?.home !== "string" || options.home.trim() === "") {
    throw new StoreError("InvalidEvent", "home must be a non-empty string");
  }
  return withMaintenance(options.home, ({ paths }) => {
    requireLayout(paths, [
      { path: paths.truth, kind: "dir" },
      { path: paths.journal, kind: "file" },
      { path: paths.blobs, kind: "dir" },
      { path: paths.blobsTmp, kind: "dir" },
    ]);
    const journal = openJournalDb(paths.journal, { check: true });
    try {
      if (ensurePrivateDir(paths.derived)) fsyncDir(paths.home);
      const state = openStateDb(paths.state, { check: true });
      try {
        const documents = projectAndQuery(journal, state, REDUCERS, (db) =>
          db
            .prepare(`SELECT d.scope, d.doc_id, d.source, d.title, v.text_hash
            FROM documents d LEFT JOIN versions v
            ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id AND v.version = d.current_version
            WHERE d.max_tier = 'sensitive' AND d.doc_kind = 'note'
            ORDER BY d.scope, d.doc_id`)
            .all(),
        );
        return withWriteTx(journal, { now: Date.now, hasBlob: (hash) => hasBlob(paths.blobs, hash) }, (tx) => {
          let changed = 0;
          for (const doc of documents) {
            // documents.source holds the document's label, which kind inference reads as the document's source.
            const label = String(doc.source);
            const text =
              doc.text_hash === null ? "" : Buffer.from(getBlob(paths.blobs, String(doc.text_hash))).toString("utf8");
            const docKind = inferDocKind(label, text);
            if (docKind === "note") continue;
            appendInTx(tx, {
              scope: String(doc.scope),
              tier: tierOfId(String(doc.doc_id)),
              stream: "library",
              kind: "doc.put",
              subject: String(doc.doc_id),
              actor: "human",
              entry: "cli",
              payload: { docKind, title: String(doc.title) },
            });
            changed++;
          }
          return { checked: documents.length, changed };
        });
      } finally {
        state.close();
      }
    } finally {
      journal.close();
    }
  });
}
