// Forgetting a session takes away what the store held of it: its text from the
// files of truth/sessions.db and its tokens from the session index, the subagent sessions the store links to it, and
// the session itself when its file moves and would be collected under a new id. Made-up sessions only.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { writeClaude, writeCodex } from "../helpers/session-writers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

/** Fixed current time: 2026-05-01T00:00:00Z. */
const NOW = Date.UTC(2026, 4, 1);

/** A store and empty session directories of every source under a temporary directory. */
function setup(t: TestContext): { roots: SessionRoots; home: string; store: Store } {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    antigravity: join(root, "agents", "antigravity"),
    dsh: join(root, "agents", "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  const home = newStore(root);
  const store = openStore({ home, now: () => NOW, yieldCheck: false });
  t.after(() => store.close());
  return { roots, home, store };
}

/** One user message at a fixed time. */
const said = (text: string, time = "2026-04-01T10:00:00.000Z") => [{ time, say: "user" as const, text }];

/** The session ids a search for word finds, subagent sessions included. */
function found(store: Store, word: string): string[] {
  const result = store.searchSessions({ queries: [word], subagents: true });
  return result.mode === "hits" ? result.hits.map((hit) => hit.session) : [];
}

/** The files of both session databases (each with its -wal and -shm) that hold the bytes of word. */
function filesHolding(home: string, word: string): string[] {
  const needle = Buffer.from(word);
  return ["truth", "derived"].flatMap((dir) =>
    readdirSync(join(home, dir))
      .filter((name) => name.startsWith("sessions.db"))
      .filter((name) => readFileSync(join(home, dir, name)).includes(needle))
      .map((name) => `${dir}/${name}`),
  );
}

// A forget overwrites what it deletes and leaves the session index without the session's tokens, so neither file
// (nor its write-ahead log) holds the forgotten text afterwards, while the other sessions stay searchable.
test("a forgotten session's text and tokens leave the files of both session databases", (t) => {
  const { roots, home, store } = setup(t);
  // Another connection to each file, as a running MCP server or the service holds, keeps the write-ahead logs in place.
  const others: DatabaseSync[] = [];
  t.after(() => {
    for (const db of others) db.close();
  });
  const cwd = "/made/up/orchard";
  writeClaude(roots, { id: "forget-me", cwd, steps: said("the zqvorpalkey opens the shed by the medlar") });
  writeClaude(roots, { id: "keep-me", cwd, steps: said("the lantern by the gate", "2026-04-02T10:00:00.000Z") });
  store.syncSessions(roots);
  for (const dir of ["truth", "derived"]) {
    const db = new DatabaseSync(join(home, dir, "sessions.db"), { readOnly: true });
    db.prepare("SELECT count(*) FROM session_meta").get();
    others.push(db);
  }
  const [forgotten] = found(store, "zqvorpalkey");
  assert.ok(forgotten !== undefined);
  assert.notDeepEqual(filesHolding(home, "zqvorpalkey"), [], "the check sees the text before the forget");
  store.forgetSession(forgotten);
  assert.deepEqual(filesHolding(home, "zqvorpalkey"), []);
  assert.deepEqual(filesHolding(home, "medlar"), []);
  assert.equal(found(store, "lantern").length, 1);
});

test("repeating forget by native id does not forget a later session from another source", (t) => {
  const { roots, store } = setup(t);
  const session = { id: "1c000000-0000-4000-8000-000000000001", cwd: "/made/up/orchard", steps: said("quince") };
  writeClaude(roots, session);
  store.syncSessions(roots);
  const first = store.forgetSession(session.id);
  writeCodex(roots, { ...session, steps: said("walnut") });
  store.syncSessions(roots);
  assert.deepEqual(store.forgetSession(session.id), { session: first.session, already: "forgotten" });
  assert.equal(found(store, "walnut").length, 1);
});

// The subagent sessions the store links to a main session go with it, and the answer names them.
test("forgetting a main session forgets the subagent sessions linked to it", (t) => {
  const { roots, store } = setup(t);
  const cwd = "/made/up/orchard";
  const main = { id: "1a000000-0000-4000-8000-000000000001", cwd, steps: said("plan the quince harvest") };
  writeClaude(roots, main);
  writeClaude(
    roots,
    { ...main, steps: said("count the quinceseeds", "2026-04-01T10:05:00.000Z") },
    { id: main.id, agent: "a1" },
  );
  const other = { id: "1a000000-0000-4000-8000-000000000002", cwd, steps: said("plan the plum pruning") };
  writeClaude(roots, other);
  writeClaude(
    roots,
    { ...other, steps: said("count the plumstones", "2026-04-01T10:05:00.000Z") },
    { id: other.id, agent: "a2" },
  );
  // A Codex subagent names its parent by its thread id; its own native id is its own.
  const codex = join(roots.codex, "2026", "04", "01");
  mkdirSync(codex, { recursive: true });
  const meta = (id: string, parent?: string) => ({
    timestamp: "2026-04-01T11:00:00.000Z",
    type: "session_meta",
    payload: {
      id,
      cwd,
      timestamp: "2026-04-01T11:00:00.000Z",
      ...(parent === undefined ? {} : { parent_thread_id: parent }),
    },
  });
  const message = (text: string) => ({
    timestamp: "2026-04-01T11:00:01.000Z",
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  });
  const lines = (...values: unknown[]) => `${values.map((value) => JSON.stringify(value)).join("\n")}\n`;
  writeFileSync(join(codex, "rollout-main.jsonl"), lines(meta("codex-parent"), message("sort the walnuts")));
  writeFileSync(
    join(codex, "rollout-child.jsonl"),
    lines(meta("codex-child", "codex-parent"), message("crack the walnutshells")),
  );
  store.syncSessions(roots);
  const [claudeChild] = found(store, "quinceseeds");
  const [codexChild] = found(store, "walnutshells");
  assert.ok(claudeChild !== undefined && codexChild !== undefined);
  const mainId = store.readSession({ session: main.id }).session;

  assert.deepEqual(store.forgetSession(main.id), { session: mainId, subagents: [claudeChild] });
  assert.deepEqual(found(store, "quinceseeds"), []);
  throwsStoreError(() => store.readSession({ session: claudeChild }), "NoSuchSession");
  assert.equal(found(store, "plumstones").length, 1, "another main session's subagent stays");
  assert.deepEqual(store.forgetSession("codex-parent").subagents, [codexChild]);
  assert.deepEqual(found(store, "walnutshells"), []);
  store.syncSessions(roots);
  assert.deepEqual([...found(store, "quinceseeds"), ...found(store, "walnutshells")], [], "nor collected again");
  assert.equal(store.forgetSession(other.id).subagents?.length, 1, "each main session has its own");
});

// A forgotten session's file that moves to another folder would be a new id; it is not collected under it, and undoing
// the forget by the session's native id lets the next sync collect it from where it is now.
test("a forgotten session stays forgotten when its file moves, until the forget is undone", (t) => {
  const { roots, store } = setup(t);
  const native = "1b000000-0000-4000-8000-000000000001";
  const file = writeClaude(roots, { id: native, cwd: "/made/up/orchard", steps: said("graft the zqpearwood scion") });
  store.syncSessions(roots);
  const [first] = found(store, "zqpearwood");
  assert.ok(first !== undefined);
  store.forgetSession(first);
  const moved = join(roots.claude, "-made-up-grove", `${native}.jsonl`);
  mkdirSync(dirname(moved), { recursive: true });
  renameSync(file, moved);
  store.syncSessions(roots);
  assert.deepEqual(found(store, "zqpearwood"), []);
  assert.equal(store.syncSessions(roots).parsed, 0, "the moved file is not parsed again in later syncs");
  assert.deepEqual(found(store, "zqpearwood"), []);
  assert.equal(store.forgetSession(native, true).sourcePresent, true);
  store.syncSessions(roots);
  const back = found(store, "zqpearwood");
  assert.equal(back.length, 1);
  assert.notEqual(back[0], first);
});
