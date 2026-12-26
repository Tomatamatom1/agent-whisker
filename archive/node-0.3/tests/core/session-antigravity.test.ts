import assert from "node:assert/strict";
import { mkdirSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  openStore,
  type SessionItem,
  type SessionRoots,
  type SessionSearchQuery,
  type SessionSearchResult,
  type Store,
} from "../../packages/core/src/index.ts";
import { sessionIdOf } from "../../packages/core/src/session-files.ts";
import {
  addSteps,
  appendSteps,
  assistantStep,
  encode,
  injectedStep,
  otherStep,
  type Proto,
  rawStep,
  reducedUserStep,
  repeatStep,
  type Step,
  toolStep,
  userStep,
  writeConversation,
  writeSummaries,
} from "./antigravity-fixtures.ts";
import { newStore, startChild, tempDir } from "./store-helpers.ts";

const MAIN = "a1000000-0000-4000-8000-000000000001";
const CHILD = "a1000000-0000-4000-8000-000000000002";
const EMPTY = "a1000000-0000-4000-8000-000000000003";
const ODD = "a1000000-0000-4000-8000-000000000004";
const INSTALL = "antigravity-cli";
const T0 = Date.UTC(2026, 3, 1, 9);

/** The time of the step at minute m of the made-up conversations. */
const at = (minute: number): number => T0 + minute * 60_000;

type Env = { root: string; roots: SessionRoots; install: string; clock: { now: number }; home: string; store: Store };

/** A new store and empty source roots; Antigravity's root is <root>/gemini, holding one install. */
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
  const install = join(root, "gemini", INSTALL);
  const home = newStore(root);
  // A day after any file here was written, so no tail is held back unless a test moves the clock.
  const clock = { now: Date.now() + 24 * 60 * 60 * 1000 };
  const env = {
    root,
    roots,
    install,
    clock,
    home,
    store: openStore({ home, now: () => clock.now, yieldCheck: false }),
  };
  t.after(() => env.store.close());
  return env;
}

const conversation = (env: Env, id: string): string => join(env.install, "conversations", `${id}.db`);
const sessionOf = (id: string): string => sessionIdOf("antigravity", `${INSTALL}/conversations/${id}.db`);

/** Every item of a whole read of session (with results when asked), as who, at and text, and its marks. */
function items(
  store: Store,
  session: string,
  results = false,
): { who: string; at: number | null; text: string; error?: true; reduced?: true }[] {
  return store.readSession({ session, whole: true, results }).items.map((item: SessionItem) => ({
    who: item.role,
    at: item.at,
    text: item.text,
    ...(item.error ? { error: true } : {}),
    ...(item.reduced ? { reduced: true } : {}),
  }));
}

/**
 * The file URI Antigravity records for the folder at path on this platform (with the current drive on Windows, whose
 * file URIs always have one); the reader gives back fileURLToPath of it.
 */
function workspace(path: string): string {
  return pathToFileURL(path).href;
}

/** Names (with `/` between their parts), sizes and modification times of every file under dir, sorted. */
function snapshot(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => {
      const stats = statSync(join(dir, name));
      return `${name.replaceAll(sep, "/")} ${stats.isDirectory() ? "dir" : stats.size} ${stats.mtimeMs}`;
    })
    .sort();
}

