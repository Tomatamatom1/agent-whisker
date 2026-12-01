// What a library_search answer says about presence: a document entry's excerpt, and a passage's text under a small
// byte budget, show where the
// query's words are, or nothing; every document entry and read gives its file's modification time here, the time it
// entered the library only beside a later one, and claims no more than times and recorded paths give; stale is left
// out when false and explained when true; a miss says in one sentence what was searched, how many registered projects
// and what else were not, and what widens it, and passages matched and unreadable are counted, never a miss; and a
// judged answer tells what the judge's threshold left out from what the limit did. Made-up documents only; the judge
// is a fake Host.fetch.
import assert from "node:assert/strict";
import { renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { blobFile, readIndex } from "../core/index-helpers.ts";
import { judgeFetch, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { type Library, library, startServer, withStore } from "./mcp-helpers.ts";

type Answer = Record<string, unknown> & {
  note?: string;
  docs?: Record<string, Record<string, unknown>>;
  documents?: Record<string, unknown>[];
  hits?: Record<string, unknown>[];
  rerank: Record<string, unknown>;
};

/** library_search over MCP from cwd, with the host given; the answer must not be an error. */
async function search(t: TestContext, lib: Library, cwd: string, args: Record<string, unknown>, extra = {}) {
  const server = startServer(t, lib.host(cwd, extra));
  await server.initialize();
  const outcome = await server.call("library_search", args);
  assert.equal(outcome.isError, false, outcome.text);
  return { answer: outcome.value as Answer, server };
}

/** Ingests user notes under ~/notes and syncs the index; returns their ids by file name. */
function addNotes(lib: Library, notes: Record<string, string>): Record<string, string> {
  return withStore(lib.home, (store) => {
    const ids = Object.fromEntries(
      Object.entries(notes).map(([name, text]) => {
        const path = fileAt(join(lib.homeDir, "notes", `${name}.md`), text);
        return [name, store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.homeDir }).docId];
      }),
    );
    store.syncIndex();
    return ids;
  });
}

/** A file's modification time as answers give it: ISO 8601 UTC to the second. */
const isoOf = (path: string) =>
  new Date(Math.floor(statSync(path).mtimeMs / 1000) * 1000).toISOString().replace(".000Z", "Z");

const FILLER = "The crates were stacked by the shed and counted twice before lunch. ";

test("a document entry's excerpt shows where its best passage holds the query's words", async (t) => {
  const lib = library(t);
  addNotes(lib, { valve: `# Pump room\n\n${FILLER.repeat(8)}The zephyr valve was replaced in March. ${FILLER}` });
  const { answer } = await search(t, lib, lib.elsewhere, { queries: ["zephyr valve"], group: "document" });
  const [entry] = answer.documents ?? [];
  assert.ok(String(entry?.excerpt).includes("zephyr valve was replaced"), String(entry?.excerpt));
  assert.ok(Buffer.byteLength(String(entry?.excerpt)) <= 200);
});

test("each document gives its file's modification time, and stale comes only when true", async (t) => {
  const lib = library(t);
  const ids = addNotes(lib, {
    kept: "# Kept note\n\nThe heron count is twelve.\n",
    edited: "# Edited note\n\nThe heron count was ten.\n",
  });
  const kept = join(lib.homeDir, "notes", "kept.md");
  const edited = join(lib.homeDir, "notes", "edited.md");
  const later = Math.floor((Date.now() + 3_600_000) / 1000);
  utimesSync(edited, later, later);
  const { answer, server } = await search(t, lib, lib.elsewhere, { queries: ["heron"] });
  assert.equal("stale" in answer, false, "an index that is up to date is not mentioned");
  const docs = answer.docs ?? {};
  assert.deepEqual(docs[ids.kept ?? ""]?.source_modified, isoOf(kept));
  assert.equal("ingested" in (docs[ids.kept ?? ""] ?? {}), false, "the copy is not older than the file");
  assert.equal(docs[ids.edited ?? ""]?.source_modified, isoOf(edited));
  assert.equal(typeof docs[ids.edited ?? ""]?.ingested, "string", "the copy is older than the file");
  const grouped = (await server.call("library_search", { queries: ["heron"], group: "document" })).value as Answer;
  const entry = grouped.documents?.find((item) => item.doc === ids.kept);
  assert.deepEqual([entry?.source_modified, "ingested" in (entry ?? {})], [isoOf(kept), false]);
  const read = (await server.call("library_read", { doc: ids.kept, chunk: 0 })).value as Record<string, unknown>;
  assert.deepEqual([read.source_modified, "ingested" in read], [isoOf(kept), false]);
});

