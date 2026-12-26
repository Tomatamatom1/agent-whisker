// session_read and session_search for long sessions, through the real MCP protocol on synthetic pi and Antigravity
// sessions under a fake home: outline: true lists entries as one-line previews; a role filter that reached the end of
// its entries says which later entries hold none; the default budget is 8,192 bytes; an Antigravity user step's
// uploaded images show as [image: name] marks; and a listing gives a long session's latest user request (recent), never
// a Claude Code task notification after it.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { TOOL_DEFINITIONS } from "../../packages/mcp/src/tools/definitions.ts";
import { dirAt, fileAt } from "../cli/cli-helpers.ts";
import { rawStep, userStep, writeConversation, writeSummaries } from "../core/antigravity-fixtures.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

/**
 * The session_read budget an answer keeps to without max_bytes: 8 KB, 8,192 bytes, inline in a client's tool output
 * with room for the answer's own fields, below the 10,000 bytes from which Antigravity stores a tool's output in a file
 * instead.
 */
const DEFAULT_READ_BYTES = 8 * 1024;

/** The bytes of an outline preview at most, its ellipsis included. */
const PREVIEW_BYTES = 120;

/**
 * Writes a pi session id under homeDir, one line per row: [role, text] said, or ["tool", name] an assistant message
 * holding one tool call of that name, whose result the next ["result", text] row gives.
 */
function writePi(homeDir: string, id: string, rows: readonly (readonly [string, string])[]): void {
  const time = (i: number) => new Date(Date.UTC(2026, 9, 3) + i * 1000).toISOString();
  const lines: unknown[] = [{ type: "session", version: 3, id, timestamp: time(0), cwd: "/work" }];
  let call = 0;
  for (const [i, [role, text]] of rows.entries()) {
    const message =
      role === "tool"
        ? { role: "assistant", content: [{ type: "toolCall", id: `c${++call}`, name: text, arguments: { n: i } }] }
        : role === "result"
          ? { role: "toolResult", toolCallId: `c${call}`, toolName: "read", content: [{ type: "text", text }] }
          : { role, content: [{ type: "text", text }] };
    lines.push({ type: "message", id: `m${i}`, timestamp: time(i), message });
  }
  const dir = dirAt(homeDir, ".pi", "agent", "sessions", "--work--");
  writeFileSync(
    join(dir, `2026-10-03T00-00-00-000Z_${id}.jsonl`),
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
  );
}

type Item = { at?: number; who: string; time: string; text: string; cut?: true | "retained"; bytes?: number };
type Read = { entries: number; from: number; to: number; items: Item[]; note?: string; next?: number };

/** A started server over lib's store after a sync of the sessions under its home. */
async function serve(t: TestContext, lib: ReturnType<typeof library>) {
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  return {
    read: async (args: Record<string, unknown>): Promise<Read> => {
      const outcome = await client.call("session_read", args);
      assert.equal(outcome.isError, false, outcome.text);
      return outcome.value as Read;
    },
    text: async (name: string, args: Record<string, unknown>) => (await client.call(name, args)).text,
    call: client.call.bind(client),
  };
}

/** A long session: a user request with a long, multi-line text every tenth entry, tool calls and results between. */
function longSession(): [string, string][] {
  const rows: [string, string][] = [];
  for (let turn = 0; turn < 40; turn++) {
    rows.push(["user", `Request ${turn}:\n  please   look at\tthe ${"ferret ".repeat(40)}config`]);
    rows.push(["assistant", `Looking at request ${turn}. ${"detail ".repeat(60)}`]);
    for (let k = 0; k < 4; k++) {
      rows.push(["tool", `read_${turn}_${k}`]);
      rows.push(["result", `output ${"z".repeat(500)}`]);
    }
  }
  return rows;
}

