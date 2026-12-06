// `agent-whisker index repair` and the semantic stage: repair removes derived/ (vectors.db with it) and, when the stage
// is configured, makes the vectors again after the index and the sessions, on store steps of their own, so that
// derived/ comes back from truth/ whole. Not configured it is what it was: the same lines, the same JSON keys, no
// request and no vectors.db. A refused configuration is one line and the repair succeeds. An endpoint that fails
// part-way, or a SIGINT or SIGTERM, ends it with what was embedded kept, a plain statement that the vectors are
// incomplete, and a status that says so.
//
// A fake endpoint answers every request (tests/helpers/fake-embed.ts) and a fake terminal carries the signals; nothing
// reaches the network or a real terminal, and every store is in the temporary directory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { HostFetch, HostTty } from "../../packages/core/src/host.ts";
import { fixtures } from "../core/store-helpers.ts";
import { CONCEPTS, NOTES, vectorMeta, vectorRows, withVectorsDb } from "../core/vector-helpers.ts";
import { type EmbedReply, embedFetch, embedRequests, TEST_EMBED_ENV } from "../helpers/fake-embed.ts";
import { assertExit, cli, dirAt, fileAt, hostTracker, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

const BASE_ENV = { AGENT_WHISKER_RERANK: "off" };

/** The sentence a repair ends with when the vectors are not whole. */
const INCOMPLETE =
  "the vectors are incomplete: the rest of derived/ is rebuilt and search works, finding by meaning only among the documents embedded so far";

/** The lines a repair of the four standard notes prints for the index and the sessions. */
const LEXICAL = [
  "derived/ was removed and rebuilt from truth/",
  "index synced: 4 added, 0 replaced, 0 removed, 0 failed",
  "no retained sessions, so there is no session index to rebuild",
];

/** A note of count sections of about 1.5 KB each, which the chunker makes one chunk apiece. */
function sections(name: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `# ${name} part ${i}\n\n${`${name} word${i} `.repeat(120)}\n`).join(
    "\n",
  );
}

/** Four notes of 150 chunks: a plan takes two of them (300 chunks), so a sync goes through two plans. */
const BIG_NOTES = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`big${i}`, sections(`big${i}`, 150)]));

/** A fake terminal: its signal listeners are kept so a test can send a signal, and counted so it can see none is left. */
function fakeTty(isTTY: boolean) {
  const listeners = new Map<string, Set<() => void>>();
  const tty: HostTty = {
    isTTY: () => isTTY,
    size: () => ({ cols: 80, rows: 24 }),
    write: () => {},
    setRaw: () => {},
    onInput: () => () => {},
    onResize: () => () => {},
    onSignal(signal, fn) {
      const set = listeners.get(signal) ?? new Set();
      listeners.set(signal, set);
      set.add(fn);
      return () => {
        set.delete(fn);
      };
    },
    onFatal: () => () => {},
    suspend: () => {},
  };
  return {
    tty,
    send: (signal: string) => {
      for (const fn of [...(listeners.get(signal) ?? [])]) fn();
    },
    listening: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  };
}

/**
 * A home with the notes ingested into the user scope and the index built, a host on it with the stage configured by
 * env (default: on, against the fake endpoint), and a CLI on it. endpoint swaps what answers the requests; other makes
 * a host of other settings on the same home, as when the settings change between two commands.
 */
async function setup(
  t: TestContext,
  options: { env?: Record<string, string>; notes?: Record<string, string>; sessions?: boolean } = {},
) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  let answer: HostFetch = embedFetch({ concepts: CONCEPTS });
  const host = hosts.host({
    homeDir,
    env: { ...BASE_ENV, ...(options.env ?? TEST_EMBED_ENV) },
    fetch: (url, init) => answer(url, init),
  });
  const keyStore = memoryKeyStore();
  const run = (argv: readonly string[]) => cli(host, argv, { keyStore });
  assertExit(await run(["init"]), 0, "init");
  for (const [name, text] of Object.entries(options.notes ?? NOTES)) {
    fileAt(join(homeDir, "notes", `${name}.md`), text);
  }
  assertExit(await run(["ingest", "notes"]), 0, "ingest");
  assertExit(await run(["index"]), 0, "index");
  if (options.sessions === true) {
    cpSync(join(fixtures, "sessions", "claude"), join(homeDir, ".claude"), { recursive: true });
    assertExit(await run(["sessions", "sync"]), 0, "sessions sync");
  }
  const other = (env: Record<string, string>) => {
    const made = hosts.host({ homeDir, env: { ...BASE_ENV, ...env }, fetch: embedFetch() });
    return { host: made, run: (argv: readonly string[]) => cli(made, argv, { keyStore }) };
  };
  return {
    host,
    hosts,
    run,
    other,
    home: join(homeDir, ".agent-whisker"),
    endpoint: (fetch: HostFetch) => {
      answer = fetch;
    },
  };
}

