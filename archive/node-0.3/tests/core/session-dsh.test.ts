// The dsh (DeepSeek Harness) session source, on made-up
// session directories written at test time by dsh-fixtures.ts: which events become entries and which give nothing, the
// title, a time no date holds, parent links, a fork's inherited history cut at its marker (and a seeded file without
// one, counted), a torn last frame held back, a corrupt or oversized frame costing itself only, a line over 32 MiB,
// the session id kept across a migration, the directories that are not listed, resume, tool results read back from
// the source, followSessionFile, and that a sync creates and changes no file under the dsh root.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
  followSessionFile,
  openStore,
  type SessionItem,
  type SessionRoots,
  type Store,
  sessionRoots,
  unreadSessions,
} from "../../packages/core/src/index.ts";
import { sessionIdOf } from "../../packages/core/src/session-files.ts";
import {
  appendBatch,
  batchText,
  type Event,
  events,
  frame,
  type Header,
  headerLine,
  projectDir,
  sessionDir,
  writeSession,
} from "./dsh-fixtures.ts";
import { newStore, tempDir } from "./store-helpers.ts";

const T0 = Date.UTC(2026, 10, 20, 9);
const CWD = "/made/up/orchard";

type Env = { root: string; roots: SessionRoots; sessions: string; store: Store };

/** A new store, the other agents' roots in empty directories, and dsh's at <root>/dshhome/sessions through DSH_HOME. */
function setup(t: TestContext): Env {
  const root = tempDir(t);
  const roots = sessionRoots(
    {
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      CODEX_HOME: join(root, "codex"),
      PI_CODING_AGENT_DIR: join(root, "pi"),
      DSH_HOME: join(root, "dshhome"),
    },
    root,
  );
  const sessions = join(root, "dshhome", "sessions");
  mkdirSync(sessions, { recursive: true });
  const home = newStore(root);
  const store = openStore({ home, now: () => T0 + 86_400_000, yieldCheck: false });
  t.after(() => store.close());
  return { root, roots, sessions, store };
}

/** The agent-whisker id of a session whose lowest generation file is the given one. */
const idOf = (header: Header, generation = "session.v4.jsonl.zstd"): string =>
  sessionIdOf("dsh" as never, `${projectDir(header.cwd)}/${header.id}/${generation}`);

/** Every item of a whole read (with results when asked) as who and text, with its error mark. */
function items(store: Store, session: string, results = false): { who: string; text: string; error?: true }[] {
  return store.readSession({ session, whole: true, results, maxBytes: 1 << 20 }).items.map((item: SessionItem) => ({
    who: item.role,
    text: item.text,
    ...(item.error ? { error: true } : {}),
  }));
}

/** The skipped counts of the dsh row after a sync. */
function skipped(env: Env): unknown {
  const status = env.store.sessionStatus();
  return status.present ? status.harnesses.find((row) => row.harness === "dsh")?.skipped : undefined;
}

const MAIN: Header = { id: "made-up-main", createdAt: T0, cwd: CWD };

/** The main session: one event of each kind the reader maps or skips, in three batches. */
function mainBatches(): Event[][] {
  const e = events(T0);
  return [
    [
      e.next("turn/start", { turn: 1 }),
      e.user("How do I prune the apple rows?"),
      e.user("# AGENTS.md text the harness injected", "agent-instructions"),
      e.next("approval/policy", { policy: "ask" }),
      e.next("step/start", { turn: 1, step: 0 }),
      e.assistant("Check the rows first.", [
        { id: "c1", name: "bash", args: '{"command": "ls rows"}' },
        { id: "c2", name: "web_search", args: '{"query": "apple pruning"}' },
      ]),
      e.next("tool/call", { turn: 1, step: 0, callId: "c1", name: "bash", arguments: '{"command": "ls rows"}' }),
      e.result("c1", "ls: rows: No such file", true),
      e.result("c2", "Pruning guide: cut in late winter."),
      e.next("step/end", { turn: 1, step: 0 }),
    ],
    [
      e.next("assistant/attempt", { turn: 1, step: 1, stream: [] }),
      e.next("tool/ptc-dispatch", {
        rootCallId: "c3",
        parentCallId: "c3",
        subCallId: "c3:ptc:1",
        name: "read",
        arguments: { path: "rows.txt" },
        isError: true,
        content: [{ type: "text", text: "rows.txt: not found" }],
      }),
      e.next("compaction/summary", {
        compactionId: "k1",
        summary: [{ type: "text", text: "Summary: the rows were checked." }],
        shadowedRange: { start: 1, end: 9 },
        shadowedSeqs: [1, 5, 7, 8],
        shadowedTokenCount: 100,
        provider: "made-up",
        model: "made-up-1",
      }),
      e.user("Summary: the rows were checked.", "compact-checkpoint"),
      e.result("c1", "[output pruned]", true, { surfaceOp: { op: "replace", startSeq: 7, endSeq: 7 } }),
      e.next("session/title", { title: "Apple rows", messageSeqs: [1], source: { kind: "provider", provider: "p" } }),
      e.user("Agent lead sent a message: check row 7", "agent-message"),
      e.user("Background subagent helper finished. Row 7 is fine.", "subagent-settled"),
      e.next("brand-new/kind", { anything: 1 }),
      e.next("assistant/message", { turn: 1, step: 2 }),
    ],
    [
      e.assistant("Row 7 is fine; prune in late winter.", [{ id: "c4", name: "read", args: '{"path": "rows.txt"}' }]),
      e.result("c4", "12 apple rows"),
      e.next("turn/end", { turn: 1, reason: "completed" }),
    ],
  ];
}

