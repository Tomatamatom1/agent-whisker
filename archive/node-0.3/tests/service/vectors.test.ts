// Tests the service's vector half (the semantic stage kept current in the background): a configured service embeds what
// the index holds and what arrives later, without any other command; a library larger than one half's budget is
// embedded in pieces, each round following the last on the next tick; an endpoint that is down leaves the service
// running, logged once, and no half follows a failed one for ten minutes; vectors another model or passage template
// made are left alone, those of other revisions replaced; a stop aborts a half under way and keeps what it embedded; a
// stage that is not configured or is refused leaves no trace; and `service status` shows lastVectors in both forms. The
// endpoint is a fake HostFetch (tests/helpers/fake-embed.ts); the stores are in the temporary directory, and nothing
// reaches the network. Every service is stopped and awaited before cleanup.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { EMBED_ENV } from "../../packages/core/src/index.ts";
import { EMBED_REV } from "../../packages/core/src/vectors.ts";
import * as service from "../../packages/service/src/index.ts";
import { assertExit, cli, jsonOf } from "../cli/cli-helpers.ts";
import { CONCEPTS, vectorMeta, vectorRows, vectorsPath } from "../core/vector-helpers.ts";
import {
  assertNoHandleHeld,
  BIG_NOTE_CHUNKS,
  BIG_PLAN_REQUESTS,
  type EmbedReply,
  embedFetch,
  sections,
  TEST_EMBED_ENV,
} from "../helpers/fake-embed.ts";
import type { FakeHost } from "../helpers/fake-host.ts";
import { indexed, ingest, pause, setup, until, withStore } from "./helpers.ts";

/** The longest idleMs: with it only a nudge, or the vector half's own request for the next tick, starts a round. */
const NEVER_IDLE = 2 ** 31 - 1;

type Vectors = {
  atMs: number;
  state: string;
  model: string;
  embedded: { documents: number; chunks: number };
  failed: number;
  pending: { documents: number; chunks: number };
  reason?: string;
};

/** service.json as written, read raw so the tests state the fields the contract names. */
function raw(home: string): { lastRunMs: number | null; lastError: unknown; lastVectors?: Vectors } {
  return JSON.parse(readFileSync(join(home, "run", "service.json"), "utf8"));
}

/** Ingests text as <name>.md in the user scope beside the store. */
function ingestText(home: string, name: string, text: string): void {
  const path = join(home, "..", `${name}.md`);
  writeFileSync(path, text);
  withStore(home, (store) => {
    store.ingestFile(
      { path, scope: "user", tier: "open", actor: "human", entry: "cli" },
      { homeDir: join(home, "..") },
    );
  });
}

/** The log lines (host.err) that mention the vector half. */
function vectorLines(host: FakeHost): string[] {
  return host.stderr
    .join("")
    .split("\n")
    .filter((line) => / vector /.test(line));
}

/** Runs one more round and waits for its vector half to end; returns what it recorded. */
async function nextHalf(host: FakeHost, home: string): Promise<Vectors> {
  const before = raw(home).lastVectors?.atMs;
  service.nudgeService(host);
  await until(() => raw(home).lastVectors?.atMs !== before, "the next vector half");
  return raw(home).lastVectors as Vectors;
}

test("a configured service embeds what the index holds and what arrives later, holding no lock while the endpoint works", {
  timeout: 30_000,
}, async (t: TestContext) => {
  const env = setup(t);
  for (const name of ["alpha", "beta", "gamma"]) ingest(env.home, name);
  const inner = embedFetch({ concepts: CONCEPTS });
  const host = env.host({
    env: TEST_EMBED_ENV,
    fetch: (url, init) => {
      assertNoHandleHeld(env.home);
      return inner(url, init);
    },
  });
  const running = env.start(host);
  await until(() => raw(env.home).lastVectors?.state === "done", "the first vector half");
  const first = raw(env.home).lastVectors as Vectors;
  assert.deepEqual(
    { ...first, atMs: typeof first.atMs },
    {
      atMs: "number",
      state: "done",
      model: "test/embed",
      embedded: { documents: 3, chunks: 3 },
      failed: 0,
      pending: { documents: 0, chunks: 0 },
    },
  );
  assert.equal(vectorRows(env.home).length, 3);
  assert.equal(raw(env.home).lastError, null);

  ingest(env.home, "delta");
  const later = await nextHalf(host, env.home);
  assert.deepEqual(
    [later.state, later.embedded, later.pending],
    ["done", { documents: 1, chunks: 1 }, { documents: 0, chunks: 0 }],
  );
  assert.equal(vectorRows(env.home).length, 4);

  const quiet = await nextHalf(host, env.home);
  assert.deepEqual([quiet.state, quiet.embedded.documents], ["done", 0], "nothing left: a half that has nothing to do");
  assert.deepEqual(vectorLines(host), [], "success writes no log line");
  assert.equal(await running.stop(), "stopped");
});

