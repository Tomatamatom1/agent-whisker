import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { shownCall } from "../../packages/core/src/call-text.ts";
import type { Harness, SessionItem, SessionRoots } from "../../packages/core/src/index.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { setupSearch } from "./search-helpers.ts";
import { newStore, tempDir } from "./store-helpers.ts";

/**
 * Every session below holds these entries, by ordinal: 0 a question; 1 the answer that starts a turn; 2, 3 and 4 three
 * calls made together, whose results the file holds after the last of them, the second one's a failure, kept as
 * entry 5 where the file holds it; 6 an answer; 7 a question; 8 a call longer than the 2 KB kept of it; 9 the last
 * answer. Each result's text holds a receipt naming its call.
 */
const BATCH = [2, 3, 4] as const;
const RECEIPTS: Record<number, string> = { 2: "receipt-A", 4: "receipt-C", 8: "receipt-D" };
const LONG_COMMAND = `awk -F, ${"x".repeat(3000)}`;

/**
 * The sources whose results follow their calls in a file of lines. Antigravity keeps each call and its output in one
 * step, so it has no such batch; tests/core/session-antigravity.test.ts and tests/core/session-dsh.test.ts read those
 * two sources' results back.
 */
type LineHarness = Exclude<Harness, "antigravity" | "dsh">;

