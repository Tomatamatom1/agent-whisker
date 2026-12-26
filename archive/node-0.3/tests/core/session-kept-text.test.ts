// Synthetic sessions from all five programs.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  openStore,
  type SessionHit,
  type SessionItem,
  type SessionRoots,
  type Store,
} from "../../packages/core/src/index.ts";
import { assistantStep, userStep, writeConversation, writeSummaries } from "./antigravity-fixtures.ts";
import { events as dshEvents, writeSession as writeDshSession } from "./dsh-fixtures.ts";
import { newStore, tempDir } from "./store-helpers.ts";

const NOW = Date.UTC(2026, 4, 1);
const at = (minute: number): string => new Date(Date.UTC(2026, 3, 10, 9, minute)).toISOString();

const CLAUDE = "9a0e2d3c-0000-4000-8000-000000000009";
const CODEX = "9b0e2d3c-0000-4000-8000-00000000000b";
const PI = "9c0e2d3c-0000-4000-8000-00000000000c";
const CLAUDE_FILE = `-work-orchard/${CLAUDE}.jsonl`;
const CODEX_FILE = `2026/04/10/rollout-2026-04-10T09-00-00-${CODEX}.jsonl`;
const PI_FILE = `--work-compost--/2026-04-10T09-00-00-000Z_${PI}.jsonl`;

/** A web-search result longer than the 4 KB kept of it, with a word past that cut. */
const WEB = `Results for quince pear graft: rootstockword compatibility table. ${"Source: orchard notes, page. ".repeat(170)}webtailword`;
/** A failed command's output longer than the 2 KB kept of it, with words at its start, middle and end. */
const FAIL = `Error: graft failed headword\n${"trace line of the grafting tool\n".repeat(60)}middleword\n${"trace line of the grafting tool\n".repeat(60)}tailword`;
/** Claude Code's own summary of the conversation before it. */
const SUMMARY =
  "This session is being continued from a previous conversation. Summary: the quince takes on pear with an interstock (summaryword).";

type Env = { root: string; roots: SessionRoots; home: string; truth: string; store: Store };

/** Empty session directories under a temporary root and a new store; the handle is closed after the test. */
function setUp(t: TestContext): Env {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    // An existing directory without an Antigravity install: present, holding no session.
    antigravity: root,
    // An existing directory without dsh sessions: present, holding none.
    dsh: root,
  };
  const home = newStore(root);
  const env: Env = {
    root,
    roots,
    home,
    truth: join(home, "truth", "sessions.db"),
    store: openStore({ home, now: () => NOW, yieldCheck: false }),
  };
  t.after(() => env.store.close());
  return env;
}

function writeLines(path: string, lines: readonly unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}

const claudeLine = (minute: number, type: "user" | "assistant", content: unknown, extra = {}) => ({
  type,
  sessionId: CLAUDE,
  cwd: "/work/orchard",
  timestamp: at(minute),
  message: { role: type, content },
  ...extra,
});
const use = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const toolResult = (id: string, content: unknown, error = false) => ({
  type: "tool_result",
  tool_use_id: id,
  content,
  ...(error ? { is_error: true } : {}),
});

/**
 * The Claude Code session: entries 0 user, 1 assistant, 2 and 3 a web search and a command made together, 4 the web
 * search's result (kept), the command's result (not kept: it neither failed nor looked anything up), 5 a command whose
 * result 6 failed (kept), 7 the program's summary, 8 an answer. The user's title comes before the generated one.
 */
function claudeLines(): unknown[] {
  return [
    claudeLine(0, "user", "How do we graft the quince onto the pear stock?"),
    { type: "custom-title", customTitle: "Quince grafting  plan", sessionId: CLAUDE },
    claudeLine(1, "assistant", [
      { type: "text", text: "Let me look that up." },
      use("w1", "WebSearch", { query: "quince pear graft" }),
      use("b1", "Bash", { command: "ls /orchard" }),
    ]),
    claudeLine(2, "user", [toolResult("w1", [{ type: "text", text: WEB }])]),
    claudeLine(3, "user", [toolResult("b1", "bed-one bed-two listingword")]),
    claudeLine(4, "assistant", [use("e1", "Bash", { command: "graft --check quince" })]),
    claudeLine(5, "user", [toolResult("e1", FAIL, true)]),
    { type: "ai-title", aiTitle: "Grafting quince onto pear", sessionId: CLAUDE },
    claudeLine(6, "user", SUMMARY, { isCompactSummary: true }),
    claudeLine(7, "assistant", [{ type: "text", text: "Picking up from the summary: use an interstock." }]),
  ];
}

const codexItem = (minute: number, payload: Record<string, unknown>) => ({
  timestamp: at(minute),
  type: "response_item",
  payload,
});
const codexText = (role: "user" | "assistant", text: string) => ({
  type: "message",
  role,
  content: [{ type: role === "user" ? "input_text" : "output_text", text }],
});

/**
 * The Codex session: a command that exited with code 2 (kept), one that exited with 0 (not kept), a script that
 * failed (kept), a web search (a tool entry), the program's summary and a compaction without one.
 */
function codexLines(): unknown[] {
  return [
    { timestamp: at(10), type: "session_meta", payload: { id: CODEX, cwd: "/work/medlar" } },
    codexItem(11, codexText("user", "Prune the medlar")),
    codexItem(12, { type: "function_call", name: "shell", arguments: '{"command":["make","prune"]}', call_id: "c1" }),
    codexItem(12, {
      type: "function_call_output",
      call_id: "c1",
      output:
        "Chunk ID: 1a\nWall time: 0.1000 seconds\nProcess exited with code 2\nOutput:\nprune failed: medlarword missing",
    }),
    codexItem(13, { type: "function_call", name: "shell", arguments: '{"command":["make","list"]}', call_id: "c2" }),
    codexItem(13, {
      type: "function_call_output",
      call_id: "c2",
      output: "Wall time: 0.1000 seconds\nProcess exited with code 0\nOutput:\nall fine okword",
    }),
    codexItem(14, { type: "custom_tool_call", name: "exec", input: "await tools.prune()", call_id: "c3" }),
    codexItem(14, {
      type: "custom_tool_call_output",
      call_id: "c3",
      output: [{ type: "input_text", text: "Script failed\nscriptword: prune is not a function" }],
    }),
    codexItem(15, {
      type: "web_search_call",
      status: "completed",
      action: { type: "search", query: "medlar bletting", queries: ["medlar bletting"] },
    }),
    {
      timestamp: at(16),
      type: "compacted",
      payload: {
        message: "Codex summary: medlars need bletting before eating (codexsummaryword).",
        replacement_history: [codexText("user", "replacementword")],
      },
    },
    { timestamp: at(17), type: "compacted", payload: { message: "", replacement_history: [] } },
    codexItem(18, codexText("assistant", "Done pruning.")),
  ];
}

const piLine = (minute: number, line: Record<string, unknown>) => ({
  id: `p${minute}`,
  parentId: null,
  timestamp: at(minute),
  ...line,
});

