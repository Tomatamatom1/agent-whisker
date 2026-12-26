import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { sessionIdOf } from "../../packages/core/src/session-files.ts";
import { type MadeUp, type Step, writeCodex } from "../helpers/session-writers.ts";
import { setupSearch } from "./search-helpers.ts";
import { fixtures, newStore, tempDir } from "./store-helpers.ts";

const T0 = Date.UTC(2026, 9, 21, 12);
const at = (second: number) => new Date(T0 + second * 1000).toISOString();
const user = (second: number, text: string): Step => ({ time: at(second), say: "user", text });
const assistant = (second: number, text: string): Step => ({ time: at(second), say: "assistant", text });

const MAIN: MadeUp = {
  id: "c5000000-0000-4000-8000-000000000001",
  cwd: "/made/up/orchard",
  steps: [
    user(0, "Count the pear trees by the gate."),
    assistant(1, "Counting the pear trees."),
    { time: at(2), tool: "exec_command", input: { cmd: "ls /orchard" } },
    assistant(3, "Fourteen pear trees."),
  ],
};
const OTHER: MadeUp = {
  id: "c5000000-0000-4000-8000-000000000002",
  cwd: "/made/up/orchard",
  steps: [user(10, "Count the plum trees too."), assistant(11, "Nine plum trees.")],
};

type Env = { root: string; roots: SessionRoots; home: string; store: Store };

/** A new store and the roots of the five sources, each an existing directory. */
function setup(t: TestContext): Env {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    pi: join(root, "pi"),
    antigravity: join(root, "gemini"),
    dsh: join(root, "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  const home = newStore(root);
  const store = openStore({ home, now: () => T0 + 86_400_000, yieldCheck: false });
  t.after(() => store.close());
  return { root, roots, home, store };
}

/** Runs fn on a connection of its own to truth/sessions.db. */
function onTruth<T>(env: Env, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(env.home, "truth", "sessions.db"), { timeout: 5_000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** A rollout written at its place under the Codex root: its path, its rel (the session's name) and its bytes. */
function rollout(env: Env, made: MadeUp) {
  const path = writeCodex(env.roots, made);
  return {
    path,
    rel: relative(env.roots.codex, path).split(/[\\/]/u).join("/"),
    bytes: readFileSync(path),
  };
}

/** Writes bytes as the compressed rollout `<path>.zst`, as Codex does, and removes the plain file; returns its path. */
function pack(path: string, bytes: Uint8Array): string {
  writeFileSync(`${path}.zst`, zstdCompressSync(bytes));
  rmSync(path, { force: true });
  return `${path}.zst`;
}

/** The retained entries of the session of native id, in order: role, origin, the line each is at, and its text. */
function retained(env: Env, native: string) {
  return onTruth(env, (db) =>
    db
      .prepare(
        `SELECT e.role, e.origin, e.line_start, e.text FROM entries e JOIN sessions s USING(session_key)
         WHERE s.native_id = ? ORDER BY e.ordinal`,
      )
      .all(native)
      .map((row) => [row.role, row.origin, row.line_start, row.text]),
  );
}

/** The Codex row of the status. */
function codexRow(env: Env) {
  const status = env.store.sessionStatus();
  return status.present ? status.harnesses.find((harness) => harness.harness === "codex") : undefined;
}

/** The names and sizes of everything under dir, which a sync must leave as it is. */
function listing(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => `${name} ${statSync(join(dir, name)).isDirectory() ? "dir" : statSync(join(dir, name)).size}`)
    .sort();
}

test("a compressed rollout is collected as the session it was, with the plain file's entries, and written nowhere", (t) => {
  const plain = setup(t);
  rollout(plain, MAIN);
  plain.store.syncSessions(plain.roots);

  const env = setup(t);
  const main = rollout(env, MAIN);
  const packed = pack(main.path, main.bytes);
  const before = listing(env.roots.codex);
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 1, parsed: 1, removed: 0, unchanged: 0, missing: [] });
  assert.deepEqual(listing(env.roots.codex), before, "nothing is written beside the source");

  assert.deepEqual(retained(env, MAIN.id), retained(plain, MAIN.id), "the same entries at the same lines");
  assert.equal(retained(env, MAIN.id).length, 4);
  const id = sessionIdOf("codex", main.rel);
  const row = onTruth(env, (db) => db.prepare("SELECT path, rel, gone_ms FROM files WHERE id = ?").get(id));
  assert.equal(row?.path, packed);
  assert.equal(row?.rel, main.rel, "the session is named by the file it replaced");
  assert.equal(row?.gone_ms, null);
  assert.equal(env.store.readSession({ session: id }).entries, 4);
  assert.deepEqual(codexRow(env)?.skipped, { unknown: 0, bad: 0, huge: 0 });
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 1, parsed: 0, removed: 0, unchanged: 1, missing: [] });
});

