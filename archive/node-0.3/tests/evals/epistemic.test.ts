import assert from "node:assert/strict";
import { test } from "node:test";
import { calibration } from "../../scripts/eval-epistemic.ts";
import { dialogue, storage, view } from "../core/epistemic-fixture.ts";
import { ingestScoped, setupSearch } from "../core/search-helpers.ts";

test("evidence cutoffs minimize balanced errors without fitting on the held-out topics", (t) => {
  const results = calibration();
  t.diagnostic(JSON.stringify(results));
  for (const [metric, run] of Object.entries(results)) {
    assert.equal(run.deployed, run.selected, metric);
    assert.equal(run.heldOut.tp, 12);
    assert.equal(run.heldOut.fn, 0);
    assert.ok(run.heldOut.fp <= (metric === "rank" ? 1 : metric === "vector" ? 2 : 0));
  }
});

test("1,000 definitions in each index keep individual aliases distinct", (t) => {
  const { store, dir, home } = setupSearch(t);
  const terms = Array.from({ length: 1000 }, (_, i) => `Concept: 离线格路由${i} | offline grid routing ${i}`);
  const texts = [];
  for (let i = 0; i < terms.length; i += 50) {
    const text = terms.slice(i, i + 50).join("\n");
    ingestScoped(store, dir, `note${i}`, text);
    texts.push(text);
  }
  const now = performance.now();
  store.syncIndex();
  dialogue(dir, store, texts);
  const indexMs = performance.now() - now;
  const result: Record<string, { p50: number; p95: number }> = {};
  for (const kind of ["library", "sessions"]) {
    const samples = [];
    for (let i = 0; i < 111; i++) {
      const queries = [i % 2 ? "离线格路由777" : "不存在的术语"];
      const start = performance.now();
      const value = kind === "library" ? store.search({ ...view, queries }) : store.searchSessions({ queries });
      if (i > 10) samples.push(performance.now() - start);
      assert.equal(value.evidence?.status, i % 2 ? "supported" : "absent");
    }
    samples.sort((a, b) => a - b);
    result[kind] = { p50: samples[50] ?? 0, p95: samples[95] ?? 0 };
  }
  store.close();
  t.diagnostic(JSON.stringify({ indexMs, ...result, ...storage(home) }));
});