// The marks compare times and look only at recorded paths: they never claim the copy holds what the file holds now.
// A file replaced with other text under its old time keeps the bare source_modified of an unchanged one; a file moved
// away without the library being told is gone at its recorded path, and another file put there with an older time is
// read as that document's file. The index is caught up in every case, so stale stays away.
test("a same-time replacement and an untracked move keep the marks their times and paths give", async (t) => {
  const lib = library(t);
  const ids = addNotes(lib, {
    swapped: "# Swapped note\n\nThe ibex grazes on the ridge.\n",
    moved: "# Moved note\n\nThe ibex sleeps in the gully.\n",
  });
  const swapped = join(lib.homeDir, "notes", "swapped.md");
  const moved = join(lib.homeDir, "notes", "moved.md");
  const before = statSync(swapped);
  fileAt(swapped, "# Swapped note\n\nNothing about goats here.\n");
  utimesSync(swapped, before.atime, before.mtime);
  renameSync(moved, join(lib.homeDir, "moved-away.md"));
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const ask = async () => (await server.call("library_search", { queries: ["ibex"] })).value as Answer;
  const first = await ask();
  assert.equal("stale" in first, false);
  assert.deepEqual(first.docs?.[ids.swapped ?? ""]?.source_modified, isoOf(swapped));
  assert.equal("ingested" in (first.docs?.[ids.swapped ?? ""] ?? {}), false, "only the time is compared");
  assert.ok(
    first.hits?.some((hit) => hit.doc === ids.swapped && String(hit.text).includes("ibex grazes")),
    "the copy is what was ingested",
  );
  assert.equal(first.docs?.[ids.moved ?? ""]?.source_gone, true);
  fileAt(moved, "# Another note\n\nA different file at the old path.\n");
  const earlier = new Date(Date.now() - 86_400_000);
  utimesSync(moved, earlier, earlier);
  const second = await ask();
  assert.deepEqual(
    [second.docs?.[ids.moved ?? ""]?.source_modified, "ingested" in (second.docs?.[ids.moved ?? ""] ?? {})],
    [isoOf(moved), false],
  );
});

test("a search whose document index could not be caught up says what that means", async (t) => {
  const lib = library(t);
  addNotes(lib, { first: "# First\n\nThe ibis nests by the weir.\n" });
  withStore(lib.home, (store) => {
    const path = fileAt(join(lib.homeDir, "notes", "late.md"), "# Late\n\nThe ibis left in May.\n");
    store.ingestFile({ path, scope: "user", tier: "open" }, { homeDir: lib.homeDir });
  });
  const lock = new DatabaseSync(join(lib.home, "derived", "index.db"), { timeout: 0 });
  t.after(() => lock.close());
  lock.exec("BEGIN IMMEDIATE");
  const { answer } = await search(t, lib, lib.elsewhere, { queries: ["ibis"] });
  lock.exec("ROLLBACK");
  assert.equal(answer.stale, true);
  assert.equal(
    answer.note,
    "The document index could not be brought up to date for this search, so documents added or changed since its last update may be missing.",
  );
});

test("a miss says what was searched, how many registered projects and what else were not, and what widens it", async (t) => {
  const lib = library(t);
  const outside = await search(t, lib, lib.elsewhere, { queries: ["quokka"] });
  assert.equal(
    outside.answer.note,
    'No passage of the user library holds any of these words; 2 registered projects, the sessions and anything else outside the library are not searched, and a miss does not prove absence: widen with other words and languages (whole words match, without stemming), group: "document" or session_search.',
  );
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  const inside = await search(t, lib, lib.alpha.dir, { queries: ["quokka"], group: "document", kind: "note" });
  assert.equal(
    inside.answer.note,
    "No document of the current project and the user library (kind note) holds any of these words; 1 other registered project and anything outside the library and the sessions are not searched, and a miss does not prove absence: widen with other words and languages (whole words match, without stemming).",
  );
});

/** Deletes the stored text of a document, so the index still matches its passages and none can be read. */
function damage(lib: Library, docId: string): void {
  const row = readIndex(lib.home).docs.find((doc) => doc.doc_id === docId);
  rmSync(blobFile(lib.home, String(row?.text_hash)));
}

const UNSEARCHED =
  "2 registered projects, the sessions and anything else outside the library are not searched: widen with";
const WAYS = 'other words and languages (whole words match, without stemming), group: "document" or session_search.';

