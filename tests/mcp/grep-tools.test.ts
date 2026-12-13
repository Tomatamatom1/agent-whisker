// Contract tests for the MCP tools library_grep and session_grep, through the real
// in-memory protocol over temporary stores. Written from the contract, before the code.
//
// The library is mcp-helpers' made-up one (alpha and beta projects, a user-scope note, a sensitive note); the sessions
// are made up under the fake home's default session directories and synced before the server starts. Nothing leaves
// the temporary directories.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { type MadeUp, writeClaude, writeCodex, writePi } from "../helpers/session-writers.ts";
import { type Client, type Library, library, startServer, type ToolOutcome, withStore } from "./mcp-helpers.ts";

const NO_PROJECT = "No registered project matches this directory; only the user scope is searched.";

type Step = MadeUp["steps"][number];
const user = (time: string, text: string): Step => ({ time, say: "user", text });
const assistant = (time: string, text: string): Step => ({ time, say: "assistant", text });

const OLD = "1a000000-0000-4000-8000-000000000001";
const NEW = "1a000000-0000-4000-8000-000000000002";
const SUB = "1a000000-0000-4000-8000-000000000005";
const GARDEN_ID = "2c0e2d3c-0000-4000-8000-000000000003";
const PI_ID = "3c0e2d3c-0000-4000-8000-000000000004";

type Answer = Record<string, unknown>;

/** The answer of a call that succeeded. */
function answerOf(outcome: ToolOutcome): Answer {
  assert.equal(outcome.isError, false, outcome.text);
  return outcome.value as Answer;
}

/** Whether an answer carries a note, and the note. */
const noteOf = (answer: Answer): string | undefined => answer.note as string | undefined;

type LibraryDoc = {
  title?: string;
  doc: string;
  source: string;
  kind: string;
  lines: number;
  matches: {
    page?: number;
    line?: number;
    start: number;
    end: number;
    text: string;
    before?: string[];
    after?: string[];
  }[];
};
type LibraryAnswer = {
  documents: LibraryDoc[];
  searched: number;
  matched: number;
  lines: number;
  returned: number;
  note?: string;
};

/** A server whose working directory is dir, over lib. */
async function serverAt(t: TestContext, lib: Library, dir: string): Promise<Client> {
  const client = startServer(t, lib.host(dir));
  await client.initialize();
  return client;
}

test("tools/list holds library_grep and session_grep, described by what they do, with the arguments the spec gives", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.elsewhere);
  const listed = (await client.request("tools/list")).result as {
    tools: {
      name: string;
      description: string;
      inputSchema: { required?: string[]; properties: Record<string, unknown> };
    }[];
  };
  const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
  const library_grep = byName.get("library_grep");
  const session_grep = byName.get("session_grep");
  assert.ok(library_grep !== undefined, "library_grep is listed");
  assert.ok(session_grep !== undefined, "session_grep is listed");
  assert.deepEqual(library_grep.inputSchema.required, ["pattern"]);
  assert.deepEqual(session_grep.inputSchema.required, ["pattern"]);
  assert.deepEqual(Object.keys(library_grep.inputSchema.properties).sort(), [
    "context",
    "fixed",
    "ignore_case",
    "kind",
    "limit",
    "list",
    "path",
    "pattern",
    "per_document",
    "word",
  ]);
  assert.deepEqual(Object.keys(session_grep.inputSchema.properties).sort(), [
    "cwd",
    "fixed",
    "harness",
    "ignore_case",
    "limit",
    "list",
    "parent",
    "pattern",
    "per_session",
    "project",
    "role",
    "session",
    "since",
    "subagents",
    "until",
    "word",
  ]);
  // The words a client that defers definitions matches a query against come first.
  for (const tool of [library_grep, session_grep]) {
    const start = tool.description.slice(0, 160).toLowerCase();
    assert.match(start, /every exact occurrence|exact/, `${tool.name}: ${tool.description}`);
    assert.match(start, /regular expression/, tool.name);
  }
  assert.match(library_grep.description.slice(0, 160).toLowerCase(), /librar|document/);
  assert.match(session_grep.description.slice(0, 160).toLowerCase(), /session/);
  // The other tools are still there.
  for (const name of ["library_search", "library_read", "library_catalog", "session_search", "session_read"]) {
    assert.ok(byName.has(name), name);
  }
});

