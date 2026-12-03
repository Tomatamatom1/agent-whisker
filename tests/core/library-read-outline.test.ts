// Tests that an outline read without a locator keeps to maxBytes: its sections, as JSON, are cut to the leading ones
// that fit and outlineOmitted counts the rest, while an outline within the budget comes back whole. Synthetic notes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

/** A note of count level-2 sections under one title, each with a line of text. */
function manySections(count: number): string {
  const parts = ["# Atlas\n\nIntro.\n"];
  for (let i = 0; i < count; i++) parts.push(`\n## Section number ${i} of the synthetic atlas\n\nWords ${i}.\n`);
  return parts.join("");
}

test("an outline-only read within maxBytes returns every section and no outlineOmitted", (t) => {
  const { dir, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "atlas", manySections(5));
  const read = store.readSection({ scopes: ["user"], maxTier: "open", docId: doc.docId, outline: true });
  assert.equal(read.outline?.sections.length, 6);
  assert.equal(read.outlineOmitted, undefined);
  assert.equal(read.text, "");
});

test("an outline-only read longer than maxBytes keeps the leading sections that fit and counts the rest", (t) => {
  const { dir, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "atlas", manySections(200));
  const whole = store.readSection({
    scopes: ["user"],
    maxTier: "open",
    docId: doc.docId,
    outline: true,
    maxBytes: 1 << 24,
  });
  const all = whole.outline?.sections ?? [];
  assert.equal(all.length, 201);
  assert.equal(whole.outlineOmitted, undefined);
  const maxBytes = 2_000;
  assert.ok(Buffer.byteLength(JSON.stringify(all)) > maxBytes);
  const cut = store.readSection({ scopes: ["user"], maxTier: "open", docId: doc.docId, outline: true, maxBytes });
  const kept = cut.outline?.sections ?? [];
  assert.ok(kept.length > 0 && kept.length < all.length);
  assert.ok(Buffer.byteLength(JSON.stringify(kept)) <= maxBytes, "the kept sections fit maxBytes as JSON");
  assert.ok(
    Buffer.byteLength(JSON.stringify(all.slice(0, kept.length + 1))) > maxBytes,
    "one more section would not have fit",
  );
  assert.deepEqual(kept, all.slice(0, kept.length), "the leading sections, unchanged");
  assert.equal(cut.outlineOmitted, all.length - kept.length);
  assert.equal(cut.outline?.bytes, whole.outline?.bytes);
});

test("a tiny maxBytes keeps no section and counts them all", (t) => {
  const { dir, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "atlas", manySections(3));
  const cut = store.readSection({ scopes: ["user"], maxTier: "open", docId: doc.docId, outline: true, maxBytes: 4 });
  assert.deepEqual(cut.outline?.sections, []);
  assert.equal(cut.outlineOmitted, 4);
});

test("an outline read beside a locator still returns the whole outline", (t) => {
  const { dir, store } = setupSearch(t);
  const doc = ingestScoped(store, dir, "atlas", manySections(200));
  const read = store.readSection({
    scopes: ["user"],
    maxTier: "open",
    docId: doc.docId,
    outline: true,
    section: 0,
    maxBytes: 2_000,
  });
  assert.equal(read.outline?.sections.length, 201);
  assert.equal(read.outlineOmitted, undefined);
});