test("a library larger than one half is embedded in pieces, the next round starting on the next tick without a nudge or idle", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  for (let i = 0; i < 4; i++) ingestText(env.home, `big${i}`, sections(`big${i}`, BIG_NOTE_CHUNKS));
  let clock = Date.now();
  const inner = embedFetch({ concepts: CONCEPTS });
  const seen: ReturnType<typeof raw>[] = [];
  const host = env.host({
    env: TEST_EMBED_ENV,
    now: () => clock,
    fetch: (url, init) => {
      seen.push(raw(env.home));
      clock += 10_000;
      return inner(url, init);
    },
  });
  const running = env.start(host, { tickMs: 300, idleMs: NEVER_IDLE });
  await until(() => raw(env.home).lastVectors?.state === "done", "the rest, in the next round");
  const paused = seen.find((state) => state.lastVectors !== undefined)?.lastVectors;
  assert.equal(paused?.state, "paused");
  assert.deepEqual(
    [paused?.embedded, paused?.pending, paused?.reason],
    [{ documents: 2, chunks: 300 }, { documents: 2, chunks: 300 }, undefined],
  );
  assert.equal(new Set(seen.map((state) => state.lastRunMs)).size, 2, "two rounds asked the endpoint");
  const rest = raw(env.home).lastVectors as Vectors;
  assert.deepEqual(
    [rest.embedded, rest.pending],
    [
      { documents: 2, chunks: 300 },
      { documents: 0, chunks: 0 },
    ],
  );
  assert.equal(vectorRows(env.home).length, 4);

  await pause(700);
  assert.equal(raw(env.home).lastVectors?.atMs, rest.atMs, "and no round follows once nothing is pending");
  assert.equal(await running.stop(), "stopped");
});

test("an endpoint that is down leaves the service running with the index complete, says so once, and a recovery once", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  for (const name of ["alpha", "beta", "gamma"]) ingest(env.home, name);
  let reply: EmbedReply = "refuse";
  const host = env.host({ env: TEST_EMBED_ENV, fetch: embedFetch({ concepts: CONCEPTS, reply: () => reply }) });
  const running = env.start(host, { vectorRetryMs: 1 });
  await until(() => raw(env.home).lastVectors?.state === "failed", "the failed half");
  const failed = raw(env.home).lastVectors as Vectors;
  assert.equal(failed.reason, "the embedding endpoint is unreachable (ECONNREFUSED)");
  assert.deepEqual(
    [failed.embedded, failed.failed, failed.pending],
    [{ documents: 0, chunks: 0 }, 0, { documents: 3, chunks: 3 }],
  );
  assert.equal(failed.model, "test/embed");
  assert.equal(vectorRows(env.home).length, 0, "no vector was written");

  for (let i = 0; i < 3; i++) assert.equal((await nextHalf(host, env.home)).state, "failed");
  assert.equal(raw(env.home).lastError, null, "the document half is not failing");
  assert.equal(indexed(env.home), 3, "the index is complete");
  assert.equal(service.serviceRunning(env.home), true, "the service is still running");
  const lines = vectorLines(host);
  assert.equal(lines.length, 1, `one line for four failed rounds: ${lines.join(" | ")}`);
  assert.match(lines[0] ?? "", /service vector sync failed: the embedding endpoint is unreachable \(ECONNREFUSED\)$/);

  reply = "vectors";
  const back = await nextHalf(host, env.home);
  assert.deepEqual([back.state, back.embedded.documents, back.pending.documents], ["done", 3, 0]);
  assert.equal(vectorRows(env.home).length, 3);
  const after = vectorLines(host);
  assert.equal(after.length, 2);
  assert.match(after[1] ?? "", /service vector sync succeeded after 4 failed rounds since \d{4}-\d\d-\d\dT/);
  assert.equal(await running.stop(), "stopped");
});