test("dsh events become entries as mapped; injected, replaced and log-only events give nothing; the rest is counted", (t) => {
  const env = setup(t);
  writeSession(env.sessions, MAIN, mainBatches());
  env.store.syncSessions(env.roots);
  const read = env.store.readSession({ session: idOf(MAIN), whole: true });
  assert.equal(read.harness, "dsh");
  assert.equal(read.cwd, CWD);
  assert.equal(read.title, "Apple rows");
  assert.equal(read.subagent, false);
  assert.deepEqual(items(env.store, idOf(MAIN)), [
    { who: "user", text: "How do I prune the apple rows?" },
    { who: "assistant", text: "Check the rows first." },
    { who: "tool", text: "bash command: ls rows" },
    { who: "tool", text: "web_search query: apple pruning" },
    { who: "result", text: "ls: rows: No such file", error: true },
    { who: "result", text: "Pruning guide: cut in late winter." },
    { who: "tool", text: "read path: rows.txt" },
    { who: "result", text: "rows.txt: not found", error: true },
    { who: "assistant", text: "Summary: the rows were checked." },
    { who: "user", text: "Agent lead sent a message: check row 7" },
    { who: "user", text: "Background subagent helper finished. Row 7 is fine." },
    { who: "assistant", text: "Row 7 is fine; prune in late winter." },
    { who: "tool", text: "read path: rows.txt" },
  ]);
  assert.deepEqual(skipped(env), { unknown: 1, bad: 1, huge: 0 });
});

test("the title is dsh's latest session/title, a user's rename before a generated one", (t) => {
  const env = setup(t);
  const e = events(T0);
  const path = writeSession(env.sessions, MAIN, [
    [
      e.user("A question about pears."),
      e.next("session/title", { title: "Pears", messageSeqs: [0], source: { kind: "fallback" } }),
    ],
  ]);
  env.store.syncSessions(env.roots);
  assert.equal(env.store.readSession({ session: idOf(MAIN) }).title, "Pears");
  appendBatch(path, [e.next("session/title", { title: "My pear notes", messageSeqs: [], source: { kind: "user" } })]);
  appendBatch(path, [
    e.next("session/title", { title: "Pear trees", messageSeqs: [0], source: { kind: "provider", provider: "p" } }),
  ]);
  env.store.syncSessions(env.roots);
  assert.equal(env.store.readSession({ session: idOf(MAIN) }).title, "My pear notes");
});

test("an event time that no date holds takes the time of the record before it", (t) => {
  const env = setup(t);
  const e = events(T0);
  const first = e.user("First question.");
  const odd = { ...e.user("Second question."), time: 2 ** 63 };
  writeSession(env.sessions, MAIN, [[first, odd]]);
  env.store.syncSessions(env.roots);
  const times = env.store.readSession({ session: idOf(MAIN), whole: true }).items.map((item) => item.timeMs);
  assert.deepEqual(times, [first.time, first.time]);
});

