import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import {
  EXTRACT_ENV,
  EXTRACT_MAX_ITEM_BYTES,
  EXTRACT_MAX_MEDIA,
  EXTRACT_MAX_TOTAL_BYTES,
  extractConfigured,
  extractFromFiles,
  extractFromLibrary,
  isLoopbackExtractUrl,
  probeExtract,
  slicePdfPages,
  validateExtractFields,
} from "../../packages/core/src/clairic.ts";
import { type Host, StoreError } from "../../packages/core/src/index.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { ingestPdf, ingestScoped, setupSearch } from "./search-helpers.ts";

const local = "http://127.0.0.1:8093/v1/systemone";
const remote = "https://extract.test/v1/systemone";
const fields = { total: { type: "number" } };
const reply = {
  model: "clairic-flash",
  answers: { total: { value: 12.5, confidence: 0.98, p_null: 0.01 } },
  truncated: false,
  usage: { input_tokens: 10 },
};
const made = Buffer.from("%PDF-1.4\nselected pages\n");
function machine(homeDir: string, url = local, additions: Partial<Pick<Host, "run" | "fetch" | "env">> = {}) {
  const run = additions.run;
  return fakeHost({
    homeDir,
    cwd: homeDir,
    env: { [EXTRACT_ENV.url]: url, ...additions.env },
    fetch: additions.fetch ?? (async () => Response.json(reply)),
    ...(run && { fallback: ({ command, args }) => run(command, args) }),
  });
}

test("configuration is opt-in and privacy follows the parsed endpoint hostname and protocol", () => {
  for (const enabled of [" OFF ", "0", "False", "no"])
    assert.equal(extractConfigured({ [EXTRACT_ENV.enabled]: enabled, [EXTRACT_ENV.url]: remote }), false);
  assert.equal(extractConfigured({ [EXTRACT_ENV.url]: " " }), false);
  assert.equal(extractConfigured({ [EXTRACT_ENV.url]: ` ${local} ` }), true);
  for (const url of [local, "https://LOCALHOST:9000/", "http://[::1]/", "http://127.0.0.2:8080/", "http://127.1.2.3/"])
    assert.equal(isLoopbackExtractUrl(url), true);
  for (const url of [
    remote,
    "https://localhost.example",
    "https://localhost@remote.invalid",
    "file://localhost/path",
    "http://127.0.0.1.example/",
    "http://128.0.0.1/",
    "bad",
  ])
    assert.equal(isLoopbackExtractUrl(url), false);
});

test("field schemas validate recursively and source-only defaults leave explicit choices and the input intact", () => {
  const nested = {
    order: {
      type: "object",
      fields: {
        items: { type: "list", item: { type: "enum", options: ["ok"] } },
        total: { type: "number", decimals: 2, source_only: false },
        time: { type: "time" },
      },
    },
    day: { type: "date" },
    note: { type: "text", instructions: "As printed" },
  };
  assert.deepEqual(validateExtractFields(nested, { sourceOnly: true }), {
    order: {
      type: "object",
      fields: {
        items: { type: "list", item: { type: "enum", options: ["ok"], source_only: true } },
        total: nested.order.fields.total,
        time: { type: "time", source_only: true },
      },
    },
    day: { type: "date", source_only: true },
    note: { ...nested.note, source_only: true },
  });
  assert.equal("source_only" in nested.day, false);
  for (const bad of [
    null,
    [],
    {},
    new Date(),
    { "": { type: "text" } },
    { ["x".repeat(129)]: { type: "text" } },
    ...[
      null,
      {},
      { type: "other" },
      { type: "enum", options: [] },
      { type: "enum", options: [1] },
      { type: "object", fields: {} },
      { type: "list" },
      { type: "text", source_only: "true" },
    ].map((field) => ({ field })),
  ])
    assert.throws(() => validateExtractFields(bad), { code: "InvalidArgument" });
});

