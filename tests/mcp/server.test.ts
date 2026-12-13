// Protocol-client tests for MCP methods/tools, permissions, roots waiting, and aggregate transport limits.
// Use synthetic directories and bounded subprocesses; pass platforms explicitly for URI rules.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, type Readable, Writable } from "node:stream";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { agentsSetting, initStore } from "../../packages/core/src/index.ts";
import { createMcpServer } from "../../packages/mcp/src/index.ts";
import { fileUriToPath } from "../../packages/mcp/src/roots.ts";
import { TOOL_DEFINITIONS } from "../../packages/mcp/src/tools/definitions.ts";
import { dirAt, fileAt, tempRoot } from "../cli/cli-helpers.ts";
import { exclusiveAvailable, startChild } from "../core/store-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import {
  activeTimers,
  assertAllProtocol,
  assertNoTimerLeft,
  connect,
  library,
  type Message,
  NOT_A_STORE_TEXT,
  sleep,
  startServer,
  type ToolOutcome,
  toolOutcome,
  WAIT_MS,
  within,
  withStore,
} from "./mcp-helpers.ts";

/** Frozen read-only tool definitions, checked for names, descriptions, and parameters. */
const FROZEN = JSON.parse(readFileSync(join(import.meta.dirname, "tool-definitions.json"), "utf8")) as unknown[];

const TOOLS_LIST_BYTES = 9642;
const TOOLS_LIST_BUDGET = Math.ceil(TOOLS_LIST_BYTES / 256) * 256;

/** Codex compacts an input schema over 5000 bytes, starting by dropping its field descriptions. */
const CODEX_SCHEMA_MAX_BYTES = 5000;

/** The agent list the servers this file starts by hand are given: every program, as the CLI gives it with none set. */
const EVERY_PROGRAM = agentsSetting(undefined);

// Lazy clients may load only parameter schemas; every field needs its own nonempty description.
test("every tool input property has a nonempty description", () => {
  for (const tool of TOOL_DEFINITIONS) {
    for (const [name, property] of Object.entries(tool.inputSchema.properties)) {
      assert.ok(
        "description" in property && typeof property.description === "string" && property.description.trim(),
        `${tool.name}.${name}`,
      );
    }
  }
});

// Codex asks before every call of a tool that does not declare readOnlyHint, and refuses it under the approval policy
// never (requires_mcp_tool_approval in codex-rs/core/src/mcp_tool_call.rs); every tool here only reads.
test("every tool declares that it only reads", () => {
  for (const tool of TOOL_DEFINITIONS) assert.deepEqual(tool.annotations, { readOnlyHint: true }, tool.name);
});

/** Maximum transport line length: 1 MiB. */
const MAX_LINE = 1024 * 1024;

/** Set of document IDs in search hits. */
function hitDocs(outcome: ToolOutcome): string[] {
  assert.equal(outcome.isError, false, outcome.text);
  const value = outcome.value as { hits: { doc: string }[] };
  return [...new Set(value.hits.map((hit) => hit.doc))].sort();
}

/** Catalog document IDs in response order. */
function catalogDocs(outcome: ToolOutcome): string[] {
  assert.equal(outcome.isError, false, outcome.text);
  return (outcome.value as { documents: { doc: string }[] }).documents.map((entry) => entry.doc);
}

/** Requires protocol error code and optionally response ID; request() already matches IDs. */
function assertProtocolError(answer: Message, code: number, id?: string | null): void {
  if (id !== undefined)
    assert.equal(answer.id, id, `the error answers ${JSON.stringify(id)}: ${JSON.stringify(answer)}`);
  assert.equal("result" in answer, false, `expected error ${code}, got a result: ${JSON.stringify(answer)}`);
  const error = answer.error as { code: number; message: string };
  assert.equal(error.code, code, `expected error ${code}: ${JSON.stringify(answer)}`);
  assert.equal(typeof error.message, "string");
}

/** A file's file:// URI. */
function uri(path: string): string {
  return pathToFileURL(path).href;
}

