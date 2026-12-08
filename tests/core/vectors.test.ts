import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { blobPath } from "../../packages/core/src/blobs.ts";
import { CHUNKER_REV } from "../../packages/core/src/chunk.ts";
import { DEFAULT_PASSAGE_TEMPLATE, prepareSemantic } from "../../packages/core/src/embed.ts";
import { EMBED_REV, vectorFit } from "../../packages/core/src/vectors.ts";
import { embedFetch, embedOn, fakeVector, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { ingestScoped } from "./search-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";
import {
  CONCEPTS,
  embedAll,
  embedHost,
  NOTES,
  notes,
  plainScore,
  quantized,
  vectorBlob,
  vectorMeta,
  vectorRows,
  vectorsPath,
  withVectorsDb,
} from "./vector-helpers.ts";

const MODEL = TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL;
const PASSAGE = DEFAULT_PASSAGE_TEMPLATE;
const OPEN = { model: MODEL, passage: PASSAGE, maxTier: "open" } as const;

test("a store that never embedded has no vectors file, and a plan makes it with the model and the code's revisions", (t) => {
  const { home, store } = notes(t);
  assert.deepEqual(store.vectorStatus(), { present: false });
  assert.equal(existsSync(vectorsPath(home)), false);
  const plan = store.planVectors(OPEN);
  assert.equal(plan.work.length, 4);
  assert.deepEqual(plan.pending, { documents: 4, chunks: 4 });
  assert.deepEqual(vectorMeta(home), { model: MODEL, embed_rev: EMBED_REV, chunker_rev: CHUNKER_REV });
  assert.deepEqual(store.vectorStatus(), {
    present: true,
    model: MODEL,
    passage: PASSAGE,
    dims: 0,
    current: true,
    documents: 0,
    chunks: 0,
    shortened: 0,
    failed: 0,
  });
});

test("a vectors file no plan has touched holds nothing: its status is not present", (t) => {
  const { home, store } = notes(t);
  const key = { textHash: "made-up", outlineHash: "made-up", title: "Made up", source: "made-up.md", chunks: 1 };
  assert.deepEqual(
    store.applyVectors({
      model: MODEL,
      passage: PASSAGE,
      documents: [{ scope: "user", docId: "made-up", key, failed: "made up" }],
    }),
    { written: 0, chunks: 0, shortened: 0, failed: 0, stale: 1 },
  );
  assert.equal(existsSync(vectorsPath(home)), true, "the apply made the file");
  assert.deepEqual(vectorMeta(home), {});
  assert.deepEqual(store.vectorStatus(), { present: false });
});

test("vectorFit names the first thing that differs, in the order model, passage template, revisions", () => {
  const made = { model: "m", passage: "{text}", current: true };
  const wanted = { model: "m", passage: "{text}" };
  assert.equal(vectorFit(made, wanted), "fits");
  assert.equal(vectorFit({ ...made, current: false }, wanted), "other-revisions");
  assert.equal(vectorFit({ ...made, current: false }, { ...wanted, passage: "{title} {text}" }), "other-passage");
  assert.equal(vectorFit({ ...made, current: false }, { ...wanted, model: "n" }), "other-model");
  assert.equal(vectorFit(made, { model: "n", passage: "{title} {text}" }), "other-model");
  assert.equal(vectorFit({ ...made, model: "" }, wanted), "other-model");
});

test("a chunk's embedded text is its heading lines joined with ' / ', a newline, and its stored text", (t) => {
  const { store, ids } = notes(t);
  const work = store.planVectors(OPEN).work.find((item) => item.docId === ids.bicycle);
  assert.deepEqual(work?.texts, [`Bicycle care / bicycle / Bicycle care\n${NOTES.bicycle}`]);
  assert.equal(work?.key.source, "notes/bicycle.md");
  assert.equal(work?.key.chunks, 1);
});

test("a plan hands out whole documents, about maxChunks of them, and counts what is left", (t) => {
  const { store } = notes(t);
  const first = store.planVectors({ ...OPEN, maxChunks: 2 });
  assert.equal(first.work.length, 2, "two documents of one chunk each reach two chunks");
  assert.deepEqual(first.pending, { documents: 4, chunks: 4 });
  const one = store.planVectors({ ...OPEN, maxChunks: 1 });
  assert.equal(one.work.length, 1, "at least one document");
  throwsStoreError(() => store.planVectors({ ...OPEN, maxChunks: 0 }), "InvalidArgument");
  throwsStoreError(() => store.planVectors({ ...OPEN, model: "" }), "InvalidArgument");
  throwsStoreError(() => store.planVectors({ ...OPEN, maxTier: "sensitive" as "open" }), "InvalidArgument");
});

test("plan and apply are idempotent: the same result twice leaves one row each, and a second plan finds nothing to do", async (t) => {
  const { dir, home, store } = notes(t);
  const host = embedHost(dir);
  const result = await embedAll(store, host);
  assert.equal(result.state, "done");
  const rows = vectorRows(home);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((row) => row.status === "embedded" && row.chunks === 1));
  assert.equal(vectorMeta(home).dims, "32");
  assert.ok(rows.every((row) => row.bytes === 1 * (32 + 4)));

  assert.deepEqual(store.planVectors(OPEN), { work: [], pending: { documents: 0, chunks: 0 } });
  assert.deepEqual(vectorRows(home), rows, "a plan with nothing to drop touches nothing");

  const again = await embedAll(store, host);
  assert.deepEqual([again.state, "embedded" in again && again.embedded], ["done", { documents: 0, chunks: 0 }]);

  const work = store.planVectors({ ...OPEN, model: "other" }).work;
  const documents = work.map((doc) => ({
    scope: doc.scope,
    docId: doc.docId,
    key: doc.key,
    vectors: doc.texts.map((text) => Float32Array.from(fakeVector(text))),
    shortened: false,
  }));
  assert.deepEqual(store.applyVectors({ model: "other", passage: PASSAGE, documents }), {
    written: 4,
    chunks: 4,
    shortened: 0,
    failed: 0,
    stale: 0,
  });
  assert.deepEqual(store.applyVectors({ model: "other", passage: PASSAGE, documents }), {
    written: 4,
    chunks: 4,
    shortened: 0,
    failed: 0,
    stale: 0,
  });
  assert.equal(vectorRows(home).length, 4);
  assert.equal(vectorMeta(home).model, "other");
});

