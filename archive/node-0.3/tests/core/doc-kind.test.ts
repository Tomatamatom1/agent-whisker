// Test kind inference and event-based reclassification of old notes with synthetic text and temporary stores only.
import assert from "node:assert/strict";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { inferDocKind } from "../../packages/core/src/doc-kind.ts";
import { reclassifyDocumentKinds } from "../../packages/core/src/reclassify.ts";
import { rebuildDerived } from "../../packages/core/src/recovery.ts";
import { openStore } from "../../packages/core/src/store.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

const PAPER = `Instruction-Following Evaluation for Large Language Models
Synthetic Authors
Abstract
We propose a synthetic benchmark for instruction compliance. This is invented test content.
1 Introduction
Synthetic evaluation methods measure invented constraints.
2 Experiments
No real research results are used here.
References
[1] Imaginary Author. Synthetic evaluation. 2026.
`;
const view = { scopes: ["user"], maxTier: "personal" } as const;

test("kind inference uses scholarly structure, skill convention and web metadata, not PDF suffixes or titles", () => {
  assert.equal(inferDocKind("random.txt", PAPER), "paper");
  assert.equal(inferDocKind("paper.pdf", "A household appliance manual"), "note");
  assert.equal(inferDocKind("empty.pdf", ""), "note");
  assert.equal(inferDocKind("notes.md", "# Abstract\nA plan with no citations"), "note");
  assert.equal(inferDocKind("notes.md", "# References\nSome citations"), "note");
  assert.equal(inferDocKind("skills/tool/SKILL.md", "# Tool\nInstructions"), "skill");
  assert.equal(inferDocKind("article.md", "---\nurl: https://example.invalid/post\n---\n# Article"), "web");
  // A label is never a URL (it is a file's path, or a title only without a location), so only front matter says web.
  assert.equal(inferDocKind("https://example.invalid/post", "An article"), "note");
  assert.equal(inferDocKind("notes.md", "---\nkind: skill\n---\n# Procedure"), "skill");
  assert.equal(inferDocKind("notes.md", "---\nkind: book\n---\nA note"), "note");
  assert.equal(inferDocKind("论文.txt", "摘要\n合成的评估论文。\n参考文献\n虚构的引用。"), "paper");
  assert.equal(inferDocKind("preprint.txt", "Abstract\nSynthetic work\narXiv:2601.12345"), "paper");
});

test("standalone reference headings can precede a long appendix", () => {
  const body = `Abstract\n${"Study paragraph.\n".repeat(8_000)}`;
  const appendix = `\n[1] Source.\nAppendix\n${"One row.\n".repeat(8_100)}`;
  for (const heading of ["References", "## 9. Bibliography", "\f参考文献："]) {
    assert.equal(inferDocKind("study.pdf", body + heading + appendix), "paper", heading);
  }
  for (const prose of ["References to earlier work are welcome.", "参考文献管理方法"]) {
    assert.equal(inferDocKind("plan.md", `Abstract\nSome notes.\n${prose}\n`), "note", prose);
  }
});

test("synthetic instruction-following PDF is paper at import and kind filters find it", (t) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  const path = join(dir, "Instruction-Following Evaluation for Large Language Models.pdf");
  writeFileSync(path, "%PDF-1.4\nSynthetic converter input only\n");
  const store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  const result = store.ingestFile(
    { scope: "user", tier: "open", path },
    {
      run: asPoppler((command) => ({
        code: 0,
        stdout: command === "pdftotext" ? PAPER : '{"outlines":[]}',
        stderr: "",
      })),
      homeDir: dir,
    },
  );
  assert.equal(store.state.document({ scope: "user", docId: result.docId, maxTier: "open" })?.docKind, "paper");
  assert.deepEqual(
    store.catalog({ ...view, docKinds: ["paper"] }).documents.map((doc) => doc.docId),
    [result.docId],
  );
  assert.equal(
    store.search({ ...view, docKinds: ["paper"], queries: ["instruction compliance"] }).hits[0]?.docId,
    result.docId,
  );
  assert.deepEqual(store.catalog({ ...view, docKinds: ["note"] }).documents, []);
});

test("PDF kind inference and reclassification recognize a letter-spaced abstract with a scholarly ID", (t) => {
  const abstract = "Synthetic Study of Parcel Sorting\n\f  A B S T R A C T\nAn invented report on parcel labels.\n";
  const text = `${abstract}arXiv:2601.00000v1\n`;
  const dir = tempDir(t);
  const home = newStore(dir);
  // The labels, fresh.PDF and old.pdf, end in .pdf in any case, which the letter-spaced rule asks for.
  const [freshPath, oldPath] = [join(dir, "fresh.PDF"), join(dir, "old.pdf")];
  for (const path of [freshPath, oldPath]) writeFileSync(path, "%PDF-1.4\nSynthetic converter input only\n");
  const convert = {
    run: asPoppler((command) => ({ code: 0, stdout: command === "pdftotext" ? text : '{"outlines":[]}', stderr: "" })),
    homeDir: dir,
  };
  let store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  const input = { scope: "user", tier: "open" } as const;
  const fresh = store.ingestFile({ ...input, path: freshPath }, convert);
  const old = store.ingestFile({ ...input, path: oldPath, docKind: "note" }, convert);
  assert.deepEqual(
    store.catalog({ ...view, docKinds: ["paper"] }).documents.map((doc) => doc.docId),
    [fresh.docId],
  );
  assert.equal(inferDocKind("sample.pdf", abstract), "note");
  assert.equal(inferDocKind("sample.txt", text), "note");
  store.close();

  assert.deepEqual(reclassifyDocumentKinds({ home }), { checked: 1, changed: 1 });
  store = openStore({ home, yieldCheck: false });
  assert.equal(store.state.document({ scope: "user", docId: old.docId, maxTier: "open" })?.docKind, "paper");
});