// Check handshake negotiation: echo four supported versions, otherwise default to 2025-11-25;
// Before initialize, ping works but tools return -32002.
// ping returns {}; list exposes the seven tools; unknown methods/tools return -32601/-32602.
// Ignore unknown notifications and unmatched responses without emitting output.
// Invalid JSON, oversized lines, batches, and invalid jsonrpc return their prescribed errors and allow recovery;
// invalid IDs become null except valid IDs on invalid-jsonrpc requests.
// Exercise split messages/multibyte characters and multiple messages per write.
// Unexpected host.cwd failure returns -32603 and logs once, then continues.
// EOF resolves done; stdout contains only JSON-RPC while startup Node/home diagnostics go to host.err.
// Reinitialization is an implementation choice: -32600 without changing negotiation.
test("the server speaks the protocol line by line and survives malformed lines", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");

  // Echo each supported version; unknown or omitted versions default to 2025-11-25.
  const cases: [string | undefined, string][] = [
    ["2025-11-25", "2025-11-25"],
    ["2025-06-18", "2025-06-18"],
    ["2025-03-26", "2025-03-26"],
    ["2024-11-05", "2024-11-05"],
    ["2099-01-01", "2025-11-25"],
    [undefined, "2025-11-25"],
  ];
  for (const [asked, expected] of cases) {
    const host = fakeHost({ homeDir });
    const client = startServer(t, host);
    const params = asked === undefined ? { capabilities: {} } : { protocolVersion: asked, capabilities: {} };
    const answer = await client.request("initialize", params);
    const result = answer.result as Record<string, unknown>;
    assert.deepEqual(Object.keys(result), ["protocolVersion", "capabilities", "serverInfo", "instructions"]);
    assert.equal(result.protocolVersion, expected, `the client asked for ${asked}`);
    assert.deepEqual(result.capabilities, { tools: { listChanged: true } });
    const serverInfo = result.serverInfo as { name: string; version: string };
    assert.equal(serverInfo.name, "agent-whisker");
    assert.equal(typeof serverInfo.version, "string");
    await client.end();
    assertAllProtocol(client);
  }

  const host = fakeHost({ homeDir });
  const client = startServer(t, host);
  const home = join(homeDir, ".agent-whisker");
  // Startup diagnostics on host.err include Node path/version and store home.
  const startLine = host.stderr.join("");
  assert.ok(startLine.includes(host.execPath), `the start line names the node: ${startLine}`);
  assert.ok(startLine.includes(host.nodeVersion), `the start line names the node version: ${startLine}`);
  assert.ok(startLine.includes(home), `the start line names the data directory: ${startLine}`);
  assert.match(startLine, /^[^\n]+\n$/, "one line");
  assert.deepEqual(host.stdout, [], "the server never writes through host.out");

  // Before initialization ping works; other requests return -32002.
  assert.deepEqual((await client.request("ping")).result, {});
  assertProtocolError(await client.request("tools/list"), -32002);
  assertProtocolError(await client.request("tools/call", { name: "library_catalog", arguments: {} }), -32002);

  await client.initialize();
  assert.deepEqual((await client.request("ping")).result, {});
  const tools = (await client.request("tools/list")).result as { tools: { name: string }[] };
  assert.deepEqual(
    tools.tools.map((tool) => tool.name),
    [
      "library_search",
      "library_read",
      "library_catalog",
      "session_search",
      "session_read",
      "library_grep",
      "session_grep",
    ],
  );
  assertProtocolError(await client.request("resources/list"), -32601);
  assertProtocolError(await client.request("tools/call", { name: "recall", arguments: {} }), -32602);
  // The library tools were renamed before release without aliases: the old names are unknown tools.
  // The answer names the tools that exist, so a client holding an old name can correct itself.
  for (const name of ["search", "read", "catalog"]) {
    const answer = await client.request("tools/call", { name, arguments: {} });
    assertProtocolError(answer, -32602);
    const message = (answer.error as { message: string }).message;
    assert.ok(message.startsWith(`Invalid params: unknown tool "${name}"`), message);
    assert.ok(
      TOOL_DEFINITIONS.every((tool) => message.includes(tool.name)),
      message,
    );
  }
  assertProtocolError(await client.request("tools/call", { arguments: {} }), -32602);

  // Reinitialization returns -32600 without changing the first negotiation.
  assertProtocolError(await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} }), -32600);

  // Ignore unknown notifications/unmatched responses; the next output must be the next ping response.
  let before = client.messages.length;
  client.notify("notifications/no-such-thing", { x: 1 });
  client.send({ jsonrpc: "2.0", id: "roots-99", result: { roots: [] } });
  client.send({ jsonrpc: "2.0", id: 12345, error: { code: -1, message: "nobody asked" } });
  client.send({ jsonrpc: "2.0", id: "after-ignored", method: "ping" });
  await client.response("after-ignored");
  assert.equal(client.messages.length, before + 1, "notifications and stray responses are not answered");

  // Invalid JSON returns -32700 with null ID, then processing continues.
  const errorsAt = () => client.messages.filter((message) => message.id === null);
  client.write("this is not json\n");
  client.send({ jsonrpc: "2.0", id: "after-garbage", method: "ping" });
  await client.response("after-garbage");
  assertProtocolError(errorsAt()[0] as Message, -32700, null);

  // Invalid UTF-8 also returns -32700.
  client.write(Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]));
  client.send({ jsonrpc: "2.0", id: "after-bytes", method: "ping" });
  await client.response("after-bytes");
  assertProtocolError(errorsAt()[1] as Message, -32700, null);

  // Batch requests return -32600 without executing their pings.
  client.write(`${JSON.stringify([{ jsonrpc: "2.0", id: "in-batch", method: "ping" }])}\n`);
  client.send({ jsonrpc: "2.0", id: "after-batch", method: "ping" });
  await client.response("after-batch");
  assertProtocolError(errorsAt()[2] as Message, -32600, null);
  assert.equal(
    client.messages.some((message) => message.id === "in-batch"),
    false,
  );

  // Nonobjects/invalid jsonrpc return -32600; preserve a valid ID for invalid jsonrpc.
  client.write("42\n");
  client.send({ jsonrpc: "1.0", id: "old-version", method: "ping" });
  assertProtocolError(await client.response("old-version"), -32600, "old-version");
  client.send({ jsonrpc: "2.0", id: "after-wrong", method: "ping" });
  await client.response("after-wrong");
  assertProtocolError(errorsAt()[3] as Message, -32600, null);

  // Exactly 1 MiB including ping padding is accepted; one extra byte returns -32600/null, then processing continues.
  // Write in 64 KiB chunks to require byte-stream framing independent of write boundaries.
  const writeInChunks = (bytes: Buffer) => {
    for (let at = 0; at < bytes.length; at += 65_536) client.write(bytes.subarray(at, at + 65_536));
  };
  const padded = (id: string, size: number) => {
    const message = JSON.stringify({ jsonrpc: "2.0", id, method: "ping" });
    return Buffer.from(`${message}${" ".repeat(size - Buffer.byteLength(message))}\n`);
  };
  writeInChunks(padded("exactly-1mib", MAX_LINE));
  assert.deepEqual((await client.response("exactly-1mib")).result, {});
  writeInChunks(padded("one-byte-over", MAX_LINE + 1));
  // One 3 MiB line without interior newlines produces only one -32600.
  writeInChunks(Buffer.alloc(3 * MAX_LINE, 0x61));
  client.write("\n");
  client.send({ jsonrpc: "2.0", id: "after-long", method: "ping" });
  await client.response("after-long");
  assert.equal(
    client.messages.some((message) => message.id === "one-byte-over"),
    false,
  );
  const longErrors = errorsAt().slice(4);
  assert.equal(longErrors.length, 2, `two over-long lines, two errors: ${JSON.stringify(longErrors)}`);
  for (const error of longErrors) assertProtocolError(error, -32600, null);

  // Split a message and a multibyte character across writes; preserve the response ID.
  const split = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: "中文", method: "ping" })}\n`);
  const cut = split.indexOf(Buffer.from("中")) + 1;
  client.write(split.subarray(0, 5));
  await sleep(5);
  client.write(split.subarray(5, cut));
  await sleep(5);
  client.write(split.subarray(cut));
  assert.deepEqual((await client.response("中文")).result, {});

  // Multiple messages in one chunk receive ordered responses.
  before = client.messages.length;
  client.write(
    ["a", "b", "c"].map((id) => `${JSON.stringify({ jsonrpc: "2.0", id: `many-${id}`, method: "ping" })}\n`).join(""),
  );
  await client.response("many-c");
  assert.deepEqual(
    client.messages.slice(before).map((message) => message.id),
    ["many-a", "many-b", "many-c"],
  );

  // Throwing host.cwd produces -32603 and one log line; keep reading afterward.
  const brokenHost = Object.defineProperty({ ...fakeHost({ homeDir }) }, "cwd", {
    get() {
      throw new Error("cwd exploded");
    },
  });
  const broken = startServer(t, brokenHost);
  await broken.initialize();
  assertProtocolError(await broken.request("tools/call", { name: "library_catalog", arguments: {} }), -32603);
  assert.deepEqual((await broken.request("ping")).result, {});
  assert.ok(
    brokenHost.stderr.some((line) => line.includes("cwd exploded")),
    `the unexpected error is logged: ${brokenHost.stderr.join("")}`,
  );
  await broken.end();
  assertAllProtocol(broken);

  // EOF resolves done; output contains protocol messages only.
  await client.end();
  assertAllProtocol(client);
  assert.deepEqual(host.stdout, []);
  assert.equal(existsSync(home), false, "no tool call ran, and nothing created the data directory");
});

// No scope searches another registered project; the remedy, to run from that project's directory, is said where a
// model fills scope, the one place left that says the rule.
test("library_search's scope field says no scope searches another project and how to search one", () => {
  const search = TOOL_DEFINITIONS.find((tool) => tool.name === "library_search");
  const scope = (search?.inputSchema.properties as Record<string, { description: string }> | undefined)?.scope;
  assert.match(scope?.description ?? "", /never other registered projects/);
  assert.match(scope?.description ?? "", /run from that project's directory/);
});

test("a single query comes first in both search tools and surveys keep reranking on", () => {
  for (const name of ["library_search", "session_search"]) {
    const tool = TOOL_DEFINITIONS.find((tool) => tool.name === name);
    assert.ok(tool);
    const { inputSchema } = tool;
    assert.equal(Object.keys(inputSchema.properties)[0], "query");
    assert.equal((inputSchema.properties as Record<string, { type: string }>).query?.type, "string");
    assert.ok(!("required" in inputSchema), "query needs no second field");
  }
  const search = TOOL_DEFINITIONS.find((tool) => tool.name === "library_search");
  assert.ok(search);
  const { properties } = search.inputSchema;
  assert.doesNotMatch(search.description, /rerank: false/);
  assert.match(properties.rerank.description, /confident: false/);
  assert.match(properties.group.description, /matching documents/);
});

// Match the frozen tools/list result both structurally and with JSON.stringify to preserve key order;
// serialized bytes must fit the tool-definition token/size budget, with actual bytes in assertion diagnostics.
test("the tool definitions match the frozen copy and stay within the size budget", async (t: TestContext) => {
  const root = tempRoot(t);
  const client = startServer(t, fakeHost({ homeDir: dirAt(root, "home") }));
  await client.initialize();
  const answer = await client.request("tools/list");
  const result = answer.result as { tools: unknown[] };
  assert.deepEqual(Object.keys(result), ["tools"]);
  assert.deepEqual(result.tools, FROZEN);
  assert.equal(JSON.stringify(result.tools), JSON.stringify(FROZEN), "the keys are in the frozen order");
  const bytes = Buffer.byteLength(JSON.stringify(result));
  assert.ok(bytes <= TOOLS_LIST_BUDGET, `tools/list is ${bytes} bytes, over the budget of ${TOOLS_LIST_BUDGET}`);
  t.diagnostic(`tools/list result: ${bytes} bytes (budget ${TOOLS_LIST_BUDGET})`);
  assert.equal(
    bytes,
    TOOLS_LIST_BYTES,
    `tools/list result is ${bytes} bytes; review the schema before updating TOOLS_LIST_BYTES`,
  );
  assert.equal(TOOLS_LIST_BUDGET, Math.ceil(bytes / 256) * 256, "budget is the smallest covering 256-byte multiple");
  for (const tool of result.tools as { name: string; inputSchema: unknown }[]) {
    const schema = Buffer.byteLength(JSON.stringify(tool.inputSchema));
    assert.ok(schema < CODEX_SCHEMA_MAX_BYTES, `${tool.name} input schema is ${schema} bytes`);
  }
  await client.end();
  assertAllProtocol(client);
});

// A client's first root overrides process cwd: search/catalog expose that project plus user, never the cwd project.
// Without roots capability never request roots and use cwd; invalid/non-file first roots or empty lists also use cwd,
// even when a later root is valid. list_changed changes later calls' project.
// Outside projects return project=null with a user-scope-only hint and only user data.
// Read search hits whole, by section/interval, and through truncation continuations; page catalog and filter kind.
test("the project comes from the client's root, and from the working directory when there are no roots", async (t: TestContext) => {
  const lib = library(t);
  const { alpha, beta, user } = lib;
  const alphaView = { id: alpha.projectId, name: "alpha" };
  const betaView = { id: beta.projectId, name: "beta" };

  // Root B overrides working directory A.
  const rooted = startServer(t, lib.host(alpha.dir));
  await rooted.initialize({ roots: true });
  const request = await rooted.rootsRequest(1);
  assert.deepEqual(request, { jsonrpc: "2.0", id: "roots-1", method: "roots/list" });
  rooted.answerRoots("roots-1", [uri(beta.dir)]);
  const fromRoot = await rooted.call("library_search", { queries: ["lantern"] });
  assert.deepEqual((fromRoot.value as { project: unknown }).project, betaView);
  assert.deepEqual(hitDocs(fromRoot), [beta.docs.guide, user.global].sort());
  assert.equal("hint" in (fromRoot.value as object), false, "no hint when there is a project");
  const catalogFromRoot = await rooted.call("library_catalog", {});
  assert.deepEqual((catalogFromRoot.value as { project: unknown }).project, betaView);
  assert.deepEqual(catalogDocs(catalogFromRoot).sort(), [beta.docs.guide, user.global].sort());
  assert.deepEqual((catalogFromRoot.value as { scope: string[] }).scope, [`project:${beta.projectId}`, "user"]);
  assert.equal((catalogFromRoot.value as { total: number }).total, 2);
  assert.equal((catalogFromRoot.value as { complete: boolean }).complete, true);
  const page = (await rooted.call("library_catalog", { limit: 1 })).value as {
    total: number;
    complete: boolean;
    next: string;
  };
  assert.equal(page.total, 2);
  assert.equal(page.complete, false);
  const end = (await rooted.call("library_catalog", { limit: 1, after: page.next })).value as {
    total: number;
    complete: boolean;
  };
  assert.equal(end.total, 2);
  assert.equal(end.complete, true);

  // list_changed requests roots-2; subsequent calls switch to A.
  rooted.notify("notifications/roots/list_changed");
  await rooted.rootsRequest(2);
  rooted.answerRoots("roots-2", [uri(alpha.dir)]);
  const changed = await rooted.call("library_search", { queries: ["aardvark"] });
  assert.deepEqual((changed.value as { project: unknown }).project, alphaView);
  assert.deepEqual(hitDocs(changed), [alpha.docs.guide, alpha.docs.notes].sort());
  await rooted.end();
  assertAllProtocol(rooted);

  // Without roots capability never request roots; use host.cwd A.
  const plain = startServer(t, lib.host(alpha.dir));
  await plain.initialize();
  const fromCwd = await plain.call("library_search", { queries: ["lantern"] });
  assert.deepEqual((fromCwd.value as { project: unknown }).project, alphaView);
  assert.deepEqual(hitDocs(fromCwd), [alpha.docs.guide, alpha.docs.notes, user.global].sort());
  assert.deepEqual(
    hitDocs(await plain.call("library_search", { queries: ["lantern"], scope: "project" })),
    [alpha.docs.guide, alpha.docs.notes].sort(),
  );
  assert.deepEqual(hitDocs(await plain.call("library_search", { queries: ["lantern"], scope: "user" })), [user.global]);
  assert.deepEqual(catalogDocs(await plain.call("library_catalog", { title: "ALPHA GUIDE" })), [alpha.docs.guide]);
  const filtered = (await plain.call("library_catalog", { kind: "paper", title: "alpha", limit: 1 })).value as Record<
    string,
    unknown
  >;
  assert.equal(filtered.total, 1);
  assert.equal(filtered.complete, true);
  assert.equal("hint" in filtered, false);
  assert.equal(
    plain.messages.some((message) => message.method === "roots/list"),
    false,
    "no roots/list without the roots capability",
  );

  // Read whole documents, hit intervals, and sections; outline=true includes the outline.
  // This Host has no gateway: search reports why reranking is skipped, preserves order/text, omits more/relevance,
  // and Markdown results have no pages.
  const found = (await plain.call("library_search", { queries: ["aardvark setup"] })).value as {
    docs: Record<string, { version: string; title: string; source: string; scope: string }>;
    hits: {
      doc: string;
      chunk: number;
      section: number;
      headings: string[];
      start: number;
      end: number;
      score: number;
      context: { by: string; start: number; end: number; chunks: [number, number] };
      text: string;
    }[];
  };
  // The guide's later chunk lies inside the first hit's widened text (context.in), which the search description
  // explains: the answer carries no usage note for it.
  assert.deepEqual(Object.keys(found), ["project", "rerank", "docs", "hits", "session_search"]);
  assert.deepEqual((found as { rerank?: unknown }).rerank, {
    applied: false,
    reason: "not configured",
  });
  const hit = found.hits[0];
  assert.ok(hit !== undefined);
  // One query: matched_queries would only restate it. The leading hit is widened, so its text covers context.
  assert.deepEqual(Object.keys(hit), [
    "doc",
    "chunk",
    "section",
    "headings",
    "start",
    "end",
    "score",
    "context",
    "text",
  ]);
  assert.deepEqual(Object.keys(found.docs[hit.doc] ?? {}), ["version", "title", "source", "scope", "source_modified"]);
  const identity = found.docs[hit.doc];
  assert.ok(identity !== undefined);
  assert.equal(identity.scope, `project:${alphaView.id}`);
  const scaled = hit.score * 10_000;
  assert.ok(hit.score > 0 && Math.abs(scaled - Math.round(scaled)) < 1e-6, "the score keeps four decimal places");
  assert.equal(hit.context.by, "chunks");
  const locatorOnly = (await plain.call("library_search", { queries: ["aardvark"], max_excerpt_bytes: 0 })).value as {
    hits: { text: string; text_truncated: boolean; context?: unknown }[];
  };
  assert.equal(locatorOnly.hits[0]?.text, "");
  assert.equal(locatorOnly.hits[0]?.text_truncated, true);
  assert.equal(locatorOnly.hits[0]?.context, undefined, "a capped search is not widened");
  assert.equal(hit.doc, alpha.docs.guide);
  assert.equal(identity.title, "Alpha guide");
  assert.equal(identity.source, "docs/guide.md");
  const whole = await plain.call("library_read", { doc: hit.doc });
  const wholeValue = whole.value as Record<string, unknown>;
  assert.deepEqual(Object.keys(wholeValue), ["doc", "version", "source_modified", "start", "end", "bytes", "text"]);
  assert.equal(wholeValue.doc, hit.doc);
  assert.equal(wholeValue.version, identity.version, "docs names the version that read returns");
  assert.match(wholeValue.text as string, /aardvark lantern setup/);
  const [low, high] = hit.context.chunks;
  const range = await plain.call("library_read", {
    doc: hit.doc,
    chunk: hit.chunk,
    before: hit.chunk - low,
    after: high - hit.chunk,
  });
  assert.equal((range.value as { text: string }).text, hit.text);
  const chunk = (await plain.call("library_read", { doc: hit.doc, version: identity.version, chunk: hit.chunk }))
    .value as {
    start: number;
    end: number;
  };
  assert.deepEqual([chunk.start, chunk.end], [hit.start, hit.end], "chunk names the matched range");
  const contents = (await plain.call("library_read", { doc: hit.doc, outline: true })).value as {
    text: string;
    next?: string;
    outline: unknown;
  };
  assert.equal(contents.text, "");
  assert.equal(contents.next, undefined);
  assert.ok(contents.outline);
  const section = await plain.call("library_read", { doc: hit.doc, section: 1, outline: true });
  const sectionValue = section.value as { text: string; outline: { sections: { title: string }[] } };
  assert.match(sectionValue.text, /^## Setup/);
  assert.deepEqual(
    sectionValue.outline.sections.map((entry) => entry.title),
    ["Alpha guide", "Setup", "Usage"],
  );
  // Continue truncated reads with next as from; reconstruct the document in at most 200 calls.
  let from: string | undefined;
  let pieces = "";
  const version = wholeValue.version as string;
  for (let round = 0; round < 200; round++) {
    const args = from === undefined ? { doc: hit.doc, version, max_bytes: 16 } : { doc: hit.doc, from, max_bytes: 16 };
    const page = (await plain.call("library_read", args)).value as { next?: string; text: string; version: string };
    assert.equal(page.version, version);
    pieces += page.text;
    from = page.next;
    if (from === undefined) break;
  }
  assert.equal(pieces, wholeValue.text);

  // Follow catalog next with limit=1 in a bounded loop; get A's two documents plus user's one, and check kind filtering.
  const seen: string[] = [];
  let after: string | undefined;
  for (let round = 0; round < 10; round++) {
    const page = await plain.call("library_catalog", after === undefined ? { limit: 1 } : { limit: 1, after });
    const value = page.value as { project: unknown; documents: Record<string, unknown>[]; next?: string };
    assert.deepEqual(value.project, alphaView);
    assert.equal(value.documents.length, 1);
    assert.deepEqual(Object.keys(value.documents[0] ?? {}), ["doc", "title", "source", "kind", "bytes"]);
    seen.push(value.documents[0]?.doc as string);
    if (value.next === undefined) {
      assert.deepEqual(
        Object.keys(value),
        ["project", "scope", "total", "complete", "documents"],
        "no next when there is no more",
      );
      break;
    }
    after = value.next;
  }
  assert.deepEqual(seen.sort(), [alpha.docs.guide, alpha.docs.notes, user.global].sort());
  assert.deepEqual(catalogDocs(await plain.call("library_catalog", { kind: "paper" })), [alpha.docs.notes]);
  await plain.end();
  assertAllProtocol(plain);

  // Invalid first root or empty list falls back to cwd A, regardless of a valid later B root.
  for (const roots of [["https://example.com/beta", uri(beta.dir)], [], ["file:relative/path"]]) {
    const other = startServer(t, lib.host(alpha.dir));
    await other.initialize({ roots: true });
    await other.rootsRequest(1);
    other.answerRoots("roots-1", roots);
    const outcome = await other.call("library_catalog", {});
    assert.deepEqual((outcome.value as { project: unknown }).project, alphaView, `roots ${JSON.stringify(roots)}`);
    await other.end();
    assertAllProtocol(other);
  }

  // Outside any project return null plus a hint that only user scope is searched, and search only user scope. The
  // hint names no command: registering a project changes the user's registrations, which an agent confirms first.
  const nowhere = startServer(t, lib.host(lib.elsewhere));
  await nowhere.initialize();
  const outside = await nowhere.call("library_search", { queries: ["lantern"] });
  const outsideValue = outside.value as { project: unknown; hint?: unknown };
  assert.equal(outsideValue.project, null);
  assert.equal(outsideValue.hint, "No registered project matches this directory; only the user scope is searched.");
  assert.deepEqual(hitDocs(outside), [user.global]);
  // scope: "project" there searches what an omitted scope searches, and the hint says no project matches.
  const outsideProject = await nowhere.call("library_search", { queries: ["lantern"], scope: "project" });
  assert.equal(outsideProject.text, outside.text);
  assert.deepEqual(catalogDocs(await nowhere.call("library_catalog", {})), [user.global]);
  await nowhere.end();
  assertAllProtocol(nowhere);
});

// count_by counts kinds, folders or both in one answer, over the current directory's visible library; fields select
// listing columns. No catalog answer carries a reference, and ref is an unknown argument.
test("an echoed tool name or method is cut at a character's boundary, never inside a surrogate pair", async (t) => {
  const client = startServer(t, fakeHost({ homeDir: dirAt(tempRoot(t), "home") }));
  await client.initialize();
  const messageOf = (answer: { error?: unknown }) => (answer.error as { message: string }).message;
  // A tool name is cut at 64 UTF-16 units. Here an emoji's pair takes units 64 and 65: the cut keeps the 63 letters
  // before it and drops the whole emoji.
  const tool = await client.request("tools/call", { name: `${"t".repeat(63)}😀tail`, arguments: {} });
  assertProtocolError(tool, -32602);
  assert.ok(messageOf(tool).startsWith(`Invalid params: unknown tool "${"t".repeat(63)}…";`), messageOf(tool));
  assert.ok(messageOf(tool).isWellFormed(), "no half of a pair in the answer");
  // A method is cut at 100 units; here a rare Han character outside the basic plane (U+20000) takes units 100 and 101.
  const method = await client.request(`${"m".repeat(99)}\u{20000}more`);
  assertProtocolError(method, -32601);
  assert.equal(messageOf(method), `Method not found: ${"m".repeat(99)}…`);
  // The limits are unchanged: a name of 64 units and a method of 100, each ending in a pair, are shown whole.
  const whole = await client.request("tools/call", { name: `${"t".repeat(62)}😀`, arguments: {} });
  assert.ok(messageOf(whole).startsWith(`Invalid params: unknown tool "${"t".repeat(62)}😀";`), messageOf(whole));
  const wholeMethod = await client.request(`${"m".repeat(98)}\u{20000}`);
  assert.equal(messageOf(wholeMethod), `Method not found: ${"m".repeat(98)}\u{20000}`);
});

test("catalog counts kinds, folders or both and selects listing fields", async (t) => {
  const lib = library(t);
  for (const cwd of [lib.alpha.dir, lib.elsewhere]) {
    const inAlpha = cwd === lib.alpha.dir;
    const client = startServer(t, lib.host(cwd));
    await client.initialize();
    const listed = (await client.call("library_catalog", {})).value as Record<string, unknown> & { total: number };
    assert.deepEqual(Object.keys(listed), [
      "project",
      "scope",
      "total",
      "complete",
      ...(inAlpha ? [] : ["hint"]),
      "documents",
    ]);
    const byKind = inAlpha ? { note: 2, paper: 1, web: 0, skill: 0 } : { note: 1, paper: 0, web: 0, skill: 0 };
    const byFolder = inAlpha ? { docs: 2, notes: 1 } : { notes: 1 };
    const groups = {
      kind: { by_kind: byKind },
      folder: { by_folder: byFolder },
      both: { by_kind: byKind, by_folder: byFolder },
    };
    for (const [count_by, counts] of Object.entries(groups)) {
      const counted = await client.call("library_catalog", { count_by });
      assert.equal(counted.isError, false, counted.text);
      assert.deepEqual(
        counted.value,
        {
          operation: "catalog",
          project: inAlpha ? { id: lib.alpha.projectId, name: "alpha" } : null,
          scope: inAlpha ? [lib.alpha.scope, "user"] : ["user"],
          unique_documents: listed.total,
          ...counts,
          complete: true,
          relevance: "not_evaluated",
        },
        count_by,
      );
      const filtered = (await client.call("library_catalog", { count_by, title: "guide", kind: "note" })).value as {
        unique_documents: number;
      };
      assert.equal(filtered.unique_documents, inAlpha ? 1 : 0);
    }
    const selected = (await client.call("library_catalog", { fields: ["title"] })).value as { documents: object[] };
    assert.ok(selected.documents.every((doc) => Object.keys(doc).join(",") === "doc,title"));
    const counted = (await client.call("library_catalog", { count_by: "kind", limit: 1, fields: ["doc"] })).value;
    assert.equal(
      (counted as { note?: string }).note,
      "Ignored limit and fields: count_by counts every matching document.",
    );
    for (const args of [
      { count_by: "both", after: "bad" },
      { count_by: "all" },
      { fields: [] },
      { fields: ["doc", "doc"] },
      { fields: ["unknown"] },
      { fields: [1] },
    ]) {
      const bad = await client.call("library_catalog", args);
      assert.equal(bad.isError, true, JSON.stringify(args));
      assert.match(bad.text, /^InvalidArgument:/);
    }
    const ref = await client.call("library_catalog", { ref: "AAAAAAAAAAAAAAAAAAAAAA" });
    assert.equal(ref.isError, true);
    assert.match(ref.text, /^InvalidArgument: unknown argument "ref"/);
    await client.end();
  }
});

// A catalog call only reads: lists, pages, title and folder lookups and every count create no catalog cache file, and
// leave the bytes of one that an earlier version wrote.
test("catalog calls write no catalog cache", async (t) => {
  const lib = library(t);
  const derived = join(lib.home, "derived");
  const cache = join(derived, "catalog-cache.db");
  const cacheFiles = () => readdirSync(derived).filter((name) => name.startsWith("catalog-cache"));
  const callAll = async () => {
    const client = startServer(t, lib.host(lib.alpha.dir));
    await client.initialize();
    const first = await client.call("library_catalog", { limit: 1 });
    const next = (first.value as { next: string }).next;
    for (const args of [
      {},
      { limit: 1, after: next },
      { title: "guide" },
      { folder: "docs", fields: ["title"] },
      { kind: "note" },
      { count_by: "kind" },
      { count_by: "folder", folder: "docs" },
      { count_by: "both", kind: "paper" },
    ]) {
      const outcome = await client.call("library_catalog", args);
      assert.equal(outcome.isError, false, `${JSON.stringify(args)}: ${outcome.text}`);
    }
    await client.end();
    assertAllProtocol(client);
  };
  assert.deepEqual(cacheFiles(), [], "the fixture has no catalog cache");
  await callAll();
  assert.deepEqual(cacheFiles(), [], "catalog calls created no catalog cache");

  // A cache file with one saved batch, as an earlier version wrote it.
  const stale = new DatabaseSync(cache);
  stale.exec(`CREATE TABLE snapshots(id TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
    INSERT INTO snapshots VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 0, '{"documents":[]}');
    PRAGMA application_id = 1095975745;
    PRAGMA user_version = 2;`);
  stale.close();
  const files = cacheFiles();
  const saved = readFileSync(cache);
  await callAll();
  assert.deepEqual(cacheFiles(), files);
  assert.ok(readFileSync(cache).equals(saved), "catalog calls left the catalog cache unchanged");
});

// folder narrows the catalog to the documents under one folder, in the form count_by folder prints or with the ~/ of the
// instructions' map; with count_by folder it counts the level below. Project sources are relative to the project root.
test("catalog folder lists, counts and pages the documents under one folder", async (t) => {
  const lib = library(t);
  const client = startServer(t, lib.host(lib.alpha.dir));
  await client.initialize();
  const projectDocs = [lib.alpha.docs.guide, lib.alpha.docs.notes].sort();
  assert.deepEqual(catalogDocs(await client.call("library_catalog", { folder: "docs" })).sort(), projectDocs);
  assert.deepEqual(catalogDocs(await client.call("library_catalog", { folder: "~/notes/" })), [lib.user.global]);
  assert.deepEqual(catalogDocs(await client.call("library_catalog", { folder: "docs", kind: "paper" })), [
    lib.alpha.docs.notes,
  ]);
  const counted = (await client.call("library_catalog", { folder: "docs", count_by: "folder" })).value as {
    unique_documents: number;
    by_folder: Record<string, number>;
  };
  assert.deepEqual([counted.unique_documents, counted.by_folder], [2, { docs: 2 }]);
  const both = (await client.call("library_catalog", { folder: "docs", count_by: "both" })).value as {
    unique_documents: number;
    by_kind: Record<string, number>;
    by_folder: Record<string, number>;
  };
  assert.deepEqual(
    [both.unique_documents, both.by_kind, both.by_folder],
    [2, { note: 1, paper: 1, web: 0, skill: 0 }, { docs: 2 }],
  );
  const first = await client.call("library_catalog", { folder: "docs", limit: 1 });
  const after = (first.value as { next: string }).next;
  const second = await client.call("library_catalog", { folder: "docs", limit: 1, after });
  assert.equal((second.value as { complete: boolean }).complete, true);
  assert.deepEqual([...catalogDocs(first), ...catalogDocs(second)].sort(), projectDocs);
  const empty = await client.call("library_catalog", { folder: "nowhere" });
  assert.deepEqual(catalogDocs(empty), []);
  assert.equal((empty.value as { total: number }).total, 0);
  const none = (await client.call("library_catalog", { folder: "nowhere", count_by: "folder" })).value as {
    unique_documents: number;
    by_folder: Record<string, number>;
  };
  assert.deepEqual([none.unique_documents, none.by_folder], [0, {}]);
  for (const args of [{ folder: "" }, { folder: "~" }, { folder: 1 }]) {
    const bad = await client.call("library_catalog", args);
    assert.equal(bad.isError, true, JSON.stringify(args));
    assert.match(bad.text, /^InvalidArgument:/);
  }
  await client.end();
});

// kind and folder keep library_search to one kind or one folder, in passage and document mode, alone or together.
// folder takes the catalog's forms and rules: project sources are relative to the project root, a name's first
// letters match nothing, and a folder that holds nothing gives no hits without an error.
test("library_search keeps to one kind or one folder", async (t) => {
  const lib = library(t);
  const { alpha, user } = lib;
  const client = startServer(t, lib.host(alpha.dir));
  await client.initialize();
  const search = async (args: Record<string, unknown>) => hitDocs(await client.call("library_search", args));
  const documents = async (args: Record<string, unknown>) => {
    const outcome = await client.call("library_search", { ...args, group: "document" });
    assert.equal(outcome.isError, false, outcome.text);
    return (outcome.value as { documents: { doc: string }[] }).documents.map((entry) => entry.doc).sort();
  };
  const lantern = { queries: ["lantern"] };
  assert.deepEqual(await search(lantern), [alpha.docs.guide, alpha.docs.notes, user.global].sort());
  assert.deepEqual(await search({ ...lantern, kind: "paper" }), [alpha.docs.notes]);
  assert.deepEqual(await search({ ...lantern, kind: "note" }), [alpha.docs.guide, user.global].sort());
  assert.deepEqual(await search({ ...lantern, folder: "docs" }), [alpha.docs.guide, alpha.docs.notes].sort());
  for (const folder of ["~/notes", "notes/", "~/notes/"])
    assert.deepEqual(await search({ ...lantern, folder }), [user.global], folder);
  assert.deepEqual(await search({ ...lantern, folder: "docs", kind: "note" }), [alpha.docs.guide]);
  assert.deepEqual(await search({ ...lantern, folder: "docs", kind: "note", scope: "user" }), []);
  assert.deepEqual(await search({ ...lantern, folder: "notes", kind: "paper" }), []);
  for (const folder of ["doc", "Docs", "docs/guide.md", "nowhere"]) {
    const empty = await client.call("library_search", { ...lantern, folder });
    assert.deepEqual(hitDocs(empty), [], folder);
  }
  assert.deepEqual(await documents({ ...lantern, folder: "docs" }), [alpha.docs.guide, alpha.docs.notes].sort());
  assert.deepEqual(await documents({ ...lantern, folder: "docs", kind: "paper" }), [alpha.docs.notes]);
  assert.deepEqual(await documents({ ...lantern, kind: "skill" }), []);
  for (const args of [{ kind: "blog" }, { kind: 1 }, { folder: "" }, { folder: "~" }, { folder: "/" }, { folder: 1 }]) {
    const bad = await client.call("library_search", { ...lantern, ...args });
    assert.equal(bad.isError, true, JSON.stringify(args));
    assert.match(bad.text, /^InvalidArgument:/);
  }
  await client.end();
});

// Calls arriving while roots/list is outstanding must wait and then use its project.
// Timeout or client error falls back to cwd. Superseded replies are ignored whether early or late;
// calls keep waiting for the latest roots reply. Queued calls start once roots resolves,
// with asynchronous response order not guaranteed; ping bypasses the queue.
// EOF before resolution drains queued calls using cwd, resolves done, and clears timers.
test("a tool call that arrives before the roots answer waits for it", async (t: TestContext) => {
  const lib = library(t);
  const { alpha, beta } = lib;
  const projectOf = (outcome: ToolOutcome) => (outcome.value as { project: { id: string } | null }).project?.id;
  const timersBefore = activeTimers();

  // Calls wait for the roots response.
  const waiting = startServer(t, lib.host(alpha.dir), { rootsTimeoutMs: 20_000 });
  await waiting.initialize({ roots: true });
  await waiting.rootsRequest(1);
  waiting.sendCall("early", "library_search", { queries: ["lantern"] });
  waiting.send({ jsonrpc: "2.0", id: "ping-while-waiting", method: "ping" });
  await waiting.response("ping-while-waiting");
  await waiting.expectNone((message) => message.id === "early", "the early call ran before the roots answer", 150);
  waiting.answerRoots("roots-1", [uri(beta.dir)]);
  const early = toOutcome(await waiting.response("early"));
  assert.equal(projectOf(early), beta.projectId, "the early call used the root, not the working directory");
  assert.ok(hitDocs(early).includes(beta.docs.guide));
  await waiting.end();
  assertAllProtocol(waiting);

  // After timeout use cwd; late replies cannot change that decision.
  const slow = startServer(t, lib.host(alpha.dir), { rootsTimeoutMs: 200 });
  await slow.initialize({ roots: true });
  await slow.rootsRequest(1);
  const sentAt = performance.now();
  slow.sendCall("timed-out", "library_catalog", {});
  const timedOut = toOutcome(await slow.response("timed-out"));
  assert.ok(performance.now() - sentAt >= 150, "the call waited for the roots deadline");
  assert.equal(projectOf(timedOut), alpha.projectId);
  slow.answerRoots("roots-1", [uri(beta.dir)]);
  assert.equal(projectOf(await slow.call("library_catalog", {})), alpha.projectId, "a late answer is dropped");
  await slow.end();
  assertAllProtocol(slow);

  // Client roots errors fall back to cwd.
  const refused = startServer(t, lib.host(alpha.dir), { rootsTimeoutMs: 20_000 });
  await refused.initialize({ roots: true });
  await refused.rootsRequest(1);
  refused.sendCall("after-error", "library_catalog", {});
  await refused.expectNone((message) => message.id === "after-error", "the call ran before the roots error", 100);
  refused.send({ jsonrpc: "2.0", id: "roots-1", error: { code: -32601, message: "roots are not supported" } });
  assert.equal(projectOf(toOutcome(await refused.response("after-error"))), alpha.projectId);
  await refused.end();
  assertAllProtocol(refused);

  // Ignore old roots replies; calls wait for the newest reply, then queued execution starts in order.
  const twice = startServer(t, lib.host(lib.elsewhere), { rootsTimeoutMs: 20_000 });
  await twice.initialize({ roots: true });
  await twice.rootsRequest(1);
  twice.notify("notifications/roots/list_changed");
  await twice.rootsRequest(2);
  twice.sendCall(1001, "library_catalog", {});
  twice.sendCall(1002, "library_search", { queries: ["lantern"] });
  twice.sendCall(1003, "library_catalog", { limit: 1 });
  twice.answerRoots("roots-1", [uri(alpha.dir)]);
  await twice.expectNone(
    (message) => typeof message.id === "number" && message.id > 1000,
    "an answer to the older request released the queue",
    150,
  );
  const firstAnswerAt = twice.messages.length;
  twice.answerRoots("roots-2", [uri(beta.dir)]);
  await twice.response(1003);
  await twice.response(1002);
  const queued = twice.messages.slice(firstAnswerAt).filter((message) => typeof message.id === "number");
  assert.deepEqual(
    queued.map((message) => message.id).sort(),
    [1001, 1002, 1003],
    "all queued calls answer after roots settle, regardless of response order",
  );
  for (const message of queued) assert.equal(projectOf(toOutcome(message)), beta.projectId);
  twice.answerRoots("roots-1", [uri(alpha.dir)]);
  assert.equal(
    projectOf(await twice.call("library_catalog", {})),
    beta.projectId,
    "a stale answer does not replace a newer one",
  );
  // After roots-3 begins, roots-2 is stale; queue until roots-3 answers.
  twice.notify("notifications/roots/list_changed");
  await twice.rootsRequest(3);
  twice.sendCall(2001, "library_catalog", {});
  twice.answerRoots("roots-2", [uri(beta.dir)]);
  await twice.expectNone((message) => message.id === 2001, "the stale roots-2 answer released the queue", 100);
  twice.answerRoots("roots-3", [uri(alpha.dir)]);
  assert.equal(projectOf(toOutcome(await twice.response(2001))), alpha.projectId);
  await twice.end();
  assertAllProtocol(twice);

  // EOF before a long roots deadline drains calls using cwd, resolves done, and clears timers.
  const cut = startServer(t, lib.host(alpha.dir), { rootsTimeoutMs: 60_000 });
  await cut.initialize({ roots: true });
  await cut.rootsRequest(1);
  cut.sendCall("cut-short", "library_catalog", {});
  await cut.end();
  assert.equal(projectOf(toOutcome(await cut.response("cut-short", 100))), alpha.projectId);
  assertAllProtocol(cut);
  assertNoTimerLeft(timersBefore, "no roots timer is left behind");
});

/** Decodes tools/call responses through toolOutcome, also validating their shape. */
function toOutcome(message: Message): ToolOutcome {
  return toolOutcome(message);
}

// Reject project/scope/scopes/tier/maxTier overrides with InvalidArgument naming the field and no execution;
// removing the field must make the control request succeed.
// Check each parameter's type/range/required/unknown-field rules and nonobject arguments.
// Other-project and sensitive documents are neither searchable nor readable by ID; user documents are accessible.
test("a tool argument that names a project, scope or tier is refused", async (t: TestContext) => {
  const lib = library(t);
  const { alpha, beta, user } = lib;
  const client = startServer(t, lib.host(alpha.dir));
  await client.initialize();

  const valid: Record<string, Record<string, unknown>> = {
    library_search: { queries: ["lantern"] },
    library_read: { doc: alpha.docs.guide },
    library_catalog: {},
  };
  const forbidden: Record<string, unknown> = {
    project: beta.projectId,
    scope: beta.scope,
    scopes: [beta.scope, "user"],
    tier: "sensitive",
    maxTier: "sensitive",
  };
  for (const [name, args] of Object.entries(valid)) {
    const control = await client.call(name, args);
    assert.equal(control.isError, false, `${name} without the extra argument works: ${control.text}`);
    for (const [key, value] of Object.entries(forbidden)) {
      const refused = await client.call(name, { ...args, [key]: value });
      assert.equal(refused.isError, true, `${name} with ${key} was executed: ${refused.text}`);
      assert.match(refused.text, /^InvalidArgument: /);
      assert.ok(refused.text.includes(key), `the refusal names ${key}: ${refused.text}`);
      assert.equal(refused.value, undefined);
    }
  }
  // library_search accepts scope, so its refusal of another key does not say scope cannot be chosen.
  const unknown = await client.call("library_search", { queries: ["lantern"], words: "lantern" });
  assert.match(unknown.text, /^InvalidArgument: unknown argument "words" \(accepted: [^)]*\bscope\b/);
  assert.doesNotMatch(unknown.text, /scope and tier/);

  // Counterexamples for every parameter rule.
  const bad: [string, unknown][] = [
    ["library_search", {}],
    ["library_search", { queries: [] }],
    ["library_search", { queries: Array.from({ length: 9 }, (_, i) => `q${i}`) }],
    ["library_search", { queries: ["lantern", 7] }],
    ["library_search", { queries: ["lantern"], limit: 2.5 }],
    ["library_search", { queries: ["lantern"], limit: "8" }],
    ["library_search", { queries: ["lantern"], extra: true }],
    // null for an argument is read as not given (tests/mcp/lenient-calls.test.ts), so only a required one is refused.
    ["library_search", { queries: null }],
    ["library_search", ["lantern"]],
    ["library_search", "lantern"],
    ["library_read", {}],
    ["library_read", { doc: 42 }],
    ["library_read", { doc: alpha.docs.guide, version: 1 }],
    ["library_read", { doc: alpha.docs.guide, section: -1 }],
    ["library_read", { doc: alpha.docs.guide, section: 0.5 }],
    ["library_read", { doc: alpha.docs.guide, from: 9 }],
    ["library_read", { doc: alpha.docs.guide, from: "0-9" }],
    ["library_read", { doc: alpha.docs.guide, chunk: 9, section: 0 }],
    ["library_read", { doc: alpha.docs.guide, max_bytes: 3.5 }],
    ["library_read", { doc: alpha.docs.guide, maxBytes: 100 }],
    ["library_read", { doc: alpha.docs.guide, outline: "yes" }],
    ["library_catalog", { kind: "blog" }],
    ["library_catalog", { kind: 1 }],
    ["library_catalog", { after: 5 }],
    ["library_catalog", { docKinds: ["note"] }],
  ];
  for (const [name, args] of bad) {
    const outcome = await client.call(name, args);
    assert.equal(outcome.isError, true, `${name} ${JSON.stringify(args)} was accepted: ${outcome.text}`);
    assert.match(outcome.text, /^InvalidArgument: /, `${name} ${JSON.stringify(args)}`);
  }
  // Both ends of bounded ranges are valid; return sizes have no maximum. One string as queries, a limit beyond its
  // bounds and a hit's start are taken as meant.
  for (const [name, args] of [
    ["library_search", { queries: "lantern" }],
    ["library_search", { queries: ["lantern"], limit: 0 }],
    ["library_search", { queries: ["lantern"], limit: 51 }],
    ["library_read", { doc: alpha.docs.guide, start: 0 }],
    ["library_catalog", { limit: 0 }],
    ["library_search", { queries: Array.from({ length: 8 }, (_, i) => `lantern ${i}`), limit: 50 }],
    ["library_search", { queries: ["lantern"], limit: 1 }],
    ["library_search", { queries: ["lantern"], max_excerpt_bytes: 262_145 }],
    ["library_read", { doc: alpha.docs.guide, section: 0, max_bytes: 4 }],
    ["library_read", { doc: alpha.docs.guide, max_bytes: 3 }],
    ["library_read", { doc: alpha.docs.guide, chunk: 0, section: 0, before: 1 }],
    ["library_read", { doc: alpha.docs.guide, chunk: 0, before: 0, after: 0, max_bytes: 262_144, outline: false }],
    ["library_read", { doc: alpha.docs.guide, max_bytes: Number.MAX_SAFE_INTEGER }],
    ["library_catalog", { kind: "skill", limit: 200 }],
    ["library_catalog", { limit: 201 }],
    ["library_catalog", { limit: Number.MAX_SAFE_INTEGER }],
    ["library_catalog", { limit: 1 }],
  ] as const) {
    const outcome = await client.call(name, args);
    assert.equal(outcome.isError, false, `${name} ${JSON.stringify(args)}: ${outcome.text}`);
  }

  // Other-project/sensitive documents are hidden from search/read; user documents remain accessible.
  for (const word of ["bluebird", "cassowary"]) {
    const outcome = await client.call("library_search", { queries: [word] });
    assert.deepEqual(hitDocs(outcome), [], `${word} is outside the caller's scopes and tier`);
  }
  for (const doc of [beta.docs.guide, alpha.docs.secret]) {
    const outcome = await client.call("library_read", { doc });
    assert.equal(outcome.isError, true, `read ${doc}: ${outcome.text}`);
    assert.match(outcome.text, /^NoSuchDocument: /);
  }
  assert.equal((await client.call("library_read", { doc: user.global })).isError, false);
  assert.deepEqual(catalogDocs(await client.call("library_catalog", {})).includes(alpha.docs.secret), false);
  await client.end();
  assertAllProtocol(client);
});

