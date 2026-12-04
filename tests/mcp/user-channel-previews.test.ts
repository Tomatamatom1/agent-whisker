// How previews show what no person typed and what a person pasted (E134), through the real MCP protocol on made-up
// Claude Code and Codex sessions under a fake home: session_read's outline, a listing's recent and session_search's
// excerpts show a task notification by what it reports, a Codex subagent notification by its status and text, and an
// agent message by its report, never the envelope; pasted_content tags never show, a large paste is marked with its
// size and a small one is not, and a pasted request stays a user entry; leading system-reminder blocks are left out
// of previews (unless nothing follows them, or the query is only in them) while a full session_read keeps the text as
// retained. session_grep's matches carry origin in core, MCP and the CLI.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { openStore, sessionRoots } from "../../packages/core/src/index.ts";
import { assertExit, cli } from "../cli/cli-helpers.ts";
import { type MadeUp, writeClaude, writeCodex } from "../helpers/session-writers.ts";
import { library, startServer, withStore } from "./mcp-helpers.ts";

type Step = MadeUp["steps"][number];
const T0 = Date.UTC(2026, 10, 20, 9);
const at = (minute: number) => new Date(T0 + minute * 60_000).toISOString();
const user = (minute: number, text: string): Step => ({ time: at(minute), say: "user", text });
const assistant = (minute: number, text: string): Step => ({ time: at(minute), say: "assistant", text });

const KESTREL = "7c000000-0000-4000-8000-000000000001";
const FALCON = "7c000000-0000-4000-8000-000000000002";
const PASTE = "7c000000-0000-4000-8000-000000000003";
const HERON = "7c000000-0000-4000-8000-000000000004";
const CWD = "/made/up/cliffs";

const TASK = [
  "<task-notification>",
  "<task-id>a1b2c3d4e5f60718</task-id>",
  "<tool-use-id>toolu_01abc</tool-use-id>",
  "<output-file>/private/tmp/claude-501/tasks/a1b2c3d4e5f60718.output</output-file>",
  "<status>completed</status>",
  '<summary>Agent "Count kestrel chicks" finished</summary>',
  "<result>Four kestrel chicks in box two.</result>",
  "</task-notification>",
].join("\n");

const AGENT_MESSAGE = [
  "Another Claude session sent a message:",
  '<agent-message from="session-cliff">',
  "[Subagent hand-back] The subagent you started has finished. The report follows:",
  "The kestrel report: two boxes empty.",
  "</agent-message>",
].join("\n");

/** A paste of 6,000 bytes, closed by a tag carrying the id as Claude Code writes it. */
const BIG = "kestrel log line with nothing new in it\n".repeat(150);
const BIG_PASTE = `<pasted_content id="86d3">${BIG}</pasted_content id="86d3">\nwhy does the kestrel log fail?`;
const SMALL_PASTE = '<pasted_content id="1">TypeError: kestrel is undefined</pasted_content>\nwhat broke?';

const REMINDED =
  "<system-reminder>\nToday is a fine day for fieldwork.\n</system-reminder>\n<system-reminder>more context</system-reminder>\nTrack the kestrel nest boxes.";

const KESTREL_STEPS: Step[] = [
  user(0, REMINDED),
  assistant(1, "Tracking."),
  user(2, TASK),
  user(3, AGENT_MESSAGE),
  user(4, BIG_PASTE),
  user(5, SMALL_PASTE),
  assistant(6, "Fixed."),
  user(7, "<system-reminder>only a reminder about kestrel boxes</system-reminder>"),
];

const SUBAGENT_DONE =
  '<subagent_notification>\n{"agent_path":"/root/heron_counter","status":{"completed":"Twelve heron nests found."}}\n</subagent_notification>';
const SUBAGENT_TORN = '<subagent_notification>\n{"agent_path":"/root/heron_mapper","status":{"comp';

type Item = { at?: number; who: string; origin?: string; text: string; cut?: true | "retained"; bytes?: number };
type Hit = { session: string; at: number; who: string; origin?: string; text: string };