test("library_grep answers every matching line of the documents in the working directory's view, counted", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const answer = answerOf(await client.call("library_grep", { pattern: "lantern" })) as unknown as LibraryAnswer;
  // guide, notes (personal) and the user note; not the sensitive note, not beta's guide.
  assert.deepEqual(
    answer.documents.map((d) => d.doc).sort(),
    [lib.alpha.docs.guide, lib.alpha.docs.notes, lib.user.global].sort(),
  );
  assert.equal(answer.searched, 3);
  assert.equal(answer.matched, 3);
  assert.equal(answer.lines, 3);
  assert.equal(answer.returned, 3);
  assert.equal(noteOf(answer), undefined, "nothing was cut, nothing is unreadable, a project matches: no note");
  assert.deepEqual(Object.keys(answer).sort(), ["documents", "lines", "matched", "returned", "searched"]);
  const sources = answer.documents.map((d) => d.source);
  assert.deepEqual(sources, [...sources].sort(), "documents come in the order of their source");
  const guide = answer.documents.find((d) => d.doc === lib.alpha.docs.guide);
  assert.deepEqual(Object.keys(guide ?? {}).sort(), ["doc", "kind", "lines", "matches", "source"]);
  assert.equal(guide?.kind, "note");
  assert.equal(guide?.lines, 1);
  assert.deepEqual(Object.keys(guide?.matches[0] ?? {}).sort(), ["end", "line", "start", "text"]);
  assert.equal(guide?.matches[0]?.line, 5);
  assert.equal(guide?.matches[0]?.text, "The aardvark lantern setup for alpha.");
  assert.equal(answer.documents.find((d) => d.doc === lib.alpha.docs.notes)?.kind, "paper");
  // Other projects and tiers above the view are not searched, whatever the arguments say.
  for (const word of ["bluebird", "cassowary"]) {
    const none = answerOf(await client.call("library_grep", { pattern: word })) as unknown as LibraryAnswer;
    assert.equal(none.matched, 0, word);
    assert.deepEqual(none.documents, []);
    assert.equal(none.searched, 3);
  }
  // The view comes from the working directory, never from an argument.
  for (const extra of [{ scope: "user" }, { scopes: ["user"] }, { tier: "sensitive" }, { cwd: lib.beta.dir }]) {
    const refused = await client.call("library_grep", { pattern: "lantern", ...extra });
    assert.equal(refused.isError, true, JSON.stringify(extra));
    assert.match(refused.text, /^InvalidArgument: unknown argument /);
  }
});

test("library_grep outside a registered project searches the user scope and says no project matches", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.elsewhere);
  const answer = answerOf(await client.call("library_grep", { pattern: "lantern" })) as unknown as LibraryAnswer;
  assert.deepEqual(
    answer.documents.map((d) => d.doc),
    [lib.user.global],
  );
  assert.equal(answer.searched, 1);
  assert.ok(noteOf(answer)?.includes(NO_PROJECT), `note: ${noteOf(answer)}`);
  // Inside a project the sentence is not said.
  const inside = await serverAt(t, lib, lib.alpha.dir);
  assert.equal(noteOf(answerOf(await inside.call("library_grep", { pattern: "lantern" }))), undefined);
});

test("library_grep: a match's byte range is what library_read takes, and its line, text and context are the spec's", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.elsewhere);
  const answer = answerOf(await client.call("library_grep", { pattern: "umbrella" })) as unknown as LibraryAnswer;
  const [found] = answer.documents;
  assert.equal(found?.doc, lib.user.global);
  const match = found?.matches[0];
  assert.equal(match?.line, 3);
  assert.equal(match?.text, "The umbrella lantern is global.");
  assert.equal(match?.start, 20);
  assert.equal(match?.end, 28);
  assert.equal(Object.hasOwn(match ?? {}, "before"), false, "no context was asked for");
  assert.equal(Object.hasOwn(match ?? {}, "after"), false);
  const read = answerOf(
    await client.call("library_read", { doc: found?.doc, start: match?.start, end: match?.end }),
  ) as { text?: string };
  assert.ok(read.text?.includes("umbrella"), "the range reads the chunk that holds the match");
  // context: lines before and after, only when asked.
  const around = answerOf(
    await client.call("library_grep", { pattern: "umbrella", context: 2 }),
  ) as unknown as LibraryAnswer;
  const withContext = around.documents[0]?.matches[0];
  assert.ok(Array.isArray(withContext?.before), JSON.stringify(withContext));
  assert.ok(withContext?.before?.join("\n").includes("# Global notes"));
  assert.ok(Array.isArray(withContext?.after));
  assert.equal(withContext?.text, "The umbrella lantern is global.");
});

