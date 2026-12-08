import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type {
  SessionHit,
  SessionRoots,
  SessionSearchQuery,
  SessionSearchResult,
} from "../../packages/core/src/index.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { writeClaude } from "../helpers/session-writers.ts";
import { newStore, tempDir } from "./store-helpers.ts";

/** The note Claude Code puts in every subagent notification, word for word the same each time. */
const NOTE =
  "A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.";

/** Words that hold none of the query words, to push a sentence far into a result. */
const FILLER = "Each row was copied by hand into the shared sheet and checked twice. ".repeat(8);

/**
 * A task notification as Claude Code writes it: the head elements one per line, then for a subagent the fixed note,
 * the result and the usage block, then the closing tag.
 */
function notification(id: string, parts: { status: string; summary: string; result?: string; error?: string }): string {
  return [
    "<task-notification>",
    `<task-id>${id}</task-id>`,
    `<tool-use-id>toolu_01${id}</tool-use-id>`,
    `<output-file>/private/tmp/claude-501/-Users-someone/0a1b2c3d-0000-4000-8000-000000000000/tasks/${id}.output</output-file>`,
    `<status>${parts.status}</status>`,
    `<summary>${parts.summary}</summary>`,
    ...(parts.error === undefined ? [] : [`<error>${parts.error}</error>`]),
    ...(parts.result === undefined
      ? []
      : [
          `<note>${NOTE}</note>`,
          `<result>${parts.result}</result>`,
          "<usage><subagent_tokens>153310</subagent_tokens><tool_uses>42</tool_uses><duration_ms>477711</duration_ms></usage>",
        ]),
    "</task-notification>",
  ].join("\n");
}

const AGENT_ID = "a5d0c3e1f2b4a697";
const AGENT_SUMMARY = 'Agent "Check the tide gauge export" finished';
const RESULT_START =
  "## Conclusion: the export matches the harbour log\n\n- 96 of 96 rows give the same heights in both files.";
const TELLING = "The lighthouse column was shifted by one hour, which explains the old mismatch.";
/** A subagent's notification whose telling sentence lies far beyond the first 300 characters of the entry. */
const AGENT = notification(AGENT_ID, {
  status: "completed",
  summary: AGENT_SUMMARY,
  result: `${RESULT_START}\n${FILLER}\n${TELLING}\n${FILLER}`,
});
/** A background command's notification: no result. */
const COMMAND = notification("b3f9e2d1", {
  status: "completed",
  summary: 'Background command "Rebuild the harbour charts" completed (exit code 0)',
});
/** A failed subagent with an error element and no result. */
const FAILED = notification("c7e1a0b2d3f4e5a6", {
  status: "failed",
  summary: 'Agent "Fetch the buoy feed" failed',
  error: "The buoy server refused the connection.",
});
/** A short notification block, as the entries below quote it. */
const QUOTED =
  '<task-notification>\n<task-id>q1</task-id>\n<status>completed</status>\n<summary>Agent "Count the ospreys" finished</summary>\n</task-notification>';

const NATIVE = "3c5e0a1b-0000-4000-8000-00000000000a";
const OTHER = "3c5e0a1b-0000-4000-8000-00000000000b";

/** Entries of the main session, by ordinal. */
const ENTRIES: ["user" | "assistant", string][] = [
  ["user", "Please check the tide gauge export against the harbour log."],
  ["assistant", "I will start an agent to compare the tide gauge export with the harbour log."],
  ["user", AGENT],
  [
    "assistant",
    "The agent found the lighthouse column shifted by one hour; the export matches the harbour log otherwise.",
  ],
  ["user", COMMAND],
  ["user", FAILED],
  ["user", `The agent sent this back about the ospreys, is it fine?\n${QUOTED}`],
  ["user", `Why does this osprey block show up?\n\`\`\`xml\n${QUOTED}\n\`\`\``],
  ["user", "<task-notification>the osprey count is due</task-notification>"],
  ["assistant", QUOTED],
];

/** One Claude Code line of role at the given minute, as JSON. */
function claudeLine(native: string, minute: number, role: "user" | "assistant", text: string): string {
  const timestamp = new Date(Date.UTC(2026, 3, 7, 9, minute)).toISOString();
  const content = role === "user" ? text : [{ type: "text", text }];
  return JSON.stringify({ type: role, sessionId: native, cwd: "/tmp/harbour", timestamp, message: { role, content } });
}