// A document taken out with document remove is not there for an agent: library_read by id and by version answers
// exactly as for an id that names no document, by path as for a path that names none, and it reads again once restored.
test("library_read answers for a removed document as for one that does not exist", async (t: TestContext) => {
  const lib = library(t);
  const { alpha } = lib;
  const client = startServer(t, lib.host(alpha.dir));
  await client.initialize();
  const doc = alpha.docs.guide;
  const { version } = (await client.call("library_read", { doc })).value as { version: string };
  const setDeleted = (deleted: boolean) =>
    withStore(lib.home, (store) =>
      store.setDocumentDeleted({
        scope: alpha.scope,
        docId: doc,
        maxTier: "personal",
        deleted,
        actor: "human",
        entry: "test",
      }),
    );
  setDeleted(true);
  const madeUp = "do_AAAAAAAAAAAAAAAAAAAAAA";
  const absent = (await client.call("library_read", { doc: madeUp })).text;
  for (const args of [{ doc }, { doc, version }]) {
    const outcome = await client.call("library_read", args);
    assert.equal(outcome.text, absent.replace(madeUp, doc), JSON.stringify(args));
  }
  const byPath = await client.call("library_read", { file_path: "docs/guide.md" });
  assert.match(
    byPath.text,
    /^NoSuchDocument: no document readable from this directory has the source "docs\/guide\.md"/,
  );
  setDeleted(false);
  assert.equal((await client.call("library_read", { doc, version })).isError, false);
  await client.end();
  assertAllProtocol(client);
});

