// What the Antigravity source keeps of a conversation beyond what the person and the assistant said, from revision 5 of its
// row: the client's injected task notifications and agent messages (type 101) as user entries of their origin, which is
// the only task prompt of a subagent started by another agent; the injected steps and markers that hold nothing as known
// and ignored, a kind nobody has seen as unknown; a run_command that reports a non-zero exit as a failed result, whose
// excerpt is kept; and a call's file or command written before the rest of its arguments, so that the cut of a long call
// keeps it. Made-up databases written at test time by antigravity-fixtures.ts.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openStore, type SessionRoots, type Store } from "../../packages/core/src/index.ts";
import { sessionIdOf } from "../../packages/core/src/session-files.ts";
import {
  addSteps,
  assistantStep,
  injectedStep,
  rawStep,
  type Step,
  toolStep,
  userStep,
  writeConversation,
  writeSummaries,
} from "./antigravity-fixtures.ts";
import { newStore, tempDir } from "./store-helpers.ts";

const MAIN = "a2000000-0000-4000-8000-000000000001";
const CHILD = "a2000000-0000-4000-8000-000000000002";
const INSTALL = "antigravity-cli";
const T0 = Date.UTC(2026, 3, 1, 9);
const at = (minute: number): number => T0 + minute * 60_000;

type Env = { root: string; roots: SessionRoots; install: string; home: string; store: Store };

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
  const home = newStore(root);
  // A day after any file here was written, so no unfinished tail is held back.
  const store = openStore({ home, now: () => Date.now() + 24 * 60 * 60 * 1000, yieldCheck: false });
  t.after(() => store.close());
  return { root, roots, install: join(root, "gemini", INSTALL), home, store };
}

const conversation = (env: Env, id: string): string => join(env.install, "conversations", `${id}.db`);
const sessionOf = (id: string): string => sessionIdOf("antigravity", `${INSTALL}/conversations/${id}.db`);

/** Every item of a whole read of session (with results when asked): role, origin, whether it is a failed result, text. */
function items(env: Env, session: string, results = false) {
  return env.store.readSession({ session, whole: true, results }).items.map((item) => ({
    role: item.role,
    origin: item.origin ?? null,
    error: item.error === true,
    text: item.text,
  }));
}