async function serve(t: TestContext) {
  const lib = library(t);
  const roots = sessionRoots({}, lib.homeDir);
  writeClaude(roots, { id: KESTREL, cwd: CWD, steps: KESTREL_STEPS });
  writeClaude(roots, {
    id: FALCON,
    cwd: CWD,
    steps: [
      user(10, "Plan the falcon survey."),
      assistant(11, "Planned."),
      user(
        12,
        "<system-reminder>\nThe date is 2026-11-20.\n</system-reminder>\nNow compare the falcon counts with last year.",
      ),
      assistant(13, "Compared."),
      user(14, TASK),
    ],
  });
  writeClaude(roots, {
    id: PASTE,
    cwd: CWD,
    steps: [
      user(20, "Sort the falcon logs."),
      assistant(21, "Sorted."),
      user(22, `<pasted_content id="9">${BIG}</pasted_content id="9">\nwhy is this falcon log so long?`),
    ],
  });
  writeCodex(roots, {
    id: HERON,
    cwd: CWD,
    steps: [
      user(30, "Survey the heron nests by the lake."),
      assistant(31, "Spawning heron counters."),
      user(32, SUBAGENT_DONE),
      user(33, SUBAGENT_TORN),
    ],
  });
  withStore(lib.home, (store) => store.syncSessions(roots));
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const call = async (name: string, args: Record<string, unknown>) => {
    const outcome = await client.call(name, args);
    assert.equal(outcome.isError, false, outcome.text);
    return outcome.value as Record<string, unknown>;
  };
  return { lib, call };
}

test("outline previews show notices by what they report and pastes without tags; a full read keeps the text", async (t) => {
  const { call } = await serve(t);
  const outline = (await call("session_read", { session: KESTREL, whole: true, outline: true })).items as Item[];
  const by = new Map(outline.map((item) => [item.at, item]));
  assert.equal(by.get(0)?.text, "Track the kestrel nest boxes.");
  assert.equal(by.get(0)?.who, "user");
  assert.equal(by.get(0)?.origin, undefined);
  assert.equal(
    by.get(2)?.text,
    'Agent "Count kestrel chicks" finished · status: completed · result: Four kestrel chicks in box two.',
  );
  assert.equal(by.get(2)?.origin, "task-notification");
  assert.equal(by.get(2)?.bytes, Buffer.byteLength(TASK), "bytes stays the whole entry's size");
  assert.equal(by.get(3)?.text, "The kestrel report: two boxes empty.");
  assert.equal(by.get(3)?.origin, "agent-message");
  const big = by.get(4);
  assert.ok(big?.text.startsWith("[pasted 6 KB] kestrel log line"), String(big?.text));
  assert.ok(!big?.text.includes("pasted_content"), String(big?.text));
  assert.equal(big?.who, "user");
  assert.equal(big?.origin, undefined, "a pasted request is the person's");
  assert.equal(by.get(5)?.text, "TypeError: kestrel is undefined what broke?");
  assert.equal(
    by.get(7)?.text,
    "<system-reminder>only a reminder about kestrel boxes</system-reminder>",
    "nothing follows the reminder: the text is shown as it is",
  );
  // A full read shows the retained text unchanged.
  const full = (await call("session_read", { session: KESTREL, whole: true })).items as Item[];
  const whole = new Map(full.map((item) => [item.at, item.text]));
  assert.equal(whole.get(0), REMINDED);
  assert.equal(whole.get(3), AGENT_MESSAGE);
  assert.equal(whole.get(4), BIG_PASTE);
  // role user keeps both pastes and the reminded request, and no notice.
  const users = (await call("session_read", { session: KESTREL, whole: true, outline: true, role: "user" }))
    .items as Item[];
  assert.deepEqual(
    users.map((item) => item.at),
    [0, 4, 5, 7],
  );
});

test("a Codex subagent notification previews as its status and text, a torn one without its tag", async (t) => {
  const { call } = await serve(t);
  const outline = (await call("session_read", { session: HERON, whole: true, outline: true })).items as Item[];
  const by = new Map(outline.map((item) => [item.at, item]));
  assert.equal(by.get(2)?.text, "Subagent completed · Twelve heron nests found.");
  assert.equal(by.get(2)?.origin, "task-notification");
  assert.ok(!(by.get(3)?.text ?? "<").startsWith("<subagent_notification>"), String(by.get(3)?.text));
  assert.ok(by.get(3)?.text.includes("heron_mapper"), String(by.get(3)?.text));
  assert.equal(by.get(3)?.origin, "task-notification");
  const found = await call("session_search", { queries: ["heron nests found"], session: HERON });
  const hit = (found.hits as Hit[]).find((each) => each.at === 2);
  assert.equal(hit?.text, "Subagent completed · Twelve heron nests found.");
});