// outline: true answers with one-line previews of at most 120 bytes (whitespace collapsed, … and cut: true when
// shortened) and every item's whole size in bytes, so the user requests of a long session fit in one answer.
test("session_read outline: true lists entries as one-line previews with their sizes", async (t: TestContext) => {
  const lib = library(t);
  writePi(lib.homeDir, "long", longSession());
  const server = await serve(t, lib);
  const outline = await server.read({ session: "long", outline: true, role: "user", from: 0 });
  assert.ok(outline.items.length >= 30, `${outline.items.length} user requests in one answer`);
  // The rest of the forty come in the next read.
  const rest = await server.read({ session: "long", outline: true, role: "user", from: outline.next });
  assert.equal(rest.next, undefined);
  assert.equal(outline.items.length + rest.items.length, 40, "every user request in two answers");
  for (const [turn, item] of [...outline.items, ...rest.items].entries()) {
    assert.equal(item.who, "user");
    assert.ok(Buffer.byteLength(item.text) <= PREVIEW_BYTES, item.text);
    assert.ok(!/\s{2}|[\n\t]/.test(item.text), "whitespace is collapsed");
    assert.ok(item.text.startsWith(`Request ${turn}: please look at the ferret`), item.text);
    assert.ok(item.text.endsWith("…"));
    assert.equal(item.cut, true);
    assert.equal(
      item.bytes,
      Buffer.byteLength(`Request ${turn}:\n  please   look at\tthe ${"ferret ".repeat(40)}config`),
    );
  }
  const size = Buffer.byteLength(JSON.stringify(outline));
  assert.ok(size < DEFAULT_READ_BYTES, `${size} bytes`);
  assert.ok(!/Ignored/.test(outline.note ?? ""), "outline is not ignored");
  assert.match(outline.note ?? "", /read at without outline/);
  // A short entry is shown whole, with its size and no cut.
  writePi(lib.homeDir, "short", [
    ["user", "Short   question?"],
    ["assistant", "Short answer."],
  ]);
  const server2 = await serve(t, lib);
  const short = await server2.read({ session: "short", outline: true });
  assert.deepEqual(
    short.items.map((item) => [item.at, item.who, item.text, item.cut, item.bytes]),
    [
      [0, "user", "Short question?", undefined, 17],
      [1, "assistant", "Short answer.", undefined, 13],
    ],
  );
  // The other locators work as without outline: a tail of the last three dialogue entries.
  const tail = await server.read({ session: "long", outline: true, role: "dialogue", tail: 3 });
  assert.deepEqual(
    tail.items.map((item) => item.who),
    ["assistant", "user", "assistant"],
  );
  // The schema lists outline with a short description.
  const read = TOOL_DEFINITIONS[4];
  assert.equal(read.name, "session_read");
  const outlineSchema = (read.inputSchema.properties as Record<string, { type: string }>).outline;
  assert.equal(outlineSchema?.type, "boolean");
});

// A read with a role that reached the last entry of that role says that the entries after to hold none of it, so a
// caller does not read them again with role: "all" to make sure.
test("session_read with a role says when the entries after the answer hold none of that role", async (t) => {
  const lib = library(t);
  writePi(lib.homeDir, "ending", [
    ["user", "Plan the garden."],
    ["assistant", "Planned."],
    ["user", "Now the compost."],
    ["assistant", "On it."],
    ["tool", "read"],
    ["result", "compost ok"],
    ["tool", "read"],
    ["result", "compost done"],
  ]);
  const server = await serve(t, lib);
  const tail = await server.read({ session: "ending", tail: 2, role: "dialogue" });
  assert.equal(tail.to, 3);
  // pi's successful tool results are no entries of their own: the two calls are entries 4 and 5.
  assert.equal(tail.entries, 6);
  assert.equal(tail.next, undefined);
  assert.match(tail.note ?? "", /Entries 4\.\.5 hold no user or assistant entries\./);
  const users = await server.read({ session: "ending", from: 0, role: "user" });
  assert.match(users.note ?? "", /Entries 3\.\.5 hold no user entries\./);
  const none = await server.read({ session: "ending", from: 4, role: "user" });
  assert.equal(none.items.length, 0);
  assert.match(none.note ?? "", /Entries 4\.\.5 hold no user entries\./);
  // Without a role, or with one whose last entry is the session's last, there is no such note.
  const all = await server.read({ session: "ending", tail: 2 });
  assert.ok(!/hold no/.test(all.note ?? ""), String(all.note));
  const tools = await server.read({ session: "ending", tail: 1, role: "tool" });
  assert.ok(!/hold no/.test(tools.note ?? ""), String(tools.note));
});