/** The skipped counts of the Antigravity row after a sync. */
function skipped(env: Env) {
  const status = env.store.sessionStatus();
  return status.present ? status.harnesses.find((harness) => harness.harness === "antigravity")?.skipped : undefined;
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

const NOTICE =
  "[Message] timestamp=2026-04-01T09:03:00Z sender=a2000000-0000-4000-8000-000000000001/task-1 priority=normal content=Task id 7 finished with exit code 1.\nCommand output:\nthe orchard gate is stuck";
const MESSAGE =
  "[Message] timestamp=2026-04-01T09:04:00Z sender=a2000000-0000-4000-8000-000000000001 priority=normal content=Count the apricot trees along the north wall.";

/** One of every injected step kind the client writes, between a person's question and the assistant's answer. */
function injected(): Step[] {
  return [
    userStep(at(0), "Why is the orchard gate stuck?"),
    injectedStep(
      at(1),
      "hook_json_PreInvocation",
      "The following system message was injected by a PreInvocation hook: cider",
    ),
    injectedStep(
      at(2),
      "hook_json_SessionStart",
      "The following system message was injected by a SessionStart hook: cider",
    ),
    injectedStep(at(3), "task_notification", NOTICE),
    injectedStep(at(4), "agent_message", MESSAGE),
    injectedStep(at(5), "work_efficiently_reminder", "Work efficiently: cider"),
    injectedStep(at(6), "idle_no_message", "Idle: cider"),
    injectedStep(at(7), null, "[Notice] All your subagents have finished: cider"),
    injectedStep(at(8), null, "", 5),
    injectedStep(at(9), "task_notification", "", 5),
    rawStep(at(10), 98, [[111, [[1, 1]]]]),
    rawStep(at(11), 99, [[112, [[1, 1]]]]),
    // The client's own error notice (17) and file view (8): steps of a tool type with no call.
    rawStep(at(12), 17, [[24, [[3, [[2, "RESOURCE_EXHAUSTED: cider"]]]]]]),
    rawStep(at(13), 8, [[14, [[4, "a file the client viewed: cider"]]]]),
    assistantStep(at(14), { reply: "The gate hinge is rusted." }),
  ];
}

test("injected task notifications and agent messages are user entries of their origin, and the rest holds nothing", (t) => {
  const env = setup(t);
  writeConversation(conversation(env, MAIN), injected());
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(items(env, sessionOf(MAIN)), [
    { role: "user", origin: null, error: false, text: "Why is the orchard gate stuck?" },
    { role: "user", origin: "task-notification", error: false, text: NOTICE },
    { role: "user", origin: "agent-message", error: false, text: MESSAGE },
    { role: "assistant", origin: null, error: false, text: "The gate hinge is rusted." },
  ]);
  assert.deepEqual(skipped(env), { unknown: 0, bad: 0, huge: 0 });
  // What a person typed is what role user returns; the injected messages are found as dialogue and by their words.
  assert.deepEqual(
    env.store.readSession({ session: sessionOf(MAIN), whole: true, role: "user" }).items.map((item) => item.text),
    ["Why is the orchard gate stuck?"],
  );
  const found = (query: string) => {
    const result = env.store.searchSessions({ queries: [query], limit: 20 });
    return result.mode === "hits" ? result.hits.map((hit) => [hit.role, hit.origin ?? null]) : result;
  };
  assert.deepEqual(found("stuck"), [
    ["user", null],
    ["user", "task-notification"],
  ]);
  assert.deepEqual(found("apricot"), [["user", "agent-message"]]);
  assert.deepEqual(found("cider"), [], "hook output, reminders, notices and markers are not kept");
});

test("a step nobody has seen is still unknown: an injected kind, a tool step without a call and another type", (t) => {
  const env = setup(t);
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "Check the gate."),
    injectedStep(at(1), "brand_new_kind", "text of a kind nobody has seen"),
    rawStep(at(2), 7, [[13, [[3, "1 match"]]]]),
    rawStep(at(3), 55, [[60, [[1, "a step type nobody has seen"]]]]),
    assistantStep(at(4), { reply: "The gate is fine." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(skipped(env), { unknown: 3, bad: 0, huge: 0 });
  assert.deepEqual(
    items(env, sessionOf(MAIN)).map((item) => item.text),
    ["Check the gate.", "The gate is fine."],
  );
});

test("a subagent whose only task prompt is an agent message has it as its user entry and its title", (t) => {
  const env = setup(t);
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "Count the orchard trees."),
    assistantStep(at(1), { reply: "Delegating." }),
  ]);
  writeConversation(conversation(env, CHILD), [
    injectedStep(at(2), "agent_message", MESSAGE),
    assistantStep(at(3), { reply: "Fourteen apricot trees." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }, { id: CHILD, parent: MAIN, agent: "counter" }]);
  env.store.syncSessions(env.roots);
  const child = env.store.readSession({ session: sessionOf(CHILD), whole: true });
  assert.equal(child.subagent, true);
  assert.deepEqual(
    child.items.map((item) => [item.role, item.origin ?? null]),
    [
      ["user", "agent-message"],
      ["assistant", null],
    ],
  );
  assert.match(child.title, /Count the apricot trees/u);
  assert.equal(
    onTruth(
      env,
      (db) =>
        db
          .prepare(
            "SELECT count(*) AS n FROM sessions s WHERE s.harness = 'antigravity' AND s.subagent = 1 AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.session_key = s.session_key AND e.role = 'user')",
          )
          .get()?.n,
    ),
    0,
    "no subagent session is left without a user entry",
  );
});

const header = (code: number) =>
  `Created At: 2026-04-01T09:00:00+00:00\nCompleted At: 2026-04-01T09:00:02+00:00\nCommand exited with code ${code}.\n\n`;

