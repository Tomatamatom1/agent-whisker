import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test } from "node:test";
import { agentsSetting, EXTRACT_ENV } from "../../packages/core/src/index.ts";
import { createMcpServer } from "../../packages/mcp/src/server.ts";
import type { ToolContext } from "../../packages/mcp/src/tools/context.ts";
import { callTool, UnknownToolError } from "../../packages/mcp/src/tools.ts";
import { ingestPdf, ingestScoped, setupSearch } from "../core/search-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";

const url = "http://localhost:8093/v1/systemone";
const fields = { total: { type: "number" } };
const answer = {
  model: "clairic-flash",
  answers: { total: { value: 12.5, confidence: 0.99, p_null: 0 } },
  usage: { input_tokens: 16 },
  truncated: false,
};

test("tools/list is byte-for-byte unchanged when disabled and appends exactly one read-only tool when enabled", async (t) => {
  const { dir } = setupSearch(t);
  const list = async (env: Record<string, string>) => {
    const host = fakeHost({ homeDir: dir, cwd: dir, env });
    const output = new PassThrough();
    let lines = "";
    output.setEncoding("utf8");
    output.on("data", (part) => {
      lines += part;
    });
    const input = Readable.from([
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: {} } }) +
        "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) +
        "\n",
    ]);
    await createMcpServer({ host, input, output, agents: agentsSetting(undefined) }).done;
    assert.equal(host.fetches.length, 0);
    return JSON.parse(lines.trimEnd().split("\n").at(-1) ?? "").result.tools as {
      name: string;
      annotations: unknown;
      inputSchema: { required: string[]; properties: Record<string, unknown> };
    }[];
  };
  const base = await list({});
  assert.equal(base.length, 7);
  assert.ok(!base.some((tool) => tool.name === "library_extract"));
  for (const env of [{ [EXTRACT_ENV.url]: " " }, { [EXTRACT_ENV.enabled]: "FALSE", [EXTRACT_ENV.url]: url }])
    assert.equal(JSON.stringify(await list(env)), JSON.stringify(base));
  const enabled = await list({ [EXTRACT_ENV.url]: url });
  assert.deepEqual(enabled.slice(0, -1), base);
  const tool = enabled.at(-1);
  assert.ok(tool);
  assert.equal(tool.name, "library_extract");
  assert.deepEqual(tool.annotations, { readOnlyHint: true });
  assert.deepEqual(tool.inputSchema.required, ["doc", "fields"]);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), [
    "doc",
    "pages",
    "section",
    "chunk",
    "fields",
    "state",
    "source_only",
    "reference_date",
  ]);
});

test("dispatch checks extraction arguments before opening any store and refuses disabled calls", (t) => {
  const home = join(setupSearch(t).dir, "absent");
  const ctx = (env: Record<string, string>) => ({ home, cwd: home, host: fakeHost({ homeDir: home, env }) });
  assert.throws(() => callTool({ name: "library_extract" }, ctx({})), UnknownToolError);
  const context = ctx({ [EXTRACT_ENV.url]: url });
  for (const args of [
    {},
    { doc: "x", fields: [] },
    { doc: "x", fields: {} },
    { doc: "x", fields: { total: { type: "sum" } } },
    ...[
      { pages: [] },
      { pages: [1, 2, 3, 4, 5] },
      { pages: [1.2] },
      { pages: ["1"] },
      { pages: [0] },
      { chunk: -1 },
      { section: 1.2 },
      { url },
      { tier: "open" },
      { path: "/tmp/x" },
    ].map((extra) => ({ doc: "x", fields, ...extra })),
  ]) {
    const value = callTool({ name: "library_extract", arguments: args }, context);
    assert.ok(!(value instanceof Promise));
    assert.equal(value.isError, true);
    assert.match(value.content[0]?.text ?? "", /InvalidArgument/);
  }
});

test("enabled extraction uses stored text, forwards the typed request and rejects personal documents on remote endpoints", async (t) => {
  const { dir, home, store } = setupSearch(t);
  const { docId } = ingestScoped(store, dir, "invoice", "# Statement\n\nTotal: $12.50\n", { tier: "personal" });
  const host = fakeHost({
    homeDir: dir,
    cwd: dir,
    env: { [EXTRACT_ENV.url]: url },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.deepEqual(body.fields, { total: { type: "number", source_only: true } });
      assert.match(body.state, /note\n\n.*Statement/s);
      assert.equal(body.reference_date, "2024-08-02");
      return Response.json(answer);
    },
  });
  const params = {
    name: "library_extract",
    arguments: { doc: docId, fields, source_only: true, state: "note", chunk: 0, reference_date: "2024-08-02" },
  };
  const result = await callTool(params, { home, cwd: dir, host });
  assert.notEqual(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0]?.text ?? ""), answer);
  const remote = fakeHost({ homeDir: dir, env: { [EXTRACT_ENV.url]: "https://remote.test/v1/systemone" } });
  const refused = await callTool(params, { home, cwd: dir, host: remote });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]?.text ?? "", /InvalidArgument.*non-open documents/);
  assert.equal(remote.fetches.length, 0);
});

test("library_extract slices PDF pages through ToolContext.host.run", async (t) => {
  const { dir, home, store } = setupSearch(t);
  const { docId } = ingestPdf(store, dir, "filing", "Page one\fPage two\fPage three\n");
  const pdfSlice = Buffer.from("%PDF-1.4\nsliced\n");
  const full = fakeHost({
    homeDir: dir,
    cwd: dir,
    env: { [EXTRACT_ENV.url]: url },
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.documents.length, 1);
      assert.equal(body.documents[0].content_type, "application/pdf");
      assert.equal(body.documents[0].base64, pdfSlice.toString("base64"));
      return Response.json(answer);
    },
  });
  const narrowHost: ToolContext["host"] = {
    env: full.env,
    ...(full.rerankKey ? { rerankKey: full.rerankKey } : {}),
    fetch: full.fetch,
    run: (cmd, args) => {
      assert.equal(cmd, "qpdf");
      const out = args.at(-1);
      assert.ok(out);
      writeFileSync(out, pdfSlice);
      return { code: 0, stdout: "", stderr: "" };
    },
    now: full.now,
    homeDir: full.homeDir,
  };
  const result = await callTool(
    { name: "library_extract", arguments: { doc: docId, pages: [2], fields } },
    { home, cwd: dir, host: narrowHost },
  );
  assert.notEqual(result.isError, true);
  assert.deepEqual(JSON.parse(result.content[0]?.text ?? ""), answer);
});