/** The pi session: a name the user gave and renamed, a failed read (kept), a compaction and a branch summary. */
function piLines(): unknown[] {
  return [
    { type: "session", version: 3, id: PI, timestamp: at(20), cwd: "/work/compost" },
    piLine(20, { type: "session_info", name: "Compost rota" }),
    piLine(21, { type: "message", message: { role: "user", content: "What goes in the compost bin?" } }),
    piLine(22, {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "p1", name: "read", arguments: { path: "bins.md" } }],
      },
    }),
    piLine(23, {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "p1",
        toolName: "read",
        content: [{ type: "text", text: "ENOENT: bins.md is missing (pierrorword)" }],
        isError: true,
      },
    }),
    piLine(24, {
      type: "compaction",
      summary: "pi summary: greens and browns (picompactword)",
      firstKeptEntryId: "p21",
      tokensBefore: 900,
    }),
    piLine(25, { type: "branch_summary", fromId: "p24", summary: "pi branch: tried hot composting (pibranchword)" }),
    piLine(26, { type: "session_info", name: "Compost rota, weekly" }),
    piLine(27, {
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Greens and browns." }] },
    }),
  ];
}

/** The three made-up sessions written into env's session directories. */
function writeSessions(env: Env): void {
  writeLines(join(env.roots.claude, CLAUDE_FILE), claudeLines());
  writeLines(join(env.roots.codex, CODEX_FILE), codexLines());
  writeLines(join(env.roots.pi, PI_FILE), piLines());
}

/** The retained session id of a native id. */
function idOf(env: Env, native: string): string {
  using db = new DatabaseSync(env.truth, { readOnly: true });
  return String(db.prepare("SELECT id FROM sessions WHERE native_id = ?").get(native)?.id);
}

type Row = { ordinal: number; role: string; origin: string | null; text: string; cut: number };

/** Every retained entry of a session, in order, with its role, origin, text and cut flag; with place, its line too. */
function entriesOf(env: Env, id: string, place = false): Row[] {
  using db = new DatabaseSync(env.truth, { readOnly: true });
  return db
    .prepare(
      `SELECT e.ordinal, e.role, e.origin, e.text, e.cut${place ? ", e.ts_ms, e.line_start, e.line_bytes, e.part" : ""}
         FROM entries e JOIN sessions s USING(session_key) WHERE s.id = ? ORDER BY e.ordinal`,
    )
    .all(id)
    .map((row) => ({ ...row }) as Row);
}

function titleOf(env: Env, id: string): string {
  using db = new DatabaseSync(env.truth, { readOnly: true });
  return String(db.prepare("SELECT title FROM sessions WHERE id = ?").get(id)?.title);
}

function hits(store: Store, queries: string[], role?: "dialogue" | "tool"): SessionHit[] {
  const found = store.searchSessions({ queries, ...(role === undefined ? {} : { role }) });
  assert.equal(found.mode, "hits");
  return found.mode === "hits" ? found.hits : [];
}

/** The first hit of a search, as role, origin, error and entry. */
function firstHit(store: Store, query: string, role?: "dialogue" | "tool") {
  const hit = hits(store, [query], role)[0];
  return hit === undefined
    ? undefined
    : { role: hit.role, origin: hit.origin, error: hit.error, at: hit.at, harness: hit.harness };
}

test("a program's own summary is an assistant entry of origin summary that the dialogue search finds", (t) => {
  const env = setUp(t);
  writeSessions(env);
  env.store.syncSessions(env.roots);
  for (const [word, harness, entry] of [
    ["summaryword", "claude", 7],
    ["codexsummaryword", "codex", 7],
    ["picompactword", "pi", 3],
    ["pibranchword", "pi", 4],
  ] as const) {
    assert.deepEqual(
      firstHit(env.store, word, "dialogue"),
      { role: "assistant", origin: "summary", error: undefined, at: entry, harness },
      word,
    );
  }
  // An empty Codex summary is none, and the copied history beside it is never kept.
  assert.deepEqual(hits(env.store, ["replacementword"]), []);
  assert.equal(entriesOf(env, idOf(env, CODEX)).filter((row) => row.origin === "summary").length, 1);
  const read = env.store.readSession({ session: idOf(env, CLAUDE), at: 7 });
  const item = read.items.find((each) => each.at === 7) as SessionItem;
  assert.deepEqual(
    { role: item.role, origin: item.origin, text: item.text },
    { role: "assistant", origin: "summary", text: SUMMARY },
  );
  // A role filter on the user's words does not take the summary, which Claude Code writes as a user message.
  assert.deepEqual(hits(env.store, ["summaryword"]).length, 1);
  const users = env.store.searchSessions({ queries: ["summaryword"], role: "user" });
  assert.deepEqual(users.mode === "hits" ? users.hits : null, []);
});

test("collapsed summaries leave room for partial hits without displacing a complete match", (t) => {
  const env = setUp(t);
  writeLines(join(env.roots.claude, CLAUDE_FILE), [
    claudeLine(0, "user", "Review the orchard"),
    claudeLine(1, "user", "orchard irrigation first", { isCompactSummary: true }),
    claudeLine(2, "user", "orchard irrigation second", { isCompactSummary: true }),
    claudeLine(3, "user", "orchard only", { isCompactSummary: true }),
    claudeLine(4, "assistant", [{ type: "text", text: "orchard irrigation" }]),
  ]);
  env.store.syncSessions(env.roots);
  for (const limit of [2, 3, 8]) {
    const result = env.store.searchSessions({ queries: ["orchard irrigation"], limit });
    assert.equal(result.mode, "hits");
    if (result.mode !== "hits") return;
    assert.equal(result.hits.length, Math.min(limit, 3));
    const summary = result.hits.find((hit) => hit.origin === "summary");
    assert.equal(summary?.at, 2);
    assert.equal(summary?.matched, undefined);
    assert.equal(summary?.earlierSummaries, 1);
    if (limit > 2) assert.deepEqual(result.hits.at(-1)?.matched, ["orchard"]);
  }
});

test("a summary is retained up to 64 KB, other dialogue up to 32 KB", (t) => {
  const env = setUp(t);
  const long = `${"The state so far, step by step. ".repeat(1500)}latestword`;
  const longer = `${"x".repeat(70 * 1024)}`;
  writeLines(join(env.roots.claude, CLAUDE_FILE), [
    claudeLine(0, "user", "Start the orchard log"),
    claudeLine(1, "user", long, { isCompactSummary: true }),
    claudeLine(2, "user", longer, { isCompactSummary: true }),
    claudeLine(3, "user", long),
  ]);
  env.store.syncSessions(env.roots);
  const rows = entriesOf(env, idOf(env, CLAUDE));
  assert.ok(Buffer.byteLength(long) > 32 * 1024 && Buffer.byteLength(long) < 64 * 1024);
  assert.deepEqual(
    rows.map((row) => [row.role, row.origin, Buffer.byteLength(row.text), row.cut]),
    [
      ["user", null, 21, 0],
      ["assistant", "summary", Buffer.byteLength(long), 0],
      ["assistant", "summary", 64 * 1024, 1],
      ["user", null, 32 * 1024, 1],
    ],
  );
  assert.equal(firstHit(env.store, "latestword", "dialogue")?.at, 1, "the end of a long summary is found");
});

/** A user message, an answer and a summary longer than retention keeps of them, each with its own last word. */
const LONG_USER = `${"Pasted orchard log line. ".repeat(2000)}userendword`;
const LONG_ANSWER = `${"The graft takes in spring. ".repeat(2000)}answerendword`;
const LONG_SUMMARY = `${"State of the orchard work so far. ".repeat(2500)}summaryendword`;

/**
 * Entries 0 user, 1 assistant and 2 its call, 3 a long user message on a line that first holds the call's result (not
 * kept), 4 a long answer before a call (5), 6 a long summary, 7 an answer.
 */
