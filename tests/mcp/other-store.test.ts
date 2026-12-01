// Tests the line on what the other store holds through the real MCP protocol: a
// library_search answer ends with session_search, a session_search answer with queries ends with library_search.
// Documents and Claude Code sessions are made up and written under an auto-cleaned temporary home; the judge is a
// counting stand-in (fake-gateway.ts), so nothing leaves the process.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { type Store, sessionRoots } from "../../packages/core/src/index.ts";
import { fileAt } from "../cli/cli-helpers.ts";
import { blobFile, readIndex, stateCursor } from "../core/index-helpers.ts";
import { writeRequest } from "../core/store-helpers.ts";
import { judgeFetch, judgeRequests, TEST_RERANK_ENV } from "../helpers/fake-gateway.ts";
import { type Library, library, startServer, withStore } from "./mcp-helpers.ts";

/** One made-up Claude Code entry: who says it, and its text (a tool entry is a Bash call with that command). */
type Said = ["user" | "assistant" | "tool", string];

/** A session entry of the line. */
type SessionEntry = { session: string; at: number; time: string; who: string; title: string; text: string };
/** A library entry of the line. */
type LibraryEntry = { doc: string; chunk: number; title: string; text: string };
/** A line: what the other store holds, or the sentence saying it was not checked. */
type Line<Entry, More> = { first: Entry[]; more: More } | { note: string };

/** The longest a line may be, in UTF-8 bytes of its JSON. */
const LINE_MAX_BYTES = 700;

/**
 * Write a made-up Claude Code session at its default path under homeDir: one line per entry, 40 seconds apart from
 * start, a tool entry as a tool_use followed by its tool_result.
 */
function writeSession(homeDir: string, id: string, start: string, entries: Said[]): void {
  const cwd = "/work/birds";
  const lines = entries.flatMap(([who, text], n): unknown[] => {
    const base = {
      sessionId: id,
      timestamp: new Date(Date.parse(start) + n * 40_000).toISOString(),
      cwd,
      isSidechain: false,
      uuid: `${id}-${n}`,
      parentUuid: n === 0 ? null : `${id}-${n - 1}`,
      version: "2.1.328",
    };
    if (who === "user") return [{ type: "user", ...base, message: { role: "user", content: text } }];
    if (who === "assistant")
      return [{ type: "assistant", ...base, message: { role: "assistant", content: [{ type: "text", text }] } }];
    const toolId = `toolu_${n}`;
    return [
      {
        type: "assistant",
        ...base,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: text } }],
        },
      },
      {
        type: "user",
        ...base,
        uuid: `${id}-${n}-result`,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "done" }] },
      },
    ];
  });
  fileAt(
    join(homeDir, ".claude", "projects", cwd.replaceAll("/", "-"), `${id}.jsonl`),
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );
}

/** A long run of filler words, so a clipped text has to be cut around the query word. */
const FILLER = "pebble moss lichen fern ".repeat(60);

/**
 * The test library (mcp-helpers.ts library) plus user documents and sessions on made-up birds: heron is in three
 * documents and five dialogue entries of three sessions (and one tool call, which session_search leaves out by
 * default); weir is in two documents; kestrel is in one document and no session; osprey is in one session only;
 * albatross is in one long document and one long session, each with a long title. Sessions are synced (sessions
 * false leaves them unsynced, so the session index does not exist).
 */
