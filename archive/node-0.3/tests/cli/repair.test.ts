// `agent-whisker index repair`: a damaged derived file is reported with the command that
// rebuilds derived/ from truth/, by the failing call, by MCP and by doctor; the command rebuilds every derived file and
// brings it up to date, so that searches work when it returns; it waits for another process to give the store up, and
// a refusal says what keeps the store open.
//
// Never touches the real environment: the fake home, the made-up note and the made-up sessions (copied from
// tests/fixtures/sessions) live in a temporary directory, the store is made there by init with an in-memory key
// store, and fakeHost answers every external command doctor asks with 127. The only child processes
// are the store-holder fixture, killed by tempDir's cleanup at the latest.
import assert from "node:assert/strict";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openStore } from "../../packages/core/src/index.ts";
import { callTool } from "../../packages/mcp/src/tools.ts";
import { fixtures, startChild, tempDir } from "../core/store-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { assertExit, type CliResult, cli, dirAt, fileAt, jsonOf, memoryKeyStore } from "./cli-helpers.ts";

/** The command every report of a damaged derived file names. */
const REPAIR = "agent-whisker index repair";

type Machine = ReturnType<typeof machine>;

test("index gc reports only blob bytes and rejects conflicting index flags", async (t) => {
  const machineUnderTest = machine(t, { sessions: false });
  await fill(machineUnderTest, false);
  const store = openStore({ home: machineUnderTest.home });
  try {
    store.blobs.put(Buffer.from("obsolete"));
  } finally {
    store.close();
  }
  for (const flag of ["--rebuild", "--status"]) assertExit(await machineUnderTest.run(["index", "gc", flag]), 2, flag);
  const gc = await machineUnderTest.run(["index", "gc", "--json"]);
  assertExit(gc, 0, "collect");
  assert.deepEqual(jsonOf(gc), { checked: 3, removed: 1, reclaimedBytes: 8 });
  const again = await machineUnderTest.run(["index", "gc"]);
  assertExit(again, 0, "repeat");
  assert.match(again.stdout, /0 bytes/);
});

/** A fake home with a made-up note and (unless sessions is false) three made-up sessions, and a CLI on it. */
function machine(t: TestContext, options: { sessions?: boolean } = {}) {
  const root = realpathSync(tempDir(t));
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  if (options.sessions !== false) {
    cpSync(join(fixtures, "sessions", "claude"), join(homeDir, ".claude"), { recursive: true });
    cpSync(join(fixtures, "sessions", "pi"), join(homeDir, ".pi"), { recursive: true });
  }
  const notes = dirAt(homeDir, "notes");
  fileAt(join(notes, "gears.md"), "# Bicycle gears\n\nA derailleur moves the chain between the sprockets.\n");
  const host = fakeHost({ homeDir, cwd: dirAt(root, "elsewhere"), env: { AGENT_WHISKER_RERANK: "off" } });
  const keyStore = memoryKeyStore();
  const run = (argv: string[]): Promise<CliResult> => cli(host, argv, { keyStore });
  return { root, homeDir, home, notes, host, keyStore, run };
}

/** Makes the store, ingests the note, collects the sessions and builds both indexes, as a store in use has them. */
async function fill(m: Machine, sessions = true): Promise<void> {
  assertExit(await m.run(["init"]), 0, "init");
  assertExit(await m.run(["ingest", m.notes]), 0, "ingest");
  if (sessions) assertExit(await m.run(["sessions", "sync"]), 0, "sessions sync");
  assertExit(await m.run(["index"]), 0, "index");
}

/** The made-up note is found, and the made-up session that mentions compost. */
async function searchesWork(m: Machine, what: string): Promise<void> {
  const library = await m.run(["search", "derailleur", "--json"]);
  assertExit(library, 0, `search after ${what}`);
  assert.equal((jsonOf(library) as { hits: unknown[] }).hits.length, 1, `the note is found after ${what}`);
  const sessions = await m.run(["sessions", "search", "compost", "--json"]);
  assertExit(sessions, 0, `sessions search after ${what}`);
  assert.ok((jsonOf(sessions) as { hits: unknown[] }).hits.length > 0, `the session is found after ${what}`);
}