test("the vectors are the quantized, normalized vectors of the embedded texts, with the inverse norm of the bytes", async (t) => {
  const { dir, home, store, ids } = notes(t);
  await embedAll(store, embedHost(dir));
  const text = `Bicycle care / bicycle / Bicycle care\n${NOTES.bicycle}`;
  const expected = quantized(fakeVector(text, CONCEPTS), 32);
  const { rows, inverse } = vectorBlob(home, ids.bicycle ?? "", 32, 1);
  assert.deepEqual(Array.from(rows[0] ?? []), Array.from(expected.q));
  assert.equal(inverse[0], expected.inverse);
  assert.equal(Math.max(...Array.from(expected.q, Math.abs)), 127, "the largest number is scaled to 127");
  const self = plainScore(expected.q, rows[0] ?? new Int8Array(), inverse[0] ?? 0);
  assert.ok(Math.abs(self - Math.sqrt(expected.q.reduce((sum, x) => sum + x * x, 0))) < 1e-3);
});

test("a changed document drops exactly its vector, and only it is embedded again", async (t) => {
  const { dir, home, store, ids } = notes(t);
  const host = embedHost(dir);
  await embedAll(store, host);
  const before = vectorRows(home);

  ingestScoped(store, dir, "compost", "# Compost\n\nCompost needs turning twice a week now.\n");
  store.syncIndex();
  const plan = store.planVectors(OPEN);
  assert.deepEqual(
    plan.work.map((item) => item.docId),
    [ids.compost],
  );
  assert.deepEqual(plan.pending, { documents: 1, chunks: 1 });
  const during = vectorRows(home);
  assert.equal(during.length, 3);
  for (const row of during)
    assert.deepEqual(
      row,
      before.find((old) => old.doc_id === row.doc_id),
    );

  const done = await embedAll(store, host);
  assert.ok(done.state === "done" && done.embedded.documents === 1);
  const after = vectorRows(home);
  assert.equal(after.length, 4);
  for (const row of after.filter((r) => r.doc_id !== ids.compost)) {
    assert.deepEqual(
      row,
      before.find((old) => old.doc_id === row.doc_id),
      "the other vectors were left alone",
    );
  }
  assert.notEqual(
    after.find((r) => r.doc_id === ids.compost)?.text_hash,
    before.find((r) => r.doc_id === ids.compost)?.text_hash,
  );
});