/** The main conversation: one step of each kind the reader maps or skips. */
function mainSteps(): Step[] {
  const truncated = userStep(at(8), "cut short");
  return [
    userStep(at(0), "Where is the ferret config kept?"),
    assistantStep(at(1), {
      reply: "Let me look for the ferret config.",
      reasoning: "the reasoning is not kept",
      calls: [{ id: "c1", name: "view_file", args: '{"path": "/synthetic/ferret.toml"}' }],
    }),
    toolStep(at(2), 8, { id: "c1", name: "view_file", args: '{"path": "/synthetic/ferret.toml"}' }, "ferret = 1"),
    toolStep(at(3), 132, { id: "c2", name: "run_command", args: '{"cmd": "ls"}' }, "ferret.toml"),
    toolStep(at(4), 132, { id: "c3", name: "run_command", args: '{"cmd": "false"}' }, undefined, {
      error: { short: "exit status 1", long: "the command failed\nwith a second line" },
    }),
    repeatStep(at(5), "Where is the ferret config kept?"),
    otherStep(at(6), 98, "not mapped"),
    { ...userStep(at(7), "another step format"), format: 1 },
    { ...truncated, payload: truncated.payload?.subarray(0, truncated.payload.length - 3) ?? null },
    userStep(at(9), "And the badger config?", "19.2"),
    toolStep(at(10), 7, { id: "c4", name: "grep_search", args: '{"q": "badger"}' }, "badger.toml:1"),
    toolStep(at(11), 9, { id: "c5", name: "list_dir", args: '{"dir": "/synthetic"}' }, "badger.toml"),
    toolStep(at(12), 21, { id: "c6", name: "run_command", args: '{"cmd": "cat badger.toml"}' }, "badger = 2"),
    toolStep(at(13), 5, { id: "c7", name: "write_to_file", args: '{"path": "/synthetic/out"}' }, "written"),
    toolStep(at(14), 17, { id: "c8", name: "view_file", args: '{"path": "/synthetic/x"}' }, "kept nowhere"),
    toolStep(at(15), 28, { id: "c9", name: "command_status", args: '{"id": "c6"}' }),
    toolStep(at(16), 33, { id: "c10", name: "search_web", args: '{"query": "badger"}' }, "Badger facts: three sources"),
    toolStep(at(17), 127, { id: "c11", name: "invoke_subagent", args: '{"task": "badgers"}' }),
    toolStep(at(18), 132, { id: "c12", name: "search_web", args: '{"query": "badger care"}' }, "Badgers: two sources"),
    assistantStep(at(19), { reply: "The badger config is badger.toml." }),
    injectedStep(at(20), "a_kind_nobody_has_seen", "meaning unknown"),
  ];
}

/** The main conversation, its child, a conversation without steps and a database of another layout, with summaries. */
function writeInstall(env: Env): void {
  writeConversation(conversation(env, MAIN), mainSteps());
  writeConversation(conversation(env, CHILD), [
    userStep(at(30), "Find every badger file."),
    assistantStep(at(31), { reply: "Two badger files." }),
  ]);
  writeConversation(conversation(env, EMPTY), []);
  {
    using db = new DatabaseSync(conversation(env, ODD));
    db.exec("CREATE TABLE other(x)");
  }
  writeSummaries(env.install, [
    { id: MAIN, title: "Ferret and badger configs", workspace: workspace("/synthetic/zoo") },
    { id: CHILD, workspace: workspace("/synthetic/zoo"), parent: MAIN, agent: "researcher" },
    { id: EMPTY },
  ]);
}

test("antigravity steps become entries as mapped, and the rest is counted as unknown or bad", (t) => {
  const env = setup(t);
  writeInstall(env);
  const result = env.store.syncSessions(env.roots);
  assert.deepEqual(result.missing, []);
  const call = (at: number, text: string) => ({ who: "tool", at, text });
  // A failure's output (from error_details) and a web lookup's are kept as entries of their own (origin result-error
  // and result); no other output is.
  assert.deepEqual(items(env.store, sessionOf(MAIN)), [
    { who: "user", at: 0, text: "Where is the ferret config kept?" },
    { who: "assistant", at: 1, text: "Let me look for the ferret config." },
    call(2, "view_file path: /synthetic/ferret.toml"),
    call(3, "run_command cmd: ls"),
    call(4, "run_command cmd: false"),
    { who: "result", at: 5, text: "exit status 1\nthe command failed\nwith a second line", error: true },
    { who: "user", at: 6, text: "And the badger config?" },
    call(7, "grep_search q: badger"),
    call(8, "list_dir dir: /synthetic"),
    call(9, "run_command cmd: cat badger.toml"),
    call(10, "write_to_file path: /synthetic/out"),
    call(11, "view_file path: /synthetic/x"),
    call(12, "command_status id: c6"),
    call(13, "search_web query: badger"),
    { who: "result", at: 14, text: "Badger facts: three sources" },
    call(15, "invoke_subagent task: badgers"),
    call(16, "search_web query: badger care"),
    { who: "result", at: 17, text: "Badgers: two sources" },
    { who: "assistant", at: 18, text: "The badger config is badger.toml." },
  ]);
  const read = env.store.readSession({ session: MAIN });
  assert.equal(read.harness, "antigravity");
  assert.equal(read.title, "Ferret and badger configs");
  assert.equal(read.cwd, fileURLToPath(workspace("/synthetic/zoo")));
  assert.equal(read.subagent, false);
  const status = env.store.sessionStatus();
  assert.ok(status.present);
  const row = status.harnesses.find((harness) => harness.harness === "antigravity");
  assert.equal(row?.files, 4);
  assert.equal(row?.sessions, 2);
  assert.equal(row?.subagents, 1);
  assert.deepEqual(row?.skipped, { unknown: 3, bad: 1, huge: 0 });
  // Each step's time from its header.
  assert.equal(env.store.readSession({ session: MAIN, at: 18, before: 0, after: 0 }).items[0]?.timeMs, at(19));
});

