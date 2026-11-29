// Pins what store.syncSessions retains for every synthetic session fixture in the repository (tests/fixtures/sessions,
// tests/fixtures/codex-child.jsonl and tests/fixtures/sessions-thirty) and for edge-case files written here: every
// row and the schema of truth/sessions.db, the index ranges of derived/sessions.db, sessionStatus, sessionRoots, the
// answers of fixed searchSessions and readSession calls, and the refusals. The expectations in
// tests/fixtures/session-outputs.json are recorded outputs, not hand-derived ones: a change to them changes what every
// store retains or answers, so it needs a parser revision or a specification, not an edit to that file. A new agent
// changes only its own records: its status row, its root, the `harness must be one of …` message and what its
// fixtures add.
// Uses only the public core entry and reads the databases with plain SQL; values that differ between machines or runs
// (the temporary directory, file identity stamps, the index revision) are replaced by fixed markers.
import assert from "node:assert/strict";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  openStore,
  type SessionRoots,
  type SessionSearchQuery,
  type Store,
  StoreError,
  sessionRoots,
} from "../../packages/core/src/index.ts";
import {
  assistantStep,
  otherStep,
  repeatStep,
  toolStep,
  userStep,
  writeConversation,
  writeSummaries,
} from "./antigravity-fixtures.ts";
import { batchText, events, frame, writeSession } from "./dsh-fixtures.ts";
import { fixtures, newStore, tempDir } from "./store-helpers.ts";

const PINS = join(fixtures, "session-outputs.json");
const THIRTY = join(fixtures, "sessions-thirty");

/** Fixed clock for the store, and fixed modification time for every source, so mtime-derived times are fixed too. */
const NOW = Date.UTC(2026, 4, 1);
const MTIME = new Date(Date.UTC(2026, 3, 30));

/** Every agent; the first three as the repository's session fixtures lay out their directories. */
const AGENTS = ["claude", "codex", "pi", "antigravity", "dsh"] as const;

/** The agents whose made-up sessions are files kept in the repository (tests/fixtures/sessions, sessions-thirty). */
const LINE_AGENTS = ["claude", "codex", "pi"] as const;

/** Made-up Antigravity conversations, written by antigravity-fixtures.ts at test time. */
const AGY_MAIN = "a9000000-0000-4000-8000-000000000001";
const AGY_CHILD = "a9000000-0000-4000-8000-000000000002";
/** Their working directory, given to Antigravity as this platform's file URI of it, and as the reader gives it back. */
const AGY_CWD = "/synthetic/edge";
const AGY_WORKSPACE = pathToFileURL(AGY_CWD).href;
const AGY_CWD_HERE = fileURLToPath(AGY_WORKSPACE);

/** Made-up dsh sessions, written by dsh-fixtures.ts at test time. */
const DSH_MAIN = "made-up-dsh-main";
const DSH_CHILD = "made-up-dsh-child";

/** Native ids in tests/fixtures/sessions. */
const CLAUDE_NATIVE = "1f0e2d3c-0000-4000-8000-000000000001";
const CODEX_NATIVE = "2c0e2d3c-0000-4000-8000-000000000002";
const PI_NATIVE = "3c0e2d3c-0000-4000-8000-000000000003";

/** One more byte than a line may have (session-files.ts's MAX_LINE_BYTES), so the line is skipped as huge. */
const HUGE_LINE_BYTES = 32 * 1024 * 1024 + 1;

/**
 * Environment that puts each agent's session directory under root the way tests/fixtures/sessions lays them out;
 * Antigravity has no variable, so its directory is <home>/.gemini.
 */
function agentEnv(root: string): Record<string, string> {
  return {
    CLAUDE_CONFIG_DIR: join(root, "agents", "claude"),
    CODEX_HOME: join(root, "agents", "codex"),
    PI_CODING_AGENT_DIR: join(root, "agents", "pi", "agent"),
    DSH_HOME: join(root, "agents", "dsh"),
  };
}

