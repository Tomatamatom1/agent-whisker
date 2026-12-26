import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { test } from "node:test";
import { type EvidenceInput, finishLibrarySearch, startLibrarySearch } from "../../packages/core/src/index.ts";
import { rankFetch, TEST_RANK_ENV } from "../helpers/fake-gateway.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { chunkTerms, designTerms, dialogue, view } from "./epistemic-fixture.ts";
import { blobFile, craftVersion, putDoc } from "./index-helpers.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

test("a connected reversal answers both the past and the present, but a conflict cannot certify current use", async (t) => {
  const { dir, store } = setupSearch(t);
  const record = (quote: string, options: Partial<EvidenceInput>, tier: "open" | "personal" = "open") => {
    const source = ingestScoped(store, dir, quote.split(" ")[0] as string, quote, { tier });
    return store.recordEvidence({
      kind: "decision",
      stance: "adopted",
      scope: "user",
      topic: "silver routing",
      doc: source.docId,
      version: source.version,
      quote,
      ...options,
    }).id;
  };
  const first = record(
    "Initial trial lost packets.",
    { aliases: ["银色路由"], stance: "rejected", rationale: "lost packets" },
    "personal",
  );
  const second = record("Second trial measured zero loss.", {
    kind: "reconsider_trigger",
    stance: "observed",
    link: { target: first, relation: "reconsiders" },
  });
  const third = record("Third trial was accepted.", { link: { target: first, relation: "supersedes" } });
  const fourth = record("Fourth trial capped the retries.", {
    conditions: "at most three retries",
    link: { target: third, relation: "refines" },
  });
  const fifth = record("Fifth trial kept the cap.", { link: { target: fourth, relation: "reaffirms" } });
  const query = "Why was silver routing rejected and is it still valid?";
  const found = store.search({ ...view, queries: [query] });
  assert.equal(found.evidence?.status, "supported", JSON.stringify(found.evidence));
  assert.deepEqual(
    found.evidence.chain.map((r) => r.id),
    [first, second, third, fourth, fifth],
  );
  assert.deepEqual(
    found.evidence.chain.map((r) => r.validity),
    ["superseded", "history", "superseded", "history", "active"],
  );
  assert.equal(found.evidence.chain.at(-1)?.stance, "adopted");
  assert.ok(found.evidence.chain.every((r) => r.tier === "personal"));
  assert.deepEqual(store.inspectEvidence({ ...view, maxTier: "open" }), []);
  assert.equal(store.search({ ...view, queries: ["银色路由现在是否仍有效？"] }).evidence?.facets.decisions[0], fifth);
  const host = fakeHost({ homeDir: dir, env: TEST_RANK_ENV, fetch: rankFetch((req) => req.documents.map(() => 1)) });
  await finishLibrarySearch(startLibrarySearch(store, { ...view, queries: [query] }, host.env), host);
  assert.equal(host.fetches.length, 0);
  const last = record("Sixth trial disputes the decision.", {
    stance: "rejected",
    link: { target: fifth, relation: "contradicts" },
  });
  const now = store.search({ ...view, queries: ["Is silver routing still valid?"] });
  assert.equal(now.confident, false);
  assert.deepEqual(now.hits, []);
  assert.deepEqual(
    now.evidence?.chain.filter((r) => r.validity === "contested").map((r) => r.id),
    [fifth, last],
  );
  assert.deepEqual(now.evidence?.missing, ["current"]);
});

test("history is verifiable after the current text changes, but does not establish a current decision", (t) => {
  const { store, dir } = setupSearch(t);
  const sentence = "We rejected window pooling because it delayed shutdown.";
  const original = ingestScoped(store, dir, "timing", sentence);
  ingestScoped(store, dir, "timing", "The service now starts in two seconds.");
  const history = store.search({ ...view, queries: ["Why did we reject window pooling?"] });
  assert.equal(history.evidence?.status, "supported");
  const old = history.evidence.chain[0];
  assert.ok(old && "doc" in old.source && old.source.version === original.version);
  assert.equal(old.validity, "history");
  assert.equal(
    store.readSection({ ...view, docId: old.source.doc, version: old.source.version, from: old.source.from }).text,
    sentence,
  );
  const status = store.search({ ...view, queries: ["Is window pooling still valid?"] });
  assert.equal(status.confident, false);
  assert.deepEqual(status.hits, []);
});