test("library_grep: ignore_case left out is smart case, and the other pattern options", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const counts = async (args: Answer): Promise<[number, number]> => {
    const answer = answerOf(await client.call("library_grep", args)) as unknown as LibraryAnswer;
    return [answer.matched, answer.lines];
  };
  assert.deepEqual(
    await counts({ pattern: "aardvark" }),
    [2, 3],
    "lowercase: guide has two lines, notes one (Aardvark)",
  );
  assert.deepEqual(await counts({ pattern: "Aardvark" }), [1, 1], "an uppercase letter: case matters");
  assert.deepEqual(await counts({ pattern: "Aardvark", ignore_case: true }), [2, 3]);
  assert.deepEqual(await counts({ pattern: "aardvark", ignore_case: false }), [1, 2]);
  assert.deepEqual(await counts({ pattern: "aard.ark" }), [2, 3]);
  assert.deepEqual(await counts({ pattern: "aard.ark", fixed: true }), [0, 0], "fixed: a literal dot");
  assert.deepEqual(await counts({ pattern: "use", word: true }), [0, 0]);
  assert.deepEqual(await counts({ pattern: "usage", word: true }), [1, 2], "word: Usage and usage are words");
  assert.deepEqual(await counts({ pattern: "usa", word: true }), [0, 0], "word: not the start of Usage");
  assert.deepEqual(await counts({ pattern: "lantern setup for alpha" }), [1, 1], "a space is any run of whitespace");
});

test("library_grep: list, limit, per_document, kind and path", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const call = async (args: Answer): Promise<LibraryAnswer> =>
    answerOf(await client.call("library_grep", { pattern: "aardvark", ...args })) as unknown as LibraryAnswer;
  const whole = await call({});
  assert.equal(whole.lines, 3);
  // list documents: each document with its count, no lines; the counts of everything.
  const documents = await call({ list: "documents" });
  assert.deepEqual(
    documents.documents.map((d) => [d.doc, d.lines, d.matches.length]).sort(),
    [
      [lib.alpha.docs.guide, 2, 0],
      [lib.alpha.docs.notes, 1, 0],
    ].sort(),
  );
  assert.deepEqual(documents.documents.map((d) => d.title).sort(), ["Alpha guide", "Alpha notes"]);
  assert.equal(documents.returned, 0);
  assert.equal(documents.lines, 3);
  assert.equal(documents.matched, 2);
  // limit bounds the listing, not the counts, and the answer says it was cut.
  const one = await call({ limit: 1 });
  assert.equal(one.returned, 1);
  assert.equal(
    one.documents.reduce((n, d) => n + d.matches.length, 0),
    1,
  );
  assert.equal(one.lines, 3);
  assert.equal(one.matched, 2);
  assert.ok(/limit/.test(noteOf(one) ?? ""), `a cut listing says how to see more: ${noteOf(one)}`);
  const oneDocument = await call({ list: "documents", limit: 1 });
  assert.equal(oneDocument.documents.length, 1);
  assert.equal(oneDocument.matched, 2);
  assert.ok(/limit/.test(noteOf(oneDocument) ?? ""));
  // per_document keeps the count of the document's lines whole.
  const perDocument = await call({ per_document: 1 });
  assert.deepEqual(perDocument.documents.map((d) => [d.lines, d.matches.length]).sort(), [
    [1, 1],
    [2, 1],
  ]);
  assert.equal(perDocument.returned, 2);
  // kind and path narrow what is searched.
  const papers = await call({ kind: "paper" });
  assert.deepEqual(
    papers.documents.map((d) => d.doc),
    [lib.alpha.docs.notes],
  );
  assert.equal(papers.searched, 1, "searched counts the documents the narrowing leaves");
  const inDocs = await call({ pattern: "lantern", path: "docs" });
  assert.deepEqual(inDocs.documents.map((d) => d.doc).sort(), [lib.alpha.docs.guide, lib.alpha.docs.notes].sort());
  const inNotes = await call({ pattern: "lantern", path: "~/notes" });
  assert.deepEqual(
    inNotes.documents.map((d) => d.doc),
    [lib.user.global],
  );
});

