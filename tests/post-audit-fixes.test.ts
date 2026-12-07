// Regression suite for the post-audit fixes across feat/nextgen + Unit E and main:
// - small-caps index view preserves compound/hyphenated phrases (an FTS5 adjacent phrase right after a small-caps run
//   included), rejects compound/Roman-numeral false guards, and its revision INDEX_VIEW_REV is v3
// - vector sync isolates single-chunk HTTP 500 poison pills via probe, protects existing vectors when a new model fails,
//   rejects shorter vector dimensions instead of zero-padding, and a filtered semantic scan never reads the vectors of
//   a row outside the search's documents
// - vectors.db keeps the exact length of its vectors: a 31-number batch or query against stored 32-number vectors is
//   refused, not zero-padded to the same 32 bytes, and a store of 31-number vectors pads its rows without changing
//   their length
// - session_read --results retains tool output across arrived notifications, shownUserText keeps multi-line queued
//   agent messages without envelopes, syncSessions skips unchanged rejected .jsonl.zst siblings and survives a 0-byte
//   .jsonl.zst, and an isMeta queued_command attachment is not indexed as a human prompt
// - MCP hot-reload peer survives U+2028/U+2029 in responses and the server escapes them on the wire, worker timeout
//   covers multi-batch rerank, queries and questions core refuses never reach the embedding endpoint while a blank
//   query beside one with text still embeds that one, and namedPaths runs in linear time on long punctuation runs
// - grep space rewriting avoids nested-quantifier blowup in every group a quantifier repeats more than once (( )+,
//   ( )*, ( |\t)+, ( )+?, ( ){2,}, (( ))+), chat rerank checks none and winner score against threshold, and PDF
//   bookmark matching bounds work
// - launcherUrlRefusal checks AGENT_WHISKER_EXTRACT_URL, displayField strips BiDi overrides, taskstate refuses
//   directory --target arguments, and the TUI's own search overlay passes a dash-prefixed query after -- and shows
//   the document it finds.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { displayField } from "../packages/cli/src/command.ts";
import { runCli } from "../packages/cli/src/index.ts";
import { LAUNCHER_URLS, launcherUrlRefusal } from "../packages/cli/src/install/wrapper.ts";
import { hostRunner, type Runner } from "../packages/cli/src/tui/data/call.ts";
import { runTui } from "../packages/cli/src/tui/run.ts";
import { ESC_WAIT_MS } from "../packages/cli/src/tui/term/keys.ts";
import { prepareSemantic } from "../packages/core/src/embed.ts";
import { agentsSetting, EXTRACT_ENV, openStore, type SessionRoots } from "../packages/core/src/index.ts";
import { INDEX_VIEW_REV, indexView, profileText } from "../packages/core/src/index-view.ts";
import { checkPattern } from "../packages/core/src/pattern.ts";
import { bookmarkSections } from "../packages/core/src/pdf-bookmarks.ts";
import { finishLibrarySearch, startLibrarySearch } from "../packages/core/src/rerank.ts";
import { CHUNK_FTS_DDL } from "../packages/core/src/schema.ts";
import { shownUserText } from "../packages/core/src/session-files.ts";
import { buildMatch, tokenizeForIndex } from "../packages/core/src/tokenize.ts";
import { syncVectors } from "../packages/core/src/vector-sync.ts";
import { createReloadPeer } from "../packages/mcp/src/reload.ts";
import { createMcpServer, DEFAULT_WORKER_TIMEOUT_MS } from "../packages/mcp/src/server.ts";
import { namedPaths } from "../packages/mcp/src/tools/document-sessions.ts";
import { memoryKeyStore, tempRoot } from "./cli/cli-helpers.ts";
import { ingestScoped, setupSearch } from "./core/search-helpers.ts";
import { CONCEPTS, embedAll, embedHost, notes, vectorMeta, vectorRows, vectorsPath } from "./core/vector-helpers.ts";
import { embedFetch, embedOn, embedRequests, fakeVector, sections, TEST_EMBED_ENV } from "./helpers/fake-embed.ts";
import { fakeHost } from "./helpers/fake-host.ts";
import { VirtualTerminal } from "./helpers/virtual-terminal.ts";

