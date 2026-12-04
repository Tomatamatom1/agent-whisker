// What a user entry is when no person typed it (E133): the notices an agent program writes into the user channel
// (Claude Code task notifications, Codex subagent notifications, dsh's subagent-settled), messages another agent sent
// (Claude Code agent-message, dsh agent-message and team-message) and interrupt markers (Claude Code's interrupted
// request, Codex turn_aborted) carry an origin, and role "user" leaves them out of search, its outside counts, read
// (window, tail, outline), grep and a listing's recent, while dialogue and every role still find them. Codex's
// codex_internal_context is hidden as a harness marker. Text that only looks like one (a quoted marker, a bare
// notification tag, an unknown element) stays the person's. The Claude Code and Codex origins are read from the
// retained text, so a gone source, an older revision and a version-1 truth/sessions.db are tagged alike; dsh's are
// written by its parser at revision 3, which collects a revision-2 copy again without losing or moving an entry.
// Made-up sessions only, synced into a temporary store.
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  openStore,
  type SessionRoots,
  type SessionSearchResult,
  type Store,
  sessionSource,
} from "../../packages/core/src/index.ts";
import { type MadeUp, writeClaude, writeCodex } from "../helpers/session-writers.ts";
import { events, type Header, writeSession } from "./dsh-fixtures.ts";
import { newStore, tempDir } from "./store-helpers.ts";

type Step = MadeUp["steps"][number];
const T0 = Date.UTC(2026, 10, 20, 9);
const at = (minute: number) => new Date(T0 + minute * 60_000).toISOString();
const user = (minute: number, text: string): Step => ({ time: at(minute), say: "user", text });
const assistant = (minute: number, text: string): Step => ({ time: at(minute), say: "assistant", text });

const CLAUDE = "7a000000-0000-4000-8000-000000000001";
const CODEX = "7b000000-0000-4000-8000-000000000002";
const CWD = "/made/up/river";

/** A Claude Code task notification of one subagent. */
const TASK = [
  "<task-notification>",
  "<task-id>a1b2c3d4e5f60718</task-id>",
  "<status>completed</status>",
  '<summary>Agent "Count the otter dens" finished</summary>',
  "<result>Seven otter dens along the river bank.</result>",
  "</task-notification>",
].join("\n");

/** A stopped batch of twelve tasks: status and summary come after twelve task ids, about 500 bytes in. */
const BATCH = [
  "<task-notification>",
  ...Array.from({ length: 12 }, (_, i) => `<task-id>b${String(i).padStart(15, "0")}</task-id>`),
  "<status>stopped</status>",
  "<summary>12 otter survey tasks were stopped</summary>",
  "</task-notification>",
].join("\n");

/** A message another Claude Code session sent, as Claude Code writes it into the user channel. */
const AGENT_MESSAGE = [
  "Another Claude session sent a message:",
  '<agent-message from="session-weir">',
  "[Subagent hand-back] The subagent you started has finished. The report follows:",
  "The otter report: nine otter tracks near the weir.",
  "</agent-message>",
].join("\n");

/**
 * The Claude Code session, by ordinal. Human: 0, 2 (quotes the interrupt marker), 3 (a bare notification tag), 4 (an
 * unknown element after the tag), 5 (the latest request). Not human: 7, 12 (task notifications), 8 (agent message),
 * 9 and 10 (interrupt markers).
 */
const CLAUDE_STEPS: Step[] = [
  user(0, "Plan the otter census for the river survey."),
  assistant(1, "Starting an agent for the otter count."),
  user(2, "Quote: [Request interrupted by user] shows up when I stop you; is the otter tally safe?"),
  user(3, "<task-notification> the otter count is due"),
  user(4, "<task-notification>\n<unknown>otter tally</unknown>\n</task-notification>"),
  user(5, "Check the otter tally against the weir log."),
  assistant(6, "Checking the otter tally."),
  user(7, TASK),
  user(8, AGENT_MESSAGE),
  user(9, "[Request interrupted by user]"),
  user(10, "  [Request interrupted by user for tool use]\n"),
  assistant(11, "Stopped the otter count."),
  user(12, BATCH),
];
const CLAUDE_HUMAN = [0, 2, 3, 4, 5];
const CLAUDE_ORIGINS: Record<number, string> = {
  7: "task-notification",
  8: "agent-message",
  9: "interrupt",
  10: "interrupt",
  12: "task-notification",
};

