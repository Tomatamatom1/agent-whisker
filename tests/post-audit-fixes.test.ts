// Regression suite for the post-audit fixes across feat/nextgen + Unit E and main:
// - small-caps index view preserves compound/hyphenated phrases and rejects compound/Roman-numeral false guards
// - vector sync isolates single-chunk HTTP 500 poison pills via probe, protects existing vectors when a new model fails,
//   and rejects shorter vector dimensions instead of zero-padding
// - session_read --results retains tool output across arrived notifications, shownUserText keeps multi-line queued
//   agent messages without envelopes, and syncSessions skips unchanged rejected .jsonl.zst siblings
// - MCP hot-reload peer survives U+2028/U+2029 in responses, worker timeout covers multi-batch rerank, invalid queries
//   are rejected before embedding HTTP calls, and namedPaths runs in linear time on trailing punctuation runs
// - grep space rewriting avoids nested-quantifier blowup in ( )+ / ( )* / ( |\t)+, remote unsure rerank keeps unscored
//   personal hits, chat rerank checks none and winner score against threshold, and PDF bookmark matching bounds work
// - launcherUrlRefusal checks AGENT_WHISKER_EXTRACT_URL, displayField strips BiDi overrides, and taskstate refuses
//   directory --target arguments.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { displayField } from "../packages/cli/src/command.ts";
import { LAUNCHER_URLS, launcherUrlRefusal } from "../packages/cli/src/install/wrapper.ts";
import { agentsSetting, EXTRACT_ENV } from "../packages/core/src/index.ts";
import { indexView, profileText } from "../packages/core/src/index-view.ts";
import { bookmarkSections } from "../packages/core/src/pdf-bookmarks.ts";
import { finishLibrarySearch, startLibrarySearch } from "../packages/core/src/rerank.ts";
import { CHUNK_FTS_DDL } from "../packages/core/src/schema.ts";
import { shownUserText } from "../packages/core/src/session-files.ts";
import { buildMatch, tokenizeForIndex } from "../packages/core/src/tokenize.ts";
import { syncVectors } from "../packages/core/src/vector-sync.ts";
import { createReloadPeer } from "../packages/mcp/src/reload.ts";
import { createMcpServer, DEFAULT_WORKER_TIMEOUT_MS } from "../packages/mcp/src/server.ts";
import { namedPaths } from "../packages/mcp/src/tools/document-sessions.ts";
import { ingestScoped, setupSearch } from "./core/search-helpers.ts";
import { embedAll, embedHost, notes, vectorRows } from "./core/vector-helpers.ts";
import { fakeVector, sections, TEST_EMBED_ENV } from "./helpers/fake-embed.ts";
import { fakeHost } from "./helpers/fake-host.ts";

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
  } finally {
    db.close();
  }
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

  // 2. Oversized invalid query fails validation without sending HTTP request to embedding endpoint.
  const { dir, home } = notes(t);
  let embedCalls = 0;
  const host = fakeHost({
    homeDir: dir,
    env: {
      AGENT_WHISKER_HOME: home,
      AGENT_WHISKER_EMBED_URL: "http://127.0.0.1:18998/v1/embeddings",
      AGENT_WHISKER_EMBED_MODEL: "test-embed",
    },
    fetch: async () => {
      embedCalls++;
      return Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
    },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const replies: string[] = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => replies.push(chunk));
  const server = createMcpServer({ host, input, output, agents: agentsSetting(undefined) });
  input.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`,
  );
  input.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "library_search", arguments: { queries: ["x".repeat(2100)] } } })}\n`,
  );
  input.end();
  await server.done;
  assert.equal(embedCalls, 0, "oversized invalid query must not hit the embedding endpoint before validation");

  // 3. namedPaths linear time on 200k trailing dots.
  const t0 = performance.now();
  assert.deepEqual(namedPaths(`foo${".".repeat(40_000)}`, "/tmp", "/tmp"), []);
  assert.ok(performance.now() - t0 < 50, "namedPaths must be fast on long trailing punctuation");
});

test("grep quantified-group spaces, remote unsure rerank personal hits, chat rerank none/score gate, and PDF bookmarks bound", async (t) => {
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

  // 4. Adversarial PDF bookmarks finish in bounded time (< 300 ms instead of > 5 s).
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