test("library_grep: a count outside its bounds is moved to them and said in note; other bad arguments are refused", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const low = answerOf(await client.call("library_grep", { pattern: "lantern", limit: -3 }));
  assert.match(noteOf(low) ?? "", /limit -3 is below the minimum, so \d+ was used\./);
  const perDocument = answerOf(await client.call("library_grep", { pattern: "lantern", per_document: 0 }));
  assert.match(noteOf(perDocument) ?? "", /per_document 0 is below the minimum, so 1 was used\./);
  const refuse = async (args: unknown, text: RegExp): Promise<void> => {
    const refused = await client.call("library_grep", args);
    assert.equal(refused.isError, true, JSON.stringify(args));
    assert.match(refused.text, text);
  };
  await refuse({}, /^InvalidArgument: /);
  await refuse({ pattern: "" }, /^InvalidArgument: /);
  await refuse({ pattern: 7 }, /^InvalidArgument: /);
  await refuse({ pattern: "(" }, /^InvalidArgument: [^\n]*(-F|fixed)/);
  await refuse({ pattern: "lantern", list: "sessions" }, /^InvalidArgument: /);
  await refuse({ pattern: "lantern", kind: "book" }, /^InvalidArgument: /);
  await refuse({ pattern: "lantern", words: "x" }, /^InvalidArgument: unknown argument "words"/);
  await refuse({ pattern: "lantern", limit: 1.5 }, /^InvalidArgument: /);
  assert.equal((await client.call("library_grep", { pattern: "(", fixed: true })).isError, false);
});

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * Made-up sessions, synced: OLD and NEW (Claude Code) and NEW's subagent in alpha's directory, a Codex session in beta's
 * and a pi one outside every project. "valve" (smart case: any case) is in 8 entries of 5 sessions; newest session
 * first: the subagent (1), NEW (2), the Codex one (2), OLD (2), the pi one (1).
 */
function placeSessions(lib: Library): void {
  const roots = sessionRoots({}, lib.homeDir);
  writeClaude(roots, {
    id: OLD,
    cwd: lib.alpha.dir,
    steps: [
      user("2026-04-01T10:00:00.000Z", "Plan the valve schedule"),
      assistant(
        "2026-04-01T10:01:00.000Z",
        "We agreed the valve schedule is every third day.\nSecond line: nothing here.\nThe VALVE_SCHEDULE() helper reads the interval.",
      ),
      { time: "2026-04-01T10:02:00.000Z", tool: "Bash", input: { command: "grep -rn zq9needle ./src" } },
      user("2026-04-01T10:03:00.000Z", "thanks, nothing relevant"),
    ],
  });
  writeClaude(roots, {
    id: NEW,
    cwd: lib.alpha.dir,
    steps: [
      user("2026-04-10T10:00:00.000Z", "valve timer question"),
      assistant("2026-04-10T10:01:00.000Z", "Notes:\n  The   valve   timer  uses the interval\nzq9needle appears here"),
      user("2026-04-10T10:05:00.000Z", "no more"),
    ],
  });
  writeClaude(
    roots,
    { id: SUB, cwd: lib.alpha.dir, steps: [assistant("2026-04-10T11:00:00.000Z", "subagent saw valve pressure")] },
    { id: NEW, agent: "a1" },
  );
  writeCodex(roots, {
    id: GARDEN_ID,
    cwd: lib.beta.dir,
    steps: [
      user("2026-04-05T12:00:00.000Z", "water the Valve garden"),
      assistant("2026-04-05T12:01:00.000Z", "no valves here"),
    ],
  });
  writePi(roots, {
    id: PI_ID,
    cwd: lib.elsewhere,
    steps: [
      user("2026-03-20T09:00:00.000Z", "valve check at the shed"),
      assistant("2026-03-20T09:01:00.000Z", "all quiet"),
    ],
  });
  withStore(lib.home, (store) => store.syncSessions(roots));
}

