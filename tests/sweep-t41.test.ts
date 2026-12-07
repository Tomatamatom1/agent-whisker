// Regression suite for the T41 sweep, one group of tests per item:
// 1. EMBED_REV is e2, so a vectors.db written under e1 (whose meta could hold the padded width as dims) counts as made
//    by other revisions, and the next plan drops it and makes the vectors again with their exact length.
// 2. index repair keeps a healthy derived/vectors.db (no request when its vectors are current, kept whole without the
//    stage or with the endpoint down), drops and remakes a damaged one, and index repair --vectors starts from nothing.
// 3. sessions search --file <path> keeps the sessions with a shown entry of any role naming that file at a path
//    boundary, in a listing and in a search; the prompt pointer reads an absolute path as a path and not as a slash
//    command, keeps a type's generic arguments as words, and points to an earlier session that touched a named file.
// 4. A dialogue search ranks a person's and the assistant's own turns ahead of a machine-delivered echo of the same
//    words, which a search still finds.
// 5. On an interactive terminal, search, sessions search and sessions read print terminal escapes, OSC 52, CSI and BiDi
//    overrides as `?`, keeping newlines and tabs; piped output and --json stay raw.
// 6. MCP session_read around at keeps the whole serialized answer within its 8,192-byte default budget, an entry and its
//    tool output full of JSON escapes included, marking what it cut; whole: true without max_bytes cuts nothing.
// 7. An Antigravity user step without field 19, or an assistant step without field 20, is counted as unknown, while an
//    assistant step holding only reasoning in field 20 is not.
// Every store, session file and Antigravity database lives in a temporary directory; the embedding endpoint is a fake.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { promptPointer } from "../packages/cli/src/pointer.ts";
import { DEFAULT_PASSAGE_TEMPLATE } from "../packages/core/src/embed.ts";
import type { HostFetch, HostTty } from "../packages/core/src/host.ts";
import {
  openStore,
  type SessionRoots,
  type SessionSearchQuery,
  type SessionSearchResult,
  type Store,
  sessionRoots,
} from "../packages/core/src/index.ts";
import { EMBED_REV, vectorFit } from "../packages/core/src/vectors.ts";
import { SESSION_READ_TOOL_BYTES } from "../packages/mcp/src/tools/definitions.ts";
import { runSessionTool } from "../packages/mcp/src/tools/sessions.ts";
import {
  assertExit,
  type CliResult,
  cli,
  dirAt,
  hostTracker,
  initWithNotes,
  jsonOf,
  memoryKeyStore,
  tempRoot,
} from "./cli/cli-helpers.ts";
import { claudeSession, sync, world } from "./cli/hook-helpers.ts";
import { assistantStep, rawStep, userStep, writeConversation, writeSummaries } from "./core/antigravity-fixtures.ts";
import { newStore, tempDir } from "./core/store-helpers.ts";
import { CONCEPTS, embedAll, embedHost, NOTES, notes, vectorMeta, withVectorsDb } from "./core/vector-helpers.ts";
import { embedFetch, embedRequests, fakeVector, TEST_EMBED_ENV } from "./helpers/fake-embed.ts";
import { writeClaude } from "./helpers/session-writers.ts";

const BASE_ENV = { AGENT_WHISKER_RERANK: "off" };

/** An ISO time on a fixed day, minute minutes after 09:00 UTC. */
const time = (minute: number): string => new Date(Date.UTC(2026, 2, 3, 9, minute)).toISOString();