function longLines(): unknown[] {
  return [
    claudeLine(0, "user", "Paste the orchard log."),
    claudeLine(1, "assistant", [{ type: "text", text: "Reading it." }, use("b1", "Bash", { command: "cat log" })]),
    claudeLine(2, "user", [toolResult("b1", "the log"), { type: "text", text: LONG_USER }]),
    claudeLine(3, "assistant", [{ type: "text", text: LONG_ANSWER }, use("b2", "Bash", { command: "ls" })]),
    claudeLine(4, "user", LONG_SUMMARY, { isCompactSummary: true }),
    claudeLine(5, "assistant", [{ type: "text", text: "Done." }]),
  ];
}

// An entry cut when the session was kept is read from its source while the source is the version kept: whole in a
// whole read, up to the budget where at names it, and its true size wherever a share shortens it, so the advice on a
// cut item recovers it. Without a matching source (shortened, then gone) the retained text is all a read shows.
test("an entry cut when it was kept is read whole from its matching source, and as kept without one", (t) => {
  const env = setUp(t);
  const file = join(env.roots.claude, CLAUDE_FILE);
  writeLines(file, longLines());
  env.store.syncSessions(env.roots);
  const session = idOf(env, CLAUDE);
  const long: Record<number, string> = { 3: LONG_USER, 4: LONG_ANSWER, 6: LONG_SUMMARY };
  assert.deepEqual(
    entriesOf(env, session).map((row) => [row.ordinal, row.cut]),
    [0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n, n in long ? 1 : 0]),
  );
  const view = (query: object) =>
    env.store
      .readSession({ session, ...query })
      .items.filter((item) => item.at !== null && item.at in long)
      .map((item) => {
        const whole = long[item.at as number] as string;
        assert.ok(whole.startsWith(item.text), `item ${item.at} is the start of its whole text`);
        return [item.at, Buffer.byteLength(item.text), item.cut, item.bytes];
      });
  const size = (n: number) => Buffer.byteLength(long[n] as string);
  for (const query of [{ whole: true }, { whole: true, results: true }]) {
    assert.deepEqual(
      view(query),
      [3, 4, 6].map((n) => [n, size(n), false, undefined]),
      JSON.stringify(query),
    );
  }
  // A share (a third of the budget) and the entry at names (the budget) shorten them, each giving its whole size.
  assert.deepEqual(view({ from: 3, after: 1 }), [
    [3, 8 * 1024, true, size(3)],
    [4, 8 * 1024, true, size(4)],
  ]);
  assert.deepEqual(view({ at: 4, before: 0, after: 0 }), [[4, 24 * 1024, true, size(4)]]);
  for (const n of [3, 4, 6]) {
    assert.deepEqual(view({ at: n, before: 0, after: 0, maxBytes: size(n) }), [[n, size(n), false, undefined]]);
    assert.equal(
      env.store.readSession({ session, at: n, before: 0, after: 0, maxBytes: size(n) }).items[0]?.text,
      long[n],
    );
  }
  // A shortened source no longer matches the kept version (and is rejected as shorter); a gone one is no source.
  const asKept = (label: string) => {
    assert.deepEqual(
      view({ whole: true }),
      [3, 4, 6].map((n) => [n, n === 6 ? 64 * 1024 : 32 * 1024, "retained", undefined]),
      label,
    );
    assert.deepEqual(view({ at: 4, before: 0, after: 0 }), [[4, 24 * 1024, true, 32 * 1024]], label);
  };
  writeLines(file, longLines().slice(0, 4));
  env.store.syncSessions(env.roots);
  asKept("shortened");
  rmSync(file);
  env.store.syncSessions(env.roots);
  asKept("gone");
});

test("the title the user gave wins over the generated one, which wins over the first user sentence", (t) => {
  const env = setUp(t);
  writeSessions(env);
  const claudeOnly = (name: string, lines: unknown[]) =>
    writeLines(join(env.roots.claude, "-work-titles", `${name}.jsonl`), [
      claudeLine(0, "user", `First sentence of ${name}`, { cwd: "/work/titles" }),
      ...lines,
    ]);
  const generated = (text: string) => ({ type: "ai-title", aiTitle: text, sessionId: CLAUDE });
  const given = (text: string) => ({ type: "custom-title", customTitle: text, sessionId: CLAUDE });
  claudeOnly("generated", [generated("An early title"), generated("The latest generated title")]);
  claudeOnly("cleared", [given("Named by the user"), generated("Generated later"), given("")]);
  claudeOnly("none", []);
  claudeOnly("long", [generated(`${"Very long generated title ".repeat(12)}`)]);
  writeLines(join(env.roots.pi, "--work-names--", "2026-04-10T10-00-00-000Z_cleared.jsonl"), [
    { type: "session", version: 3, id: "pi-cleared", timestamp: at(30), cwd: "/work/names" },
    piLine(30, { type: "session_info", name: "A name" }),
    piLine(31, { type: "message", message: { role: "user", content: "Which bin is full?" } }),
    piLine(32, { type: "session_info", name: "" }),
  ]);
  env.store.syncSessions(env.roots);
  const listed = env.store.searchSessions({ limit: 50 });
  assert.ok(listed.mode === "sessions");
  const byCwd = (cwd: string) => listed.sessions.filter((s) => s.cwd === cwd).map((s) => s.title);
  assert.deepEqual(byCwd("/work/orchard"), ["Quince grafting plan"], "the user's title, whitespace collapsed");
  assert.deepEqual(byCwd("/work/compost"), ["Compost rota, weekly"], "pi's latest session name");
  assert.deepEqual(byCwd("/work/names"), ["Which bin is full?"], "an empty name clears pi's");
  assert.deepEqual(byCwd("/work/medlar"), ["Prune the medlar"], "Codex gives no title");
  const others = listed.sessions.filter((s) => s.cwd === "/work/titles");
  // A generated title is cut at 200 bytes like any title, and shown with the mark of a cut title.
  const long = "Very long generated title ".repeat(12).trim().slice(0, 200).trim();
  assert.deepEqual(
    others.map((s) => s.title).sort(),
    [`${long}…`, "First sentence of none", "Generated later", "The latest generated title"].sort(),
  );
});

