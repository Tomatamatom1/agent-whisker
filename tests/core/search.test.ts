// Tests search scope/tier isolation, fusion order, version snapshots, kind and folder filters, and stale detection.
// Independent queries verify index preconditions; temporary synthetic data and hooks provide deterministic interleavings.
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { StoreError } from "../../packages/core/src/errors.ts";
import { docId as makeDocId, newDocId, newProjectId, TIERS, tierAtMost } from "../../packages/core/src/ids.ts";
import type { SearchHit, SearchQuery } from "../../packages/core/src/search.ts";
import { TOKENIZER_REV } from "../../packages/core/src/tokenize.ts";
import {
  blobFile,
  craftVersion,
  indexPath,
  libraryInput,
  matchDocs,
  nextRev,
  putDoc,
  readIndex,
  utf8,
} from "./index-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import {
  assertClose,
  bm25Scores,
  ingestPdf,
  ingestScoped,
  once,
  rankChunks,
  setupSearch,
  whileSyncBusy,
  withSearchHook,
} from "./search-helpers.ts";
import { throwsStoreError, wholeText } from "./store-helpers.ts";

/** Search in user scope/open view; extra overrides or adds arguments. */
function userQuery(queries: string[], extra: Partial<SearchQuery> = {}): SearchQuery {
  return { scopes: ["user"], maxTier: "open", queries, ...extra };
}

test("a question about 那半行 retrieves 半行 rather than a document containing only the question fillers", (t) => {
  const { store, dir } = setupSearch(t);
  ingestScoped(store, dir, "tail", "没有换行的半行暂时不读。\n");
  ingestScoped(store, dir, "fillers", "怎么 一个 多少 正在\n");
  const { hits } = store.search(userQuery(["那半行 怎么"]));
  assert.deepEqual(
    hits.map(({ text }) => text.trim()),
    ["没有换行的半行暂时不读。"],
  );
});

/** (scope, label) comparison, the order in which one sync indexes documents; every field here is ASCII. */
function byScopeAndLabel(a: { scope: string; source: string }, b: { scope: string; source: string }): number {
  if (a.scope !== b.scope) return a.scope < b.scope ? -1 : 1;
  return a.source < b.source ? -1 : a.source > b.source ? 1 : 0;
}

/** Removes score from a hit; assertClose checks scores separately with floating-point tolerance. */
function withoutScore(hit: SearchHit): Omit<SearchHit, "score"> {
  const { score: _score, ...rest } = hit;
  return rest;
}

/** Independently reads this document's indexed version and two hashes; undefined if absent. */
function indexedRow(
  home: string,
  docId: string,
): { version: string; text_hash: string; outline_hash: string } | undefined {
  const row = readIndex(home).docs.find((d) => d.doc_id === docId);
  if (row === undefined) return undefined;
  return { version: String(row.version), text_hash: String(row.text_hash), outline_hash: String(row.outline_hash) };
}

// ---------------------------------------------------------------------------
// 1. Scopes and tiers
// ---------------------------------------------------------------------------

// Create nine documents across two projects plus user and three tiers, with unique body/title words
// and a shared commonword. Check all seven nonempty scope subsets at all three maxTier values.
// Only eligible documents may appear; excluded IDs, versions, sources, and unique words must not leak in any field.
// Also check every rank/score: unauthorized SQL candidates would consume ranks even if state revalidation hid them.
// Equal two-word bodies and one-word headings give equal BM25 for commonword, verified independently.
// One initial sync inserts in (scope, label, docId) order, so tied BM25 scores rank by label, not by the random ids
// of user documents, and each eligible document's single-query RRF is 1/(60+i+1).
test("search returns nothing outside the caller's scopes and tier", (t) => {
  const { dir, home, store } = setupSearch(t);
  const scopes = ["user", `project:${newProjectId()}`, `project:${newProjectId()}`];
  const docs = scopes.flatMap((scope, i) =>
    TIERS.map((tier, j) => {
      const name = `doc-${i}-${j}`;
      const body = `bodyword${i}${j}`;
      const title = `titleword${i}${j}`;
      const text = `commonword ${body}\n`;
      const ingested = ingestScoped(store, dir, name, text, { scope, tier, title });
      return {
        docId: ingested.docId,
        version: ingested.version,
        scope,
        tier,
        body,
        title,
        text,
        source: `notes/${name}.md`,
      };
    }),
  );

  let combinations = 0;
  for (let mask = 1; mask < 1 << scopes.length; mask++) {
    const selected = scopes.filter((_, i) => (mask & (1 << i)) !== 0);
    for (const maxTier of TIERS) {
      combinations++;
      const label = `scopes ${selected.join(" ")} at ${maxTier}`;
      const visible = docs
        .filter((d) => selected.includes(d.scope) && tierAtMost(d.tier, maxTier))
        .sort(byScopeAndLabel);
      const query: SearchQuery = { scopes: selected, maxTier, queries: ["commonword"], limit: 50 };
      const result = store.search(query);
      if (combinations === 1) {
        const scores = bm25Scores(home, "commonword");
        assert.equal(scores.length, docs.length);
        assert.ok(
          scores.every((s) => s === scores[0]),
          "premise: commonword scores the same in all nine chunks",
        );
      }
      assert.deepEqual(
        result.hits.map(withoutScore),
        visible.map((d) => ({
          docId: d.docId,
          version: d.version,
          scope: d.scope,
          tier: d.tier,
          docKind: "note",
          title: d.title,
          source: d.source,
          ordinal: 0,
          section: -1,
          start: 0,
          end: utf8(d.text).byteLength,
          headings: [],
          text: d.text,
          matchedQueries: [0],
        })),
        label,
      );
      result.hits.forEach((hit, i) => {
        assertClose(hit.score, 1 / (60 + i + 1), `${label}: rank ${i + 1}`);
      });
      assert.equal(result.stale, false, label);
      assert.equal(result.dropped, 0, label);

      const serialized = JSON.stringify(result);
      for (const d of docs) {
        const seen = visible.includes(d);
        for (const word of [d.body, d.title]) {
          const found = store.search({ ...query, queries: [word] });
          assert.deepEqual(
            found.hits.map((h) => h.docId),
            seen ? [d.docId] : [],
            `${label}: ${word}`,
          );
        }
        if (seen) continue;
        for (const field of [d.docId, d.version, d.body, d.title, d.source]) {
          assert.equal(serialized.includes(field), false, `${label}: ${field} of a hidden document leaked`);
        }
      }
    }
  }
  assert.equal(combinations, 21);
});

