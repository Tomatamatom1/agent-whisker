import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXTRACT_ENV } from "../../packages/core/src/index.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, cli, fileAt, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

const fields = '{"total":{"type":"number"}}';
const local = "http://localhost:8093/v1/systemone";
const reply = {
  model: "clairic-flash",
  answers: { total: { value: 12.5, confidence: 0.98, p_null: 0 } },
  truncated: false,
  usage: { input_tokens: 16 },
};

test("extract works without init for state and local files; JSON preserves the response and text shows zero p_null", async (t) => {
  const root = tempRoot(t);
  const bodies: Record<string, unknown>[] = [];
  const pdfCalls: string[][] = [];
  const host = fakeHost({
    homeDir: root,
    cwd: root,
    env: { [EXTRACT_ENV.url]: local },
    fetch: async (url, init) => {
      assert.equal(url, local);
      bodies.push(JSON.parse(init.body));
      return Response.json(reply);
    },
    fallback: ({ command, args }) => {
      if (command !== "qpdf") return undefined;
      pdfCalls.push([...args]);
      const out = args.at(-1);
      assert.ok(out);
      writeFileSync(out, "%PDF-selected");
      return { code: 0 };
    },
  });
  const run = (...args: string[]) => cli(host, ["extract", ...args], { keyStore: memoryKeyStore() });
  const json = await run("--state", "Total: $12.50", "--fields", fields, "--json");
  assertExit(json, 0, "extract --state --json");
  assert.deepEqual(jsonOf(json), reply);
  assert.deepEqual(bodies[0], { fields: JSON.parse(fields), state: "Total: $12.50" });
  fileAt(join(root, "receipt.txt"), "Total: $12.50");
  const human = await run(
    "receipt.txt",
    "--fields",
    fields,
    "--source-only",
    "--reference-date",
    "2026-11-30",
    "--model",
    "test",
  );
  assertExit(human, 0, "extract receipt.txt");
  assert.match(human.stdout, /total: 12\.5\s+confidence: 0\.98\s+p_null: 0/);
  assert.deepEqual(bodies[1], {
    state: "Total: $12.50",
    fields: { total: { type: "number", source_only: true } },
    reference_date: "2026-11-30",
    model: "test",
  });
  fileAt(join(root, "invoice.pdf"), "%PDF-original");
  assertExit(await run("invoice.pdf", "--pages", "4,1", "--fields", fields), 0, "extract selected PDF pages");
  assert.equal(pdfCalls[0]?.[3], "4,1");
  assert.ok(bodies[2]?.documents);
  for (const args of [
    ["--fields", "{"],
    ["--pages", "1,,2", "--fields", fields],
    ["--state", "nothing"],
  ])
    assertExit(await run(...args), 2, `invalid extract arguments: ${args.join(" ")}`);
  assert.equal(existsSync(join(root, ".agent-whisker")), false);
});

test("extract reports missing inputs before requesting a configured backend", async (t) => {
  const host = fakeHost({ homeDir: tempRoot(t) });
  const run = (...args: string[]) => cli(host, ["extract", "--fields", fields, ...args]);
  assert.match((await run()).stderr, /needs a document, a file, or --state/);
  assert.match((await run("missing.txt")).stderr, /MissingSource/);
  assert.match((await run("--pages", "2x")).stderr, /--pages requires/);
  assert.deepEqual(host.fetches, []);
});

test("extract resolves a library ID in the current view and a URL override cannot bypass the remote tier block", async (t) => {
  const root = tempRoot(t);
  const host = fakeHost({
    homeDir: root,
    cwd: root,
    env: { [EXTRACT_ENV.url]: local },
    fetch: async () => Response.json(reply),
  });
  const run = (...args: string[]) => cli(host, args, { keyStore: memoryKeyStore() });
  assertExit(await run("init"), 0, "init temporary library");
  const file = fileAt(join(root, "bill.md"), "# Private statement\n\nTotal: $12.50\n");
  assertExit(await run("ingest", file, "--tier", "personal"), 0, "ingest personal file");
  const catalog = jsonOf(await run("catalog", "--json")) as { documents: { docId: string }[] };
  const id = catalog.documents[0]?.docId;
  assert.ok(id);
  assert.deepEqual(jsonOf(await run("extract", id, "--fields", fields, "--json")), reply);
  const refused = await run("extract", id, "--fields", fields, "--url", "https://remote.test/v1/systemone");
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /non-open documents/);
  assert.equal(host.fetches.length, 1);
});

test("doctor adds its synthetic extract check only when the switch or URL is nonblank", async (t) => {
  const root = tempRoot(t);
  const checks = async (env: Record<string, string>, fail = false) => {
    const host = fakeHost({
      homeDir: root,
      cwd: root,
      env,
      fetch: async (_url, init) => {
        assert.deepEqual(JSON.parse(init.body), { state: "Total: $12.50", fields: JSON.parse(fields) });
        return fail ? new Response("private", { status: 403 }) : Response.json(reply);
      },
    });
    const { checks } = jsonOf(await cli(host, ["doctor", "--json"], { keyStore: memoryKeyStore() })) as {
      checks: { id: string; status: string; detail: string }[];
    };
    return { row: checks.find(({ id }) => id === "extract"), calls: host.fetches.length };
  };
  for (const env of [
    {},
    { [EXTRACT_ENV.url]: " " },
    { [EXTRACT_ENV.key]: "only-key" },
    { [EXTRACT_ENV.model]: "only-model" },
  ])
    assert.deepEqual(await checks(env), { row: undefined, calls: 0 });
  assert.deepEqual(await checks({ [EXTRACT_ENV.enabled]: "off", [EXTRACT_ENV.url]: local }), {
    row: { id: "extract", status: "ok", detail: "switched off" },
    calls: 0,
  });
  assert.deepEqual(await checks({ [EXTRACT_ENV.enabled]: "on" }), {
    row: { id: "extract", status: "ok", detail: "not configured" },
    calls: 0,
  });
  assert.deepEqual(await checks({ [EXTRACT_ENV.url]: local }), {
    row: { id: "extract", status: "ok", detail: "clairic-flash: 0 ms" },
    calls: 1,
  });
  const failed = await checks({ [EXTRACT_ENV.url]: local }, true);
  assert.equal(failed.row?.status, "warn");
  assert.match(failed.row?.detail ?? "", /403/);
  assert.doesNotMatch(failed.row?.detail ?? "", /private/);
});