type SessionEntry = {
  session: string;
  harness: string;
  cwd: string;
  title: string;
  time: string;
  entries: number;
  subagent?: true;
  parent?: string;
  matches: { at: number; who: string; time: string; text: string }[];
};
type SessionAnswer = {
  sessions: SessionEntry[];
  searched: number;
  searched_sessions: number;
  matched: number;
  entries: number;
  returned: number;
  note?: string;
};

async function grepSessions(client: Client, args: Answer): Promise<SessionAnswer> {
  return answerOf(await client.call("session_grep", { pattern: "valve", ...args })) as unknown as SessionAnswer;
}

test("session_grep answers every matching entry, newest session first, with the counts of all of them", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.elsewhere);
  const answer = await grepSessions(client, {});
  assert.deepEqual(
    answer.sessions.map((s) => [s.harness, s.entries, s.matches.length]),
    [
      ["claude", 1, 1],
      ["claude", 2, 2],
      ["codex", 2, 2],
      ["claude", 2, 2],
      ["pi", 1, 1],
    ],
  );
  assert.equal(answer.matched, 5);
  assert.equal(answer.entries, 8);
  assert.equal(answer.returned, 8);
  assert.equal(answer.searched_sessions, 5);
  assert.ok(answer.searched >= 12, `searched ${answer.searched}: the 12 message entries of the archive`);
  assert.equal(noteOf(answer as unknown as Answer), undefined, "nothing was cut: no note");
  assert.deepEqual(Object.keys(answer).sort(), [
    "entries",
    "matched",
    "returned",
    "searched",
    "searched_sessions",
    "sessions",
  ]);
  for (const s of answer.sessions) {
    for (const key of ["session", "harness", "cwd", "title", "time", "entries", "matches"]) {
      assert.ok(Object.hasOwn(s, key), `${key} of ${s.session}`);
    }
    for (const key of Object.keys(s))
      assert.ok(
        ["session", "harness", "cwd", "title", "time", "entries", "matches", "subagent", "parent"].includes(key),
        key,
      );
    assert.equal(s.time, new Date(Date.parse(s.time)).toISOString(), "the time of the last entry, ISO");
  }
  const old = answer.sessions[3];
  assert.equal(old?.cwd, lib.alpha.dir);
  assert.equal(old?.time, "2026-04-01T10:03:00.000Z");
  assert.deepEqual(
    old?.matches.map((m) => [m.who, m.time, m.text]),
    [
      ["user", "2026-04-01T10:00:00.000Z", "Plan the valve schedule"],
      ["assistant", "2026-04-01T10:01:00.000Z", "We agreed the valve schedule is every third day."],
    ],
  );
  for (const m of old?.matches ?? []) assert.deepEqual(Object.keys(m).sort(), ["at", "text", "time", "who"]);
  assert.equal(answer.sessions[1]?.matches[1]?.text, "The valve timer uses the interval");
  // The spec lists no subagent marker among a session's fields; if one is given it is true.
  assert.ok(answer.sessions.every((s) => s.subagent === undefined || s.subagent === true));
  // The sessions are the ones session_search lists, under the same ids.
  const listed = answerOf(await client.call("session_search", { subagents: true })) as {
    sessions: { session: string }[];
  };
  assert.deepEqual([...answer.sessions.map((s) => s.session)].sort(), listed.sessions.map((s) => s.session).sort());
});