test("only an actual reconsideration of the original decision supplies review evidence", (t) => {
  const { store, dir } = setupSearch(t);
  dialogue(dir, store, [
    "We rejected tiered storage because seeks were slow. Reconsider when a cache exists.",
    "We adopted tiered storage because capacity doubled.",
    "We reconsidered tiered storage after a budget cut.",
  ]);
  const q = store.searchSessions({ queries: ["Why did we reject tiered storage and did we reconsider?"] });
  assert.equal(q.confident, false);
  assert.deepEqual(q.evidence?.missing, ["reconsideration"]);
  assert.equal(q.evidence?.status, "partial");
});

test("a paragraph can contain a complete chain, a separate question and a tentative suggestion", (t) => {
  const { store, dir } = setupSearch(t);
  const text =
    "📓 A diary. We rejected lunar caching because updates were slow. Reconsider when the link improves. We reconsidered lunar caching after the upgrade. We reaffirmed the rejection of lunar caching because the delay persisted. Why not try again?";
  dialogue(dir, store, [text, "Proposal: adopt lunar caching in the next release.", "Adopt lunar caching when ready."]);
  ingestScoped(store, dir, "lunar", text);
  const queries = ["Why was lunar caching rejected and did we reconsider?"];
  for (const found of [store.search({ ...view, queries }), store.searchSessions({ queries })]) {
    assert.equal(found.evidence?.status, "supported", JSON.stringify(found.evidence));
    const rows = found.evidence.chain.filter((r) => !r.proposed);
    assert.equal(rows.length, 3);
    assert.equal(rows[0]?.reconsiderWhen, "the link improves");
    assert.equal(rows[0]?.rationale, "updates were slow");
    assert.equal(rows[1]?.link?.relation, "reconsiders");
    assert.equal(rows[2]?.stance, "rejected");
    assert.equal(rows[2]?.link?.target, rows[0]?.id);
    for (const r of rows) assert.equal(Buffer.from(text).subarray(r.source.start, r.source.end).toString(), r.quote);
  }
  assert.equal(store.searchSessions({ queries: ["Why did we adopt lunar caching?"] }).confident, false);
});

test("a shared short code is not a synonym between two concepts", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "chunk", `${chunkTerms} | C1`);
  ingestScoped(store, dir, "other", "Concept: rack cooling | C1\nWe adopted rack cooling because it was quieter.");
  const query = "为什么采用按句切块？";
  const found = store.search({ ...view, queries: [query] });
  assert.equal(found.confident, false);
  assert.equal(found.evidence?.chain.length, 0);
  dialogue(dir, store, [
    "概念：稀疏格路由（sparse lattice routing）",
    "We deferred sparse lattice routing (G7) because packets arrived late.",
    "We reconsidered G7 after the new relay arrived.",
    "We reaffirmed the deferral of G7 because the retrial failed.",
  ]);
  const ask = () => store.searchSessions({ queries: ["为什么没采用稀疏格路由？后来有没有重审？"] });
  const record = ask();
  assert.equal(record.evidence?.status, "supported", JSON.stringify(record.evidence));
  assert.deepEqual(
    record.evidence.chain.filter((r) => r.link).map((r) => r.link?.relation),
    ["reconsiders", "reaffirms"],
  );
  assert.ok("hits" in record);
  const hit = record.hits[0];
  assert.ok(hit);
  store.forgetSession(hit.session);
  assert.equal(ask().confident, false);
  dialogue(
    dir,
    store,
    ["We rejected sparse lattice routing because the relay was slow."],
    "80e35cb3-5e84-4113-8028-1004e79a991a",
  );
  assert.equal(ask().evidence?.chain.length, 0, "forgotten session cannot supply an alias");
});

test("an exported task conclusion uses its own date and preserves self-review status", (t) => {
  const { store, dir } = setupSearch(t);
  const at = "2025-04-10T10:30:00Z";
  const e = {
    id: "E19",
    text: "check history",
    usable: ["R441"],
    conclusion: { verdict: "met", stale: false, at, basis: ["R441"], selfReview: true },
  };
  ingestScoped(store, dir, "task-export", JSON.stringify({ schema: 1, task: { id: "T4" }, expectations: [e] }));
  const [row] = store.inspectEvidence(view);
  assert.equal(row?.timeMs, Date.parse(at));
  assert.match(row.claim, /self-review/);
  assert.deepEqual(JSON.parse(row.quote), e);
});

test("unresolved opposing decisions do not certify a current stance", (t) => {
  const { dir, store } = setupSearch(t);
  const notes = [
    designTerms,
    "We rejected Axiomatic Design because the constraints were coupled.",
    "我们采用公理设计，因为模块已经拆开。",
  ];
  dialogue(dir, store, notes);
  for (const [i, note] of notes.entries()) ingestScoped(store, dir, `view${i}`, note);
  for (const search of [
    (q: string) => store.search({ ...view, queries: [q] }),
    (q: string) => store.searchSessions({ queries: [q] }),
  ]) {
    const current = search("What's the current decision on Axiomatic Design?");
    assert.equal(current.confident, false);
    assert.deepEqual(current.evidence?.missing, ["current"]);
    assert.deepEqual(
      current.evidence?.chain.map((r) => r.validity),
      ["contested", "contested"],
    );
    assert.equal(search("Why wasn't Axiomatic Design adopted?").evidence?.status, "supported");
    assert.equal(search("我们有没有采用公理设计？").evidence?.chain.length, 2);
  }
});

