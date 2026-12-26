// Regression tests, through the real in-memory protocol over made-up stores, for two things of the grep tools:
// library_grep's `path` read as a place in the file system when it is an absolute path or begins with `~/` (and still
// as a source as answers show it otherwise, with library_read agreeing on an absolute path), and `head_limit: 0` on
// both tools meaning no limit of the caller's. The library is mcp-helpers' made-up one; sessions are made up under the
// fake home and synced before the server starts. Nothing leaves the temporary directories.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { writeClaude } from "../helpers/session-writers.ts";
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

/** The ids of the documents a library_grep answer lists. */
const docsOf = (answer: Answer): string[] => (answer.documents as { doc: string }[]).map((d) => d.doc).sort();

// 4. library_grep's path as a place ----------------------------------------------------------------------------------------------

test("library_grep: path reads an absolute path, a folder and a ~/ path as places, and library_read agrees", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.elsewhere);
  const file = join(lib.homeDir, "notes", "global.md");
  const folder = join(lib.homeDir, "notes");
  const found = async (path: string): Promise<Answer> =>
    answerOf(await client.call("library_grep", { pattern: "umbrella", path }));
  for (const path of [file, folder, "~/notes/global.md", "~/notes"]) {
    const answer = await found(path);
    assert.deepEqual(docsOf(answer), [lib.user.global], `path ${path}: ${JSON.stringify(answer)}`);
    assert.doesNotMatch(noteOf(answer) ?? "", /at or under/, `path ${path}: no missing-place note`);
  }
  // The two tools agree on what the absolute path names.
  const read = answerOf(await client.call("library_read", { path: file }));
  assert.equal(read.doc, lib.user.global, "library_read opens the document the path names");
  // A source as answers show it still narrows as before.
  const bySource = await found("notes/global.md");
  assert.deepEqual(docsOf(bySource), [lib.user.global]);
  assert.deepEqual(docsOf(await found("notes")), [lib.user.global]);
  // A place that holds no document of the view says so, as a miss would otherwise read as absence.
  const nowhere = await found(join(lib.homeDir, "nowhere"));
  assert.deepEqual(docsOf(nowhere), []);
  assert.match(noteOf(nowhere) ?? "", /no document/i);
});

// 5. head_limit: 0 -----------------------------------------------------------------------------------------------------------------

const OLD = "1a000000-0000-4000-8000-000000000001";
const NEW = "1a000000-0000-4000-8000-000000000002";

/** Made-up sessions in alpha's directory: OLD has two entries with "valve", NEW one; synced. */
function placeSessions(lib: Library): void {
  const roots = sessionRoots({}, lib.homeDir);
  writeClaude(roots, {
    id: OLD,
    cwd: lib.alpha.dir,
    steps: [
      { time: "2026-04-01T10:00:00.000Z", say: "user", text: "valve one" },
      { time: "2026-04-01T10:01:00.000Z", say: "assistant", text: "valve two" },
    ],
  });
  writeClaude(roots, {
    id: NEW,
    cwd: lib.alpha.dir,
    steps: [{ time: "2026-04-10T10:00:00.000Z", say: "user", text: "valve three" }],
  });
  withStore(lib.home, (store) => store.syncSessions(roots));
}

test("head_limit: 0 is no limit of the caller's, on both grep tools, and says nothing", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  for (const [name, pattern] of [
    ["library_grep", "lantern"],
    ["session_grep", "valve"],
  ] as const) {
    const plain = answerOf(await client.call(name, { pattern }));
    const zero = answerOf(await client.call(name, { pattern, head_limit: 0 }));
    assert.deepEqual(zero, plain, `${name}: head_limit 0 lists as the call without it, note included`);
    assert.equal(noteOf(zero), noteOf(plain), `${name}: no note about head_limit`);
    assert.doesNotMatch(noteOf(zero) ?? "", /head_limit|limit/, name);
  }
});

test("head_limit beside max_results does not say that limit was given", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const answer = answerOf(await client.call("library_grep", { pattern: "lantern", head_limit: 1, max_results: 2 }));
  assert.equal(answer.returned, 2, "max_results wins");
  assert.doesNotMatch(noteOf(answer) ?? "", /limit was given/, `the note: ${noteOf(answer)}`);
});