test("after a failed half no vector half starts for ten minutes, while the rounds go on", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  for (const name of ["alpha", "beta"]) ingest(env.home, name);
  let clock = Date.UTC(2026, 11, 7, 9, 0, 0);
  let reply: EmbedReply = "hang";
  const host = {
    ...env.host({
      env: TEST_EMBED_ENV,
      now: () => clock,
      fetch: embedFetch({ concepts: CONCEPTS, reply: () => reply }),
    }),
    embedTimeouts: { batchMs: 20 },
  };
  const running = env.start(host, { idleMs: NEVER_IDLE });
  await until(() => raw(env.home).lastVectors?.state === "failed", "the failed half");
  const failed = raw(env.home).lastVectors as Vectors;
  assert.match(failed.reason ?? "", /did not answer within 20 ms/);
  const asked = host.fetches.length;

  clock += 9 * 60_000;
  ingest(env.home, "gamma");
  const before = raw(env.home).lastRunMs;
  service.nudgeService(host);
  await until(() => raw(env.home).lastRunMs !== before, "a round nine minutes later");
  await until(() => indexed(env.home) === 3, "the round indexed the new document");
  await pause(200);
  assert.equal(raw(env.home).lastVectors?.atMs, failed.atMs, "no vector half followed");
  assert.equal(host.fetches.length, asked, "and nothing was sent");

  clock += 60_000;
  reply = "vectors";
  const back = await nextHalf(host, env.home);
  assert.deepEqual([back.state, back.embedded.documents], ["done", 3]);
  assert.equal(await running.stop(), "stopped");
});

test("the service leaves vectors of another model or passage template alone and says which command replaces them, and replaces those of other revisions", {
  timeout: 60_000,
}, async (t: TestContext) => {
  for (const [name, made, check] of [
    [
      "model",
      { [EMBED_ENV.model]: "test/other" },
      /^the vectors are of the model test\/other, not test\/embed; .*agent-whisker index embed/,
    ],
    [
      "passage",
      { [EMBED_ENV.passageTemplate]: "passage: {text}" },
      /^the vectors were made with another passage template; .*agent-whisker index embed/,
    ],
  ] as const) {
    const env = setup(t, { name });
    for (const doc of ["alpha", "beta", "gamma"]) ingest(env.home, doc);
    const other = env.host({ env: { ...TEST_EMBED_ENV, ...made }, fetch: embedFetch({ concepts: CONCEPTS }) });
    assertExit(await cli(other, ["index", "embed"]), 0, `${name}: index embed with other settings`);
    const rows = vectorRows(env.home);
    const meta = vectorMeta(env.home);
    const host = env.host({ env: TEST_EMBED_ENV, fetch: embedFetch({ concepts: CONCEPTS }) });
    const running = env.start(host);
    await until(() => raw(env.home).lastVectors !== undefined, `${name}: the first vector half`);
    const last = raw(env.home).lastVectors as Vectors;
    assert.equal(last.state, "failed", name);
    assert.match(last.reason ?? "", check, name);
    assert.deepEqual(
      [last.embedded, last.failed, last.pending],
      [{ documents: 0, chunks: 0 }, 0, { documents: 3, chunks: 3 }],
      name,
    );
    assert.deepEqual(vectorRows(env.home), rows, `${name}: no row was deleted or written`);
    assert.deepEqual(vectorMeta(env.home), meta, `${name}: meta is as the command left it`);
    assert.equal(host.fetches.length, 0, `${name}: nothing was sent`);
    assert.equal(vectorLines(host).length, 1, `${name}: logged once`);
    assert.equal(await running.stop(), "stopped");
  }

  const env = setup(t, { name: "revisions" });
  for (const doc of ["alpha", "beta"]) ingest(env.home, doc);
  const host = env.host({ env: TEST_EMBED_ENV, fetch: embedFetch({ concepts: CONCEPTS }) });
  assertExit(await cli(host, ["index", "embed"]), 0, "index embed");
  const db = new DatabaseSync(vectorsPath(env.home));
  db.exec("UPDATE meta SET value = 'e0' WHERE key = 'embed_rev'");
  db.close();
  const running = env.start(host);
  await until(() => raw(env.home).lastVectors !== undefined, "the first vector half");
  const last = raw(env.home).lastVectors as Vectors;
  assert.deepEqual([last.state, last.embedded.documents], ["done", 2], "an upgrade is no disagreement");
  assert.equal(vectorMeta(env.home).embed_rev, EMBED_REV);
  assert.equal(await running.stop(), "stopped");

  const empty = setup(t, { name: "empty" });
  ingest(empty.home, "alpha");
  const quiet = empty.host({ env: { ...TEST_EMBED_ENV, [EMBED_ENV.model]: "test/other" }, fetch: embedFetch() });
  assertExit(await cli(quiet, ["index", "embed"]), 0, "index embed with another model");
  const rowless = new DatabaseSync(vectorsPath(empty.home));
  rowless.exec("DELETE FROM doc_vectors");
  rowless.close();
  const service2 = empty.start(empty.host({ env: TEST_EMBED_ENV, fetch: embedFetch({ concepts: CONCEPTS }) }));
  await until(() => raw(empty.home).lastVectors !== undefined, "the first vector half on a file with no rows");
  assert.deepEqual(
    [raw(empty.home).lastVectors?.state, vectorMeta(empty.home).model],
    ["done", "test/embed"],
    "a file that holds no row is no one's work",
  );
  assert.equal(await service2.stop(), "stopped");
});