test("session_grep: at is what session_read takes", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.elsewhere);
  for (const args of [{ pattern: "valve" }, { pattern: "zq9needle" }]) {
    const answer = await grepSessions(client, args);
    assert.ok(answer.entries > 0);
    for (const s of answer.sessions) {
      for (const m of s.matches) {
        const read = answerOf(
          await client.call("session_read", { session: s.session, at: m.at, before: 0, after: 0 }),
        ) as {
          items: { at?: number; who: string; text: string }[];
        };
        const item = read.items.find((it) => it.at === m.at);
        assert.ok(item !== undefined, `${s.session} at ${m.at}`);
        assert.equal(item.who, m.who);
        assert.ok(item.text.replace(/\s+/g, " ").includes(m.text.replace(/^…|…$/g, "")), `${item.text} / ${m.text}`);
      }
    }
  }
});

test("session_grep: ignore_case left out is smart case, and fixed and word", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.elsewhere);
  const entries = async (args: Answer): Promise<number> => (await grepSessions(client, args)).entries;
  assert.equal(await entries({}), 8);
  assert.equal(await entries({ pattern: "Valve" }), 1);
  assert.equal(await entries({ pattern: "Valve", ignore_case: true }), 8);
  assert.equal(await entries({ ignore_case: false }), 7);
  assert.equal(await entries({ pattern: "valve\\S" }), 2, "the letter of an escape does not count");
  assert.equal(await entries({ pattern: "VALVE_SCHEDULE()", fixed: true }), 1);
  assert.equal(await entries({ pattern: "VALVE.SCHEDULE" }), 1, "an expression: the dot is any character");
  assert.equal(await entries({ pattern: "VALVE.SCHEDULE", fixed: true }), 0, "fixed: a literal dot");
  assert.equal(await entries({ word: true }), 7);
});

test("session_grep: list, limit and per_session bound the listing and not the counts", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.elsewhere);
  const whole = await grepSessions(client, {});
  const three = await grepSessions(client, { limit: 3 });
  assert.equal(three.returned, 3);
  assert.deepEqual(
    three.sessions.map((s) => [s.matches.length, s.entries]),
    [
      [1, 1],
      [2, 2],
    ],
  );
  assert.equal(three.entries, 8);
  assert.equal(three.matched, 5);
  assert.equal(three.searched, whole.searched);
  assert.ok(
    /limit/.test(noteOf(three as unknown as Answer) ?? ""),
    `a cut listing says how to see more: ${three.note}`,
  );
  const perSession = await grepSessions(client, { per_session: 1 });
  assert.deepEqual(
    perSession.sessions.map((s) => [s.matches.length, s.entries]),
    [
      [1, 1],
      [1, 2],
      [1, 2],
      [1, 2],
      [1, 1],
    ],
  );
  assert.equal(perSession.returned, 5);
  const sessions = await grepSessions(client, { list: "sessions", limit: 2 });
  assert.equal(sessions.sessions.length, 2);
  assert.ok(sessions.sessions.every((s) => s.matches === undefined));
  assert.deepEqual(
    sessions.sessions.map((s) => s.session),
    whole.sessions.slice(0, 2).map((s) => s.session),
  );
  assert.equal("returned" in sessions, false);
  assert.equal(sessions.matched, 5);
  assert.equal(sessions.entries, 8);
  assert.ok(/limit/.test(sessions.note ?? ""));
  // Moved to bounds.
  const low = answerOf(await client.call("session_grep", { pattern: "valve", per_session: 0 }));
  assert.match(noteOf(low) ?? "", /per_session 0 is below the minimum, so 1 was used\./);
  const lowLimit = answerOf(await client.call("session_grep", { pattern: "valve", limit: -3 }));
  assert.match(noteOf(lowLimit) ?? "", /limit -3 is below the minimum, so \d+ was used\./);
});