/**
 * A store holding a Claude Code session of these entries for each native id, and the other files given by their path
 * below the Claude Code root, synced.
 */
function storeOf(
  t: TestContext,
  sessions: [string, ["user" | "assistant", string][]][],
  files: [string, string][] = [],
): Store {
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
  const written: [string, string][] = [
    ...sessions.map(([native, entries]): [string, string] => [
      join("-tmp-harbour", `${native}.jsonl`),
      `${entries.map(([role, text], i) => claudeLine(native, i, role, text)).join("\n")}\n`,
    ]),
    ...files,
  ];
  for (const [rel, content] of written) {
    const file = join(roots.claude, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const store = openStore({ home: newStore(root), yieldCheck: false });
  t.after(() => store.close());
  store.syncSessions(roots);
  return store;
}

/** A store with the main session and a second one holding another notification, synced. */
function setUp(t: TestContext): Store {
  return storeOf(t, [
    [NATIVE, ENTRIES],
    [
      OTHER,
      [
        ["user", "Is the harbour log complete for April?"],
        [
          "user",
          notification("d4c3b2a1e0f9a8b7", {
            status: "completed",
            summary: 'Agent "Count the harbour log rows" finished',
            result: "The harbour log has 30 days for April; none is missing.",
          }),
        ],
      ],
    ],
  ]);
}

/** Hits of a search with queries over every kind of entry. */
function hitsOf(store: Store, queries: string[], extra: Record<string, unknown> = {}): SessionHit[] {
  const found = store.searchSessions({ queries, ...extra });
  assert.equal(found.mode, "hits");
  return found.mode === "hits" ? found.hits : [];
}

/**
 * The hit on entry at of a search with queries kept to the main session, which lifts the cap of three hits per
 * session; fails when there is none.
 */
function hitAt(store: Store, queries: string[], at: number, extra: Record<string, unknown> = {}): SessionHit {
  const hits = hitsOf(store, queries, { session: NATIVE, ...extra });
  const hit = hits.find((each) => each.at === at);
  assert.ok(hit !== undefined, `entry ${at} is found: ${JSON.stringify(hits)}`);
  return hit;
}

/** The excerpt's result part, after its head, with the ellipses of a cut window taken off. */
function windowOf(excerpt: string): string {
  const mark = " · result: ";
  assert.ok(excerpt.includes(mark), excerpt);
  return excerpt.slice(excerpt.indexOf(mark) + mark.length).replace(/^…|…$/gu, "");
}

// The case that made this: the first query word is in the summary, so today's window showed the end of the temporary
// path, the status, the summary and the fixed note. Now the excerpt is the summary and status, then the result taken
// around the first query word found in the result.
test("a hit on a subagent's notification shows its result around the query word, not the envelope", (t) => {
  const store = setUp(t);
  const hit = hitAt(store, ["tide", "lighthouse"], 2);
  assert.ok(hit.excerpt.includes(TELLING), hit.excerpt);
  assert.ok(hit.excerpt.startsWith(`${AGENT_SUMMARY} · status: completed · result: …`), hit.excerpt);
  assert.equal(hit.role, "user", "who stays the stored role");
  assert.equal(hit.origin, "task-notification");
  for (const template of [AGENT_ID, "toolu_", "/private/tmp", "fires each time", "subagent_tokens", "<"]) {
    assert.ok(!hit.excerpt.includes(template), `${template} is not in ${hit.excerpt}`);
  }
  assert.ok([...windowOf(hit.excerpt)].length <= 300, "the result's window is as long as today's excerpt");
});

test("a query word found only in the summary starts the result from its beginning", (t) => {
  const store = setUp(t);
  const hit = hitAt(store, ["tide"], 2);
  assert.ok(
    hit.excerpt.startsWith(`${AGENT_SUMMARY} · status: completed · result: ${RESULT_START.replace(/\s+/gu, " ")}`),
    hit.excerpt,
  );
  assert.ok(hit.excerpt.endsWith("…"), "the rest of the result is cut");
  assert.equal(hit.origin, "task-notification");
});

test("a notification without a result shows its summary and its status or error", (t) => {
  const store = setUp(t);
  const command = hitAt(store, ["charts"], 4);
  assert.equal(
    command.excerpt,
    'Background command "Rebuild the harbour charts" completed (exit code 0) · status: completed',
  );
  assert.equal(command.origin, "task-notification");
  const failed = hitAt(store, ["buoy"], 5);
  assert.equal(
    failed.excerpt,
    'Agent "Fetch the buoy feed" failed · status: failed · error: The buoy server refused the connection.',
  );
  assert.equal(failed.origin, "task-notification");
});

// The template's words are still indexed, so a query for the task id or the status finds the entry as before; its
// excerpt then shows the summary and status.
test("a query for a word of the template still finds the notification", (t) => {
  const store = setUp(t);
  for (const query of [AGENT_ID, "completed"]) {
    const hit = hitAt(store, [query], 2);
    assert.ok(hit.excerpt.startsWith(`${AGENT_SUMMARY} · status: completed · result: ## Conclusion`), hit.excerpt);
    assert.equal(hit.origin, "task-notification");
  }
  assert.equal(hitAt(store, ["completed"], 4).origin, "task-notification", "the background command is found too");
  assert.equal(hitAt(store, ["fires", "note"], 2, { role: "dialogue" }).origin, "task-notification");
  // No person typed it: role user leaves it out.
  assert.deepEqual(
    hitsOf(store, ["fires", "note"], { session: NATIVE, role: "user" }).map((hit) => hit.at),
    [],
  );
});

// Only an entry that is the envelope is one: a user entry quoting a block after its own words or inside a code fence,
// a user entry that starts with the tag without its structure, and an assistant entry are shown as before, with the
// excerpt of any other entry and no origin: each is shorter than 300 characters and holds a query word in its first 80,
// so that excerpt is its whole text, whitespace collapsed.
test("an entry that quotes a notification block or lacks its structure is shown as before", (t) => {
  const store = setUp(t);
  for (const at of [6, 7, 8, 9]) {
    const hit = hitAt(store, ["osprey", "ospreys", "task"], at, { limit: 20 });
    assert.equal(hit.origin, undefined, `entry ${at} is not a notification`);
    assert.equal(hit.excerpt, ENTRIES[at]?.[1].replace(/\s+/gu, " ").trim());
  }
});

const MARKED_NATIVE = "3c5e0a1b-0000-4000-8000-00000000000c";
/** A head element on its own line. */
const line = (name: string, text: string) => `<${name}>${text}</${name}>`;
/** A short block whose summary names a tag, as the quoting entries of MARKED hold it. */
const MARKED_QUOTE = [
  "<task-notification>",
  line("task-id", "f0e1d2c3b4a59687"),
  line("summary", 'Agent "Count the <li> items on the weir page" completed'),
  "</task-notification>",
].join("\n");
/**
 * Entries of a session whose notifications have summaries that name a tag, as a model's description of its task may:
 * the status before the summary (1), after it, the summary holding its own closing tag (2), and no status (3); then a
 * block quoted after other words (4) and inside a code fence (5).
 */
const MARKED: ["user" | "assistant", string][] = [
  ["user", "Please tidy the buoy feed, the gauge notes and the weir chart."],
  [
    "user",
    [
      "<task-notification>",
      line("task-id", "e1a2b3c4d5f60718"),
      line("status", "completed"),
      line("summary", 'Agent "Drop the <br> tags from the buoy feed" completed'),
      line("note", NOTE),
      line("result", "The buoy feed has no break tags left."),
      "</task-notification>",
    ].join("\n"),
  ],
  [
    "user",
    [
      "<task-notification>",
      line("task-id", "e2b3c4d5f6071829"),
      line("summary", 'Agent "Strip </summary> from the gauge notes" failed'),
      line("status", "failed"),
      line("error", "The gauge notes are read-only."),
      "</task-notification>",
    ].join("\n"),
  ],
  [
    "user",
    [
      "<task-notification>",
      line("task-id", "e3c4d5f60718293a"),
      line("output-file", "/private/tmp/claude-501/-Users-someone/tasks/e3c4d5f60718293a.output"),
      line("summary", 'Background command "Render the <svg> weir chart" completed (exit code 0)'),
      "</task-notification>",
    ].join("\n"),
  ],
  ["user", `This came back about the weir page, is it fine?\n${MARKED_QUOTE}`],
  ["user", `Why does this weir block show up?\n\`\`\`xml\n${MARKED_QUOTE}\n\`\`\``],
];

// A summary repeats the description a model wrote for its task, which may name a tag. Each head element runs to its
// own closing tag at the end of its line, so the summary is kept whatever the order of status and summary, and an
// entry without a status is still a notification; a block quoted after other words or in a code fence is still none.
test("a notification whose summary names a tag shows that summary, with the status before, after or absent", (t) => {
  const store = storeOf(t, [[MARKED_NATIVE, MARKED]]);
  const shown = ([query, n]: [string, number]) => {
    const hit = hitAt(store, [query], n, { session: MARKED_NATIVE, limit: 20 });
    return [n, hit.origin ?? null, hit.excerpt];
  };
  const quoted = (n: number) => [n, null, MARKED[n]?.[1].replace(/\s+/gu, " ").trim()];
  assert.deepEqual(
    (
      [
        ["buoy", 1],
        ["gauge", 2],
        ["weir", 3],
        ["weir", 4],
        ["weir", 5],
      ] as [string, number][]
    ).map(shown),
    [
      [
        1,
        "task-notification",
        'Agent "Drop the <br> tags from the buoy feed" completed · status: completed · result: The buoy feed has no break tags left.',
      ],
      [
        2,
        "task-notification",
        'Agent "Strip </summary> from the gauge notes" failed · status: failed · error: The gauge notes are read-only.',
      ],
      [3, "task-notification", 'Background command "Render the <svg> weir chart" completed (exit code 0)'],
      quoted(4),
      quoted(5),
    ],
  );
  const whole = store.readSession({ session: MARKED_NATIVE, whole: true });
  assert.deepEqual(
    whole.items.map((each) => [each.at, each.origin ?? null, each.text]),
    MARKED.map(([, text], n) => [n, [1, 2, 3].includes(n) ? "task-notification" : null, text]),
  );
});

test("session_read by session and at returns the notification's whole text with its origin", (t) => {
  const store = setUp(t);
  const hit = hitAt(store, ["lighthouse"], 2);
  const read = store.readSession({ session: hit.session, at: hit.at });
  const item = read.items.find((each) => each.at === hit.at);
  assert.deepEqual(item, {
    at: 2,
    role: "user",
    origin: "task-notification",
    timeMs: hit.timeMs,
    text: AGENT,
    cut: false,
  });
  const whole = store.readSession({ session: hit.session, whole: true });
  assert.deepEqual(
    whole.items.map((each) => [each.at, each.origin ?? null]),
    ENTRIES.map((_, at) => [at, [2, 4, 5].includes(at) ? "task-notification" : null]),
  );
  assert.deepEqual(
    whole.items.map((each) => each.text),
    ENTRIES.map(([, text]) => text),
    "every entry's retained text is unchanged",
  );
});

const FAMILY = "3c5e0a1b-0000-4000-8000-00000000000d";
/** The agent id of a subagent whose own session is in the store, and of one whose session is not. */
const KEPT_AGENT = "a7c1e9d2b3f4a586";
const LOST_AGENT = "a0b9c8d7e6f5a413";
/** The prompt the kept subagent was started with: its session's first user entry, so its title. */
const CHILD_PROMPT = "Count the eel ladders on the weir survey.";

/**
 * A store with a main session that holds the notifications of a subagent whose session is kept (1), of one whose
 * session is not (2) and of a background command (3), and the kept subagent's own session at the path Claude Code
 * gives it, its lines carrying the main session's id and its agent id; synced.
 */
function familyOf(t: TestContext): Store {
  const lines = [CHILD_PROMPT, "There are 4 eel ladders on the weir."].map((text, i) =>
    JSON.stringify({
      type: i === 0 ? "user" : "assistant",
      sessionId: FAMILY,
      agentId: KEPT_AGENT,
      isSidechain: true,
      cwd: "/tmp/harbour",
      timestamp: new Date(Date.UTC(2026, 3, 7, 10, i)).toISOString(),
      message: i === 0 ? { role: "user", content: text } : { role: "assistant", content: [{ type: "text", text }] },
    }),
  );
  const child: [string, string] = [
    join("-tmp-harbour", FAMILY, "subagents", `agent-${KEPT_AGENT}.jsonl`),
    `${lines.join("\n")}\n`,
  ];
  const entries: ["user" | "assistant", string][] = [
    ["user", "Survey the weir: eel ladders, fish pass and gauge."],
    [
      "user",
      notification(KEPT_AGENT, {
        status: "completed",
        summary: 'Agent "Count the eel ladders" finished',
        result: "The weir has 4 eel ladders.",
      }),
    ],
    [
      "user",
      notification(LOST_AGENT, {
        status: "completed",
        summary: 'Agent "Measure the eel pass" finished',
        result: "The eel pass is 3 metres wide.",
      }),
    ],
    [
      "user",
      notification("b5e6f7a8", {
        status: "completed",
        summary: 'Background command "Plot the eel counts" completed (exit code 0)',
      }),
    ],
  ];
  return storeOf(t, [[FAMILY, entries]], [child]);
}

/** The session id of the kept subagent, as a listing of the main session's children gives it. */
function keptChild(store: Store): string {
  const listed = store.searchSessions({ parent: FAMILY });
  assert.equal(listed.mode, "sessions");
  const children = listed.mode === "sessions" ? listed.sessions : [];
  assert.equal(children.length, 1, JSON.stringify(children));
  return String(children[0]?.session);
}

// A notification names its task by the task id, which for a subagent is the agent id that its own session's links
// record; the hit and the read item name that session's id in child, so the next read is session_read of child. A
// subagent whose session is not kept and a background command, which has no session, give no child and no error.
test("a notification of a kept subagent names its session in child, others name none", (t) => {
  const store = familyOf(t);
  const child = keptChild(store);
  const at = (n: number) => {
    const hits = hitsOf(store, ["eel"], { session: FAMILY });
    const hit = hits.find((each) => each.at === n);
    assert.ok(hit !== undefined, JSON.stringify(hits));
    return hit;
  };
  assert.equal(at(1).origin, "task-notification");
  assert.equal(at(1).child, child);
  for (const n of [2, 3]) {
    assert.equal(at(n).origin, "task-notification");
    assert.ok(!("child" in at(n)), `entry ${n} names no child`);
  }
  assert.ok(!("child" in at(0)), "an entry that is no notification names no child");
  const grouped = store.searchSessions({ queries: ["eel"], session: FAMILY, group: "session" });
  assert.equal(grouped.mode, "groups");
  const group = grouped.mode === "groups" ? grouped.groups[0] : undefined;
  assert.ok(group !== undefined && !("child" in group), "child is a hit's, not its group's");
  assert.deepEqual(
    group?.hits.map((hit) => [hit.at, hit.child ?? null]),
    [0, 1, 2, 3].map((n) => [n, n === 1 ? child : null]),
  );
  const read = store.readSession({ session: FAMILY, whole: true });
  assert.deepEqual(
    read.items.map((item) => [item.at, item.origin ?? null, item.child ?? null]),
    [
      [0, null, null],
      [1, "task-notification", child],
      [2, "task-notification", null],
      [3, "task-notification", null],
    ],
  );
  const opened = store.readSession({ session: child });
  assert.equal(opened.title, CHILD_PROMPT);
  assert.equal(opened.subagent, true);
});

// Excerpts are built after ranking from the rows already chosen, so the hits and their order are the ones the search
// gave before notifications were folded. The lists below are what it gave then.
test("the hits and their order are unchanged", (t) => {
  const store = setUp(t);
  const order = (queries: string[], extra: Record<string, unknown> = {}) =>
    hitsOf(store, queries, extra).map((hit) => `${hit.title.startsWith("Please") ? "main" : "other"} ${hit.at}`);
  assert.deepEqual(order(["harbour"]), ["other 0", "main 0", "main 1", "main 3", "other 1"]);
  assert.deepEqual(order(["completed"]), ["main 4", "main 9", "main 7", "other 1"]);
  assert.deepEqual(order(["tide", "lighthouse"]), ["main 2", "main 0", "main 3"]);
  assert.deepEqual(order(["osprey", "buoy"]), ["main 5", "main 8", "main 7"]);
  assert.deepEqual(order(["harbour"], { role: "dialogue" }), ["other 0", "main 0", "main 1", "main 3", "other 1"]);
  // Role user keeps what a person typed: the notifications are left out.
  assert.deepEqual(order(["harbour"], { role: "user" }), ["other 0", "main 0"]);
  assert.deepEqual(order(["harbour", "log"], { session: NATIVE }), ["main 0", "main 1", "main 3", "main 2", "main 4"]);
});

// Two main sessions can share a native id (a session file copied into another project's directory), and a subagent's
// link names its parent by that id. A notification then names no child: the link cannot tell which of the two started
// the subagent, so a notification in the other one does not name it, and the subagent's own read names no parent.
test("a notification names no child whose parent link does not resolve to the session that reports it", (t) => {
  const lines = [CHILD_PROMPT, "There are 4 eel ladders on the weir."].map((text, i) =>
    JSON.stringify({
      type: i === 0 ? "user" : "assistant",
      sessionId: FAMILY,
      agentId: KEPT_AGENT,
      isSidechain: true,
      cwd: "/tmp/quay",
      timestamp: new Date(Date.UTC(2026, 3, 7, 10, i)).toISOString(),
      message: i === 0 ? { role: "user", content: text } : { role: "assistant", content: [{ type: "text", text }] },
    }),
  );
  const reported = notification(KEPT_AGENT, {
    status: "completed",
    summary: 'Agent "Count the eel ladders" finished',
    result: "The weir has 4 eel ladders.",
  });
  const sibling = [
    claudeLine(FAMILY, 0, "user", "Survey the quay: eel ladders only."),
    claudeLine(FAMILY, 1, "user", reported),
  ].join("\n");
  const store = storeOf(
    t,
    [
      [
        FAMILY,
        [
          ["user", "Survey the weir: eel ladders, fish pass and gauge."],
          ["user", reported],
        ],
      ],
    ],
    [
      [join("-tmp-quay", `${FAMILY}.jsonl`), `${sibling}\n`],
      [join("-tmp-quay", FAMILY, "subagents", `agent-${KEPT_AGENT}.jsonl`), `${lines.join("\n")}\n`],
    ],
  );
  const found = store.searchSessions({ queries: ["ladders"], role: "dialogue" });
  assert.equal(found.mode, "hits");
  const notices = (found.mode === "hits" ? found.hits : []).filter((hit) => hit.origin === "task-notification");
  assert.equal(notices.length, 2);
  const listed = store.searchSessions({ limit: 10 });
  const children = (listed.mode === "sessions" ? listed.sessions : []).filter((session) => session.subagent);
  assert.deepEqual(
    children.map((child) => child.parent),
    [undefined],
  );
  for (const hit of notices) {
    assert.ok(!("child" in hit), `${hit.session} names no child`);
    const read = store.readSession({ session: hit.session, at: hit.at, before: 0, after: 0 });
    assert.ok(!("child" in (read.items[0] ?? {})), `${hit.session}: its read item names no child`);
  }
});

/** An ISO time on a fixed day, minute minutes after 09:00 UTC. */
const time = (minute: number): string => new Date(Date.UTC(2026, 2, 3, 9, minute)).toISOString();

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

test("a dialogue search ranks typed and assistant turns ahead of a notification echoing them", (t) => {
  const { roots, root, store } = sessionStore(t);
  const echo = [
    "<task-notification>",
    "<task-id>z1</task-id>",
    "<status>completed</status>",
    '<summary>Agent "zircon zircon" finished</summary>',
    "<result>zircon zircon zircon</result>",
    "</task-notification>",
  ].join("\n");
  writeClaude(roots, {
    id: "zircon",
    cwd: join(root, "quay"),
    steps: [
      {
        time: time(0),
        say: "user",
        text: "Please look into the zircon gauge drift on the northern quay and compare it with last winter's readings.",
      },
      { time: time(1), say: "assistant", text: "I will start an agent to inspect the zircon gauge." },
      { time: time(2), say: "user", text: echo },
    ],
  });
  store.syncSessions(roots);
  const hitsOf = (query: SessionSearchQuery) => {
    const result = searchOf(store, query);
    return result.mode === "hits" ? result.hits : [];
  };
  const all = hitsOf({ queries: ["zircon"] });
  assert.equal(all.length, 3);
  assert.equal(all[0]?.origin, "task-notification", "without a role the order is the index's own");
  const dialogue = hitsOf({ queries: ["zircon"], role: "dialogue" });
  assert.deepEqual(
    dialogue.map((hit) => hit.origin ?? null),
    [null, null, "task-notification"],
    "the person's and the assistant's turns come first, the delivery is still found",
  );
  assert.deepEqual(
    dialogue
      .slice(0, 2)
      .map((hit) => hit.role)
      .sort(),
    ["assistant", "user"],
  );
  assert.deepEqual(
    hitsOf({ queries: ["finished"], role: "dialogue" }).map((hit) => hit.origin),
    ["task-notification"],
    "a delivery a query names alone is found",
  );
});
