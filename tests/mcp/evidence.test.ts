import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { type EvidenceReport, sessionRoots } from "../../packages/core/src/index.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { chunkTerms, designTerms, nativeId, outcome, rejection, review, why } from "../core/epistemic-fixture.ts";
import { rankFetch, TEST_RANK_ENV } from "../helpers/fake-gateway.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

type Response = {
  confident?: false;
  evidence?: EvidenceReport;
  hits: { text?: string }[];
  session_search?: Response;
  library_search?: Response;
};

test("a faceted MCP reply links both stores, respects text caps and never sends a private decision to rerank", async (t) => {
  const lib = library(t);
  const choice = "We rejected Axiomatic Design because the two requirements remained coupled.";
  withStore(lib.home, (s) => {
    for (const [label, text] of [
      ["choice", choice],
      ["literal", `公理设计读书会\n${designTerms}\n${chunkTerms}`],
      ["concept", "Axiomatic Design research"],
    ] as const) {
      const path = fileAt(join(lib.root, `${label}.md`), text);
      s.ingestFile({ path, scope: "user", tier: label === "choice" ? "personal" : "open" }, { homeDir: lib.homeDir });
    }
    const roots = sessionRoots({}, lib.homeDir);
    writeClaude(roots, {
      id: nativeId,
      cwd: lib.elsewhere,
      steps: ["FR-DP independence is in our private notebook.", rejection, review, outcome].map((text, n) => ({
        time: new Date(Date.UTC(2026, 2, 3, 4, n)).toISOString(),
        say: "assistant",
        text,
      })),
    });
    s.syncSessions(roots);
    s.syncIndex();
  });
  const host = lib.host(lib.elsewhere, {
    env: TEST_RANK_ENV,
    fetch: rankFetch((req) => req.documents.map(() => 0.98)),
  });
  const server = startServer(t, host);
  await server.initialize();
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await server.call(name, args);
    assert.equal(result.isError, false, result.text);
    return result.value as Response;
  };
  const a = await call("library_search", { query: "公理设计" });
  assert.ok(a.evidence?.facets.literal.length);
  assert.ok(a.evidence?.facets.concept.length);
  assert.ok(a.session_search?.evidence?.facets.concept.length);
  const r = a.evidence.chain[0];
  assert.ok(r && "doc" in r.source);
  const read = await server.call("library_read", { doc: r.source.doc, from: r.source.from });
  assert.equal((read.value as { text: string }).text, choice);
  const b = await call("session_search", { query: why });
  assert.equal(b.evidence?.chain.length, 3);
  const first = b.evidence?.chain[0]?.source;
  assert.ok(first && "session" in first);
  const seen = await server.call("session_read", { session: first.session, at: first.at });
  assert.equal((seen.value as { items: { text: string }[] }).items[0]?.text, rejection);
  const cross = await call("library_search", { queries: ["chunking"], question: why });
  assert.equal(cross.session_search?.evidence?.chain.length, 3);
  assert.equal(cross.confident, false);
  for (const tool of ["library_search", "session_search"]) {
    const clipped = await call(tool, { query: "公理设计", max_excerpt_bytes: 0 });
    assert.doesNotMatch(JSON.stringify(clipped), /two requirements|private notebook|research/);
    const absent = await call(tool, { query: "Why did we adopt adaptive batching?" });
    assert.equal(absent.confident, false);
    assert.equal(absent.evidence?.status, "absent");
    assert.deepEqual(absent.hits, []);
  }
  assert.doesNotMatch(JSON.stringify(host.fetches), /two requirements|private notebook|split code fences/);
});

test("a scoped review follows C1 to a dated decision in that project alone, across stores", async (t) => {
  const lib = library(t);
  withStore(lib.home, (s) => {
    for (const [project, tier, rationale] of [
      [lib.alpha, "open", "split code fences"],
      [lib.beta, "open", "other project"],
      [lib.alpha, "sensitive", "restricted reason"],
    ] as const) {
      const text = `${chunkTerms}\n\n| Date | Decision | Reason |\n| --- | --- | --- |\n| 2026-01-01 | Deferred sentence-aware chunking C1 | ${rationale} |`;
      const path = fileAt(join(project.dir, `decision-${tier}.md`), text);
      s.ingestFile({ path, scope: project.scope, tier }, { homeDir: lib.homeDir });
    }
    const roots = sessionRoots({}, lib.homeDir);
    writeClaude(roots, {
      id: nativeId,
      cwd: lib.alpha.dir,
      steps: [review, outcome].map((text, i) => ({
        say: "assistant",
        text,
        time: new Date(Date.UTC(2026, 3, 2, 0, i)).toISOString(),
      })),
    });
    s.syncSessions(roots);
    s.syncIndex();
    const query = { queries: [why], projectCwd: lib.alpha.dir };
    const found = s.searchSessions(query);
    assert.equal(found.evidence?.status, "supported", JSON.stringify(found.evidence));
    assert.deepEqual(
      found.evidence?.chain.map((r) => r.validity),
      ["history", "history", "active"],
    );
    assert.deepEqual(
      found.evidence?.chain.map((r) => r.tier),
      ["open", "personal", "personal"],
    );
    assert.equal(s.searchSessions({ ...query, role: "user" }).evidence?.chain.length, 0);
    assert.equal(s.searchSessions({ ...query, since: "2026-04-01" }).evidence?.chain.length, 0);
    assert.equal(s.searchSessions({ ...query, projectEvidence: false }).evidence?.chain.length, 0);
  });
  const server = startServer(t, lib.host(lib.alpha.dir));
  await server.initialize();
  for (const [tool, args] of [
    ["session_search", { project: true }],
    ["library_search", { scope: "project" }],
  ] as const) {
    const result = await server.call(tool, { query: why, ...args });
    assert.equal(result.isError, false, result.text);
    const answer = result.value as Response;
    const rows = (answer.session_search ?? answer).evidence?.chain;
    assert.equal(rows?.length, 3);
    assert.ok(rows[0] && "doc" in rows[0].source);
    assert.equal(rows[1]?.link?.target, rows[0].id);
    assert.equal(rows[2]?.link?.target, rows[0].id);
    assert.doesNotMatch(result.text, /other project|restricted reason/);
  }
  const limited = await server.call("library_search", { query: why, scope: "project", folder: "another-folder" });
  assert.doesNotMatch(limited.text, /split code fences/);
});