/** Empty session roots under root, one directory per source. */
function emptyRoots(root: string): SessionRoots {
  const roots: SessionRoots = {
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    pi: join(root, "pi"),
    antigravity: join(root, "gemini"),
    dsh: join(root, "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  return roots;
}

/** A new store under a temporary directory with empty session roots, closed after the test. */
function sessionStore(t: TestContext, now?: () => number) {
  const root = tempDir(t);
  const roots = emptyRoots(root);
  const home = newStore(root);
  const store = openStore({ home, yieldCheck: false, ...(now === undefined ? {} : { now }) });
  t.after(() => store.close());
  return { root, roots, home, store };
}

/** store.searchSessions, with what it throws turned into a failed assertion naming the query. */
function searchOf(store: Store, query: SessionSearchQuery): SessionSearchResult {
  try {
    return store.searchSessions(query);
  } catch (error) {
    assert.fail(`searchSessions(${JSON.stringify(query)}) threw: ${error instanceof Error ? error.message : error}`);
  }
}

/** The titles of the sessions a listing gives, or of the sessions of a search's hits, sorted. */
function titlesOf(result: SessionSearchResult): string[] {
  const titles =
    result.mode === "sessions"
      ? result.sessions.map((s) => s.title)
      : result.mode === "hits"
        ? result.hits.map((hit) => hit.title)
        : result.groups.map((group) => group.title);
  return [...new Set(titles)].sort();
}

/** A fake interactive terminal (isTTY true) or a pipe (false); only isTTY is read by the commands tested here. */
function terminal(isTTY: boolean): HostTty {
  return {
    isTTY: () => isTTY,
    size: () => ({ cols: 80, rows: 24 }),
    write: () => {},
    setRaw: () => {},
    onInput: () => () => {},
    onResize: () => () => {},
    onSignal: () => () => {},
    onFatal: () => () => {},
    suspend: () => {},
  };
}

/** A CLI on a new temporary home with notes ingested and indexed, the stage off, and that home's session roots. */
async function cliWorld(t: TestContext, noteTexts: Readonly<Record<string, string>>) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir, env: BASE_ENV });
  const keyStore = memoryKeyStore();
  const run = (argv: readonly string[]): Promise<CliResult> => cli(host, argv, { keyStore });
  await initWithNotes(run, homeDir, noteTexts);
  return { root, hosts, homeDir, host, run, roots: sessionRoots({}, homeDir), work: dirAt(root, "work") };
}

// ---------------------------------------------------------------------------
// Item 1: EMBED_REV e2
// ---------------------------------------------------------------------------

test("T41 item 1: EMBED_REV is e2, and an e1 vectors.db with padded dims is made again with the vectors' own length", async (t) => {
  assert.equal(EMBED_REV, "e2");
  const { dir, home, store } = notes(t);
  // 31 numbers each, the last never zero, so no vector is all zeros.
  const thirtyOne = embedFetch({
    reply: () => ({ vectors: (texts) => texts.map((text) => [...fakeVector(text, CONCEPTS).slice(0, 30), 1]) }),
  });
  const host = embedHost(dir, { fetch: thirtyOne });
  const first = await embedAll(store, host);
  assert.equal(first.state, "done");
  assert.equal(vectorMeta(home).dims, "31");
  // What e1 could leave: the revision e1 and the width the kernel reads (32) as dims.
  const writable = new DatabaseSync(join(home, "derived", "vectors.db"));
  try {
    writable.prepare("UPDATE meta SET value = 'e1' WHERE key = 'embed_rev'").run();
    writable.prepare("UPDATE meta SET value = '32' WHERE key = 'dims'").run();
  } finally {
    writable.close();
  }
  const status = store.vectorStatus();
  assert.ok(status.present, "vectors.db is there");
  assert.equal(status.current, false, "an e1 file is made by other revisions of the code");
  assert.equal(
    vectorFit(status, { model: TEST_EMBED_ENV.AGENT_WHISKER_EMBED_MODEL, passage: DEFAULT_PASSAGE_TEMPLATE }),
    "other-revisions",
  );
  const again = await embedAll(store, host);
  assert.equal(again.state, "done");
  assert.deepEqual(
    again.embedded,
    { documents: 4, chunks: 4 },
    "the next plan dropped the e1 rows and made them again",
  );
  assert.equal(vectorMeta(home).embed_rev, "e2");
  assert.equal(vectorMeta(home).dims, "31", "dims is the vectors' own length again");
  const after = store.vectorStatus();
  assert.ok(after.present && after.current && after.dims === 31 && after.documents === 4);
});

// ---------------------------------------------------------------------------
// Item 2: index repair keeps a healthy vectors.db; --vectors drops it
// ---------------------------------------------------------------------------

/** The lines a repair of the four standard notes prints for the index and the sessions. */
const LEXICAL = [
  "derived/ was removed and rebuilt from truth/",
  "index synced: 4 added, 0 replaced, 0 removed, 0 failed",
  "no retained sessions, so there is no session index to rebuild",
];