// Without max_bytes an answer keeps to 8,192 bytes, which a client shows inline; max_bytes still raises it without a
// cap.
test("session_read keeps to 8,192 bytes by default and max_bytes raises it", async (t) => {
  const lib = library(t);
  writePi(lib.homeDir, "long", longSession());
  const server = await serve(t, lib);
  const read = TOOL_DEFINITIONS[4];
  assert.equal(read.name, "session_read");
  const maxBytes = (read.inputSchema.properties as Record<string, { description: string }>).max_bytes;
  assert.match(maxBytes?.description ?? "", /default 8192,/);
  for (const args of [{ from: 0 }, { tail: 30 }, { at: 100, before: 20, after: 20 }]) {
    const text = await server.text("session_read", { session: "long", ...args });
    const bytes = Buffer.byteLength(text);
    assert.ok(bytes <= DEFAULT_READ_BYTES, `${JSON.stringify(args)}: ${bytes} bytes`);
    assert.ok(bytes < 10_000, `${JSON.stringify(args)}: ${bytes} bytes stay below Antigravity's 10,000`);
    assert.ok(bytes > DEFAULT_READ_BYTES / 2, `${JSON.stringify(args)}: ${bytes} bytes fill the budget`);
  }
  const large = await server.text("session_read", { session: "long", from: 0, max_bytes: 64 * 1024 });
  assert.ok(Buffer.byteLength(large) > 32 * 1024);
});

/** Writes an Antigravity conversation under lib's home with steps, titled title. */
function writeAntigravity(homeDir: string, id: string, title: string, steps: Parameters<typeof writeConversation>[1]) {
  const install = join(homeDir, ".gemini", "antigravity-cli");
  writeConversation(join(install, "conversations", `${id}.db`), steps);
  writeSummaries(install, [{ id, title, workspace: pathToFileURL(join(homeDir, "work")).href }]);
}

// An image a user attached to an Antigravity step (19.9: 1 media type, 2 bytes, 4 source, 5 saved path) shows as
// [image: its saved file name] after the text, or alone when the step holds no text, whatever the size of its bytes;
// one with no saved path, of an image media type, shows as [image]; search finds the marks too.
test("antigravity user steps show their uploaded images as marks", async (t) => {
  const lib = library(t);
  const T0 = Date.UTC(2026, 10, 30, 9);
  const upload = (n: number) =>
    pathToFileURL(
      join(lib.homeDir, ".gemini", "antigravity-cli", "brain", "c1", ".user_uploaded", `uploaded_media_${n}_17961.jpg`),
    ).href;
  const media = (n: number, bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0])) =>
    [
      9,
      [
        [1, "image/jpeg"],
        [2, bytes],
        [4, "clipboard"],
        [5, upload(n)],
      ],
    ] as const;
  // A multi-megabyte screenshot, as real uploads are: its bytes are never read as a message.
  const screenshot = new Uint8Array(3 * 1024 * 1024 + 17).fill(0x0a);
  writeAntigravity(lib.homeDir, "a1000000-0000-4000-8000-0000000000a1", "Model screenshot", [
    rawStep(T0, 14, [[19, [[2, "look at this model"], [3, [[1, "look at this model"]]], media(0, screenshot)]]]),
    rawStep(T0 + 1000, 15, [[20, [[1, "It is the Piccolo model."]]]]),
    rawStep(T0 + 2000, 14, [[19, [media(0), media(1)]]]),
    rawStep(T0 + 3000, 14, [
      [
        19,
        [
          [2, "inline"],
          [3, [[1, "inline"]]],
          [
            9,
            [
              [1, "image/png"],
              [2, new Uint8Array([1, 2, 3])],
            ],
          ],
        ],
      ],
    ]),
    rawStep(T0 + 3500, 14, [
      [
        19,
        [
          [2, "two inline, a named one and a document"],
          [3, [[1, "two inline, a named one and a document"]]],
          [9, [[1, "image/png"]]],
          media(2),
          [9, [[1, "image/webp"]]],
          [
            9,
            [
              [1, "application/pdf"],
              [5, "/x/.user_uploaded/notes.pdf"],
            ],
          ],
        ],
      ],
    ]),
    userStep(T0 + 4000, "a path in the text /x/.user_uploaded/uploaded_media_9.png is no upload"),
  ]);
  const server = await serve(t, lib);
  const read = await server.read({ session: "a1000000-0000-4000-8000-0000000000a1", whole: true });
  assert.deepEqual(
    read.items.map((item) => [item.who, item.text]),
    [
      ["user", "look at this model\n[image: uploaded_media_0_17961.jpg]"],
      ["assistant", "It is the Piccolo model."],
      ["user", "[image: uploaded_media_0_17961.jpg] [image: uploaded_media_1_17961.jpg]"],
      ["user", "inline\n[image]"],
      ["user", "two inline, a named one and a document\n[image] [image: uploaded_media_2_17961.jpg] [image]"],
      ["user", "a path in the text /x/.user_uploaded/uploaded_media_9.png is no upload"],
    ],
  );
  const grep = await server.call("session_grep", { pattern: "[image", fixed: true, harness: "antigravity" });
  assert.equal((grep.value as { entries: number }).entries, 4, grep.text);
});