test("a dsh subagent names its parent in its header; an ordinary fork with parentSession is no subagent", (t) => {
  const env = setup(t);
  const e = events(T0);
  writeSession(env.sessions, MAIN, [[e.user("Parent question.")]]);
  const child: Header = {
    id: "made-up-child",
    createdAt: T0,
    cwd: CWD,
    parentSession: MAIN.id,
    origin: "subagent",
    delegationDepth: 1,
  };
  writeSession(env.sessions, child, [[events(T0).user("Agent lead sent a message: look at row 3", "agent-message")]]);
  const fork: Header = { id: "made-up-fork", createdAt: T0, cwd: CWD, parentSession: MAIN.id };
  writeSession(env.sessions, fork, [[events(T0).user("A plain fork's own question.")]]);
  env.store.syncSessions(env.roots);
  const read = env.store.readSession({ session: "made-up-child" });
  assert.equal(read.session, idOf(child));
  assert.equal(read.subagent, true);
  assert.equal(read.parent, idOf(MAIN));
  const plain = env.store.readSession({ session: idOf(fork) });
  assert.equal(plain.subagent, false);
  assert.equal(plain.parent, undefined);
});

/** A parent's history as a fork copies it: the parent's events, then the inherited marker and a synthetic closer. */
function copiedHistory(): Event[] {
  const e = events(T0);
  return [
    e.next("turn/start", { turn: 1 }),
    e.user("The parent's question about plums."),
    e.assistant("The parent's answer about plums.", [{ id: "p1", name: "bash", args: '{"command": "ls"}' }]),
    e.next("turn/end", { turn: 1, reason: "completed" }),
    e.next("session/end-seed", { inherited: true }),
    e.result("p1", "Tool outcome unknown: the call may have run.", true),
  ];
}

const own = (from: number): Event[] => {
  const e = events(T0 + 3_600_000);
  for (let i = 0; i < from; i++) e.next("step/start", { turn: 0, step: i });
  return [e.user("The fork's own question about pears."), e.assistant("The fork's own answer.")];
};

test("a fork's inherited history is cut at its marker, found in the first frame or a later one; without one it is counted", (t) => {
  const env = setup(t);
  const seeded = (id: string): Header => ({ id, createdAt: T0, cwd: CWD, isSeeded: true });
  const copy = copiedHistory();
  writeSession(env.sessions, seeded("fork-first-frame"), [copy, own(copy.length)]);
  writeSession(env.sessions, seeded("fork-later-frame"), [copy.slice(0, 3), copy.slice(3), own(copy.length)]);
  // A tagged marker after the cut, which dsh never writes: counted bad, and the cut stays.
  const late = own(copy.length);
  writeSession(env.sessions, seeded("fork-late-marker"), [
    copy,
    [late[0] as Event, { ...late[1], type: "session/end-seed", data: { inherited: true } } as Event],
  ]);
  writeSession(env.sessions, seeded("fork-no-marker"), [
    copy.filter((event) => event.type !== "session/end-seed"),
    own(copy.length),
  ]);
  env.store.syncSessions(env.roots);
  const expected = [
    { who: "result", text: "Tool outcome unknown: the call may have run.", error: true as const },
    { who: "user", text: "The fork's own question about pears." },
    { who: "assistant", text: "The fork's own answer." },
  ];
  assert.deepEqual(items(env.store, idOf(seeded("fork-first-frame"))), expected);
  assert.deepEqual(items(env.store, idOf(seeded("fork-later-frame"))), expected);
  assert.deepEqual(items(env.store, idOf(seeded("fork-late-marker"))), expected.slice(0, 2));
  // Without its marker nothing of the file is indexed, and every record after the header is counted bad.
  assert.throws(() => env.store.readSession({ session: idOf(seeded("fork-no-marker")) }), { code: "NoSuchSession" });
  assert.deepEqual(skipped(env), { unknown: 0, bad: 1 + copy.length - 1 + 2, huge: 0 });
});