/** One value for what vectors.db holds: its meta and every row with its vector bytes; "absent" without the file. */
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

test("T41 item 2: index repair keeps a healthy vectors.db: nothing is sent when it is current, and nothing is lost without the stage or with the endpoint down", async (t) => {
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

test("T41 item 2: index repair drops a damaged vectors.db and makes it again, and keeps the remade one", async (t) => {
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

test("T41 item 2: index repair --vectors drops the vectors and makes them again from nothing, and goes with repair only", async (t) => {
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

// ---------------------------------------------------------------------------
// Item 3: --file, and the prompt pointer's paths
// ---------------------------------------------------------------------------

/** Sessions that name src/vectors.ts in every way a path is written, and two that only come near it. */
function fileSessions(roots: SessionRoots, cwd: string): void {
  writeClaude(roots, {
    id: "touch-tool",
    cwd,
    steps: [
      { time: time(0), say: "user", text: "Tidy the quince module." },
      {
        time: time(1),
        tool: "Edit",
        input: { file_path: "/Users/me/repo/packages/core/src/vectors.ts", old_string: "a", new_string: "b" },
      },
      { time: time(2), say: "assistant", text: "The quince module is tidy." },
    ],
  });
  writeClaude(roots, {
    id: "touch-line",
    cwd,
    steps: [
      { time: time(3), say: "user", text: "Where does the quince guard fail?" },
      { time: time(4), say: "assistant", text: "See packages/core/src/vectors.ts:37 for the quince guard." },
    ],
  });
  writeClaude(roots, {
    id: "touch-dot",
    cwd,
    steps: [
      { time: time(5), say: "user", text: "Open ./src/vectors.ts and check the quince." },
      { time: time(6), say: "assistant", text: "Checked." },
    ],
  });
  writeClaude(roots, {
    id: "touch-json",
    cwd,
    steps: [
      { time: time(7), say: "user", text: 'Use {"file_path": "src/vectors.ts"} for the quince.' },
      { time: time(8), say: "assistant", text: "Noted." },
    ],
  });
  writeClaude(roots, {
    id: "near-miss",
    cwd,
    steps: [
      { time: time(9), say: "user", text: "The quince lives in my-vectors.ts and in src/vectors.tsx only." },
      { time: time(10), say: "assistant", text: "Then the quince is not in that file." },
    ],
  });
  writeClaude(roots, {
    id: "elsewhere",
    cwd,
    steps: [
      { time: time(11), say: "user", text: "A quince jam recipe, please." },
      { time: time(12), say: "assistant", text: "Simmer the quince slowly." },
    ],
  });
}

/** The titles of the four sessions that name src/vectors.ts. */
const TOUCHED = [
  "Open ./src/vectors.ts and check the quince.",
  "Tidy the quince module.",
  'Use {"file_path": "src/vectors.ts"} for the quince.',
  "Where does the quince guard fail?",
].sort();

test("T41 item 3: searchSessions with file keeps the sessions naming that file at a path boundary, tool calls included", (t) => {
  const { roots, root, store } = sessionStore(t);
  fileSessions(roots, join(root, "repo"));
  store.syncSessions(roots);

  const everything = searchOf(store, { queries: [] });
  assert.equal(everything.mode === "sessions" ? everything.sessions.length : -1, 6);

  for (const file of ["src/vectors.ts", "./src/vectors.ts", "src\\vectors.ts", " src/vectors.ts "]) {
    assert.deepEqual(titlesOf(searchOf(store, { queries: [], file })), TOUCHED, `a listing with file ${file}`);
  }
  assert.deepEqual(
    titlesOf(searchOf(store, { queries: [], file: "/Users/me/repo/packages/core/src/vectors.ts" })),
    ["Tidy the quince module."],
    "an absolute path matches only where it is written whole",
  );
  assert.deepEqual(titlesOf(searchOf(store, { queries: [], file: "vectors.tsx" })), [
    "The quince lives in my-vectors.ts and in src/vectors.tsx only.",
  ]);

  const unfiltered = searchOf(store, { queries: ["quince"], role: "dialogue", limit: 20 });
  assert.equal(titlesOf(unfiltered).length, 6, "without file every session holds quince");
  const filtered = searchOf(store, { queries: ["quince"], role: "dialogue", limit: 20, file: "src/vectors.ts" });
  assert.equal(filtered.mode, "hits");
  assert.deepEqual(
    titlesOf(filtered),
    TOUCHED,
    "with file only those sessions answer, the one that touched it in a tool call included",
  );

  for (const file of ["", "   ", "./", "a\u0000b"]) {
    assert.throws(
      () => store.searchSessions({ queries: [], file }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: unknown }).code === "InvalidArgument" &&
        /file must be a non-empty path/.test(error.message),
      `file ${JSON.stringify(file)}`,
    );
  }
});

test("T41 item 3: sessions search --file lists and searches the sessions that name the file", async (t) => {
  const w = await cliWorld(t, { kumquat: "# Kumquat\n\nA note.\n" });
  fileSessions(w.roots, w.work);
  assertExit(await w.run(["sessions", "sync"]), 0, "sessions sync");

  const listed = await w.run(["sessions", "search", "--file", "src/vectors.ts", "--json"]);
  assertExit(listed, 0, "sessions search --file");
  const sessions = (jsonOf(listed) as { sessions: { title: string }[] }).sessions.map((s) => s.title).sort();
  assert.deepEqual(sessions, TOUCHED);

  const searched = await w.run(["sessions", "search", "quince", "--file", "src/vectors.ts", "--limit", "20", "--json"]);
  assertExit(searched, 0, "sessions search quince --file");
  const hits = (jsonOf(searched) as { hits: { title: string }[] }).hits.map((hit) => hit.title);
  assert.deepEqual([...new Set(hits)].sort(), TOUCHED);

  const text = await w.run(["sessions", "search", "--file", "src/vectors.ts"]);
  assertExit(text, 0, "sessions search --file as text");
  assert.doesNotMatch(text.stdout, /my-vectors/);
  const usage = await w.run(["sessions", "search", "--file"]);
  assertExit(usage, 2, "--file without a path");
  assert.match(usage.stderr, /sessions search \[<query>…\].*\[--file <path>\]/);
  w.hosts.assertAll();
});

/** A world of count main sessions about other files of the same tree, so its directory words are common. */
function commonTree(t: TestContext, count: number) {
  const w = world(t);
  for (let i = 0; i < count; i++) {
    claudeSession(w, {
      native: `tree-${i}`,
      cwd: w.work,
      title: `Refactor packages/core/src/other${i}.ts for the copper kettle`,
      entries: 1,
      start: time(i),
    });
  }
  return w;
}

/** promptPointer on store for prompt, as the hook asks it in a session of its own; said lists pairs already said. */
function askPointer(store: Store, cwd: string, prompt: string, said: readonly (readonly [string, string])[] = []) {
  return promptPointer(
    store,
    { cwd, nativeId: "current", event: "prompt", call: "search", harness: "claude", prompt },
    { said, overdue: () => false },
  );
}

test("T41 item 3: an absolute path opening a prompt is a path, not a slash command, and /commands stay silent", (t) => {
  const w = commonTree(t, 20);
  writeClaude(sessionRoots({}, w.homeDir), {
    id: "nginx-edit",
    cwd: w.work,
    steps: [
      { time: time(40), say: "user", text: "Raise the worker count." },
      { time: time(41), tool: "Edit", input: { file_path: "/etc/nginx/nginx.conf", old_string: "1", new_string: "4" } },
      { time: time(42), say: "assistant", text: "Raised." },
    ],
  });
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  t.after(() => store.close());
  const answer = askPointer(store, w.work, "/etc/nginx/nginx.conf 为什么 502");
  assert.ok(answer !== null, "a prompt that opens with an absolute path gets its pointer");
  assert.match(answer.line, /nginx/);
  for (const prompt of [
    "/compact",
    "/compact nginx.conf etc nginx",
    "/review /etc/nginx/nginx.conf",
    "/plan nginx etc",
  ])
    assert.equal(askPointer(store, w.work, prompt), null, prompt);
});

test("T41 item 3: a type's generic arguments in a prompt stay words of it", (t) => {
  const w = commonTree(t, 20);
  claudeSession(w, { native: "quokka", cwd: w.work, title: "quokka String serializer", entries: 1, start: time(50) });
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  t.after(() => store.close());
  assert.deepEqual(askPointer(store, w.work, "please explain Vec<String> in quokka")?.pair, ["String", "quokka"]);
  assert.deepEqual(askPointer(store, w.work, "why does Result<String> break the quokka")?.pair, ["String", "quokka"]);
  // Markup is still left out: a tag with its closing tag, and one that opens the prompt.
  assert.equal(askPointer(store, w.work, "<String>quokka</String> explain"), null);
});

test("T41 item 3: a prompt naming a file an earlier main session touched points to it when no word pair does", (t) => {
  const w = commonTree(t, 30);
  writeClaude(sessionRoots({}, w.homeDir), {
    id: "precedent",
    cwd: w.work,
    steps: [
      { time: time(45), say: "user", text: "Tidy the module." },
      {
        time: time(46),
        tool: "Edit",
        input: { file_path: "/Users/me/repo/packages/core/src/vectors.ts", old_string: "a", new_string: "b" },
      },
      { time: time(47), say: "assistant", text: "Done." },
    ],
  });
  sync(w);
  const store = openStore({ home: w.store, check: false, yieldCheck: false });
  t.after(() => store.close());
  const path = "packages/core/src/vectors.ts";
  const answer = askPointer(store, w.work, `fix ${path}`);
  assert.ok(answer !== null, "the file's earlier session is pointed to");
  assert.deepEqual(answer.pair, [path, path]);
  assert.match(
    answer.line,
    /^agent-whisker has 1 earlier session referencing "packages\/core\/src\/vectors\.ts" \(latest match: \d{4}-\d{2}-\d{2}\)\. Search: search \{"queries":\["packages\/core\/src\/vectors\.ts"\],"role":"all"\}$/,
  );
  assert.deepEqual(
    askPointer(store, w.work, `please fix ${path}:37 now`)?.pair,
    [path, path],
    "a line number is no part",
  );
  assert.equal(askPointer(store, w.work, `fix ${path}`, [[path, path]]), null, "a file already said is not said again");
  assert.equal(askPointer(store, w.work, "fix packages/core/src/nowhere.ts"), null, "a file no session names");
  assert.equal(askPointer(store, w.work, "see https://example.com/packages/core/src/vectors.ts"), null, "a URL");
});

// ---------------------------------------------------------------------------
// Item 4: dialogue ranks people and the assistant ahead of deliveries
// ---------------------------------------------------------------------------

test("T41 item 4: a dialogue search ranks typed and assistant turns ahead of a notification echoing them", (t) => {
  const { roots, root, store } = sessionStore(t);
  const echo = [
    "<task-notification>",
    "<task-id>z1</task-id>",
    "<status>completed</status>",
    '<summary>Agent "zircon zircon" finished</summary>',
    "<result>zircon zircon zircon</result>",
    "</task-notification>",
  ].join("\n");
  writeClaude(roots, {
    id: "zircon",
    cwd: join(root, "quay"),
    steps: [
      {
        time: time(0),
        say: "user",
        text: "Please look into the zircon gauge drift on the northern quay and compare it with last winter's readings.",
      },
      { time: time(1), say: "assistant", text: "I will start an agent to inspect the zircon gauge." },
      { time: time(2), say: "user", text: echo },
    ],
  });
  store.syncSessions(roots);
  const hitsOf = (query: SessionSearchQuery) => {
    const result = searchOf(store, query);
    return result.mode === "hits" ? result.hits : [];
  };
  const all = hitsOf({ queries: ["zircon"] });
  assert.equal(all.length, 3);
  assert.equal(all[0]?.origin, "task-notification", "without a role the order is the index's own");
  const dialogue = hitsOf({ queries: ["zircon"], role: "dialogue" });
  assert.deepEqual(
    dialogue.map((hit) => hit.origin ?? null),
    [null, null, "task-notification"],
    "the person's and the assistant's turns come first, the delivery is still found",
  );
  assert.deepEqual(
    dialogue
      .slice(0, 2)
      .map((hit) => hit.role)
      .sort(),
    ["assistant", "user"],
  );
  assert.deepEqual(
    hitsOf({ queries: ["finished"], role: "dialogue" }).map((hit) => hit.origin),
    ["task-notification"],
    "a delivery a query names alone is found",
  );
});

// ---------------------------------------------------------------------------
// Item 5: terminal escapes on an interactive terminal
// ---------------------------------------------------------------------------

/** What a hostile text holds: a CSI clear, an OSC 52 clipboard write ended by BEL, and a BiDi override. */
const CSI = "\u001b[2J";
const OSC52 = "\u001b]52;c;SGVsbG8=\u0007";
const BIDI = "\u202eesrever\u202c";
const CONTROLS = ["\u001b", "\u0007", "\u202e", "\u202c"];

test("T41 item 5: search and sessions search and read show escapes as ? on a terminal and raw elsewhere", async (t) => {
  const w = await cliWorld(t, {
    kumquat: `# Kumquat\n\nThe kumquat line ${CSI} clears, ${OSC52} copies, ${BIDI} turns and\ttabs.\nSecond kumquat line.\n`,
  });
  writeClaude(w.roots, {
    id: "kumquat-session",
    cwd: w.work,
    steps: [
      { time: time(0), say: "user", text: `Kumquat check ${OSC52} then ${CSI} and ${BIDI} now` },
      { time: time(1), say: "assistant", text: `Kumquat done ${CSI}.\nSecond line\twith tab.` },
    ],
  });
  assertExit(await w.run(["sessions", "sync"]), 0, "sessions sync");
  const id = (jsonOf(await w.run(["sessions", "search", "--json"])) as { sessions: { session: string }[] }).sessions[0]
    ?.session;
  assert.ok(id !== undefined);
  const clean = (result: CliResult, what: string) => {
    for (const control of CONTROLS)
      assert.equal(result.stdout.includes(control), false, `${what}: U+${control.codePointAt(0)?.toString(16)}`);
  };

  w.host.tty = terminal(true);
  const search = await w.run(["search", "kumquat", "--no-rerank", "--no-semantic"]);
  assertExit(search, 0, "search on a terminal");
  clean(search, "search");
  assert.ok(search.stdout.includes("line ?[2J clears, ?]52;c;SGVsbG8=? copies, ?esrever? turns and\ttabs.\n"));
  const hits = await w.run(["sessions", "search", "kumquat"]);
  assertExit(hits, 0, "sessions search on a terminal");
  clean(hits, "sessions search");
  assert.ok(hits.stdout.includes("?]52;c;SGVsbG8=?"));
  const read = await w.run(["sessions", "read", id]);
  assertExit(read, 0, "sessions read on a terminal");
  clean(read, "sessions read");
  assert.ok(read.stdout.includes(`Kumquat check ?]52;c;SGVsbG8=? then ?[2J and ?esrever? now\n`));
  assert.ok(read.stdout.includes("Kumquat done ?[2J.\nSecond line\twith tab.\n"), "newlines and tabs stay");
  const json = jsonOf(await w.run(["sessions", "read", id, "--json"])) as { items: { text: string }[] };
  assert.ok(json.items[0]?.text.includes(OSC52), "--json is raw on a terminal too");
  const searchJson = jsonOf(await w.run(["search", "kumquat", "--no-rerank", "--no-semantic", "--json"])) as {
    hits: { text: string }[];
  };
  assert.ok(searchJson.hits[0]?.text.includes(CSI));

  w.host.tty = terminal(false);
  assert.ok((await w.run(["search", "kumquat", "--no-rerank", "--no-semantic"])).stdout.includes(CSI), "piped search");
  assert.ok((await w.run(["sessions", "search", "kumquat"])).stdout.includes(OSC52), "piped sessions search");
  assert.ok((await w.run(["sessions", "read", id])).stdout.includes(`then ${CSI} and ${BIDI}`), "piped sessions read");
  w.hosts.assertAll();
});

// ---------------------------------------------------------------------------
// Item 6: session_read stays within its budget
// ---------------------------------------------------------------------------

test("T41 item 6: session_read around an entry and its output full of JSON escapes stays within 8,192 bytes", (t) => {
  const { roots, root, store } = sessionStore(t);
  const cwd = join(root, "orchard");
  const id = "a7d1c0de-0000-4000-8000-000000000041";
  const heavy = `He said "quince" \\ then\nnext\u0001\t界🙂 `.repeat(800);
  const output = `"row" \\ ${"\n"}界🙂\u0002`.repeat(2000);
  const base = { sessionId: id, cwd, isSidechain: false, version: "2.1.328", parentUuid: null };
  const lines = [
    { ...base, type: "user", timestamp: time(0), uuid: "q-0", message: { role: "user", content: "Write it out." } },
    {
      ...base,
      type: "assistant",
      timestamp: time(1),
      uuid: "q-1",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_q", name: "Write", input: { file_path: "/q/a.txt", content: heavy } }],
      },
    },
    {
      ...base,
      type: "user",
      timestamp: time(2),
      uuid: "q-2",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_q", content: output }] },
    },
    {
      ...base,
      type: "assistant",
      timestamp: time(3),
      uuid: "q-3",
      message: { role: "assistant", content: [{ type: "text", text: "It is written." }] },
    },
  ];
  const file = join(roots.claude, cwd.replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  store.syncSessions(roots);
  const listed = searchOf(store, { queries: [] });
  const session = listed.mode === "sessions" ? listed.sessions[0]?.session : undefined;
  assert.ok(session !== undefined);
  type Item = { at?: number; who: string; text: string; cut?: true | "retained"; bytes?: number };
  const read = (args: Record<string, unknown>) =>
    runSessionTool(store, "session_read", { session, ...args }, root, Date.now(), root, []) as {
      items: Item[];
      note?: string;
    };

  const around = read({ at: 1, results: true });
  const size = Buffer.byteLength(JSON.stringify(around), "utf8");
  assert.ok(size <= SESSION_READ_TOOL_BYTES, `the answer is ${size} bytes`);
  const call = around.items.find((item) => item.at === 1);
  assert.ok(call !== undefined, "the entry at stays");
  assert.ok(
    around.items.every((item) => item.text.isWellFormed()),
    "every text is whole characters",
  );
  const cut = around.items.filter((item) => item.cut === true);
  assert.ok(cut.length > 0, "what was shortened is marked");
  for (const item of cut) {
    assert.ok(
      typeof item.bytes === "number" && item.bytes > Buffer.byteLength(item.text, "utf8"),
      `${item.who}: bytes gives the whole size`,
    );
  }
  assert.ok(
    around.items.some((item) => item.who === "result"),
    "the output is still there, cut or not",
  );

  const whole = read({ whole: true, results: true });
  assert.equal(
    whole.items.some((item) => item.cut === true),
    false,
    "whole: true without max_bytes cuts nothing",
  );
  const wholeCall = whole.items.find((item) => item.at === 1);
  assert.ok((wholeCall?.text.length ?? 0) > heavy.length, "the whole call is there");
});

// ---------------------------------------------------------------------------
// Item 7: Antigravity's user and assistant fields
// ---------------------------------------------------------------------------

test("T41 item 7: an Antigravity user step without 19 or assistant step without 20 is unknown; reasoning alone is not", (t) => {
  const { roots, store } = sessionStore(t, () => Date.now() + 24 * 60 * 60 * 1000);
  const install = join(roots.antigravity, "antigravity-cli");
  const conversation = "a1000000-0000-4000-8000-000000000041";
  const at = (minute: number) => Date.UTC(2026, 3, 1, 9, minute);
  writeConversation(join(install, "conversations", `${conversation}.db`), [
    userStep(at(0), "Where is the newt?"),
    rawStep(at(1), 14, [[18, [[1, "a user step whose text moved off field 19"]]]]),
    rawStep(at(2), 15, [[21, [[1, "an assistant step whose reply moved off field 20"]]]]),
    rawStep(at(3), 15, [[20, [[3, "reasoning only, no reply"]]]]),
    assistantStep(at(4), { reply: "By the pond." }),
  ]);
  writeSummaries(install, [{ id: conversation }]);
  store.syncSessions(roots);
  const status = store.sessionStatus();
  const skipped = status.present
    ? status.harnesses.find((harness) => harness.harness === "antigravity")?.skipped
    : undefined;
  assert.deepEqual(skipped, { unknown: 2, bad: 0, huge: 0 });
  const listed = searchOf(store, { queries: [] });
  const session = listed.mode === "sessions" ? listed.sessions[0]?.session : undefined;
  assert.ok(session !== undefined);
  assert.deepEqual(
    store.readSession({ session, whole: true }).items.map((item) => item.text),
    ["Where is the newt?", "By the pond."],
  );
});