test("a renamed file changes its heading text, so its vector is made again and the others stay", async (t) => {
  const { dir, home, store, ids } = notes(t);
  const host = embedHost(dir);
  await embedAll(store, host);
  const before = vectorRows(home);
  renameSync(join(dir, "notes", "lantern.md"), join(dir, "notes", "torch.md"));
  const moved = ingestScoped(store, dir, "torch", NOTES.lantern ?? "");
  assert.equal(moved.docId, ids.lantern);
  store.syncIndex();
  const plan = store.planVectors(OPEN);
  assert.deepEqual(
    plan.work.map((item) => [item.docId, item.key.source]),
    [[ids.lantern, "notes/torch.md"]],
  );
  assert.match(plan.work[0]?.texts[0] ?? "", /^Lantern \/ torch \/ Lantern\n/);
  assert.equal(vectorRows(home).length, 3);
  for (const row of vectorRows(home))
    assert.deepEqual(
      row,
      before.find((old) => old.doc_id === row.doc_id),
    );
});

test("a changed model drops every vector and a changed revision does too, each once", async (t) => {
  const { dir, home, store } = notes(t);
  const host = embedHost(dir);
  await embedAll(store, host);
  assert.equal(vectorRows(home).length, 4);

  const other = store.planVectors({ ...OPEN, model: "another/model" });
  assert.equal(other.work.length, 4);
  assert.deepEqual(vectorRows(home), []);
  assert.deepEqual(vectorMeta(home), { model: "another/model", embed_rev: EMBED_REV, chunker_rev: CHUNKER_REV });
  assert.equal(store.planVectors(OPEN).work.length, 4);

  await embedAll(store, host);
  for (const [key, value] of [
    ["embed_rev", "e0"],
    ["chunker_rev", "c1"],
  ] as const) {
    assert.equal(vectorRows(home).length, 4);
    const db = new DatabaseSync(vectorsPath(home));
    db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(value, key);
    db.close();
    const status = store.vectorStatus();
    assert.ok(status.present && !status.current, `${key} ${value} is not current`);
    assert.equal(store.planVectors(OPEN).work.length, 4, `${key} ${value} drops all vectors`);
    assert.deepEqual(vectorRows(home), []);
    assert.equal(vectorMeta(home)[key], key === "embed_rev" ? EMBED_REV : CHUNKER_REV);
    await embedAll(store, host);
  }
});

test("a lexical rebuild keeps the vectors, and a document that goes away takes its vector with it", async (t) => {
  const { dir, home, store, ids } = notes(t);
  const host = embedHost(dir);
  await embedAll(store, host);
  const before = vectorRows(home);
  store.syncIndex({ rebuild: true });
  assert.deepEqual(vectorRows(home), before, "the rebuild does not touch the file");
  assert.deepEqual(store.planVectors(OPEN), { work: [], pending: { documents: 0, chunks: 0 } });
  assert.deepEqual(vectorRows(home), before, "a plan after it keeps every row");

  store.setDocumentDeleted({
    scope: "user",
    docId: ids.cooking ?? "",
    maxTier: "open",
    deleted: true,
    actor: "human",
    entry: "test",
  });
  store.syncIndex();
  assert.deepEqual(store.planVectors(OPEN).pending, { documents: 0, chunks: 0 });
  assert.deepEqual(
    vectorRows(home).map((row) => row.doc_id),
    [ids.bicycle, ids.compost, ids.lantern].sort(),
  );
});

test("personal documents are embedded only when the tier allows, and are dropped when it stops allowing them", async (t) => {
  const { dir, home, store } = notes(t);
  ingestScoped(store, dir, "diary", "# Diary\n\nMy bicycle was stolen today.\n", { tier: "personal" });
  store.syncIndex();
  assert.equal(store.planVectors(OPEN).work.length, 4, "the personal note is not offered");
  const personal = store.planVectors({ ...OPEN, maxTier: "personal" });
  assert.equal(personal.work.length, 5);
  await embedAll(store, embedHost(dir, { env: { AGENT_WHISKER_EMBED_LOCAL: "on" } }));
  assert.equal(vectorRows(home).length, 5);
  assert.deepEqual(store.planVectors(OPEN), { work: [], pending: { documents: 0, chunks: 0 } });
  assert.equal(vectorRows(home).length, 4);
});