/**
 * The Codex session, by ordinal. Human: 0, 2 (a question reply wrapper) and 3 (the latest request). Hidden: 1 (Codex's
 * internal context). Not human: 5 (subagent notification), 6 (turn aborted).
 */
const CODEX_STEPS: Step[] = [
  user(0, "Survey the heron nests by the lake."),
  user(1, '<codex_internal_context source="daemon_recovery">\nheron recovery context\n</codex_internal_context>'),
  user(2, "<send_user_message_question_reply>yes, include the heron chicks</send_user_message_question_reply>"),
  user(3, "Recount the heron nests on the east shore."),
  assistant(4, "Spawning a heron counter."),
  user(
    5,
    '<subagent_notification>\n{"agent_path":"/root/heron_counter","status":{"completed":"Twelve heron nests found."}}\n</subagent_notification>',
  ),
  user(6, "<turn_aborted>\nThe user interrupted the previous turn on purpose. heron count paused.\n</turn_aborted>"),
];
const CODEX_HUMAN = [0, 2, 3];

const DSH_MAIN: Header = { id: "made-up-plum-main", createdAt: T0, cwd: CWD };
const DSH_CHILD: Header = {
  id: "made-up-plum-child",
  createdAt: T0,
  cwd: CWD,
  parentSession: DSH_MAIN.id,
  origin: "subagent",
  delegationDepth: 1,
};
const DSH_ONLY_NOTICE: Header = {
  id: "made-up-plum-only",
  createdAt: T0,
  cwd: CWD,
  parentSession: DSH_MAIN.id,
  origin: "subagent",
  delegationDepth: 1,
};

type Env = { root: string; roots: SessionRoots; home: string; store: Store };

/** A store with the Claude Code, Codex and dsh sessions above written and synced. */
function setUp(t: TestContext): Env {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    antigravity: root,
    dsh: join(root, "agents", "dsh"),
  };
  for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true });
  writeClaude(roots, { id: CLAUDE, cwd: CWD, steps: CLAUDE_STEPS });
  writeCodex(roots, { id: CODEX, cwd: CWD, steps: CODEX_STEPS });
  const e = events(T0);
  writeSession(roots.dsh, DSH_MAIN, [
    [
      e.user("Prune the plum rows."),
      e.user("Yes, prune the plum rows today.", "user-question-reply"),
      e.user("Agent lead sent a message: plum row 7 needs a look", "agent-message"),
      e.user("Background subagent helper finished. plum row 7 is fine.", "subagent-settled"),
      e.user("Team note: the plum rows are watered", "team-message"),
      e.assistant("Pruning the plum rows."),
    ],
  ]);
  const c = events(T0 + 60_000);
  writeSession(roots.dsh, DSH_CHILD, [
    [
      c.user("Agent lead sent a message: look at plum row 3", "agent-message"),
      c.user("Also check plum row 4."),
      c.assistant("Rows 3 and 4 look fine."),
    ],
  ]);
  const o = events(T0 + 120_000);
  writeSession(roots.dsh, DSH_ONLY_NOTICE, [
    [o.user("Agent lead sent a message: count the plum rows", "agent-message"), o.assistant("Twelve plum rows.")],
  ]);
  const home = newStore(root);
  const env: Env = { root, roots, home, store: open(home) };
  t.after(() => env.store.close());
  env.store.syncSessions(roots);
  return env;
}

