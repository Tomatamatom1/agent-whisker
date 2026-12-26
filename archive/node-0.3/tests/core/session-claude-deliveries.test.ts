import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { openStore, type SessionRoots, type Store, sessionSource } from "../../packages/core/src/index.ts";
import { parseSessionFile, sessionIdOf } from "../../packages/core/src/session-files.ts";
import { setupSearch } from "./search-helpers.ts";
import { newStore, tempDir } from "./store-helpers.ts";

const NATIVE = "c4000000-0000-4000-8000-000000000001";
const REL = `-made-up-orchard/${NATIVE}.jsonl`;
const CWD = "/made/up/orchard";
const T0 = Date.UTC(2026, 11, 1, 9);
const at = (second: number): string => new Date(T0 + second * 1000).toISOString();

type Env = { root: string; roots: SessionRoots; home: string; file: string; store: Store };

/** A new store and the roots of the five sources, the Claude Code one holding one session file named by REL. */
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
  return { root, roots, home, file: join(roots.claude, REL), store };
}

/** One line of the session at the given second: the fields every Claude Code line has, then `extra`. */
function line(second: number, extra: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: NATIVE,
    timestamp: at(second),
    cwd: CWD,
    isSidechain: false,
    uuid: `u-${second}`,
    ...extra,
  });
}
const user = (second: number, content: unknown, extra: Record<string, unknown> = {}) =>
  line(second, { type: "user", message: { role: "user", content }, ...extra });