// With nonexistent home, all tools return exact NotAStore isError without creating home or parent files.
// Initialize externally, then reuse the same server successfully.
// A real exclusive maintainer causes MaintenanceInProgress; calls recover after it ends.
// Independent exclusive-lock probes prove handles close after success and errors, including core errors.
test("MCP reports a newer store with a restart hint", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "mcp-test" });
  const client = startServer(t, fakeHost({ homeDir, cwd: homeDir }));
  await client.initialize();
  const state = new DatabaseSync(join(home, "derived", "state.db"));
  state.exec("PRAGMA user_version = 6");
  state.close();
  const result = await client.call("library_catalog", {});
  assert.equal(result.isError, true);
  assert.match(result.text, /^StoreTooNew:.*on-disk v6, this process supports v5.*restart/i);
  await client.end();
});

test("a running connection loads the replaced entry once, preserving roots, filtering and praise", async (t) => {
  const lib = library(t);
  const backup = join(lib.root, "compatible-copy");
  const entry = join(lib.root, "entry.mjs");
  const trace = join(lib.root, "workers.jsonl");
  const imports = `import {createMcpServer} from ${JSON.stringify(new URL("../../packages/mcp/src/server.ts", import.meta.url))};
    import {systemHost, agentsSetting} from ${JSON.stringify(new URL("../../packages/core/src/index.ts", import.meta.url))};
    const host = systemHost();`;
  writeFileSync(
    entry,
    `${imports}
    await createMcpServer({host, agents: agentsSetting('codex,pi'), input: process.stdin, output: process.stdout}).done;`,
  );
  const parent = spawn(process.execPath, ["--no-warnings", entry, "mcp"], {
    cwd: lib.alpha.dir,
    env: {
      HOME: lib.homeDir,
      AGENT_WHISKER_HOME: lib.home,
      AGENT_WHISKER_RERANK: "off",
      AGENT_WHISKER_RERANK_KEY: "test-only",
      AGENT_WHISKER_AGENTS: "claude",
      AGENT_WHISKER_PRAISE: "handoff-praise-marker",
    },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  const exited = new Promise((resolve) => parent.once("exit", resolve));
  t.after(() => {
    if (parent.exitCode === null) parent.kill("SIGKILL");
  });
  const client = connect(parent.stdin, parent.stdout);
  await client.initialize({ roots: true });
  await client.rootsRequest(1);
  client.answerRoots("roots-1", [uri(lib.beta.dir)]);
  assert.ok(catalogDocs(await client.call("library_catalog", {})).includes(lib.beta.docs.guide));
  assert.ok(!existsSync(trace));
  cpSync(lib.home, backup, { recursive: true });
  writeFileSync(
    entry,
    `${imports}
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(trace)}, JSON.stringify({argv:process.argv.slice(2), flags:process.execArgv,
      agents:host.env.AGENT_WHISKER_AGENTS, child:host.env.AGENT_WHISKER_MCP_WORKER, praise:host.env.AGENT_WHISKER_PRAISE,
      hasKey:host.env.AGENT_WHISKER_RERANK_KEY === 'test-only', recursive:host.spawnMcpWorker() !== null})+'\\n');
    await createMcpServer({host:{...host, env:{...host.env,AGENT_WHISKER_HOME:${JSON.stringify(backup)}}},
      agents:agentsSetting(host.env.AGENT_WHISKER_AGENTS),input:process.stdin,output:process.stdout}).done;`,
  );
  const state = new DatabaseSync(join(lib.home, "derived", "state.db"));
  state.exec("PRAGMA user_version = 99");
  state.close();
  const found = await client.call("library_search", { queries: ["lantern"] });
  assert.deepEqual(hitDocs(found), [lib.beta.docs.guide, lib.user.global].sort());
  assert.match(found.text, /handoff-praise-marker/);
  assertProtocolError(await client.request("tools/call", { name: "not-a-tool" }), -32602);
  client.notify("notifications/roots/list_changed");
  await client.rootsRequest(2);
  client.answerRoots("roots-2", []);
  const again = await client.call("library_search", { queries: ["aardvark"] });
  assert.deepEqual(hitDocs(again), [lib.alpha.docs.guide, lib.alpha.docs.notes].sort());
  assert.doesNotMatch(again.text, /handoff-praise-marker/);
  client.sendCall("at-eof", "library_catalog", {});
  parent.stdin.end();
  assert.ok(catalogDocs(toOutcome(await client.response("at-eof"))).includes(lib.alpha.docs.guide));
  assert.equal(await within(exited, 10_000, "parent exit after handoff"), 0);
  assert.deepEqual(JSON.parse(readFileSync(trace, "utf8")), {
    argv: ["mcp"],
    flags: ["--no-warnings"],
    agents: "codex,pi",
    child: "1",
    praise: "off",
    hasKey: true,
    recursive: false,
  });
});

test("a cross-store StoreTooNew note also hands off the affected session search", async (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => store.syncIndex());
  const index = new DatabaseSync(join(lib.home, "derived", "index.db"));
  index.exec("PRAGMA user_version = 99");
  index.close();
  const calls: unknown[] = [];
  let closed = 0;
  const client = startServer(t, {
    ...lib.host(lib.alpha.dir),
    spawnMcpWorker() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      stdin.on("data", (line: Buffer) => {
        const { id, method, params } = JSON.parse(line.toString());
        if (method === "initialize")
          stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion } })}\n`,
          );
        if (method === "tools/call") {
          calls.push(params);
          stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: '{"worker":true}' }] } })}\n`,
          );
        }
      });
      return {
        stdin,
        stdout,
        close() {
          closed++;
          stdin.destroy();
          stdout.destroy();
        },
      };
    },
  });
  await client.initialize();
  const args = { queries: ["lantern"] };
  assert.deepEqual((await client.call("session_search", args)).value, { worker: true });
  assert.deepEqual(calls, [{ name: "session_search", arguments: args }]);
  await client.end();
  assert.equal(closed, 1);
});

