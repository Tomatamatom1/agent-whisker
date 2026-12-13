import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { rebuildDerived } from "../../packages/core/src/index.ts";
import { chunkTerms, dialogue, hardFixture, nativeId, noise, rejection, view } from "./epistemic-fixture.ts";
import { readJournal } from "./evidence-helpers.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";
import { open } from "./state-helpers.ts";

test("boilerplate and repeated paths cannot displace a decision, raw sources stay readable", (t) => {
  const { store, template, log, signal } = hardFixture(t);
  const rank = (query: string) => store.search({ ...view, queries: [query], limit: 1 }).hits[0]?.docId;
  const ranks = [rank("决策记录"), rank("wrapper_run.log")];
  t.diagnostic(JSON.stringify({ noiseTop1: ranks.filter((id) => id === signal).length, total: 2 }));
  assert.match(store.readSection({ ...view, docId: template }).text, /日期/);
  assert.equal(store.readSection({ ...view, docId: log }).text, `${noise}\n`.repeat(40));
  assert.deepEqual(ranks, [signal, signal]);
  const found = store.searchSessions({ queries: ["wrapper_run.log"], limit: 1 });
  assert.ok(found.mode === "hits" && found.hits[0]?.excerpt.includes("exit code"));
});

test("versioned verbatim evidence, scoped aliases and directed revisions survive a derived rebuild", (t) => {
  const { dir, store, home } = setupSearch(t);
  const quote = "We chose the blue port for backward compatibility.";
  const prefix = "备忘📚\r\n";
  const first = ingestScoped(store, dir, "ports", prefix + quote, { tier: "personal" });
  const input = {
    scope: "user",
    doc: first.docId,
    version: first.version,
    quote,
    topic: "blue port",
    aliases: ["蓝色端口", "azure socket"],
    kind: "decision",
    stance: "adopted",
    rationale: "backward compatibility",
    alternatives: ["green port"],
  } as const;
  const one = store.recordEvidence(input);
  assert.equal(one.changed, true);
  assert.deepEqual(store.recordEvidence(input), { id: one.id, changed: false });
  assert.throws(() => store.recordEvidence({ ...input, quote: "fiction" }), /quote/i);
  assert.throws(() => store.recordEvidence({ ...input, start: 1 }), /quote|byte/i);
  const later = "Use the green port now.";
  const second = ingestScoped(store, dir, "ports", later, { tier: "personal" });
  const two = store.recordEvidence({
    ...input,
    version: second.version,
    quote: later,
    stance: "rejected",
    rationale: "port conflict",
    link: { target: one.id, relation: "supersedes" },
  });
  const inspect = (s: typeof store) => s.inspectEvidence({ ...view, topic: "蓝色端口" });
  const rows = inspect(store);
  assert.deepEqual(
    rows.map((r) => [r.id, r.validity]),
    [
      [one.id, "superseded"],
      [two.id, "active"],
    ],
  );
  assert.equal(rows[0]?.source.start, Buffer.byteLength(prefix.replace("\r\n", "\n")));
  for (const row of rows) {
    const anchor = row.source;
    assert.ok("doc" in anchor);
    assert.equal(
      store.readSection({ ...view, docId: anchor.doc, from: anchor.from, version: anchor.version }).text,
      row.quote,
    );
    assert.equal(row.tier, "personal");
  }
  assert.deepEqual(store.inspectEvidence({ ...view, maxTier: "open" }), []);
  assert.equal(store.search({ ...view, queries: ["蓝色端口"] }).hits[0]?.docId, first.docId);
  readJournal(home, (db) => {
    const traces = db.prepare("SELECT evidence, tier FROM events WHERE stream = 'trace'").all();
    assert.equal(traces.length, 2);
    for (const r of traces) {
      assert.equal(r.tier, "personal");
      assert.equal(JSON.parse(String(r.evidence)).doc, first.docId);
    }
  });
  store.close();
  rebuildDerived({ home });
  const next = open(t, home);
  next.syncIndex();
  assert.deepEqual(inspect(next), rows);
  next.setDocumentDeleted({
    maxTier: "personal",
    actor: "human",
    scope: "user",
    docId: first.docId,
    deleted: true,
    entry: "test",
  });
  assert.deepEqual(inspect(next), []);
  assert.deepEqual(next.search({ ...view, queries: ["蓝色端口"], syncIndex: false }).hits, []);
});

