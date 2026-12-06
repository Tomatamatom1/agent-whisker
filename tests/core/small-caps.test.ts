// Tests, through ingest, sync and search, that a PDF text layer with letter-spaced small capitals ("W ILD G UARD") is
// found by the joined word, and that nothing else changes: Markdown and plain text, documents below the guard, the
// stored text and byte range of a hit, and an index built before the rule existed, which rebuilds once at the next sync.
// Fixtures are made-up sentences in temporary stores; terms are read from the index through an independent connection.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { INDEX_VIEW_REV } from "../../packages/core/src/index-view.ts";
import type { SearchHit, SearchQuery } from "../../packages/core/src/search.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { tokenizeForIndex } from "../../packages/core/src/tokenize.ts";
import { comparable, indexPath, matchDocs, readIndex } from "./index-helpers.ts";
import { ingestPdf, ingestScoped, setupSearch } from "./search-helpers.ts";
import { wholeText } from "./store-helpers.ts";

/** Three pairs, which is the guard: W ILD, G UARD and T EST. */
const WILDGUARD = "We ran the W ILD G UARD T EST benchmark.\n";
/** A document of other small-caps words, so that it passes the guard on its own. */
const RELATED = "R ELATED W ORK\nThe AGENT B ENCH suite and the S AFE checks.\n";

/** Search in user scope/open view. */
function userQuery(queries: string[]): SearchQuery {
  return { scopes: ["user"], maxTier: "open", queries };
}

/** Every term of index.db's chunk_fts, read through fts5vocab on a separate connection, sorted. */
function indexedTerms(home: string): string[] {
  const db = new DatabaseSync(indexPath(home), { timeout: 5000 });
  try {
    db.exec("CREATE VIRTUAL TABLE temp.vocab USING fts5vocab(main, chunk_fts, 'row')");
    return db
      .prepare("SELECT term FROM temp.vocab ORDER BY term")
      .all()
      .map((row) => String(row.term));
  } finally {
    db.close();
  }
}

/** Writes dir/notes/<name>.txt and ingests it as plain text into user/open. */
function ingestText(store: Store, dir: string, name: string, text: string): string {
  const path = join(dir, `${name}.txt`);
  writeFileSync(path, text);
  return store.ingestFile({ scope: "user", tier: "open", path, entry: "test" }, { homeDir: dir }).docId;
}

test("a PDF with letter-spaced small capitals is found by the joined word and a Markdown or text file is not rewritten", (t) => {
  const { dir, home, store } = setupSearch(t);
  const pdf = ingestPdf(store, dir, "guard", `${WILDGUARD}${RELATED}\f`);
  const note = ingestScoped(store, dir, "guard", `${WILDGUARD}${RELATED}`);
  const text = ingestText(store, dir, "guard", `${WILDGUARD}${RELATED}`);
  store.syncIndex();

  for (const word of ["WildGuard", "WildGuardTest", "GuardTest", "Related", "AgentBench", "Safe"]) {
    assert.deepEqual(matchDocs(home, word), [pdf.docId], word);
    assert.deepEqual(
      store.search(userQuery([word])).hits.map((hit) => hit.docId),
      [pdf.docId],
      `search ${word}`,
    );
  }
  // The stored pieces still match every document, so the pieces of the Markdown and text files are as written.
  assert.deepEqual(matchDocs(home, "ILD"), [pdf.docId, note.docId, text].sort());
  assert.deepEqual(matchDocs(home, "ORK"), [pdf.docId, note.docId, text].sort());
  assert.deepEqual(matchDocs(home, "wildguard"), [pdf.docId]);
});

test("a PDF with fewer than three letter-spaced pairs is indexed as it is stored", (t) => {
  const { dir, home, store } = setupSearch(t);
  const two = ingestPdf(store, dir, "two", "We ran the W ILD G UARD benchmark.\n\f");
  const three = ingestPdf(store, dir, "three", "We ran the W ILD G UARD T EST benchmark.\n\f");
  store.syncIndex();

  assert.deepEqual(matchDocs(home, "WildGuardTest"), [three.docId]);
  assert.deepEqual(matchDocs(home, "WildGuard"), [three.docId]);
  assert.deepEqual(matchDocs(home, "Wild"), [three.docId]);
  assert.deepEqual(matchDocs(home, "Guard"), [three.docId]);
  assert.deepEqual(matchDocs(home, "ILD"), [two.docId, three.docId].sort());
});