// ---------------------------------------------------------------------------
// 2. Fusion
// ---------------------------------------------------------------------------

// RRF sums 1/(60+rank), ranks starting at 1, skipping absent/null queries; ties sort by scope/docId/ordinal.
// Independent rank tables give apple:[a,b], banana:[c,b], cherry:[d]; punctuation contributes no query.
// Thus b scores 1/31 while a,c,d tie at 1/61 and sort by docId.
// Three paired cases swap ranks 1/2 across queries, forcing equal scores but deliberately opposing
// chunk-ID and first-seen ordering: ordinal 0 wins within a document, agent scope wins over user,
// and smaller docId wins despite later insertion. rankChunks verifies each setup; also check limit/null queries.
// Equal rank multisets must produce bit-identical scores even across different query positions;
// sorted-rank summation implements mathematical ties independently of floating-point association.
test("sub-queries are fused by reciprocal rank", (t) => {
  const { dir, home, store } = setupSearch(t);
  const a = ingestScoped(store, dir, "a", "apple apple apple apple\n").docId;
  const b = ingestScoped(store, dir, "b", "apple apple banana banana\n").docId;
  const c = ingestScoped(store, dir, "c", "banana banana banana banana\n").docId;
  const d = ingestScoped(store, dir, "d", "cherry cherry cherry cherry\n").docId;
  store.syncIndex();
  const chunk = (docId: string, ordinal = 0) => ({ docId, ordinal });
  assert.deepEqual(rankChunks(home, "apple"), [chunk(a), chunk(b)]);
  assert.deepEqual(rankChunks(home, "banana"), [chunk(c), chunk(b)]);
  assert.deepEqual(rankChunks(home, "cherry"), [chunk(d)]);

  const queries = ["apple", "!!!", "banana", "cherry"];
  const tied = [a, c, d].sort();
  const result = store.search(userQuery(queries));
  assert.deepEqual(
    result.hits.map((h) => h.docId),
    [b, ...tied],
  );
  assertClose(result.hits[0]?.score, 1 / 62 + 1 / 62, "b");
  for (const hit of result.hits.slice(1)) assertClose(hit.score, 1 / 61, hit.docId);
  assert.equal(result.stale, false);
  assert.equal(result.dropped, 0);
  // Limit applies after fusion.
  assert.deepEqual(
    store.search(userQuery(queries, { limit: 2 })).hits.map((h) => h.docId),
    [b, tied[0]],
  );
  assert.deepEqual(
    store.search(userQuery(queries, { limit: 1 })).hits.map((h) => h.docId),
    [b],
  );
  // All-null queries produce no candidates.
  assert.deepEqual(store.search(userQuery(["!!!", "", " \n\t", "\u0000", "——"])), {
    hits: [],
    stale: false,
    dropped: 0,
  });

  // Each paragraph has 280 words with opposite plum/quince frequencies; together they exceed 2000 bytes and split into two chunks, testing ordinal ties.
  const paragraph = (major: string, minor: string) =>
    Array.from({ length: 70 }, () => `${major} ${major} ${major} ${minor}`).join(" ");
  const two = ingestScoped(
    store,
    dir,
    "two",
    `${paragraph("plum", "quince")}\n\n${paragraph("quince", "plum")}\n`,
  ).docId;
  store.syncIndex();
  assert.deepEqual(rankChunks(home, "quince"), [chunk(two, 1), chunk(two, 0)]);
  assert.deepEqual(rankChunks(home, "plum"), [chunk(two, 0), chunk(two, 1)]);
  const byOrdinal = store.search(userQuery(["quince", "plum"]));
  assert.deepEqual(
    byOrdinal.hits.map((h) => [h.docId, h.ordinal]),
    [
      [two, 0],
      [two, 1],
    ],
  );
  for (const hit of byOrdinal.hits) assertClose(hit.score, 1 / 61 + 1 / 62, `ordinal ${hit.ordinal}`);

  // Insert/sync user y before agent x so y has the smaller chunk_id, opposing scope order.
  const y = ingestScoped(store, dir, "y", "grape grape grape fig\n").docId;
  store.syncIndex();
  const x = ingestScoped(store, dir, "x", "fig fig fig grape\n", { scope: "agent:rrf" }).docId;
  store.syncIndex();
  assert.deepEqual(rankChunks(home, "grape"), [chunk(y), chunk(x)]);
  assert.deepEqual(rankChunks(home, "fig"), [chunk(x), chunk(y)]);
  const byScope = store.search({ scopes: ["user", "agent:rrf"], maxTier: "open", queries: ["grape", "fig"] });
  assert.deepEqual(
    byScope.hits.map((h) => [h.scope, h.docId]),
    [
      ["agent:rrf", x],
      ["user", y],
    ],
  );
  for (const hit of byScope.hits) assertClose(hit.score, 1 / 61 + 1 / 62, hit.scope);

  // A project document's first id hashes its path, so these ids are known before ingest; ingest/sync the larger ID
  // first, opposing docId order.
  const hashed = `project:${newProjectId()}`;
  const [low, high] = ["kl-1", "kl-2"]
    .map((name) => ({ name, docId: makeDocId(hashed, "open", `notes/${name}.md`) }))
    .sort((p, q) => (p.docId < q.docId ? -1 : 1));
  assert.ok(low !== undefined && high !== undefined);
  assert.equal(ingestScoped(store, dir, high.name, "kiwi kiwi kiwi lime\n", { scope: hashed }).docId, high.docId);
  store.syncIndex();
  assert.equal(ingestScoped(store, dir, low.name, "lime lime lime kiwi\n", { scope: hashed }).docId, low.docId);
  store.syncIndex();
  const chunkIds = readIndex(home).chunks;
  const chunkIdOf = (docId: string) => Number(chunkIds.find((row) => row.doc_id === docId)?.chunk_id);
  assert.ok(chunkIdOf(high.docId) < chunkIdOf(low.docId), "premise: the larger doc_id has the smaller chunk_id");
  assert.deepEqual(rankChunks(home, "kiwi"), [chunk(high.docId), chunk(low.docId)]);
  assert.deepEqual(rankChunks(home, "lime"), [chunk(low.docId), chunk(high.docId)]);
  const byDoc = store.search(userQuery(["kiwi", "lime"], { scopes: [hashed] }));
  assert.deepEqual(
    byDoc.hits.map((h) => h.docId),
    [low.docId, high.docId],
  );
  for (const hit of byDoc.hits) assertClose(hit.score, 1 / 61 + 1 / 62, hit.docId);

  // p ranks 1,1,2,absent and q absent,2,1,1. Query-order sums differ in the final bit; require equal scores and smaller-ID p first instead of q.
  assert.notEqual(1 / 61 + 1 / 61 + 1 / 62, 1 / 62 + 1 / 61 + 1 / 61, "premise: the order of the sum matters");
  const [p, q] = ["pq-1", "pq-2"]
    .map((name) => ({ name, docId: makeDocId(hashed, "open", `notes/${name}.md`) }))
    .sort((m, n) => (m.docId < n.docId ? -1 : 1));
  assert.ok(p !== undefined && q !== undefined);
  ingestScoped(store, dir, p.name, "mango papaya papaya papaya guava\n", { scope: hashed });
  ingestScoped(store, dir, q.name, "papaya guava guava guava melon\n", { scope: hashed });
  store.syncIndex();
  assert.deepEqual(rankChunks(home, "mango"), [chunk(p.docId)]);
  assert.deepEqual(rankChunks(home, "papaya"), [chunk(p.docId), chunk(q.docId)]);
  assert.deepEqual(rankChunks(home, "guava"), [chunk(q.docId), chunk(p.docId)]);
  assert.deepEqual(rankChunks(home, "melon"), [chunk(q.docId)]);
  const exact = store.search(userQuery(["mango", "papaya", "guava", "melon"], { scopes: [hashed] })).hits;
  assert.deepEqual(
    exact.map((h) => h.docId),
    [p.docId, q.docId],
  );
  assert.equal(exact[0]?.score, exact[1]?.score, "equal rank multisets give bit-identical scores");
  assertClose(exact[0]?.score, 1 / 61 + 1 / 61 + 1 / 62, "p and q");
});