test("a torn last frame is held back until complete, a corrupt frame and an oversized one cost themselves only", (t) => {
  const env = setup(t);
  const e = events(T0);
  const path = writeSession(env.sessions, MAIN, [[e.user("Question one.")], [e.user("Question two.")]]);
  const whole = frame(batchText([e.user("Question three.")]));
  appendFileSync(path, whole.subarray(0, whole.length - 5));
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    items(env.store, idOf(MAIN)).map((item) => item.text),
    ["Question one.", "Question two."],
  );
  appendFileSync(path, whole.subarray(whole.length - 5));
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    items(env.store, idOf(MAIN)).map((item) => item.text),
    ["Question one.", "Question two.", "Question three."],
  );

  const other: Header = { id: "made-up-damaged", createdAt: T0, cwd: CWD };
  const d = events(T0);
  const frames = [headerLine(other), d.user("Kept before."), d.user("Lost with its frame."), d.user("Kept after.")].map(
    (line) => frame(batchText([line])),
  );
  // One byte of the third frame's checksum flipped: the frame is complete but does not decode.
  const lost = frames[2] ?? Buffer.alloc(0);
  lost[lost.length - 2] = (lost[lost.length - 2] ?? 0) ^ 0xff;
  const damaged = join(sessionDir(env.sessions, other), "session.v4.jsonl.zstd");
  mkdirSync(sessionDir(env.sessions, other), { recursive: true });
  writeFileSync(damaged, Buffer.concat(frames));
  // A frame of more than 64 MiB of plaintext, and a line of more than 32 MiB in a frame below that.
  const filler = { type: "turn/start", seq: 0, time: T0, data: { pad: "x".repeat(1024 * 1024) } };
  appendBatch(
    damaged,
    Array.from({ length: 65 }, () => filler),
  );
  appendBatch(damaged, [d.user("y".repeat(33 * 1024 * 1024)), d.user("Kept after the long line.")]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    items(env.store, idOf(other)).map((item) => item.text),
    ["Kept before.", "Kept after.", "Kept after the long line."],
  );
  assert.deepEqual(skipped(env), { unknown: 0, bad: 1, huge: 2 });
});

test("a migration keeps a dsh session's id; a newer generation leaves generation 4 read; other directories are not listed", (t) => {
  const env = setup(t);
  const e = events(T0);
  const born: Header = { id: "made-up-v3", createdAt: T0, cwd: CWD };
  // Generation 3 alone is not read; once dsh adds generation 4 the session is listed under the earlier file's id.
  writeSession(env.sessions, born, [[e.user("Written by an older dsh.")]], { generation: 3 });
  env.store.syncSessions(env.roots);
  assert.equal(env.store.searchSessions({ harness: "dsh" as never }).mode, "sessions");
  assert.deepEqual(listed(env), []);
  writeSession(env.sessions, born, [[e.user("Migrated by dsh.")]]);
  writeSession(env.sessions, MAIN, [[events(T0).user("Main question.")]]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(listed(env), [idOf(born, "session.v3.jsonl.zstd"), idOf(MAIN)].sort());
  // A newer generation beside generation 4: the same session, as retained, never marked gone.
  writeSession(env.sessions, MAIN, [[events(T0).user("A newer format this reader does not know.")]], { generation: 5 });
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    items(env.store, idOf(MAIN)).map((item) => item.text),
    ["Main question."],
  );
  assert.equal(env.store.readSession({ session: idOf(MAIN) }).sourceGone, undefined);
  // Both encodings in one directory, plain lines alone, the SQLite provider's directory, a stray file: none is listed.
  const mixed: Header = { id: "made-up-mixed", createdAt: T0, cwd: CWD };
  writeSession(env.sessions, mixed, [[events(T0).user("Mixed.")]]);
  writeSession(env.sessions, mixed, [[events(T0).user("Mixed.")]], { generation: 4, raw: true });
  writeSession(env.sessions, { id: "made-up-raw", createdAt: T0 }, [[events(T0).user("Plain lines.")]], { raw: true });
  mkdirSync(join(env.sessions, ".segments"), { recursive: true });
  writeFileSync(join(env.sessions, ".segments", "sessions.sqlite"), "");
  writeFileSync(join(env.sessions, "stray.jsonl.zstd"), frame("{}\n"));
  env.store.syncSessions(env.roots);
  assert.deepEqual(listed(env), [idOf(born, "session.v3.jsonl.zstd"), idOf(MAIN)].sort());
});

/** The ids of the dsh sessions listed. */
function listed(env: Env): string[] {
  const answer = env.store.searchSessions({ harness: "dsh" as never, limit: 100 });
  return answer.mode === "sessions" ? answer.sessions.map((s) => s.session).sort() : [];
}