/** The fake endpoint, replying to the nth request as reply says. */
const endpointReplying = (reply: (nth: number) => EmbedReply): HostFetch =>
  embedFetch({ concepts: CONCEPTS, reply: (_request, nth) => reply(nth) });

/** One value for everything vectors.db holds: its meta and every row with its vector bytes; "absent" without the file. */
function vectorsDigest(home: string): string {
  const rows = withVectorsDb(home, (db) =>
    db
      .prepare(
        `SELECT scope, doc_id, text_hash, outline_hash, title, source, status, note, chunks, vectors
           FROM doc_vectors ORDER BY scope, doc_id`,
      )
      .all(),
  );
  if (rows === null) return "absent";
  const hash = createHash("sha256").update(JSON.stringify(vectorMeta(home)));
  for (const { vectors, ...row } of rows) {
    hash.update(JSON.stringify(row));
    if (vectors instanceof Uint8Array) hash.update(vectors);
  }
  return `${rows.length} rows ${hash.digest("hex")}`;
}

test("with the stage on, index repair makes the vectors again, byte for byte, and says the lexical part first", async (t) => {
  const { home, host, hosts, run, endpoint } = await setup(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const before = vectorsDigest(home);
  assert.match(before, /^4 rows /);
  const sent = embedRequests(host).length;

  // The index and the sessions are said before the first request: the vectors may take long.
  let saidFirst = "";
  const inner = embedFetch({ concepts: CONCEPTS });
  endpoint((url, init) => {
    saidFirst ||= host.stdout.join("");
    return inner(url, init);
  });
  const repaired = await run(["index", "repair"]);
  assertExit(repaired, 0, "index repair");
  assert.equal(repaired.stderr, "");
  assert.deepEqual(repaired.stdout.split("\n"), [
    ...LEXICAL,
    "embedded 4 documents (4 chunks) with test/embed in 0.0 s",
    "nothing is pending",
    "",
  ]);
  assert.equal(saidFirst.endsWith(`${LEXICAL.join("\n")}\n`), true, `said before the first request: ${saidFirst}`);
  assert.equal(vectorsDigest(home), before, "vectors.db holds the same rows, bytes included");
  assert.equal(embedRequests(host).length, sent + 1, "the four chunks went out once, in one request");

  const found = jsonOf(await run(["search", "自行车", "--no-rerank", "--json"])) as { semantic: unknown };
  assert.deepEqual(found.semantic, { applied: true, candidates: 4 }, "a search on the repaired store uses the vectors");
  hosts.assertAll();
});

test("with the two templates set, index repair makes the vectors again from the filled text, passage row and bytes included", async (t) => {
  const templates = {
    ...TEST_EMBED_ENV,
    AGENT_WHISKER_EMBED_QUERY_TEMPLATE: "task: search result | query: {text}",
    AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "title: {title} | text: {text}",
  };
  const { home, host, run, hosts } = await setup(t, { env: templates });
  assertExit(await run(["index", "embed"]), 0, "index embed");
  assert.equal(vectorMeta(home).passage, "title: {title} | text: {text}");
  const before = vectorsDigest(home);
  assertExit(await run(["index", "repair"]), 0, "index repair");
  assert.equal(vectorsDigest(home), before, "the same rows, the passage row, and the bytes");
  const sent = embedRequests(host).flatMap((request) => request.input);
  assert.equal(sent.length, 8, "four chunks went out for the embed and four for the repair");
  assert.ok(sent.every((text) => text.startsWith("title: ") && text.includes(" | text: ")));
  hosts.assertAll();
});

test("index repair --json adds the sync's own object as vectors, only with the stage configured", async (t) => {
  const { home, run, other, hosts } = await setup(t);
  const done = await run(["index", "repair", "--json"]);
  assertExit(done, 0, "index repair --json");
  const result = jsonOf(done) as Record<string, unknown>;
  assert.deepEqual(Object.keys(result), ["index", "sessions", "vectors"]);
  assert.deepEqual(result.index, { added: 4, replaced: 0, removed: 0, failed: 0 });
  assert.equal(result.sessions, null);
  assert.deepEqual(result.vectors, {
    state: "done",
    model: "test/embed",
    embedded: { documents: 4, chunks: 4 },
    failed: 0,
    pending: { documents: 0, chunks: 0 },
    ms: 0,
  });

  // The same home, the stage off: the lines and the keys it had before the stage, no request, no vectors.db.
  const quiet = other({});
  const text = await quiet.run(["index", "repair"]);
  assertExit(text, 0, "index repair, not configured");
  assert.equal(text.stdout, `${LEXICAL.join("\n")}\n`);
  assert.equal(text.stderr, "");
  const json = await quiet.run(["index", "repair", "--json"]);
  assertExit(json, 0, "index repair --json, not configured");
  assert.deepEqual(Object.keys(jsonOf(json) as object), ["index", "sessions"]);
  assert.equal(quiet.host.fetches.length, 0);
  assert.equal(existsSync(join(home, "derived", "vectors.db")), false, "repair removed vectors.db and made none");
  hosts.assertAll();
});

test("a refused configuration is one line, and the repair still succeeds without a request or a vectors.db", async (t) => {
  const { home, run, other, hosts } = await setup(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const wrong = other({
    ...TEST_EMBED_ENV,
    AGENT_WHISKER_EMBED_LOCAL: "on",
    AGENT_WHISKER_EMBED_URL: "https://embed.test/v1",
  });
  const reason =
    "AGENT_WHISKER_EMBED_LOCAL lets personal documents go only to a loopback address, and https://embed.test/v1 is not one";
  const text = await wrong.run(["index", "repair"]);
  assertExit(text, 0, "index repair with the stage refused");
  assert.equal(text.stdout, `${LEXICAL.join("\n")}\nthe vectors were not rebuilt: ${reason}\n`);
  assert.equal(text.stderr, "");
  const json = jsonOf(await wrong.run(["index", "repair", "--json"])) as { vectors: unknown };
  assert.deepEqual(json.vectors, { state: "refused", reason });
  assert.equal(wrong.host.fetches.length, 0);
  assert.equal(existsSync(join(home, "derived", "vectors.db")), false);
  hosts.assertAll();
});

test("an endpoint that fails part-way leaves what it embedded, says the vectors are incomplete, and exits 1", async (t) => {
  const { home, run, endpoint, hosts } = await setup(t, { notes: BIG_NOTES });
  // The first plan's two notes are 19 requests; every request after them finds the endpoint down.
  endpoint(endpointReplying((nth) => (nth < 19 ? "vectors" : "refuse")));
  const failed = await run(["index", "repair"]);
  assertExit(failed, 1, "index repair with the endpoint failing part-way");
  assert.equal(failed.stderr, "");
  assert.deepEqual(failed.stdout.split("\n"), [
    "derived/ was removed and rebuilt from truth/",
    "index synced: 4 added, 0 replaced, 0 removed, 0 failed",
    "no retained sessions, so there is no session index to rebuild",
    "embedded 2 documents (300 chunks) with test/embed in 0.0 s",
    "the embedding endpoint failed: the embedding endpoint is unreachable (ECONNREFUSED)",
    "pending: 2 documents (300 chunks); run agent-whisker index embed again to go on",
    INCOMPLETE,
    "",
  ]);
  assert.equal(vectorRows(home).length, 2, "what was embedded stays");

  const search = await run(["search", "big0", "--no-rerank", "--json"]);
  assertExit(search, 0, "search on the store the repair left");
  assert.ok((jsonOf(search) as { hits: unknown[] }).hits.length > 0, "the store is usable by words");

  const json = jsonOf(await run(["index", "repair", "--json"])) as { vectors: { state: string; pending: unknown } };
  assert.equal(json.vectors.state, "failed");
  assert.deepEqual(json.vectors.pending, { documents: 4, chunks: 600 }, "a second repair starts from nothing again");

  // The next `index embed` goes on from there and completes.
  endpoint(embedFetch({ concepts: CONCEPTS }));
  assertExit(await run(["index", "embed"]), 0, "index embed after the repair");
  assert.equal(vectorRows(home).length, 4);
  hosts.assertAll();
});

test("a SIGINT or SIGTERM ends the repair, and index embed, between two documents with the rest kept and the signal's status", async (t) => {
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    const { home, host, run, endpoint, hosts } = await setup(t, { notes: BIG_NOTES });
    const terminal = fakeTty(false);
    host.tty = terminal.tty;
    // The signal falls at the request fireAt of a command: the first plan's 300 chunks are 19 requests.
    let sent = 0;
    let fireAt = 24;
    const inner = embedFetch({ concepts: CONCEPTS });
    endpoint((url, init) => {
      if (++sent === fireAt) terminal.send(signal);
      return inner(url, init);
    });
    const stopped = await run(["index", "repair"]);
    assertExit(stopped, code, `index repair stopped by ${signal}`);
    assert.equal(stopped.stderr, "");
    assert.deepEqual(stopped.stdout.split("\n").slice(3), [
      "embedded 2 documents (300 chunks) with test/embed in 0.0 s",
      `stopped by ${signal} before the end`,
      "pending: 2 documents (300 chunks); run agent-whisker index embed again to go on",
      INCOMPLETE,
      "",
    ]);
    assert.equal(vectorRows(home).length, 2, `${signal}: the first plan's documents were kept`);
    assert.equal(terminal.listening(), 0, `${signal}: no signal listener is left`);

    // index embed goes on from there, and stops the same way when the signal falls in its first plan.
    sent = 0;
    fireAt = 10;
    const again = await run(["index", "embed"]);
    assertExit(again, code, `index embed stopped by ${signal}`);
    assert.deepEqual(again.stdout.split("\n"), [
      "embedded 0 documents (0 chunks) with test/embed in 0.0 s",
      `stopped by ${signal} before the end`,
      "pending: 2 documents (300 chunks); run agent-whisker index embed again to go on",
      "",
    ]);
    assert.equal(terminal.listening(), 0);
    fireAt = 0;
    assertExit(await run(["index", "embed"]), 0, "index embed to the end");
    assert.equal(vectorRows(home).length, 4);
    hosts.assertAll();
  }
});

test("a signal that comes when the sync is already whole changes nothing, and the listeners are always removed", async (t) => {
  const { host, run, hosts } = await setup(t);
  const terminal = fakeTty(false);
  host.tty = terminal.tty;
  const done = await run(["index", "repair"]);
  assertExit(done, 0, "index repair");
  assert.equal(terminal.listening(), 0, "the listeners are gone once the repair returns");
  terminal.send("SIGINT");
  assertExit(await run(["index", "embed"]), 0, "index embed");
  assert.equal(terminal.listening(), 0);
  hosts.assertAll();
});

test("progress goes to stderr only on a terminal, and is cleared at the end", async (t) => {
  const { host, run, hosts } = await setup(t);
  const plain = await run(["index", "repair"]);
  assert.equal(plain.stderr, "", "no terminal, no progress");
  host.tty = fakeTty(true).tty;
  const shown = await run(["index", "repair"]);
  assertExit(shown, 0, "index repair on a terminal");
  assert.equal(
    shown.stderr,
    "\rembedding: 4 documents left (4 chunks)\u001b[K\rembedding: 0 documents left (0 chunks)\u001b[K\r\u001b[K",
  );
  assert.equal(shown.stdout.split("\n").at(-2), "nothing is pending");
  hosts.assertAll();
});

test("with retained sessions the session index is rebuilt before the vectors are made", async (t) => {
  const { run, host, hosts } = await setup(t, { sessions: true });
  const repaired = await run(["index", "repair"]);
  assertExit(repaired, 0, "index repair");
  const lines = repaired.stdout.split("\n");
  assert.equal(lines[0], "derived/ was removed and rebuilt from truth/");
  assert.match(lines[1] ?? "", /^index synced: 4 added/);
  assert.match(lines[2] ?? "", /^session index rebuilt; synced \d+ files?: \d+ parsed/);
  assert.equal(lines[3], "embedded 4 documents (4 chunks) with test/embed in 0.0 s");
  assert.equal(host.fetches.length > 0, true);
  hosts.assertAll();
});