test("ADR, callout, table and task exports produce facts without promoting claims, stale verdicts or proposals", (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(
    store,
    dir,
    "adr",
    "# ADR-14: event sourcing\n\nStatus: Accepted\n\n## Decision\nUse append-only events.\n\n## Rationale\nReplay must be deterministic.",
  );
  ingestScoped(
    store,
    dir,
    "policy",
    "> [!constraint]\n> Keep the retention window at 48 hours.\n\n> [!rule]\n> Never export private notes.",
  );
  ingestScoped(
    store,
    dir,
    "meeting",
    "| 日期 | 决策 | 理由 |\n| --- | --- | --- |\n| 2026-03-01 | 拒绝集中缓存 | 隔离要求 |\n| - | - | - |",
  );
  ingestScoped(store, dir, "candidate", "Proposal: adopt Axiomatic Design when ready.");
  const expectation = {
    id: "E6",
    text: "restore retained files",
    usable: ["R4"],
    runs: [{ id: "R4", ok: true, exit: 0, expectFail: false }],
    conclusion: { id: "V4", verdict: "met", basis: ["R4"], stale: false },
  };
  ingestScoped(
    store,
    dir,
    "task",
    JSON.stringify({
      schema: 1,
      task: { id: "T3" },
      expectations: [
        expectation,
        { ...expectation, id: "E7", text: "stale result", conclusion: { ...expectation.conclusion, stale: true } },
      ],
      claims: [{ text: "We adopted all the proposals." }],
    }),
    { tier: "personal" },
  );
  store.syncIndex();
  const rows = store.inspectEvidence(view);
  assert.ok(
    rows.some((r) => r.kind === "decision" && r.stance === "adopted" && r.rationale?.includes("deterministic")),
  );
  assert.ok(rows.some((r) => r.kind === "decision" && r.stance === "rejected" && r.rationale === "隔离要求"));
  assert.ok(rows.some((r) => r.kind === "rule") && rows.some((r) => r.kind === "constraint"));
  assert.ok(
    rows.some((r) => r.kind === "finding" && r.quote.includes("R4") && r.quote.includes("restore retained files")),
  );
  assert.ok(!rows.some((r) => /stale result|all the proposals/.test(r.quote)));
  assert.ok(!rows.some((r) => r.quote.includes("Axiomatic Design") && r.validity === "active"));
  for (const row of rows) {
    assert.ok("doc" in row.source);
    assert.equal(store.readSection({ ...view, docId: row.source.doc, from: row.source.from }).text, row.quote);
  }
  store.syncIndex({ rebuild: true });
  assert.deepEqual(store.inspectEvidence(view), rows);
});

test("re-indexing retained entries needs no source and forget leaves no session facts in the journal", (t) => {
  const { dir, store, home } = setupSearch(t);
  const { file, roots } = dialogue(dir, store, [chunkTerms, rejection]);
  const query = { queries: ["按句切块"] };
  const before = store.searchSessions(query);
  assert.equal(before.evidence?.chain[0]?.stance, "deferred");
  rmSync(file);
  store.close();
  rebuildDerived({ home });
  const next = open(t, home);
  next.syncSessions(roots);
  assert.deepEqual(next.searchSessions(query).evidence, before.evidence);
  next.forgetSession(nativeId);
  assert.deepEqual(next.searchSessions(query).evidence?.chain, []);
  readJournal(home, (db) => assert.equal(db.prepare("SELECT count(*) n FROM events").get()?.n, 0));
});

test("only attributed choices in notes survive beside quoted and published methods", (t) => {
  const { dir, store } = setupSearch(t);
  const sentence = "We chose bronze fittings because they resist corrosion.";
  ingestScoped(store, dir, "reference", sentence, { docKind: "paper" });
  ingestScoped(
    store,
    dir,
    "gloss",
    [
      "Deferred maintenance",
      "Selected readings",
      "采用分层抽样，因为各组大小不同。",
      "> We rejected glass because it shatters.",
      "| Term | Translation |",
      "| --- | --- |",
      "| Decision | 决定 |",
      "| Sample | 示例 |",
    ].join("\n"),
  );
  const put = (docKind: "note" | "paper") => ingestScoped(store, dir, "workshop", sentence, { docKind });
  const choices = () =>
    store
      .inspectEvidence(view)
      .filter((row) => row.kind === "decision")
      .map((r) => r.quote);
  put("note");
  assert.deepEqual(choices(), [sentence]);
  put("paper");
  assert.deepEqual(choices(), []);
  put("note");
  assert.deepEqual(choices(), [sentence]);
});