test("a dsh session that grew is resumed and equals a full parse", (t) => {
  const env = setup(t);
  const batches = mainBatches();
  const path = writeSession(env.sessions, MAIN, batches.slice(0, 2));
  env.store.syncSessions(env.roots);
  appendBatch(path, batches[2] ?? []);
  env.store.syncSessions(env.roots);
  const resumed = items(env.store, idOf(MAIN));
  const fresh = setup(t);
  writeSession(fresh.sessions, MAIN, batches);
  fresh.store.syncSessions(fresh.roots);
  assert.deepEqual(resumed, items(fresh.store, idOf(MAIN)));
  assert.deepEqual(resumed.slice(-2), [
    { who: "assistant", text: "Row 7 is fine; prune in late winter." },
    { who: "tool", text: "read path: rows.txt" },
  ]);
});

test("a read with results shows each dsh result under its call, taken from the source", (t) => {
  const env = setup(t);
  writeSession(env.sessions, MAIN, mainBatches());
  env.store.syncSessions(env.roots);
  const read = items(env.store, idOf(MAIN), true);
  // The second of the two reads of rows.txt, the one that found it.
  const after = (text: string) => read[read.findLastIndex((item) => item.text === text) + 1];
  assert.deepEqual(after("read path: rows.txt"), { who: "result", text: "12 apple rows" });
  // A failed result is kept as an entry of its own and shown once, there, with its whole text.
  assert.equal(read.filter((item) => item.text === "ls: rows: No such file").length, 1);
});

test("unreadSessions counts what the dsh reader lists and does not read, and nothing for a root it reads whole", (t) => {
  const env = setup(t);
  const header = (id: string): Header => ({ id, createdAt: T0, cwd: CWD });
  writeSession(env.sessions, header("read-whole"), [[events(T0).user("Read.")]]);
  assert.deepEqual(unreadSessions("dsh" as never, env.sessions), []);
  writeSession(env.sessions, header("beside-newer"), [[events(T0).user("Read up to 4.")]]);
  writeSession(env.sessions, header("beside-newer"), [[events(T0).user("Newer.")]], { generation: 5 });
  writeSession(env.sessions, header("newer-only"), [[events(T0).user("Newer only.")]], { generation: 6 });
  writeSession(env.sessions, header("older-one"), [[events(T0).user("Older.")]], { generation: 2 });
  writeSession(env.sessions, header("older-two"), [[events(T0).user("Older.")]], { generation: 0 });
  writeSession(env.sessions, header("mixed"), [[events(T0).user("Mixed.")]]);
  writeSession(env.sessions, header("mixed"), [[events(T0).user("Mixed.")]], { raw: true });
  assert.deepEqual(unreadSessions("dsh" as never, env.sessions), [
    "2 session directories in an older format only, read once dsh converts them",
    "1 session directory in a newer format only, not read yet",
    "1 session directory with a newer format beside generation 4, read up to generation 4",
    "1 session directory with both encodings",
  ]);
  assert.deepEqual(unreadSessions("claude", env.root), [], "a line row reads every file it lists");
});

test("followSessionFile counts a dsh session's entries, after an append too", (t) => {
  const env = setup(t);
  const e = events(T0);
  const path = writeSession(env.sessions, MAIN, [[e.user("One."), e.assistant("Two.")]]);
  const followed = followSessionFile("dsh" as never, env.roots["dsh" as keyof SessionRoots], idOf(MAIN), () => T0);
  assert.ok(followed !== null);
  assert.equal(followed.entries(), 2);
  appendBatch(path, [e.user("Three.")]);
  assert.equal(followed.entries(), 3);
  assert.equal(followed.version()?.size, statSync(path).size);
});

test("a sync creates and changes no file under the dsh root", (t) => {
  const env = setup(t);
  writeSession(env.sessions, MAIN, mainBatches());
  writeFileSync(join(sessionDir(env.sessions, MAIN), "session.lock"), "");
  const snapshot = (): string[] =>
    readdirSync(env.sessions, { recursive: true, encoding: "utf8" })
      .map((name) => {
        const stats = statSync(join(env.sessions, name));
        return `${name} ${stats.isDirectory() ? "dir" : stats.size} ${stats.mtimeMs}`;
      })
      .sort();
  const before = snapshot();
  env.store.syncSessions(env.roots);
  items(env.store, idOf(MAIN), true);
  assert.deepEqual(snapshot(), before);
});