test("a document the endpoint cannot embed is kept as failed and not tried again until it changes", async (t) => {
  const { dir, home, store, ids } = notes(t);
  const plan = store.planVectors(OPEN);
  const documents = plan.work.map((doc) =>
    doc.docId === ids.cooking
      ? { scope: doc.scope, docId: doc.docId, key: doc.key, failed: "the endpoint answered HTTP 400" }
      : {
          scope: doc.scope,
          docId: doc.docId,
          key: doc.key,
          vectors: doc.texts.map((x) => Float32Array.from(fakeVector(x))),
          shortened: false,
        },
  );
  assert.deepEqual(store.applyVectors({ model: MODEL, passage: PASSAGE, documents }), {
    written: 3,
    chunks: 3,
    shortened: 0,
    failed: 1,
    stale: 0,
  });
  const failed = vectorRows(home).find((row) => row.doc_id === ids.cooking);
  assert.deepEqual([failed?.status, failed?.note, failed?.bytes], ["failed", "the endpoint answered HTTP 400", null]);
  assert.deepEqual(store.planVectors(OPEN), { work: [], pending: { documents: 0, chunks: 0 } });
  assert.deepEqual(store.vectorStatus(), {
    present: true,
    model: MODEL,
    passage: PASSAGE,
    dims: 32,
    current: true,
    documents: 3,
    chunks: 3,
    shortened: 0,
    failed: 1,
  });
  ingestScoped(store, dir, "cooking", "# Cooking\n\nSimmer the onions slowly in butter, then add the stock.\n");
  store.syncIndex();
  assert.deepEqual(
    store.planVectors(OPEN).work.map((doc) => doc.docId),
    [ids.cooking],
  );
  assert.equal(
    vectorRows(home).find((row) => row.doc_id === ids.cooking),
    undefined,
  );
});

test("apply keeps a shortened document marked, status counts it, and only a plan with retry makes it and a failed one pending again", (t) => {
  const { home, store, ids } = notes(t);
  const plan = store.planVectors(OPEN);
  const documents = plan.work.map((doc) =>
    doc.docId === ids.compost
      ? { scope: doc.scope, docId: doc.docId, key: doc.key, failed: "the endpoint answered HTTP 400" }
      : {
          scope: doc.scope,
          docId: doc.docId,
          key: doc.key,
          vectors: doc.texts.map((x) => Float32Array.from(fakeVector(x))),
          shortened: doc.docId === ids.bicycle,
        },
  );
  assert.deepEqual(store.applyVectors({ model: MODEL, passage: PASSAGE, documents }), {
    written: 3,
    chunks: 3,
    shortened: 1,
    failed: 1,
    stale: 0,
  });
  const notesOf = () => new Map(vectorRows(home).map((row) => [row.doc_id, [row.status, row.note]]));
  assert.deepEqual(
    notesOf(),
    new Map([
      [ids.bicycle, ["embedded", "shortened"]],
      [ids.compost, ["failed", "the endpoint answered HTTP 400"]],
      [ids.cooking, ["embedded", null]],
      [ids.lantern, ["embedded", null]],
    ]),
  );
  const status = store.vectorStatus();
  assert.ok(status.present);
  assert.deepEqual([status.documents, status.shortened, status.failed], [3, 1, 1]);
  assert.deepEqual(store.planVectors(OPEN), { work: [], pending: { documents: 0, chunks: 0 } }, "both count as done");
  assert.deepEqual(store.vectorPending(OPEN), { documents: 0, chunks: 0 });

  const again = store.planVectors({ ...OPEN, retry: true });
  assert.deepEqual(new Set(again.work.map((doc) => doc.docId)), new Set([ids.bicycle, ids.compost]));
  assert.deepEqual(again.pending, { documents: 2, chunks: 2 });
  assert.deepEqual([...notesOf().keys()].sort(), [ids.lantern, ids.cooking].sort());
  throwsStoreError(() => store.planVectors({ ...OPEN, retry: "yes" as unknown as boolean }), "InvalidArgument");
  const [lantern] = store.planVectors({ ...OPEN, maxChunks: 1 }).work;
  assert.ok(lantern);
  const unsaid = { scope: lantern.scope, docId: lantern.docId, key: lantern.key, vectors: [new Float32Array(32)] };
  throwsStoreError(
    () =>
      store.applyVectors({ model: MODEL, passage: PASSAGE, documents: [unsaid as unknown as (typeof documents)[0]] }),
    "InvalidArgument",
  );
});

