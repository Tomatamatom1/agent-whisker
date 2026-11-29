// Contract tests for what the answers of library_grep and session_grep say in `note`: the arguments a listing ignored,
// a path under which no document lies, a store with no collected sessions, documents whose text is unreadable, and a
// search that stopped at its deadline. Written from the contract, through the real in-memory protocol over temporary
// stores (mcp-helpers' made-up library and made-up sessions). Nothing leaves the temporary directories.
import assert from "node:assert/strict";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { blobFile } from "../core/index-helpers.ts";
import { type MadeUp, writeClaude } from "../helpers/session-writers.ts";
import { type Client, type Library, library, startServer, type ToolOutcome, withStore } from "./mcp-helpers.ts";

type Answer = Record<string, unknown>;

function answerOf(outcome: ToolOutcome): Answer {
  assert.equal(outcome.isError, false, outcome.text);
  return outcome.value as Answer;
}

const noteOf = (answer: Answer): string | undefined => answer.note as string | undefined;

async function serverAt(t: TestContext, lib: Library, dir: string): Promise<Client> {
  const client = startServer(t, lib.host(dir));
  await client.initialize();
  return client;
}

type Step = MadeUp["steps"][number];
const user = (time: string, text: string): Step => ({ time, say: "user", text });

const SESSION = "1c000000-0000-4000-8000-000000000001";

/** One made-up Claude Code session in alpha's directory, synced. */
function placeSession(lib: Library): void {
  const roots = sessionRoots({}, lib.homeDir);
  writeClaude(roots, {
    id: SESSION,
    cwd: lib.alpha.dir,
    steps: [user("2026-04-01T10:00:00.000Z", "Plan the valve schedule"), user("2026-04-01T10:01:00.000Z", "thanks")],
  });
  withStore(lib.home, (store) => store.syncSessions(roots));
}

test("library_grep names per_document and context as ignored when it lists documents, and only then", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const ignored = answerOf(
    await client.call("library_grep", { pattern: "aardvark", list: "documents", per_document: 1, context: 2 }),
  );
  const note = noteOf(ignored) ?? "";
  assert.match(note, /per_document/, note);
  assert.match(note, /context/, note);
  assert.match(note, /ignored/i, note);
  // Without them the listing of documents has no such sentence, and neither has a listing of lines that uses them.
  for (const args of [
    { list: "documents" },
    { list: "lines", per_document: 1, context: 2 },
    { per_document: 1, context: 2 },
  ]) {
    const plain = answerOf(await client.call("library_grep", { pattern: "aardvark", ...args }));
    assert.doesNotMatch(noteOf(plain) ?? "", /ignored/i, JSON.stringify(args));
  }
});

test("session_grep names per_session as ignored when it lists sessions, and only then", async (t) => {
  const lib = library(t);
  placeSession(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const ignored = answerOf(await client.call("session_grep", { pattern: "valve", list: "sessions", per_session: 1 }));
  const note = noteOf(ignored) ?? "";
  assert.match(note, /per_session/, note);
  assert.match(note, /ignored/i, note);
  for (const args of [{ list: "sessions" }, { list: "entries", per_session: 1 }, { per_session: 1 }]) {
    const plain = answerOf(await client.call("session_grep", { pattern: "valve", ...args }));
    assert.doesNotMatch(noteOf(plain) ?? "", /ignored/i, JSON.stringify(args));
  }
});

test("library_grep says when no document is at or under the path, and not when the path holds documents", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const none = answerOf(await client.call("library_grep", { pattern: "lantern", path: "no-such-folder" }));
  assert.equal(none.searched, 0);
  assert.equal(none.matched, 0);
  const note = noteOf(none) ?? "";
  assert.match(note, /no document/i, note);
  assert.ok(note.includes("no-such-folder"), `the note names the path: ${note}`);
  // A path that holds documents, none of which matches: a miss, and no sentence about the path.
  const miss = answerOf(await client.call("library_grep", { pattern: "zq9nothing", path: "docs" }));
  assert.equal(miss.matched, 0);
  assert.ok(Number(miss.searched) > 0, "the documents under the path were searched");
  assert.doesNotMatch(noteOf(miss) ?? "", /no document/i);
});

