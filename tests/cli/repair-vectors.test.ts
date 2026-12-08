import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { CRASH_EXIT_CODE } from "../../packages/core/src/crashpoints.ts";
import type { HostFetch, HostTty } from "../../packages/core/src/host.ts";
import { openStore } from "../../packages/core/src/index.ts";
import { runFixture } from "../core/crash-helpers.ts";
import { ageRequestFiles } from "../core/evidence-helpers.ts";
import { fixtures } from "../core/store-helpers.ts";
import { CONCEPTS, NOTES, vectorMeta, vectorRows, withVectorsDb } from "../core/vector-helpers.ts";
import {
  BIG_NOTE_CHUNKS,
  BIG_PLAN_REQUESTS,
  type EmbedReply,
  embedFetch,
  embedRequests,
  sections,
  TEST_EMBED_ENV,
} from "../helpers/fake-embed.ts";
import { assertExit, cli, dirAt, hostTracker, initWithNotes, jsonOf, memoryKeyStore, tempRoot } from "./cli-helpers.ts";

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

/** Four notes of 150 chunks: a plan takes two of them (300 chunks), so a sync goes through two plans. */
const BIG_NOTES = Object.fromEntries(
  Array.from({ length: 4 }, (_, i) => [`big${i}`, sections(`big${i}`, BIG_NOTE_CHUNKS)]),
);

/** The request of the second plan at which a signal comes: after the first plan's documents are kept. */
const SECOND_PLAN_REQUEST = 5;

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
  await initWithNotes(run, homeDir, options.notes ?? NOTES);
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