// ---------------------------------------------------------------------------
// 3. Old chunks in stale indexes
// ---------------------------------------------------------------------------

// Revalidate stale indexed chunks against state after delete, purge, or version change.
// Either mutate after index read (independently verifying old indexed versions), or mutate first and force sync Busy,
// verifying index rows stay unchanged. An unchanged matching control proves only stale documents are excluded.
// A same-blob version-number change isolates current_version checking from hash checking.
// Excluded chunks do not count as unreadable/dropped; done is older than revalidation state, so stale=true.
test("a stale index never returns a deleted or replaced version", (t) => {
  const { dir, home, store } = setupSearch(t);
  let round = 0;
  for (const when of ["after the index was read", "while the sync is busy"] as const) {
    for (const action of ["delete", "replace"] as const) {
      round++;
      const label = `${action} ${when}`;
      const word = `staleword${round}`;
      const target = ingestScoped(store, dir, `target-${round}`, `# Old\n\n${word} target\n`);
      const control = ingestScoped(store, dir, `control-${round}`, `# Kept\n\n${word} control\n`).docId;
      store.syncIndex();
      assert.deepEqual(
        store
          .search(userQuery([word]))
          .hits.map((h) => h.docId)
          .sort(),
        [target.docId, control].sort(),
        `${label}: both are found before the change`,
      );
      const change = () => {
        assert.equal(
          indexedRow(home, target.docId)?.version,
          target.version,
          `${label}: the index holds the old version`,
        );
        if (action === "delete") {
          store.append(libraryInput(target.docId, "doc.delete", {}));
        } else {
          assert.equal(ingestScoped(store, dir, `target-${round}`, "# New\n\nfreshword\n").status, "updated");
        }
      };
      let result: ReturnType<typeof store.search>;
      if (when === "after the index was read") {
        result = withSearchHook(t, "afterIndexRead", once(change), () => store.search(userQuery([word])));
      } else {
        change();
        result = whileSyncBusy(t, () => store.search(userQuery([word])));
        assert.equal(indexedRow(home, target.docId)?.version, target.version, `${label}: the sync did not run`);
      }
      assert.deepEqual(
        result.hits.map((h) => h.docId),
        [control],
        label,
      );
      assert.equal(result.dropped, 0, `${label}: a chunk the state rejects is not a dropped chunk`);
      assert.equal(result.stale, true, label);
    }
  }

  // Received doc.version may reuse blob hashes under another version number. With sync Busy, hashes still match but current_version differs: exclude the old indexed version; after catch-up return the new version.
  const renamed = putDoc(store, "renamed", "open", "Renamed");
  const keep = ingestScoped(store, dir, "renamed-control", "renameword control\n").docId;
  const v1 = craftVersion(store, renamed, "renameword body\n");
  store.syncIndex();
  const v2 = craftVersion(store, renamed, "renameword body\n", {
    version: v1.version === "f".repeat(64) ? "e".repeat(64) : "f".repeat(64),
  });
  assert.notEqual(v2.version, v1.version);
  assert.deepEqual([v2.textHash, v2.outlineHash], [v1.textHash, v1.outlineHash], "premise: the same blobs");
  const renamedResult = whileSyncBusy(t, () => store.search(userQuery(["renameword"])));
  assert.equal(indexedRow(home, renamed)?.version, v1.version, "premise: the index still names the old version");
  assert.deepEqual(
    renamedResult.hits.map((h) => h.docId),
    [keep],
    "a version number that is no longer current is not returned",
  );
  assert.equal(renamedResult.dropped, 0);
  assert.equal(renamedResult.stale, true);
  assert.deepEqual(
    store
      .search(userQuery(["renameword"]))
      .hits.filter((h) => h.docId === renamed)
      .map((h) => h.version),
    [v2.version],
  );
});

// ---------------------------------------------------------------------------
// 4. Stale searches when catch-up cannot finish
// ---------------------------------------------------------------------------