test("a listing's recent leaves out leading reminders and marks a large paste", async (t) => {
  const { call } = await serve(t);
  const listed = (await call("session_search", { harness: "claude" })).sessions as {
    session: string;
    title: string;
    recent?: string;
  }[];
  const recent = (title: string) => listed.find((s) => s.title === title)?.recent;
  assert.equal(recent("Plan the falcon survey."), "Now compare the falcon counts with last year.");
  const pasted = recent("Sort the falcon logs.");
  assert.ok(pasted?.startsWith("[pasted 6 KB] kestrel log line"), String(pasted));
  assert.ok(!pasted?.includes("pasted_content"), String(pasted));
  assert.ok(Buffer.byteLength(pasted ?? "") <= 100);
});

test("search excerpts show the report of an agent message and leave out leading reminders", async (t) => {
  const { call } = await serve(t);
  const hits = async (query: string) =>
    (await call("session_search", { queries: [query], session: KESTREL, role: "all" })).hits as Hit[];
  const report = (await hits("kestrel report")).find((hit) => hit.at === 3);
  assert.equal(report?.text, "The kestrel report: two boxes empty.");
  assert.equal(report?.origin, "agent-message");
  const boxes = (await hits("nest boxes")).find((hit) => hit.at === 0);
  assert.equal(boxes?.text, "Track the kestrel nest boxes.");
  const reminded = (await hits("fieldwork")).find((hit) => hit.at === 0);
  assert.ok(reminded?.text.includes("fine day for fieldwork"), "a query found only in the reminder shows it");
  const pasted = (await hits("TypeError")).find((hit) => hit.at === 5);
  assert.equal(pasted?.text, "TypeError: kestrel is undefined what broke?");
  assert.equal(pasted?.who, "user");
});

test("session_grep matches carry origin in core, MCP and the CLI", async (t) => {
  const { lib, call } = await serve(t);
  const store = openStore({ home: lib.home, check: false, yieldCheck: false });
  try {
    const found = store.grepSessions({ pattern: "kestrel", session: KESTREL });
    const matches = found.sessions.flatMap((s) => s.matches) as { at: number; origin?: string }[];
    assert.deepEqual(
      matches.map((match) => [match.at, match.origin ?? null]),
      [
        [0, null],
        [2, "task-notification"],
        [3, "agent-message"],
        [4, null],
        [5, null],
        [7, null],
      ],
    );
  } finally {
    store.close();
  }
  const answer = await call("session_grep", { pattern: "kestrel", session: KESTREL });
  const listed = (answer.sessions as { matches: { at: number; who: string; origin?: string }[] }[]).flatMap(
    (s) => s.matches,
  );
  assert.equal(listed.find((match) => match.at === 2)?.origin, "task-notification");
  assert.equal(listed.find((match) => match.at === 3)?.origin, "agent-message");
  assert.equal(listed.find((match) => match.at === 0)?.origin, undefined);
  const text = await cli(lib.host(lib.elsewhere), ["sessions", "grep", "kestrel", "--session", KESTREL]);
  assertExit(text, 0, "sessions grep");
  assert.match(text.stdout, /^2: user \(task-notification\): /mu);
  assert.match(text.stdout, /^3: user \(agent-message\): /mu);
  assert.match(text.stdout, /^0: user: /mu);
});

// G144: a query only an envelope's or a paste tag's attribute holds keeps the preview, never the raw text.
test("a query found only in a stripped tag's attribute keeps the clean preview", async (t) => {
  const { call } = await serve(t);
  const hits = async (query: string) =>
    (await call("session_search", { queries: [query], session: KESTREL, role: "all" })).hits as Hit[];
  const sender = (await hits("cliff")).find((hit) => hit.at === 3);
  assert.ok(sender !== undefined, "the agent message is found by its sender");
  assert.equal(sender.origin, "agent-message");
  assert.equal(sender.text, "The kestrel report: two boxes empty.");
  for (const envelope of ["Another Claude session sent a message:", "<agent-message", "[Subagent hand-back]"])
    assert.ok(!sender.text.includes(envelope), sender.text);
  const paste = (await hits("86d3")).find((hit) => hit.at === 4);
  assert.ok(paste !== undefined, "the paste is found by its tag's id");
  assert.ok(paste.text.startsWith("[pasted 6 KB] kestrel log line"), paste.text);
  assert.ok(!paste.text.includes("<pasted_content") && !paste.text.includes("</pasted_content"), paste.text);
  // A Codex subagent notification found by a key of its JSON keeps its status and text.
  const codex = (await call("session_search", { queries: ["agent_path"], session: HERON, role: "all" })).hits as Hit[];
  const notice = codex.find((hit) => hit.at === 2);
  assert.ok(notice !== undefined, "the notification is found by its JSON key");
  assert.equal(notice.text, "Subagent completed · Twelve heron nests found.");
});