test("a plan deletes a stale row only while it still has the key the plan read, not another writer's new row in its place", async (t) => {
  const { dir, home, store, ids } = notes(t);
  await embedAll(store, embedHost(dir));
  const lastRow = withVectorsDb(home, (db) =>
    db.prepare("SELECT doc_id, vectors FROM doc_vectors ORDER BY rowid DESC LIMIT 1").get(),
  );
  const name = Object.keys(ids).find((key) => ids[key] === lastRow?.doc_id) ?? "";
  ingestScoped(store, dir, name, `${NOTES[name]}One more line.\n`);
  store.syncIndex();
  const index = new DatabaseSync(join(home, "derived", "index.db"), { readOnly: true });
  const fresh = index
    .prepare("SELECT scope, doc_id, text_hash, outline_hash, title, source, chunks FROM docs WHERE doc_id = ?")
    .get(ids[name] ?? "");
  index.close();
  assert.ok(fresh !== undefined && fresh.chunks === 1);

  // Another writer, after the plan read the stale row and before it deletes it: its own plan drops the row and its
  // apply writes the document's new one, which takes the freed rowid again.
  const exec = DatabaseSync.prototype.exec;
  let interleaved = false;
  t.after(() => {
    DatabaseSync.prototype.exec = exec;
  });
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    if (!interleaved && sql === "BEGIN IMMEDIATE" && this.location()?.endsWith("vectors.db")) {
      interleaved = true;
      const other = new DatabaseSync(vectorsPath(home));
      other.prepare("DELETE FROM doc_vectors WHERE doc_id = ?").run(String(fresh.doc_id));
      other
        .prepare(
          `INSERT INTO doc_vectors(scope, doc_id, text_hash, outline_hash, title, source, status, note, chunks, vectors)
           VALUES (?, ?, ?, ?, ?, ?, 'embedded', NULL, ?, ?)`,
        )
        .run(
          String(fresh.scope),
          String(fresh.doc_id),
          String(fresh.text_hash),
          String(fresh.outline_hash),
          String(fresh.title),
          String(fresh.source),
          1,
          lastRow?.vectors as Uint8Array,
        );
      other.close();
    }
    return exec.call(this, sql);
  };
  store.planVectors(OPEN);
  DatabaseSync.prototype.exec = exec;
  assert.ok(interleaved, "the other writer ran before the plan's delete");
  const row = vectorRows(home).find((r) => r.doc_id === fresh.doc_id);
  assert.equal(row?.text_hash, fresh.text_hash, "the other writer's new row is still there");
});

test("apply skips what the index no longer holds as embedded, what another model made, and vectors of another length", async (t) => {
  const { dir, home, store, ids } = notes(t);
  const plan = store.planVectors(OPEN);
  const documents = plan.work.map((doc) => ({
    scope: doc.scope,
    docId: doc.docId,
    key: doc.key,
    vectors: doc.texts.map((x) => Float32Array.from(fakeVector(x))),
    shortened: false,
  }));
  ingestScoped(store, dir, "lantern", "# Lantern\n\nA brand new lantern note.\n");
  store.syncIndex();
  assert.deepEqual(store.applyVectors({ model: MODEL, passage: PASSAGE, documents }), {
    written: 3,
    chunks: 3,
    shortened: 0,
    failed: 0,
    stale: 1,
  });
  assert.equal(
    vectorRows(home).find((row) => row.doc_id === ids.lantern),
    undefined,
  );

  assert.deepEqual(store.applyVectors({ model: "other", passage: PASSAGE, documents }), {
    written: 0,
    chunks: 0,
    shortened: 0,
    failed: 0,
    stale: 4,
  });
  assert.equal(vectorRows(home).length, 3);

  const lantern = store.planVectors(OPEN).work.find((doc) => doc.docId === ids.lantern);
  assert.ok(lantern);
  const wide = [Float32Array.from({ length: 48 }, (_, j) => j + 1)];
  assert.deepEqual(
    store.applyVectors({
      model: MODEL,
      passage: PASSAGE,
      documents: [{ scope: "user", docId: lantern.docId, key: lantern.key, vectors: wide, shortened: false }],
    }),
    { written: 0, chunks: 0, shortened: 0, failed: 1, stale: 0 },
  );
  assert.match(
    String(vectorRows(home).find((row) => row.doc_id === ids.lantern)?.note),
    /vectors of 48 numbers, where the stored ones have 32/,
  );

  throwsStoreError(
    () =>
      store.applyVectors({
        model: MODEL,
        passage: PASSAGE,
        documents: [{ scope: "user", docId: lantern.docId, key: lantern.key, vectors: [], shortened: false }],
      }),
    "InvalidArgument",
  );
});