// A real index write lock makes sync wait 5000 ms then report Busy. Search uses the unchanged readable WAL index,
// returns only old documents with stale=true, then catches up and clears stale after lock release.
// Corrupt and ordinary sync errors propagate rather than becoming empty results.
// Busy during state revalidation also propagates; these two real lock timeouts take about ten seconds.
test("search reports stale when it could not catch up", (t) => {
  const { dir, home, store } = setupSearch(t);
  const old = ingestScoped(store, dir, "old", "lockword old\n").docId;
  store.syncIndex();
  const fresh = ingestScoped(store, dir, "fresh", "lockword fresh\n").docId;
  const query = userQuery(["lockword"]);

  const indexLock = new DatabaseSync(indexPath(home), { timeout: 0 });
  let blocked: ReturnType<typeof store.search>;
  try {
    indexLock.exec("BEGIN IMMEDIATE");
    blocked = store.search(query);
  } finally {
    if (indexLock.isTransaction) indexLock.exec("ROLLBACK");
    indexLock.close();
  }
  assert.deepEqual(
    blocked.hits.map((h) => h.docId),
    [old],
  );
  assert.equal(blocked.stale, true);
  assert.equal(blocked.dropped, 0);
  assert.deepEqual(
    readIndex(home).docs.map((row) => row.doc_id),
    [old],
    "the blocked sync changed nothing",
  );

  const caught = store.search(query);
  assert.deepEqual(caught.hits.map((h) => h.docId).sort(), [old, fresh].sort());
  assert.equal(caught.stale, false);

  for (const failure of [
    new StoreError("Corrupt", "simulated: index.db is damaged", { details: { file: "index.db" } }),
    new Error("simulated: an unexpected failure"),
  ]) {
    const previous = observersFor(t).index.afterStateRead;
    observersFor(t).index.afterStateRead = () => {
      throw failure;
    };
    try {
      assert.throws(
        () => store.search(query),
        (error) => error === failure,
      );
    } finally {
      observersFor(t).index.afterStateRead = previous;
    }
  }

  let stateLock: DatabaseSync | undefined;
  try {
    const lockState = once(() => {
      stateLock = new DatabaseSync(join(home, "derived", "state.db"), { timeout: 0 });
      stateLock.exec("BEGIN IMMEDIATE");
    });
    withSearchHook(t, "afterIndexRead", lockState, () => throwsStoreError(() => store.search(query), "Busy"));
  } finally {
    if (stateLock?.isTransaction) stateLock.exec("ROLLBACK");
    stateLock?.close();
  }
  assert.equal(store.search(query).hits.length, 2, "the next search works again");
});

// syncIndex: false searches the index as it stands: the document ingested after the last sync is missing, stale says
// so, and the index is unchanged; the default catches up as before.
test("search with syncIndex false reads the index as it stands", (t) => {
  const { dir, home, store } = setupSearch(t);
  const old = ingestScoped(store, dir, "old", "standword old\n").docId;
  store.syncIndex();
  const fresh = ingestScoped(store, dir, "fresh", "standword fresh\n").docId;
  const query = userQuery(["standword"]);
  const before = readIndex(home);
  const standing = store.search({ ...query, syncIndex: false });
  assert.deepEqual(
    standing.hits.map((h) => h.docId),
    [old],
  );
  assert.equal(standing.stale, true);
  assert.deepEqual(readIndex(home), before, "the index is as it was");
  assert.deepEqual(
    store
      .search({ ...query, syncIndex: true })
      .hits.map((h) => h.docId)
      .sort(),
    [old, fresh].sort(),
  );
  assert.equal(store.search({ ...query, syncIndex: false }).stale, false, "a caught-up index is not stale");
});

// ---------------------------------------------------------------------------
// 5. Arguments
// ---------------------------------------------------------------------------

// Check every invalid rule and unknown fields, especially project/scope/tier overrides, before any I/O.
// Validate all queries' Unicode/length before creating index.db or invoking projection.
// A final valid case uses every upper bound.
test("search refuses malformed input and unknown fields", (t) => {
  const { home, store } = setupSearch(t);
  const valid = { scopes: ["user"], maxTier: "open", queries: ["word"] };
  const eightScopes = Array.from({ length: 8 }, (_, i) => `agent:a${i}`);
  const invalid: unknown[] = [
    null,
    undefined,
    [],
    "word",
    1,
    {},
    // scopes
    { ...valid, scopes: undefined },
    { ...valid, scopes: "user" },
    { ...valid, scopes: [] },
    { ...valid, scopes: [...eightScopes, "agent:a8"] },
    { ...valid, scopes: ["user", "user"] },
    { ...valid, scopes: ["project:no"] },
    { ...valid, scopes: ["agent:A"] },
    { ...valid, scopes: [null] },
    // maxTier
    { ...valid, maxTier: undefined },
    { ...valid, maxTier: "secret" },
    { ...valid, maxTier: 0 },
    // Validate every query, not only the first.
    { ...valid, queries: undefined },
    { ...valid, queries: "word" },
    { ...valid, queries: [] },
    { ...valid, queries: Array.from({ length: 9 }, () => "word") },
    { ...valid, queries: ["word", null] },
    { ...valid, queries: ["word", 7] },
    { ...valid, queries: ["word", "\ud800"] },
    { ...valid, queries: ["word", "a\udfffb"] },
    { ...valid, queries: ["word", "a".repeat(1025)] },
    { ...valid, queries: ["word", "字".repeat(342)] },
    { ...valid, queries: ["word", "😀".repeat(257)] },
    // limit
    ...[null, 0, 51, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "8"].map((limit) => ({ ...valid, limit })),
    // docKinds
    ...[null, "note", [], ["note", "note"], ["book"], ["note", "paper", "web", "skill", "note"]].map((docKinds) => ({
      ...valid,
      docKinds,
    })),
    // folder: a value that names no folder, or no string.
    ...[null, 1, ["notes"], "", "~", "~/", "/", "//"].map((folder) => ({ ...valid, folder })),
    // syncIndex
    ...[null, 0, "false"].map((syncIndex) => ({ ...valid, syncIndex })),
    // Unknown fields.
    ...["project", "scope", "tier", "query", "maxtier", "extra"].map((field) => ({ ...valid, [field]: "x" })),
  ];
  const previous = observersFor(t).projection.onProjected;
  let projections = 0;
  observersFor(t).projection.onProjected = () => {
    projections++;
  };
  t.after(() => {
    observersFor(t).projection.onProjected = previous;
  });
  for (const [i, query] of invalid.entries()) {
    let refused: unknown = null;
    try {
      store.search(query as SearchQuery);
    } catch (error) {
      refused = error;
    }
    assert.ok(
      refused instanceof StoreError && refused.code === "InvalidArgument",
      `case ${i} is refused with InvalidArgument`,
    );
    assert.equal(existsSync(indexPath(home)), false, `case ${i} created index.db`);
    assert.equal(projections, 0, `case ${i} read the state`);
  }
  // Accept eight scopes/queries, exact 1024-byte queries in three forms, null buildMatch cases, limit 50, and four kinds.
  const boundary = store.search({
    scopes: eightScopes,
    maxTier: "sensitive",
    queries: ["a".repeat(1024), "😀".repeat(256), `${"字".repeat(341)}a`, "\u0000", "", " ", "!", "?"],
    limit: 50,
    docKinds: ["note", "paper", "web", "skill"],
    folder: "~/a/b/",
  });
  assert.deepEqual(boundary, { hits: [], stale: false, dropped: 0 });
  assert.ok(projections > 0, "a valid search reads the state");
  assert.equal(existsSync(indexPath(home)), true);
});