test("session_grep with no collected sessions and no filter says so; with sessions and no match it does not", async (t) => {
  const lib = library(t);
  const empty = await serverAt(t, lib, lib.alpha.dir);
  const none = answerOf(await empty.call("session_grep", { pattern: "valve" }));
  assert.equal(none.searched, 0);
  assert.equal(none.matched, 0);
  const note = noteOf(none) ?? "";
  assert.match(note, /session/i, `a store with no sessions says so: ${note}`);

  placeSession(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const miss = answerOf(await client.call("session_grep", { pattern: "zq9nothing" }));
  assert.equal(miss.matched, 0);
  assert.ok(Number(miss.searched) > 0);
  assert.equal(noteOf(miss), undefined, "sessions exist and none matches: a plain miss");
});

test("session_grep needs no session index: deleted before the call, it is not recreated", async (t) => {
  const lib = library(t);
  placeSession(lib);
  const derived = join(lib.home, "derived");
  const indexFiles = (): string[] => readdirSync(derived).filter((name) => name.startsWith("sessions.db"));
  assert.ok(indexFiles().length > 0, "syncing sessions built the derived session index");
  for (const name of indexFiles()) rmSync(join(derived, name));
  assert.deepEqual(indexFiles(), []);
  const client = await serverAt(t, lib, lib.elsewhere);
  const answer = answerOf(await client.call("session_grep", { pattern: "valve" }));
  assert.equal(answer.matched, 1);
  assert.equal(answer.entries, 1);
  assert.equal(noteOf(answer), undefined);
  assert.deepEqual(indexFiles(), [], "the call did not create the session index");
  // A second call, with a filter, the same.
  assert.equal(answerOf(await client.call("session_grep", { pattern: "valve", harness: "claude" })).entries, 1);
  assert.deepEqual(indexFiles(), []);
});

test("library_grep says how many documents were not searched because their text is unreadable", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const before = answerOf(await client.call("library_grep", { pattern: "lantern" }));
  assert.equal(before.matched, 3);
  assert.equal(noteOf(before), undefined);
  // The call caught state.db up, so the text blob of the user note can be found and deleted.
  const state = new DatabaseSync(join(lib.home, "derived", "state.db"), { readOnly: true });
  let hash: string;
  try {
    const row = state
      .prepare(
        `SELECT v.text_hash FROM versions v JOIN documents d
          ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id AND v.version = d.current_version
          WHERE d.doc_id = ?`,
      )
      .get(lib.user.global);
    assert.ok(row, "a current version of the user note");
    hash = String(row.text_hash);
  } finally {
    state.close();
  }
  rmSync(blobFile(lib.home, hash));
  const after = answerOf(await client.call("library_grep", { pattern: "lantern" }));
  assert.equal(after.matched, 2, "the others are still searched");
  const note = noteOf(after) ?? "";
  assert.match(note, /\b1 document was not searched/, note);
  assert.match(note, /unreadable|could not be read/i, note);
});

// The server's deadline is a constant of ten seconds that no argument or option moves, so the sentence it adds to
// `note` cannot be reached through the protocol in a test that stays fast. What a deadline does is held at core's level,
// over the same made-up library and sessions: a search that is allowed no time reads the first document (or entry),
// stops before the next, counts only what it read, and says so with `stopped`; without a deadline it never does.
test("a search allowed zero milliseconds reads the first document, stops, and says so; a generous one never does", (t) => {
  const lib = library(t);
  withStore(lib.home, (store) => {
    const base = { scopes: ["user", lib.alpha.scope], maxTier: "personal" as const, pattern: "lantern" };
    const whole = store.grep(base);
    assert.equal(whole.stopped, undefined);
    assert.ok(whole.searched >= 3, `${whole.searched} documents are searched in all`);
    const stopped = store.grep({ ...base, deadlineMs: 0 });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.searched, 1, "the first document is read, the search stops before the second");
    assert.ok(stopped.searched < whole.searched);
    assert.ok(stopped.matched <= stopped.searched);
    assert.equal(store.grep({ ...base, deadlineMs: 600_000 }).stopped, undefined);
    assert.deepEqual({ ...store.grep({ ...base, deadlineMs: 600_000 }) }, { ...whole });
  });
});

test("a session search allowed zero milliseconds reads one entry, stops, and says so; a generous one never does", (t) => {
  const lib = library(t);
  const roots = sessionRoots({}, lib.homeDir);
  writeClaude(roots, {
    id: SESSION,
    cwd: lib.alpha.dir,
    steps: [
      user("2026-04-01T10:00:00.000Z", "valve one"),
      user("2026-04-01T10:01:00.000Z", "valve two"),
      user("2026-04-01T10:02:00.000Z", "valve three"),
    ],
  });
  withStore(lib.home, (store) => {
    store.syncSessions(roots);
    const whole = store.grepSessions({ pattern: "valve" });
    assert.equal(whole.stopped, undefined);
    assert.equal(whole.entries, 3);
    const stopped = store.grepSessions({ pattern: "valve", deadlineMs: 0 });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.searched, 1);
    assert.equal(stopped.entries, 1, "the counts are of what was searched until then");
    assert.equal(store.grepSessions({ pattern: "valve", deadlineMs: 600_000 }).stopped, undefined);
  });
});