test("a rollout the store held before it was compressed keeps its session and is no longer marked gone", (t) => {
  const env = setup(t);
  const main = rollout(env, MAIN);
  const other = rollout(env, OTHER);
  env.store.syncSessions(env.roots);
  const held = retained(env, MAIN.id);
  assert.equal(held.length, 4);

  rmSync(main.path);
  assert.equal(env.store.syncSessions(env.roots).removed, 1);
  assert.equal(codexRow(env)?.sourceGone, 1);

  pack(main.path, main.bytes);
  assert.equal(env.store.syncSessions(env.roots).parsed, 1);
  assert.equal(codexRow(env)?.sourceGone, 0, "the compressed file is the source again");
  assert.equal(codexRow(env)?.sessions, 2, "no second session");
  assert.deepEqual(
    onTruth(env, (db) => db.prepare("SELECT native_id FROM sessions GROUP BY native_id HAVING count(*) > 1").all()),
    [],
  );
  assert.deepEqual(retained(env, MAIN.id), held, "every entry is kept, as it was");
  assert.equal(
    onTruth(env, (db) => db.prepare("SELECT count(*) AS n FROM files WHERE gone_ms IS NOT NULL").get()?.n),
    0,
  );

  pack(other.path, other.bytes);
  env.store.syncSessions(env.roots);
  assert.equal(codexRow(env)?.sessions, 2);
  assert.equal(codexRow(env)?.sourceGone, 0);
});

test("a plain rollout and a compressed one of the same name are one session, read from the plain file", (t) => {
  const env = setup(t);
  const main = rollout(env, MAIN);
  writeFileSync(`${main.path}.zst`, zstdCompressSync(main.bytes).subarray(0, 30));
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 1, parsed: 1, removed: 0, unchanged: 0, missing: [] });
  assert.equal(
    onTruth(env, (db) => db.prepare("SELECT path FROM files").get()?.path),
    main.path,
  );
  assert.equal(retained(env, MAIN.id).length, 4);
});

test("a compressed rollout that is cut short is not collected, loses nothing, and is collected once whole", (t) => {
  const env = setup(t);
  const main = rollout(env, MAIN);
  env.store.syncSessions(env.roots);
  const held = retained(env, MAIN.id);
  rmSync(main.path);
  const whole = zstdCompressSync(main.bytes);
  writeFileSync(`${main.path}.zst`, whole.subarray(0, whole.length - 5));

  const synced = env.store.syncSessions(env.roots);
  assert.equal(synced.parsed, 0, "a file that cannot be read this round is not parsed");
  assert.deepEqual(retained(env, MAIN.id), held, "the retained copy is untouched");
  assert.equal(codexRow(env)?.sourceGone, 1);

  writeFileSync(`${main.path}.zst`, whole);
  assert.equal(env.store.syncSessions(env.roots).parsed, 1);
  assert.equal(codexRow(env)?.sourceGone, 0);
  assert.deepEqual(retained(env, MAIN.id), held);
});

test("a compressed rollout that is replaced by a longer one is read again whole, with no entry twice", (t) => {
  const env = setup(t);
  const main = rollout(env, MAIN);
  const packed = pack(main.path, main.bytes);
  env.store.syncSessions(env.roots);
  assert.equal(retained(env, MAIN.id).length, 4);

  const more = `${JSON.stringify({ timestamp: at(20), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "And the cherry trees?" }] } })}\n`;
  writeFileSync(packed, zstdCompressSync(Buffer.concat([main.bytes, Buffer.from(more)])));
  assert.equal(env.store.syncSessions(env.roots).parsed, 1);
  const entries = retained(env, MAIN.id);
  assert.equal(entries.length, 5);
  assert.deepEqual(
    entries.map((entry) => entry[3]),
    [
      ...retained(env, MAIN.id)
        .slice(0, 4)
        .map((entry) => entry[3]),
      "And the cherry trees?",
    ],
  );
  assert.equal(codexRow(env)?.sessions, 1);
});