test("a read with results shows each antigravity output under its call, and a failure from error_details", (t) => {
  const env = setup(t);
  writeInstall(env);
  env.store.syncSessions(env.roots);
  const shown = items(env.store, sessionOf(MAIN), true).filter((item) => item.who === "result");
  // A kept result is shown at its own position, whole from the source.
  assert.deepEqual(shown, [
    { who: "result", at: null, text: "ferret = 1" },
    { who: "result", at: null, text: "ferret.toml" },
    { who: "result", at: 5, text: "exit status 1\nthe command failed\nwith a second line", error: true },
    { who: "result", at: null, text: "1 match: badger.toml:1\nbadger.toml:1" },
    { who: "result", at: null, text: "badger.toml" },
    { who: "result", at: null, text: "badger = 2" },
    { who: "result", at: null, text: "written" },
    { who: "result", at: 14, text: "Badger facts: three sources" },
    { who: "result", at: 17, text: "Badgers: two sources" },
  ]);
  // Each result directly under its call.
  const whole = items(env.store, sessionOf(MAIN), true);
  const after = (at: number) => whole[whole.findIndex((item) => item.at === at) + 1];
  assert.equal(after(2)?.text, "ferret = 1");
  assert.equal(after(4)?.text, "exit status 1\nthe command failed\nwith a second line");
});

/** The skipped counts of the Antigravity row after a sync. */
function skipped(env: Env) {
  const status = env.store.sessionStatus();
  return status.present ? status.harnesses.find((harness) => harness.harness === "antigravity")?.skipped : undefined;
}

test("a call is kept when its type's output path holds no text, other paths keep theirs, and a listing shows its entries' names", (t) => {
  const env = setup(t);
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "What is in the otter den?"),
    // Two entries whose bytes are invalid UTF-8 and one that decodes as text with control characters.
    toolStep(
      at(1),
      9,
      { id: "d1", name: "list_dir", args: '{"dir": "/synthetic/den"}' },
      "burrow.txt\nnest.txt\ntunnels/",
    ),
    // A number where the output's text is (a wrong wire type), and a number where a message is on the way.
    rawStep(at(2), 8, [[14, [[4, 7]]]], { id: "v1", name: "view_file", args: '{"path": "/synthetic/den/nest.txt"}' }),
    rawStep(at(3), 132, [[140, 5]], { id: "r1", name: "run_command", args: '{"cmd": "ls tunnels"}' }),
    // Type 7's first path holds text and its second a number where a message is on the way.
    rawStep(
      at(4),
      7,
      [
        [
          13,
          [
            [3, "2 matches in the den"],
            [4, 9],
          ],
        ],
      ],
      {
        id: "g1",
        name: "grep_search",
        args: '{"q": "otter"}',
      },
    ),
    assistantStep(at(5), { reply: "Two files and a tunnel." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(skipped(env), { unknown: 0, bad: 0, huge: 0 });
  assert.deepEqual(
    items(env.store, sessionOf(MAIN), true).map((item) => item.text),
    [
      "What is in the otter den?",
      "list_dir dir: /synthetic/den",
      "burrow.txt\nnest.txt\ntunnels/",
      "view_file path: /synthetic/den/nest.txt",
      "run_command cmd: ls tunnels",
      "grep_search q: otter",
      "2 matches in the den",
      "Two files and a tunnel.",
    ],
  );
});

test("a failed step without error_details keeps its error mark and shows the output it has", (t) => {
  const env = setup(t);
  const empty = toolStep(at(2), 132, { id: "r2", name: "run_command", args: '{"cmd": "otter --feed"}' }, "no fish", {
    status: 7,
  });
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "Feed the otter."),
    toolStep(at(1), 132, { id: "r1", name: "run_command", args: '{"cmd": "otter"}' }, "otter: not found", {
      status: 7,
    }),
    // error_details present but empty.
    { ...empty, error: new Uint8Array() },
    assistantStep(at(3), { reply: "The otter command failed." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(items(env.store, sessionOf(MAIN)), [
    { who: "user", at: 0, text: "Feed the otter." },
    { who: "tool", at: 1, text: "run_command cmd: otter" },
    { who: "result", at: 2, text: "otter: not found", error: true },
    { who: "tool", at: 3, text: "run_command cmd: otter --feed" },
    { who: "result", at: 4, text: "no fish", error: true },
    { who: "assistant", at: 5, text: "The otter command failed." },
  ]);
  assert.deepEqual(
    items(env.store, sessionOf(MAIN), true).filter((item) => item.who === "result"),
    [
      { who: "result", at: 2, text: "otter: not found", error: true },
      { who: "result", at: 4, text: "no fish", error: true },
    ],
  );
});

test("a step whose time no date holds keeps its step at the time before it, and the next conversation syncs", (t) => {
  const env = setup(t);
  // Seconds near 2^63 (milliseconds beyond any integer SQLite stores), and nanoseconds past a second.
  const nanos = encode([
    [1, 7],
    [4, 1],
    [
      5,
      [
        [
          1,
          [
            [1, Math.floor(at(2) / 1000)],
            [2, 5_000_000_000],
          ],
        ],
      ],
    ],
    [20, [[1, "It left at dawn, I think."]]],
  ]);
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "When did the heron leave?"),
    userStep(2 ** 63 * 1000, "Before the rain?"),
    { type: 15, status: 3, payload: nanos },
    assistantStep(at(3), { reply: "Before the rain." }),
  ]);
  writeConversation(conversation(env, CHILD), [
    userStep(at(30), "Where did the heron go?"),
    assistantStep(at(31), { reply: "To the lake." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }, { id: CHILD }]);
  const result = env.store.syncSessions(env.roots);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(
    env.store.readSession({ session: sessionOf(MAIN), whole: true }).items.map((item) => [item.text, item.timeMs]),
    [
      ["When did the heron leave?", at(0)],
      ["Before the rain?", at(0)],
      ["It left at dawn, I think.", at(0)],
      ["Before the rain.", at(3)],
    ],
  );
  assert.deepEqual(
    items(env.store, sessionOf(CHILD)).map((item) => item.text),
    ["Where did the heron go?", "To the lake."],
  );
});