function open(home: string): Store {
  return openStore({ home, now: () => T0 + 86_400_000, yieldCheck: false });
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

function hitAts(found: SessionSearchResult): number[] {
  assert.equal(found.mode, "hits");
  return found.mode === "hits" ? found.hits.map((hit) => hit.at).sort((a, b) => a - b) : [];
}

function searchAts(store: Store, session: string, query: string, role?: string): number[] {
  return hitAts(
    store.searchSessions({
      queries: [query],
      session,
      limit: 50,
      ...(role === undefined ? {} : { role: role as "user" }),
    }),
  );
}

function readAts(store: Store, session: string, extra: Record<string, unknown> = {}): number[] {
  return store
    .readSession({ session, whole: true, ...extra })
    .items.map((item) => item.at)
    .filter((n) => n !== null);
}

function grepAts(store: Store, session: string, pattern: string, role?: string): number[] {
  const found = store.grepSessions({
    pattern,
    session,
    limit: 100,
    ...(role === undefined ? {} : { role: role as "user" }),
  });
  return found.sessions.flatMap((s) => s.matches.map((match) => match.at));
}

function recentOf(store: Store, harness: "claude" | "codex" | "dsh", title?: string): string | undefined {
  const listed = store.searchSessions({ harness, limit: 50 });
  assert.equal(listed.mode, "sessions");
  const sessions = listed.mode === "sessions" ? listed.sessions : [];
  const session = title === undefined ? sessions[0] : sessions.find((s) => s.title === title);
  assert.ok(session !== undefined, JSON.stringify(sessions));
  return session.recent;
}

/** The Claude Code and Codex checks that read origins from the retained text, run on the store as it stands. */
function assertReadTimeTags(store: Store): void {
  // Search: role user keeps the person's entries only; dialogue and every role still find the rest.
  assert.deepEqual(searchAts(store, CLAUDE, "otter", "user"), CLAUDE_HUMAN);
  assert.deepEqual(searchAts(store, CLAUDE, "otter", "dialogue"), [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12]);
  assert.deepEqual(searchAts(store, CLAUDE, "otter"), [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12]);
  assert.deepEqual(searchAts(store, CLAUDE, "interrupted", "user"), [2]);
  assert.deepEqual(searchAts(store, CLAUDE, "interrupted", "dialogue"), [2, 9, 10]);
  const dialogue = store.searchSessions({ queries: ["otter"], session: CLAUDE, role: "dialogue", limit: 50 });
  const origins = dialogue.mode === "hits" ? dialogue.hits.map((hit) => [hit.at, hit.origin ?? null]) : [];
  for (const [n, origin] of origins) assert.equal(origin, CLAUDE_ORIGINS[n as number] ?? null, `entry ${n}`);
  assert.deepEqual(searchAts(store, CODEX, "heron", "user"), CODEX_HUMAN);
  assert.deepEqual(searchAts(store, CODEX, "heron", "dialogue"), [0, 2, 3, 4, 5, 6]);

  // Read: a window, a whole read, a tail and an outline of role user hold the person's entries only.
  assert.deepEqual(readAts(store, CLAUDE, { role: "user" }), CLAUDE_HUMAN);
  assert.deepEqual(readAts(store, CLAUDE, { role: "user", outline: true }), CLAUDE_HUMAN);
  assert.deepEqual(
    store
      .readSession({ session: CLAUDE, role: "user", tail: 1 })
      .items.map((item) => item.at)
      .filter((n) => n !== null),
    [5],
  );
  const around = store.readSession({ session: CLAUDE, role: "user", at: 5, before: 1, after: 3 });
  assert.deepEqual(
    around.items.map((item) => item.at),
    [4, 5],
    "after the latest request no user entry follows",
  );
  const all = store.readSession({ session: CLAUDE, whole: true });
  assert.deepEqual(
    all.items.filter((item) => item.origin !== undefined).map((item) => [item.at, item.origin]),
    Object.entries(CLAUDE_ORIGINS).map(([n, origin]) => [Number(n), origin]),
  );
  assert.deepEqual(readAts(store, CODEX, { role: "user" }), CODEX_HUMAN);
  const codex = store.readSession({ session: CODEX, whole: true });
  assert.deepEqual(
    codex.items.map((item) => [item.at, item.origin ?? null]),
    [
      [0, null],
      [2, null],
      [3, null],
      [4, null],
      [5, "task-notification"],
      [6, "interrupt"],
    ],
    "the internal context is hidden; the notices carry their origin",
  );
  assert.equal(store.readSession({ session: CODEX, at: 1 }).hiddenAt, 1);

  // Grep: role user leaves the notices and markers out; every role finds them.
  assert.deepEqual(grepAts(store, CLAUDE, "otter", "user"), CLAUDE_HUMAN);
  assert.deepEqual(grepAts(store, CLAUDE, "otter"), [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12]);
  assert.deepEqual(grepAts(store, CLAUDE, "interrupted", "user"), [2]);
  assert.deepEqual(grepAts(store, CLAUDE, "interrupted"), [2, 9, 10]);
  assert.deepEqual(grepAts(store, CODEX, "heron", "user"), CODEX_HUMAN);
  assert.deepEqual(grepAts(store, CODEX, "recovery"), [], "the hidden internal context is not searched");

  // A listing's recent is the latest request a person made.
  assert.equal(recentOf(store, "claude"), "Check the otter tally against the weir log.");
  assert.equal(recentOf(store, "codex"), "Recount the heron nests on the east shore.");
}

test("notices, agent messages and interrupt markers are tagged and left out of role user everywhere", (t) => {
  const env = setUp(t);
  assertReadTimeTags(env.store);
});

// The outside counts of a role user search name the notices it left out with the assistant entries.
test("a role user search counts the notices it left out among the other roles", (t) => {
  const env = setUp(t);
  const found = env.store.searchSessions({
    queries: ["otter"],
    harness: "claude",
    role: "user",
    countOutside: true,
    limit: 50,
  });
  assert.equal(found.mode, "hits");
  if (found.mode !== "hits") return;
  assert.deepEqual(
    found.hits.map((hit) => hit.origin),
    found.hits.map(() => undefined),
  );
  // Assistant entries 1, 6 and 11, and the notices 7, 8 and 12.
  assert.equal(found.outside?.otherRoles, 6);
});

test("dsh notices and agent messages are written with their origin and left out of role user", (t) => {
  const env = setUp(t);
  assert.equal(sessionSource("dsh").rev, 3);
  const items = env.store.readSession({ session: DSH_MAIN.id, whole: true }).items;
  assert.deepEqual(
    items.map((item) => [item.at, item.role, item.origin ?? null]),
    [
      [0, "user", null],
      [1, "user", null],
      [2, "user", "agent-message"],
      [3, "user", "task-notification"],
      [4, "user", "agent-message"],
      [5, "assistant", null],
    ],
  );
  assert.deepEqual(readAts(env.store, DSH_MAIN.id, { role: "user" }), [0, 1]);
  assert.deepEqual(searchAts(env.store, DSH_MAIN.id, "plum", "user"), [0, 1]);
  assert.deepEqual(searchAts(env.store, DSH_MAIN.id, "plum", "dialogue"), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(grepAts(env.store, DSH_MAIN.id, "plum", "user"), [0, 1]);
  assert.equal(recentOf(env.store, "dsh", "Prune the plum rows."), "Yes, prune the plum rows today.");
  // A subagent seeded by an agent message is titled by the person's words when it has any, else by that message.
  const child = env.store.readSession({ session: DSH_CHILD.id });
  assert.equal(child.title, "Also check plum row 4.");
  const only = env.store.readSession({ session: DSH_ONLY_NOTICE.id });
  assert.equal(only.title, "Agent lead sent a message: count the plum rows");
});

// A dsh copy collected at revision 2 holds no origin; revision 3 collects it again with every entry at its place.
test("a revision-2 dsh copy is collected again with the origins, keeping every entry and ordinal", (t) => {
  const env = setUp(t);
  const before = onTruth(env, (db) =>
    db
      .prepare(
        "SELECT e.ordinal, e.role, e.text FROM entries e JOIN sessions s USING(session_key) WHERE s.harness = 'dsh' ORDER BY s.id, e.ordinal",
      )
      .all()
      .map((row) => ({ ...row })),
  );
  onTruth(env, (db) => {
    db.exec("UPDATE files SET parser_rev = 's2' WHERE harness = 'dsh'");
    db.exec(
      "UPDATE entries SET origin = NULL WHERE session_key IN (SELECT session_key FROM sessions WHERE harness = 'dsh')",
    );
  });
  env.store.close();
  env.store = open(env.home);
  env.store.syncSessions(env.roots);
  const after = onTruth(env, (db) =>
    db
      .prepare(
        "SELECT e.ordinal, e.role, e.text FROM entries e JOIN sessions s USING(session_key) WHERE s.harness = 'dsh' ORDER BY s.id, e.ordinal",
      )
      .all()
      .map((row) => ({ ...row })),
  );
  assert.deepEqual(after, before);
  assert.deepEqual(
    onTruth(env, (db) => db.prepare("SELECT DISTINCT parser_rev FROM files WHERE harness = 'dsh'").all()).map(
      (row) => row.parser_rev,
    ),
    ["s3"],
  );
  assert.deepEqual(
    onTruth(env, (db) =>
      db
        .prepare(
          "SELECT e.ordinal, e.origin FROM entries e JOIN sessions s USING(session_key) WHERE s.native_id = ? ORDER BY e.ordinal",
        )
        .all(DSH_MAIN.id)
        .map((row) => [row.ordinal, row.origin]),
    ),
    [
      [0, null],
      [1, null],
      [2, "agent-message"],
      [3, "task-notification"],
      [4, "agent-message"],
      [5, null],
    ],
  );
  assert.deepEqual(readAts(env.store, DSH_MAIN.id, { role: "user" }), [0, 1]);
});

// The Claude Code and Codex origins come from the retained text: a gone source and an older revision are tagged.
test("Claude Code and Codex tags hold for a gone source and a copy of an older revision", (t) => {
  const env = setUp(t);
  onTruth(env, (db) => db.exec("UPDATE files SET parser_rev = 's1' WHERE harness IN ('claude', 'codex')"));
  rmSync(env.roots.claude, { recursive: true, force: true });
  rmSync(env.roots.codex, { recursive: true, force: true });
  mkdirSync(env.roots.claude, { recursive: true });
  mkdirSync(env.roots.codex, { recursive: true });
  env.store.syncSessions(env.roots);
  const listed = env.store.searchSessions({ harness: "claude" });
  assert.equal(listed.mode === "sessions" ? listed.sessions[0]?.sourceGone : undefined, true);
  assertReadTimeTags(env.store);
});

// A version-1 truth/sessions.db has no origin column: a read-only open still tags by the retained text.
test("a version-1 truth/sessions.db read as it is tags Claude Code and Codex entries alike", (t) => {
  const env = setUp(t);
  env.store.close();
  onTruth(env, (db) => {
    db.exec("ALTER TABLE entries DROP COLUMN origin");
    db.exec("PRAGMA user_version = 1");
  });
  env.store = open(env.home);
  assertReadTimeTags(env.store);
  assert.equal(
    onTruth(env, (db) => Number(db.prepare("PRAGMA user_version").get()?.user_version)),
    1,
    "reads leave the file at version 1",
  );
});

// G142: a read that names no place starts at the first passing entry; only an explicit at is shown whatever its role.
test("a role user read without a locator leaves out a notice at entry 0; an explicit at is always included", (t) => {
  const env = setUp(t);
  const ats = (session: string, extra: Record<string, unknown>) =>
    env.store
      .readSession({ session, ...extra })
      .items.map((item) => item.at)
      .filter((n) => n !== null);
  // The dsh child's entry 0 is an agent message: role user starts at the person's entry 1.
  assert.deepEqual(ats(DSH_CHILD.id, { role: "user" }), [1]);
  assert.deepEqual(ats(DSH_CHILD.id, { role: "user", outline: true }), [1]);
  assert.deepEqual(ats(DSH_CHILD.id, { role: "dialogue" }), [0, 1, 2]);
  assert.equal(
    env.store.readSession({ session: DSH_CHILD.id, role: "dialogue" }).items[0]?.origin,
    "agent-message",
    "dialogue still reads the agent message at entry 0",
  );
  // A subagent whose only user entry is an agent message has nothing for role user.
  for (const outline of [false, true]) {
    const only = env.store.readSession({ session: DSH_ONLY_NOTICE.id, role: "user", outline });
    assert.deepEqual(only.items, [], `outline ${outline}`);
    assert.equal(only.next, null, `outline ${outline}`);
  }
  assert.deepEqual(ats(DSH_ONLY_NOTICE.id, { role: "dialogue" }), [0, 1]);
  // Claude Code: a read without a locator and its outline leave the notices out.
  assert.deepEqual(ats(CLAUDE, { role: "user" }), CLAUDE_HUMAN);
  assert.deepEqual(ats(CLAUDE, { role: "user", outline: true }), CLAUDE_HUMAN);
  // An explicit at is shown whatever its role; its neighbours are the person's entries only.
  const around = env.store.readSession({ session: CLAUDE, role: "user", at: 7 });
  assert.deepEqual(
    around.items.map((item) => [item.at, item.origin ?? null]),
    [
      [4, null],
      [5, null],
      [7, "task-notification"],
    ],
  );
});

// G143: a revision-2 dsh copy whose source is gone keeps no origin; its settled notices are told by their text.
test("a revision-2 dsh copy with a gone source still tags a subagent's settled notice", (t) => {
  const env = setUp(t);
  // A session whose latest user entry is a settled notice.
  const l = events(T0 + 180_000);
  writeSession(env.roots.dsh, { id: "made-up-plum-late", createdAt: T0 + 180_000, cwd: CWD }, [
    [
      l.user("Thin the plum rows."),
      l.user("Thin them by half."),
      l.user("Background subagent thinner finished. Half the plum rows are thinned.", "subagent-settled"),
      l.assistant("Thinned."),
    ],
  ]);
  env.store.syncSessions(env.roots);
  onTruth(env, (db) => {
    db.exec("UPDATE files SET parser_rev = 's2' WHERE harness = 'dsh'");
    db.exec(
      "UPDATE entries SET origin = NULL WHERE session_key IN (SELECT session_key FROM sessions WHERE harness = 'dsh')",
    );
  });
  rmSync(env.roots.dsh, { recursive: true, force: true });
  mkdirSync(env.roots.dsh, { recursive: true });
  env.store.close();
  env.store = open(env.home);
  env.store.syncSessions(env.roots);
  const listed = env.store.searchSessions({ harness: "dsh", limit: 50 });
  assert.equal(listed.mode, "sessions");
  const main = listed.mode === "sessions" ? listed.sessions.find((s) => s.title === "Prune the plum rows.") : undefined;
  assert.equal(main?.sourceGone, true);
  assert.deepEqual(
    onTruth(env, (db) => db.prepare("SELECT DISTINCT parser_rev FROM files WHERE harness = 'dsh'").all()).map(
      (row) => row.parser_rev,
    ),
    ["s2"],
    "the gone source is never collected again",
  );
  const items = env.store.readSession({ session: DSH_MAIN.id, whole: true }).items;
  assert.equal(items.find((item) => item.at === 3)?.origin, "task-notification");
  // The settled notice is left out of role user everywhere; an agent's message has no fixed prefix to tell it by.
  assert.ok(!searchAts(env.store, DSH_MAIN.id, "plum", "user").includes(3));
  assert.ok(searchAts(env.store, DSH_MAIN.id, "plum", "dialogue").includes(3));
  assert.ok(!readAts(env.store, DSH_MAIN.id, { role: "user" }).includes(3));
  assert.ok(!grepAts(env.store, DSH_MAIN.id, "plum", "user").includes(3));
  assert.ok(grepAts(env.store, DSH_MAIN.id, "plum").includes(3));
  // recent names the person's latest request, not the settled notice that came after it.
  assert.equal(recentOf(env.store, "dsh", "Thin the plum rows."), "Thin them by half.");
});