// ---------------------------------------------------------------------------
// 6. Filter kinds and folders before the top-50 cap
// ---------------------------------------------------------------------------

// Fifty matching notes outrank one matching paper; unique final words prevent byte-identical deduplication.
// Independently verify all unfiltered top 50 are notes. Filtering for paper must return it as rank 1 with RRF 1/61.
// Filtering after the candidate cap would permanently hide that rank-51 paper.
// Fifty-five notes repeat one word and fifty-five the other, so each fills the first fifty places of its subquery; the
// note that holds both words once is 56th for each. Read fifty deep it is no candidate; read deep it is found by
// both subqueries and leads the fused list (2/116 against 1/61).
test("a deep search finds a passage that ranks past fifty for each of two subqueries", (t) => {
  const { dir, store } = setupSearch(t);
  for (let i = 0; i < 55; i++) {
    ingestScoped(store, dir, `deepone-${i}`, `deepone deepone deepone unique${i}\n`);
    ingestScoped(store, dir, `deeptwo-${i}`, `deeptwo deeptwo deeptwo unique${i}\n`);
  }
  const both = ingestScoped(store, dir, "both", "deepone deeptwo filler filler filler filler filler filler\n").docId;
  store.syncIndex();
  const queries = ["deepone", "deeptwo"];
  const shallow = store.search(userQuery(queries, { limit: 50 }));
  assert.equal(shallow.hits.length, 50);
  assert.ok(
    shallow.hits.every((hit) => hit.docId !== both),
    "premise: past fifty for each subquery, so no candidate",
  );
  const deep = store.search(userQuery(queries, { limit: 50, deep: true }));
  assert.equal(deep.hits[0]?.docId, both);
  throwsStoreError(() => store.search(userQuery(queries, { deep: "yes" as unknown as boolean })), "InvalidArgument");
});

test("a kind filter finds a document ranked below fifty others of another kind", (t) => {
  const { dir, home, store } = setupSearch(t);
  const notes = new Set<string>();
  for (let i = 0; i < 50; i++) {
    notes.add(
      ingestScoped(store, dir, `note-${i}`, `kindword kindword kindword unique${i}\n`, { docKind: "note" }).docId,
    );
  }
  const paper = ingestScoped(store, dir, "paper", "kindword filler filler filler filler\n", { docKind: "paper" }).docId;
  store.syncIndex();
  const ranked = rankChunks(home, "kindword");
  assert.equal(ranked.length, 50);
  assert.ok(
    ranked.every((r) => notes.has(r.docId)),
    "premise: the first fifty are all notes",
  );
  const unfiltered = store.search(userQuery(["kindword"], { limit: 50 }));
  assert.equal(unfiltered.hits.length, 50);
  assert.ok(unfiltered.hits.every((h) => h.docKind === "note"));

  const filtered = store.search(userQuery(["kindword"], { docKinds: ["paper"] }));
  assert.deepEqual(
    filtered.hits.map((h) => [h.docId, h.docKind]),
    [[paper, "paper"]],
  );
  assertClose(filtered.hits[0]?.score, 1 / 61, "the paper is first in its filtered list");
  assert.equal(filtered.stale, false);
  assert.equal(filtered.dropped, 0);
});