test("small-caps index view preserves hyphenated and adjacent phrases while indexing joined small capitals", () => {
  const doc = "W ILD G UARD T EST. R ELATED W ORK.";
  const profile = profileText(doc);
  assert.equal(profile.smallCaps, true);

  // Compound/possessive/Roman-numeral noise alone does not trip the 3-pair document guard.
  const noisy = "A POST-COMPLETION SURVEY. USER'S GUIDE. SECTION I II AND V II. A PREPRINT.";
  assert.equal(profileText(noisy).smallCaps, false);

  const db = new DatabaseSync(":memory:");
  try {
    db.exec(CHUNK_FTS_DDL);
    const chunk = "A POST-COMPLETION SURVEY ON R ELATED W ORK OVERVIEW";
    const viewed = indexView(chunk, profile);
    const { terms, pairs } = tokenizeForIndex(viewed);
    db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (1, ?, ?, '', '')").run(
      terms,
      pairs,
    );
    for (const query of ["post-completion", "RelatedWork", "work overview"]) {
      const expr = buildMatch(query);
      assert.ok(expr !== null);
      const hits = db.prepare("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ?").all(expr);
      assert.equal(hits.length, 1, `expected ${query} to match viewed chunk: ${viewed}`);
    }

    // An FTS5 adjacent phrase right after a small-caps run: the joined words are appended at the chunk's end, so
    // nothing is inserted between the run's last token and the words after it.
    const phraseChunk = "A POST-COMPLETION SURVEY ON R ELATED W ORK OVERVIEW-SECTION";
    const phraseView = indexView(phraseChunk, profile);
    assert.ok(phraseView.startsWith(phraseChunk), `the stored chunk stays a prefix of its view: ${phraseView}`);
    const phraseTokens = tokenizeForIndex(phraseView);
    db.prepare("INSERT INTO chunk_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (2, ?, ?, '', '')").run(
      phraseTokens.terms,
      phraseTokens.pairs,
    );
    const phraseHits = (query: string): number[] => {
      const expr = buildMatch(query);
      assert.ok(expr !== null);
      assert.doesNotMatch(expr, / OR | AND /, `${query} is one FTS5 phrase, not separate words: ${expr}`);
      return db
        .prepare("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY rowid")
        .all(expr)
        .map((row) => Number(row.rowid));
    };
    assert.deepEqual(phraseHits("overview-section"), [2], `expected the phrase in ${phraseView}`);
    assert.deepEqual(
      phraseHits("ork-overview-section"),
      [2],
      `expected the phrase across the run's end: ${phraseView}`,
    );
    assert.deepEqual(phraseHits("section-overview"), [], "a phrase of the same words out of order does not match");
  } finally {
    db.close();
  }
});

test("the index view's revision is v3 after the small-caps chunk-end and guard changes", () => {
  assert.equal(INDEX_VIEW_REV, "v3");
});