/**
 * Damages a derived database by overwriting bytes, after folding its write-ahead log into it: the first 100 bytes
 * (the header: it is no longer a database), or every page after the first (the schema survives, the tables do not).
 */
function damage(path: string, how: "header" | "pages"): void {
  const db = new DatabaseSync(path);
  const page = Number(db.prepare("PRAGMA page_size").get()?.page_size);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  rmSync(`${path}-wal`, { force: true });
  rmSync(`${path}-shm`, { force: true });
  const [at, length] = how === "header" ? [0, 100] : [page, statSync(path).size - page];
  assert.ok(length > 0, `${path} has pages to damage`);
  const fd = openSync(path, "r+");
  try {
    writeSync(fd, Buffer.alloc(length, how === "header" ? 0x41 : 0x55), 0, length, at);
  } finally {
    closeSync(fd);
  }
}

/** The MCP answer of one tool call on this store: whether it is an error, and its text. */
async function mcp(m: Machine, name: string, args: object): Promise<{ error: boolean; text: string }> {
  const answer = await callTool({ name, arguments: args }, { home: m.home, cwd: m.homeDir, host: m.host });
  return { error: answer.isError === true, text: answer.content[0]?.text ?? "" };
}

/** doctor's store line, from a host of its own (doctor asks the login shell, which fakeHost answers with 127). */
async function doctorStore(m: Machine): Promise<{ status: string; detail: string }> {
  const host = fakeHost({ homeDir: m.homeDir, env: { AGENT_WHISKER_RERANK: "off" } });
  const result = await cli(host, ["doctor", "--json"], { keyStore: m.keyStore });
  const checks = (jsonOf(result) as { checks: { id: string; status: string; detail: string }[] }).checks;
  const store = checks.find((check) => check.id === "store");
  assert.ok(store !== undefined, result.stdout);
  return store;
}

// Each derived file, damaged in its header and in its pages: the call that reads it fails with Corrupt naming the
// file and the repair command, in the CLI and in MCP (where a damaged state.db page used to escape as a protocol
// error), and doctor's store line fails naming both where doctor reads the file. index repair then rebuilds derived/
// and both searches work.
test("each damaged derived file is reported with index repair, which rebuilds it", async (t) => {
  const m = machine(t);
  await fill(m);
  await searchesWork(m, "filling");
  const pristine = join(m.root, "pristine");
  cpSync(m.home, pristine, { recursive: true });
  const cases = [
    { file: "state.db", reader: ["search", "derailleur"], tool: "library_search", args: { query: "derailleur" } },
    { file: "index.db", reader: ["search", "derailleur"], tool: "library_search", args: { query: "derailleur" } },
    {
      file: "sessions.db",
      reader: ["sessions", "search", "compost"],
      tool: "session_search",
      args: { queries: ["compost"] },
    },
  ];
  for (const { file, reader, tool, args } of cases) {
    for (const how of ["header", "pages"] as const) {
      const what = `${file} damaged in its ${how}`;
      rmSync(m.home, { recursive: true, force: true });
      cpSync(pristine, m.home, { recursive: true });
      damage(join(m.home, "derived", file), how);

      const failed = await m.run(reader);
      assertExit(failed, 1, `${reader.join(" ")} with ${what}`);
      assert.match(failed.stderr, new RegExp(`^error: Corrupt: [^\\n]*${file}[^\\n]*${REPAIR}\\n$`), what);
      const answer = await mcp(m, tool, args);
      assert.equal(answer.error, true, `${tool} with ${what}`);
      assert.match(answer.text, new RegExp(`^Corrupt: .*${file}.*${REPAIR}`), `${tool} with ${what}`);
      // doctor reads no state.db table, and no derived file is quick-checked on open.
      if (file !== "state.db" || how !== "pages") {
        const doctor = await doctorStore(m);
        assert.equal(doctor.status, "fail", `doctor with ${what}: ${doctor.detail}`);
        assert.match(doctor.detail, new RegExp(`Corrupt: .*${file}.*${REPAIR}`), `doctor with ${what}`);
      }

      const repaired = await m.run(["index", "repair"]);
      assertExit(repaired, 0, `index repair with ${what}`);
      assert.equal(repaired.stderr, "", what);
      assert.match(repaired.stdout, /^derived\/ was removed and rebuilt from truth\/\n/, what);
      await searchesWork(m, `index repair of ${what}`);
      const after = await doctorStore(m);
      assert.equal(after.status, "ok", `doctor after the repair of ${what}: ${after.detail}`);
    }
  }
});