// Fifty matching notes under notes/ outrank four matching documents in folders: a paper in one/two/, a note directly
// in one/, a note in one-more/ and a paper in onex/; those two names begin with one's letters and sort just before
// and after one/ in byte order. Independently verify the unfiltered top 50 all lie under notes/. folder takes the
// forms and rules of the catalog's: whole path components at any depth, with or without ~/ and trailing slashes; a
// name's first letters, another case, a file name or a folder that holds nothing match nothing, without error.
// Filtering after the candidate cap would hide every document in a folder; filtering by the start of the name alone
// would mix in one-more/ and onex/. The same holds in document mode, and folder combines with kind.
test("a folder filter finds documents ranked below fifty others outside the folder", (t) => {
  const { dir, home, store } = setupSearch(t);
  const outside = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const text = `folderword folderword folderword unique${i}\n`;
    outside.add(ingestScoped(store, dir, `note-${i}`, text, { docKind: "note" }).docId);
  }
  const filler = (i: number) => `folderword filler filler filler filler extra${i}\n`;
  const deep = ingestScoped(store, dir, "deep", filler(0), { folder: "one/two", docKind: "paper" }).docId;
  const top = ingestScoped(store, dir, "top", filler(1), { folder: "one", docKind: "note" }).docId;
  const before = ingestScoped(store, dir, "before", filler(2), { folder: "one-more", docKind: "note" }).docId;
  const after = ingestScoped(store, dir, "after", filler(3), { folder: "onex", docKind: "paper" }).docId;
  store.syncIndex();
  const ranked = rankChunks(home, "folderword");
  assert.equal(ranked.length, 50);
  assert.ok(
    ranked.every((r) => outside.has(r.docId)),
    "premise: the first fifty all lie under notes/",
  );
  const unfiltered = store.search(userQuery(["folderword"], { limit: 50 }));
  assert.ok(unfiltered.hits.every((h) => h.source.startsWith("notes/")));

  const docsOf = (extra: Partial<SearchQuery>) => {
    const found = store.search(userQuery(["folderword"], extra));
    assert.equal(found.stale, false);
    assert.equal(found.dropped, 0);
    return found.hits.map((h) => h.docId).sort();
  };
  for (const folder of ["one", "~/one", "one/", "~/one//"]) assert.deepEqual(docsOf({ folder }), [deep, top].sort());
  const first = store.search(userQuery(["folderword"], { folder: "one" })).hits[0];
  assertClose(first?.score, 1 / 61, "the folder's best document is first in its filtered list");
  assert.deepEqual(docsOf({ folder: "one/two" }), [deep]);
  assert.deepEqual(docsOf({ folder: "one-more" }), [before]);
  assert.deepEqual(docsOf({ folder: "onex" }), [after]);
  assert.equal(docsOf({ folder: "notes" }).length, 8, "the default limit, all from notes/");
  for (const folder of ["on", "ONE", "one/two/deep.md", "nowhere", "one/two/three"])
    assert.deepEqual(docsOf({ folder }), [], folder);

  // With kind, both filters hold.
  assert.deepEqual(docsOf({ folder: "one", docKinds: ["paper"] }), [deep]);
  assert.deepEqual(docsOf({ folder: "one", docKinds: ["note"] }), [top]);
  assert.deepEqual(docsOf({ folder: "one", docKinds: ["web"] }), []);
  assert.deepEqual(docsOf({ docKinds: ["paper"] }), [deep, after].sort());

  // Document mode takes its candidates through the same filter.
  const documents = (extra: Partial<SearchQuery>) =>
    store
      .search(userQuery(["folderword"], { group: "document", ...extra }))
      .hits.map((h) => h.docId)
      .sort();
  assert.ok(documents({}).every((doc) => outside.has(doc)));
  assert.deepEqual(documents({ folder: "~/one" }), [deep, top].sort());
  assert.deepEqual(documents({ folder: "one", docKinds: ["paper"] }), [deep]);
  assert.deepEqual(documents({ folder: "on" }), []);
});

// Document mode's title lookup reads stored titles from the state, apart from the index, and keeps at most 400 rows
// ordered by scope. The folder applies inside it: an exact-title document outside the folder, which is no full-text
// candidate, comes as a title match without the folder and not with it. And it applies before that limit: once 401
// documents titled as the query sort first (an earlier scope; they have no version, so they never become results
// themselves), the original in the folder is still found. The original is no full-text candidate either: 55 citations
// in its folder outrank it.
test("a folder filter applies to the title lookup of document mode before its limit", (t) => {
  const { dir, store } = setupSearch(t);
  const title = "Orchard Handbook of Grafting";
  const wanted = ingestScoped(store, dir, "original", "A short original study.\n", {
    title,
    folder: "shelf/books",
    docKind: "paper",
  }).docId;
  for (let i = 0; i < 55; i++) {
    const text = `Survey\n${`${title}. `.repeat(12)} marker${i}\n`;
    ingestScoped(store, dir, `citation${i}`, text, { folder: "shelf/books", docKind: "note" });
  }
  const elsewhere = ingestScoped(store, dir, "copy", "Another study.\n", {
    title,
    folder: "elsewhere",
    docKind: "paper",
  }).docId;
  const query = { scopes: ["agent:aside", "user"], maxTier: "open", queries: [title] } as const;
  const candidates = store.search({ ...query, limit: 50 }).hits;
  assert.ok(
    candidates.every((hit) => hit.docId !== wanted && hit.docId !== elsewhere),
    "premise: neither exact-title document is a full-text candidate",
  );
  const titled = (extra: Partial<SearchQuery>) =>
    store
      .search({ ...query, group: "document", ...extra })
      .hits.filter((hit) => hit.titleMatch)
      .map((hit) => hit.docId)
      .sort();
  assert.deepEqual(titled({}), [wanted, elsewhere].sort());
  assert.deepEqual(titled({ folder: "shelf" }), [wanted]);
  assert.deepEqual(titled({ folder: "elsewhere" }), [elsewhere]);
  assert.deepEqual(titled({ folder: "shelf", docKinds: ["note"] }), []);
  assert.deepEqual(store.search({ ...query, group: "document", folder: "shelf/book" }).hits, []);

  for (let i = 0; i < 401; i++) {
    const put = libraryInput(newDocId("open"), "doc.put", { docKind: "paper", title });
    store.append({ ...put, scope: "agent:aside" });
  }
  assert.deepEqual(titled({}), [], "premise: the 401 earlier rows fill the lookup's limit");
  const found = store.search({ ...query, group: "document", folder: "~/shelf/books" }).hits;
  assert.equal(found[0]?.docId, wanted);
  assert.equal(found[0]?.titleMatch, true);
  assert.ok(found.every((hit) => hit.source.startsWith("shelf/books/")));
});

// ---------------------------------------------------------------------------
// 7. Read blobs pinned during revalidation
// ---------------------------------------------------------------------------

// Ingest after state read to prove response text/title/kind remain pinned to revalidated version/hashes.
// Metadata comes from state, not index; state kind filtering must reject paper-indexed documents now marked note.
// Missing/corrupt text or outline blobs count dropped chunks, not documents. Unreadable candidates consume limit
// without backfill: limit 2 can return nothing/dropped=2, while limit 3 retains the control.
// Read each blob at most once per search, including failures; unchanged files use the process cache next time,
// but subsequent deletion/rewrite must invalidate that cache.
test("many tiny search blobs evict old cache entries, not recent ones", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "old", "# Old\n\noldneedle\n");
  const old = userQuery(["oldneedle"]);
  const recent = userQuery(["tinyneedle129"]);
  const countReads = (query: SearchQuery) => {
    let reads = 0;
    const result = withSearchHook(
      t,
      "onBlobRead",
      () => reads++,
      () => store.search(query),
    );
    assert.equal(result.hits.length, 1);
    return reads;
  };
  assert.ok(countReads(old) > 0);
  assert.equal(countReads(old), 0);
  for (let i = 0; i < 130; i++) {
    ingestScoped(store, dir, `tiny${i}`, `# Heading ${i}\n\ntinyneedle${i}\n`);
  }
  for (let i = 0; i < 130; i++) assert.ok(countReads(userQuery([`tinyneedle${i}`])) > 0);
  assert.equal(countReads(recent), 0);
  assert.ok(countReads(old) > 0, "more than the entry cap fits in the byte budget");
});