/** Lines of one made-up session per line source, in the order and shape that source writes them. */
const SESSIONS: Record<LineHarness, { file: string; lines: unknown[]; longCall: string; marksErrors: boolean }> = {
  claude: {
    file: join("-tmp-gauges", "5e550000-0000-4000-8000-000000000001.jsonl"),
    // Claude Code writes each content block of an assistant message on its own line and each result on its own user
    // line, after the calls.
    lines: (() => {
      const line = (type: "user" | "assistant", i: number, content: unknown) => ({
        type,
        sessionId: "5e550000-0000-4000-8000-000000000001",
        cwd: "/tmp/gauges",
        timestamp: new Date(Date.UTC(2026, 3, 9, 9, i)).toISOString(),
        message: { role: type, content },
      });
      const use = (id: string, input: unknown) => ({ type: "tool_use", id, name: "Read", input });
      const result = (id: string, text: string, error = false) => ({
        type: "tool_result",
        tool_use_id: id,
        content: text,
        ...(error ? { is_error: true } : {}),
      });
      return [
        line("user", 0, "Compare the three gauge exports."),
        line("assistant", 1, [{ type: "text", text: "Reading the three exports." }]),
        line("assistant", 2, [use("toolu_a", { file_path: "a.csv" })]),
        line("assistant", 3, [use("toolu_b", { file_path: "b.csv" })]),
        line("assistant", 4, [use("toolu_c", { file_path: "c.csv" })]),
        line("user", 5, [result("toolu_a", "receipt-A 96 rows")]),
        line("user", 6, [result("toolu_b", "receipt-B File does not exist.", true)]),
        line("user", 7, [result("toolu_c", "receipt-C 95 rows")]),
        line("assistant", 8, [{ type: "text", text: "Two exports read; b.csv is missing." }]),
        line("user", 9, "Rebuild b.csv from the log."),
        line("assistant", 10, [{ type: "tool_use", id: "toolu_d", name: "Bash", input: { command: LONG_COMMAND } }]),
        line("user", 11, [result("toolu_d", "receipt-D wrote b.csv")]),
        line("assistant", 12, [{ type: "text", text: "Done." }]),
      ];
    })(),
    longCall: `Bash ${JSON.stringify({ command: LONG_COMMAND })}`,
    marksErrors: true,
  },
  codex: {
    file: "rollout-2026-04-09T09-00-00-5e550000-0000-4000-8000-000000000002.jsonl",
    // Codex writes every item on its own line; a function call's arguments are a JSON string, and its output records
    // no error mark: a command's failure is its exit code in the output's header.
    lines: (() => {
      const item = (i: number, payload: unknown) => ({
        timestamp: new Date(Date.UTC(2026, 3, 9, 9, i)).toISOString(),
        type: "response_item",
        payload,
      });
      const said = (i: number, role: "user" | "assistant", text: string) =>
        item(i, { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] });
      const call = (i: number, id: string, path: string) =>
        item(i, { type: "function_call", name: "read", arguments: JSON.stringify({ path }), call_id: id });
      return [
        {
          timestamp: "2026-04-09T09:00:00.000Z",
          type: "session_meta",
          payload: { id: "5e550000-0000-4000-8000-000000000002", cwd: "/tmp/gauges" },
        },
        said(0, "user", "Compare the three gauge exports."),
        said(1, "assistant", "Reading the three exports."),
        call(2, "call_a", "a.csv"),
        call(3, "call_b", "b.csv"),
        item(4, { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch c.csv", call_id: "call_c" }),
        item(5, { type: "function_call_output", call_id: "call_a", output: "receipt-A 96 rows" }),
        item(6, {
          type: "function_call_output",
          call_id: "call_b",
          output: "Wall time: 0.1000 seconds\nProcess exited with code 1\nOutput:\nreceipt-B File does not exist.",
        }),
        item(7, { type: "custom_tool_call_output", call_id: "call_c", output: "receipt-C 95 rows" }),
        said(8, "assistant", "Two exports read; b.csv is missing."),
        said(9, "user", "Rebuild b.csv from the log."),
        item(10, {
          type: "function_call",
          name: "shell",
          arguments: JSON.stringify({ command: LONG_COMMAND }),
          call_id: "call_d",
        }),
        item(11, { type: "function_call_output", call_id: "call_d", output: "receipt-D wrote b.csv" }),
        said(12, "assistant", "Done."),
      ];
    })(),
    longCall: `shell ${JSON.stringify({ command: LONG_COMMAND })}`,
    marksErrors: true,
  },
  pi: {
    file: join("--tmp-gauges--", "2026-04-09T09-00-00-000Z_5e550000-0000-4000-8000-000000000003.jsonl"),
    // pi writes an assistant message on one line, its text and calls together, and each result as its own message.
    lines: (() => {
      const message = (i: number, body: unknown) => ({
        type: "message",
        id: `m${i}`,
        timestamp: new Date(Date.UTC(2026, 3, 9, 9, i)).toISOString(),
        message: body,
      });
      const call = (id: string, args: unknown, name = "read") => ({ type: "toolCall", id, name, arguments: args });
      const result = (i: number, id: string, text: string, isError = false) =>
        message(i, {
          role: "toolResult",
          toolCallId: id,
          toolName: "read",
          content: [{ type: "text", text }],
          isError,
        });
      const text = (value: string) => [{ type: "text", text: value }];
      return [
        {
          type: "session",
          version: 3,
          id: "5e550000-0000-4000-8000-000000000003",
          timestamp: "2026-04-09T09:00:00.000Z",
          cwd: "/tmp/gauges",
        },
        message(0, { role: "user", content: text("Compare the three gauge exports.") }),
        message(1, {
          role: "assistant",
          content: [
            ...text("Reading the three exports."),
            call("pa", { path: "a.csv" }),
            call("pb", { path: "b.csv" }),
            call("pc", { path: "c.csv" }),
          ],
        }),
        result(2, "pa", "receipt-A 96 rows"),
        result(3, "pb", "receipt-B File does not exist.", true),
        result(4, "pc", "receipt-C 95 rows"),
        message(5, { role: "assistant", content: text("Two exports read; b.csv is missing.") }),
        message(6, { role: "user", content: text("Rebuild b.csv from the log.") }),
        message(7, { role: "assistant", content: [call("pd", { command: LONG_COMMAND }, "bash")] }),
        result(8, "pd", "receipt-D wrote b.csv"),
        message(9, { role: "assistant", content: text("Done.") }),
      ];
    })(),
    longCall: `bash ${JSON.stringify({ command: LONG_COMMAND })}`,
    marksErrors: true,
  },
};

const HARNESS_IDS = Object.keys(SESSIONS) as LineHarness[];

/** A store holding the three sessions, synced, and each session's id by source. */
function setUp(t: TestContext): { store: Store; ids: Record<LineHarness, string> } {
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
  for (const harness of HARNESS_IDS) {
    const { file, lines } = SESSIONS[harness];
    const path = join(roots[harness], file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  }
  const store = openStore({ home: newStore(root), yieldCheck: false });
  t.after(() => store.close());
  store.syncSessions(roots);
  const listed = store.searchSessions({ limit: 10 });
  assert.equal(listed.mode, "sessions");
  const ids = Object.fromEntries(
    (listed.mode === "sessions" ? listed.sessions : []).map(({ harness, session }) => [harness, session]),
  ) as Record<LineHarness, string>;
  assert.deepEqual(Object.keys(ids).sort(), [...HARNESS_IDS].sort());
  return { store, ids };
}

/**
 * What a read shows without its text: each entry's ordinal, each tool result's receipt, and a kept result's receipt
 * with its ordinal.
 */
function shape(items: readonly SessionItem[]): (number | string)[] {
  return items.map((item) => {
    const receipt = /receipt-[A-D]/u.exec(item.text)?.[0] ?? "";
    return item.role !== "result" ? (item.at ?? "") : item.at === null ? receipt : `${receipt}@${item.at}`;
  });
}

test("a read with results shows each result of a batch directly after its own call", (t) => {
  const { store, ids } = setUp(t);
  for (const harness of HARNESS_IDS) {
    const session = ids[harness];
    // The whole session: every result under its call, none under the last call of the batch or another entry; the
    // kept failure in its own place, once.
    assert.deepEqual(
      shape(store.readSession({ session, after: 100, results: true }).items),
      [0, 1, 2, "receipt-A", 3, 4, "receipt-C", "receipt-B@5", 6, 7, 8, "receipt-D", 9],
      harness,
    );
    // Read at each call of the batch alone: its own result, also when the file holds it after calls outside the
    // window, with or without a role; the failed call's result is its own entry, not under it.
    for (const at of BATCH) {
      for (const role of [undefined, "tool"] as const) {
        const read = store.readSession({ session, at, before: 0, after: 0, results: true, ...(role ? { role } : {}) });
        const own = RECEIPTS[at];
        assert.deepEqual(shape(read.items), own === undefined ? [at] : [at, own], `${harness} at ${at} role ${role}`);
      }
    }
    assert.deepEqual(
      shape(store.readSession({ session, at: 5, before: 0, after: 0, results: true }).items),
      ["receipt-B@5"],
      `${harness} at the kept failure`,
    );
    // A window that starts inside the batch shows no result of the call before it.
    assert.deepEqual(
      shape(store.readSession({ session, from: 3, after: 1, results: true }).items),
      [3, 4, "receipt-C"],
      `${harness} from 3`,
    );
    // A window that ends inside the batch still shows the results of the calls it holds, and only theirs.
    assert.deepEqual(
      shape(store.readSession({ session, at: 1, before: 0, after: 2, results: true }).items),
      [1, 2, "receipt-A", 3],
      `${harness} at 1 after 2`,
    );
    // With a role that hides the calls, no result is shown.
    assert.deepEqual(
      shape(store.readSession({ session, after: 100, role: "dialogue", results: true }).items),
      [0, 1, 6, 7, 9],
      `${harness} dialogue`,
    );
  }
});

test("a result the source marks as failed carries error, and no other item does", (t) => {
  const { store, ids } = setUp(t);
  for (const harness of HARNESS_IDS) {
    const items = store.readSession({ session: ids[harness], after: 100, results: true }).items;
    const marked = items.filter((item) => item.error === true).map((item) => /receipt-[A-D]/u.exec(item.text)?.[0]);
    assert.deepEqual(marked, SESSIONS[harness].marksErrors ? ["receipt-B"] : [], harness);
    assert.ok(
      items.every((item) => item.error === undefined || item.error === true),
      `${harness}: error is true or absent`,
    );
    // Without results only the kept failure, an entry of its own, carries it.
    assert.deepEqual(
      store
        .readSession({ session: ids[harness], after: 100 })
        .items.filter((item) => "error" in item)
        .map((item) => [item.at, item.role, item.error]),
      [[5, "result", true]],
      `${harness}: a read without results marks only the kept failure`,
    );
  }
});

test("a read with results shows a tool call whole from the source; one without keeps the retained 2 KB", (t) => {
  const { store, ids } = setUp(t);
  for (const harness of HARNESS_IDS) {
    const session = ids[harness];
    // A read shows the call with its argument as its own characters (shownCall).
    const whole = shownCall(SESSIONS[harness].longCall);
    // The call's text as [bytes, cut], read from it (so not located by at); it is always the start of the whole call.
    const call = (query: object, locator: object = { from: 8, after: 0 }) => {
      const items = store.readSession({ session, ...locator, ...query }).items;
      const item = items.find(({ at }) => at === 8);
      assert.ok(item !== undefined && whole.startsWith(item.text), `${harness} ${JSON.stringify(query)}`);
      return [Buffer.byteLength(item.text), item.cut];
    };
    const bytes = Buffer.byteLength(whole);
    assert.ok(bytes > 3000, harness);
    // Without results the call is its retained 2 KB, which was cut when it was retained, less the JSON it is shown
    // without: `{"command":"` is `command: `.
    const kept = 2 * 1024 - 3;
    assert.deepEqual(call({}), [kept, "retained"], `${harness} without results`);
    assert.deepEqual(call({ whole: true }), [kept, "retained"], `${harness} whole without results`);
    assert.deepEqual(call({ results: true }), [bytes, false], `${harness} with results`);
    assert.deepEqual(call({ whole: true, results: true }), [bytes, false], `${harness} whole with results`);
    // The budget rules for an entry then apply to it: a third of the budget, never less than the 2 KB kept; the call
    // an explicit at names takes the budget instead.
    assert.deepEqual(call({ results: true, maxBytes: 9000 }), [3000, true], `${harness} 9000`);
    assert.deepEqual(call({ results: true, maxBytes: 6000 }), [2 * 1024, true], `${harness} 6000`);
    const at = { at: 8, before: 0, after: 0 };
    assert.deepEqual(call({ results: true, maxBytes: 4096 }, at), [bytes, false], `${harness} at, 4096`);
  }
});

/** A store holding one made-up session file per source given, by its path below that source's root, synced. */
function storeWith(t: TestContext, files: Partial<Record<LineHarness, [string, unknown[]]>>): Store {
  const root = tempDir(t);
  const roots: SessionRoots = {
    claude: join(root, "agents", "claude"),
    codex: join(root, "agents", "codex"),
    pi: join(root, "agents", "pi"),
    antigravity: root,
    // An existing directory without dsh sessions: present, holding none.
    dsh: root,
  };
  for (const [harness, [file, lines]] of Object.entries(files) as [LineHarness, [string, unknown[]]][]) {
    const path = join(roots[harness], file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  }
  const store = openStore({ home: newStore(root), yieldCheck: false });
  t.after(() => store.close());
  store.syncSessions(roots);
  return store;
}

/** The only session of harness in store. */
function onlySession(store: Store, harness: LineHarness): string {
  const listed = store.searchSessions({ harness, limit: 2 });
  assert.ok(listed.mode === "sessions" && listed.sessions.length === 1);
  return String(listed.sessions[0]?.session);
}

/** Each item of a read as its ordinal, or for a tool result "output:" and its text. */
function owners(items: readonly SessionItem[]): (number | string)[] {
  return items.map((item) => (item.role === "result" && item.at === null ? `output:${item.text}` : (item.at ?? "")));
}

// A result whose call cannot be told (no id, and no call right before it) is no output of the dialogue entry before
// it: it is shown under no entry. A result without an id right after its call stays under that call.
test("a result without an id is shown under the call before it, never under dialogue", (t) => {
  const claudeAt = (i: number, type: "user" | "assistant", content: unknown) => ({
    type,
    sessionId: "5e550000-0000-4000-8000-0000000000a1",
    cwd: "/tmp/gauges",
    timestamp: new Date(Date.UTC(2026, 3, 9, 9, i)).toISOString(),
    message: { role: type, content },
  });
  const codexAt = (i: number, payload: unknown) => ({
    timestamp: new Date(Date.UTC(2026, 3, 9, 9, i)).toISOString(),
    type: "response_item",
    payload,
  });
  const said = (i: number, role: "user" | "assistant", text: string) =>
    codexAt(i, { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] });
  const store = storeWith(t, {
    claude: [
      join("-tmp-gauges", "5e550000-0000-4000-8000-0000000000a1.jsonl"),
      [
        claudeAt(0, "user", "Compare the gauge exports."),
        claudeAt(1, "assistant", [{ type: "text", text: "Comparing them." }]),
        claudeAt(2, "user", [{ type: "tool_result", content: "orphan-claude 96 rows" }]),
        claudeAt(3, "assistant", [{ type: "text", text: "Done." }]),
      ],
    ],
    codex: [
      "rollout-2026-04-09T09-00-00-5e550000-0000-4000-8000-0000000000a2.jsonl",
      [
        { timestamp: "2026-04-09T09:00:00.000Z", type: "session_meta", payload: { id: "5e550000-a2", cwd: "/tmp/g" } },
        said(0, "user", "Compare the gauge exports."),
        codexAt(1, { type: "local_shell_call", action: { command: ["wc", "-l", "a.csv"] } }),
        codexAt(2, { type: "local_shell_call_output", output: "paired-codex 96 a.csv" }),
        codexAt(3, { type: "local_shell_call", action: { command: ["wc", "-l", "b.csv"] } }),
        said(4, "assistant", "Counting b.csv."),
        codexAt(5, { type: "local_shell_call_output", output: "orphan-codex 95 b.csv" }),
        said(6, "assistant", "Done."),
      ],
    ],
  });
  const claude = onlySession(store, "claude");
  const codex = onlySession(store, "codex");
  assert.deepEqual(owners(store.readSession({ session: claude, whole: true, results: true }).items), [0, 1, 2]);
  assert.deepEqual(owners(store.readSession({ session: codex, whole: true, results: true }).items), [
    0,
    1,
    "output:paired-codex 96 a.csv",
    2,
    3,
    4,
  ]);
  for (const at of [1, 3]) {
    const read = store.readSession({ session: codex, at, before: 0, after: 0, results: true });
    assert.deepEqual(owners(read.items), at === 1 ? [1, "output:paired-codex 96 a.csv"] : [3], `codex at ${at}`);
  }
});

// The advice on a shortened tool output is a read at its call with max_bytes of at least the output's bytes. Two outputs
// that share one call each come whole under that advice.
test("a tool output shortened under a call it shares with another comes whole by the advice it gives", (t) => {
  const first = `receipt-A ${"a".repeat(30 * 1024)}`;
  const second = `receipt-C ${"c".repeat(30 * 1024)}`;
  const line = (i: number, type: "user" | "assistant", content: unknown) => ({
    type,
    sessionId: "5e550000-0000-4000-8000-0000000000a3",
    cwd: "/tmp/gauges",
    timestamp: new Date(Date.UTC(2026, 3, 9, 9, i)).toISOString(),
    message: { role: type, content },
  });
  const store = storeWith(t, {
    claude: [
      join("-tmp-gauges", "5e550000-0000-4000-8000-0000000000a3.jsonl"),
      [
        line(0, "user", "Dump both exports."),
        line(1, "assistant", [{ type: "tool_use", id: "toolu_x", name: "Bash", input: { command: "cat a b" } }]),
        line(2, "user", [
          { type: "tool_result", tool_use_id: "toolu_x", content: first },
          { type: "tool_result", tool_use_id: "toolu_x", content: second },
        ]),
        line(3, "assistant", [{ type: "text", text: "Both dumped." }]),
      ],
    ],
  });
  const session = onlySession(store, "claude");
  const outputs = (query: object) =>
    store
      .readSession({ session, results: true, ...query })
      .items.filter((item) => item.role === "result")
      .map((item) => ({ text: item.text, cut: item.cut, bytes: item.bytes }));
  const shown = outputs({ at: 1, before: 0, after: 0 });
  assert.equal(shown.length, 2);
  for (const [i, item] of shown.entries()) {
    if (item.cut !== true) continue;
    const advised = outputs({ at: 1, before: 0, after: 0, maxBytes: item.bytes as number })[i];
    assert.deepEqual(advised, { text: i === 0 ? first : second, cut: false, bytes: undefined }, `output ${i}`);
  }
  assert.ok(
    shown.some((item) => item.cut === true),
    "the default budget shortens one of them",
  );
});

test("session_read --results keeps tool output across arrived notifications, and syncSessions caches rejected .zst siblings", (t) => {
  const root = mkdtempSync(join(tmpdir(), "aw-post-audit-sess-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { store } = setupSearch(t);

  // session_read --results across arrived queued_command notification.
  const emptyRoots = {
    claude: join(root, "claude"),
    codex: join(root, "codex"),
    pi: join(root, "pi"),
    antigravity: join(root, "agy"),
    dsh: join(root, "dsh"),
  };
  const claudeDir = join(emptyRoots.claude, "proj");
  const codexDir = join(emptyRoots.codex, "2026", "12", "07");
  spawnSync("mkdir", ["-p", claudeDir, codexDir, emptyRoots.pi, emptyRoots.antigravity, emptyRoots.dsh]);
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const claudeFile = join(claudeDir, `${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "user",
      sessionId,
      cwd: "/work",
      timestamp: "2026-12-07T00:00:01Z",
      message: { role: "user", content: "Run the check" },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId,
      cwd: "/work",
      timestamp: "2026-12-07T00:00:02Z",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo ok" } }],
      },
    }),
    JSON.stringify({
      type: "attachment",
      sessionId,
      cwd: "/work",
      timestamp: "2026-12-07T00:00:03Z",
      attachment: {
        type: "queued_command",
        prompt: "<task-notification><status>completed</status><summary>bg done</summary></task-notification>",
        origin: { kind: "task-notification" },
      },
    }),
    JSON.stringify({
      type: "user",
      sessionId,
      cwd: "/work",
      timestamp: "2026-12-07T00:00:04Z",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "check passed output" }],
      },
    }),
  ];
  writeFileSync(claudeFile, `${lines.join("\n")}\n`);

  // Codex .jsonl -> shorter .jsonl.zst sibling rejection caching.
  const codexJsonl = join(codexDir, "rollout-test.jsonl");
  const codexLines = [1, 2, 3, 4].map((n) =>
    JSON.stringify({
      timestamp: `2026-12-07T00:00:0${n}Z`,
      type: "response_item",
      payload: {
        type: "message",
        role: n % 2 === 1 ? "user" : "assistant",
        content: [{ type: n % 2 === 1 ? "input_text" : "output_text", text: `turn ${n}` }],
      },
    }),
  );
  writeFileSync(codexJsonl, `${codexLines.join("\n")}\n`);
  store.syncSessions(emptyRoots);

  const readTool = store.readSession({ session: sessionId, at: 1, before: 0, after: 0, results: true });
  const roles = "items" in readTool ? readTool.items.map((e) => e.role) : [];
  assert.deepEqual(roles, ["tool", "result"], `expected tool + result, got ${JSON.stringify(readTool)}`);

  unlinkSync(codexJsonl);
  writeFileSync(`${codexJsonl}.zst`, zstdCompressSync(Buffer.from(`${codexLines[0]}\n`, "utf8")));
  const firstShort = store.syncSessions(emptyRoots);
  assert.equal(firstShort.parsed, 1);
  const secondShort = store.syncSessions(emptyRoots);
  assert.equal(secondShort.parsed, 0, "rejected shorter .jsonl.zst sibling should not be reparsed every sync");
});