test("a document whose blobs cannot be read or chunked is recorded as failed instead of stopping the plan", (t) => {
  const { home, store, ids } = notes(t);
  const hash = store.planVectors(OPEN).work.find((doc) => doc.docId === ids.compost)?.key.textHash ?? "";
  rmSync(blobPath(join(home, "truth", "blobs"), hash));
  const plan = store.planVectors(OPEN);
  assert.equal(plan.work.length, 3);
  assert.deepEqual(plan.pending, { documents: 3, chunks: 3 });
  const row = vectorRows(home).find((r) => r.doc_id === ids.compost);
  assert.deepEqual([row?.status, row?.note], ["failed", "MissingBlob"]);
  assert.equal(store.planVectors(OPEN).work.length, 3, "and it is not tried again");
});

test("an unusable index gives no work and deletes nothing", async (t) => {
  const { dir, home, store } = notes(t);
  await embedAll(store, embedHost(dir));
  const before = vectorRows(home);
  const db = new DatabaseSync(join(home, "derived", "index.db"));
  db.exec("DELETE FROM index_meta WHERE key = 'view_rev'");
  db.close();
  assert.deepEqual(store.planVectors(OPEN), { work: [], pending: { documents: 0, chunks: 0 } });
  assert.deepEqual(vectorRows(home), before);
});

test("vectors.db is gated as the index is: a newer file is StoreTooNew, a damaged one is Corrupt naming the repair", async (t) => {
  const { dir, home, store } = notes(t);
  await embedAll(store, embedHost(dir));
  store.close();
  const { openStore } = await import("../../packages/core/src/store.ts");
  const newer = new DatabaseSync(vectorsPath(home));
  newer.exec("PRAGMA user_version = 99");
  newer.close();
  const reopened = openStore({ home, yieldCheck: false });
  t.after(() => reopened.close());
  throwsStoreError(() => reopened.vectorStatus(), "StoreTooNew");
  throwsStoreError(() => reopened.planVectors(OPEN), "StoreTooNew");
  reopened.close();

  writeFileSync(vectorsPath(home), "this is not a database file at all, but it is long enough to be one".repeat(100));
  const damaged = openStore({ home, yieldCheck: false });
  t.after(() => damaged.close());
  const error = throwsStoreError(() => damaged.vectorStatus(), "Corrupt");
  assert.match(error.message, /agent-whisker index repair/);
  assert.equal(readFileSync(vectorsPath(home), "utf8").startsWith("this is not"), true, "nothing was rewritten");
});

test("an e1 vectors.db with padded dims is made again with the vectors' own length", async (t) => {
  const { dir, home, store } = notes(t);
  // 31 numbers each, the last never zero, so no vector is all zeros.
  const thirtyOne = embedFetch({
    reply: () => ({ vectors: (texts) => texts.map((text) => [...fakeVector(text, CONCEPTS).slice(0, 30), 1]) }),
  });
  const host = embedHost(dir, { fetch: thirtyOne });
  const first = await embedAll(store, host);
  assert.equal(first.state, "done");
  assert.equal(vectorMeta(home).dims, "31");
  // What e1 could leave: the revision e1 and the width the kernel reads (32) as dims.
  const writable = new DatabaseSync(join(home, "derived", "vectors.db"));
  try {
    writable.prepare("UPDATE meta SET value = 'e1' WHERE key = 'embed_rev'").run();
    writable.prepare("UPDATE meta SET value = '32' WHERE key = 'dims'").run();
  } finally {
    writable.close();
  }
  const status = store.vectorStatus();
  assert.ok(status.present, "vectors.db is there");
  assert.equal(status.current, false, "an e1 file is made by other revisions of the code");
  assert.equal(
    vectorFit(status, { model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL, passage: DEFAULT_PASSAGE_TEMPLATE }),
    "other-revisions",
  );
  const again = await embedAll(store, host);
  assert.equal(again.state, "done");
  assert.deepEqual(
    again.embedded,
    { documents: 4, chunks: 4 },
    "the next plan dropped the e1 rows and made them again",
  );
  assert.equal(vectorMeta(home).embed_rev, "e2");
  assert.equal(vectorMeta(home).dims, "31", "dims is the vectors' own length again");
  const after = store.vectorStatus();
  assert.ok(after.present && after.current && after.dims === 31 && after.documents === 4);
});