test("vector sync isolates a chunk-level HTTP 500 poison pill, protects existing vectors on a bad model, and rejects narrower vectors", async (t) => {
  const { dir, home, store, ids } = notes(t);
  // 1. Put a 260-chunk HTTP-500 poison document at the lexicographically first docId so plan 1 takes ONLY it.
  const firstEntry = Object.entries(ids).sort(([, a], [, b]) => (a < b ? -1 : 1))[0];
  assert.ok(firstEntry !== undefined);
  const [firstName] = firstEntry;
  ingestScoped(store, dir, "extra-healthy", "# Extra\n\nHealthy note five.\n");
  ingestScoped(store, dir, firstName, `# POISON_PILL\n\n${sections("poison", 260)}`);
  store.syncIndex();
  const poisonSettings = {
    state: "on" as const,
    url: "http://127.0.0.1:18999/v1/embeddings",
    model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL,
    maxTier: "open" as const,
    queryTemplate: "{text}",
    passageTemplate: "{title}\n{text}",
  };
  const poisonHost = fakeHost({
    homeDir: dir,
    fetch: async (_url, { body }) => {
      const parsed = JSON.parse(body) as { input: string[] };
      if (parsed.input.some((item) => item.includes("POISON"))) {
        return new Response('{"error":"nan"}', { status: 500 });
      }
      return Response.json({
        data: parsed.input.map((text, index) => ({ index, embedding: fakeVector(text) })),
      });
    },
  });
  const synced = await syncVectors(poisonHost, poisonSettings, (fn) => fn(store));
  assert.equal(synced.state, "failed");
  assert.equal(synced.embedded.documents, 4);
  assert.equal(synced.pending.documents, 1);

  // 2. Switching to a typo model that answers HTTP 404 must not wipe the already-embedded rows in vectors.db.
  const beforeSwitch = vectorRows(home).filter((r) => r.status === "embedded");
  assert.equal(beforeSwitch.length, 4);
  const deadHost = fakeHost({
    homeDir: dir,
    fetch: async () => new Response('{"error":"model not found"}', { status: 404 }),
  });
  const typoResult = await syncVectors(deadHost, { ...poisonSettings, model: "typo-missing-model" }, (fn) => fn(store));
  assert.equal(typoResult.state, "failed");
  assert.equal(vectorRows(home).filter((r) => r.status === "embedded").length, 4);

  // 3. Applying a shorter 16-number vector into the 32-dim store marks the document failed instead of zero-padding.
  const healthyName = Object.keys(ids).find((k) => k !== firstName) ?? "compost";
  const healthyId = ids[healthyName] ?? "";
  ingestScoped(store, dir, firstName, "# Recovered\n\nClean note now.\n");
  store.syncIndex();
  await embedAll(store, embedHost(dir));
  ingestScoped(store, dir, healthyName, "# Updated\n\nUpdated chain lube note.\n");
  store.syncIndex();
  const targetDoc = store
    .planVectors({
      model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL,
      passage: "{title}\n{text}",
      maxTier: "open",
    })
    .work.find((w) => w.docId === healthyId);
  assert.ok(targetDoc !== undefined);
  const narrow = [Float32Array.from({ length: 16 }, (_, i) => i + 1)];
  const applied = store.applyVectors({
    model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL,
    passage: "{title}\n{text}",
    documents: [{ scope: "user", docId: targetDoc.docId, key: targetDoc.key, vectors: narrow, shortened: false }],
  });
  assert.equal(applied.written, 0);
  assert.equal(applied.failed, 1);
  assert.match(String(vectorRows(home).find((r) => r.doc_id === targetDoc.docId)?.note), /vectors of 16 numbers/);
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

test("session_read --results keeps tool output across arrived notifications, shownUserText preserves headerless multi-line messages, and syncSessions caches rejected .zst siblings", (t) => {
  const root = mkdtempSync(join(tmpdir(), "aw-post-audit-sess-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { store } = setupSearch(t);

  // 1. shownUserText preserves first line when no <agent-message> tag and no Claude envelope line is present.
  assert.equal(
    shownUserText("claude", "user", "agent-message", "First line of findings\nSecond line of findings"),
    "First line of findings\nSecond line of findings",
  );
  assert.equal(
    shownUserText("claude", "user", "agent-message", "Another Claude session sent a message:\nActual report"),
    "Actual report",
  );
  assert.equal(
    shownUserText(
      "claude",
      "user",
      "agent-message",
      "The coordinator sent a message while you were working:\nCoordinator note",
    ),
    "Coordinator note",
  );

  // 2. session_read --results across arrived queued_command notification.
  const emptyRoots = {
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    pi: join(root, "pi"),
    antigravity: join(root, "agy"),
    dsh: join(root, "dsh"),
  };
  const claudeDir = join(emptyRoots.claude, "proj");
  const codexDir = join(emptyRoots.codex, "2026", "12", "07");
  spawnSync("mkdir", ["-p", claudeDir, codexDir, emptyRoots.pi, emptyRoots.antigravity, emptyRoots.dsh]);
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const claudeFile = join(claudeDir, `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "user",
      sessionId,
      cwd: "/work",
      timestamp: "2026-12-07T00:00:01Z",
      message: { role: "user", content: "Run the check" },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd: "/work",
      timestamp: "2026-12-07T00:00:02Z",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo ok" } }],
      },
    }),
    JSON.stringify({
      type: "attachment",
      sessionId,
      cwd: "/work",
      timestamp: "2026-12-07T00:00:03Z",
      attachment: {
        type: "queued_command",
        prompt: "<task-notification><status>completed</status><summary>bg done</summary></task-notification>",
        origin: { kind: "task-notification" },
      },
    }),
    JSON.stringify({
      type: "user",
      sessionId,
      cwd: "/work",
      timestamp: "2026-12-07T00:00:04Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "check passed output" }],
      },
    }),
  ];
  writeFileSync(claudeFile, `${lines.join("\n")}\n`);

  // 3. Codex .jsonl -> shorter .jsonl.zst sibling rejection caching.
  const codexJsonl = join(codexDir, "rollout-test.jsonl");
  const codexLines = [1, 2, 3, 4].map((n) =>
    JSON.stringify({
      timestamp: `2026-12-07T00:00:0${n}Z`,
      type: "response_item",
      payload: {
        type: "message",
        role: n % 2 === 1 ? "user" : "assistant",
        content: [{ type: n % 2 === 1 ? "input_text" : "output_text", text: `turn ${n}` }],
      },
    }),
  );
  writeFileSync(codexJsonl, `${codexLines.join("\n")}\n`);
  store.syncSessions(emptyRoots);

  const readTool = store.readSession({ session: sessionId, at: 1, before: 0, after: 0, results: true });
  const roles = "items" in readTool ? readTool.items.map((e) => e.role) : [];
  assert.deepEqual(roles, ["tool", "result"], `expected tool + result, got ${JSON.stringify(readTool)}`);

  unlinkSync(codexJsonl);
  writeFileSync(`${codexJsonl}.zst`, zstdCompressSync(Buffer.from(`${codexLines[0]}\n`, "utf8")));
  const firstShort = store.syncSessions(emptyRoots);
  assert.equal(firstShort.parsed, 1);
  const secondShort = store.syncSessions(emptyRoots);
  assert.equal(secondShort.parsed, 0, "rejected shorter .jsonl.zst sibling should not be reparsed every sync");
});

test("MCP reload peer survives U+2028/U+2029, worker timeout covers multi-batch rerank, invalid queries skip embed HTTP, and namedPaths is linear", async (t) => {
  assert.ok(DEFAULT_WORKER_TIMEOUT_MS >= 120_000, `expected >= 120s, got ${DEFAULT_WORKER_TIMEOUT_MS}`);

  // 1. Reload peer survives U+2028 and U+2029 in worker JSON response.
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    for (const line of chunk.split("\n").filter(Boolean)) {
      const msg = JSON.parse(line) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } })}\n`);
      } else if (msg.method === "tools/call") {
        stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "lineA\u2028lineB\u2029lineC" }] } })}\n`,
        );
      }
    }
  });
  const peer = createReloadPeer({ stdin, stdout, close: () => {} }, "darwin", "2025-06-18", "0.0.0", 5_000);
  t.after(() => peer.close());
  const first = (await peer.call({ name: "library_read", arguments: {} }, "")) as {
    content: { text: string }[];
  };
  assert.equal(first.content[0]?.text, "lineA\u2028lineB\u2029lineC");
  assert.equal(peer.closed, false, "worker peer must stay open after U+2028/U+2029");
  const second = await peer.call({ name: "library_read", arguments: {} }, "");
  assert.ok(second);

  // 2. namedPaths runs in linear time on a long run of dots, at the end of the text and followed by a letter.
  for (const text of [`foo${".".repeat(40_000)}`, `foo${".".repeat(40_000)}x`]) {
    const t0 = performance.now();
    assert.deepEqual(namedPaths(text, "/tmp", "/tmp"), []);
    const ms = performance.now() - t0;
    assert.ok(ms < 50, `namedPaths took ${Math.round(ms)} ms on ${text.length} characters ending in ${text.at(-1)}`);
  }
});

test("MCP server: queries and questions core refuses never reach the embedding endpoint, and U+2028/U+2029 are escaped on the wire", async (t) => {
  const { dir, home, store } = notes(t);
  const separated = ingestScoped(store, dir, "separators", "# Separators\n\nalpha\u2028beta\u2029gamma\n");
  store.syncIndex();
  const embedded: string[][] = [];
  const host = fakeHost({
    homeDir: dir,
    env: {
      AGENT_WHISKER_HOME: home,
      AGENT_WHISKER_EMBED_URL: "http://127.0.0.1:18998/v1/embeddings",
      AGENT_WHISKER_EMBED_MODEL: "test-embed",
    },
    fetch: async (_url, { body }) => {
      const sent = (JSON.parse(body) as { input: string[] }).input;
      embedded.push(sent);
      return Response.json({ data: sent.map((_, index) => ({ index, embedding: [1, 0] })) });
    },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: string[] = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => replies.push(chunk));
  const server = createMcpServer({ host, input, output, agents: agentsSetting(undefined) });
  const send = (id: number, method: string, params: unknown) =>
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  // A query over 1024 bytes, and a question over core's 4096 bytes but within 8192: both refused by core.
  send(2, "tools/call", { name: "library_search", arguments: { queries: ["x".repeat(2100)] } });
  send(3, "tools/call", { name: "library_search", arguments: { queries: ["lantern"], question: "q".repeat(5000) } });
  send(4, "tools/call", { name: "library_read", arguments: { doc: separated.docId } });
  // The control: a search core accepts does reach the endpoint, once.
  send(5, "tools/call", {
    name: "library_search",
    arguments: { queries: ["lantern"], question: "Which note is about the lantern?", rerank: false },
  });
  input.end();
  await server.done;

  const wire = replies.join("");
  type Reply = { id?: number; result?: { isError?: boolean; content?: { text: string }[] } };
  const answers = new Map(
    wire
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Reply)
      .map((reply) => [reply.id, reply.result] as const),
  );
  const textOf = (id: number): string => answers.get(id)?.content?.[0]?.text ?? "";
  assert.equal(answers.get(2)?.isError, true);
  assert.match(textOf(2), /^InvalidArgument: /u);
  assert.equal(answers.get(3)?.isError, true);
  assert.match(textOf(3), /^InvalidArgument: question must be at most 4096 bytes/u);
  assert.notEqual(answers.get(5)?.isError, true, textOf(5));
  assert.deepEqual(
    embedded,
    [["lantern", "Which note is about the lantern?"]],
    "only the accepted search reaches the embedding endpoint; the refused query and question send nothing",
  );
  assert.ok("semantic" in (JSON.parse(textOf(5)) as object), "the accepted search reports its semantic stage");

  // U+2028 and U+2029 leave the server escaped, never raw, and read back as the characters they are.
  assert.equal(answers.get(4)?.isError, undefined, textOf(4));
  assert.ok(!wire.includes("\u2028") && !wire.includes("\u2029"), "no raw U+2028 or U+2029 on the wire");
  assert.ok(wire.includes("\\u2028") && wire.includes("\\u2029"), "both are written as JSON escapes");
  assert.match((JSON.parse(textOf(4)) as { text: string }).text, /alpha\u2028beta\u2029gamma/u);
});

test("MCP server: a blank query beside one with text still embeds the one with text, and the semantic stage applies", async (t) => {
  const { dir, home, store } = notes(t);
  await embedAll(store, embedHost(dir));
  const host = embedHost(dir, { env: { AGENT_WHISKER_HOME: home } });
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: string[] = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => replies.push(chunk));
  const server = createMcpServer({ host, input, output, agents: agentsSetting(undefined) });
  const send = (id: number, method: string, params: unknown) =>
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
  // Core searches with the query that has text and leaves the blank one out, so that query is embedded alone.
  send(2, "tools/call", { name: "library_search", arguments: { queries: ["lantern", "   "], rerank: false } });
  // The controls: every query blank, and a question over core's 4096 bytes, send nothing to the endpoint.
  send(3, "tools/call", { name: "library_search", arguments: { queries: ["   "], rerank: false } });
  send(4, "tools/call", {
    name: "library_search",
    arguments: { queries: ["lantern"], question: "q".repeat(5000), rerank: false },
  });
  input.end();
  await server.done;

  type Reply = { id?: number; result?: { isError?: boolean; content?: { text: string }[] } };
  const answers = new Map(
    replies
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Reply)
      .map((reply) => [reply.id, reply.result] as const),
  );
  const textOf = (id: number): string => answers.get(id)?.content?.[0]?.text ?? "";
  assert.notEqual(answers.get(2)?.isError, true, textOf(2));
  const mixed = JSON.parse(textOf(2)) as { semantic?: { applied: boolean } };
  assert.equal(mixed.semantic?.applied, true, textOf(2));
  assert.equal(answers.get(4)?.isError, true, textOf(4));
  assert.deepEqual(
    embedRequests(host).map((request) => request.input),
    [["lantern"]],
    "the mixed search embeds its query with text; the blank and the refused searches send nothing",
  );
});

test("grep quantified-group spaces, chat rerank none/score gate, and PDF bookmarks bound", async (t) => {
  const { dir, store } = setupSearch(t);
  ingestScoped(
    store,
    dir,
    "open-1",
    `# Open One\n\nlantern unrelated alpha\na${" ".repeat(26)}c\nkey${" ".repeat(26)}x\n`,
  );
  ingestScoped(store, dir, "open-2", "# Open Two\n\nlantern unrelated beta\na   b\nkey   =\n  \t end\n");

  // 1. Grep space rewrite inside quantified groups stays linear and matches whitespace runs.
  const t0 = performance.now();
  for (const pattern of ["a( )+b", "key( )*=", "( |\\t)+end"]) {
    const found = store.grep({ scopes: ["user"], maxTier: "open", pattern });
    assert.equal(found.matched, 1, `expected ${pattern} to match open-2`);
  }
  assert.ok(performance.now() - t0 < 100, "grep quantified space groups must not backtrack exponentially");

  // 2. Chat rerank with high none / low winner score is marked unsure instead of boosting score-5 passage to 0.5.
  const chatHost = fakeHost({
    homeDir: dir,
    env: {
      AGENT_WHISKER_RERANK_URL: "http://127.0.0.1:18997/v1/chat/completions",
      AGENT_WHISKER_RERANK_MODEL: "chat-judge",
      AGENT_WHISKER_RERANK_LOCAL: "1",
    },
    fetch: async (_url, { body }) => {
      const msg = (JSON.parse(body) as { messages: { content: string }[] }).messages[1]?.content ?? "";
      const tag = /^\[([0-9a-f]{4})\]/mu.exec(msg)?.[1] ?? "";
      return Response.json({
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: {
              role: "assistant",
              content: JSON.stringify({ best: tag, none: 95, scores: { [tag]: 5 } }),
            },
          },
        ],
      });
    },
  });
  const gatedChat = await finishLibrarySearch(
    startLibrarySearch(store, { scopes: ["user"], maxTier: "personal", queries: ["lantern"] }, chatHost.env),
    chatHost,
  );
  assert.ok("hits" in gatedChat);
  assert.equal(gatedChat.confident, false);
  assert.deepEqual(gatedChat.hits, []);

  // 3. Adversarial PDF bookmarks finish in bounded time (< 300 ms instead of > 5 s).
  const pageText = "a\n".repeat(20_000);
  const outlines = Array.from({ length: 20 }, (_, i) => ({
    title: `${"a".repeat(3_999)}b${i}`,
    destpageposfrom1: 1,
    kids: [],
  }));
  const tb = performance.now();
  const sections = bookmarkSections(pageText, outlines);
  assert.equal(sections.length, 20);
  assert.ok(performance.now() - tb < 300, `bookmarkSections took ${Math.round(performance.now() - tb)} ms`);
});