function birds(t: TestContext, options: { sessions?: boolean } = {}): Library {
  const lib = library(t);
  withStore(lib.home, (store) => {
    const documents: [string, string][] = [
      ["heron", "# Heron survey\n\nThe heron nests by the old weir every spring.\n"],
      ["weir", "# Weir repairs\n\nThe weir needs new boards; a heron watched the work.\n"],
      ["pond", "# Pond log\n\nA grey heron stood in the shallows at dawn.\n"],
      ["kestrel", "# Kestrel notes\n\nA kestrel hovers over the meadow.\n"],
      [
        "albatross",
        `# A very long title about seabirds that keeps going well beyond what a line shows\n\n${FILLER}An albatross glided past the cliffs. ${FILLER}\n`,
      ],
    ];
    for (const [name, text] of documents) ingestNote(lib, store, name, text);
    store.syncIndex();
  });
  writeSession(lib.homeDir, "5a000000-0000-4000-8000-000000000001", "2026-03-01T09:00:00.000Z", [
    ["user", "Where does the heron nest this year?"],
    ["tool", "grep -r heron notes/birds"],
    ["assistant", "The heron nests by the weir, as the March survey says."],
  ]);
  writeSession(lib.homeDir, "5a000000-0000-4000-8000-000000000002", "2026-03-05T09:00:00.000Z", [
    ["user", "Did the heron come back to the pond?"],
    ["assistant", "Yes: two heron chicks hatched on the island."],
  ]);
  writeSession(lib.homeDir, "5a000000-0000-4000-8000-000000000003", "2026-03-09T09:00:00.000Z", [
    ["user", "An osprey fished beside the heron at noon."],
    ["assistant", "Noted the osprey sighting."],
  ]);
  writeSession(lib.homeDir, "5a000000-0000-4000-8000-000000000004", "2026-03-12T09:00:00.000Z", [
    ["user", `Please keep a record of the seabird count from the cliffs this week. ${FILLER}`],
    ["assistant", `${FILLER}The albatross came back to the cliffs on Tuesday. ${FILLER}`],
  ]);
  if (options.sessions !== false) withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
  return lib;
}

/** Ingest a made-up user note at notes/birds/<name>.md under the library's home directory; returns its doc id. */
function ingestNote(lib: Library, store: Store, name: string, text: string): string {
  const path = fileAt(join(lib.homeDir, "notes", "birds", `${name}.md`), text);
  return store.ingestFile({ path, scope: "user", tier: "open", docKind: "note" }, { homeDir: lib.homeDir }).docId;
}

/** Call a tool, assert it answered, and return the parsed answer. */
async function answer(
  server: ReturnType<typeof startServer>,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const outcome = await server.call(name, args);
  assert.equal(outcome.isError, false, outcome.text);
  return outcome.value as Record<string, unknown>;
}

/** The answer's last field, which must be the line named name; returns it. */
function lineOf<Entry, More>(value: Record<string, unknown>, name: string): Line<Entry, More> {
  assert.equal(Object.keys(value).at(-1), name, `the answer ends with ${name}: ${JSON.stringify(value)}`);
  return value[name] as Line<Entry, More>;
}

/** A line that was checked: its entries and more. */
function checked<Entry, More>(line: Line<Entry, More>): { first: Entry[]; more: More } {
  assert.ok("first" in line, `the other store was checked: ${JSON.stringify(line)}`);
  assert.deepEqual(Object.keys(line), ["first", "more"]);
  return line;
}