test("failed results and web-lookup results are kept at their own place, found only with every role or role tool", (t) => {
  const env = setUp(t);
  writeSessions(env);
  env.store.syncSessions(env.roots);
  const claude = entriesOf(env, idOf(env, CLAUDE));
  assert.deepEqual(
    claude.map((row) => [row.ordinal, row.role, row.origin]),
    [
      [0, "user", null],
      [1, "assistant", null],
      [2, "tool", null],
      [3, "tool", null],
      [4, "tool", "result"],
      [5, "tool", null],
      [6, "tool", "result-error"],
      [7, "assistant", "summary"],
      [8, "assistant", null],
    ],
  );
  assert.deepEqual(claude[4], { ordinal: 4, role: "tool", origin: "result", text: WEB.slice(0, 4096), cut: 1 });
  assert.deepEqual(claude[6], {
    ordinal: 6,
    role: "tool",
    origin: "result-error",
    text: `${FAIL.slice(0, 1536)}\n…\n${FAIL.slice(-512)}`,
    cut: 1,
  });
  assert.deepEqual(
    entriesOf(env, idOf(env, CODEX)).map((row) => [row.role, row.origin, row.text]),
    [
      ["user", null, "Prune the medlar"],
      ["tool", null, 'shell {"command":["make","prune"]}'],
      [
        "tool",
        "result-error",
        "Chunk ID: 1a\nWall time: 0.1000 seconds\nProcess exited with code 2\nOutput:\nprune failed: medlarword missing",
      ],
      ["tool", null, 'shell {"command":["make","list"]}'],
      ["tool", null, "exec await tools.prune()"],
      ["tool", "result-error", "Script failed\nscriptword: prune is not a function"],
      ["tool", null, 'web_search {"type":"search","query":"medlar bletting","queries":["medlar bletting"]}'],
      ["assistant", "summary", "Codex summary: medlars need bletting before eating (codexsummaryword)."],
      ["assistant", null, "Done pruning."],
    ],
  );
  assert.deepEqual(
    entriesOf(env, idOf(env, PI)).map((row) => [row.role, row.origin]),
    [
      ["user", null],
      ["tool", null],
      ["tool", "result-error"],
      ["assistant", "summary"],
      ["assistant", "summary"],
      ["assistant", null],
    ],
  );
  for (const [word, harness, entry, error] of [
    ["rootstockword", "claude", 4, undefined],
    ["tailword", "claude", 6, true],
    ["headword", "claude", 6, true],
    ["medlarword", "codex", 2, true],
    ["scriptword", "codex", 5, true],
    ["pierrorword", "pi", 2, true],
  ] as const) {
    assert.deepEqual(hits(env.store, [word], "dialogue"), [], `${word} is not dialogue`);
    const shown = { role: "result", origin: undefined, error, at: entry, harness };
    assert.deepEqual(firstHit(env.store, word, "tool"), shown, `${word} with role tool`);
    assert.deepEqual(firstHit(env.store, word), shown, `${word} with every role`);
  }
  assert.deepEqual(firstHit(env.store, "bletting", "tool"), {
    role: "tool",
    origin: undefined,
    error: undefined,
    at: 6,
    harness: "codex",
  });
  // What is not kept is not found: the middle and the end past the cuts, and results that neither failed nor looked up.
  for (const word of ["middleword", "webtailword", "listingword", "okword"])
    assert.deepEqual(hits(env.store, [word]), [], word);
});

/** Each item of a read as [at, role, error, the first characters of its text, cut]. */
function shape(items: readonly SessionItem[]): unknown[] {
  return items.map((item) => [item.at, item.role, item.error ?? false, head(item.text), item.cut]);
}

const head = (text: string): string => text.slice(0, 24);

test("a read with results shows one result per call from the source, one without shows the kept excerpt", (t) => {
  const env = setUp(t);
  writeSessions(env);
  env.store.syncSessions(env.roots);
  const session = idOf(env, CLAUDE);
  const plain = env.store.readSession({ session, whole: true });
  assert.deepEqual(shape(plain.items), [
    [0, "user", false, head("How do we graft the quince onto the pear stock?"), false],
    [1, "assistant", false, "Let me look that up.", false],
    [2, "tool", false, "WebSearch query: quince ", false],
    [3, "tool", false, "Bash command: ls /orchar", false],
    [4, "result", false, "Results for quince pear ", "retained"],
    [5, "tool", false, "Bash command: graft --ch", false],
    [6, "result", true, "Error: graft failed head", "retained"],
    [7, "assistant", false, "This session is being co", false],
    [8, "assistant", false, "Picking up from the summ", false],
  ]);
  const sourced = env.store.readSession({ session, whole: true, results: true });
  assert.deepEqual(shape(sourced.items), [
    [0, "user", false, head("How do we graft the quince onto the pear stock?"), false],
    [1, "assistant", false, "Let me look that up.", false],
    [2, "tool", false, "WebSearch query: quince ", false],
    [3, "tool", false, "Bash command: ls /orchar", false],
    [null, "result", false, "bed-one bed-two listingw", false],
    [4, "result", false, "Results for quince pear ", false],
    [5, "tool", false, "Bash command: graft --ch", false],
    [6, "result", true, "Error: graft failed head", false],
    [7, "assistant", false, "This session is being co", false],
    [8, "assistant", false, "Picking up from the summ", false],
  ]);
  assert.equal(sourced.items[5]?.text, WEB, "the whole result from the source, in place of the kept 4 KB");
  assert.equal(sourced.items[7]?.text, FAIL);
  // A read around the kept result alone, its call outside the window, still shows it once, from the source.
  const around = env.store.readSession({ session, at: 6, before: 0, after: 0, results: true });
  assert.deepEqual(shape(around.items), [[6, "result", true, "Error: graft failed head", false]]);
  // Paging with next shows each result once at any budget.
  for (const maxBytes of [4096, 6000, 9000]) {
    const seen: unknown[] = [];
    let from: number | null = 0;
    for (let round = 0; from !== null && round < 40; round++) {
      const page = env.store.readSession({ session, from, results: true, maxBytes });
      seen.push(...page.items.map((item) => [item.at, item.role]));
      from = page.next;
    }
    assert.deepEqual(
      seen,
      sourced.items.map((item) => [item.at, item.role]),
      `pages of ${maxBytes}`,
    );
  }
  // Codex marks no failure; its failed command now carries error from its exit code, read from the source too.
  const codex = env.store.readSession({ session: idOf(env, CODEX), whole: true, results: true });
  assert.deepEqual(
    codex.items.filter((item) => item.role === "result").map((item) => [item.at, item.error ?? false]),
    [
      [2, true],
      [null, false],
      [5, true],
    ],
  );
});

// Two successes on one results line, an ordinary one first and a web lookup's (kept) after it: a read whose window
// starts after both calls cannot tell them apart by their calls, and still shows the web lookup's result in the kept
// entry's place, never the other one.
test("a kept web result keeps its place when a read starts after the calls of a shared results line", (t) => {
  const env = setUp(t);
  writeLines(join(env.roots.claude, CLAUDE_FILE), [
    claudeLine(0, "user", "Check the graft notes and the web."),
    claudeLine(1, "assistant", [
      use("r1", "Read", { file_path: "/orchard/notes.md" }),
      use("w1", "WebFetch", { url: "https://example.org/graft" }),
    ]),
    claudeLine(2, "user", [toolResult("r1", "the notes file readword"), toolResult("w1", WEB)]),
    claudeLine(3, "assistant", [{ type: "text", text: "Both read." }]),
  ]);
  env.store.syncSessions(env.roots);
  const session = idOf(env, CLAUDE);
  assert.deepEqual(
    entriesOf(env, session).map((row) => [row.ordinal, row.role, row.origin]),
    [
      [0, "user", null],
      [1, "tool", null],
      [2, "tool", null],
      [3, "tool", "result"],
      [4, "assistant", null],
    ],
  );
  for (const query of [{ from: 3 }, { at: 3, before: 0, after: 0 }, { whole: true }]) {
    const items = env.store.readSession({ session, results: true, ...query }).items;
    const kept = items.find((item) => item.at === 3);
    assert.equal(kept?.text, WEB, JSON.stringify(query));
    assert.equal(items.filter((item) => item.text === WEB).length, 1, `${JSON.stringify(query)}: shown once`);
  }
});

