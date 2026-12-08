import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { mock, test } from "node:test";
import { agentsSetting } from "../../packages/core/src/index.ts";
import { createReloadPeer } from "../../packages/mcp/src/reload.ts";
import { createMcpServer, DEFAULT_WORKER_TIMEOUT_MS } from "../../packages/mcp/src/server.ts";
import { fakeHost } from "../helpers/fake-host.ts";

/** The longest rerank deadline in rerank.ts: a chat endpoint with thinking, RERANK_CHAT_THINKING_TOTAL_TIMEOUT_MS. */
const LONGEST_RERANK_MS = 35_000;

test("the default worker deadline is 120 seconds, longer than multi-batch rerank and query embedding", () => {
  assert.equal(DEFAULT_WORKER_TIMEOUT_MS, 120_000);
  assert.ok(DEFAULT_WORKER_TIMEOUT_MS > LONGEST_RERANK_MS * 3);
});

test("a forwarded call outlives a thinking judge and closes the worker only at the deadline", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let closedByPeer = false;
  const sent: string[] = [];
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => sent.push(chunk));
  const peer = createReloadPeer(
    {
      stdin,
      stdout,
      close: () => {
        closedByPeer = true;
      },
    },
    "darwin",
    "2025-06-18",
    "0.0.0-test",
    DEFAULT_WORKER_TIMEOUT_MS,
  );
  const answer = peer.call({ name: "library_search", arguments: { queries: ["lantern"] } }, "");
  answer.catch(() => {});
  // Let the initialize request go out, then answer it so the tools/call is sent.
  for (let i = 0; i < 5 && sent.length === 0; i++) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1, "initialize was sent");
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } })}\n`);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(sent.join("").includes('"tools/call"'), "the call was forwarded");
  mock.timers.tick(LONGEST_RERANK_MS + 5_000);
  assert.equal(peer.closed, false, "a judge thinking for 35 seconds is still waited for");
  mock.timers.tick(DEFAULT_WORKER_TIMEOUT_MS - LONGEST_RERANK_MS - 5_000);
  assert.equal(peer.closed, true, "the worker is closed at the deadline");
  assert.equal(closedByPeer, true);
  await assert.rejects(answer, /MCP worker unavailable/u);
});

test("a workerTimeoutMs that is not a positive integer is refused", (t) => {
  const host = fakeHost({ homeDir: process.platform === "win32" ? "C:\\fake" : "/fake" });
  for (const workerTimeoutMs of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () =>
        createMcpServer({
          host,
          input: new PassThrough(),
          output: new PassThrough(),
          agents: agentsSetting(undefined),
          workerTimeoutMs,
        }),
      { name: "TypeError", message: "workerTimeoutMs must be a positive integer of milliseconds" },
    );
  }
  t.diagnostic("no server was started");
});

test("MCP reload peer survives U+2028/U+2029, and worker timeout covers multi-batch rerank", async (t) => {
  assert.ok(DEFAULT_WORKER_TIMEOUT_MS >= 120_000, `expected >= 120s, got ${DEFAULT_WORKER_TIMEOUT_MS}`);

  // Reload peer survives U+2028 and U+2029 in worker JSON response.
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
});