// On a sound store the command does the same work and says so; --json gives the index and session results. Without
// retained sessions it rebuilds no session index and starts no retention: truth/sessions.db stays absent.
test("index repair says what it rebuilt, and starts no session retention", async (t) => {
  const m = machine(t);
  await fill(m);
  const text = await m.run(["index", "repair"]);
  assertExit(text, 0, "index repair");
  assert.deepEqual(text.stdout.split("\n"), [
    "derived/ was removed and rebuilt from truth/",
    "index synced: 1 added, 0 replaced, 0 removed, 0 failed",
    "session index rebuilt; synced 3 files: 0 parsed, 3 unchanged, 0 removed",
    "",
  ]);
  const json = jsonOf(await m.run(["index", "repair", "--json"])) as {
    index: unknown;
    sessions: { files: number; unchanged: number } | null;
  };
  assert.deepEqual(json.index, { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.equal(json.sessions?.files, 3);
  await searchesWork(m, "index repair on a sound store");
  assertExit(await m.run(["index", "repair", "--status"]), 2, "repair with --status");

  const bare = machine(t, { sessions: false });
  await fill(bare, false);
  const alone = await bare.run(["index", "repair"]);
  assertExit(alone, 0, "index repair without sessions");
  assert.match(alone.stdout, /^no retained sessions, so there is no session index to rebuild$/m);
  assert.equal(existsSync(join(bare.home, "truth", "sessions.db")), false, "no retention is started");
  assert.deepEqual(
    readdirSync(join(bare.home, "derived"))
      .filter((name) => name.endsWith(".db"))
      .sort(),
    ["index.db", "state.db"],
  );
});

// Another process holding the store: an idle handle with the yield timer gives way within its two-second poll and
// the repair goes on; a handle that never gives way makes it fail after the barrier's 30 seconds with BarrierTimeout,
// saying that the background service is running and what else holds a store, and derived/ is left as it was.
test("index repair waits for another process, and a refusal says what holds the store", {
  timeout: 60_000,
}, async (t) => {
  const m = machine(t);
  await fill(m);

  const idle = startChild(t, "store-holder.ts", [m.home, "yield", "20000"]);
  await idle.waitForLine((line) => line === "opened", 10_000);
  const started = Date.now();
  assertExit(await m.run(["index", "repair"]), 0, "index repair beside an idle handle");
  assert.ok(Date.now() - started < 10_000, `waited ${Date.now() - started} ms`);
  await idle.waitForLine((line) => line === "status yielded", 5_000);
  await searchesWork(m, "index repair beside an idle handle");

  const stubborn = startChild(t, "store-holder.ts", [m.home, "no-yield", "45000"], { lifetimeMs: 50_000 });
  await stubborn.waitForLine((line) => line === "opened", 10_000);
  const files = ["state.db", "index.db", "sessions.db"].map((name) => join(m.home, "derived", name));
  const before = files.map((path) => statSync(path).ino);
  // The background service is seen through its lock, as serviceStatus sees it.
  mkdirSync(join(m.home, "run"), { mode: 0o700 });
  const service = new DatabaseSync(join(m.home, "run", "service.lock"));
  service.exec("BEGIN EXCLUSIVE");
  try {
    const refused = await m.run(["index", "repair"]);
    assertExit(refused, 1, "index repair beside a handle that never yields");
    assert.match(refused.stderr, /^error: BarrierTimeout: no exclusive store lock within 30000 ms; [^\n]+\n$/);
    assert.match(refused.stderr, /the background service is running/);
    assert.match(refused.stderr, /MCP server/);
  } finally {
    service.exec("ROLLBACK");
    service.close();
  }
  assert.deepEqual(
    files.map((path) => statSync(path).ino),
    before,
    "derived/ is left as it was",
  );
  stubborn.proc.kill("SIGKILL");
  await stubborn.exited;
  await searchesWork(m, "a refused repair");
});