test("with the stage on, index repair keeps current vectors without a request, and --vectors makes them again, byte for byte, saying the lexical part first", async (t) => {
  const { home, host, hosts, run, endpoint } = await setup(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const before = vectorsDigest(home);
  assert.match(before, /^4 rows /);
  const kept = await run(["index", "repair"]);
  assertExit(kept, 0, "index repair");
  assert.deepEqual(kept.stdout.split("\n"), [
    ...LEXICAL,
    "embedded 0 documents (0 chunks) with test/embed in 0.0 s",
    "nothing is pending",
    "",
  ]);
  assert.equal(vectorsDigest(home), before, "the healthy vectors.db was kept as it was");
  const sent = embedRequests(host).length;
  assert.equal(sent, 1, "the repair sent nothing: the kept vectors match the rebuilt index");

  let saidFirst = "";
  const inner = embedFetch({ concepts: CONCEPTS });
  endpoint((url, init) => {
    saidFirst ||= host.stdout.join("");
    return inner(url, init);
  });
  const repaired = await run(["index", "repair", "--vectors"]);
  assertExit(repaired, 0, "index repair --vectors");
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

test("with the two templates set, index repair --vectors makes the vectors again from the filled text, passage row and bytes included", async (t) => {
  const templates = {
    ...TEST_EMBED_ENV,
    AGENT_WHISKER_EMBED_QUERY_TEMPLATE: "task: search result | query: {text}",
    AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE: "title: {title} | text: {text}",
  };
  const { home, host, run, hosts } = await setup(t, { env: templates });
  assertExit(await run(["index", "embed"]), 0, "index embed");
  assert.equal(vectorMeta(home).passage, "title: {title} | text: {text}");
  const before = vectorsDigest(home);
  assertExit(await run(["index", "repair", "--vectors"]), 0, "index repair --vectors");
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
    shortened: 0,
    failed: 0,
    pending: { documents: 0, chunks: 0 },
    ms: 0,
  });

  const quiet = other({});
  const text = await quiet.run(["index", "repair"]);
  assertExit(text, 0, "index repair, not configured");
  assert.equal(text.stdout, `${LEXICAL.join("\n")}\n`);
  assert.equal(text.stderr, "");
  const json = await quiet.run(["index", "repair", "--json"]);
  assertExit(json, 0, "index repair --json, not configured");
  assert.deepEqual(Object.keys(jsonOf(json) as object), ["index", "sessions"]);
  assert.equal(quiet.host.fetches.length, 0);
  assert.equal(existsSync(join(home, "derived", "vectors.db")), true, "repair kept the healthy vectors.db");
  const dropped = await quiet.run(["index", "repair", "--vectors"]);
  assertExit(dropped, 0, "index repair --vectors, not configured");
  assert.equal(dropped.stdout, `${LEXICAL.join("\n")}\n`);
  assert.equal(quiet.host.fetches.length, 0);
  assert.equal(existsSync(join(home, "derived", "vectors.db")), false, "--vectors removed vectors.db and made none");
  hosts.assertAll();
});

test("a refused configuration is one line, and the repair still succeeds without a request, keeping the vectors or, with --vectors, leaving none", async (t) => {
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
  assert.equal(existsSync(join(home, "derived", "vectors.db")), true, "the healthy vectors.db was kept");
  const dropped = await wrong.run(["index", "repair", "--vectors"]);
  assertExit(dropped, 0, "index repair --vectors with the stage refused");
  assert.equal(dropped.stdout, `${LEXICAL.join("\n")}\nthe vectors were not rebuilt: ${reason}\n`);
  assert.equal(wrong.host.fetches.length, 0);
  assert.equal(existsSync(join(home, "derived", "vectors.db")), false);
  hosts.assertAll();
});

test("index repair keeps a healthy vectors.db with the endpoint down, and drops a damaged one, an older or newer one included, to make it again", async (t) => {
  const { home, host, run, endpoint, hosts } = await setup(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const before = vectorsDigest(home);
  const path = join(home, "derived", "vectors.db");
  const change = (sql: string) => () => {
    const db = new DatabaseSync(path);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };

  endpoint(endpointReplying(() => "refuse"));
  const down = await run(["index", "repair"]);
  assertExit(down, 0, "index repair with the endpoint down");
  assert.equal(down.stdout.split("\n").at(-2), "nothing is pending");
  assert.equal(vectorsDigest(home), before, "kept whole: nothing needed the endpoint");

  endpoint(embedFetch({ concepts: CONCEPTS }));
  for (const [what, damage] of [
    ["not a database", () => writeFileSync(path, "not a SQLite database, only text\n".repeat(400))],
    ["a blob of the wrong length", change("UPDATE doc_vectors SET vectors = zeroblob(3) WHERE rowid = 1")],
    ["dims beyond the kernel", change("UPDATE meta SET value = '5000' WHERE key = 'dims'")],
    ["an older version", change("PRAGMA user_version = 0")],
    ["a newer version", change("PRAGMA user_version = 9")],
    ["another application id", change("PRAGMA application_id = 7")],
  ] as const) {
    damage();
    const sent = embedRequests(host).length;
    assertExit(await run(["index", "repair"]), 0, `index repair of ${what}`);
    assert.equal(embedRequests(host).length, sent + 1, `${what}: every chunk went out again`);
    assert.equal(vectorsDigest(home), before, `${what}: made again, byte for byte`);
  }
  hosts.assertAll();
});

// A default repair killed after it moved derived/ aside, at derived.renamed (no derived/ yet) or derived.recreated (an
// empty one), leaves the healthy vectors.db in the moved-aside directory. Repaired again, with the stage not configured
// or the endpoint down, the store gets it back byte for byte instead of losing it with the leftovers, also when an
// ordinary open of the store (as MCP, a search or the service makes, once the killed repair's request is stale) comes
// first; repaired again with --vectors, it goes with them.
test("index repair retried after a kill with derived/ moved aside keeps the healthy vectors.db, byte for byte", async (t) => {
  const { home, run, other, endpoint, hosts } = await setup(t);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  const before = vectorsDigest(home);
  assert.match(before, /^4 rows /);
  const quiet = other({});
  endpoint(endpointReplying(() => "refuse"));
  const asides = () => readdirSync(home).filter((name) => name.startsWith("derived.removing-"));
  const kill = async (point: string, label: string) => {
    const child = await runFixture("maintenance-op.ts", [home, "rebuild", "{}"], point);
    assert.equal(child.code, CRASH_EXIT_CODE, `${label}: the repair died at ${point}: ${child.stdout}${child.stderr}`);
    const [aside, ...more] = asides();
    assert.deepEqual(more, [], `${label}: one moved-aside directory`);
    assert.equal(existsSync(join(home, aside ?? "", "vectors.db")), true, `${label}: the vectors were moved aside`);
    assert.equal(existsSync(join(home, "derived")), point === "derived.recreated", `${label}: derived/`);
    assert.equal(existsSync(join(home, "derived", "vectors.db")), false, `${label}: none in derived/`);
    // The killed repair's request file would hold the store for 30 seconds more.
    ageRequestFiles(home);
  };
  for (const point of ["derived.renamed", "derived.recreated"]) {
    for (const [stage, again, opened] of [
      ["the stage not configured", quiet.run, false],
      ["the endpoint down", run, false],
      ["an ordinary open first, the stage not configured", quiet.run, true],
      ["an ordinary open first, the endpoint down", run, true],
    ] as const) {
      const label = `${point}, ${stage}`;
      await kill(point, label);
      if (opened) {
        // Not a repair: a reader's open, holding the shared lock, cleans up what maintenance left behind.
        openStore({ home, yieldCheck: false }).close();
        const [aside, ...more] = asides();
        assert.deepEqual(more, [], `${label}: one moved-aside directory after the open`);
        assert.equal(
          existsSync(join(home, aside ?? "", "vectors.db")),
          true,
          `${label}: the open kept the moved-aside vectors.db while derived/ has none`,
        );
      }
      assertExit(await again(["index", "repair"]), 0, `${label}: index repair again`);
      assert.equal(vectorsDigest(home), before, `${label}: the healthy vectors.db came back whole`);
      assert.deepEqual(asides(), [], `${label}: no moved-aside directory is left`);
    }
  }
  for (const point of ["derived.renamed", "derived.recreated"]) {
    await kill(point, `${point}, --vectors`);
    assertExit(await quiet.run(["index", "repair", "--vectors"]), 0, `${point}: index repair --vectors again`);
    assert.equal(vectorsDigest(home), "absent", `${point}: --vectors let the moved-aside vectors go`);
    assert.deepEqual(asides(), [], `${point}: no moved-aside directory is left`);
    endpoint(embedFetch({ concepts: CONCEPTS }));
    assertExit(await run(["index", "embed"]), 0, `${point}: index embed`);
    assert.equal(vectorsDigest(home), before);
    endpoint(endpointReplying(() => "refuse"));
  }
  hosts.assertAll();
});

test("an endpoint that fails part-way leaves what it embedded, says the vectors are incomplete, and exits 1", async (t) => {
  const { home, run, endpoint, hosts } = await setup(t, { notes: BIG_NOTES });
  endpoint(endpointReplying((nth) => (nth < BIG_PLAN_REQUESTS ? "vectors" : "refuse")));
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
  assert.deepEqual(json.vectors.pending, { documents: 2, chunks: 300 }, "a second repair goes on from what was kept");
  assert.equal(vectorRows(home).length, 2, "what was embedded is kept by the repair");
  const forced = jsonOf(await run(["index", "repair", "--vectors", "--json"])) as {
    vectors: { state: string; pending: unknown };
  };
  assert.equal(forced.vectors.state, "failed");
  assert.deepEqual(forced.vectors.pending, { documents: 4, chunks: 600 }, "--vectors starts from nothing again");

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
    let sent = 0;
    let fireAt = BIG_PLAN_REQUESTS + SECOND_PLAN_REQUEST;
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
  const shown = await run(["index", "repair", "--vectors"]);
  assertExit(shown, 0, "index repair --vectors on a terminal");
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

/** Runs change on a read-write connection to the store's vectors.db, then closes it. */
function changeVectors(home: string, change: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(join(home, "derived", "vectors.db"));
  try {
    change(db);
  } finally {
    db.close();
  }
}

/**
 * A CLI home with the four notes indexed and embedded through the fake endpoint (swappable with endpoint), a CLI on a
 * host of the same home without the stage (bare), and the data directory.
 */
async function embedded(t: TestContext) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  let answer: HostFetch = embedFetch({ concepts: CONCEPTS });
  const host = hosts.host({
    homeDir,
    env: { ...BASE_ENV, ...TEST_EMBED_ENV },
    fetch: (url, init) => answer(url, init),
  });
  const bareHost = hosts.host({ homeDir, env: BASE_ENV });
  const keyStore = memoryKeyStore();
  const run = (argv: readonly string[]) => cli(host, argv, { keyStore });
  const bare = (argv: readonly string[]) => cli(bareHost, argv, { keyStore });
  await initWithNotes(run, homeDir, NOTES);
  assertExit(await run(["index", "embed"]), 0, "index embed");
  return {
    host,
    hosts,
    run,
    bare,
    bareHost,
    home: join(homeDir, ".agent-whisker"),
    endpoint: (fetch: HostFetch) => {
      answer = fetch;
    },
  };
}

test("index repair keeps a healthy vectors.db: nothing is sent when it is current, and nothing is lost without the stage or with the endpoint down", async (t) => {
  const { home, host, run, bare, bareHost, endpoint, hosts } = await embedded(t);
  const before = vectorsDigest(home);
  assert.match(before, /^4 rows /);
  const sent = embedRequests(host).length;

  const repaired = await run(["index", "repair"]);
  assertExit(repaired, 0, "index repair");
  assert.equal(repaired.stderr, "");
  assert.deepEqual(repaired.stdout.split("\n"), [
    ...LEXICAL,
    "embedded 0 documents (0 chunks) with test/embed in 0.0 s",
    "nothing is pending",
    "",
  ]);
  assert.equal(embedRequests(host).length, sent, "no request: the kept vectors are current");
  assert.equal(vectorsDigest(home), before, "the same rows, bytes included");

  const quiet = await bare(["index", "repair"]);
  assertExit(quiet, 0, "index repair without the stage");
  assert.equal(quiet.stdout, `${LEXICAL.join("\n")}\n`);
  assert.equal(bareHost.fetches.length, 0);
  assert.equal(vectorsDigest(home), before, "without the stage the vectors are kept as they were");

  endpoint(embedFetch({ reply: () => "refuse" }));
  const down = await run(["index", "repair"]);
  assertExit(down, 0, "index repair with the endpoint down");
  assert.equal(vectorsDigest(home), before, "with the endpoint down nothing is lost");

  endpoint(embedFetch({ concepts: CONCEPTS }));
  const found = jsonOf(await run(["search", "自行车", "--no-rerank", "--json"])) as { semantic: unknown };
  assert.deepEqual(found.semantic, { applied: true, candidates: 4 }, "a search after the repairs uses the vectors");
  hosts.assertAll();
});

test("index repair drops a damaged vectors.db and makes it again, and keeps the remade one", async (t) => {
  const { home, host, run, hosts } = await embedded(t);
  const before = vectorsDigest(home);
  const damages: readonly [string, () => void][] = [
    [
      "a file that is no database",
      () =>
        writeFileSync(
          join(home, "derived", "vectors.db"),
          "this is not a SQLite database at all, only text\n".repeat(400),
        ),
    ],
    [
      "a vectors blob of the wrong length",
      () =>
        changeVectors(home, (db) =>
          db.exec("UPDATE doc_vectors SET vectors = zeroblob(7) WHERE rowid = (SELECT min(rowid) FROM doc_vectors)"),
        ),
    ],
    ["a version newer than the code", () => changeVectors(home, (db) => db.exec("PRAGMA user_version = 2"))],
    ["embedded rows without dims", () => changeVectors(home, (db) => db.exec("DELETE FROM meta WHERE key = 'dims'"))],
  ];
  for (const [what, damage] of damages) {
    damage();
    const sent = embedRequests(host).length;
    const repaired = await run(["index", "repair"]);
    assertExit(repaired, 0, `index repair of ${what}`);
    assert.equal(embedRequests(host).length, sent + 1, `${what}: the four chunks went out again, in one request`);
    assert.equal(vectorsDigest(home), before, `${what}: made again, byte for byte`);
    const again = await run(["index", "repair"]);
    assertExit(again, 0, `a second index repair after ${what}`);
    assert.equal(embedRequests(host).length, sent + 1, `${what}: the remade file is healthy and kept`);
    assert.equal(vectorsDigest(home), before);
  }
  hosts.assertAll();
});

test("index repair --vectors drops the vectors and makes them again from nothing, and goes with repair only", async (t) => {
  const { home, host, run, bare, hosts } = await embedded(t);
  const before = vectorsDigest(home);
  const sent = embedRequests(host).length;
  const forced = await run(["index", "repair", "--vectors"]);
  assertExit(forced, 0, "index repair --vectors");
  assert.deepEqual(forced.stdout.split("\n"), [
    ...LEXICAL,
    "embedded 4 documents (4 chunks) with test/embed in 0.0 s",
    "nothing is pending",
    "",
  ]);
  assert.equal(embedRequests(host).length, sent + 1, "every chunk went out again");
  assert.equal(vectorsDigest(home), before, "made again byte for byte");

  const json = jsonOf(await run(["index", "repair", "--vectors", "--json"])) as {
    vectors: { state: string; embedded: unknown };
  };
  assert.deepEqual([json.vectors.state, json.vectors.embedded], ["done", { documents: 4, chunks: 4 }]);

  const quiet = await bare(["index", "repair", "--vectors"]);
  assertExit(quiet, 0, "index repair --vectors without the stage");
  assert.equal(quiet.stdout, `${LEXICAL.join("\n")}\n`);
  assert.equal(existsSync(join(home, "derived", "vectors.db")), false, "--vectors without the stage leaves none");

  for (const argv of [
    ["index", "--vectors"],
    ["index", "status", "--vectors"],
    ["index", "rebuild", "--vectors"],
    ["index", "embed", "--vectors"],
    ["index", "gc", "--vectors"],
  ]) {
    const misused = await run(argv);
    assertExit(misused, 2, argv.join(" "));
    assert.match(misused.stderr, /--vectors goes only with index repair/);
  }
  const help = await run(["index", "--help"]);
  assert.match(`${help.stdout}${help.stderr}`, /agent-whisker index repair \[--vectors\]/);
  hosts.assertAll();
});