test("calls queued during handoff keep their own project across a roots change", async (t) => {
  const lib = library(t);
  const state = new DatabaseSync(join(lib.home, "derived", "state.db"));
  state.exec("PRAGMA user_version = 99");
  state.close();
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = startServer(t, {
    ...lib.host(lib.alpha.dir),
    spawnMcpWorker() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const send = (message: object) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      let call: number;
      let first = true;
      stdin.on("data", (line: Buffer) => {
        const { id, method, params, result } = JSON.parse(line.toString());
        if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion } });
        if (method === "tools/call") {
          call = id;
          send({ id: "root", method: "roots/list" });
        } else if (result && id === "root") {
          const reply = () =>
            send({ id: call, result: { content: [{ type: "text", text: JSON.stringify(result.roots) }] } });
          if (first) {
            first = false;
            arrived.resolve();
            void release.promise.then(reply);
          } else reply();
        }
      });
      return {
        stdin,
        stdout,
        close() {
          stdin.destroy();
          stdout.destroy();
        },
      };
    },
  });
  await client.initialize({ roots: true });
  await client.rootsRequest(1);
  client.sendCall("first", "library_catalog", {});
  client.sendCall("initial-peer", "library_catalog", {});
  client.answerRoots("roots-1", [uri(lib.alpha.dir)]);
  await within(arrived.promise, WAIT_MS, "first call held by worker");
  client.sendCall("before-change", "library_catalog", {});
  client.notify("notifications/roots/list_changed");
  await client.rootsRequest(2);
  client.sendCall("waiting-for-root", "library_catalog", {});
  client.answerRoots("roots-2", [uri(lib.beta.dir)]);
  release.resolve();
  for (const [id, dir] of [
    ["first", lib.alpha.dir],
    ["initial-peer", lib.alpha.dir],
    ["before-change", lib.alpha.dir],
    ["waiting-for-root", lib.beta.dir],
  ] as const) {
    assert.deepEqual(toOutcome(await client.response(id)).value, [{ uri: uri(dir) }], id);
  }
  await client.end();
});