test("qpdf uses a private temporary output, accepts warning PDFs and cleans up on every exit", () => {
  let directory = "";
  for (const [code, content, expected] of [
    [0, made, null],
    [3, made, null],
    [3, null, "ConvertFailed"],
    [3, Buffer.from("bad"), "ConvertFailed"],
    [2, null, "ConvertFailed"],
    [127, null, "NotAvailable"],
  ] as const) {
    const host: Pick<Host, "run"> = {
      run(command, args, options) {
        const out = args.at(-1);
        assert.ok(out);
        directory = dirname(out);
        assert.equal(command, "qpdf");
        if (process.platform !== "win32") assert.equal(statSync(directory).mode & 0o777, 0o700);
        assert.deepEqual(args, ["--empty", "--pages", "/original.pdf", "7,2", "--", out]);
        assert.equal(options?.timeoutMs, 30_000);
        if (content) writeFileSync(out, content);
        return { code, stdout: "", stderr: "private converter diagnostic" };
      },
    };
    const slice = () => slicePdfPages(host, "/original.pdf", [7, 2]);
    if (expected) assert.throws(slice, { code: expected });
    else assert.deepEqual(slice(), made);
    assert.equal(existsSync(directory), false);
  }
  for (const pages of [[], [0], [1.2], [Number.MAX_SAFE_INTEGER + 1], [1, 2, 3, 4, 5]])
    assert.throws(
      () => slicePdfPages({ run: () => assert.fail("no subprocess for invalid pages") }, "/missing.pdf", pages),
      { code: "InvalidArgument" },
    );
});

test("wire payload uses only the selected PDF bytes, image MIME types, text state and optional schema metadata", async (t) => {
  const { dir } = setupSearch(t);
  for (const name of ["one.pdf", "img.jpeg", "terms.md"])
    writeFileSync(join(dir, name), name === "one.pdf" ? "%PDF-original" : name);
  const called: string[] = [];
  const host = machine(dir, local, {
    env: { [EXTRACT_ENV.key]: "synthetic-key", [EXTRACT_ENV.model]: "local-model" },
    run: (_command, args) => {
      assert.equal(args[3], "5,2");
      const target = args.at(-1);
      assert.ok(target);
      writeFileSync(target, made);
      return { code: 0, stdout: "", stderr: "" };
    },
    fetch: async (url, init) => {
      assert.equal(init.method, "POST");
      assert.deepEqual(init.headers, { "content-type": "application/json", authorization: "Bearer synthetic-key" });
      called.push(url);
      assert.deepEqual(JSON.parse(init.body), {
        model: "local-model",
        fields: { total: { type: "number", source_only: true } },
        state: "context\n\nterms.md",
        reference_date: "2024-02-29",
        images: [{ content_type: "image/jpeg", base64: Buffer.from("img.jpeg").toString("base64") }],
        documents: [{ content_type: "application/pdf", base64: made.toString("base64") }],
      });
      return Response.json(reply);
    },
  });
  assert.deepEqual(
    await extractFromFiles(host, {
      fields,
      paths: ["one.pdf", "img.jpeg", "terms.md"],
      pages: [5, 2],
      state: "context",
      referenceDate: "2024-02-29",
      sourceOnly: true,
    }),
    reply,
  );
  assert.deepEqual(called, [local]);
  await assert.rejects(extractFromFiles(host, { fields, paths: [], state: "x", referenceDate: "2023-02-29" }), {
    code: "InvalidArgument",
  });
});