// A listing gives a session whose latest user request is not its title that request as recent, one line of at most
// 100 bytes; a session whose title is its only request has none.
test("a session listing gives the latest user request as recent", async (t) => {
  const lib = library(t);
  const rows: [string, string][] = [["user", "Plan the garden beds."]];
  for (let k = 0; k < 6; k++) rows.push(["assistant", `step ${k}`], ["tool", "read"], ["result", "ok"]);
  rows.push(["user", `Now   switch to the\npiccolo model ${"notes ".repeat(30)}`], ["assistant", "Switching."]);
  rows.push(["tool", "read"], ["result", "ok"]);
  writePi(lib.homeDir, "drift", rows);
  writePi(lib.homeDir, "single", [
    ["user", "Plan the garden beds."],
    ["assistant", "Planned."],
  ]);
  const server = await serve(t, lib);
  const listed = (await server.call("session_search", {})).value as {
    sessions: { harness: string; title: string; entries: number; recent?: string }[];
  };
  const drift = listed.sessions.find((s) => s.harness === "pi" && s.entries > 2);
  const single = listed.sessions.find((s) => s.harness === "pi" && s.entries === 2);
  assert.equal(drift?.title, "Plan the garden beds.");
  assert.ok(drift?.recent?.startsWith("Now switch to the piccolo model notes"), String(drift?.recent));
  assert.ok(Buffer.byteLength(drift?.recent ?? "") <= 100);
  assert.ok(drift?.recent?.endsWith("…"));
  assert.equal(single?.recent, undefined);
});

// A visible user request starting with markup is still the latest request: a prompt opening with HTML, or a paste
// whose pasted_content tags recent drops as the title does; a session whose only request is such a paste has none.
test("a session listing's recent is the latest request even when it starts with markup", async (t) => {
  const lib = library(t);
  writePi(lib.homeDir, "markup", [
    ["user", "Plan the garden beds."],
    ["assistant", "Planned."],
    ["user", "<div> why does this flex child overflow its container?"],
    ["assistant", "min-width: auto."],
  ]);
  writePi(lib.homeDir, "pasted", [
    ["user", "Sort out the build."],
    ["assistant", "Sorted."],
    ["user", "Earlier topic."],
    ["assistant", "Done."],
    ["user", '<pasted_content id="1">TypeError: x is undefined</pasted_content>\nwhat broke here?'],
    ["assistant", "x was never set."],
  ]);
  writePi(lib.homeDir, "paste-only", [
    ["user", '<pasted_content id="1">only a paste</pasted_content>'],
    ["assistant", "Read."],
  ]);
  const server = await serve(t, lib);
  const listed = (await server.call("session_search", {})).value as {
    sessions: { title: string; recent?: string }[];
  };
  const recent = (title: string) => listed.sessions.find((s) => s.title === title)?.recent;
  assert.equal(recent("Plan the garden beds."), "<div> why does this flex child overflow its container?");
  assert.equal(recent("Sort out the build."), "TypeError: x is undefined what broke here?");
  assert.ok(
    listed.sessions.some((s) => s.title === "only a paste" && s.recent === undefined),
    JSON.stringify(listed.sessions),
  );
});