test("cutting off a stalled client closes its active worker without waiting for EOF", async (t) => {
  const homeDir = dirAt(tempRoot(t), "owner");
  const home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "mcp-test" });
  const state = new DatabaseSync(join(home, "derived", "state.db"));
  state.exec("PRAGMA user_version = 99");
  state.close();
  const input = new PassThrough();
  const output = new Writable({
    write(bytes, _encoding, callback) {
      if (bytes.length < MAX_LINE) callback();
    },
  });
  let closed = 0;
  const host = {
    ...fakeHost({ homeDir }),
    now: Date.now,
    spawnMcpWorker() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      stdin.on("data", (line: Buffer) => {
        const { id, method, params } = JSON.parse(line.toString());
        const reply = (result: object) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
        if (method === "initialize") reply({ protocolVersion: params.protocolVersion });
        if (method === "tools/call") reply({ content: [{ type: "text", text: "x".repeat(17 * MAX_LINE) }] });
      });
      return {
        stdin,
        stdout,
        close() {
          closed++;
          stdin.destroy();
          stdout.destroy();
        },
      };
    },
  };
  const server = createMcpServer({ host, input, output, agents: EVERY_PROGRAM, outputStallMs: STALL_MS });
  t.after(() => {
    input.destroy();
    output.destroy();
  });
  for (const message of [
    { id: 1, method: "initialize", params: { capabilities: {} } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name: "library_catalog" } },
  ])
    input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  await within(server.done, WAIT_MS, "stalled client cut off while input remains open");
  assert.ok(output.writableLength > OUTPUT_BACKLOG);
  assert.equal(closed, 1);
});

test("handoff failures keep the original version error, release pipes and do not respawn", async (t) => {
  const homeDir = dirAt(tempRoot(t), "owner");
  const home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "mcp-test" });
  const state = new DatabaseSync(join(home, "derived", "state.db"));
  state.exec("PRAGMA user_version = 99");
  state.close();
  for (const failure of [
    "no-entry",
    "spawn-error",
    "crash",
    "init-error",
    "stalled-init",
    "stalled-call",
    "malformed",
    "close-error",
    "too-new",
    "rpc-too-new",
    "partial-too-new",
  ]) {
    await t.test(failure, async () => {
      let started = 0;
      let closed = 0;
      const host = {
        ...fakeHost({ homeDir }),
        spawnMcpWorker() {
          started++;
          if (failure === "no-entry") return null;
          if (failure === "spawn-error") throw new Error("spawn failed");
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          stdin.on("data", (line: Buffer) => {
            const { id, method, params } = JSON.parse(line.toString());
            const respond = (data: object) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...data })}\n`);
            if (method === "initialize") {
              if (failure === "crash") stdout.destroy(new Error("lost worker"));
              else if (failure === "init-error") respond({ error: { code: -32603, message: "failed init" } });
              else if (failure !== "stalled-init") respond({ result: { protocolVersion: params.protocolVersion } });
            } else if (method === "tools/call") {
              if (failure === "malformed" || failure === "close-error") stdout.write("broken json\n");
              else if (failure === "rpc-too-new")
                respond({ error: { code: -32603, message: "StoreTooNew: worker too old" } });
              else if (failure !== "stalled-call") {
                const tooNew = failure === "too-new";
                const text = tooNew
                  ? "StoreTooNew: worker too old"
                  : '{"session_search":{"note":"The sessions were not checked (StoreTooNew)."}}';
                respond({ result: { isError: tooNew, content: [{ type: "text", text }] } });
              }
            }
          });
          return {
            stdin,
            stdout,
            close() {
              closed++;
              stdin.destroy();
              stdout.destroy();
              if (failure === "close-error") throw new Error("pipes already closed");
            },
          };
        },
      };
      const input = new PassThrough();
      const output = new PassThrough();
      const server = createMcpServer({ host, input, output, agents: EVERY_PROGRAM, workerTimeoutMs: 100 });
      const client = connect(input, output);
      await client.initialize();
      const results = await Promise.all([1, 2].map(() => client.call("library_search", { queries: ["test"] })));
      for (const result of results) {
        assert.ok(result.isError);
        assert.match(result.text, /^StoreTooNew:.*on-disk v99.*restart/i);
      }
      input.end();
      await within(server.done, WAIT_MS, "done even without a working child");
      assert.equal(started, 1);
      assert.equal(closed, failure === "no-entry" || failure === "spawn-error" ? 0 : 1);
    });
  }
});

// A blob the file system refuses is the store's StorageFailed: an isError result with the code and core's message,
// never a protocol error (-32603), and the next call on the same connection works once the file is readable.
test("MCP answers a blob that cannot be read with a StorageFailed result", {
  skip:
    process.platform === "win32"
      ? "file modes are not enforced on Windows"
      : process.getuid?.() === 0
        ? "root ignores file modes"
        : false,
}, async (t: TestContext) => {
  const { home, user, host, homeDir } = library(t);
  const client = startServer(t, host(homeDir));
  await client.initialize();
  const blobs = join(home, "truth", "blobs");
  const files = readdirSync(blobs, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  for (const file of files) chmodSync(file, 0o000);
  let outcome: ToolOutcome;
  try {
    outcome = await client.call("library_read", { doc: user.global });
  } finally {
    for (const file of files) chmodSync(file, 0o600);
  }
  assert.equal(outcome.isError, true, outcome.text);
  assert.match(outcome.text, /^StorageFailed: truth[/\\]blobs[/\\]\S+ cannot be read or written: EACCES/);
  assert.equal((await client.call("library_read", { doc: user.global })).isError, false);
  await client.end();
  assertAllProtocol(client);
});

test("an uninitialised home is reported and never created", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  const client = startServer(t, fakeHost({ homeDir, cwd: homeDir }));
  await client.initialize();
  for (const [name, args] of [
    ["library_search", { queries: ["lantern"] }],
    ["library_read", { doc: "do_AAAAAAAAAAAAAAAAAAAAAA" }],
    ["library_catalog", {}],
  ] as const) {
    const outcome = await client.call(name, args);
    assert.deepEqual({ isError: outcome.isError, text: outcome.text }, { isError: true, text: NOT_A_STORE_TEXT }, name);
    assert.equal(existsSync(home), false, `${name} created the data directory`);
  }
  assert.deepEqual(readdirSync(homeDir), [], "nothing was written into the home directory");

  // After initialization the same server keeps working.
  initStore({ home, deviceId: "mcp-test" });
  const empty = await client.call("library_catalog", {});
  assert.deepEqual(empty.value, {
    project: null,
    scope: ["user"],
    total: 0,
    complete: true,
    hint: "No registered project matches this directory; only the user scope is searched.",
    documents: [],
  });
  assert.equal((await client.call("library_search", { queries: ["lantern"] })).isError, false);
  assert.ok(exclusiveAvailable(home), "the handle is closed after a successful call");

  // Handles close after error responses too.
  const missing = await client.call("library_read", { doc: "do_AAAAAAAAAAAAAAAAAAAAAA" });
  assert.match(missing.text, /^NoSuchDocument: /);
  assert.ok(exclusiveAvailable(home), "the handle is closed after a failed read");
  const tooLong = await client.call("library_search", { queries: ["x".repeat(2000)] });
  assert.match(tooLong.text, /^InvalidArgument: /);
  assert.ok(exclusiveAvailable(home), "the handle is closed after core refused the query");

  // Maintenance returns MaintenanceInProgress and then recovers; kill and reap the child within the test body.
  withStore(home, (store) => {
    store.ingestFile(
      {
        path: fileAt(join(homeDir, "notes", "x.md"), "# X\n\nA note written before the maintenance.\n"),
        scope: "user",
        tier: "open",
        actor: "human",
        entry: "test",
      },
      { homeDir },
    );
  });
  const child = startChild(t, "maintainer.ts", [home, "1500", "10000", "alone"], { lifetimeMs: 20_000 });
  try {
    await child.waitForLine((line) => line === "holding", 10_000);
    const blocked = await client.call("library_catalog", {});
    assert.equal(blocked.isError, true, blocked.text);
    assert.match(blocked.text, /^MaintenanceInProgress: /);
    const exit = await within(child.exited, 15_000, "the maintainer to finish");
    assert.equal(exit.code, 0, child.stderr());
  } finally {
    if (child.alive()) child.proc.kill("SIGKILL");
    await child.exited;
  }
  const after = await client.call("library_catalog", {});
  assert.equal(after.isError, false, after.text);
  assert.equal(catalogDocs(after).length, 1);
  assert.ok(exclusiveAvailable(home), "the handle is closed after the call");
  await client.end();
  assertAllProtocol(client);
});

// The fixed text naming init answers a NotAStore only where init creates the store, here an empty data directory.
// A store without truth/journal.db, or a directory holding other files and no maintenance/, which init refuses as not
// empty, answers core's message, without init.
test("NotAStore's fixed init text is for an empty data directory, core's message for a store init would refuse", async (t: TestContext) => {
  const cases: [string, (home: string) => unknown, boolean][] = [
    ["an empty data directory", (home: string) => dirAt(home), true],
    [
      "a store without truth/journal.db",
      (home: string) => {
        initStore({ home, deviceId: "mcp-test" });
        rmSync(join(home, "truth", "journal.db"));
      },
      false,
    ],
    [
      "a directory holding other files and no maintenance/",
      (home: string) => fileAt(join(home, "notes.txt"), "someone else's file"),
      false,
    ],
  ];
  for (const [name, make, fixed] of cases) {
    const homeDir = dirAt(tempRoot(t), "home");
    make(join(homeDir, ".agent-whisker"));
    const client = startServer(t, fakeHost({ homeDir, cwd: homeDir }));
    await client.initialize();
    const outcome = await client.call("library_catalog", {});
    assert.equal(outcome.isError, true, name);
    if (fixed) assert.equal(outcome.text, NOT_A_STORE_TEXT, name);
    else
      assert.match(
        outcome.text,
        /^NotAStore: \S+ is not a store: (truth[\\/]journal\.db|maintenance) is missing$/,
        name,
      );
    await client.end();
  }
});

// Spawn the real CLI mcp entry with a 30-second kill deadline and temporary AGENT_WHISKER_HOME/HOME,
// in a registered project. Handshake, list tools, and search its document over stdio.
// Every stdout line is protocol; startup diagnostics are stderr; closing stdin exits 0.
test("the mcp command serves a client over its standard input and output", async (t: TestContext) => {
  const lib = library(t);
  const main = join(import.meta.dirname, "..", "..", "packages", "cli", "src", "main.ts");
  const child = spawn(process.execPath, [main, "mcp"], {
    cwd: lib.alpha.dir,
    env: { AGENT_WHISKER_HOME: lib.home, HOME: lib.homeDir },
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  try {
    const client = connect(child.stdin, child.stdout);
    const answer = await client.initialize({ protocolVersion: "2025-06-18" });
    assert.equal((answer.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
    const tools = (await client.request("tools/list")).result as { tools: unknown[] };
    assert.deepEqual(tools.tools, FROZEN);
    const found = await client.call("library_search", { queries: ["aardvark"] });
    assert.deepEqual((found.value as { project: unknown }).project, { id: lib.alpha.projectId, name: "alpha" });
    assert.deepEqual(hitDocs(found), [lib.alpha.docs.guide, lib.alpha.docs.notes].sort());
    child.stdin.end();
    const exit = await within(exited, 10_000, "the mcp process to exit after its input closed");
    assert.deepEqual(exit, { code: 0, signal: null }, stderr);
    assertAllProtocol(client);
    assert.ok(stderr.includes(lib.home), `the start line names the data directory: ${stderr}`);
    assert.ok(stderr.includes(process.execPath), `the start line names the node: ${stderr}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});

// ---------------------------------------------------------------------------
// Aggregate transport limits, fixed roots deadlines, and local-host URI rules
// ---------------------------------------------------------------------------

/** Roots-wait queue limit is independently pinned at 64 calls, not imported from implementation. */
const MAX_WAITING_CALLS = 64;

/** Queued call lines total at most 8 MiB, excluding final newline bytes. */
const MAX_WAITING_BYTES = 8 * MAX_LINE;

/** Output backlog threshold: with more than 16 MiB of writableLength waiting, the server starts no new work. */
const OUTPUT_BACKLOG = 16 * MAX_LINE;

/** Exact queue-overflow protocol error. */
const SERVER_BUSY = { code: -32000, message: "Server busy: too many tool calls are waiting for roots/list" };

/** search/catalog project.id, or undefined when no project exists. */
function projectIdOf(outcome: ToolOutcome): string | undefined {
  return (outcome.value as { project: { id: string } | null }).project?.id;
}

/** Response IDs received from messages[from] onward, excluding server requests, in arrival order. */
function answerIds(client: { messages: Message[] }, from: number): unknown[] {
  return client.messages
    .slice(from)
    .filter((message) => !("method" in message))
    .map((message) => message.id);
}

/**
 * Creates a catalog call line of exactly size bytes excluding newline, returned with newline.
 * Pad arguments.after with x rather than trailing whitespace so queue accounting includes real retained arguments.
 */
function callOfSize(id: string, size: number): Buffer {
  const line = (after: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "library_catalog", arguments: { after } },
    });
  const base = Buffer.byteLength(line(""));
  assert.ok(size >= base, `a call line is at least ${base} bytes`);
  const text = line("x".repeat(size - base));
  assert.equal(Buffer.byteLength(text), size);
  return Buffer.from(`${text}\n`);
}