test("a compressed subagent rollout is a subagent of its parent, as the plain file is", (t) => {
  const env = setup(t);
  cpSync(join(fixtures, "codex-child.jsonl"), join(env.roots.codex, "rollout-child.jsonl"));
  const child = join(env.roots.codex, "rollout-child.jsonl");
  pack(child, readFileSync(child));
  env.store.syncSessions(env.roots);
  const id = sessionIdOf("codex", "rollout-child.jsonl");
  const read = env.store.readSession({ session: id });
  assert.equal(read.subagent, true);
  assert.equal(read.entries, 1);
});

test("a compressed rollout many times the size of the ring is collected whole, and a read with results finds its end", (t) => {
  const env = setup(t);
  const filler = "pear ".repeat(400);
  const steps: Step[] = [];
  for (let n = 0; n < 2000; n++)
    steps.push(user(n * 2, `Question ${n}: ${filler}`), assistant(n * 2 + 1, `Answer ${n}: ${filler}`));
  steps.push({ time: at(5000), tool: "exec_command", input: { cmd: "ls /orchard" } });
  steps.push(assistant(5001, "The last answer."));
  const big = rollout(env, { id: "c5000000-0000-4000-8000-000000000003", cwd: "/made/up/orchard", steps });
  assert.ok(big.bytes.length > 8 * 1024 * 1024, "the rollout is larger than the ring");
  pack(big.path, big.bytes);
  env.store.syncSessions(env.roots);
  assert.equal(codexRow(env)?.entries, 4002);
  const id = sessionIdOf("codex", big.rel);
  const end = env.store.readSession({ session: id, tail: 2, results: true });
  assert.deepEqual(
    end.items.map((item) => item.role),
    ["tool", "result", "assistant"],
  );
  assert.equal(
    end.items[1]?.text,
    "Process exited with code 0\nOutput:\nok",
    "the result is read from the compressed source",
  );
  assert.equal(end.resultsUnavailable, undefined);
});

test("reasoning of a custom provider and the deferred tool search are known, and a new kind of item is not", (t) => {
  const env = setup(t);
  const main = rollout(env, MAIN);
  const extra = [
    {
      timestamp: at(30),
      type: "response_item",
      payload: { type: "magpie_reasoning", summary: [{ type: "summary_text", text: "plum reasoning" }], content: null },
    },
    {
      timestamp: at(31),
      type: "response_item",
      payload: {
        type: "tool_search_call",
        call_id: "c9",
        status: "completed",
        execution: "client",
        arguments: { query: "plum tools" },
      },
    },
    { timestamp: at(32), type: "response_item", payload: { type: "brand_new_item", text: "plum" } },
  ];
  writeFileSync(
    main.path,
    Buffer.concat([main.bytes, Buffer.from(`${extra.map((line) => JSON.stringify(line)).join("\n")}\n`)]),
  );
  env.store.syncSessions(env.roots);
  assert.deepEqual(codexRow(env)?.skipped, { unknown: 1, bad: 0, huge: 0 });
  assert.equal(retained(env, MAIN.id).length, 4);
  const found = env.store.searchSessions({ queries: ["plum"], limit: 20 });
  assert.equal(found.mode === "hits" ? found.hits.length : -1, 0, "none of the three is kept");
});

test("sessions: a 0-byte .jsonl.zst neither crashes a sync nor makes a session", (t) => {
  const root = mkdtempSync(join(tmpdir(), "aw-post-audit-zero-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { store } = setupSearch(t);
  const roots: SessionRoots = {
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    pi: join(root, "pi"),
    antigravity: join(root, "agy"),
    dsh: join(root, "dsh"),
  };
  for (const path of Object.values(roots)) mkdirSync(path, { recursive: true });
  const codexDir = join(roots.codex, "2026", "12", "07");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "rollout-2026-12-07T00-00-00-empty.jsonl.zst"), Buffer.alloc(0));
  const synced = store.syncSessions(roots);
  assert.equal(synced.parsed, 0, JSON.stringify(synced));
  const status = store.sessionStatus();
  assert.ok(status.present);
  assert.equal(status.harnesses.find((row) => row.harness === "codex")?.sessions, 0);
  assert.equal(store.syncSessions(roots).parsed, 0, "a second sync over the same empty file stays quiet");
});