test("all-caps prose in a document that passes the guard gains only the words the rule states", (t) => {
  const { dir, home, store } = setupSearch(t);
  const prose = "MAKE A COPY OF THE FILE. A COPY OF THE FILE IS KEPT.\nTHE TOTAL IS A SUM OF PARTS.\nA COPY\n";
  ingestPdf(store, dir, "prose", `${prose}\f`);
  store.syncIndex();
  const converted = indexedTerms(home);
  assert.ok(converted.includes("acopy"), "A COPY is a pair, so its joined word is indexed");
  assert.ok(converted.includes("makeacopy"), "the all-caps word before a pair joins a window");

  // The same text as a Markdown note in another store: the converted index holds exactly the joined words more.
  const other = setupSearch(t);
  ingestScoped(other.store, other.dir, "prose", prose);
  other.store.syncIndex();
  const stored = indexedTerms(other.home);
  assert.deepEqual(
    converted.filter((term) => !stored.includes(term)),
    ["acopy", "asum", "isasum", "makeacopy"],
  );
  for (const junk of ["copyof", "ofthe", "acopyof", "thefile", "totalis", "sumof"])
    assert.deepEqual(matchDocs(home, junk), [], junk);
});

test("a hit of a converted document shows the stored text and its byte range, not the inserted words", (t) => {
  const { dir, store } = setupSearch(t);
  const body = `${WILDGUARD}Then came the R ELATED W ORK section.\n`;
  const pdf = ingestPdf(store, dir, "stored", `${body}${RELATED}\f`);
  store.syncIndex();

  const stored = wholeText(store, { scope: "user", docId: pdf.docId, maxTier: "open" });
  assert.equal(stored, `${body}${RELATED}\f`);
  const hits = store.search(userQuery(["WildGuardTest"])).hits;
  assert.deepEqual(
    hits.map((hit) => hit.docId),
    [pdf.docId],
  );
  const hit = hits[0] as SearchHit;
  assert.equal(hit.text, Buffer.from(stored).subarray(hit.start, hit.end).toString("utf8"));
  assert.ok(hit.text.includes("W ILD G UARD T EST"), "the hit shows the stored form");
  assert.ok(!/WILDGUARD|WILD GUARD/.test(hit.text), "an inserted word is never returned");
});

test("an index built before small-caps is rebuilt at the next sync and then equals a fresh one", (t) => {
  const { dir, home, store } = setupSearch(t);
  const pdf = ingestPdf(store, dir, "old", `${WILDGUARD}${RELATED}\f`);
  const note = ingestScoped(store, dir, "old", "# Old\n\nA plain note about guard tests.\n");
  assert.deepEqual(store.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 });
  const fresh = readIndex(home);
  const freshTerms = indexedTerms(home);
  assert.ok(freshTerms.includes("wildguardtest"));
  assert.equal(fresh.meta.view_rev, INDEX_VIEW_REV);

  // Turn the index into what the code before this rule wrote: the previous view revision, and the chunks of every
  // converted document tokenized without the joined words.
  const db = new DatabaseSync(indexPath(home), { timeout: 5000 });
  try {
    db.exec("UPDATE index_meta SET value = 'v1' WHERE key = 'view_rev'");
    const bytes = Buffer.from(wholeText(store, { scope: "user", docId: pdf.docId, maxTier: "open" }));
    const rows = db
      .prepare("SELECT chunk_id, start_byte, end_byte FROM chunks WHERE doc_id = ? ORDER BY ordinal")
      .all(pdf.docId);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      const body = tokenizeForIndex(bytes.subarray(Number(row.start_byte), Number(row.end_byte)).toString("utf8"));
      db.prepare("DELETE FROM chunk_fts WHERE rowid = ?").run(Number(row.chunk_id));
      db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (?, ?, '', '', '')").run(
        Number(row.chunk_id),
        body.terms,
      );
    }
  } finally {
    db.close();
  }
  assert.ok(!indexedTerms(home).includes("wildguardtest"), "the older index cannot find the joined word");
  assert.deepEqual(matchDocs(home, "WildGuard"), []);

  assert.deepEqual(store.syncIndex(), { added: 2, replaced: 0, removed: 0, failed: 0 }, "the next sync rebuilds");
  const rebuilt = readIndex(home);
  assert.notEqual(rebuilt.sync?.build_id, fresh.sync?.build_id);
  assert.equal(rebuilt.meta.view_rev, INDEX_VIEW_REV);
  assert.deepEqual(matchDocs(home, "WildGuard"), [pdf.docId]);
  assert.deepEqual(comparable(rebuilt), comparable(fresh));
  assert.deepEqual(indexedTerms(home), freshTerms, "the rebuilt index holds the terms of a fresh one");
  assert.deepEqual(store.syncIndex(), { upToDate: true });
  // And a rebuild from scratch of the same library is the same index again.
  store.syncIndex({ rebuild: true });
  assert.deepEqual(indexedTerms(home), freshTerms);
  assert.deepEqual(comparable(readIndex(home)), comparable(fresh));
  assert.deepEqual(matchDocs(home, "plain"), [note.docId]);
});