// Queue at most 64 roots-wait calls and 8 MiB of their lines; reject overflow immediately with -32000
// without disturbing queued calls. A 65th call must answer before the following ping while 64 remain unanswered.
// Eight exact 1 MiB lines fit: counting newline would incorrectly reject the eighth; one more small call overflows.
// Rejected calls never answer again; after roots resolves, queued calls answer in order and new calls run directly.
// A nonexistent store makes all executed calls return NotAStore quickly; only ordering/admission matters here.
test("calls waiting for roots are capped in number and in bytes, and the rest are refused at once", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");

  // Call-count limit.
  const counted = startServer(t, fakeHost({ homeDir }), { rootsTimeoutMs: 60_000 });
  await counted.initialize({ roots: true });
  await counted.rootsRequest(1);
  const from = counted.messages.length;
  const queued = Array.from({ length: MAX_WAITING_CALLS }, (_, index) => `queued-${index + 1}`);
  for (const id of queued) counted.sendCall(id, "library_catalog", {});
  counted.sendCall("one-call-too-many", "library_catalog", {});
  counted.send({ jsonrpc: "2.0", id: "ping-after-calls", method: "ping" });
  await counted.response("ping-after-calls");
  assert.deepEqual(
    answerIds(counted, from),
    ["one-call-too-many", "ping-after-calls"],
    "the 65th call is refused at once, and the 64 before it are still waiting",
  );
  assert.deepEqual((await counted.response("one-call-too-many")).error, SERVER_BUSY);
  counted.answerRoots("roots-1", []);
  await counted.response(queued.at(-1));
  assert.deepEqual(answerIds(counted, from), ["one-call-too-many", "ping-after-calls", ...queued]);
  for (const id of queued) {
    const outcome = toolOutcome(await counted.response(id));
    assert.equal(outcome.text, NOT_A_STORE_TEXT, `${id} ran once roots settled`);
  }
  assert.equal(
    (await counted.call("library_catalog", {})).text,
    NOT_A_STORE_TEXT,
    "with roots settled a call runs at once",
  );
  await counted.end();
  assertAllProtocol(counted);

  // Byte-total limit.
  const sized = startServer(t, fakeHost({ homeDir }), { rootsTimeoutMs: 60_000 });
  await sized.initialize({ roots: true });
  await sized.rootsRequest(1);
  const sizedFrom = sized.messages.length;
  const big = Array.from({ length: MAX_WAITING_BYTES / MAX_LINE }, (_, index) => `big-${index + 1}`);
  for (const id of big) sized.write(callOfSize(id, MAX_LINE));
  sized.sendCall("one-byte-too-many", "library_catalog", {});
  sized.send({ jsonrpc: "2.0", id: "ping-after-big", method: "ping" });
  await sized.response("ping-after-big");
  assert.deepEqual(
    answerIds(sized, sizedFrom),
    ["one-byte-too-many", "ping-after-big"],
    "8 calls of exactly 1 MiB fill the 8 MiB, and the next call is refused at once",
  );
  assert.deepEqual((await sized.response("one-byte-too-many")).error, SERVER_BUSY);
  sized.answerRoots("roots-1", []);
  await sized.response(big.at(-1));
  assert.deepEqual(answerIds(sized, sizedFrom), ["one-byte-too-many", "ping-after-big", ...big]);
  for (const id of big) toolOutcome(await sized.response(id));
  await sized.end();
  assertAllProtocol(sized);
});

// Repeated list_changed must not reset the original roots-wait deadline.
// Send changes every 100 ms against a 400 ms deadline, bounded to 20 changes; calls must fall back to A
// while changes still arrive. Ignore/log both oldest and newest replies arriving after expiry.
// A subsequent list_changed starts a new wait/deadline and can switch calls to B.
// Leave no timers behind.
test("repeated list_changed notifications do not keep waiting calls past the deadline", async (t: TestContext) => {
  const lib = library(t);
  const { alpha, beta } = lib;
  const deadline = 400;
  const timersBefore = activeTimers();
  const host = lib.host(alpha.dir);
  const client = startServer(t, host, { rootsTimeoutMs: deadline });
  await client.initialize({ roots: true });
  await client.rootsRequest(1);
  const sentAt = performance.now();
  client.sendCall("held", "library_catalog", {});
  const heldAnswer = () => client.messages.find((message) => message.id === "held" && !("method" in message));
  let requests = 1;
  for (let round = 0; round < 20; round++) {
    await sleep(100);
    if (heldAnswer() !== undefined) break;
    client.notify("notifications/roots/list_changed");
    requests += 1;
    await client.rootsRequest(requests);
  }
  const held = heldAnswer();
  assert.ok(
    held !== undefined,
    `the waiting call was still not answered after ${requests} roots/list requests in ${Math.round(performance.now() - sentAt)} ms; the deadline is ${deadline} ms`,
  );
  assert.ok(requests >= 2, "list_changed arrived while the call was waiting");
  assert.equal(projectIdOf(toolOutcome(held)), alpha.projectId, "the call used the working directory");

  // Ignore all replies arriving after expiry.
  const latest = `roots-${requests}`;
  client.answerRoots(latest, [uri(beta.dir)]);
  client.answerRoots("roots-1", [uri(beta.dir)]);
  const after = await client.call("library_catalog", {});
  assert.equal(projectIdOf(after), alpha.projectId, "an answer that arrives after the deadline is dropped");
  for (const id of [latest, "roots-1"]) {
    assert.ok(
      host.stderr.some((line) => line.includes(`dropped a late answer to ${id}`)),
      `the late answer to ${id} is logged: ${host.stderr.join("")}`,
    );
  }

  // The next list_changed starts a new wait.
  client.notify("notifications/roots/list_changed");
  await client.rootsRequest(requests + 1);
  client.sendCall("next-wait", "library_catalog", {});
  await client.expectNone((message) => message.id === "next-wait", "the call ran before the new request settled", 100);
  client.answerRoots(`roots-${requests + 1}`, [uri(beta.dir)]);
  assert.equal(projectIdOf(toolOutcome(await client.response("next-wait"))), beta.projectId);
  await client.end();
  assertAllProtocol(client);
  assertNoTimerLeft(timersBefore, "no roots timer is left behind");
});

/**
 * Starts a relay child that copies its standard input to its standard output as fast as it is read, so a server whose
 * output is input writes into a real OS pipe: its writes complete only as the reader takes the bytes, as they do on
 * process.stdout when an MCP client reads it through a pipe. Read what was relayed from output. The child has a
 * 60-second kill deadline; after the test its input is closed and it is killed if it has not exited within WAIT_MS.
 */
function pipeRelay(t: TestContext): { input: Writable; output: Readable } {
  const child = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  t.after(async () => {
    child.stdin.end();
    try {
      await within(exited, WAIT_MS, "the relay to exit after its input closed");
    } catch {
      child.kill("SIGKILL");
      await exited;
    }
  });
  return { input: child.stdin, output: child.stdout };
}

/** Bound for answers of many MiB, which take a pipe, a relay and a JSON parse to arrive; only guards hangs. */
const LARGE_WAIT_MS = 20_000;

/** library() plus a user-scope note of 17 MiB and 64 KiB of ASCII text, so read can answer 17 MiB; returns its ID. */
function largeLibrary(t: TestContext): { lib: ReturnType<typeof library>; doc: string } {
  const lib = library(t);
  const body = `# Large synthetic note\n\n${"lantern ".repeat((17 * MAX_LINE + 64 * 1024) / 8)}\n`;
  const doc = withStore(lib.home, (store) => {
    const path = fileAt(join(lib.root, "large.md"), body);
    return store.ingestFile({ path, scope: "user", tier: "open", actor: "human", entry: "test" }, { homeDir: lib.root })
      .docId;
  });
  return { lib, doc };
}