test("raw files enforce the decoded item, total and combined page/image limits before posting", async (t) => {
  const { dir } = setupSearch(t);
  assert.equal(EXTRACT_MAX_MEDIA, 4);
  assert.equal(EXTRACT_MAX_ITEM_BYTES, 4 * 1024 * 1024);
  assert.equal(EXTRACT_MAX_TOTAL_BYTES, 8 * 1024 * 1024);
  const counts = new Map([
    ["long.pdf", 5],
    ["four.pdf", 4],
  ]);
  for (const name of counts.keys()) writeFileSync(join(dir, name), made);
  const host = machine(dir, local, {
    run: (_command, args) => {
      if (args[0] === "--show-npages")
        return { code: 0, stdout: String(counts.get(basename(args[1] ?? ""))), stderr: "" };
      const out = args.at(-1);
      assert.ok(out);
      writeFileSync(out, made);
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  writeFileSync(join(dir, "big.webp"), Buffer.alloc(EXTRACT_MAX_ITEM_BYTES + 1));
  writeFileSync(join(dir, "exact.png"), Buffer.alloc(EXTRACT_MAX_ITEM_BYTES));
  writeFileSync(join(dir, "one.jpg"), "z");
  for (const [paths, reason] of [
    [["long.pdf"], /5 pages.*specify pages/],
    [["four.pdf", "one.jpg"], /at most 4/],
    [["big.webp"], /4 MiB/],
    [["exact.png", "exact.png", "one.jpg"], /8 MiB/],
  ] as const)
    await assert.rejects(extractFromFiles(host, { fields, paths }), reason);
  assert.equal(host.fetches.length, 0);
  await extractFromFiles(host, { fields, paths: ["exact.png", "exact.png"] });
  assert.equal(host.fetches.length, 1);
});

test("library privacy precedes local I/O; local text honors sections and cannot send a changed on-disk version", async (t) => {
  const { dir, store } = setupSearch(t);
  const { docId } = ingestScoped(
    store,
    dir,
    "private",
    "# Ledger\n\n## Totals\n\nPrivate total.\n\n## Notes\n\nOther text.\n",
    { tier: "personal" },
  );
  const input = { fields, scopes: ["user"], maxTier: "personal" as const, docId };
  const distant = machine(dir, remote);
  await assert.rejects(extractFromLibrary(store, distant, input), {
    code: "InvalidArgument",
    message: /non-open documents cannot be sent/,
  });
  await assert.rejects(extractFromLibrary(store, distant, { ...input, maxTier: "open" }), { code: "NoSuchDocument" });
  await assert.rejects(extractFromLibrary(store, distant, { ...input, scopes: ["agent:elsewhere"] }), {
    code: "NoSuchDocument",
  });
  assert.deepEqual([distant.fetches.length, distant.calls.length], [0, 0]);
  const states: string[] = [];
  const host = machine(dir, local, {
    fetch: async (_url, init) => {
      states.push(JSON.parse(init.body).state);
      return Response.json(reply);
    },
  });
  writeFileSync(join(dir, "notes", "private.md"), "unsaved replacement");
  await extractFromLibrary(store, host, { ...input, section: 1 });
  assert.match(states[0] ?? "", /Private total/);
  assert.doesNotMatch(states[0] ?? "", /Other text|replacement/);
  await extractFromLibrary(store, host, { ...input, chunk: 0 });
  assert.ok(states[1]);
  const open = ingestScoped(store, dir, "public", "public text");
  await extractFromLibrary(store, distant, { ...input, docId: open.docId });
  assert.equal(distant.fetches.length, 1);
});

test("library PDFs count stored pages, slice unchanged sources and never silently substitute text for visual pages", async (t) => {
  const { dir, store } = setupSearch(t);
  const large = ingestPdf(store, dir, "large", "a\fb\fc\fd\fe\f");
  const short = ingestPdf(store, dir, "short", "a\fb\f");
  const seen: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const host = machine(dir, remote, {
    run: (_command, args) => {
      assert.equal(args[0], "--empty");
      assert.ok(args[3]);
      seen.push(args[3]);
      const out = args.at(-1);
      assert.ok(out);
      writeFileSync(out, made);
      return { code: 3, stdout: "", stderr: "" };
    },
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return Response.json(reply);
    },
  });
  const input = { fields, scopes: ["user"], maxTier: "open" as const, docId: large.docId };
  await assert.rejects(extractFromLibrary(store, host, input), {
    code: "InvalidArgument",
    details: { pageCount: 5, maxPages: 4 },
  });
  assert.equal(host.calls.length, 0);
  await extractFromLibrary(store, host, { ...input, pages: [5, 1] });
  await extractFromLibrary(store, host, { ...input, docId: short.docId });
  assert.deepEqual(seen, ["5,1", "1,2"]);
  assert.deepEqual(bodies[0], {
    fields,
    documents: [{ content_type: "application/pdf", base64: made.toString("base64") }],
  });
  const path = join(dir, "papers", "large.pdf");
  const original = readFileSync(path);
  writeFileSync(path, "private replacement");
  await assert.rejects(extractFromLibrary(store, host, { ...input, pages: [1] }), { code: "MissingSource" });
  writeFileSync(path, original);
  rmSync(path);
  for (const extra of [{ pages: [1] }, { sourceOnly: true }])
    await assert.rejects(extractFromLibrary(store, host, { ...input, ...extra }), { code: "MissingSource" });
  await extractFromLibrary(store, host, input);
  assert.deepEqual(bodies.at(-1), { fields, state: "a\fb\fc\fd\fe\f" });
  assert.equal(bodies.length, 3);
});

test("exclusion on inputs, symlink targets or library locations prevents all requests", async (t) => {
  const { dir, store } = setupSearch(t);
  const { docId } = ingestScoped(store, dir, "private", "private");
  const notes = join(dir, "notes");
  writeFileSync(join(notes, ".agent-whisker-exclude"), "");
  const other = join(dir, "other");
  mkdirSync(other);
  symlinkSync(notes, join(other, "alias"), "dir");
  const host = machine(dir);
  for (const path of [join(notes, "private.md"), join(other, "alias", "private.md")])
    await assert.rejects(extractFromFiles(host, { fields, paths: [path] }), { code: "Excluded" });
  await assert.rejects(extractFromLibrary(store, host, { scopes: ["user"], maxTier: "open", docId, fields }), {
    code: "Excluded",
  });
  rmSync(join(notes, "private.md"));
  await assert.rejects(extractFromLibrary(store, host, { scopes: ["user"], maxTier: "open", docId, fields }), {
    code: "Excluded",
  });
  assert.equal(host.fetches.length, 0);
});

test("probe uses a synthetic number, omits credentials from diagnostics, and bounds an unresponsive fetch", async (t) => {
  const { dir } = setupSearch(t);
  for (const [env, state] of [
    [{}, "not-configured"],
    [{ [EXTRACT_ENV.enabled]: "off", [EXTRACT_ENV.url]: local }, "off"],
  ] as const) {
    const host = fakeHost({ homeDir: dir, env });
    assert.deepEqual(await probeExtract(host), { state });
    assert.equal(host.fetches.length, 0);
  }
  const endpoint = new URL(remote);
  endpoint.username = "synthetic-user";
  endpoint.password = "userinfo-marker";
  endpoint.search = "?token=query-secret";
  endpoint.hash = "secret";
  const url = endpoint.href;
  const env = { [EXTRACT_ENV.key]: "secret-bearer" };
  const healthy = machine(dir, url, {
    env,
    fetch: async (_url, init) => {
      assert.deepEqual(JSON.parse(init.body), { fields, state: "Total: $12.50" });
      return Response.json(reply);
    },
  });
  assert.deepEqual(await probeExtract(healthy), { state: "ok", ms: 0, url: remote, model: "clairic-flash" });
  for (const fetch of [
    async () => {
      throw new Error("while sending secret-bearer");
    },
    async () => {
      throw new StoreError("NotAvailable", "secret-bearer");
    },
    async () => new Response("untrusted-error-body", { status: 403 }),
    async () => Response.json({ answers: {} }),
    async () => new Response(null, { status: 307, headers: { location: "https://evil.invalid" } }),
  ]) {
    const host = machine(dir, url, { env, fetch });
    const result = await probeExtract(host);
    assert.equal(result.state, "failed");
    assert.doesNotMatch(JSON.stringify(result), /userinfo-marker|untrusted-error-body|secret|synthetic-user|evil/);
    assert.equal(host.fetches.length, 1);
  }
  const embeddedKey = await probeExtract(
    machine(dir, `${remote}/secret-bearer`, { env: { ...env, [EXTRACT_ENV.model]: "secret-bearer" } }),
  );
  assert.doesNotMatch(JSON.stringify(embeddedKey), /secret-bearer/);
  const hung = machine(dir, local, { fetch: () => new Promise<never>(() => {}) });
  await assert.rejects(extractFromFiles(hung, { fields, paths: [], state: "x", timeoutMs: 10 }), /timed out/);
});