const assistant = (second: number, text: string) =>
  line(second, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const queued = (second: number, attachment: Record<string, unknown>) =>
  line(second, { type: "attachment", attachment: { type: "queued_command", ...attachment } });

/** Writes the session file from its lines (replacing it). */
function write(env: Env, lines: readonly string[]): void {
  mkdirSync(dirname(env.file), { recursive: true });
  writeFileSync(env.file, `${lines.join("\n")}\n`);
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

/** The retained entries of the session, in order: role, origin (null for none) and whole retained text. */
function retained(env: Env): { role: string; origin: string | null; text: string }[] {
  return onTruth(env, (db) =>
    db
      .prepare(
        `SELECT e.role, e.origin, e.text FROM entries e JOIN sessions s USING(session_key)
         WHERE s.native_id = ? ORDER BY e.ordinal`,
      )
      .all(NATIVE)
      .map((row) => ({
        role: String(row.role),
        origin: row.origin === null ? null : String(row.origin),
        text: String(row.text),
      })),
  );
}

const sessionId = sessionIdOf("claude", REL);

/** The Claude Code row's skipped counts after a sync. */
function skipped(env: Env) {
  const status = env.store.sessionStatus();
  return status.present ? status.harnesses.find((harness) => harness.harness === "claude")?.skipped : undefined;
}

const PEER =
  'Another Claude session sent a message:\n<agent-message from="weir">The weir gauge reads 40 cm.</agent-message>';
const COORDINATOR = "The coordinator sent a message while you were working:\nPlease count the quince trees first.";
const NOTICE =
  "<task-notification>\n<task-id>b9k2x</task-id>\n<status>completed</status>\n<summary>Background command finished</summary>\n</task-notification>";

/** A session holding one of every delivery, and every injected line that is not one. */
function deliveries(): string[] {
  return [
    user(0, "Plan the plum harvest."),
    assistant(1, "Starting the plum harvest plan."),
    queued(2, {
      prompt: "Also count the pear trees.",
      commandMode: "prompt",
      origin: { kind: "human" },
      humanTurn: true,
    }),
    queued(3, {
      prompt: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        { type: "text", text: "Mind the apricot row." },
      ],
      commandMode: "prompt",
      origin: { kind: "human" },
    }),
    queued(4, {
      prompt: NOTICE,
      commandMode: "task-notification",
      origin: { kind: "task-notification", producer: "session-task" },
    }),
    queued(5, { prompt: NOTICE.replace("b9k2x", "q7m1z"), commandMode: "task-notification" }),
    queued(6, {
      prompt: '<agent-message from="orchard">The plums are ripe.</agent-message>',
      commandMode: "prompt",
      origin: { kind: "peer" },
    }),
    queued(7, { prompt: "Count the quince trees too.", origin: { kind: "coordinator" } }),
    user(8, PEER, { isMeta: true, origin: { kind: "peer" } }),
    user(9, COORDINATOR, { isMeta: true, origin: { kind: "coordinator" } }),
    user(10, "[SYSTEM NOTIFICATION - NOT USER INPUT]\nThe quince job finished.", {
      isMeta: true,
      origin: { kind: "task-notification" },
    }),
    user(11, "Your usage limit reset; cider continues.", { isMeta: true, origin: { kind: "auto-continuation" } }),
    user(12, "<system-reminder>cider reminder</system-reminder>", { isMeta: true }),
    line(13, { type: "attachment", attachment: { type: "file", content: "cider attachment" } }),
    queued(14, { prompt: "A scheduled cider job.", commandMode: "prompt", origin: { kind: "scheduled" } }),
    queued(15, { prompt: "A cider note without origin or mode." }),
    line(16, { type: "api-request-route", provider: "anthropic", credential: "login-secret-xyz", sessionId: NATIVE }),
    line(17, { type: "data-flow-records", v: 1, records: [{ response_id: "r1", listed: [] }] }),
    line(18, { type: "agent-setting", agentSetting: "pstack:poteto-agent" }),
    line(19, { type: "worktree-state", worktreeSession: { originalCwd: CWD, worktreePath: `${CWD}/wt` } }),
    assistant(20, "The plum harvest is planned."),
  ];
}

const KEPT = [
  { role: "user", origin: null, text: "Plan the plum harvest." },
  { role: "assistant", origin: null, text: "Starting the plum harvest plan." },
  { role: "user", origin: null, text: "Also count the pear trees." },
  { role: "user", origin: null, text: "Mind the apricot row." },
  { role: "user", origin: "task-notification", text: NOTICE },
  { role: "user", origin: "task-notification", text: NOTICE.replace("b9k2x", "q7m1z") },
  { role: "user", origin: "agent-message", text: '<agent-message from="orchard">The plums are ripe.</agent-message>' },
  { role: "user", origin: "agent-message", text: "Count the quince trees too." },
  { role: "user", origin: "agent-message", text: PEER },
  { role: "user", origin: "agent-message", text: COORDINATOR },
  {
    role: "user",
    origin: "task-notification",
    text: "[SYSTEM NOTIFICATION - NOT USER INPUT]\nThe quince job finished.",
  },
  { role: "assistant", origin: null, text: "The plum harvest is planned." },
];

test("deliveries to a session at work are user entries of their origin, and nothing else injected is kept", (t) => {
  const env = setup(t);
  write(env, deliveries());
  env.store.syncSessions(env.roots);
  assert.deepEqual(retained(env), KEPT);
  assert.deepEqual(skipped(env), { unknown: 0, bad: 0, huge: 0 }, "the bookkeeping lines are known");
  const read = env.store.readSession({ session: sessionId, whole: true });
  assert.deepEqual(
    read.items.map((item) => [item.at, item.role, item.origin ?? null]),
    KEPT.map((entry, n) => [n, entry.role, entry.origin]),
  );
  const typed = env.store.readSession({ session: sessionId, whole: true, role: "user" });
  assert.deepEqual(
    typed.items.map((item) => item.text),
    ["Plan the plum harvest.", "Also count the pear trees.", "Mind the apricot row."],
  );
});

test("a delivery is found by search at its own line, and what is not kept is not found", (t) => {
  const env = setup(t);
  write(env, deliveries());
  env.store.syncSessions(env.roots);
  const found = (query: string) => {
    const result = env.store.searchSessions({ queries: [query], limit: 20 });
    return result.mode === "hits"
      ? result.hits.map((hit) => [hit.at, hit.role, hit.origin ?? null]).sort((a, b) => Number(a[0]) - Number(b[0]))
      : result;
  };
  assert.deepEqual(found("pear"), [[2, "user", null]]);
  assert.deepEqual(found("apricot"), [[3, "user", null]]);
  assert.deepEqual(found("gauge"), [[8, "user", "agent-message"]]);
  assert.deepEqual(found("quince"), [
    [7, "user", "agent-message"],
    [9, "user", "agent-message"],
    [10, "user", "task-notification"],
  ]);
  for (const word of ["cider", "login-secret-xyz", "worktree", "poteto-agent"]) {
    assert.deepEqual(found(word), [], `${word} is not kept`);
  }
  assert.deepEqual(
    onTruth(env, (db) => db.prepare("SELECT 1 FROM entries WHERE text LIKE '%login-secret-xyz%'").all()),
    [],
    "a credential field never reaches the store",
  );
});

test("a delivery between a web lookup and its result does not cost the result", (t) => {
  const env = setup(t);
  write(env, [
    user(0, "Look up quince jam."),
    line(1, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "WebSearch", input: { query: "quince jam" } }],
      },
    }),
    queued(2, { prompt: NOTICE, commandMode: "task-notification" }),
    queued(3, { prompt: "Also pears.", commandMode: "prompt", origin: { kind: "human" } }),
    user(4, [{ type: "tool_result", tool_use_id: "toolu_1", content: "Quince jam: three sources." }]),
    assistant(5, "Found three sources."),
  ]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    retained(env).map((entry) => [entry.role, entry.origin]),
    [
      ["user", null],
      ["tool", null],
      ["user", "task-notification"],
      ["user", null],
      ["tool", "result"],
      ["assistant", null],
    ],
  );
  assert.equal(retained(env)[4]?.text, "Quince jam: three sources.");
});

test("a person's own prompt after the lookup still ends the wait, as before", (t) => {
  const env = setup(t);
  write(env, [
    user(0, "Look up quince jam."),
    line(1, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "WebSearch", input: { query: "quince jam" } }],
      },
    }),
    user(2, "Never mind, stop."),
    user(3, [{ type: "tool_result", tool_use_id: "toolu_1", content: "Late quince answer." }]),
  ]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    retained(env).map((entry) => entry.origin),
    [null, null, null],
    "the late result of a lookup the person moved past is not an entry",
  );
});