/** A fake endpoint whose every vector has 31 numbers: the fake's own vector of the text cut to 30, then a 1. */
const thirtyOne = () =>
  embedFetch({
    reply: () => ({
      vectors: (texts) => texts.map((text) => [...fakeVector(text, CONCEPTS).slice(0, 30), 1]),
    }),
  });

test("a 31-number batch or query against stored 32-number vectors is refused, not zero-padded to the same 32 bytes", async (t) => {
  const { dir, home, store, ids } = notes(t);
  const host = embedHost(dir);
  await embedAll(store, host);
  assert.equal(vectorMeta(home).dims, "32", "premise: the stored vectors have 32 numbers");
  const { model, passageTemplate: passage } = embedOn(host);

  // A batch of 31-number vectors under the same model name: the document is recorded as failed, the length unchanged.
  ingestScoped(store, dir, "lantern", "# Lantern\n\nA brand new lantern note.\n");
  store.syncIndex();
  const lantern = store.planVectors({ model, passage, maxTier: "open" }).work.find((doc) => doc.docId === ids.lantern);
  assert.ok(lantern !== undefined);
  const short = lantern.texts.map(() => Float32Array.from({ length: 31 }, (_, j) => j + 1));
  assert.deepEqual(
    store.applyVectors({
      model,
      passage,
      documents: [{ scope: "user", docId: lantern.docId, key: lantern.key, vectors: short, shortened: false }],
    }),
    { written: 0, chunks: 0, shortened: 0, failed: 1, stale: 0 },
  );
  const row = vectorRows(home).find((r) => r.doc_id === ids.lantern);
  assert.deepEqual([row?.status, row?.note], ["failed", "vectors of 31 numbers, where the stored ones have 32"]);
  assert.equal(vectorMeta(home).dims, "32");

  // A query vector of 31 numbers from the same model name: the scan does not apply, and says why.
  const narrow = await prepareSemantic(embedHost(dir, { fetch: thirtyOne() }), { queries: ["compost"] });
  assert.ok(narrow !== undefined && "vector" in narrow);
  assert.equal(narrow.vector.length, 31, "premise: the query vector has 31 numbers");
  const query = { scopes: ["user"], maxTier: "open" as const, queries: ["compost"] };
  assert.deepEqual(store.search({ ...query, semantic: narrow }).semantic, {
    applied: false,
    reason: "the query vector has 31 numbers and the stored vectors 32",
  });

  // The control: a 32-number query vector of the same model applies.
  const full = await prepareSemantic(host, { queries: ["compost"] });
  assert.ok(full !== undefined && "vector" in full);
  assert.equal(store.search({ ...query, semantic: full }).semantic?.applied, true);
});

test("a store of 31-number vectors keeps their length 31, pads each row to 32 bytes, and takes only 31-number queries", async (t) => {
  const { dir, home, store } = notes(t);
  const host = embedHost(dir, { fetch: thirtyOne() });
  const synced = await embedAll(store, host);
  assert.equal(synced.state, "done", JSON.stringify(synced));
  assert.equal(vectorMeta(home).dims, "31");
  const status = store.vectorStatus();
  assert.ok(status.present);
  assert.equal(status.dims, 31);
  const rows = vectorRows(home);
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.status, "embedded", JSON.stringify(row));
    assert.equal(row.bytes, Number(row.chunks) * (32 + 4), "each vector padded to 32 bytes, then its inverse norm");
  }

  const query = { scopes: ["user"], maxTier: "open" as const, queries: ["lantern"] };
  const narrow = await prepareSemantic(host, { queries: ["lantern"] });
  assert.ok(narrow !== undefined && "vector" in narrow);
  const applied = store.search({ ...query, semantic: narrow }).semantic;
  assert.ok(applied?.applied === true, JSON.stringify(applied));

  const wide = await prepareSemantic(embedHost(dir), { queries: ["lantern"] });
  assert.ok(wide !== undefined && "vector" in wide);
  assert.deepEqual(store.search({ ...query, semantic: wide }).semantic, {
    applied: false,
    reason: "the query vector has 32 numbers and the stored vectors 31",
  });
});