/** Writes a Claude Code session native under lib's home in /work/notified, one user or assistant message per row. */
function writeClaudeRows(homeDir: string, native: string, rows: readonly (readonly ["user" | "assistant", string])[]) {
  const lines = rows.map(([role, text], i) =>
    JSON.stringify({
      type: role,
      sessionId: native,
      cwd: "/work/notified",
      timestamp: new Date(Date.UTC(2026, 10, 2, 9, i)).toISOString(),
      message: { role, content: role === "user" ? text : [{ type: "text", text }] },
    }),
  );
  fileAt(join(homeDir, ".claude", "projects", "-work-notified", `${native}.jsonl`), `${lines.join("\n")}\n`);
}

// recent skips the Claude Code task notifications after a session's latest request, whether one names a single task or
// a stopped batch of twelve, as session_read marks them: the request before them is recent. A visible request that
// only starts with markup, even a single line opening with the notification tag, is still recent.
test("a session listing's recent skips Claude Code task notifications", async (t) => {
  const lib = library(t);
  const single = [
    "<task-notification>",
    "<task-id>a1b2c3d4e5f60718</task-id>",
    "<status>completed</status>",
    '<summary>Agent "Check the logs" finished</summary>',
    "<result>All clear.</result>",
    "</task-notification>",
  ].join("\n");
  const batch = [
    "<task-notification>",
    ...Array.from({ length: 12 }, (_, i) => `<task-id>b${String(i).padStart(15, "0")}</task-id>`),
    "<status>stopped</status>",
    "<summary>12 background tasks were stopped</summary>",
    "</task-notification>",
  ].join("\n");
  writeClaudeRows(lib.homeDir, "6d1f0b2c-0000-4000-8000-0000000000a1", [
    ["user", "老标题提问"],
    ["assistant", "好的。"],
    ["user", "帮我执行吧"],
    ["assistant", "开始执行。"],
    ["user", single],
    ["assistant", "日志没有问题。"],
    ["user", batch],
  ]);
  writeClaudeRows(lib.homeDir, "6d1f0b2c-0000-4000-8000-0000000000a2", [
    ["user", "Lay out the sidebar."],
    ["assistant", "Laid out."],
    ["user", "<div> why does this flex child overflow its container?"],
  ]);
  writeClaudeRows(lib.homeDir, "6d1f0b2c-0000-4000-8000-0000000000a3", [
    ["user", "Read the hook docs."],
    ["assistant", "Read."],
    ["user", "<task-notification> what is this tag?"],
  ]);
  const server = await serve(t, lib);
  const read = await server.read({ session: "6d1f0b2c-0000-4000-8000-0000000000a1", tail: 3 });
  const origins = read.items.map((item) => (item as { origin?: string }).origin);
  assert.deepEqual(origins.slice(-1), ["task-notification"], JSON.stringify(read.items));
  const listed = (await server.call("session_search", { harness: "claude" })).value as {
    sessions: { title: string; recent?: string }[];
  };
  const recent = (title: string) => listed.sessions.find((s) => s.title === title)?.recent;
  assert.equal(recent("老标题提问"), "帮我执行吧", JSON.stringify(listed.sessions));
  assert.equal(recent("Lay out the sidebar."), "<div> why does this flex child overflow its container?");
  assert.equal(recent("Read the hook docs."), "<task-notification> what is this tag?");
});