test("a step over 32 MiB is counted huge and skipped, and the rest of its conversation is kept", (t) => {
  const env = setup(t);
  const path = conversation(env, MAIN);
  writeConversation(path, [
    userStep(at(0), "Paste the heron log."),
    assistantStep(at(1), { reply: "The log is too long to read." }),
  ]);
  {
    // A payload one byte over the limit, made by SQLite itself so that the test holds none of it.
    using db = new DatabaseSync(path);
    db.prepare(
      "INSERT INTO steps(idx, step_type, status, step_payload, step_format) VALUES (2, 14, 3, zeroblob(?), 0)",
    ).run(32 * 1024 * 1024 + 1);
    appendSteps(db, [assistantStep(at(3), { reply: "Shall I summarise it instead?" })], 3);
  }
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(skipped(env), { unknown: 0, bad: 0, huge: 1 });
  assert.deepEqual(
    items(env.store, sessionOf(MAIN)).map((item) => item.text),
    ["Paste the heron log.", "The log is too long to read.", "Shall I summarise it instead?"],
  );
});

test("a step the reader cannot read through costs that step only", (t) => {
  const env = setup(t);
  // A listing with more entries than a call's arguments can spread.
  const entries = Array.from({ length: 300_000 }, (_, i): [number, Proto] => [3, [[1, `f${i % 10}`]]]);
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "List the heronry."),
    rawStep(at(1), 9, [[15, entries]], { id: "d1", name: "list_dir", args: '{"dir": "/synthetic/heronry"}' }),
    assistantStep(at(2), { reply: "It holds many nests." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  const result = env.store.syncSessions(env.roots);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(
    items(env.store, sessionOf(MAIN))
      .filter((item) => item.who !== "tool")
      .map((item) => item.text),
    ["List the heronry.", "It holds many nests."],
  );
});

test("a tool step without a call is unknown, and a call without a tool name is bad", (t) => {
  const env = setup(t);
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "Check the otter."),
    rawStep(at(1), 7, [[13, [[3, "1 match"]]]]),
    rawStep(at(2), 8, [[14, [[4, "never shown"]]]], { id: "v2", args: '{"path": "/synthetic/otter"}' }),
    assistantStep(at(3), { reply: "The otter is fine." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(skipped(env), { unknown: 1, bad: 1, huge: 0 });
  assert.deepEqual(
    items(env.store, sessionOf(MAIN), true).map((item) => item.text),
    ["Check the otter.", "The otter is fine."],
  );
});

test("an antigravity child names its parent from the summary database and is found by its own id", (t) => {
  const env = setup(t);
  writeInstall(env);
  env.store.syncSessions(env.roots);
  const child = env.store.readSession({ session: CHILD });
  assert.equal(child.session, sessionOf(CHILD));
  assert.equal(child.subagent, true);
  assert.equal(child.parent, sessionOf(MAIN));
  const listed = env.store.searchSessions({ parent: MAIN });
  assert.equal(listed.mode, "sessions");
  assert.deepEqual(listed.mode === "sessions" ? listed.sessions.map((session) => session.session) : [], [
    sessionOf(CHILD),
  ]);
  const hits = env.store.searchSessions({ queries: ["badger"], harness: "antigravity" });
  assert.equal(hits.mode, "hits");
});

test("title, working directory and parent are updated in place when only the summary database changed", (t) => {
  const env = setup(t);
  writeInstall(env);
  env.store.syncSessions(env.roots);
  const keyOf = () => {
    using db = new DatabaseSync(join(env.home, "truth", "sessions.db"), { readOnly: true });
    return db.prepare("SELECT session_key FROM sessions WHERE id = ?").get(sessionOf(MAIN))?.session_key;
  };
  const key = keyOf();
  const entries = items(env.store, sessionOf(MAIN));
  writeSummaries(env.install, [
    { id: MAIN, title: "Renamed by the user", workspace: workspace("/synthetic/moved") },
    { id: CHILD, workspace: workspace("/synthetic/zoo"), parent: MAIN, agent: "researcher" },
    { id: EMPTY },
  ]);
  const second = env.store.syncSessions(env.roots);
  assert.equal(second.parsed, 0);
  const read = env.store.readSession({ session: MAIN });
  assert.equal(read.title, "Renamed by the user");
  assert.equal(read.cwd, fileURLToPath(workspace("/synthetic/moved")));
  assert.equal(keyOf(), key);
  assert.deepEqual(items(env.store, sessionOf(MAIN)), entries);
});

test("an unfinished last step is held back while the database keeps changing, then taken as it is", (t) => {
  const env = setup(t);
  const path = conversation(env, MAIN);
  writeConversation(path, [
    userStep(at(0), "Run the long badger job."),
    toolStep(at(1), 132, { id: "c1", name: "run_command", args: '{"cmd": "badger-job"}' }, "running", { status: 2 }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  const changed = Date.now() - 60_000;
  utimesSync(path, changed / 1000, changed / 1000);
  env.clock.now = changed + 60_000;
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    items(env.store, sessionOf(MAIN)).map((item) => item.who),
    ["user"],
  );
  env.clock.now = changed + 60 * 60_000;
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    items(env.store, sessionOf(MAIN)).map((item) => item.text),
    ["Run the long badger job.", "run_command cmd: badger-job"],
  );
});

test("an antigravity conversation that grew is resumed and equals a full parse; a changed earlier step is parsed again", (t) => {
  const env = setup(t);
  writeInstall(env);
  env.store.syncSessions(env.roots);
  addSteps(conversation(env, MAIN), [
    userStep(at(40), "One more ferret question."),
    assistantStep(at(41), { reply: "One more answer." }),
  ]);
  env.store.syncSessions(env.roots);
  const resumed = items(env.store, sessionOf(MAIN));
  const fresh = setup(t);
  writeInstall(fresh);
  addSteps(conversation(fresh, MAIN), [
    userStep(at(40), "One more ferret question."),
    assistantStep(at(41), { reply: "One more answer." }),
  ]);
  fresh.store.syncSessions(fresh.roots);
  assert.deepEqual(resumed, items(fresh.store, sessionOf(MAIN)));
  assert.equal(resumed.at(-1)?.text, "One more answer.");
  {
    using db = new DatabaseSync(conversation(env, MAIN));
    db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 0").run(
      userStep(at(0), "A question asked again.").payload,
    );
  }
  env.store.syncSessions(env.roots);
  assert.equal(items(env.store, sessionOf(MAIN))[0]?.text, "A question asked again.");
});

/** A conversation whose first five steps the client will reduce, and those five steps as it leaves them reduced. */
function reducible(): { full: Step[]; reduced: Step[] } {
  const call = { id: "c1", name: "search_web", args: '{"query": "ferret check"}' };
  const view = { id: "c2", name: "view_file", args: '{"path": "/synthetic/ferret.toml"}' };
  return {
    full: [
      userStep(at(0), "Check the ferret."),
      assistantStep(at(1), { reply: "Checking it.", reasoning: "think", calls: [call] }),
      toolStep(at(2), 132, call, "ferret ok, said two sources"),
      userStep(at(3), "Now view its config."),
      toolStep(at(4), 8, view, "ferret = 1"),
      assistantStep(at(5), { reply: "Its config sets ferret to 1." }),
    ],
    reduced: [
      reducedUserStep(at(0), "Check the ferret."),
      assistantStep(at(1), { reply: "Checking it.", reasoning: "think", calls: [call] }, 5),
      toolStep(at(2), 132, call, "ferret ok, said two sources", { status: 5 }),
      reducedUserStep(at(3), "Now view its config."),
      toolStep(at(4), 8, view, "ferret = 1", { status: 5 }),
    ],
  };
}

/** Replace the first steps of the conversation at path with reduced ones and add two steps after the last. */
function reduceAndGrow(path: string, reduced: readonly Step[]): void {
  {
    using db = new DatabaseSync(path);
    const update = db.prepare("UPDATE steps SET status = ?, step_payload = ? WHERE idx = ?");
    reduced.forEach((step, idx) => {
      update.run(step.status, step.payload, idx);
    });
  }
  addSteps(path, [userStep(at(6), "Is the badger fine too?"), assistantStep(at(7), { reply: "The badger is fine." })]);
}

test("a step the client reduced never replaces what is retained at its position", (t) => {
  const env = setup(t);
  const path = conversation(env, MAIN);
  const { full, reduced } = reducible();
  writeConversation(path, full);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  const before = items(env.store, sessionOf(MAIN));
  reduceAndGrow(path, reduced);
  const second = env.store.syncSessions(env.roots);
  assert.equal(second.parsed, 1);
  const after = items(env.store, sessionOf(MAIN));
  assert.deepEqual(after.slice(0, before.length), before);
  assert.deepEqual(
    after.slice(before.length).map((item) => item.text),
    ["Is the badger fine too?", "The badger is fine."],
  );
  assert.equal(env.store.syncSessions(env.roots).parsed, 0);
  // The web lookup's kept result stays at its position, and a read with results, which finds no output in the reduced
  // step, shows the kept excerpt; the view_file output, never kept, is gone from the source.
  assert.deepEqual(
    before.filter((item) => item.who === "result"),
    [{ who: "result", at: 3, text: "ferret ok, said two sources" }],
  );
  // Read with results, the reduced calls keep their retained arguments, their outputs are gone from the source, and
  // what the source no longer has of a call says so.
  assert.deepEqual(items(env.store, sessionOf(MAIN), true), [
    { who: "user", at: 0, text: "Check the ferret." },
    { who: "assistant", at: 1, text: "Checking it." },
    { who: "tool", at: 2, text: "search_web query: ferret check", reduced: true },
    { who: "result", at: 3, text: "ferret ok, said two sources", reduced: true },
    { who: "user", at: 4, text: "Now view its config." },
    { who: "tool", at: 5, text: "view_file path: /synthetic/ferret.toml", reduced: true },
    { who: "assistant", at: 6, text: "Its config sets ferret to 1." },
    { who: "user", at: 7, text: "Is the badger fine too?" },
    { who: "assistant", at: 8, text: "The badger is fine." },
  ]);

  // A parse at a lower stored revision, as a raised rev leaves the rows, keeps them too.
  {
    using db = new DatabaseSync(join(env.home, "truth", "sessions.db"));
    db.prepare("UPDATE files SET parser_rev = 's0' WHERE harness = 'antigravity'").run();
  }
  assert.equal(env.store.syncSessions(env.roots).parsed, 1);
  assert.deepEqual(items(env.store, sessionOf(MAIN)), after);

  // A store that first sees the reduced conversation has the tool's name alone.
  const fresh = setup(t);
  writeConversation(conversation(fresh, MAIN), full);
  reduceAndGrow(conversation(fresh, MAIN), reduced);
  writeSummaries(fresh.install, [{ id: MAIN }]);
  fresh.store.syncSessions(fresh.roots);
  assert.deepEqual(
    items(fresh.store, sessionOf(MAIN)).map((item) => item.text),
    [
      "Check the ferret.",
      "Checking it.",
      "search_web",
      "Now view its config.",
      "view_file",
      "Its config sets ferret to 1.",
      "Is the badger fine too?",
      "The badger is fine.",
    ],
  );
  assert.deepEqual(
    items(fresh.store, sessionOf(MAIN), true).filter((item) => item.who === "tool"),
    [
      { who: "tool", at: 2, text: "search_web", reduced: true },
      { who: "tool", at: 4, text: "view_file", reduced: true },
    ],
  );
});

test("a reduced step that is another record than the one retained at its position replaces it", (t) => {
  const env = setup(t);
  const path = conversation(env, MAIN);
  const { full, reduced } = reducible();
  writeConversation(path, full);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  // At 3 another user text and at 4 a call to another tool, both reduced; the steps before them are the same records.
  const other = [
    ...reduced.slice(0, 3),
    reducedUserStep(at(3), "Now check the badger."),
    toolStep(at(4), 8, { id: "c9", name: "find_by_name", args: '{"name": "badger"}' }, "badger.toml", { status: 5 }),
  ];
  reduceAndGrow(path, other);
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    items(env.store, sessionOf(MAIN)).map((item) => item.text),
    [
      "Check the ferret.",
      "Checking it.",
      "search_web query: ferret check",
      "ferret ok, said two sources",
      "Now check the badger.",
      "find_by_name",
      "Its config sets ferret to 1.",
      "Is the badger fine too?",
      "The badger is fine.",
    ],
  );
});

test("when the summary database no longer titles a conversation, a resumed parse names it as a full parse does", (t) => {
  const steps = [userStep(at(0), "Where do the cranes nest?"), assistantStep(at(1), { reply: "In the reeds." })];
  const more = [userStep(at(2), "And the herons?")];
  const env = setup(t);
  const path = conversation(env, MAIN);
  writeConversation(path, steps);
  writeSummaries(env.install, [{ id: MAIN, title: "Crane nests" }]);
  env.store.syncSessions(env.roots);
  assert.equal(env.store.readSession({ session: MAIN }).title, "Crane nests");
  writeSummaries(env.install, [{ id: MAIN }]);
  addSteps(path, more);
  env.store.syncSessions(env.roots);
  const fresh = setup(t);
  writeConversation(conversation(fresh, MAIN), [...steps, ...more]);
  writeSummaries(fresh.install, [{ id: MAIN }]);
  fresh.store.syncSessions(fresh.roots);
  const title = fresh.store.readSession({ session: MAIN }).title;
  assert.notEqual(title, "Crane nests");
  assert.equal(env.store.readSession({ session: MAIN }).title, title);
});

test("a sync creates and changes no file beside antigravity databases without a writer", (t) => {
  const env = setup(t);
  writeInstall(env);
  // A plain read-only open, as another program may have made, leaves an empty -wal and a -shm beside one database.
  {
    using db = new DatabaseSync(conversation(env, CHILD), { readOnly: true });
    db.prepare("SELECT count(*) AS n FROM steps").get();
  }
  const before = snapshot(env.install);
  assert.ok(before.some((line) => line.startsWith(`conversations/${CHILD}.db-wal 0 `)));
  env.store.syncSessions(env.roots);
  env.store.readSession({ session: MAIN, whole: true, results: true });
  assert.deepEqual(snapshot(env.install), before);
  assert.equal(items(env.store, sessionOf(CHILD)).length, 2);
});

test("a sync creates and changes no file beside a database another process holds open and writes", async (t) => {
  const env = setup(t);
  writeInstall(env);
  const writer = startChild(
    t,
    "antigravity-writer.ts",
    [conversation(env, CHILD), "15000", "A badger question written live."],
    {
      lifetimeMs: 20_000,
    },
  );
  await writer.waitForLine((line) => line === "wrote", 10_000);
  const before = snapshot(env.install);
  assert.ok(before.some((line) => line.startsWith(`conversations/${CHILD}.db-shm `)));
  assert.ok(!before.some((line) => line.startsWith(`conversations/${CHILD}.db-wal 0 `)));
  env.store.syncSessions(env.roots);
  assert.deepEqual(snapshot(env.install), before);
  assert.equal(items(env.store, sessionOf(CHILD)).at(-1)?.text, "A badger question written live.");
  writer.proc.kill("SIGKILL");
  await writer.exited;
});

test("a conversation that stays busy for days is not marked gone and loses nothing", async (t) => {
  const env = setup(t);
  writeInstall(env);
  env.store.syncSessions(env.roots);
  const kept = items(env.store, sessionOf(CHILD));
  // A writer killed while it held the database leaves the -wal with data; without the -shm it cannot be read.
  const writer = startChild(t, "antigravity-writer.ts", [conversation(env, CHILD), "15000", "Never read."], {
    lifetimeMs: 20_000,
  });
  await writer.waitForLine((line) => line === "wrote", 10_000);
  writer.proc.kill("SIGKILL");
  await writer.exited;
  rmSync(`${conversation(env, CHILD)}-shm`);
  const before = snapshot(env.install);
  for (let day = 1; day <= 3; day++) {
    env.clock.now += 24 * 60 * 60 * 1000;
    env.store.syncSessions(env.roots);
    const read = env.store.readSession({ session: CHILD, whole: true });
    assert.equal(read.sourceGone, undefined);
    assert.deepEqual(items(env.store, sessionOf(CHILD)), kept);
  }
  assert.deepEqual(snapshot(env.install), before);
});

// A conversation its client holds open cannot be read while its -wal holds data and no -shm is beside it: a read with
// results then says the database is busy and that a later call may succeed, both when its version is the one kept and
// when it changed since and could not be collected again.
test("a read with results of a busy conversation says so, not that its source is missing or changed", {
  skip:
    process.platform === "win32" &&
    "Windows does not delete the -shm file of a connection that is open, so a conversation its client holds cannot lose it there",
}, (t) => {
  const env = setup(t);
  writeInstall(env);
  env.store.syncSessions(env.roots);
  const path = conversation(env, CHILD);
  const writer = new DatabaseSync(path);
  try {
    appendSteps(writer, [userStep(at(32), "A question written while the client holds it.")], 2);
    env.store.syncSessions(env.roots);
    assert.equal(items(env.store, sessionOf(CHILD)).at(-1)?.text, "A question written while the client holds it.");
    rmSync(`${path}-shm`);
    const reason = () => env.store.readSession({ session: sessionOf(CHILD), results: true }).resultsUnavailable ?? "";
    assert.match(reason(), /busy.*a later call may succeed/, "the version kept");
    assert.doesNotMatch(reason(), /missing|does not match/);
    appendSteps(writer, [userStep(at(33), "Another question.")], 3);
    assert.match(reason(), /busy.*a later call may succeed/, "a version not collected yet");
    assert.doesNotMatch(reason(), /missing|does not match/);
    assert.equal(env.store.readSession({ session: sessionOf(CHILD) }).sourceGone, undefined);
  } finally {
    writer.close();
  }
});

// Reading what was cut at retention from the source meets a step the client reduced since. The client keeps a reduced
// user step's text (at 19.3.1), so sync keeps the entry retained there and a read takes the question whole from the
// reduced step. A reduced step that gives another, shorter text is another step to sync, which keeps that text instead;
// no read then gives a text other than the one retained, or a text cut when it was kept as whole.
test("a message cut when it was kept is read from a step reduced since only while the step holds it whole", (t) => {
  const env = setup(t);
  const path = conversation(env, MAIN);
  const long = `${"A long pasted ferret log line. ".repeat(1400)}ferretendword`;
  writeConversation(path, [
    userStep(at(0), long),
    userStep(at(1), long),
    assistantStep(at(2), { reply: "The ferret is fine." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  const session = sessionOf(MAIN);
  const retained = () => {
    using db = new DatabaseSync(join(env.home, "truth", "sessions.db"), { readOnly: true });
    return db
      .prepare(
        "SELECT e.text, e.cut FROM entries e JOIN sessions s USING(session_key) WHERE s.id = ? ORDER BY e.ordinal",
      )
      .all(session)
      .map((row) => [Buffer.byteLength(String(row.text)), row.cut]);
  };
  assert.ok(Buffer.byteLength(long) > 32 * 1024);
  assert.deepEqual(retained(), [
    [32 * 1024, 1],
    [32 * 1024, 1],
    [Buffer.byteLength("The ferret is fine."), 0],
  ]);
  {
    using db = new DatabaseSync(path);
    const update = db.prepare("UPDATE steps SET status = ?, step_payload = ? WHERE idx = ?");
    const reduce = (idx: number, step: Step) => update.run(step.status, step.payload, idx);
    reduce(0, reducedUserStep(at(0), long));
    reduce(1, reducedUserStep(at(1), "A long pasted ferret log line."));
  }
  env.store.syncSessions(env.roots);
  assert.deepEqual(retained(), [
    [32 * 1024, 1],
    [Buffer.byteLength("A long pasted ferret log line."), 0],
    [Buffer.byteLength("The ferret is fine."), 0],
  ]);
  for (const results of [false, true]) {
    const read = env.store.readSession({ session, whole: true, results });
    assert.deepEqual(
      read.items.map((item) => [item.at, item.role, item.text, item.cut]),
      [
        [0, "user", long, false],
        [1, "user", "A long pasted ferret log line.", false],
        [2, "assistant", "The ferret is fine.", false],
      ],
      `results ${results}`,
    );
  }
});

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

test("an Antigravity user step without 19 or assistant step without 20 is unknown; reasoning alone is not", (t) => {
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