test("grep writes one \\s for a space-only branch of any group a quantifier repeats more than once, through wrapper groups", (t) => {
  // Each shape once wrote \s+ inside a repeated group, and took seconds (doubling per space) on a run with no match.
  const stuck = `a${" ".repeat(26)}c`;
  const run = (regex: RegExp, text: string) => new RegExp(regex.source, regex.flags).test(text);
  const shapes = [
    "a( )+?b",
    "a( ){2,}b",
    "a(( ))+b",
    "a( )*?b",
    "a( ){2,}?b",
    "a( ){1,30}b",
    "a(?:( )|\\t)+?b",
    "a((( ))){2,}b",
    "a(( )?)+b",
    "a(x|( ))+b",
  ];
  for (const pattern of shapes) {
    const regex = checkPattern({ pattern });
    const t0 = performance.now();
    const found = run(regex, stuck);
    const ms = performance.now() - t0;
    assert.equal(found, false, `${pattern} must not match ${JSON.stringify(stuck)}`);
    assert.ok(ms < 50, `${pattern} (${regex.source}) took ${Math.round(ms)} ms on 26 spaces without a match`);
    assert.equal(run(regex, "a   b"), true, `${pattern} (${regex.source}) must match three spaces`);
    assert.equal(run(regex, "a \n\t b"), true, `${pattern} (${regex.source}) must match mixed whitespace`);
  }
  assert.equal(checkPattern({ pattern: "a(( ))+b" }).source, "a((\\s))+b");
  assert.equal(checkPattern({ pattern: "a(?:( )|\\t)+?b" }).source, "a(?:(\\s)|\\t)+?b");
  assert.equal(checkPattern({ pattern: "a((( ))){2,}b" }).source, "a(((\\s))){2,}b");

  // A bounded repeat counts whitespace characters, as a quantified space does (' {2}' is exactly two).
  assert.equal(run(checkPattern({ pattern: "a( ){2}b" }), "a \tb"), true);
  assert.equal(run(checkPattern({ pattern: "a( ){2}b" }), "a   b"), false);
  // A group repeated at most once, or a branch with more than spaces, keeps the space as any run of whitespace.
  for (const pattern of ["a( )b", "a( )?b", "a( ){1}b", "a( ){0,1}b", "a(x )+b", "a( |x)?b"]) {
    const regex = checkPattern({ pattern });
    assert.match(regex.source, /\\s\+/u, `${pattern} keeps \\s+: ${regex.source}`);
  }
  assert.equal(run(checkPattern({ pattern: "a( )?b" }), "a   b"), true);
  assert.equal(run(checkPattern({ pattern: "a(x )+b" }), "ax   x \n b"), true);

  // The same shapes through store.grep: only the note with "a   b" matches, and quickly.
  const { dir, store } = setupSearch(t);
  ingestScoped(store, dir, "stuck", `# Stuck\n\n${stuck}\n`);
  ingestScoped(store, dir, "spaced", "# Spaced\n\na   b\n");
  const t0 = performance.now();
  for (const pattern of ["a( )+?b", "a( ){2,}b", "a(( ))+b"]) {
    const found = store.grep({ scopes: ["user"], maxTier: "open", pattern });
    assert.equal(found.matched, 1, `expected ${pattern} to match only the spaced note`);
  }
  assert.ok(performance.now() - t0 < 300, "grep of quantified space groups must not backtrack exponentially");
});