/** Made-up tokens of each shape, built here so that no complete token appears in the repository. */
const TOKENS = {
  sk: ["s", "k-proj-", "Ab3dEf6hIj9kLm2nOp5qRs8tUv"].join(""),
  github: ["gh", "p_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join(""),
  githubPat: ["github", "_pat_", "11ABCDEFG0123456789_abcdefghijklmnop"].join(""),
  slack: ["xo", "xb-", "1234567890-abcdefghij"].join(""),
  aws: ["AK", "IA", "ABCDEFGHIJ234567"].join(""),
  google: ["AI", "za", "SyA-1234567890abcdefghijklmnopqrstu"].join(""),
  pem: ["-----BEGIN ", "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0abc\n-----END ", "RSA PRIVATE KEY-----"].join(""),
  bearer: ["Bear", "er ", "eyJhbGciOiJIUzI1NiJ9.e30.abc123def456"].join(""),
};
const HASH = "3f786850e387550fdab836ed7e6dc881de23001b";
const UUID = "550e8400-e29b-41d4-a716-446655440000";

test("known token shapes are redacted in every retained text; hex hashes and UUIDs are not", async (t) => {
  const { redactTokens } = (await import("../../packages/core/src/session-files.ts")) as unknown as {
    redactTokens: (text: string, counts?: Map<string, number>) => string;
  };
  for (const [name, token] of Object.entries(TOKENS)) {
    const expected = name === "bearer" ? "Bearer [redacted]" : "[redacted]";
    assert.equal(redactTokens(`before ${token} after`), `before ${expected} after`, name);
  }
  const counts = new Map<string, number>();
  redactTokens(`${TOKENS.sk} ${TOKENS.sk} ${TOKENS.aws}`, counts);
  assert.deepEqual(Object.fromEntries(counts), { sk: 2, aws: 1 });
  const plain = `commit ${HASH} in ${UUID}; sk-learn ask-later disk-usage-report task-ABCDEFGHIJKLMNOPQRSTUV AKIAshort Bearer token`;
  assert.equal(redactTokens(plain), plain, "ordinary hashes, ids and words stay");
  assert.equal(redactTokens(`${TOKENS.pem.slice(0, 50)}`), "[redacted]", "an unterminated key block to the end");

  const env = setUp(t);
  writeLines(join(env.roots.claude, CLAUDE_FILE), [
    claudeLine(0, "user", `Use the key ${TOKENS.sk} for the orchard api`),
    claudeLine(1, "assistant", [
      use("k1", "Bash", { command: `curl -H "Authorization: ${TOKENS.bearer}" https://orchard.example/${HASH}` }),
    ]),
    claudeLine(2, "user", [toolResult("k1", `denied for ${TOKENS.github} and ${TOKENS.aws} (${UUID})`, true)]),
  ]);
  env.store.syncSessions(env.roots);
  assert.deepEqual(
    entriesOf(env, idOf(env, CLAUDE)).map((row) => row.text),
    [
      "Use the key [redacted] for the orchard api",
      `Bash {"command":"curl -H \\"Authorization: Bearer [redacted]\\" https://orchard.example/${HASH}"}`,
      `denied for [redacted] and [redacted] (${UUID})`,
    ],
    "what the user said and tool text are redacted alike",
  );
});

/** Made-up tokens of two shapes, plainly fake, built in pieces so that no complete token appears in the repository. */
const FAKE = { github: ["gh", "p_", "FAKE".repeat(9)].join(""), aws: ["AK", "IA", "FAKE".repeat(4)].join("") };
const LONG_CALL = `deploy --token ${FAKE.github} ${"--flag ".repeat(400)}--key ${FAKE.aws}`;
const LONG_FAILURE = `Error: denied ${FAKE.github}\n${"trace line\n".repeat(200)}${FAKE.aws}\n${"trace line\n".repeat(200)}end`;
const LONG_PASTE = `${"Pasted log line. ".repeat(2000)}${FAKE.aws} userendword`;

/**
 * Entries 0 user and 1 assistant naming both tokens, 2 a call longer than the 2 KB kept with a token past that cut, 3 a
 * call whose ordinary result names a token (not kept), 4 the first call's failure, kept as its head and tail with a
 * token only in its middle, 5 an answer, 6 a user message past the 32 KB kept with a token past that cut.
 */
function tokenLines(): unknown[] {
  return [
    claudeLine(0, "user", `My keys are ${FAKE.github} and ${FAKE.aws}`),
    claudeLine(1, "assistant", [
      { type: "text", text: `I will not repeat ${FAKE.aws}.` },
      use("d1", "Bash", { command: LONG_CALL }),
      use("c1", "Bash", { command: "check" }),
    ]),
    claudeLine(2, "user", [toolResult("d1", LONG_FAILURE, true), toolResult("c1", `listing ${FAKE.aws} ok`)]),
    claudeLine(3, "assistant", [{ type: "text", text: "Done." }]),
    claudeLine(4, "user", LONG_PASTE),
  ];
}

// What a read takes from the source file is redacted as the retained copy is: a tool call's whole text, a kept result's
// whole output, a result shown under its call, and an entry cut when it was kept, read whole from the source.
test("a read redacts all it takes from the source as retention does, what was said included", (t) => {
  const env = setUp(t);
  writeLines(join(env.roots.claude, CLAUDE_FILE), tokenLines());
  env.store.syncSessions(env.roots);
  const session = idOf(env, CLAUDE);
  const tokens = Object.values(FAKE);
  const holds = (text: string) => tokens.filter((token) => text.includes(token)).length;
  const kept = entriesOf(env, session);
  assert.deepEqual(
    kept.map((row) => [row.ordinal, row.role, row.origin, row.cut, holds(row.text), row.text.includes("[redacted]")]),
    [
      [0, "user", null, 0, 0, true],
      [1, "assistant", null, 0, 0, true],
      [2, "tool", null, 1, 0, true],
      [3, "tool", null, 0, 0, false],
      [4, "tool", "result-error", 1, 0, true],
      [5, "assistant", null, 0, 0, false],
      [6, "user", null, 1, 0, false],
    ],
    "the retained copy: every text redacted, the token past each cut not kept",
  );
  /** Each item as [at, role, tokens it holds, [redacted] marks it holds]. */
  const view = (query: object) =>
    env.store
      .readSession({ session, ...query })
      .items.map((item) => [item.at, item.role, holds(item.text), item.text.split("[redacted]").length - 1]);
  assert.deepEqual(view({ whole: true, results: true }), [
    [0, "user", 0, 2],
    [1, "assistant", 0, 1],
    [2, "tool", 0, 2],
    [3, "tool", 0, 0],
    [null, "result", 0, 1],
    [4, "result", 0, 2],
    [5, "assistant", 0, 0],
    [6, "user", 0, 1],
  ]);
  // The whole call and the kept result's whole output, each read where at names it.
  assert.deepEqual(view({ at: 2, before: 0, after: 0, results: true }), [[2, "tool", 0, 2]]);
  assert.deepEqual(view({ at: 4, before: 0, after: 0, results: true }), [[4, "result", 0, 2]]);
  // The user entry cut when it was kept, read whole from the source with and without results.
  const maxBytes = Buffer.byteLength(LONG_PASTE);
  for (const results of [false, true]) {
    const item = env.store.readSession({ session, at: 6, before: 0, after: 0, results, maxBytes }).items[0];
    assert.ok(
      item?.text === LONG_PASTE.replace(FAKE.aws, "[redacted]"),
      `results: ${results}: the whole message, its token redacted`,
    );
  }
});

/** Made-up tokens of the shapes beside TOKENS, in pieces as there; each prefix is one a real service gives. */
const MORE_TOKENS = {
  githubServer: ["gh", "s_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join(""),
  githubUser: ["gh", "u_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join(""),
  githubRefresh: ["gh", "r_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join(""),
  npm: ["np", "m_", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"].join(""),
  stripe: ["sk", "_live_", "51AbCdEfGhIjKlMnOpQrStUvWx3yZ9"].join(""),
  stripeRestricted: ["rk", "_live_", "51AbCdEfGhIjKlMnOpQrStUvWx3yZ9"].join(""),
};
const ALL_TOKENS = { ...TOKENS, ...MORE_TOKENS };

/** What a token is redacted to: the token after Bearer only, any other whole. */
const redactedOf = (name: string): string => (name === "bearer" ? "Bearer [redacted]" : "[redacted]");

async function loadRedact(): Promise<(text: string, counts?: Map<string, number>) => string> {
  const module = (await import("../../packages/core/src/session-files.ts")) as unknown as {
    redactTokens: (text: string, counts?: Map<string, number>) => string;
  };
  return module.redactTokens;
}

// Tool arguments are JSON-encoded before they are redacted, so a token that starts a line of a written file follows
// the escape `\n` there; Codex's arguments come JSON-encoded already. Where a token sits must not matter.
test("a token is redacted wherever it sits: at a line's start, after a tab or an escape, inside JSON", async (t) => {
  const redactTokens = await loadRedact();
  const leads = ["", " ", "=", '"', "\n", "\t", "\r\n", "\u0001", "line one\n"];
  for (const [name, token] of Object.entries(ALL_TOKENS)) {
    for (const lead of leads) {
      const raw = `${lead}${token}\nnext line`;
      for (const text of [raw, JSON.stringify(raw), JSON.stringify({ content: raw })]) {
        const redacted = redactTokens(text);
        assert.ok(!redacted.includes(token), `${name} after ${JSON.stringify(lead)} in ${text.slice(0, 12)}…`);
        assert.ok(redacted.includes(redactedOf(name)), `${name} after ${JSON.stringify(lead)}: marked`);
      }
    }
  }

  const env = setUp(t);
  const dotenv = `${TOKENS.sk}\n${TOKENS.github}\n${TOKENS.aws}\n`;
  writeLines(join(env.roots.claude, CLAUDE_FILE), [
    claudeLine(0, "user", "Write the orchard env file"),
    claudeLine(1, "assistant", [
      use("w1", "Write", { file_path: "/work/orchard/.env", content: dotenv }),
      use("b1", "Bash", { command: `cat > .env <<EOF\n${TOKENS.slack}\n${MORE_TOKENS.npm}\nEOF` }),
    ]),
    claudeLine(2, "user", [toolResult("w1", "File created"), toolResult("b1", "")]),
  ]);
  writeLines(join(env.roots.codex, CODEX_FILE), [
    { timestamp: at(10), type: "session_meta", payload: { id: CODEX, cwd: "/work/medlar" } },
    codexItem(11, codexText("user", "Write the medlar env file")),
    codexItem(12, {
      type: "function_call",
      name: "shell",
      arguments: JSON.stringify({
        command: ["bash", "-lc", `cat >.env <<EOF\n${TOKENS.aws}\n\t${TOKENS.google}\nEOF`],
      }),
      call_id: "c1",
    }),
    codexItem(12, { type: "function_call_output", call_id: "c1", output: "Process exited with code 0\nOutput:\n" }),
  ]);
  env.store.syncSessions(env.roots);
  const tokens = Object.values(ALL_TOKENS);
  for (const native of [CLAUDE, CODEX]) {
    const session = idOf(env, native);
    const tools = entriesOf(env, session).filter((row) => row.role === "tool");
    assert.ok(tools.length > 0, `${native}: tool entries kept`);
    for (const row of tools)
      assert.deepEqual(
        tokens.filter((token) => row.text.includes(token)),
        [],
        row.text,
      );
    for (const item of env.store.readSession({ session, whole: true, results: true }).items)
      assert.deepEqual(
        tokens.filter((token) => item.text.includes(token)),
        [],
        `read: ${item.text}`,
      );
  }
  assert.equal(
    entriesOf(env, idOf(env, CLAUDE)).find((row) => row.role === "tool" && row.text.startsWith("Write "))?.text,
    `Write ${JSON.stringify({ file_path: "/work/orchard/.env", content: "[redacted]\n[redacted]\n[redacted]\n" })}`,
  );
});

// A pattern that looks ahead over a run of token characters from every prefix in that run takes quadratic time; a
// long run of one prefix, which tool output can hold, must stay linear for every shape.
test("redaction takes linear time on a long run of any token prefix", async () => {
  const redactTokens = await loadRedact();
  const size = 160 * 1024;
  const prefixes = ["sk-", "\\nsk-", "Bearer ", "ghp_", "github_pat_", "xoxb-", "npm_", "sk_live_", "AKIA", "AIza"];
  for (const prefix of [...prefixes, "-----BEGIN RSA PRIVATE KEY-----", "-----END RSA PRIVATE KEY-----"]) {
    const text = prefix.repeat(Math.ceil(size / prefix.length));
    const started = performance.now();
    redactTokens(text);
    const ms = performance.now() - started;
    assert.ok(ms < 500, `${JSON.stringify(prefix)} × ${text.length / prefix.length}: ${ms.toFixed(0)} ms`);
  }
});

test("GitHub server, user and refresh tokens, npm and Stripe live keys are redacted; ordinary text stays", async () => {
  const redactTokens = await loadRedact();
  const counts = new Map<string, number>();
  for (const [name, token] of Object.entries(MORE_TOKENS))
    assert.equal(redactTokens(`before ${token} after`, counts), "before [redacted] after", name);
  assert.deepEqual(Object.fromEntries(counts), { github: 3, npm: 1, stripe: 2 });
  // Ordinary text with each prefix of MORE_TOKENS and of the GitHub, Slack and key-block shapes already there.
  const plain = [
    "ghs_ ghu_prefix ghr_refresh_token_docs thighs_and_knees",
    "github_pat_prefix",
    `npm_config_registry npm_package_version pnpm_home npm_${"a".repeat(40)}`,
    `sk_live_mode rk_live_ network_live_${"Stream".repeat(6)} desk_live_${"Abc123".repeat(5)}`,
    "xoxo-from-the-whole-orchard-team xoxb-short",
    "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----",
    "-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEAgAAuTANBgkq\n-----END CERTIFICATE-----",
  ].join("\n");
  assert.equal(redactTokens(plain), plain);
  assert.equal(redactTokens(JSON.stringify(plain)), JSON.stringify(plain), "and JSON-encoded");
});

/** Ordinary text about keys that holds none: variables' names, each prefix as a word or a placeholder, a slug. */
const KEY_TALK =
  "Set OPENAI_API_KEY=sk-... and GITHUB_TOKEN first; sk-learn, sk-test, sk-2024 and ask-later are words, a Bearer " +
  "token goes in the header (Bearer <token>), AKIA starts a key id, ghp_ a token, npm_config_cache is a setting, and " +
  "task-runner-2024-edition-final-v2 is a branch.";

// A key said in a conversation is kept nowhere: not in what the user or the assistant said, a program's summary, the
// title the user gave, the one the program generated or the one taken from the first prompt, a resume checkpoint, a
// search answer, a listing or a read, in each of the five programs. Reasoning is not kept at all.
test("a token said in a session of any program is redacted in its entries, summaries, titles and reads", (t) => {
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
  // A day after the files were written, so Antigravity holds back no step as unfinished.
  const store = openStore({ home, now: () => Date.now() + 86_400_000, yieldCheck: false });
  t.after(() => store.close());
  const T = ALL_TOKENS;
  writeLines(join(roots.claude, CLAUDE_FILE), [
    claudeLine(0, "user", `Use ${T.sk} for the orchard api`),
    { type: "custom-title", customTitle: `Orchard ${T.slack}`, sessionId: CLAUDE },
    claudeLine(1, "assistant", [{ type: "text", text: `Stored ${T.github}. ${KEY_TALK}` }]),
    { type: "ai-title", aiTitle: `Keys ${T.aws}`, sessionId: CLAUDE },
    claudeLine(2, "user", `Summary: the key ${T.pem} was set.`, { isCompactSummary: true }),
  ]);
  writeLines(join(roots.codex, CODEX_FILE), [
    { timestamp: at(10), type: "session_meta", payload: { id: CODEX, cwd: "/work/medlar" } },
    codexItem(11, codexText("user", `Deploy with ${T.google}`)),
    codexItem(12, codexText("assistant", `Sent ${T.bearer} upstream.`)),
    {
      timestamp: at(13),
      type: "compacted",
      payload: { message: `Summary: ${T.githubServer}`, replacement_history: [] },
    },
  ]);
  writeLines(join(roots.pi, PI_FILE), [
    { type: "session", version: 3, id: PI, timestamp: at(20), cwd: "/work/compost" },
    piLine(20, { type: "session_info", name: `Compost ${T.githubPat}` }),
    piLine(21, { type: "message", message: { role: "user", content: `Token ${T.githubUser}` } }),
    piLine(22, { type: "message", message: { role: "assistant", content: [{ type: "text", text: T.githubRefresh }] } }),
    piLine(23, { type: "compaction", summary: `Summary: ${T.stripe}`, firstKeptEntryId: "p21", tokensBefore: 9 }),
    piLine(24, { type: "branch_summary", fromId: "p23", summary: `Branch: ${T.stripeRestricted}` }),
  ]);
  const install = join(roots.antigravity, "antigravity-cli");
  const ferret = "a1000000-0000-4000-8000-00000000000a";
  const t0 = Date.UTC(2026, 3, 10, 9);
  writeConversation(join(install, "conversations", `${ferret}.db`), [
    userStep(t0, `Ferret key ${T.sk}`),
    assistantStep(t0 + 60_000, { reply: `Saved ${T.aws}`, reasoning: `Thinking about ${T.npm}` }),
  ]);
  writeSummaries(install, [{ id: ferret, title: `Ferret ${T.github}` }]);
  const e = dshEvents(t0);
  writeDshSession(roots.dsh, { id: "d1000000-0000-4000-8000-00000000000d", createdAt: t0, cwd: "/work/pear" }, [
    [
      e.user(`Pear key ${T.slack}`),
      e.assistant(`Noted ${T.google}. ${KEY_TALK}`),
      e.next("compaction/summary", { compactionId: "k1", summary: [{ type: "text", text: `Summary: ${T.npm}` }] }),
      e.next("session/title", { title: `Pears ${T.sk}`, messageSeqs: [], source: { kind: "user" } }),
    ],
  ]);
  store.syncSessions(roots);

  const tokens = Object.values(T);
  const held = (text: string): string[] => tokens.filter((token) => text.includes(token));
  using db = new DatabaseSync(join(home, "truth", "sessions.db"), { readOnly: true });
  const rows = db
    .prepare(
      "SELECT s.harness, e.role, e.origin, e.text FROM entries e JOIN sessions s USING(session_key) ORDER BY s.harness, e.ordinal",
    )
    .all()
    .map((row) => ({
      place: `${row.harness} ${row.role}${row.origin ? ` ${row.origin}` : ""}`,
      text: String(row.text),
    }));
  assert.deepEqual(
    rows.filter((row) => held(row.text).length > 0).map((row) => row.place),
    [],
    "no entry holds a token",
  );
  assert.deepEqual(
    rows.filter((row) => row.text.includes("[redacted]")).map((row) => row.place),
    [
      "antigravity user",
      "antigravity assistant",
      "claude user",
      "claude assistant",
      "claude assistant summary",
      "codex user",
      "codex assistant",
      "codex assistant summary",
      "dsh user",
      "dsh assistant",
      "dsh assistant summary",
      "pi user",
      "pi assistant",
      "pi assistant summary",
      "pi assistant summary",
    ],
  );
  assert.deepEqual(
    rows.filter((row) => row.text.includes(KEY_TALK)).map((row) => row.place),
    ["claude assistant", "dsh assistant"],
    "ordinary text about keys stays as said",
  );
  assert.deepEqual(
    Object.fromEntries(
      db
        .prepare("SELECT harness, title FROM sessions")
        .all()
        .map((row) => [row.harness, row.title]),
    ),
    {
      antigravity: "Ferret [redacted]",
      claude: "Orchard [redacted]",
      codex: "Deploy with [redacted]",
      dsh: "Pears [redacted]",
      pi: "Compost [redacted]",
    },
  );
  const checkpoints = db.prepare("SELECT title FROM session_prefixes WHERE title IS NOT NULL").all();
  assert.ok(
    checkpoints.some(
      (row) => row.title === JSON.stringify({ user: "Orchard [redacted]", generated: "Keys [redacted]" }),
    ),
    "the checkpoint keeps both titles redacted",
  );
  assert.deepEqual(
    checkpoints.flatMap((row) => held(String(row.title))),
    [],
    "no checkpoint holds a token",
  );

  const listed = store.searchSessions({});
  assert.equal(listed.mode, "sessions");
  if (listed.mode === "sessions") {
    assert.equal(listed.sessions.length, 5);
    assert.deepEqual(
      listed.sessions.flatMap((session) => held(session.title)),
      [],
      "no listed title holds a token",
    );
  }
  for (const token of tokens) {
    const found = store.searchSessions({ queries: [token] });
    assert.equal(found.mode, "hits");
    if (found.mode === "hits")
      assert.deepEqual(
        found.hits.flatMap((hit) => held(`${hit.title} ${hit.excerpt}`)),
        [],
        `a search for ${token}`,
      );
  }
  const marked = store.searchSessions({ queries: ["redacted"], limit: 20 });
  assert.equal(marked.mode, "hits");
  if (marked.mode === "hits")
    assert.deepEqual(
      new Set(marked.hits.map((hit) => hit.harness)),
      new Set(Object.keys(roots)),
      "the marks are indexed",
    );
  for (const row of db.prepare("SELECT id FROM sessions").all()) {
    for (const results of [false, true]) {
      const read = store.readSession({ session: String(row.id), whole: true, results });
      assert.deepEqual([read.title, ...read.items.map((item) => item.text)].flatMap(held), [], `read ${row.id}`);
    }
  }
});

test("a resumed parse of a grown file equals a full parse: entries, origins and title", (t) => {
  const env = setUp(t);
  const path = join(env.roots.claude, CLAUDE_FILE);
  const lines = claudeLines();
  // The first part ends while the web search waits for its result: no checkpoint, so the next sync parses in full.
  writeLines(path, lines.slice(0, 3));
  env.store.syncSessions(env.roots);
  const checkpoint = () => {
    using db = new DatabaseSync(env.truth, { readOnly: true });
    const row = db.prepare("SELECT title FROM session_prefixes WHERE id = ?").get(idOf(env, CLAUDE));
    return row === undefined ? undefined : row.title;
  };
  assert.equal(checkpoint(), undefined, "no checkpoint while a web lookup waits for its result");
  writeLines(path, lines.slice(0, 8));
  env.store.syncSessions(env.roots);
  assert.equal(checkpoint(), JSON.stringify({ user: "Quince grafting plan", generated: "Grafting quince onto pear" }));
  // Grown by a line of each title kind and a summary: resumed from the checkpoint.
  writeLines(path, [
    ...lines,
    { type: "ai-title", aiTitle: "A newer generated title", sessionId: CLAUDE },
    claudeLine(8, "user", "And the medlar?"),
    { type: "custom-title", customTitle: "Quince and medlar", sessionId: CLAUDE },
  ]);
  env.store.syncSessions(env.roots);
  const resumed = { entries: entriesOf(env, idOf(env, CLAUDE), true), title: titleOf(env, idOf(env, CLAUDE)) };
  assert.equal(resumed.title, "Quince and medlar");
  const fresh = setUp(t);
  cpSync(join(env.root, "agents"), join(fresh.root, "agents"), { recursive: true, preserveTimestamps: true });
  fresh.store.syncSessions(fresh.roots);
  assert.deepEqual(resumed, {
    entries: entriesOf(fresh, idOf(fresh, CLAUDE), true),
    title: titleOf(fresh, idOf(fresh, CLAUDE)),
  });
});

test("a resumed parse takes the titles of the parsed prefix from its checkpoint", (t) => {
  const env = setUp(t);
  const path = join(env.roots.claude, CLAUDE_FILE);
  writeLines(path, claudeLines());
  env.store.syncSessions(env.roots);
  {
    using db = new DatabaseSync(env.truth);
    db.prepare("UPDATE session_prefixes SET title = ? WHERE id = ?").run(
      JSON.stringify({ generated: "Kept in the checkpoint" }),
      idOf(env, CLAUDE),
    );
  }
  writeLines(path, [...claudeLines(), claudeLine(9, "user", "One more question")]);
  env.store.syncSessions(env.roots);
  assert.equal(titleOf(env, idOf(env, CLAUDE)), "Kept in the checkpoint", "resumed, not parsed again");
});

/**
 * Turns truth/sessions.db into what the code of the previous revision collected from the same files: no entry of the
 * kinds this revision added (summaries, kept results, Codex web searches), ordinals and parts renumbered without them,
 * the first user sentence as title, revision s1, no origin and no title in the checkpoints.
 */
function asPreviousRevision(env: Env): void {
  using db = new DatabaseSync(env.truth);
  db.exec(`DELETE FROM entries WHERE origin IS NOT NULL OR (role = 'tool' AND text LIKE 'web\\_search %' ESCAPE '\\')`);
  for (const session of db.prepare("SELECT session_key FROM sessions").all()) {
    const key = Number(session.session_key);
    const rows = db.prepare("SELECT entry_id, line_start FROM entries WHERE session_key = ? ORDER BY ordinal").all(key);
    const parts = new Map<number, number>();
    rows.forEach((row, ordinal) => {
      const line = Number(row.line_start);
      const part = parts.get(line) ?? 0;
      parts.set(line, part + 1);
      db.prepare("UPDATE entries SET ordinal = ?, part = ? WHERE entry_id = ?").run(
        -1 - ordinal,
        part,
        Number(row.entry_id),
      );
    });
    db.prepare("UPDATE entries SET ordinal = -1 - ordinal WHERE session_key = ?").run(key);
    const first = db
      .prepare("SELECT text FROM entries WHERE session_key = ? AND role = 'user' ORDER BY ordinal LIMIT 1")
      .get(key);
    db.prepare("UPDATE sessions SET entries = ?, title = ? WHERE session_key = ?").run(
      rows.length,
      String(first?.text ?? ""),
      key,
    );
  }
  db.exec("UPDATE files SET parser_rev = 's1'; ALTER TABLE session_prefixes DROP COLUMN title;");
  rmSync(join(env.home, "derived", "sessions.db"), { force: true });
}

test("a store collected at the previous revision is collected again once and loses no entry", (t) => {
  const env = setUp(t);
  writeSessions(env);
  const gone = join(env.roots.codex, "2026/04/11/rollout-gone.jsonl");
  writeLines(gone, [
    { timestamp: at(40), type: "session_meta", payload: { id: "gone", cwd: "/work/gone" } },
    codexItem(41, codexText("user", "A session whose file the program deleted")),
  ]);
  const shortened = join(env.roots.pi, "--work-short--", "2026-04-11T09-00-00-000Z_short.jsonl");
  const shortLines = [
    { type: "session", version: 3, id: "short", timestamp: at(50), cwd: "/work/short" },
    piLine(51, { type: "message", message: { role: "user", content: "First question" } }),
    piLine(52, { type: "message", message: { role: "assistant", content: [{ type: "text", text: "First answer" }] } }),
    piLine(53, { type: "compaction", summary: "short summary", firstKeptEntryId: "p51", tokensBefore: 10 }),
  ];
  writeLines(shortened, shortLines);
  env.store.syncSessions(env.roots);
  const current = new Map(
    [CLAUDE, CODEX, PI].map((native) => [
      native,
      { entries: entriesOf(env, idOf(env, native), true), title: titleOf(env, idOf(env, native)) },
    ]),
  );
  env.store.close();
  asPreviousRevision(env);
  const previous = new Map(
    [CLAUDE, CODEX, PI, "gone", "short"].map((native) => [native, entriesOf(env, idOf(env, native))]),
  );
  rmSync(gone);
  // The pi file loses its last two lines: a shorter parse that must not replace the retained copy.
  writeLines(shortened, shortLines.slice(0, 2));
  const goneRows = (() => {
    using db = new DatabaseSync(env.truth, { readOnly: true });
    const id = idOf(env, "gone");
    return JSON.stringify([
      db.prepare("SELECT * FROM files WHERE id = ?").get(id),
      db.prepare("SELECT * FROM sessions WHERE id = ?").get(id),
      entriesOf(env, id),
    ]);
  })();
  env.store = openStore({ home: env.home, now: () => NOW, yieldCheck: false });

  assert.deepEqual(env.store.syncSessions(env.roots), { files: 4, parsed: 4, removed: 1, unchanged: 0, missing: [] });
  for (const native of [CLAUDE, CODEX, PI]) {
    const now = { entries: entriesOf(env, idOf(env, native), true), title: titleOf(env, idOf(env, native)) };
    assert.deepEqual(now, current.get(native), `${native} is as a fresh collection gives it`);
    const older = (previous.get(native) ?? []).map((row) => [row.role, row.text]);
    const kept = now.entries
      .filter((row) => row.origin === null && !row.text.startsWith("web_search "))
      .map((row) => [row.role, row.text]);
    assert.deepEqual(kept, older, `${native} keeps every entry it had, in order, with the same text`);
  }
  const short = entriesOf(env, idOf(env, "short"));
  assert.deepEqual(short, previous.get("short"), "a shortened source does not replace its retained copy");
  {
    using db = new DatabaseSync(env.truth, { readOnly: true });
    const id = idOf(env, "gone");
    const now = JSON.parse(
      JSON.stringify([
        db.prepare("SELECT * FROM files WHERE id = ?").get(id),
        db.prepare("SELECT * FROM sessions WHERE id = ?").get(id),
        entriesOf(env, id),
      ]),
    );
    const before = JSON.parse(goneRows);
    assert.deepEqual({ ...now[0], gone_ms: null }, before[0], "a gone source is only marked gone");
    assert.deepEqual(now.slice(1), before.slice(1), "and loses nothing");
  }
  assert.deepEqual(env.store.syncSessions(env.roots), { files: 4, parsed: 0, removed: 0, unchanged: 4, missing: [] });
  assert.ok(readFileSync(join(env.roots.claude, CLAUDE_FILE), "utf8").length > 0);
});