test("a hit is read from the blobs of the snapshot it was checked against", (t) => {
  const { dir, home, store } = setupSearch(t);

  // Ingest after revalidation; return the version pinned at revalidation.
  const pinnedText = "# Original\n\npinword original\n";
  const pinned = ingestScoped(store, dir, "pinned", pinnedText);
  store.syncIndex();
  const replace = once(() => {
    const next = ingestScoped(store, dir, "pinned", "# Changed\n\nsomething else entirely here\n", {
      title: "Changed",
      docKind: "paper",
    });
    assert.notEqual(next.version, pinned.version);
  });
  const pinnedHits = withSearchHook(t, "afterStateRead", replace, () => store.search(userQuery(["pinword"]))).hits;
  assert.deepEqual(
    pinnedHits.map((h) => [h.docId, h.version, h.title, h.docKind, h.text, h.headings]),
    [[pinned.docId, pinned.version, "Original", "note", pinnedText, ["Original"]]],
  );

  // Read title, label (source) and docKind from state and apply state kind filtering: a doc.put and a move to
  // ~/changed/source recorded after the sync.
  const meta = ingestScoped(store, dir, "meta", "metaword body\n", { title: "Before", docKind: "paper" }).docId;
  store.syncIndex();
  const [was] = store.state.document({ scope: "user", docId: meta, maxTier: "open" })?.locations ?? [];
  assert.ok(was !== undefined);
  const location = { device: was.device, path: was.path };
  store.append(libraryInput(meta, "doc.put", { docKind: "note", title: "After" }));
  store.append(libraryInput(meta, "doc.unlocate", { location, closes: [was.sinceSeq] }));
  const moved = { location: { ...location, path: "~/changed/source" }, volume: was.volume };
  store.append(libraryInput(meta, "doc.locate", moved));
  const fromState = whileSyncBusy(t, () => store.search(userQuery(["metaword"])));
  assert.deepEqual(
    fromState.hits.map((h) => [h.docId, h.title, h.source, h.docKind]),
    [[meta, "After", "changed/source", "note"]],
  );
  const metaRow = readIndex(home).docs.find((row) => row.doc_id === meta);
  assert.deepEqual([metaRow?.title, metaRow?.doc_kind], ["Before", "paper"], "premise: the index still says paper");
  assert.deepEqual(whileSyncBusy(t, () => store.search(userQuery(["metaword"], { docKinds: ["paper"] }))).hits, []);
  // The same for folders: the index still has the old label under notes/, the state the new one.
  assert.equal(metaRow?.source, "notes/meta.md", "premise: the index still has the old label");
  assert.deepEqual(whileSyncBusy(t, () => store.search(userQuery(["metaword"], { folder: "notes" }))).hits, []);

  // Unreadable chunks.
  const damages = [
    ["text", "removed"],
    ["text", "corrupted"],
    ["outline", "removed"],
    ["outline", "corrupted"],
  ] as const;
  for (const [i, [blob, damage]] of damages.entries()) {
    const label = `${blob} blob ${damage}`;
    const word = `dropword${i}`;
    const doc = ingestScoped(
      store,
      dir,
      `drop-${i}`,
      `# A${i}\n\n${word} ${word} ${word}\n\n# B${i}\n\n${word} ${word} ${word}\n`,
      {
        title: "Drop",
      },
    ).docId;
    const control = ingestScoped(store, dir, `drop-${i}-control`, `${word} control\n`, { title: "Control" }).docId;
    store.syncIndex();
    assert.deepEqual(rankChunks(home, word), [
      { docId: doc, ordinal: 0 },
      { docId: doc, ordinal: 1 },
      { docId: control, ordinal: 0 },
    ]);
    const row = indexedRow(home, doc);
    assert.ok(row !== undefined);
    const hash = blob === "text" ? row.text_hash : row.outline_hash;

    // Initially all three chunks are readable; read each of the two documents' two blobs once.
    const reads = new Map<string, number>();
    const count = (h: string) => {
      reads.set(h, (reads.get(h) ?? 0) + 1);
    };
    const intact = withSearchHook(t, "onBlobRead", count, () => store.search(userQuery([word])));
    assert.deepEqual(
      intact.hits.map((h) => [h.docId, h.ordinal, h.headings]),
      [
        [doc, 0, [`A${i}`]],
        [doc, 1, [`B${i}`]],
        [control, 0, []],
      ],
      label,
    );
    // The control outline may already share cached bytes; both newly ingested blobs for this document must be read.
    assert.ok(reads.size <= 4, `${label}: at most four blobs`);
    assert.equal(reads.get(row.text_hash), 1, `${label}: the new text blob is read`);
    assert.equal(reads.get(row.outline_hash), 1, `${label}: the new outline blob is read`);
    assert.ok(
      [...reads.values()].every((n) => n === 1),
      `${label}: every blob read once`,
    );
    reads.clear();
    withSearchHook(t, "onBlobRead", count, () => store.search(userQuery([word])));
    assert.equal(reads.size, 0, `${label}: unchanged blobs come from the process cache`);

    reads.clear();
    const breakBlob = once(() => {
      const path = blobFile(home, hash);
      if (damage === "removed") rmSync(path);
      else writeFileSync(path, "damaged bytes\n");
    });
    const narrow = withSearchHook(t, "afterStateRead", breakBlob, () =>
      withSearchHook(t, "onBlobRead", count, () => store.search(userQuery([word], { limit: 2 }))),
    );
    assert.deepEqual(
      narrow,
      {
        hits: [],
        stale: false,
        dropped: 2,
        confident: false,
        evidence: {
          intent: "lookup",
          status: "incomplete",
          topic: word,
          chain: [],
          facets: { literal: [], concept: [], decisions: [] },
        },
      },
      label,
    );
    assert.equal(reads.get(hash), 1, `${label}: the unreadable blob is tried once`);
    const wide = store.search(userQuery([word], { limit: 3 }));
    assert.deepEqual(
      wide.hits.map((h) => h.docId),
      [control],
      label,
    );
    assert.equal(wide.dropped, 2, label);
    store.append(libraryInput(doc, "doc.delete", {}));
  }
});