test("a stop aborts a half under way promptly, and what it embedded stays", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  for (let i = 0; i < 4; i++) ingestText(env.home, `big${i}`, sections(`big${i}`, BIG_NOTE_CHUNKS));
  const host = env.host({
    env: TEST_EMBED_ENV,
    fetch: embedFetch({ concepts: CONCEPTS, reply: (_, nth) => (nth < BIG_PLAN_REQUESTS ? "vectors" : "hang") }),
  });
  const running = env.start(host);
  await until(() => host.fetches.length > BIG_PLAN_REQUESTS, "a request the endpoint never answers");
  const started = Date.now();
  assert.equal(await running.stop(), "stopped");
  assert.ok(Date.now() - started < 3_000, `the stop took ${Date.now() - started} ms`);
  assert.equal(vectorRows(env.home).length, 2, "the first plan's two documents stay");
  const last = raw(env.home).lastVectors as Vectors;
  assert.deepEqual([last.state, last.embedded.documents, last.pending.documents], ["paused", 2, 2]);
  assert.equal(service.serviceRunning(env.home), false);
});

test("a stage that is not configured or is refused costs nothing: no request, no vectors.db, no lastVectors", async (t: TestContext) => {
  for (const [name, hostEnv] of [
    ["unset", {}],
    [
      "refused",
      { ...TEST_EMBED_ENV, [EMBED_ENV.local]: "on", [EMBED_ENV.url]: "https://person:hunter2@embed.test/v1" },
    ],
    ["half", { [EMBED_ENV.url]: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_URL }],
  ] as const) {
    const env = setup(t, { name });
    ingest(env.home, "alpha");
    const host = env.host({ env: hostEnv, fetch: embedFetch({ concepts: CONCEPTS }) });
    const running = env.start(host, { idleMs: NEVER_IDLE });
    await until(() => raw(env.home).lastRunMs !== null, `${name}: the first round`);
    service.nudgeService(host);
    const before = raw(env.home).lastRunMs;
    await until(() => raw(env.home).lastRunMs !== before, `${name}: a second round`);
    const state = raw(env.home);
    assert.equal("lastVectors" in state, false, name);
    assert.equal(host.fetches.length, 0, name);
    assert.equal(existsSync(vectorsPath(env.home)), false, name);
    assert.deepEqual(vectorLines(host), [], name);
    assert.doesNotMatch(host.stderr.join(""), /hunter2/, name);
    assert.equal(await running.stop(), "stopped");
  }
});

