import assert from "node:assert/strict";
import { test } from "node:test";
import type { HostFetch } from "../../packages/core/src/host.ts";
import { evidenceSettings, rebuildDerived, type Store, syncEvidence } from "../../packages/core/src/index.ts";
import { assertNoHandleHeld } from "../helpers/fake-embed.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { dialogue, view } from "./epistemic-fixture.ts";
import { readJournal, withStore } from "./evidence-helpers.ts";
import { ingestScoped, setupSearch } from "./search-helpers.ts";

const env = {
  AGENT_WHISKER_EVIDENCE_MODEL: "fake-model",
  AGENT_WHISKER_EVIDENCE_URL: "https://example.invalid/v1/chat/completions",
  AGENT_WHISKER_EVIDENCE_KEY: "fixture-only",
};
const local = {
  ...env,
  AGENT_WHISKER_EVIDENCE_LOCAL: "true",
  AGENT_WHISKER_EVIDENCE_URL: "http://[::1]:8000/v1/chat/completions",
};
const proposal = (quote: string) => ({ kind: "decision", topic: "adaptive lanes", quote, stance: "adopted" });
const reply = (rows: unknown[]) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ records: rows }) } }] }));

test("only validated proposals and completed scans survive retries and repair, nothing private leaves the machine", async (t) => {
  const { dir, store, home } = setupSearch(t);
  const open = ["The test observed a lag. Two lanes are worth trying.", "The queue was empty."];
  for (const [i, text] of open.entries()) ingestScoped(store, dir, `open${i}`, text);
  ingestScoped(store, dir, "private", "Private sample.", { tier: "personal" });
  ingestScoped(store, dir, "secret", "Sensitive sample.", { tier: "sensitive" });
  dialogue(dir, store, ["Private session text."]);
  store.syncIndex();
  store.close();
  const run = <T>(f: (store: Store) => T) => withStore(home, f);
  const ask: HostFetch = async (_url, req) => {
    assertNoHandleHeld(home);
    assert.equal(req.headers.authorization, "Bearer fixture-only");
    assert.doesNotMatch(req.body, /Sensitive sample|Private session text/);
    const passage = String(JSON.parse(req.body).messages[1].content);
    const parts = passage.match(/[^.]+\./gu)?.map((s) => s.trim()) ?? [];
    return reply(parts.map(proposal));
  };
  const host = fakeHost({ homeDir: dir, env, fetch: ask });
  const first = await syncEvidence(host, run, { limit: 1 });
  assert.equal(first.state, "paused");
  assert.equal(first.scanned, 1);
  const bad = fakeHost({ homeDir: dir, env, fetch: async () => reply([proposal("invented")]) });
  assert.equal((await syncEvidence(bad, run)).state, "failed");
  const second = await syncEvidence(host, run);
  assert.equal(second.state, "done");
  assert.equal(second.scanned, 1);
  assert.equal(first.proposed + second.proposed, 3);
  assert.equal(host.fetches.length, 2);
  assert.doesNotMatch(JSON.stringify(host.fetches), /Private sample|Sensitive sample|Private session text/);
  const rows = run((s) => s.inspectEvidence(view));
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.validity === "proposed" && r.origin === "model" && r.claim === r.quote));
  assert.equal(run((s) => s.search({ ...view, queries: ["Why did we adopt adaptive lanes?"] })).confident, false);
  rebuildDerived({ home });
  assert.deepEqual(
    run((s) => s.inspectEvidence(view)),
    rows,
  );
  assert.deepEqual(await syncEvidence(host, run), { state: "done", proposed: 0, scanned: 0 });
  assert.equal(host.fetches.length, 2);
  const loopback = fakeHost({ homeDir: dir, env: local, fetch: ask });
  const last = await syncEvidence(loopback, run);
  assert.deepEqual(last, { state: "done", scanned: 3, proposed: 1 });
  assert.match(JSON.stringify(loopback.fetches), /Private sample/);
  readJournal(home, (db) => {
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE kind='evidence.scan'").get()?.n, 5);
    assert.doesNotMatch(
      JSON.stringify(db.prepare("SELECT payload,evidence FROM events WHERE stream='trace'").all()),
      /fixture-only|Private session|invented|Sensitive sample/,
    );
  });
});

test("configuration rejects ambiguous destinations, stale model answers never attach to a changed document", async (t) => {
  for (const url of [
    "http://remote.invalid/chat/completions",
    "https://me:pass@example.invalid/chat/completions",
    "https://foo.invalid/chat/completions?key=secret",
  ]) {
    assert.equal(evidenceSettings({ ...env, AGENT_WHISKER_EVIDENCE_URL: url }).state, "refused");
  }
  assert.equal(evidenceSettings({ ...env, AGENT_WHISKER_EVIDENCE_LOCAL: "on" }).state, "refused");
  const { dir, home, store } = setupSearch(t);
  const original = "This original is obsolete.";
  ingestScoped(store, dir, "race", original);
  store.syncIndex();
  store.close();
  const run = <T>(f: (store: Store) => T) => withStore(home, f);
  const host = fakeHost({
    homeDir: dir,
    env,
    fetch: async () => {
      run((s) => ingestScoped(s, dir, "race", "Fresh."));
      return reply([proposal(original)]);
    },
  });
  const result = await syncEvidence(host, run);
  assert.equal(result.proposed, 0);
  assert.deepEqual(
    run((s) => s.inspectEvidence(view)),
    [],
  );
  readJournal(home, (db) => assert.equal(db.prepare("SELECT count(*) n FROM events WHERE stream='trace'").get()?.n, 0));
});

test("a running extractor retries the failed passage and sees both reused rowids and different profiles", async (t) => {
  const { store, dir, home } = setupSearch(t);
  ingestScoped(store, dir, "a", "Alpha.");
  ingestScoped(store, dir, "b", "Bravo.");
  store.syncIndex();
  store.close();
  const run = <T>(step: (store: Store) => T) => withStore(home, step);
  const seen: string[] = [];
  const host = fakeHost({
    homeDir: dir,
    env,
    fetch: async (_url, req) => {
      const passage = JSON.parse(req.body).messages[1].content.trim();
      seen.push(passage);
      return reply(seen.length === 2 ? [proposal("invented")] : []);
    },
  });
  const cursor = {};
  const round = () => syncEvidence(host, run, { limit: 1, cursor });
  assert.equal((await round()).state, "paused");
  assert.equal((await round()).state, "failed");
  assert.equal((await round()).state, "done");
  assert.equal((await round()).scanned, 0);
  assert.deepEqual(seen, ["Alpha.", "Bravo.", "Bravo."]);
  run((s) => {
    ingestScoped(s, dir, "b", "Charlie.");
    s.syncIndex();
  });
  assert.equal((await round()).scanned, 1);
  assert.equal(seen.at(-1), "Charlie.");
  run((s) => {
    ingestScoped(s, dir, "a", "Delta.");
    s.syncIndex({ rebuild: true });
  });
  assert.equal((await round()).scanned, 1);
  assert.equal(seen.at(-1), "Delta.");
  const changed = fakeHost({
    homeDir: dir,
    env: { ...env, AGENT_WHISKER_EVIDENCE_MODEL: "next" },
    fetch: async () => reply([]),
  });
  assert.equal((await syncEvidence(changed, run, { cursor })).scanned, 2);
});
