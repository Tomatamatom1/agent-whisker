import assert from "node:assert/strict";
import { test } from "node:test";
import { dialogue, hardFixture, nativeId, outcome, rejection, review, view, why } from "./epistemic-fixture.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

test("short queries distinguish literal, concept and decision evidence across both stores", (t) => {
  const { store, english, literal, choice } = hardFixture(t);
  const found = store.search({ ...view, queries: ["公理设计"] });
  const sessions = store.searchSessions({ queries: ["公理设计"] });
  assert.equal(sessions.mode, "hits");
  const measures = {
    english: found.hits.some((hit) => hit.docId === english),
    literal: found.hits.some((hit) => hit.docId === literal),
    stance: found.hits.some((hit) => hit.docId === choice),
    sessions: sessions.hits.some((hit) => hit.excerpt.includes("FR-DP")),
    facets: Boolean(found.evidence?.facets.decisions.length),
  };
  t.diagnostic(JSON.stringify(measures));
  assert.ok(Object.values(measures).every(Boolean));
  assert.equal(found.evidence?.intent, "concept");
  const facets = found.evidence?.facets;
  assert.ok(facets?.literal.some((s) => "doc" in s && s.doc === literal));
  assert.ok(facets?.concept.some((s) => "doc" in s && s.doc === english));
  assert.ok(
    found.evidence?.chain.some(
      (r) => facets?.decisions.includes(r.id) && r.stance === "rejected" && r.validity === "active",
    ),
  );
  assert.deepEqual(sessions.evidence?.facets.decisions, []);
  assert.deepEqual(
    store.search({ ...view, queries: ['"公理设计"'] }).hits.map((h) => h.docId),
    [literal],
  );
  const reverse = store.search({ ...view, queries: ["Axiomatic Design"] });
  assert.ok(reverse.hits.some((h) => h.docId === literal));
  assert.deepEqual(
    store.search({ ...view, queries: ["why didn't we adopt Axiomatic Design?"] }).hits.map((h) => h.docId),
    [choice],
  );
});

test("the chain beats 210 questions about chunking in each store, at both depths, with exact UTF-8 locators", (t) => {
  const { store, memo } = hardFixture(t);
  const s = store.searchSessions({ queries: [why] });
  assert.equal(s.mode, "hits");
  const docs = [false, true].map((deep) => store.search({ ...view, queries: [why], deep }));
  t.diagnostic(
    JSON.stringify({
      documentRanks: docs.map((r) => r.hits.findIndex((h) => h.docId === memo) + 1),
      sessionOrdinals: s.hits.map((h) => h.at),
      chain: s.evidence?.chain.length ?? 0,
    }),
  );
  for (const row of docs) {
    assert.equal(row.hits[0]?.docId, memo);
    const decision = row.evidence?.chain.find((r) => r.stance === "deferred");
    assert.ok(decision && "doc" in decision.source);
    assert.match(decision.rationale ?? "", /code fences/);
    assert.match(decision.reconsiderWhen ?? "", /hybrid search/);
    assert.equal(store.readSection({ ...view, docId: memo, from: decision.source.from }).text, decision.quote);
  }
  assert.equal(s.evidence?.intent, "evolution");
  assert.deepEqual(new Set(s.hits.map((h) => h.at)), new Set([211, 212, 213]));
  const chain = s.evidence?.chain ?? [];
  assert.deepEqual(
    chain.map((r) => r.quote),
    [rejection, review, outcome],
  );
  assert.equal(chain[0]?.stance, "deferred");
  assert.equal(chain.at(-1)?.stance, "deferred");
  assert.equal(chain.at(-1)?.validity, "active");
  assert.deepEqual(chain[1]?.link, { relation: "reconsiders", target: chain[0]?.id });
  assert.deepEqual(chain[2]?.link, { relation: "reaffirms", target: chain[0]?.id });
  for (const entry of chain) {
    const a = entry.source;
    assert.ok("session" in a);
    const item = store.readSession({ session: a.session, at: a.at, before: 0, after: 0 }).items[0];
    assert.equal(
      Buffer.from(item?.text ?? "")
        .subarray(a.start, a.end)
        .toString(),
      entry.quote,
    );
  }
  const now = store.searchSessions({ queries: ["按句切块现在是否仍有效？"], limit: 1 });
  assert.ok(now.mode === "hits" && now.hits[0]?.at === 213);
  assert.equal(now.evidence?.chain.length, 3);
  assert.equal(store.searchSessions({ queries: [why], role: "user" }).evidence?.chain.length, 0);
  assert.equal(store.searchSessions({ queries: [why], exceptSession: nativeId }).evidence?.chain.length, 0);
  assert.equal(store.searchSessions({ queries: [why], until: "2026-04-01T03:31:59Z" }).evidence?.chain.length, 1);
  assert.equal(store.searchSessions({ queries: [why], until: "2026-04-01T03:32:00Z" }).evidence?.chain.length, 2);
});

test("a user-defined bilingual concept reaches earlier entries without re-ingest or access outside the view", (t) => {
  const { dir, store } = setupSearch(t);
  dialogue(dir, store, ["We rejected sparse lattice routing because it dropped the last hop."]);
  const quote = "Sparse lattice routing improves throughput.";
  const doc = ingestScoped(store, dir, "routes", quote, { tier: "personal" });
  store.syncIndex();
  store.recordEvidence({
    scope: "user",
    doc: doc.docId,
    version: doc.version,
    quote,
    kind: "finding",
    stance: "observed",
    topic: "sparse lattice routing",
    aliases: ["稀疏格路由"],
  });
  const query = { queries: ["为什么没有采用稀疏格路由？"] };
  const found = store.searchSessions(query);
  assert.ok(found.mode === "hits" && found.hits[0]?.excerpt.includes("last hop"));
  assert.equal(found.evidence?.chain[0]?.stance, "rejected");
  assert.deepEqual(store.search({ ...view, maxTier: "open", queries: ["稀疏格路由"] }).hits, []);
  store.setDocumentDeleted({
    maxTier: "personal",
    actor: "human",
    scope: "user",
    docId: doc.docId,
    entry: "test",
    deleted: true,
  });
  const after = store.searchSessions(query);
  assert.ok(after.mode === "hits" && after.hits.length === 0);
});

test("only a definition teaches a synonym, in both directions, and a later edition can withdraw it", (t) => {
  const { dir, store } = setupSearch(t);
  const en = ingestScoped(store, dir, "kiln", "Salt glazing needs ventilation.");
  const zh = ingestScoped(store, dir, "clay", "陶土泥浆经过筛滤处理。");
  const find = (q: string, id: string) => store.search({ ...view, queries: [q] }).hits.some((h) => h.docId === id);
  assert.equal(find("盐釉", en.docId), false);
  // A bracket after a heading is as often a note as a translation: 公式（English）, 敏感性（Panel D）.
  ingestScoped(store, dir, "terms", "## 盐釉（Salt glazing）\n\nClay slip (陶土泥浆)");
  assert.equal(find("盐釉", en.docId), false);
  ingestScoped(store, dir, "terms", "概念：盐釉 | Salt glazing\n\nConcept: Clay slip | 陶土泥浆");
  assert.ok(find("盐釉", en.docId));
  assert.ok(find("Clay slip", zh.docId));
  assert.equal(find('"盐釉"', en.docId), false);
  ingestScoped(store, dir, "terms", "A list of tools.");
  assert.equal(find("盐釉", en.docId), false);
});
