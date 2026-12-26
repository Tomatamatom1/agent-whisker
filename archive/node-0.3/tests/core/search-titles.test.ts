// Checks title and filename search; index-db.ts adds titles and source filename stems to chunk title text.
// Fixtures include plain text named with an extension, bookmark-free and bookmarked PDFs, docx, Markdown
// whose heading differs from its filename, and explicitly titled Markdown. Other bodies mention these
// terms to prove ranking comes from titles/filenames rather than exclusive word occurrence.
// Fake Host.run returns recorded converter output from tests/fixtures/convert.
// Writes only to tempDir directories removed after tests; starts no child processes.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { CHUNKER_REV } from "../../packages/core/src/chunk.ts";
import { sourceStem } from "../../packages/core/src/extract.ts";
import type { Host } from "../../packages/core/src/host.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { indexPath, readIndex } from "./index-helpers.ts";
import { fixtures, newStore, tempDir } from "./store-helpers.ts";

const CONVERT = join(fixtures, "convert");

/** Fake Host.run returns converter recordings by filename for pdftotext/qpdf/pandoc, or 127 for other commands. */
const recordedRun: Host["run"] = asPoppler((command, args) => {
  const file = basename(args.at(command === "pdftotext" ? -2 : -1) ?? "");
  const suffix = { pdftotext: "pdftotext.txt", qpdf: "qpdf.json", pandoc: "pandoc.md" }[command];
  if (suffix === undefined) return { code: 127, stdout: "", stderr: "" };
  return { code: 0, stdout: readFileSync(join(CONVERT, `${file}.${suffix}`), "utf8"), stderr: "" };
});

/** File to ingest: source (its label), fixture path or text to write, and optional explicit title. */
type Doc = { source: string; fixture?: string; text?: string; title?: string };

const CORPUS: Doc[] = [
  {
    source: "notes/meeting-notes-2026.txt",
    text: "Agenda for the spring planning session.\n\nBudget review and hiring.\n",
  },
  { source: "papers/river-survey.pdf", fixture: "river-survey.pdf" },
  { source: "papers/orchard-handbook.pdf", fixture: "orchard-handbook.pdf" },
  { source: "papers/garden-plan.docx", fixture: "garden-plan.docx" },
  { source: "notes/kiln-firing.md", text: "# Pottery Glaze Schedule\n\nCone six firings on Thursdays.\n" },
  { source: "notes/research-log.md", text: "# Log\n\nMeasurements of soil acidity.\n", title: "Quarterly Lab Journal" },
  // These bodies mention words from the preceding titles and filenames.
  {
    source: "notes/bridges.md",
    text: "# Bridges\n\nThe river crossing was part of a survey; willow trees grow by the river.\n",
  },
  { source: "notes/fruit.md", text: "# Fruit\n\nAn orchard needs a handbook of pruning dates and a garden plan.\n" },
  { source: "notes/minutes.md", text: "# Minutes\n\nThe meeting notes from 2026 are kept in the shared drive.\n" },
  {
    source: "notes/ceramics.md",
    text: "# Ceramics\n\nA kiln firing log, and the glaze schedule for the pottery class.\n",
  },
  { source: "notes/lab.md", text: "# Lab\n\nThe quarterly journal of the lab is due; the research log is late.\n" },
];

/**
 * Ingests the corpus at user scope/open tier, each file written or copied to dir/<source> with dir as the home
 * directory, so that its label is its source; returns document IDs by source.
 */
function ingestCorpus(store: Store, dir: string): Map<string, string> {
  const ids = new Map<string, string>();
  for (const doc of CORPUS) {
    const path = join(dir, doc.source);
    mkdirSync(dirname(path), { recursive: true });
    if (doc.text !== undefined) writeFileSync(path, doc.text);
    else copyFileSync(join(CONVERT, doc.fixture ?? ""), path);
    const input = { scope: "user", tier: "open" as const, path };
    const result = store.ingestFile(doc.title === undefined ? input : { ...input, title: doc.title }, {
      run: recordedRun,
      homeDir: dir,
    });
    ids.set(doc.source, result.docId);
  }
  return ids;
}

/** Searches with one subquery and returns the first block's document ID, or undefined for no results. */
function top(store: Store, query: string): string | undefined {
  const result = store.search({ scopes: ["user"], maxTier: "open", queries: [query] });
  assert.equal(result.stale, false, query);
  return result.hits[0]?.docId;
}

// Search every document by title and filename stem; its block must rank first, including documents
// whose bodies exist only to mention other titles.
test("searching a document's title, or its file name without the extension, ranks that document first", (t: TestContext) => {
  const dir = tempDir(t);
  const store = openStore({ home: newStore(dir), yieldCheck: false });
  t.after(() => store.close());
  const ids = ingestCorpus(store, dir);
  const titles = new Map(store.state.documents({ scope: "user", maxTier: "open" }).map((d) => [d.docId, d.title]));
  assert.equal(titles.get(ids.get("notes/meeting-notes-2026.txt") ?? ""), "meeting-notes-2026.txt");
  assert.equal(titles.get(ids.get("papers/river-survey.pdf") ?? ""), "river-survey");
  assert.equal(titles.get(ids.get("notes/kiln-firing.md") ?? ""), "Pottery Glaze Schedule");
  const misses: string[] = [];
  for (const doc of CORPUS) {
    const id = ids.get(doc.source) ?? "";
    for (const query of [titles.get(id) ?? "", sourceStem(doc.source)]) {
      const first = top(store, query);
      if (first !== id) misses.push(`${JSON.stringify(query)} ranks ${first} first, not ${doc.source}`);
    }
  }
  assert.deepEqual(misses, []);
});

// An old chunker revision lacking filenames triggers a full rebuild on open/search, without errors or stale results.
// Filename search then works. Set chunker_rev to c1 through an independent connection;
// the four index_meta values are the index's sole record of which rules built it.
test("an index built under the previous chunker revision is rebuilt on the next search without an error", (t: TestContext) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  const first = openStore({ home, yieldCheck: false });
  const ids = ingestCorpus(first, dir);
  assert.equal(top(first, "kiln-firing"), ids.get("notes/kiln-firing.md"));
  first.close();
  const before = readIndex(home);
  assert.equal(before.meta.chunker_rev, CHUNKER_REV);
  assert.notEqual(CHUNKER_REV, "c1");
  const db = new DatabaseSync(indexPath(home));
  db.prepare("UPDATE index_meta SET value = 'c1' WHERE key = 'chunker_rev'").run();
  db.close();

  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  assert.equal(top(store, "kiln-firing"), ids.get("notes/kiln-firing.md"));
  const after = readIndex(home);
  assert.equal(after.meta.chunker_rev, CHUNKER_REV);
  assert.notEqual(after.sync?.build_id, before.sync?.build_id, "the index was wiped and built again");
  assert.equal(after.docs.length, CORPUS.length);
  assert.ok(after.docs.every((doc) => doc.status === "indexed"));
});