test("a store step that throws is recorded as the half's failure and the service goes on, taking up the work once it is mended", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  for (const name of ["alpha", "beta"]) ingest(env.home, name);
  mkdirSync(join(env.home, "derived"), { recursive: true });
  writeFileSync(vectorsPath(env.home), "not a SQLite database");
  const host = env.host({ env: TEST_EMBED_ENV, fetch: embedFetch({ concepts: CONCEPTS }) });
  const running = env.start(host, { vectorRetryMs: 1 });
  await until(() => raw(env.home).lastVectors?.state === "failed", "the failed half");
  const failed = raw(env.home).lastVectors as Vectors;
  assert.match(failed.reason ?? "", /^[A-Za-z]+: \S/, "the reason names the store's error code");
  assert.deepEqual([failed.embedded, failed.failed], [{ documents: 0, chunks: 0 }, 0]);
  assert.equal(host.fetches.length, 0, "nothing was sent: the first plan failed");
  assert.equal(raw(env.home).lastError, null, "the document half is not failing");
  assert.equal(vectorLines(host).length, 1);

  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${vectorsPath(env.home)}${suffix}`, { force: true });
  const mended = await nextHalf(host, env.home);
  assert.deepEqual([mended.state, mended.embedded.documents], ["done", 2]);
  assert.equal(await running.stop(), "stopped");
});

const AT = Date.UTC(2026, 11, 7, 9, 30, 0);
const OLD_STATE = {
  pid: 4242,
  startedMs: Date.UTC(2026, 11, 7, 9, 0, 0),
  lastRunMs: Date.UTC(2026, 11, 7, 9, 30, 0),
  lastResult: { added: 1, replaced: 0, removed: 0, failed: 0 },
  lastError: null,
};
const DONE = {
  atMs: AT,
  state: "done",
  model: "granite-embedding-97m-multilingual-r2",
  embedded: { documents: 24, chunks: 72 },
  failed: 0,
  pending: { documents: 0, chunks: 0 },
};

function putState(home: string, value: unknown): void {
  mkdirSync(join(home, "run"), { recursive: true });
  writeFileSync(join(home, "run", "service.json"), `${JSON.stringify(value)}\n`);
}

test("service status shows lastVectors as one short phrase and as the object under state.lastVectors, and a state without it as before", async (t: TestContext) => {
  const env = setup(t);
  const host = env.host();
  putState(env.home, OLD_STATE);
  const plain = (await cli(host, ["service", "status"])).stdout;
  assert.doesNotMatch(plain, /vectors/);

  const cases: [unknown, string][] = [
    [
      DONE,
      "vectors: done with granite-embedding-97m-multilingual-r2, embedded 24 documents (72 chunks), nothing pending, at 2026-12-07T09:30:00.000Z",
    ],
    [
      {
        ...DONE,
        state: "paused",
        embedded: { documents: 256, chunks: 256 },
        pending: { documents: 400, chunks: 9000 },
      },
      "vectors: paused with granite-embedding-97m-multilingual-r2, embedded 256 documents (256 chunks), 400 documents (9000 chunks) pending, at 2026-12-07T09:30:00.000Z",
    ],
    [
      {
        ...DONE,
        state: "failed",
        failed: 2,
        embedded: { documents: 1, chunks: 1 },
        pending: { documents: 1, chunks: 1 },
        reason: "the embedding endpoint is unreachable (ECONNREFUSED)",
      },
      "vectors: failed with granite-embedding-97m-multilingual-r2: the embedding endpoint is unreachable (ECONNREFUSED), embedded 1 document (1 chunk), 2 failed, 1 document (1 chunk) pending, at 2026-12-07T09:30:00.000Z",
    ],
  ];
  for (const [lastVectors, phrase] of cases) {
    putState(env.home, { ...OLD_STATE, lastVectors });
    const text = await cli(host, ["service", "status"]);
    assertExit(text, 0, "status with lastVectors");
    assert.equal(text.stdout, `${plain.trimEnd()}; ${phrase}\n`);
    assert.equal(text.stdout.trimEnd().split("\n").length, 1, "still one line");
    const json = jsonOf(await cli(host, ["service", "status", "--json"])) as { state: { lastVectors: unknown } };
    assert.deepEqual(json.state.lastVectors, lastVectors);
  }
});

test("service status skips a lastVectors of another form", async (t: TestContext) => {
  const env = setup(t);
  const host = env.host();
  putState(env.home, OLD_STATE);
  const plain = (await cli(host, ["service", "status"])).stdout;
  for (const lastVectors of [
    null,
    "done",
    42,
    {},
    { ...DONE, state: "stopped" },
    { ...DONE, atMs: "now" },
    { ...DONE, model: 7 },
    { ...DONE, embedded: { documents: 24 } },
    { ...DONE, pending: null },
    { ...DONE, failed: "0" },
    { ...DONE, reason: 5 },
  ]) {
    putState(env.home, { ...OLD_STATE, lastVectors });
    const text = await cli(host, ["service", "status"]);
    assertExit(text, 0, `lastVectors ${JSON.stringify(lastVectors)}`);
    assert.equal(text.stdout, plain, `lastVectors ${JSON.stringify(lastVectors)}`);
  }
});