test("sessions: a 0-byte .jsonl.zst neither crashes a sync nor makes a session, and an isMeta queued_command is not a human prompt", (t) => {
  const root = mkdtempSync(join(tmpdir(), "aw-post-audit-zero-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { store } = setupSearch(t);
  const roots: SessionRoots = {
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    pi: join(root, "pi"),
    antigravity: join(root, "agy"),
    dsh: join(root, "dsh"),
  };
  for (const path of Object.values(roots)) mkdirSync(path, { recursive: true });

  // 1. A 0-byte compressed Codex rollout.
  const codexDir = join(roots.codex, "2026", "12", "07");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "rollout-2026-12-07T00-00-00-empty.jsonl.zst"), Buffer.alloc(0));
  const synced = store.syncSessions(roots);
  assert.equal(synced.parsed, 0, JSON.stringify(synced));
  const status = store.sessionStatus();
  assert.ok(status.present);
  assert.equal(status.harnesses.find((row) => row.harness === "codex")?.sessions, 0);
  assert.equal(store.syncSessions(roots).parsed, 0, "a second sync over the same empty file stays quiet");

  // 2. A Claude Code queued_command attachment marked isMeta, with no origin, is the program's, not a person's prompt.
  const sessionId = "22222222-3333-4444-5555-666666666666";
  const claudeDir = join(roots.claude, "-work");
  mkdirSync(claudeDir, { recursive: true });
  const base = { sessionId, cwd: "/work" };
  const lines = [
    {
      ...base,
      type: "assistant",
      timestamp: "2026-12-07T00:00:01Z",
      message: { role: "assistant", content: [{ type: "text", text: "Working on the visible answer." }] },
    },
    {
      ...base,
      type: "attachment",
      timestamp: "2026-12-07T00:00:02Z",
      attachment: { type: "queued_command", prompt: "internal meta text", commandMode: "prompt", isMeta: true },
    },
    {
      ...base,
      type: "attachment",
      timestamp: "2026-12-07T00:00:03Z",
      attachment: { type: "queued_command", prompt: "typed while busy", commandMode: "prompt" },
    },
  ];
  writeFileSync(join(claudeDir, `${sessionId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  store.syncSessions(roots);
  const read = store.readSession({ session: sessionId, whole: true });
  const users = read.items.filter((item) => item.role === "user");
  assert.deepEqual(
    users.map((item) => item.text),
    ["typed while busy"],
    "the control prompt without isMeta is kept; the isMeta one is dropped",
  );
  assert.equal(store.grepSessions({ pattern: "internal meta text" }).sessions.length, 0);
});

test("a folder-filtered semantic search never reads the vectors of a row outside its documents", async (t) => {
  const { dir, home, store } = setupSearch(t);
  ingestScoped(store, dir, "lantern", "# Lantern\n\nTrim the lantern wick before every use.\n", { folder: "kept" });
  const other = ingestScoped(store, dir, "lantern-gate", "# Gate lantern\n\nThe lantern hangs by the gate.\n", {
    folder: "other",
  });
  store.syncIndex();
  const host = embedHost(dir);
  await embedAll(store, host);
  const semantic = await prepareSemantic(host, { queries: ["lantern"] });
  assert.ok(semantic !== undefined && "vector" in semantic);
  const query = { scopes: ["user"], maxTier: "open" as const, queries: ["lantern"], semantic };
  assert.deepEqual(store.search({ ...query, folder: "kept" }).semantic, { applied: true, candidates: 1 });

  // Give the other folder's row a 64 KiB blob that spills onto overflow pages, then break that chain in the file: the
  // row's other columns stay readable, and only reading its vectors fails.
  const fill = 0xa5;
  const db = new DatabaseSync(vectorsPath(home));
  try {
    db.prepare("UPDATE doc_vectors SET vectors = ? WHERE doc_id = ?").run(
      new Uint8Array(65_536).fill(fill),
      other.docId,
    );
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  const fd = openSync(vectorsPath(home), "r+");
  let broken = 0;
  try {
    const pageSize = 4096;
    const page = Buffer.alloc(pageSize);
    for (let at = 0; at < statSync(vectorsPath(home)).size && broken === 0; at += pageSize) {
      readSync(fd, page, 0, pageSize, at);
      if (page.subarray(4).every((byte) => byte === fill)) {
        writeSync(fd, Buffer.from([0x7f, 0xff, 0xff, 0xf0]), 0, 4, at);
        broken++;
      }
    }
  } finally {
    closeSync(fd);
  }
  assert.equal(broken, 1, "premise: an overflow page of the other row's blob was found and broken");
  const check = new DatabaseSync(vectorsPath(home), { readOnly: true });
  try {
    assert.throws(
      () => check.prepare("SELECT vectors FROM doc_vectors WHERE doc_id = ?").get(other.docId),
      /malformed/u,
    );
    assert.equal(
      check.prepare("SELECT count(*) AS n FROM doc_vectors WHERE status = 'embedded'").get()?.n,
      2,
      "premise: the rows themselves still read",
    );
  } finally {
    check.close();
  }

  // A fresh handle (no quick_check, no cached pages), as the MCP server opens one.
  const fresh = openStore({ home, check: false, yieldCheck: false });
  try {
    assert.deepEqual(fresh.search({ ...query, folder: "kept" }).semantic, { applied: true, candidates: 1 });
    // The control: once the broken row is one of the search's documents, the scan reads it and cannot apply.
    const all = fresh.search(query).semantic;
    assert.ok(
      all !== undefined && !all.applied,
      `expected the unfiltered scan to hit the broken blob: ${JSON.stringify(all)}`,
    );
  } finally {
    fresh.close();
  }
});

test("the TUI's search overlay itself puts -- before a dash-prefixed query and shows the document it finds", {
  timeout: 60_000,
}, async (t) => {
  const root = tempRoot(t);
  const homeDir = join(root, "home");
  mkdirSync(homeDir, { recursive: true });
  const keyStore = memoryKeyStore();
  const host = fakeHost({
    homeDir,
    env: {
      AGENT_WHISKER_RERANK: "off",
      AGENT_WHISKER_TUI_AMBIGUOUS: "narrow",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
    },
  });
  assert.equal(await runCli(["init"], host, { keyStore }), 0, host.stderr.join(""));
  const note = join(homeDir, "dash.md");
  writeFileSync(note, "# Flagged lexicon\n\nThe -dashquery flag is a word here.\n");
  assert.equal(await runCli(["ingest", note, "--scope", "user"], host, { keyStore }), 0, host.stderr.join(""));

  // The real runner, wrapped to record the argv the interface hands it (before the runner adds --json and --cwd).
  const real = hostRunner(host, (argv, inner) => runCli(argv, inner, { keyStore }), "/nowhere/taskstate", homeDir);
  const calls: string[][] = [];
  const runner: Runner = {
    cli: (argv) => {
      calls.push([...argv]);
      return real.cli(argv);
    },
    taskstate: (argv, json) => real.taskstate(argv, json),
  };
  const vt = new VirtualTerminal(100, 30);
  const done = runTui({
    tty: vt,
    runner,
    env: host.env,
    homeDir,
    home: join(homeDir, ".agent-whisker"),
    page: "tasks",
    timers: {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    },
    now: () => Date.now(),
    err: () => {},
  });
  t.after(async () => {
    vt.hungUp = false;
    vt.type("\x03");
    await done;
  });
  await vt.settle();

  // Ctrl+K opens the search overlay; the title is nowhere on screen before the query is typed.
  vt.type("\x0b");
  await vt.settle();
  assert.match(vt.screen(), /search as an agent sees/u);
  assert.doesNotMatch(vt.screen(), /Flagged lexicon/u);
  vt.type("-dashquery");
  await vt.waitFor(/Flagged lexicon/u);

  const searched = calls.filter((argv) => argv.includes("-dashquery"));
  assert.ok(searched.length > 0, JSON.stringify(calls));
  for (const argv of searched) {
    assert.deepEqual(argv, ["search", "--limit", "10", "--no-rerank", "--", "-dashquery"], "the interface added --");
  }
  assert.match(vt.screen(), /Flagged lexicon/u);

  // Esc clears the query, Esc again closes the overlay, then q quits.
  for (const key of ["\x1b", "\x1b"]) {
    vt.type(key);
    await vt.settle(ESC_WAIT_MS + 150);
  }
  vt.type("q");
  assert.equal(await done, 0);
});

test("CLI launcher refuses credentials in AGENT_WHISKER_EXTRACT_URL, displayField strips BiDi overrides, and taskstate rejects directory --target", (t) => {
  // 1. EXTRACT_ENV.url credential refusal.
  assert.ok(LAUNCHER_URLS.some((u) => u.name === EXTRACT_ENV.url));
  const host = fakeHost({
    homeDir: "/Users/test",
    env: { [EXTRACT_ENV.url]: "https://extract.example/v1/chat?api_key=sk-secret" },
  });
  const refusal = launcherUrlRefusal(host, {}, "/Users/test/.local/bin/agent-whisker");
  assert.ok(refusal !== null);
  assert.match(refusal.detail, /AGENT_WHISKER_EXTRACT_URL/);
  assert.doesNotMatch(refusal.detail, /sk-secret/);

  // 2. displayField strips Unicode BiDi override characters.
  assert.equal(displayField("report\u202Etxt.exe\u2066"), "report?txt.exe?");

  // 3. taskstate run --target <dir> refuses non-regular files.
  const dir = mkdtempSync(join(tmpdir(), "aw-ts-dir-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const taskstateBin = join(process.cwd(), "packages", "claude-plugin", "bin", "taskstate");
  const openRes = spawnSync(process.execPath, [taskstateBin, "open", "test target dir"], {
    cwd: dir,
    env: { ...process.env, AGENT_WHISKER_TASK_HOME: join(dir, "state") },
    encoding: "utf8",
  });
  assert.equal(openRes.status, 0, openRes.stderr);
  const expRes = spawnSync(process.execPath, [taskstateBin, "expect", "check file"], {
    cwd: dir,
    env: { ...process.env, AGENT_WHISKER_TASK_HOME: join(dir, "state") },
    encoding: "utf8",
  });
  assert.equal(expRes.status, 0, expRes.stderr);
  const eid = expRes.stdout.trim();
  const runRes = spawnSync(process.execPath, [taskstateBin, "run", "--for", eid, "--target", dir, "--", "true"], {
    cwd: dir,
    env: { ...process.env, AGENT_WHISKER_TASK_HOME: join(dir, "state") },
    encoding: "utf8",
  });
  assert.notEqual(runRes.status, 0, "directory --target must fail instead of recording sha256: null");
});