test("reclassification appends kinds for old notes, preserves versions and deletion, and survives derived rebuild", (t) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  const paths = [join(dir, "synthetic.md"), join(dir, "explicit.md"), join(dir, "hidden.md")];
  for (const path of paths) writeFileSync(path, PAPER);
  let store = openStore({ home, yieldCheck: false });
  const base = { scope: "user", tier: "open" } as const;
  const host = { homeDir: dir };
  const [old, explicit, hidden] = (["note", "web", "note"] as const).map((docKind, i) =>
    store.ingestFile({ ...base, path: paths[i] ?? "", docKind }, host),
  );
  assert.ok(old !== undefined && explicit !== undefined && hidden !== undefined);
  store.append({
    scope: "user",
    tier: "open",
    stream: "library",
    kind: "doc.delete",
    subject: hidden.docId,
    actor: "human",
    entry: "cli",
    payload: {},
  });
  assert.deepEqual(store.catalog({ ...view, docKinds: ["paper"] }).documents, []);
  store.close();
  const journalPath = join(home, "truth/journal.db");
  let db = new DatabaseSync(journalPath);
  const originalEvents = db.prepare("SELECT * FROM events ORDER BY seq").all();
  db.close();
  // The original files no longer exist, so reclassification must use retained text from the store.
  for (const path of paths) unlinkSync(path);
  assert.deepEqual(reclassifyDocumentKinds({ home }), { checked: 2, changed: 2 });
  assert.deepEqual(reclassifyDocumentKinds({ home }), { checked: 0, changed: 0 });
  db = new DatabaseSync(journalPath);
  const events = db.prepare("SELECT * FROM events ORDER BY seq").all();
  assert.deepEqual(events.slice(0, originalEvents.length), originalEvents);
  assert.equal(events.length, originalEvents.length + 2);
  assert.ok(events.slice(originalEvents.length).every((event) => event.kind === "doc.put"));
  db.close();
  rebuildDerived({ home });
  store = openStore({ home, yieldCheck: false });
  t.after(() => store.close());
  const doc = store.state.document({ scope: "user", docId: old.docId, maxTier: "open" });
  assert.equal(doc?.docKind, "paper");
  assert.equal(doc?.currentVersion, old.version);
  assert.equal(doc?.versions.length, 1);
  assert.equal(store.state.document({ scope: "user", docId: explicit.docId, maxTier: "open" })?.docKind, "web");
  assert.equal(store.state.document({ scope: "user", docId: hidden.docId, maxTier: "open" })?.deleted, true);
  assert.deepEqual(
    store.catalog({ ...view, docKinds: ["paper"] }).documents.map((item) => item.docId),
    [old.docId],
  );
  assert.equal(
    store.search({ ...view, docKinds: ["paper"], queries: ["instruction compliance"] }).hits[0]?.docId,
    old.docId,
  );
});

test("reclassification handles empty stores and rolls back the batch on missing retained text", (t) => {
  const dir = tempDir(t);
  const home = newStore(dir);
  assert.deepEqual(reclassifyDocumentKinds({ home }), { checked: 0, changed: 0 });
  const [a, b] = [join(dir, "a.md"), join(dir, "b.md")];
  writeFileSync(a, PAPER);
  writeFileSync(b, `${PAPER}\nA distinct synthetic text blob.\n`);
  const store = openStore({ home, yieldCheck: false });
  const base = { scope: "user", tier: "open", docKind: "note" } as const;
  const first = store.ingestFile({ ...base, path: a }, { homeDir: dir });
  const other = store.ingestFile({ ...base, path: b }, { homeDir: dir });
  const lastId = [first.docId, other.docId].sort().at(-1);
  assert.ok(lastId);
  const hash = store.state.document({ scope: "user", docId: lastId, maxTier: "open" })?.versions[0]?.textHash;
  assert.ok(hash);
  store.close();
  const db = new DatabaseSync(join(home, "truth/journal.db"));
  const before = db.prepare("SELECT count(*) AS n FROM events").get()?.n;
  unlinkSync(join(home, "truth/blobs", hash.slice(0, 2), hash.slice(2, 4), hash));
  throwsStoreError(() => reclassifyDocumentKinds({ home }), "MissingBlob");
  assert.equal(db.prepare("SELECT count(*) AS n FROM events").get()?.n, before);
  db.close();
  throwsStoreError(() => reclassifyDocumentKinds({ home: "" }), "InvalidEvent");
});