test("literal queries with no match and split keywords give different evidence", (t) => {
  const { dir, store } = setupSearch(t);
  const items = ["节点缓存始终保留。", "The glacier is retreating."];
  for (const [i, note] of items.entries()) ingestScoped(store, dir, `split${i}`, note);
  dialogue(dir, store, items);
  for (const search of [
    (q: string) => store.search({ ...view, queries: [q] }),
    (q: string) => store.searchSessions({ queries: [q] }),
  ]) {
    const absent = search('"glacier management"');
    assert.equal(absent.confident, false);
    assert.equal(absent.evidence?.status, "absent");
    const split = search("节点缓存 glacier");
    assert.equal(split.confident, false);
    assert.equal(split.evidence?.status, "partial");
    assert.deepEqual(split.evidence?.missing, ["all terms in one passage"]);
  }
});

test("returning to an indexed version before catch-up still harvests the intervening decision", (t) => {
  const { dir, store } = setupSearch(t);
  const old = "A procedural outline without any choice.";
  const first = ingestScoped(store, dir, "roll-back", old);
  store.syncIndex();
  const text = "We rejected pair compression because it lost the boundary.";
  const between = ingestScoped(store, dir, "roll-back", text);
  const last = ingestScoped(store, dir, "roll-back", old);
  assert.equal(first.version, last.version);
  assert.equal(first.docId, between.docId);
  const query = { ...view, queries: ["Why did we reject pair compression?"] };
  const live = store.search(query);
  store.syncIndex({ rebuild: true });
  const rebuilt = store.search(query);
  assert.equal(rebuilt.evidence?.chain[0]?.quote, text);
  assert.equal(rebuilt.evidence.chain[0].validity, "history");
  assert.deepEqual(live.evidence, rebuilt.evidence);
});

test("a missing historical blob makes a negative answer incomplete but leaves the current version searchable", (t) => {
  const { store, home } = setupSearch(t);
  const id = putDoc(store, "partial");
  const old = craftVersion(store, id, "We deferred spectral sampling because it magnified noise.");
  craftVersion(store, id, "An unrelated note on persistence.");
  const file = blobFile(home, old.textHash);
  const question = { ...view, queries: ["Why did we defer spectral sampling?"] };
  renameSync(file, `${file}.missing`);
  try {
    const row = store.search(question);
    assert.equal(row.confident, false);
    assert.equal(row.evidence?.status, "incomplete");
    const status = store.indexStatus();
    assert.ok(status.present);
    assert.equal(status.historyFailed, 1);
    assert.equal(status.failedTotal, 0);
    assert.equal(store.search({ ...view, queries: ["persistence"] }).hits[0]?.docId, id);
  } finally {
    renameSync(`${file}.missing`, file);
  }
  store.syncIndex({ rebuild: true });
  assert.equal(store.search(question).evidence?.status, "supported");
});

test("the evidence budget keeps the answer and its links when proposals surround a decision", (t) => {
  const { dir, store } = setupSearch(t);
  const suggestions = Array.from({ length: 18 }, (_, i) => `Proposal: adopt reverse caching because of proposal ${i}.`);
  const notes = [
    ...suggestions.slice(0, 9),
    "We rejected reverse caching because it broke atomicity.",
    "We reconsidered reverse caching after the database upgrade.",
    "We reaffirmed the rejection of reverse caching because the upgrade did not help.",
    ...suggestions.slice(9),
  ];
  dialogue(dir, store, notes);
  ingestScoped(store, dir, "chain", notes.join("\n"));
  const queries = ["Why did we reject reverse caching and did we reconsider?"];
  for (const found of [store.search({ ...view, queries }), store.searchSessions({ queries })]) {
    const e = found.evidence;
    assert.equal(e?.status, "supported");
    assert.equal(e.omitted, 11);
    assert.equal(e.chain.length, 10);
    assert.ok(e.chain.some((r) => r.rationale === "it broke atomicity"));
    assert.equal(e.chain.filter((r) => r.link).length, 2);
    for (const row of e.chain) if (row.link) assert.ok(e.chain.some((r) => r.id === row.link?.target));
    assert.equal(e.facets.decisions.length, 1);
  }
});