// ---------------------------------------------------------------------------
// 8. Compare stale against revalidation-time state
// ---------------------------------------------------------------------------

// stale is true for incompatible revisions or when index done predates the state cursor at revalidation.
// Ingest after sync: done matched sync-time state, but revalidation is newer, so stale=true without the new document.
// Ingesting after index read has the same effect. The next caught-up search clears stale.
// Even all-null queries must read state and compare cursors.
test("stale compares the index with the state it was checked against", (t) => {
  const { dir, store } = setupSearch(t);
  const first = ingestScoped(store, dir, "first", "staleword first\n").docId;
  const query = userQuery(["staleword"]);

  let second = "";
  const addSecond = once(() => {
    second = ingestScoped(store, dir, "second", "staleword second\n").docId;
  });
  const afterSync = withSearchHook(t, "afterSync", addSecond, () => store.search(query));
  assert.deepEqual(
    afterSync.hits.map((h) => h.docId),
    [first],
  );
  assert.equal(afterSync.stale, true);
  assert.equal(afterSync.dropped, 0);

  const caught = store.search(query);
  assert.deepEqual(caught.hits.map((h) => h.docId).sort(), [first, second].sort());
  assert.equal(caught.stale, false);

  const addThird = once(() => {
    ingestScoped(store, dir, "third", "staleword third\n");
  });
  const afterIndexRead = withSearchHook(t, "afterIndexRead", addThird, () => store.search(query));
  assert.deepEqual(afterIndexRead.hits.map((h) => h.docId).sort(), [first, second].sort());
  assert.equal(afterIndexRead.stale, true);

  const nothing = userQuery(["!!!"]);
  assert.deepEqual(store.search(nothing), { hits: [], stale: false, dropped: 0 });
  const addFourth = once(() => {
    ingestScoped(store, dir, "fourth", "staleword fourth\n");
  });
  assert.deepEqual(
    withSearchHook(t, "afterIndexRead", addFourth, () => store.search(nothing)),
    { hits: [], stale: true, dropped: 0 },
  );
});

// ---------------------------------------------------------------------------
// 9. Index revision mismatches
// ---------------------------------------------------------------------------

// An index older than the current rules in any of the four compared index_meta revisions yields no candidates and
// stale=true (a different Unicode version is not compared: tests/core/index.test.ts).
// Force sync Busy to prevent rebuilding, then override each reported revision independently.
// Busy with matching revisions still returns caught-up results/stale=false, isolating revision checking.
// Once sync can rebuild under the new revision, results return again.
test("an index built under other revisions is not used", (t) => {
  const { dir, home, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "revs", "revword body\n").docId;
  store.syncIndex();
  const before = readIndex(home);
  const query = userQuery(["revword"]);

  const control = whileSyncBusy(t, () => store.search(query));
  assert.deepEqual(
    control.hits.map((h) => h.docId),
    [doc],
  );
  assert.equal(control.stale, false);

  const original = observersFor(t).index.revs;
  t.after(() => {
    observersFor(t).index.revs = original;
  });
  for (const field of ["tokenizerRev", "chunkerRev", "reducers", "viewRev"] as const) {
    observersFor(t).index.revs = (revs) => ({ ...revs, [field]: nextRev(field, revs[field]) });
    assert.deepEqual(
      whileSyncBusy(t, () => store.search(query)),
      {
        hits: [],
        stale: true,
        dropped: 0,
        confident: false,
        evidence: {
          intent: "lookup",
          status: "incomplete",
          topic: "revword",
          chain: [],
          facets: { literal: [], concept: [], decisions: [] },
        },
      },
      field,
    );
    assert.deepEqual(readIndex(home), before, `${field}: the index was not touched`);
  }

  observersFor(t).index.revs = (revs) => ({ ...revs, tokenizerRev: nextRev("tokenizerRev", revs.tokenizerRev) });
  const rebuilt = store.search(query);
  assert.deepEqual(
    rebuilt.hits.map((h) => h.docId),
    [doc],
  );
  assert.equal(rebuilt.stale, false);
  assert.equal(readIndex(home).meta.tokenizer_rev, nextRev("tokenizerRev", TOKENIZER_REV));
});

// ---------------------------------------------------------------------------
// 10. Index view of converted text
// ---------------------------------------------------------------------------

// A PDF text layer with old TeX ligature glyphs (five signature hits, so the document passes the guard) and a word
// broken by a soft hyphen at a line end is found by the correctly spelled words, while its hit still carries the
// stored bytes. A Markdown note with the same text is indexed as written: only the stored fragments match it.
test("a converted document is found by a repaired word and its hit shows the stored text", (t) => {
  const { dir, home, store } = setupSearch(t);
  const body = "The coe¢ cient is su¢ cient for di¤erent e¤ects.\nWe o¤er an inter\u00AD\nnational survey.\n";
  const pdf = ingestPdf(store, dir, "survey", `${body}\f`);
  const note = ingestScoped(store, dir, "survey", body);
  store.syncIndex();

  for (const word of ["coefficient", "sufficient", "different", "effects", "offer", "international"]) {
    assert.deepEqual(matchDocs(home, word), [pdf.docId], word);
  }
  assert.deepEqual(matchDocs(home, "cient"), [pdf.docId, note.docId].sort(), "stored fragments match both");

  const stored = wholeText(store, { scope: "user", docId: pdf.docId, maxTier: "open" });
  assert.equal(stored, `${body}\f`);
  const hits = store.search(userQuery(["coefficient"])).hits;
  assert.deepEqual(
    hits.map((hit) => hit.docId),
    [pdf.docId],
  );
  const hit = hits[0] as SearchHit;
  assert.equal(hit.text, Buffer.from(stored).subarray(hit.start, hit.end).toString("utf8"));
  assert.ok(hit.text.includes("coe¢ cient"), "the hit shows the stored form");
  assert.ok(!hit.text.includes("coefficient"), "the inserted word is never returned");
});