// A passage the index matched and whose text cannot be read takes its place and is not replaced. The answer counts
// it, so "nothing there" never stands for "something there that could not be shown"; when such passages took every
// place, a larger limit reads past them.
test("a matched passage that could not be read is counted, never told as words the library lacks", async (t) => {
  const lib = library(t);
  const ids = addNotes(lib, {
    damaged: "# Burrow log\n\nwombat quokka quokka quokka\n",
    kept: `# Kept note\n\nA quokka once crossed the road. ${FILLER}\n`,
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const ask = async (args: Record<string, unknown>) => {
    const outcome = await server.call("library_search", args);
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as Answer;
  };
  const first = await ask({ queries: ["quokka"], limit: 1 });
  assert.equal(first.hits?.[0]?.doc, ids.damaged, "premise: the damaged note ranks first");
  damage(lib, ids.damaged ?? "");

  const alone = await ask({ queries: ["wombat"] });
  assert.deepEqual(alone.hits, []);
  assert.equal(
    alone.note,
    `1 matching passage of the user library could not be read, and no other passage could be shown; ${UNSEARCHED} ${WAYS}`,
  );
  const grouped = await ask({ queries: ["wombat"], group: "document" });
  assert.deepEqual(grouped.documents, []);
  assert.equal(
    grouped.note,
    `1 matching passage of the user library could not be read, and no other document could be shown; ${UNSEARCHED} other words and languages (whole words match, without stemming) or session_search.`,
  );
  const full = await ask({ queries: ["quokka"], limit: 1 });
  assert.deepEqual(full.hits, []);
  assert.equal(
    full.note,
    `1 matching passage of the user library could not be read, and no other passage could be shown; ${UNSEARCHED} a larger limit, ${WAYS}`,
  );
  const found = await ask({ queries: ["quokka"] });
  assert.deepEqual(
    found.hits?.map((hit) => hit.doc),
    [ids.kept],
  );
  assert.equal(found.note, "1 matching passage could not be read and was left out.");
});

/** A note whose matching words come late, after about a kilobyte of Chinese text. */
const LATE = `# 泵房\n\n${"水泵房的记录写在这里。".repeat(30)}The zephyr valve was replaced in March.\n`;

// A small max_excerpt_bytes cuts the text around the words that made the hit, also after multibyte text, and a budget
// that cannot hold the first of them returns no text rather than unrelated text in its place.
test("an excerpt under a small byte budget holds the matching words, or no text", async (t) => {
  const lib = library(t);
  addNotes(lib, { valve: LATE });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const ask = async (args: Record<string, unknown>) => {
    const outcome = await server.call("library_search", { queries: ["zephyr valve"], ...args });
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as Answer;
  };
  const [hit] = (await ask({ max_excerpt_bytes: 60 })).hits ?? [];
  assert.ok(String(hit?.text).includes("zephyr valve"), String(hit?.text));
  assert.ok(String(hit?.text).startsWith("…"), "the cut start is marked");
  assert.ok(Buffer.byteLength(String(hit?.text)) <= 60);
  assert.equal(hit?.text_truncated, true);
  const [entry] = (await ask({ max_excerpt_bytes: 60, group: "document" })).documents ?? [];
  assert.ok(String(entry?.excerpt).includes("zephyr valve"), String(entry?.excerpt));
  assert.ok(Buffer.byteLength(String(entry?.excerpt)) <= 60);
  const [narrow] = (await ask({ max_excerpt_bytes: 5 })).hits ?? [];
  assert.deepEqual([narrow?.text, narrow?.text_truncated], ["", true]);
  const [narrowEntry] = (await ask({ max_excerpt_bytes: 5, group: "document" })).documents ?? [];
  assert.equal(narrowEntry?.excerpt, "");
});

test("a judged answer tells what the threshold left out from what the limit left out", async (t) => {
  const lib = library(t);
  addNotes(
    lib,
    Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`lamp${i}`, `# Lamp ${i}\n\nlantern lamp marker${i}\n`])),
  );
  // Lamps 0 to 3 pass the threshold; the other lantern passages do not.
  const judge = judgeFetch((request) => (/marker[0-3]/u.test(request.passage) ? 0.9 : 0.1));
  const lamp = { question: "Which lamp is described?", queries: ["lantern"], limit: 2 };
  const { answer } = await search(t, lib, lib.elsewhere, lamp, { env: TEST_RERANK_ENV, fetch: judge });
  assert.equal(answer.rerank.applied, true);
  assert.deepEqual([answer.rerank.underThreshold, answer.rerank.overLimit, "omitted" in answer.rerank], [3, 2, false]);
  const grouped = await search(
    t,
    lib,
    lib.elsewhere,
    { ...lamp, group: "document" },
    { env: TEST_RERANK_ENV, fetch: judge },
  );
  assert.deepEqual([grouped.answer.rerank.overLimit, "underThreshold" in grouped.answer.rerank], [5, false]);
});
