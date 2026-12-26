import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import pkg from "../../packages/mcp/package.json" with { type: "json" };
import { TOOL_DEFINITIONS } from "../../packages/mcp/src/tools/definitions.ts";
import { library, startServer } from "./mcp-helpers.ts";

async function harness(t: TestContext, name: string) {
  const lib = library(t);
  const state = { now: 1, disk: pkg.version as string | null, schema: "", started: 0, closed: 0, fail: "", calls: 0 };
  const client = startServer(
    t,
    {
      ...lib.host(lib.elsewhere),
      now: () => state.now,
      spawnMcpWorker() {
        state.started++;
        const version = state.disk;
        const schema = state.schema;
        const fail = state.fail;
        if (fail === "spawn") return null;
        const stdin = new PassThrough(),
          stdout = new PassThrough();
        stdin.on("data", (chunk: Buffer) => {
          const { id, method, params } = JSON.parse(chunk.toString());
          const send = (result: unknown) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
          if (method === "initialize")
            send({
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "agent-whisker", version: fail === "version" ? "0.0.0" : version },
            });
          if (method === "tools/list")
            send({
              tools:
                fail === "bad"
                  ? [{}]
                  : TOOL_DEFINITIONS.map((tool, i) =>
                      i ? tool : { ...tool, description: schema || tool.description },
                    ),
            });
          if (method === "tools/call") {
            state.calls++;
            if (fail === "exit") {
              stdout.end();
              return;
            }
            send({ content: [{ type: "text", text: JSON.stringify({ version, note: "Existing note." }) }] });
          }
        });
        return {
          stdin,
          stdout,
          close() {
            state.closed++;
            stdin.destroy();
            stdout.destroy();
          },
        };
      },
    },
    { installedVersion: () => state.disk },
  );
  const init = await client.request("initialize", { capabilities: {}, clientInfo: { name, version: "1" } });
  client.notify("notifications/initialized");
  const notices = () => client.messages.filter((m) => m.method === "notifications/tools/list_changed").length;
  const list = async () =>
    ((await client.request("tools/list")).result as { tools: { description: string }[] }).tools[0]?.description;
  const ask = async () => {
    const result = await client.call("library_catalog", {});
    assert.equal(result.isError, false, result.text);
    return result.value as { version?: string; note?: string };
  };
  return { state, client, init, notices, list, ask };
}

for (const name of ["codex-mcp-client", "claude-code", "dsh-mcp-client", "antigravity", "pi", "proxy"]) {
  test(`${name}: updates without a disconnect and a single notice when tools change`, async (t) => {
    const { state, client, init, notices, list, ask } = await harness(t, name);
    assert.deepEqual((init.result as { capabilities: unknown }).capabilities, { tools: { listChanged: true } });
    await ask();
    assert.equal(state.started, 0);
    state.disk = "91.0.0";
    state.schema = "First version";
    const [a, b] = await Promise.all([ask(), ask()]);
    assert.equal(a.version, state.disk);
    assert.equal(b.version, state.disk);
    assert.match(a.note ?? "", /Existing note\..*(reconnect|new conversation)/i);
    assert.equal(b.note, "Existing note.");
    assert.equal(await list(), state.schema);
    assert.equal(state.started, 1);
    assert.equal(notices(), 1);
    state.disk = "91.0.1";
    assert.equal((await ask()).version, state.disk);
    assert.equal(notices(), 1);
    state.disk = "91.1.0";
    state.schema = "Second version";
    assert.equal(await list(), state.schema);
    assert.equal((await ask()).version, state.disk);
    assert.equal(notices(), 2);
    assert.equal(state.started, 3);
    assert.equal(state.closed, 2);
    await client.end();
    assert.equal(state.closed, 3);
  });
}
for (const fail of ["spawn", "version", "bad"]) {
  test(`a failed ${fail} retains a working version, gives advice and recovers on a new update`, async (t) => {
    const { state, notices, list, ask } = await harness(t, "pi");
    state.disk = "88.1.0";
    state.schema = "stable";
    await ask();
    state.disk = "88.2.0";
    state.schema = "broken";
    state.fail = fail;
    const fallback = await ask();
    assert.equal(fallback.version, "88.1.0");
    assert.match(fallback.note ?? "", /reconnect/i);
    assert.equal(await list(), "stable");
    assert.equal((await ask()).version, "88.1.0");
    assert.equal(state.started, 2);
    assert.equal(notices(), 1);
    state.disk = "88.3.0";
    state.schema = "better";
    state.fail = "";
    assert.equal((await ask()).version, state.disk);
    assert.equal(await list(), "better");
    assert.equal(notices(), 2);
  });
}
test("missing files and a disappearing worker always give a usable answer", async (t) => {
  const { state, client, ask } = await harness(t, "dsh-mcp-client");
  state.disk = null;
  assert.match((await ask()).note ?? "", /reconnect/i);
  assert.equal(state.started, 0);
  state.disk = "99.1.0";
  state.fail = "exit";
  const answer = await client.call("library_catalog", {});
  assert.equal(answer.isError, true);
  assert.match(answer.text, /reconnect/i);
  assert.equal(state.calls, 1);
});

test("a temporary install failure recovers on a later request without a version bump or a watch timer", async (t) => {
  const { state, ask, notices } = await harness(t, "codex-mcp-client");
  state.disk = "97.0.0";
  state.fail = "spawn";
  state.schema = "recovered";
  assert.match((await ask()).note ?? "", /reconnect/i);
  state.fail = "";
  state.now += 500;
  assert.equal((await ask()).version, undefined);
  assert.equal(state.started, 1);
  state.now += 60_000;
  assert.equal((await ask()).version, state.disk);
  assert.equal(notices(), 1);
  assert.equal(state.started, 2);
});