test("a run_command that reports a non-zero exit is a failed result and keeps its excerpt", (t) => {
  const env = setup(t);
  const call = (id: string, command: string) => ({
    id,
    name: "run_command",
    args: JSON.stringify({ CommandLine: command }),
  });
  const long = `${"warning: orchard row skipped\n".repeat(120)}fatal: the gate would not open`;
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "Run the orchard checks."),
    toolStep(at(1), 132, call("c1", "make gate"), `${header(2)}Command output:\nmake: *** gate stuck`),
    toolStep(at(2), 132, call("c2", "make ok"), `${header(0)}Command output:\nall gates open`),
    toolStep(at(3), 132, call("c3", "make long"), `${header(1)}Command output:\n${long}`),
    toolStep(
      at(4),
      132,
      call("c4", "make quoted"),
      `${header(0)}Command output:\nCommand exited with code 9.\nthe log above is quoted`,
    ),
    toolStep(at(5), 132, call("c5", "make signal"), `${header(-1)}Command output:\nkilled`),
    // Only a run_command's own report counts: a file the assistant viewed may hold such a line.
    toolStep(
      at(6),
      8,
      { id: "c6", name: "view_file", args: '{"AbsolutePath": "/synthetic/log.txt"}' },
      "Command exited with code 3.",
    ),
    assistantStep(at(7), { reply: "Two commands failed." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  const results = items(env, sessionOf(MAIN)).filter((item) => item.role === "result");
  assert.equal(results.length, 3);
  assert.deepEqual(
    results.map((item) => item.error),
    [true, true, true],
  );
  assert.match(results[0]?.text ?? "", /Command exited with code 2\.[\s\S]*make: \*\*\* gate stuck/u);
  // A long output is kept as its first and last bytes: the command's start and the final error.
  assert.match(
    results[1]?.text ?? "",
    /^Created At[\s\S]*warning: orchard row skipped[\s\S]*…[\s\S]*fatal: the gate would not open$/u,
  );
  assert.match(results[2]?.text ?? "", /Command exited with code -1\./u);
  const word = env.store.searchSessions({ queries: ["stuck"], role: "tool", limit: 20 });
  assert.equal(word.mode === "hits" ? word.hits.length : -1, 1);
});

test("a call's file or command is written before the rest of its arguments, so the cut of a long call keeps it", (t) => {
  const env = setup(t);
  const content = "# Orchard plan\n".concat("Prune the pear row, then the plum row.\n".repeat(200));
  const write = JSON.stringify({
    ArtifactMetadata: { Summary: "plan" },
    Content: content,
    Overwrite: true,
    Path: "/synthetic/orchard/plan.md",
  });
  const edit =
    '{"Edits":[{"Path":"/nested/not/the/call"}],"Path":"/synthetic/orchard/gate.md","Replacement":"x, \\"y\\": {z}"}';
  const run = '{"Cwd":"/synthetic/orchard","CommandLine":"make gate"}';
  const view = '{"AbsolutePath":"/synthetic/orchard/gate.md","StartLine":1}';
  const already = '{"Path":"/synthetic/orchard/first.md","Content":"kept as written"}';
  const notJson = "{this is not JSON}";
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "Write the orchard plan."),
    toolStep(at(1), 5, { id: "w1", name: "write_file", args: write }, "written"),
    toolStep(at(2), 5, { id: "e1", name: "edit_file", args: edit }, "edited"),
    toolStep(at(3), 132, { id: "r1", name: "run_command", args: run }, "done"),
    toolStep(at(4), 8, { id: "v1", name: "view_file", args: view }, "text"),
    toolStep(at(5), 5, { id: "w2", name: "write_file", args: already }, "written"),
    toolStep(at(6), 5, { id: "x1", name: "write_file", args: notJson }, "written"),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  const calls = items(env, sessionOf(MAIN)).filter((item) => item.role === "tool");
  assert.equal(calls.length, 6);
  const rows = onTruth(env, (db) =>
    db
      .prepare("SELECT e.text, e.cut FROM entries e WHERE e.role = 'tool' AND e.origin IS NULL ORDER BY e.ordinal")
      .all(),
  );
  const [wrote, edited, ran, viewed, kept, torn] = rows.map((row) => String(row.text));
  assert.equal(rows[0]?.cut, 1, "the write was cut at 2 KB");
  assert.ok(
    wrote?.startsWith(
      'write_file {"Path":"/synthetic/orchard/plan.md","ArtifactMetadata":{"Summary":"plan"},"Content":',
    ),
    String(wrote),
  );
  assert.equal(
    edited,
    'edit_file {"Path":"/synthetic/orchard/gate.md","Edits":[{"Path":"/nested/not/the/call"}],"Replacement":"x, \\"y\\": {z}"}',
  );
  assert.equal(ran, 'run_command {"CommandLine":"make gate","Cwd":"/synthetic/orchard"}');
  assert.equal(
    viewed,
    'view_file {"AbsolutePath":"/synthetic/orchard/gate.md","StartLine":1}',
    "already first: as written",
  );
  assert.equal(kept, `write_file ${already}`, "already first: as written");
  assert.equal(torn, `write_file ${notJson}`, "not JSON: as written");
  // Said as a user finds it: the path of the long write is searchable.
  const found = env.store.searchSessions({ queries: ["plan.md"], limit: 20 });
  assert.equal(found.mode === "hits" ? found.hits.length : -1, 1);
});

test("a conversation kept at revision 4 is collected again with its injected steps and keeps every entry it had", (t) => {
  const env = setup(t);
  writeConversation(conversation(env, MAIN), [
    userStep(at(0), "Why is the orchard gate stuck?"),
    assistantStep(at(14), { reply: "The gate hinge is rusted." }),
  ]);
  writeSummaries(env.install, [{ id: MAIN }]);
  env.store.syncSessions(env.roots);
  onTruth(env, (db) => db.exec("UPDATE files SET parser_rev = 's4' WHERE harness = 'antigravity'"));
  const before = items(env, sessionOf(MAIN));
  addSteps(conversation(env, MAIN), [
    injectedStep(at(15), "task_notification", NOTICE),
    injectedStep(at(16), "agent_message", MESSAGE),
  ]);
  env.store.syncSessions(env.roots);
  const after = items(env, sessionOf(MAIN));
  assert.deepEqual(after.slice(0, before.length), before);
  assert.deepEqual(
    after.slice(before.length).map((item) => [item.role, item.origin]),
    [
      ["user", "task-notification"],
      ["user", "agent-message"],
    ],
  );
  assert.equal(
    onTruth(env, (db) => db.prepare("SELECT parser_rev FROM files WHERE harness = 'antigravity'").get()?.parser_rev),
    "s5",
  );
});