test("session_grep filters mean what they mean in session_search; every role and subagent sessions by default", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.elsewhere);
  const whole = await grepSessions(client, {});
  const [sub, fresh, garden, old, pi] = whole.sessions as [
    SessionEntry,
    SessionEntry,
    SessionEntry,
    SessionEntry,
    SessionEntry,
  ];
  const ids = async (args: Answer): Promise<string[]> =>
    (await grepSessions(client, args)).sessions.map((s) => s.session);
  assert.deepEqual(
    await ids({ subagents: false }),
    [fresh, garden, old, pi].map((s) => s.session),
  );
  assert.deepEqual(
    await ids({ subagents: true }),
    whole.sessions.map((s) => s.session),
  );
  assert.deepEqual(await ids({ harness: "codex" }), [garden.session]);
  assert.deepEqual(
    await ids({ cwd: lib.alpha.dir }),
    [sub, fresh, old].map((s) => s.session),
  );
  assert.deepEqual(await ids({ session: old.session }), [old.session]);
  assert.deepEqual(await ids({ session: OLD }), [old.session]);
  assert.deepEqual(await ids({ parent: fresh.session }), [sub.session]);
  assert.deepEqual(
    await ids({ since: "2026-04-05T00:00:00Z" }),
    [sub, fresh, garden].map((s) => s.session),
  );
  assert.deepEqual(await ids({ since: "2026-04-05T00:00:00Z", until: "2026-04-05T23:59:59Z" }), [garden.session]);
  assert.deepEqual(await ids({ until: "2026-04-01T23:59:59Z" }), [old.session, pi.session]);
  const users = await grepSessions(client, { role: "user" });
  assert.equal(users.entries, 4);
  assert.ok(users.sessions.every((s) => s.matches.every((m) => m.who === "user")));
  assert.equal((await grepSessions(client, { role: "assistant" })).entries, 4);
  assert.equal((await grepSessions(client, { role: "dialogue" })).entries, 8);
  // A tool call is searched by default (every role) and not with dialogue.
  const needle = await grepSessions(client, { pattern: "zq9needle" });
  assert.deepEqual(
    needle.sessions.map((s) => [s.session, s.matches.map((m) => m.who)]),
    [
      [fresh.session, ["assistant"]],
      [old.session, ["tool"]],
    ],
  );
  assert.deepEqual(await ids({ pattern: "zq9needle", role: "dialogue" }), [fresh.session]);
  assert.deepEqual(await ids({ pattern: "zq9needle", role: "tool" }), [old.session]);
  // The counts follow the filters.
  const codex = await grepSessions(client, { harness: "codex" });
  assert.equal(codex.searched_sessions, 1);
  assert.equal(codex.matched, 1);
  assert.equal(codex.entries, 2);
  // The refusals are the server's: unknown arguments, a missing pattern, a pattern that does not compile.
  const unknown = await client.call("session_grep", { pattern: "valve", queries: ["valve"] });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /^InvalidArgument: unknown argument "queries"/);
  for (const bad of [
    {},
    { pattern: "" },
    { pattern: "(" },
    { pattern: "valve", list: "documents" },
    { pattern: "valve", limit: 1.5 },
    { pattern: "valve", parent: "no-such-parent" },
  ]) {
    const refused = await client.call("session_grep", bad);
    assert.equal(refused.isError, true, JSON.stringify(bad));
    assert.match(refused.text, /^[A-Za-z]+: /);
  }
});

test("session_grep project: the sessions of the working directory's registered project", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const inAlpha = await serverAt(t, lib, lib.alpha.dir);
  const whole = await grepSessions(inAlpha, {});
  const project = await grepSessions(inAlpha, { project: true });
  assert.deepEqual(
    project.sessions.map((s) => s.cwd),
    [lib.alpha.dir, lib.alpha.dir, lib.alpha.dir],
  );
  assert.equal(project.entries, 5);
  assert.equal(project.searched_sessions, 3);
  assert.equal(whole.entries, 8, "without project: every session");
  // Outside a project: the sessions recorded in the directory or below it, and the answer says so.
  const outside = await serverAt(t, lib, lib.elsewhere);
  const kept = await grepSessions(outside, { project: true });
  assert.deepEqual(
    kept.sessions.map((s) => s.harness),
    ["pi"],
  );
  assert.match(noteOf(kept as unknown as Answer) ?? "", /No registered project matches/);
});

test("session_grep needs no session index, and a forgotten session is not searched", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.elsewhere);
  const before = await grepSessions(client, {});
  const old = before.sessions[3];
  assert.ok(old !== undefined);
  withStore(lib.home, (store) => store.forgetSession(old.session));
  const after = await grepSessions(client, {});
  assert.ok(!after.sessions.some((s) => s.session === old.session));
  assert.equal(after.entries, 6);
  assert.equal(after.searched_sessions, 4);
});