/** A tools/call line reading maxBytes of doc from its start. */
function readCall(id: string, doc: string, maxBytes: number): unknown {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "library_read", arguments: { doc, max_bytes: maxBytes } },
  };
}

// Tool calls answer synchronously, so the replies to one input chunk are all written before the pipe can take any of
// them. A client that keeps reading must still get every answer however many bytes are in flight together: a 17 MiB
// answer followed by a ping, two 17 MiB reads sent together, and two 9 MiB reads and a ping. Each batch is one write
// into the server's input; the server writes into a real pipe (pipeRelay) that the client keeps emptying.
test("a client that keeps reading gets every answer however much output is in flight", async (t: TestContext) => {
  const { lib, doc } = largeLibrary(t);
  const batches: { what: string; reads: [string, number][]; ping?: string }[] = [
    { what: "a 17 MiB answer followed by a ping", reads: [["large", 17 * MAX_LINE]], ping: "ping-after" },
    {
      what: "two 17 MiB reads sent together",
      reads: [
        ["first", 17 * MAX_LINE],
        ["second", 17 * MAX_LINE],
      ],
    },
    {
      what: "two 9 MiB reads and a ping",
      reads: [
        ["first", 9 * MAX_LINE],
        ["second", 9 * MAX_LINE],
      ],
      ping: "ping-after",
    },
  ];
  for (const batch of batches) {
    await t.test(batch.what, async (t: TestContext) => {
      const relay = pipeRelay(t);
      const input = new PassThrough();
      const host = lib.host(lib.elsewhere);
      const server = createMcpServer({ host, input, output: relay.input, agents: EVERY_PROGRAM });
      t.after(() => input.end());
      const client = connect(input, relay.output);
      await client.initialize();
      const lines = batch.reads.map(([id, bytes]) => readCall(id, doc, bytes));
      if (batch.ping !== undefined) lines.push({ jsonrpc: "2.0", id: batch.ping, method: "ping" });
      client.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
      const ids = [...batch.reads.map(([id]) => id), ...(batch.ping === undefined ? [] : [batch.ping])];
      const answered = Promise.all(ids.map((id) => client.response(id, LARGE_WAIT_MS)));
      // A server that cuts the client off resolves done at once; report that instead of waiting for the bound.
      const first = await Promise.race([
        answered.then(
          () => "answered",
          () => "timed out",
        ),
        server.done.then(() => "stopped"),
      ]);
      assert.equal(first, "answered", `the server stopped answering: ${host.stderr.join("")}`);
      for (const [id, bytes] of batch.reads) {
        const value = toolOutcome(await client.response(id)).value as { text: string };
        assert.equal(Buffer.byteLength(value.text), bytes, `${id} returns all ${bytes} bytes it asked for`);
      }
      if (batch.ping !== undefined) assert.deepEqual((await client.response(batch.ping)).result, {});
      input.end();
      await within(server.done, WAIT_MS, "done after the input ended");
      assert.deepEqual(
        host.stderr.filter((line) => line.includes("not reading")),
        [],
        "a client that reads is never cut off",
      );
      assertAllProtocol(client);
    });
  }
});

/** Stall timeout injected into the tests below; the clock they inject decides when it has passed. */
const STALL_MS = 100;

/** Bytes of the largest tools/list reply in the tests below: the most a backlog can exceed OUTPUT_BACKLOG by. */
const TOOLS_LIST_REPLY_BYTES = Buffer.byteLength(
  `${JSON.stringify({ jsonrpc: "2.0", id: 13_999, result: { tools: TOOL_DEFINITIONS } })}\n`,
);

/** Lines of an initialize handshake, optionally a call held by the roots wait, then 14000 tools/list requests. */
function floodLines(options: { roots: boolean }): string {
  const messages: unknown[] = [
    {
      jsonrpc: "2.0",
      id: "init",
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: options.roots ? { roots: { listChanged: true } } : {} },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ];
  if (options.roots) {
    messages.push({
      jsonrpc: "2.0",
      id: "held",
      method: "tools/call",
      params: { name: "library_catalog", arguments: {} },
    });
  }
  for (let index = 0; index < 14_000; index++) messages.push({ jsonrpc: "2.0", id: index, method: "tools/list" });
  return messages.map((message) => `${JSON.stringify(message)}\n`).join("");
}

// A Writable that never completes _write simulates a client that reads nothing. Hold one roots-wait call, then send
// 14000 tools/list requests together, whose replies would total about 84 MB. Once more than 16 MiB wait, the server
// starts no new work and stops reading its input, so the backlog exceeds 16 MiB by at most the reply that crossed it.
// The stall is measured with the injected host.now(): stall checks passing in real time while that clock stands still
// cut nobody off. Once it shows outputStallMs without a completed write, the server logs the unread byte count once,
// resolves done, clears its timers, drops the held lines and the queued call without reading cwd, and reads no more.
test("a client that never reads is cut off once its output has not drained for the stall timeout", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  let clock = 0;
  let cwdReads = 0;
  const host = Object.defineProperty({ ...fakeHost({ homeDir, now: () => clock }) }, "cwd", {
    get() {
      cwdReads += 1;
      return homeDir;
    },
  });
  const timersBefore = activeTimers();
  const input = new PassThrough();
  const stalled = new Writable({
    write() {
      // Deliberately omit the callback: the peer reads nothing, so writes accumulate in writableLength.
    },
  });
  const server = createMcpServer({
    host,
    input,
    output: stalled,
    agents: EVERY_PROGRAM,
    rootsTimeoutMs: 60_000,
    outputStallMs: STALL_MS,
  });
  t.after(() => {
    input.end();
    stalled.destroy();
  });
  let stopped = false;
  void server.done.then(() => {
    stopped = true;
  });

  input.write(floodLines({ roots: true }));
  await sleep(STALL_MS * 3);
  const waiting = stalled.writableLength;
  assert.ok(
    waiting > OUTPUT_BACKLOG && waiting <= OUTPUT_BACKLOG + TOOLS_LIST_REPLY_BYTES,
    `${waiting} bytes are waiting; the server starts nothing new once more than ${OUTPUT_BACKLOG} are`,
  );
  assert.equal(stopped, false, "the stall is measured with host.now(), not by how often the check ran");
  assert.deepEqual(
    host.stderr.filter((line) => line.includes("not reading")),
    [],
    "not cut off yet",
  );
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "ping-during", method: "ping" })}\n`);
  await sleep(20);
  assert.ok(input.readableLength > 0, "the server does not read its input while the backlog lasts");

  clock += STALL_MS;
  await within(server.done, WAIT_MS, "done once the stall timeout passed");
  assert.equal(stalled.writableLength, waiting, "nothing more was written while the backlog lasted");
  const cutOff = host.stderr.filter((line) => line.includes("not reading"));
  assert.equal(cutOff.length, 1, `one line about the client that stopped reading: ${host.stderr.join("")}`);
  assert.ok(cutOff[0]?.includes(String(waiting)), `the line says how many bytes are waiting: ${cutOff[0]}`);
  assertNoTimerLeft(timersBefore, "the roots and stall timers are cleared");
  assert.equal(cwdReads, 0, "the waiting tool call is dropped, not run");

  // Later requests remain unread in the input buffer with no additional output/logs.
  const logged = host.stderr.length;
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "late-ping", method: "ping" })}\n`);
  await sleep(50);
  assert.ok(input.readableLength > 0, "the server no longer reads its input");
  assert.equal(stalled.writableLength, waiting, "nothing more is written");
  assert.equal(host.stderr.length, logged, "nothing more is logged");
});

// Draining is judged by progress, not by how long a backlog lasts. Ten pings answered before a 17 MiB read drain one
// at a time, each within the stall timeout, while the read keeps more than 16 MiB waiting for several timeouts in all
// (as host.now() counts them): the client is not cut off, and the ping held behind the read is answered once it drains.
test("a client that drains slowly is not cut off while its writes keep completing", async (t: TestContext) => {
  const { lib, doc } = largeLibrary(t);
  let clock = 0;
  const host = lib.host(lib.elsewhere, { now: () => clock });
  const input = new PassThrough();
  const pending: (() => void)[] = [];
  const written: string[] = [];
  const slow = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      written.push(chunk.subarray(0, 64).toString("utf8"));
      pending.push(() => callback());
    },
  });
  const server = createMcpServer({ host, input, output: slow, agents: EVERY_PROGRAM, outputStallMs: STALL_MS });
  t.after(() => {
    input.end();
    slow.destroy();
  });
  let stopped = false;
  void server.done.then(() => {
    stopped = true;
  });
  const answeredAfter = () => written.some((line) => line.includes('"id":"after"'));

  const lines: unknown[] = [
    { jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {} } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ];
  for (let index = 1; index <= 10; index++) lines.push({ jsonrpc: "2.0", id: `ping-${index}`, method: "ping" });
  lines.push(readCall("large", doc, 17 * MAX_LINE), { jsonrpc: "2.0", id: "after", method: "ping" });
  input.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  await within(
    (async () => {
      while (slow.writableLength <= OUTPUT_BACKLOG) await sleep(10);
    })(),
    WAIT_MS,
    "the 17 MiB answer to be written",
  );
  for (let round = 1; round <= 5; round++) {
    clock += STALL_MS - 1;
    const release = pending.shift();
    assert.ok(release !== undefined, "a write is in progress");
    release();
    await sleep(STALL_MS + 50);
    assert.equal(stopped, false, `still answered after ${clock} ms of backlog with a write every ${STALL_MS - 1} ms`);
    assert.ok(slow.writableLength > OUTPUT_BACKLOG, "the read keeps the backlog over the threshold");
  }
  assert.equal(answeredAfter(), false, "the ping behind the backlog is held");

  // The client catches up: the read drains and the held ping is answered.
  for (let step = 0; step < 20 && !answeredAfter(); step++) pending.shift()?.();
  assert.equal(answeredAfter(), true, `the held ping is answered once the read drained: ${JSON.stringify(written)}`);
  while (pending.length > 0) pending.shift()?.();
  input.end();
  await within(server.done, WAIT_MS, "done after the input ended");
  assert.deepEqual(
    host.stderr.filter((line) => line.includes("not reading")),
    [],
    "a client that keeps draining is never cut off",
  );
});

// Accept only empty/localhost file-URI hosts on every platform; reject remote names and IPv4/IPv6,
// including uppercase schemes/hosts, rather than allowing Windows UNC conversion.
// Preserve POSIX absolute and Windows drive URIs, localhost normalization, and percent decoding.
// fileUriToPath uses the explicit platform, touching neither filesystem nor network.
test("a file URI that names another host is not a root on any platform", () => {
  const remote = [
    "file://remote/share/repo",
    "file://server/share/x",
    "FILE://Remote/share/repo",
    "file://127.0.0.1/repo",
    "file://[::1]/repo",
  ];
  for (const platform of ["win32", "darwin", "linux"] as const) {
    for (const address of remote) assert.equal(fileUriToPath(address, platform), null, `${address} on ${platform}`);
  }
  for (const platform of ["darwin", "linux"] as const) {
    assert.equal(fileUriToPath("file:///Users/me/repo", platform), "/Users/me/repo", platform);
    assert.equal(fileUriToPath("file://localhost/Users/me/repo", platform), "/Users/me/repo", platform);
    assert.equal(fileUriToPath("file://LOCALHOST/Users/me/a%20b", platform), "/Users/me/a b", platform);
  }
  assert.equal(fileUriToPath("file:///C:/Users/me/repo", "win32"), "C:\\Users\\me\\repo");
  assert.equal(fileUriToPath("file://localhost/C:/repo", "win32"), "C:\\repo");
  assert.equal(fileUriToPath("file:///d:/a%20b", "win32"), "d:\\a b");
});