// A library_search answer, in passage and document mode, ends with what session_search finds for the same queries:
// its first two hits as session_search gives them, openable with session_read, and how many more it gives.
test("a library_search answer says what session_search finds for the same queries", async (t) => {
  const lib = birds(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const sessions = (await answer(server, "session_search", { queries: ["heron"] })).hits as Record<string, unknown>[];
  assert.equal(sessions.length, 5, "five dialogue entries of main sessions mention heron");
  for (const args of [
    { queries: ["heron"] },
    { queries: ["heron"], group: "document" },
    { queries: ["heron"], rerank: false, kind: "paper", folder: "~/notes" },
  ]) {
    const value = await answer(server, "library_search", args);
    const line = checked(lineOf<SessionEntry, number>(value, "session_search"));
    assert.equal(line.more, 3, "session_search gives three hits beyond the first two");
    assert.deepEqual(
      line.first.map((entry) => [entry.session, entry.at, entry.who]),
      sessions.slice(0, 2).map((hit) => [hit.session, hit.at, hit.who]),
      JSON.stringify(args),
    );
    for (const entry of line.first) {
      assert.deepEqual(Object.keys(entry), ["session", "at", "time", "who", "title", "text"]);
      assert.match(entry.time, /^2026-03-0\dT09:0\d:\d\dZ$/);
      assert.match(entry.text, /heron/);
      const read = await answer(server, "session_read", { session: entry.session, at: entry.at });
      const shown = (read.items as { at?: number; text: string }[]).find((item) => item.at === entry.at);
      assert.match(shown?.text ?? "", /heron/, "session_read opens the entry the line names");
      assert.equal(read.title, entry.title);
    }
  }
});

// A session_search answer with queries, plain and grouped, ends with what library_search finds for the same queries:
// its first two passages as library_search without the judge gives them, openable with library_read, and whether the
// library holds more. The caller's session filters do not narrow the library.
test("a session_search answer with queries says what library_search finds for the same queries", async (t) => {
  const lib = birds(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const passages = (await answer(server, "library_search", { queries: ["heron"], rerank: false })).hits as {
    doc: string;
    chunk: number;
  }[];
  assert.equal(passages.length, 3);
  for (const args of [
    { queries: ["heron"] },
    { queries: ["heron"], group: "session" },
    { queries: ["heron"], harness: "codex", since: "2026-03-04", role: "user" },
  ]) {
    const value = await answer(server, "session_search", args);
    const line = checked(lineOf<LibraryEntry, boolean>(value, "library_search"));
    assert.equal(line.more, true, "a third document mentions heron");
    assert.deepEqual(
      line.first.map((entry) => [entry.doc, entry.chunk]),
      passages.slice(0, 2).map((hit) => [hit.doc, hit.chunk]),
      JSON.stringify(args),
    );
    for (const entry of line.first) {
      assert.deepEqual(Object.keys(entry), ["doc", "chunk", "title", "text"]);
      assert.match(entry.text, /heron/);
      const read = await answer(server, "library_read", { doc: entry.doc, chunk: entry.chunk });
      assert.match(String(read.text), /heron/, "library_read opens the passage the line names");
    }
  }
  const two = checked(
    lineOf<LibraryEntry, boolean>(await answer(server, "session_search", { queries: ["weir"] }), "library_search"),
  );
  assert.equal(two.first.length, 2);
  assert.equal(two.more, false, "only two documents mention weir");
});

// Nothing found in the other store gives the line with an empty first: it was searched and holds nothing.
test("the line says when the other store holds nothing for the queries", async (t) => {
  const lib = birds(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const library = await answer(server, "library_search", { queries: ["kestrel"] });
  assert.deepEqual(lineOf(library, "session_search"), { first: [], more: 0 });
  const sessions = await answer(server, "session_search", { queries: ["osprey"] });
  assert.equal((sessions.hits as unknown[]).length, 2);
  assert.deepEqual(lineOf(sessions, "library_search"), { first: [], more: false });
  const neither = await answer(server, "session_search", { queries: ["absentword"], group: "session" });
  assert.deepEqual(lineOf(neither, "library_search"), { first: [], more: false });
});

/** The note of a library line whose lookup was incomplete, for each reason. */
const PARTLY = {
  behind:
    "The library was only partly checked (the document index is out of date); library_search gives the full answer.",
  unreadable:
    "The library was only partly checked (some passages could not be read); library_search gives the full answer.",
};

// An unreadable passage takes a slot of the library lookup and is not replaced: the line says so and that more
// passages match, rather than reading as all the library holds. The damaged note ranks first: four plovers.
test("the library line says when passages it found could not be read", async (t) => {
  const lib = birds(t);
  const damaged = withStore(lib.home, (store) => {
    const id = ingestNote(lib, store, "plover-log", "# Plover log\n\nplover plover plover plover\n");
    for (const time of ["dawn", "noon", "dusk"])
      ingestNote(lib, store, `plover-${time}`, `# Plover\n\nA plover at ${time}.\n`);
    store.syncIndex();
    return id;
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const passages = async () =>
    ((await answer(server, "library_search", { queries: ["plover"], rerank: false })).hits as { doc: string }[]).map(
      (hit) => hit.doc,
    );
  const all = await passages();
  assert.equal(all.length, 4);
  assert.equal(all[0], damaged, "premise: the damaged note is the first passage");
  rmSync(blobFile(lib.home, String(readIndex(lib.home).docs.find((row) => row.doc_id === damaged)?.text_hash)));
  const line = lineOf(await answer(server, "session_search", { queries: ["plover"] }), "library_search") as {
    first: LibraryEntry[];
    more: boolean;
    note?: string;
  };
  assert.deepEqual(Object.keys(line), ["first", "more", "note"]);
  assert.deepEqual(
    line.first.map((entry) => entry.doc),
    (await passages()).slice(0, 2),
    "the readable passages, in library_search's order",
  );
  assert.equal(line.more, true, "the unreadable passage took a place, so more passages match than first shows");
  assert.equal(line.note, PARTLY.unreadable);
});

// A session_search does not do the library's catch-up: with documents ingested and not yet indexed (the state already
// read, as the service's index sync reads it before indexing), its line reads the document index as it stands, writes
// neither derived file, and says the lookup was incomplete. A library_search then catches up, and the line is whole.
test("a session_search reads the document index as it stands and says when it is out of date", async (t) => {
  const lib = birds(t);
  withStore(lib.home, (store) => {
    ingestNote(lib, store, "plover", "# Plover\n\nA plover ran along the shore.\n");
    store.state.documents({ scope: "user", maxTier: "open" });
  });
  const derived = () => ({ index: readIndex(lib.home), state: stateCursor(lib.home) });
  const before = derived();
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  for (const args of [{ queries: ["plover"] }, { queries: ["heron"], group: "session" }]) {
    const value = await answer(server, "session_search", args);
    assert.deepEqual(derived(), before, `${JSON.stringify(args)} left index.db and state.db as they were`);
    assert.equal((lineOf(value, "library_search") as { note?: string }).note, PARTLY.behind);
  }
  assert.equal(((await answer(server, "library_search", { queries: ["plover"] })).hits as unknown[]).length, 1);
  const caught = lineOf<LibraryEntry, boolean>(
    await answer(server, "session_search", { queries: ["plover"] }),
    "library_search",
  );
  assert.equal(checked(caught).first.length, 1);
});

// A maintenance request filed as the lookup for the other store starts makes that lookup yield the handle. It is the
// call's last access to the store, so the search answers in full and its line says the other store was not checked.
test("a maintenance request met by the lookup leaves the search its answer", async (t) => {
  const lib = birds(t);
  const server = startServer(t, lib.host(lib.alpha.dir));
  await server.initialize();
  const handles = withStore(lib.home, (store) => Object.getPrototypeOf(store) as Store);
  const cases = [
    ["library_search", "searchSessions", "session_search", "Sessions were"],
    ["session_search", "search", "library_search", "The library was"],
  ] as const;
  for (const [tool, lookup, field, subject] of cases) {
    const whole = await answer(server, tool, { queries: ["heron"] });
    const original = handles[lookup] as (this: Store, query: unknown) => unknown;
    let request: string | undefined;
    const wrapped = t.mock.method(handles, lookup, function (this: Store, query: unknown) {
      request ??= writeRequest(lib.home);
      return original.call(this, query);
    });
    try {
      const value = await answer(server, tool, { queries: ["heron"] });
      assert.deepEqual(without(value, field), without(whole, field));
      assert.deepEqual(lineOf(value, field), { note: `${subject} not checked (MaintenanceInProgress).` });
    } finally {
      wrapped.mock.restore();
      if (request !== undefined) rmSync(request);
    }
  }
});

// A listing has no queries to look up, and a search kept to one session or one parent's children is already inside
// the sessions the caller chose: none of them carries the library line.
test("a listing and a search kept to one session or parent carry no library line", async (t) => {
  const lib = birds(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const listing = await answer(server, "session_search", {});
  assert.equal("library_search" in listing, false);
  const session = ((await answer(server, "session_search", { queries: ["heron"] })).hits as { session: string }[])[0]
    ?.session;
  assert.ok(session !== undefined);
  for (const args of [
    { queries: [] },
    { queries: ["heron"], session },
    { queries: ["heron"], session, group: "session" },
    { queries: ["heron"], parent: session },
    { parent: session },
  ]) {
    const value = await answer(server, "session_search", args);
    assert.equal("library_search" in value, false, JSON.stringify(args));
  }
});

// The relevance judge is never asked for the line: a session_search sends no request to the rerank endpoint, and a
// reranked library_search sends only its own candidates, the three heron passages.
test("the line sends no request to the relevance judge", async (t) => {
  const lib = birds(t);
  const host = lib.host(lib.elsewhere, { env: TEST_RERANK_ENV, fetch: judgeFetch(() => 0.9) });
  const server = startServer(t, host);
  await server.initialize();
  for (const args of [{ queries: ["heron"] }, { queries: ["heron"], group: "session" }]) {
    const value = await answer(server, "session_search", args);
    assert.equal(checked(lineOf<LibraryEntry, boolean>(value, "library_search")).first.length, 2);
  }
  assert.equal(host.fetches.length, 0, "no request reached the judge");
  const ranked = await answer(server, "library_search", { question: "Where were herons seen?", queries: ["heron"] });
  assert.equal((ranked.rerank as { applied: boolean }).applied, true);
  assert.equal(checked(lineOf<SessionEntry, number>(ranked, "session_search")).first.length, 2);
  assert.deepEqual(
    judgeRequests(host)
      .map((request) => request.document)
      .sort(),
    ["Heron survey", "Pond log", "Weir repairs"],
    "the judge saw the library's own candidates and nothing else",
  );
});

// A long title and a long text are cut, around the query word for the text, and a whole line stays within its bound.
test("a line stays within 700 bytes and its text shows the query word", async (t) => {
  const lib = birds(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const fromLibrary = lineOf<SessionEntry, number>(
    await answer(server, "library_search", { queries: ["albatross", "cliffs seabird"] }),
    "session_search",
  );
  const fromSessions = lineOf<LibraryEntry, boolean>(
    await answer(server, "session_search", { queries: ["albatross", "cliffs seabird"] }),
    "library_search",
  );
  for (const line of [fromLibrary, fromSessions]) {
    const entries = checked<SessionEntry | LibraryEntry, unknown>(line).first;
    assert.ok(entries.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(line)) <= LINE_MAX_BYTES, JSON.stringify(line));
    for (const entry of entries) {
      assert.ok(Buffer.byteLength(entry.text) <= 160, entry.text);
      assert.ok(Buffer.byteLength(entry.title) <= 48, entry.title);
    }
    const long = entries.find((entry) => /albatross/.test(entry.text));
    assert.ok(long !== undefined, `the text is cut around the query word: ${JSON.stringify(entries)}`);
    assert.match(long.text, /^….{0,40}albatross/u);
  }
  assert.ok(checked(fromSessions).first.some((entry) => entry.title.endsWith("…")));
  assert.ok(checked(fromLibrary).first.some((entry) => entry.title.endsWith("…")));
});

test("an unspaced Chinese query centers cross-store text on a matching word", async (t) => {
  const lib = birds(t);
  withStore(lib.home, (store) => {
    ingestNote(lib, store, "wetlands", `# 记录\n\n${"青苔".repeat(50)} 湿地中的水鸟。\n`);
    store.syncIndex();
  });
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const result = await answer(server, "session_search", { queries: ["观察湿地水鸟"] });
  const [entry] = checked(lineOf<LibraryEntry, boolean>(result, "library_search")).first;
  assert.ok(entry, "the library found the document");
  assert.match(entry.text, /^….*湿地/u);
  assert.ok(Buffer.byteLength(entry.text) <= 160);
});

/** Set the user_version of a derived file of the store at home to one more than it is, as a newer process would. */
function tooNew(home: string, file: "sessions.db" | "index.db"): void {
  const db = new DatabaseSync(join(home, "derived", file));
  try {
    const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    db.exec(`PRAGMA user_version = ${user_version + 1}`);
  } finally {
    db.close();
  }
}

/** An answer without its line. */
function without(value: Record<string, unknown>, name: string): Record<string, unknown> {
  const { [name]: _line, ...rest } = value;
  return rest;
}

/** Set the session index's rev in session_meta to value and return the one it had. */
function sessionRev(home: string, value: (was: string) => string): string {
  const db = new DatabaseSync(join(home, "derived", "sessions.db"));
  try {
    const { value: was } = db.prepare("SELECT value FROM session_meta WHERE key = 'rev'").get() as { value: string };
    db.prepare("UPDATE session_meta SET value = ? WHERE key = 'rev'").run(value(was));
    return was;
  } finally {
    db.close();
  }
}

// When the other store cannot be read, the search still answers in full and its line says in one sentence that the
// other store was not checked: a session index that was never built or was built under another revision, a session
// index or a document index too new.
test("a search answers in full and says the other store was not checked when it cannot be read", async (t) => {
  const unusable = { note: "Sessions were not checked (no usable session index)." };
  const unsynced = birds(t, { sessions: false });
  const fresh = startServer(t, unsynced.host(unsynced.elsewhere));
  await fresh.initialize();
  const unbuilt = await answer(fresh, "library_search", { queries: ["heron"] });
  assert.equal((unbuilt.hits as unknown[]).length, 3);
  assert.deepEqual(lineOf(unbuilt, "session_search"), unusable);
  const empty = await answer(fresh, "library_search", { queries: ["absentword"] });
  assert.match(
    String(empty.note),
    /the sessions and anything else outside the library are not searched,.* or session_search\.$/u,
  );

  const lib = birds(t);
  const server = startServer(t, lib.host(lib.elsewhere));
  await server.initialize();
  const library = await answer(server, "library_search", { queries: ["heron"] });
  const sessions = await answer(server, "session_search", { queries: ["heron"] });
  assert.equal(
    (await answer(server, "library_search", { queries: ["absentword"] })).note,
    'No passage of the user library holds any of these words; 2 registered projects and anything outside the library and the sessions are not searched, and a miss does not prove absence: widen with other words and languages (whole words match, without stemming) or group: "document".',
    "the note no longer says sessions were not checked when the line checked them",
  );
  // Another tokenizer revision: the Unicode version after the slash is not compared.
  const rev = sessionRev(lib.home, (was) => `other-${was}`);
  assert.deepEqual(lineOf(await answer(server, "library_search", { queries: ["heron"] }), "session_search"), unusable);
  sessionRev(lib.home, () => rev);

  tooNew(lib.home, "sessions.db");
  const noSessions = await answer(server, "library_search", { queries: ["heron"] });
  assert.deepEqual(without(noSessions, "session_search"), without(library, "session_search"));
  assert.deepEqual(lineOf(noSessions, "session_search"), { note: "Sessions were not checked (StoreTooNew)." });
  assert.equal((await server.call("session_search", { queries: ["heron"] })).isError, true);

  tooNew(lib.home, "index.db");
  const libraryGone = startServer(t, lib.host(lib.elsewhere));
  await libraryGone.initialize();
  assert.equal((await libraryGone.call("library_search", { queries: ["heron"] })).isError, true);
  const restored = new DatabaseSync(join(lib.home, "derived", "sessions.db"));
  const { user_version } = restored.prepare("PRAGMA user_version").get() as { user_version: number };
  restored.exec(`PRAGMA user_version = ${user_version - 1}`);
  restored.close();
  const noLibrary = await answer(libraryGone, "session_search", { queries: ["heron"] });
  assert.deepEqual(without(noLibrary, "library_search"), without(sessions, "library_search"));
  assert.deepEqual(lineOf(noLibrary, "library_search"), { note: "The library was not checked (StoreTooNew)." });
});