test("deliveries written after a session was synced are collected by the next sync", (t) => {
  const env = setup(t);
  write(env, [user(0, "Plan the plum harvest."), assistant(1, "Planning.")]);
  env.store.syncSessions(env.roots);
  assert.equal(retained(env).length, 2);
  appendFileSync(
    env.file,
    `${[
      queued(2, { prompt: "Also count the pear trees.", commandMode: "prompt", origin: { kind: "human" } }),
      user(3, COORDINATOR, { isMeta: true, origin: { kind: "coordinator" } }),
      assistant(4, "Counting."),
    ].join("\n")}\n`,
  );
  assert.equal(env.store.syncSessions(env.roots).parsed, 1);
  assert.deepEqual(
    retained(env).map((entry) => [entry.role, entry.origin, entry.text]),
    [
      ["user", null, "Plan the plum harvest."],
      ["assistant", null, "Planning."],
      ["user", null, "Also count the pear trees."],
      ["user", "agent-message", COORDINATOR],
      ["assistant", null, "Counting."],
    ],
  );
});

test("a session kept at revision 3 is collected again with its deliveries and keeps every entry it had", (t) => {
  const env = setup(t);
  write(env, [user(0, "Plan the plum harvest."), assistant(1, "Starting the plum harvest plan.")]);
  env.store.syncSessions(env.roots);
  onTruth(env, (db) => db.exec("UPDATE files SET parser_rev = 's3' WHERE harness = 'claude'"));
  const before = retained(env);
  write(env, deliveries());
  env.store.syncSessions(env.roots);
  const after = retained(env);
  assert.deepEqual(after, KEPT);
  for (const entry of before)
    assert.ok(
      after.some((now) => now.text === entry.text),
      `${entry.text} is still kept`,
    );
  assert.equal(
    onTruth(env, (db) => db.prepare("SELECT parser_rev FROM files WHERE harness = 'claude'").get()?.parser_rev),
    `s${sessionSource("claude").rev}`,
  );
});

test("a delivery is of the revision that began keeping it, and the other entries are of the revisions before", (t) => {
  const env = setup(t);
  write(env, deliveries());
  const parsed = parseSessionFile("claude", env.file, REL, sessionId, T0);
  const entries = parsed?.session?.entries ?? [];
  assert.equal(entries.length, KEPT.length);
  const delivered = entries.filter((entry) => entry.since === 4).map((entry) => entry.text);
  assert.deepEqual(
    delivered,
    KEPT.slice(2, 11).map((entry) => entry.text),
    "a revision-3 copy is never compared by what only revision 4 keeps",
  );
  assert.ok(entries.every((entry) => entry.since === 1 || entry.since === 4));
});

test("a queued command without a text prompt is bad when its origin is kept and ignored when it is not", (t) => {
  const env = setup(t);
  write(env, [
    user(0, "Plan the plum harvest."),
    queued(1, { prompt: 5, commandMode: "prompt", origin: { kind: "human" } }),
    queued(2, { prompt: 5, commandMode: "prompt", origin: { kind: "scheduled" } }),
    queued(3, { commandMode: "task-notification", origin: { kind: "task-notification" } }),
    assistant(4, "Planning."),
  ]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(skipped(env), { unknown: 0, bad: 2, huge: 0 });
  assert.equal(retained(env).length, 2);
});

test("sessions: a Claude Code queued_command marked isMeta, with no origin, is the program's, not a person's prompt", (t) => {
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
  const sessionId = "22222222-3333-4444-5555-666666666666";
  const claudeDir = join(roots.claude, "-work");
  mkdirSync(claudeDir, { recursive: true });
  const base = { sessionId, cwd: "/work" };
  const lines = [
    {
      ...base,
      type: "assistant",
      timestamp: "2026-12-07T00:00:01Z",
      message: { role: "assistant", content: [{ type: "text", text: "Working on the visible answer." }] },
    },
    {
      ...base,
      type: "attachment",
      timestamp: "2026-12-07T00:00:02Z",
      attachment: { type: "queued_command", prompt: "internal meta text", commandMode: "prompt", isMeta: true },
    },
    {
      ...base,
      type: "attachment",
      timestamp: "2026-12-07T00:00:03Z",
      attachment: { type: "queued_command", prompt: "typed while busy", commandMode: "prompt" },
    },
  ];
  writeFileSync(join(claudeDir, `${sessionId}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  store.syncSessions(roots);
  const read = store.readSession({ session: sessionId, whole: true });
  const users = read.items.filter((item) => item.role === "user");
  assert.deepEqual(
    users.map((item) => item.text),
    ["typed while busy"],
    "the control prompt without isMeta is kept; the isMeta one is dropped",
  );
  assert.equal(store.grepSessions({ pattern: "internal meta text" }).sessions.length, 0);
});