/** Writes JSON lines; `tail` is appended without a newline, as a writer that has not finished its last line leaves it. */
function writeLines(path: string, lines: readonly unknown[], tail = ""): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n${tail}`,
  );
}

/** Sets every file and directory under dir to MTIME. */
function fixTimes(dir: string): void {
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    utimesSync(join(dir, name), MTIME, MTIME);
  }
}

/** A line of HUGE_LINE_BYTES letters: never parsed, counted as huge. */
const hugeLine = (): string => "x".repeat(HUGE_LINE_BYTES);

/**
 * Edge-case files for each agent beside the repository fixtures: an unknown line type, a broken line, an oversized line,
 * a half-written last line, user entries that start with Claude Code's local-command markers (hidden only for Claude
 * Code), a second Codex child that loses its source later, a Codex child known only from turn_context, a Claude Code
 * file nested deeper than a main session, and files the name filters exclude.
 */
function writeEdgeFiles(roots: SessionRoots): void {
  const at = (minute: number): string => new Date(Date.UTC(2026, 3, 1, 9, minute)).toISOString();
  const claudeUser = (minute: number, content: string) => ({
    type: "user",
    sessionId: "ed000000-0000-4000-8000-000000000001",
    cwd: "/synthetic/edge",
    timestamp: at(minute),
    message: { role: "user", content },
  });
  writeLines(
    join(roots.claude, "-synthetic-edge", "ed000000-0000-4000-8000-000000000001.jsonl"),
    [
      claudeUser(0, "<command-name>/model</command-name>\n<command-message>hiddenword</command-message>"),
      claudeUser(1, "Edgeword question about the claude ferret"),
      claudeUser(2, " \t<local-command-stdout>hiddenword output</local-command-stdout>"),
      { type: "brand-new-kind", value: 1 },
      '{"type": "user", "message": broken',
      hugeLine(),
      claudeUser(3, "<local-command-caveat>hiddenword caveat</local-command-caveat>"),
      claudeUser(4, "<other-tag>hiddenword is shown here</other-tag>"),
      {
        type: "assistant",
        sessionId: "ed000000-0000-4000-8000-000000000001",
        timestamp: at(5),
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Edgeword answer" },
            { type: "tool_use", id: "t1", name: "Read", input: { path: "edge.md" } },
          ],
        },
      },
      {
        type: "user",
        sessionId: "ed000000-0000-4000-8000-000000000001",
        timestamp: at(6),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "edge result text" }] },
      },
    ],
    '{"type": "user", "message": {"role": "user", "content": "half-written edgeword',
  );
  writeLines(join(roots.claude, "-Users-me-bikes", "extra", "deep.jsonl"), [
    claudeUser(7, "A file nested deeper than a main session, with no subagent name"),
  ]);
  writeFileSync(join(roots.claude, "-Users-me-bikes", "notes.txt"), "not a session\n");
  writeLines(
    join(roots.codex, "rollout-edge.jsonl"),
    [
      { timestamp: at(10), type: "session_meta", payload: { id: "codex-edge", cwd: "/synthetic/edge" } },
      {
        timestamp: at(11),
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<command-name>hiddenword kept for codex" }],
        },
      },
      { timestamp: at(12), type: "brand-new-kind", payload: {} },
      hugeLine(),
      {
        timestamp: at(13),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Edgeword codex answer" }],
        },
      },
    ],
    '{"timestamp": "2026-04-01T09:14:00.000Z", "type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "half edgeword',
  );
  writeLines(join(roots.codex, "rollout-child-two.jsonl"), [
    { type: "session_meta", payload: { id: "child-two", parent_thread_id: CODEX_NATIVE } },
    {
      type: "response_item",
      timestamp: at(15),
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "secondneedle" }] },
    },
  ]);
  writeLines(join(roots.codex, "rollout-turn-child.jsonl"), [
    { type: "session_meta", payload: { id: "turn-child", cwd: "/synthetic/edge" } },
    { type: "turn_context", payload: { cwd: "/synthetic/edge", parent_thread_id: CODEX_NATIVE } },
    {
      type: "response_item",
      timestamp: at(16),
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "turnneedle" }] },
    },
  ]);
  cpSync(join(fixtures, "codex-child.jsonl"), join(roots.codex, "child-without-prefix.jsonl"));
  writeLines(
    join(roots.pi, "--synthetic-edge--", "2026-04-01T09-20-00-000Z_pe000000.jsonl"),
    [
      { type: "session", version: 3, id: "pi-edge", timestamp: at(20), cwd: "/synthetic/edge" },
      {
        type: "message",
        id: "e1",
        timestamp: at(21),
        message: { role: "user", content: [{ type: "text", text: "<command-name>hiddenword kept for pi" }] },
      },
      { type: "brand-new-kind", id: "x" },
      '{"type": "message", broken',
      hugeLine(),
      {
        type: "message",
        id: "e2",
        timestamp: at(22),
        message: { role: "assistant", content: [{ type: "text", text: "Edgeword pi answer" }] },
      },
    ],
    '{"type": "message", "id": "e3", "message": {"role": "user", "content": "half edgeword',
  );
  writeFileSync(join(roots.pi, "--synthetic-edge--", "old.jsonl.bak"), "{}\n");
}

/**
 * An Antigravity install beside the line agents' fixtures: a conversation with a step of each kind the reader maps or
 * skips, its child, and a conversation without steps, with the install's summary database.
 */
function writeAntigravity(roots: SessionRoots): void {
  const install = join(roots.antigravity, "antigravity-cli");
  const ms = (minute: number): number => Date.UTC(2026, 3, 2, 8, minute);
  const view = { id: "v1", name: "view_file", args: '{"path": "/synthetic/edge/otter.md"}' };
  const truncated = userStep(ms(6), "never read");
  writeConversation(join(install, "conversations", `${AGY_MAIN}.db`), [
    userStep(ms(0), "Edgeword question about the antigravity otter"),
    assistantStep(ms(1), { reply: "Edgeword antigravity answer", reasoning: "not kept", calls: [view] }),
    toolStep(ms(2), 8, view, "otter notes"),
    toolStep(ms(3), 132, { id: "r1", name: "run_command", args: '{"cmd": "otter --check"}' }, undefined, {
      error: { short: "exit status 2", long: "otter failed" },
    }),
    repeatStep(ms(4), "Edgeword question about the antigravity otter"),
    otherStep(ms(5), 98, "not mapped"),
    { ...truncated, payload: truncated.payload?.subarray(0, 9) ?? null },
    assistantStep(ms(7), { reply: "The otter is fine." }),
  ]);
  writeConversation(join(install, "conversations", `${AGY_CHILD}.db`), [
    userStep(ms(10), "Look at the otter notes."),
    assistantStep(ms(11), { reply: "The notes are short." }),
  ]);
  writeConversation(join(install, "conversations", "a9000000-0000-4000-8000-000000000003.db"), []);
  writeSummaries(install, [
    { id: AGY_MAIN, title: "Otter check", workspace: AGY_WORKSPACE },
    { id: AGY_CHILD, workspace: AGY_WORKSPACE, parent: AGY_MAIN, agent: "helper" },
  ]);
}

/**
 * dsh sessions beside the others: a main session with an event of each kind the reader maps, an injected message, an
 * unknown type, a known type without its data and a torn last frame; its subagent; and a fork whose copied history is
 * not read.
 */
function writeDsh(roots: SessionRoots): void {
  const cwd = "/synthetic/edge";
  const t0 = Date.UTC(2026, 3, 3, 8);
  const e = events(t0);
  const main = writeSession(roots.dsh, { id: DSH_MAIN, createdAt: t0, cwd }, [
    [
      e.next("turn/start", { turn: 1 }),
      e.user("Edgeword question about the dsh heron"),
      e.user("instructions the harness injected", "agent-instructions"),
      e.assistant("Edgeword dsh answer", [{ id: "h1", name: "bash", args: '{"command": "heron --check"}' }]),
      e.result("h1", "heron: check failed", true),
    ],
    [
      e.next("session/title", { title: "Heron check", messageSeqs: [1], source: { kind: "provider", provider: "p" } }),
      e.next("brand-new/kind", { value: 1 }),
      e.next("tool/result", { turn: 1, step: 2 }),
      e.next("turn/end", { turn: 1, reason: "completed" }),
    ],
  ]);
  // The first bytes of one more frame, as a writer interrupted mid-append leaves them: held back.
  appendFileSync(main, frame(batchText([e.user("never read")])).subarray(0, 9));
  const c = events(t0 + 600_000);
  writeSession(
    roots.dsh,
    { id: DSH_CHILD, createdAt: t0, cwd, parentSession: DSH_MAIN, origin: "subagent", delegationDepth: 1 },
    [
      [
        c.user("Agent lead sent a message: look at the heron notes", "agent-message"),
        c.assistant("The notes are short."),
      ],
    ],
  );
  const f = events(t0);
  writeSession(roots.dsh, { id: "made-up-dsh-fork", createdAt: t0, cwd, isSeeded: true }, [
    [f.user("Edgeword question about the dsh heron"), f.next("session/end-seed", { inherited: true })],
    [f.user("The fork's own heron question")],
  ]);
}

/**
 * Replaces the temporary directory at the start of every string with `<root>` and writes the rest of that path with
 * `/`, so a Windows path reads as the POSIX one; and the Antigravity working directory as this platform spells it
 * (with a drive on Windows) with AGY_CWD.
 */
function normalise(value: unknown, root: string): unknown {
  return JSON.parse(JSON.stringify(value), (_key, item: unknown) => {
    if (typeof item !== "string") return item;
    if (item.startsWith(root)) return `<root>${item.slice(root.length).replaceAll(sep, "/")}`;
    return item === AGY_CWD_HERE ? AGY_CWD : item;
  });
}

/** One table's rows as value arrays in column order. */
type TableDump = { columns: string[]; rows: unknown[][] };

/**
 * Every row of every table of truth/sessions.db, sqlite_sequence included, as value arrays under each table's column
 * names, with the schema text and the header pragmas. A table with a rowid lists it first and is ordered by it, so the
 * order rows were written in is pinned too; a WITHOUT ROWID table is ordered by its key, its first column.
 */
function dumpTruth(path: string): { tables: Record<string, TableDump> } & Record<string, unknown> {
  using db = new DatabaseSync(path);
  const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name").all();
  const tables: Record<string, TableDump> = {};
  for (const { name, wr } of db
    .prepare("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' ORDER BY name")
    .all()) {
    const table = String(name);
    if (table === "sqlite_schema") continue;
    const statement = db.prepare(`SELECT ${wr === 1 ? "" : 'rowid AS "(rowid)", '}* FROM "${table}" ORDER BY 1`);
    const columns = statement.columns().map((column) => column.name);
    const rows = statement
      .all()
      .map((row) =>
        columns.map((column) => (column === "checked_stamp" && row[column] !== null ? "<stamp>" : row[column])),
      );
    tables[table] = { columns, rows };
  }
  const pragma = (name: string): unknown => db.prepare(`PRAGMA ${name}`).get()?.[name];
  return { applicationId: pragma("application_id"), userVersion: pragma("user_version"), schema, tables };
}

/** The derived session index: which entry ranges are indexed, how many rows the full-text table holds, and its meta. */
function dumpIndex(path: string): Record<string, unknown> {
  using db = new DatabaseSync(path);
  return {
    indexed: db.prepare("SELECT * FROM indexed_sessions ORDER BY 1").all(),
    ftsRows: db.prepare("SELECT count(*) AS n FROM entry_fts").get()?.n,
    meta: db
      .prepare("SELECT key, value FROM session_meta ORDER BY key")
      .all()
      .map((row) => (row.key === "rev" ? { key: "rev", value: "<rev>" } : { ...row })),
  };
}

/** The code, message and details of a StoreError thrown by fn. */
function refusal(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  assert.fail("the call was accepted");
}

/** Every listed session, in listing order; with `firsts`, only the first main session and first subagent of each agent. */
function listedIds(store: Store, firsts = false): string[] {
  const listed = store.searchSessions({ limit: 1000 });
  assert.equal(listed.mode, "sessions");
  const sessions = listed.mode === "sessions" ? listed.sessions : [];
  const seen = new Set<string>();
  return sessions
    .filter(({ harness, subagent }) => {
      const kind = `${harness}/${subagent}`;
      if (firsts && seen.has(kind)) return false;
      seen.add(kind);
      return true;
    })
    .map((s) => s.session);
}

/** What a read by an alias resolves to. */
function resolved(store: Store, session: string): unknown {
  const { session: id, harness, subagent, parent, entries } = store.readSession({ session });
  return { session: id, harness, subagent, parent, entries };
}

/** Reads every entry of every session with tool results. */
function readAll(store: Store, ids: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    ids.map((session) => [session, store.readSession({ session, after: 10_000, results: true, maxBytes: 1 << 20 })]),
  );
}

/** sessionStatus with the database's size replaced: page allocation is the database engine's, not what is retained. */
function statusOf(store: Store): unknown {
  const status = store.sessionStatus();
  return status.present ? { ...status, bytes: "<bytes>" } : status;
}

function openAt(home: string): Store {
  return openStore({ home, now: () => NOW, yieldCheck: false });
}

/** The repository's session fixtures with the edge-case files, synced, then changed in two steps. */
function fixtureRecord(t: TestContext): unknown {
  const root = tempDir(t);
  cpSync(join(fixtures, "sessions"), join(root, "agents"), { recursive: true });
  const roots = sessionRoots(agentEnv(root), root);
  cpSync(join(fixtures, "codex-child.jsonl"), join(roots.codex, "rollout-child.jsonl"));
  writeEdgeFiles(roots);
  writeAntigravity(roots);
  writeDsh(roots);
  fixTimes(join(root, "agents"));
  fixTimes(roots.antigravity);
  const home = newStore(root);
  const store = openAt(home);
  t.after(() => store.close());
  const truth = join(home, "truth", "sessions.db");
  const index = join(home, "derived", "sessions.db");

  const synced = store.syncSessions(roots);
  const ids = listedIds(store);
  const search = (query: SessionSearchQuery) => store.searchSessions(query);
  const first = {
    synced,
    truth: dumpTruth(truth),
    index: dumpIndex(index),
    status: statusOf(store),
    calls: {
      list: search({ limit: 100 }),
      "list without subagents": search({ subagents: false, limit: 100 }),
      ...Object.fromEntries(AGENTS.map((id) => [`list ${id}`, search({ harness: id, limit: 100 })])),
      "list two then the rest": [search({ limit: 2 }), search({ limit: 100, after: listNext(search({ limit: 2 })) })],
      "children of the Codex parent": search({ parent: CODEX_NATIVE }),
      "children of the Claude Code parent": search({ parent: CLAUDE_NATIVE }),
      "children of the pi session": search({ parent: PI_NATIVE }),
      "children of the dsh parent": search({ parent: DSH_MAIN }),
      "search across agents": search({ queries: ["chain", "compost", "tomato"], limit: 50 }),
      "search hidden markers": search({ queries: ["hiddenword"], limit: 50 }),
      "search hidden markers, users only": search({ queries: ["hiddenword"], role: "user", limit: 50 }),
      "search edge words": search({ queries: ["edgeword"], limit: 50 }),
      ...Object.fromEntries(
        AGENTS.map((id) => [`search edge words in ${id}`, search({ queries: ["edgeword"], harness: id })]),
      ),
      "search dialogue grouped": search({
        queries: ["chain", "compost", "tomato", "edgeword"],
        role: "dialogue",
        subagents: false,
        group: "session",
      }),
      "search tool calls": search({ queries: ["garden", "edge"], role: "tool", limit: 50 }),
      "search children by parent": search({
        parent: CODEX_NATIVE,
        queries: ["childneedle", "secondneedle", "turnneedle"],
      }),
      "search a Claude Code child by parent": search({ parent: CLAUDE_NATIVE, queries: ["spoke"], group: "session" }),
    },
    reads: readAll(store, ids),
    "default read": store.readSession({ session: CLAUDE_NATIVE }),
    "entry past the end": store.readSession({ session: CODEX_NATIVE, at: 1000 }),
    aliases: Object.fromEntries(
      [
        CLAUDE_NATIVE,
        CODEX_NATIVE,
        PI_NATIVE,
        AGY_MAIN,
        "a1b2c3",
        "agent-a1b2c3",
        "child-thread",
        "child-two",
        "turn-child",
        AGY_CHILD,
        DSH_CHILD,
      ].map((alias) => [alias, resolved(store, alias)]),
    ),
    refused: {
      "unknown session": refusal(() => store.readSession({ session: "no-such-session" })),
      "Claude Code agent id of no child": refusal(() => store.readSession({ session: "agent-nobody" })),
      "pi native id with an agent prefix": refusal(() => store.readSession({ session: `agent-${PI_NATIVE}` })),
      "unknown harness": refusal(() => store.searchSessions({ harness: "nope" } as never)),
      "harness by display name": refusal(() => store.searchSessions({ harness: "Claude Code" } as never)),
      "harness not a string": refusal(() => store.searchSessions({ harness: 1 } as never)),
      "roots missing": refusal(() => store.syncSessions(undefined as never)),
      "roots empty": refusal(() => store.syncSessions({} as never)),
      "roots without pi": refusal(() => store.syncSessions({ claude: roots.claude, codex: roots.codex } as never)),
      "roots with an extra agent": refusal(() => store.syncSessions({ ...roots, other: roots.pi } as never)),
      "relative pi root": refusal(() => store.syncSessions({ ...roots, pi: "relative/dir" })),
      "empty claude root": refusal(() => store.syncSessions({ ...roots, claude: "" })),
      "codex root not a string": refusal(() => store.syncSessions({ ...roots, codex: 5 } as never)),
    },
  };

  // Second step: links lost (as an older writer leaves them) and two sources gone. Claude Code links come back from the
  // retained path even without the source; Codex links only from a source that is still there.
  {
    using db = new DatabaseSync(truth);
    db.exec("DELETE FROM session_links");
  }
  rmSync(join(roots.claude, "-Users-me-bikes", CLAUDE_NATIVE, "subagents", "agent-a1b2c3.jsonl"));
  rmSync(join(roots.codex, "rollout-child-two.jsonl"));
  const resynced = store.syncSessions(roots);
  const { files, session_links } = dumpTruth(truth).tables;
  const second = {
    synced: resynced,
    retained: { files, links: session_links },
    list: store.searchSessions({ limit: 100 }),
  };

  // Third step: a Claude Code child whose agent id is a Codex child's native id makes that name ambiguous.
  writeLines(
    join(
      roots.claude,
      "-synthetic-other",
      "ab000000-0000-4000-8000-000000000001",
      "subagents",
      "agent-child-thread.jsonl",
    ),
    [
      {
        type: "user",
        sessionId: "ab000000-0000-4000-8000-000000000001",
        agentId: "child-thread",
        isSidechain: true,
        timestamp: "2026-04-01T10:00:00.000Z",
        message: { role: "user", content: "a child with a clashing agent id" },
      },
    ],
  );
  fixTimes(join(root, "agents"));
  const third = {
    synced: store.syncSessions(roots),
    "prefixed agent id": resolved(store, "agent-child-thread"),
    "ambiguous child name": refusal(() => store.readSession({ session: "child-thread" })),
  };
  return normalise({ roots, first, second, third }, root);
}

/** The `next` cursor of a listing. */
function listNext(result: ReturnType<Store["searchSessions"]>): string {
  assert.ok(result.mode === "sessions" && result.next !== undefined);
  return result.mode === "sessions" ? (result.next ?? "") : "";
}

/**
 * Thirty made-up sessions of three agents (twelve of them subagents, six in two other projects), each agent's directory
 * copied into that agent's root.
 */
function thirtyRecord(t: TestContext): unknown {
  const root = tempDir(t);
  const roots = sessionRoots(agentEnv(root), root);
  for (const id of LINE_AGENTS) cpSync(join(THIRTY, id), roots[id], { recursive: true });
  fixTimes(join(root, "agents"));
  const home = newStore(root);
  const store = openAt(home);
  t.after(() => store.close());
  const synced = store.syncSessions(roots);
  const ids = listedIds(store, true);
  const search = (query: SessionSearchQuery) => store.searchSessions(query);
  const record = {
    synced,
    truth: dumpTruth(join(home, "truth", "sessions.db")),
    index: dumpIndex(join(home, "derived", "sessions.db")),
    status: statusOf(store),
    calls: {
      list: search({ limit: 100 }),
      "search a decision": search({
        queries: ["AGENT_WHISKER_HOME data path", "AGENT_WHISKER_HOME default data path"],
      }),
      "search grouped dialogue": search({
        queries: ["catalog cache limits", "cli package dependencies"],
        role: "dialogue",
        subagents: false,
        group: "session",
      }),
      ...Object.fromEntries(AGENTS.map((id) => [`search ${id}`, search({ queries: ["catalog cache"], harness: id })])),
      "search tool calls": search({ queries: ["rg"], role: "tool", limit: 20 }),
    },
    reads: readAll(store, ids),
  };
  return normalise(record, root);
}

/** Roots from environment and home for every form a variable can take. */
function rootsRecord(): unknown {
  const home = "/home/someone";
  const forms: Record<string, Record<string, string>> = {
    unset: {},
    empty: { CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", PI_CODING_AGENT_DIR: "", DSH_HOME: "" },
    absolute: {
      CLAUDE_CONFIG_DIR: "/opt/claude",
      CODEX_HOME: "/opt/codex",
      PI_CODING_AGENT_DIR: "/opt/pi",
      DSH_HOME: "/opt/dsh",
    },
    tilde: { CLAUDE_CONFIG_DIR: "~", CODEX_HOME: "~", PI_CODING_AGENT_DIR: "~", DSH_HOME: "~" },
    "under tilde": {
      CLAUDE_CONFIG_DIR: "~/c",
      CODEX_HOME: "~/x/codex",
      PI_CODING_AGENT_DIR: "~/p/agent",
      DSH_HOME: "~/d",
    },
    relative: { CLAUDE_CONFIG_DIR: "rel/claude", CODEX_HOME: "./codex", PI_CODING_AGENT_DIR: "../pi", DSH_HOME: "dsh" },
    unrelated: { HOME: "/elsewhere", CLAUDE_HOME: "/x", PI_HOME: "/y" },
  };
  return Object.fromEntries(Object.entries(forms).map(([form, env]) => [form, sessionRoots(env, home)]));
}

/** Every directory missing: nothing is collected and each agent is reported missing. */
function missingRecord(t: TestContext): unknown {
  const root = tempDir(t);
  const roots = sessionRoots(agentEnv(root), root);
  const home = newStore(root);
  const store = openAt(home);
  t.after(() => store.close());
  return normalise(
    { synced: store.syncSessions(roots), status: statusOf(store), list: store.searchSessions({}) },
    root,
  );
}

/**
 * The parts of a record that say what syncs wrote, apart from what searches and reads answered: each sync's counts,
 * every row of truth/sessions.db, the index ranges and the status, in both record sets.
 */
function stored(record: Record<string, unknown>): unknown {
  const { fixtures, sessionsThirty } = record as Record<string, Record<string, Record<string, unknown>>>;
  const { synced, truth, index, status } = fixtures?.first ?? {};
  const { synced: resynced, retained } = fixtures?.second ?? {};
  return {
    fixtures: {
      first: { synced, truth, index, status },
      second: { resynced, retained },
      third: fixtures?.third?.synced,
    },
    sessionsThirty: { ...sessionsThirty, calls: undefined, reads: undefined },
  };
}

test("every session fixture is retained, indexed, searched and read as recorded, and every refusal is as recorded", async (t) => {
  const pins = JSON.parse(readFileSync(PINS, "utf8")) as Record<string, unknown>;
  // The roots are recorded for POSIX homes and values, which sessionRoots joins with this platform's rules.
  const posixRoots =
    process.platform === "win32" &&
    "the recorded roots are of POSIX homes and values, which sessionRoots joins with backslashes on Windows; the next test gives the Windows roots";
  const actual = {
    fixtures: fixtureRecord(t),
    sessionsThirty: thirtyRecord(t),
    roots: posixRoots ? pins.roots : rootsRecord(),
    missing: missingRecord(t),
  };
  // What a sync writes on its own, so that a change to read answers is told apart from a change to what is stored.
  await t.test("a sync writes the recorded rows", () => assert.deepEqual(stored(actual), stored(pins)));
  await t.test("the roots of every form a variable can take", { skip: posixRoots }, () =>
    assert.deepEqual(actual.roots, pins.roots),
  );
  // One comparison of the whole record: a fixture added without a recorded expectation fails it too.
  assert.deepEqual(actual, pins);
});

// Where each program keeps its sessions on Windows, from its own documentation or source: Claude Code in
// %USERPROFILE%\.claude\projects or CLAUDE_CONFIG_DIR\projects (code.claude.com, "Explore the .claude directory"),
// Codex in CODEX_HOME\sessions or the profile folder's .codex\sessions (codex-rs/utils/home-dir: CODEX_HOME when not
// empty, else dirs::home_dir(), the profile folder), pi in PI_CODING_AGENT_DIR\sessions or os.homedir()'s
// .pi\agent\sessions, PI_CODING_AGENT_DIR expanding ~/ (packages/coding-agent/src/config.ts). The home directory
// here is what os.homedir() gives on Windows, the profile folder in USERPROFILE.
test("on Windows the sessions of Claude Code, Codex and pi are where each program keeps them", {
  skip: process.platform !== "win32" && "these are Windows homes and values, which only Windows' path rules join",
}, () => {
  const home = "C:\\Users\\someone";
  const three = (roots: SessionRoots) => ({ claude: roots.claude, codex: roots.codex, pi: roots.pi });
  assert.deepEqual(three(sessionRoots({}, home)), {
    claude: "C:\\Users\\someone\\.claude\\projects",
    codex: "C:\\Users\\someone\\.codex\\sessions",
    pi: "C:\\Users\\someone\\.pi\\agent\\sessions",
  });
  const moved = { CLAUDE_CONFIG_DIR: "D:\\claude", CODEX_HOME: "D:\\codex", PI_CODING_AGENT_DIR: "D:\\pi" };
  assert.deepEqual(three(sessionRoots(moved, home)), {
    claude: "D:\\claude\\projects",
    codex: "D:\\codex\\sessions",
    pi: "D:\\pi\\sessions",
  });
  assert.equal(sessionRoots({ PI_CODING_AGENT_DIR: "~/pi" }, home).pi, "C:\\Users\\someone\\pi\\sessions");
});
