// Tests that library_grep and session_grep read a coding agent's native search arguments (-i, -n, -C, -A, -B, output_mode,
// head_limit; glob, type, multiline, offset and, on session_grep, path, which are ignored) as the contract's table says,
// judged by the answers, and that none of these names is listed in a tool's schema or in a refusal's accepted names.
// Made-up documents (mcp-helpers' library) and made-up Claude Code sessions, through the real protocol over temporary
// stores. Nothing leaves the temporary directories.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { sessionRoots } from "../../packages/core/src/index.ts";
import { type MadeUp, writeClaude } from "../helpers/session-writers.ts";
import { type Client, type Library, library, startServer, type ToolOutcome, withStore } from "./mcp-helpers.ts";

type Answer = Record<string, unknown>;
type Step = MadeUp["steps"][number];
type Hit = { text: string; before?: string[]; after?: string[] };
type Doc = { doc: string; matches: Hit[] };

const OLD = "1d000000-0000-4000-8000-000000000001";
const NEW = "1d000000-0000-4000-8000-000000000002";

/** The NATIVE names that no schema lists and no accepted-names list shows. */
const NATIVE_NAMES = ["-i", "-n", "-C", "-A", "-B", "output_mode", "head_limit", "glob", "type", "multiline", "offset"];

function answerOf(outcome: ToolOutcome): Answer {
  assert.equal(outcome.isError, false, outcome.text);
  return outcome.value as Answer;
}

const noteOf = (answer: Answer): string | undefined => answer.note as string | undefined;

/** An answer without its note. */
function bare(answer: Answer): Answer {
  const { note: _, ...rest } = answer;
  return rest;
}

async function serverAt(t: TestContext, lib: Library, dir: string): Promise<Client> {
  const client = startServer(t, lib.host(dir));
  await client.initialize();
  return client;
}

/**
 * The lenient call answers as the strict one in everything but note; returns the note the lenient call gave.
 */
async function asStrict(client: Client, name: string, lenient: Answer, strict: Answer): Promise<string | undefined> {
  const loose = answerOf(await client.call(name, lenient));
  const exact = answerOf(await client.call(name, strict));
  assert.deepEqual(bare(loose), bare(exact), `${name} ${JSON.stringify(lenient)} answers as ${JSON.stringify(strict)}`);
  return noteOf(loose);
}

/** Made-up sessions in alpha's directory: OLD has two entries with "valve", NEW one; synced. */
function placeSessions(lib: Library): void {
  const roots = sessionRoots({}, lib.homeDir);
  const user = (time: string, text: string): Step => ({ time, say: "user", text });
  const assistant = (time: string, text: string): Step => ({ time, say: "assistant", text });
  writeClaude(roots, {
    id: OLD,
    cwd: lib.alpha.dir,
    steps: [user("2026-04-01T10:00:00.000Z", "valve one"), assistant("2026-04-01T10:01:00.000Z", "valve two")],
  });
  writeClaude(roots, {
    id: NEW,
    cwd: lib.alpha.dir,
    steps: [user("2026-04-10T10:00:00.000Z", "valve three")],
  });
  withStore(lib.home, (store) => store.syncSessions(roots));
}

test("the native names are in no schema and in no accepted-names list of a refusal", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.elsewhere);
  const listed = (await client.request("tools/list")).result as {
    tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[];
  };
  for (const name of ["library_grep", "session_grep"]) {
    const tool = listed.tools.find((x) => x.name === name);
    assert.ok(tool !== undefined, name);
    for (const native of NATIVE_NAMES) {
      assert.equal(native in tool.inputSchema.properties, false, `${name} lists ${native}`);
    }
  }
  const session = listed.tools.find((x) => x.name === "session_grep");
  assert.equal("path" in (session?.inputSchema.properties ?? {}), false, "session_grep lists path");

  for (const name of ["library_grep", "session_grep"]) {
    const refused = await client.call(name, { pattern: "lantern", zzz: 1 });
    assert.equal(refused.isError, true, name);
    assert.match(refused.text, /^InvalidArgument: unknown argument "zzz"/, name);
    for (const native of ["output_mode", "head_limit", "glob", "multiline", "offset"]) {
      assert.equal(refused.text.includes(native), false, `${name} refusal names ${native}: ${refused.text}`);
    }
    for (const dashed of ['"-i"', '"-C"', '"-A"', '"-B"', '"-n"']) {
      assert.equal(refused.text.includes(dashed), false, `${name} refusal names ${dashed}: ${refused.text}`);
    }
  }
});

test("-i true or false is ignore_case; given together with ignore_case, ignore_case wins and -i is named", async (t) => {
  const lib = library(t);
  const client = await serverAt(t, lib, lib.alpha.dir);
  // An uppercase-only pattern finds the lowercase word only with -i true.
  const strict = answerOf(await client.call("library_grep", { pattern: "LANTERN" }));
  assert.equal(strict.matched, 0);
  const loose = answerOf(await client.call("library_grep", { pattern: "LANTERN", "-i": true }));
  assert.equal(loose.matched, 3);
  assert.equal(loose.lines, 3);
  assert.deepEqual(
    (loose.documents as Doc[]).map((d) => d.doc).sort(),
    [lib.alpha.docs.guide, lib.alpha.docs.notes, lib.user.global].sort(),
  );
  assert.equal(noteOf(loose), undefined, "-i alone is not named");
  // -i false is case-sensitive, as ignore_case false is: the Aardvark line does not count, so two lines in one document.
  const sensitive = answerOf(await client.call("library_grep", { pattern: "aardvark", "-i": false }));
  assert.equal(sensitive.matched, 1);
  assert.equal(sensitive.lines, 2);
  assert.equal(
    await asStrict(
      client,
      "library_grep",
      { pattern: "aardvark", "-i": false },
      { pattern: "aardvark", ignore_case: false },
    ),
    undefined,
  );
  // Given with ignore_case, ignore_case wins and the note names -i.
  const winsTrue = answerOf(await client.call("library_grep", { pattern: "LANTERN", "-i": false, ignore_case: true }));
  assert.equal(winsTrue.matched, 3);
  assert.match(noteOf(winsTrue) ?? "", /-i/);
  assert.match(noteOf(winsTrue) ?? "", /ignored/i);
  const winsFalse = answerOf(await client.call("library_grep", { pattern: "LANTERN", "-i": true, ignore_case: false }));
  assert.equal(winsFalse.matched, 0);
  assert.match(noteOf(winsFalse) ?? "", /-i/);

  // The same on session_grep: VALVE finds the lowercase entries only with -i true.
  placeSessions(lib);
  const sessions = await serverAt(t, lib, lib.elsewhere);
  const plain = answerOf(await sessions.call("session_grep", { pattern: "VALVE" }));
  assert.equal(plain.entries, 0);
  const found = answerOf(await sessions.call("session_grep", { pattern: "VALVE", "-i": true }));
  assert.equal(found.entries, 3);
  assert.equal(found.searched_sessions, 2);
  assert.equal(noteOf(found), undefined);
  assert.equal(
    await asStrict(
      sessions,
      "session_grep",
      { pattern: "valve", "-i": false },
      { pattern: "valve", ignore_case: false },
    ),
    undefined,
  );
  const sessionWins = answerOf(
    await sessions.call("session_grep", { pattern: "VALVE", "-i": true, ignore_case: false }),
  );
  assert.equal(sessionWins.entries, 0);
  assert.match(noteOf(sessionWins) ?? "", /-i/);
});

test("-n is accepted and changes nothing", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  assert.equal(
    await asStrict(client, "library_grep", { pattern: "lantern", "-n": true }, { pattern: "lantern" }),
    undefined,
  );
  assert.equal(
    await asStrict(client, "session_grep", { pattern: "valve", "-n": true }, { pattern: "valve" }),
    undefined,
  );
});

test("-C is context on library_grep, moved to 20 when larger and said; on session_grep it is ignored and named", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  assert.equal(
    await asStrict(client, "library_grep", { pattern: "umbrella", "-C": 2 }, { pattern: "umbrella", context: 2 }),
    undefined,
  );
  const around = answerOf(await client.call("library_grep", { pattern: "umbrella", "-C": 2 }));
  const hit = (around.documents as Doc[]).find((d) => d.doc === lib.user.global)?.matches[0];
  assert.ok(Array.isArray(hit?.before) && (hit?.before?.length ?? 0) > 0, JSON.stringify(hit));
  assert.ok(Array.isArray(hit?.after), JSON.stringify(hit));
  const big = await asStrict(
    client,
    "library_grep",
    { pattern: "umbrella", "-C": 50 },
    { pattern: "umbrella", context: 20 },
  );
  assert.match(big ?? "", /\b50\b/, `the note names 50: ${big}`);
  assert.match(big ?? "", /\b20\b/, `the note names 20: ${big}`);

  const ignored = await asStrict(client, "session_grep", { pattern: "valve", "-C": 2 }, { pattern: "valve" });
  assert.match(ignored ?? "", /-C/, `the note names -C: ${ignored}`);
  assert.match(ignored ?? "", /ignored/i, `the note says ignored: ${ignored}`);
});

test("-A and -B are lines after and before on library_grep; on session_grep they are ignored and named", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  // The matches of "lantern" in alpha's view, each with two lines of context as the reference.
  const matchesOf = (answer: Answer): Hit[] => (answer.documents as Doc[]).flatMap((d) => d.matches);
  const around = matchesOf(answerOf(await client.call("library_grep", { pattern: "lantern", context: 2 })));
  assert.ok(
    around.some((m) => (m.after ?? []).length > 0),
    "a match with lines after it",
  );
  assert.ok(
    around.some((m) => (m.before ?? []).length > 0),
    "a match with lines before it",
  );

  const after = answerOf(await client.call("library_grep", { pattern: "lantern", "-A": 1 }));
  assert.equal(noteOf(after), undefined);
  const afterMatches = matchesOf(after);
  assert.equal(afterMatches.length, around.length);
  afterMatches.forEach((m, i) => {
    assert.deepEqual(m.after ?? [], (around[i]?.after ?? []).slice(0, 1), `-A 1, match ${i}: one line after`);
    assert.equal((m.before ?? []).length, 0, `-A 1, match ${i}: no line before`);
  });

  const before = answerOf(await client.call("library_grep", { pattern: "lantern", "-B": 1 }));
  assert.equal(noteOf(before), undefined);
  const beforeMatches = matchesOf(before);
  assert.equal(beforeMatches.length, around.length);
  beforeMatches.forEach((m, i) => {
    assert.deepEqual(m.before ?? [], (around[i]?.before ?? []).slice(-1), `-B 1, match ${i}: one line before`);
    assert.equal((m.after ?? []).length, 0, `-B 1, match ${i}: no line after`);
  });

  for (const native of ["-A", "-B"]) {
    const note = await asStrict(client, "session_grep", { pattern: "valve", [native]: 1 }, { pattern: "valve" });
    assert.match(note ?? "", new RegExp(native.replace("-", "\\-")), `${native}: ${note}`);
    assert.match(note ?? "", /ignored/i, `${native}: ${note}`);
  }
});

test("output_mode content is the default listing; files_with_matches and count list documents or sessions, and list wins", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  assert.equal(
    await asStrict(client, "library_grep", { pattern: "lantern", output_mode: "content" }, { pattern: "lantern" }),
    undefined,
  );
  for (const mode of ["files_with_matches", "count"]) {
    const listed = answerOf(await client.call("library_grep", { pattern: "lantern", output_mode: mode }));
    const docs = listed.documents as Doc[];
    assert.deepEqual(
      docs.map((d) => d.doc).sort(),
      [lib.alpha.docs.guide, lib.alpha.docs.notes, lib.user.global].sort(),
      mode,
    );
    assert.ok(
      docs.every((d) => d.matches.length === 0),
      `${mode}: no lines are listed`,
    );
    assert.equal(listed.returned, 0, mode);
    assert.equal(listed.matched, 3, mode);
    assert.equal(listed.lines, 3, mode);
    assert.equal(noteOf(listed), undefined, mode);
    assert.equal(
      await asStrict(
        client,
        "library_grep",
        { pattern: "lantern", output_mode: mode },
        { pattern: "lantern", list: "documents" },
      ),
      undefined,
      mode,
    );
  }
  const won = await asStrict(
    client,
    "library_grep",
    { pattern: "lantern", list: "lines", output_mode: "files_with_matches" },
    { pattern: "lantern", list: "lines" },
  );
  assert.match(won ?? "", /output_mode/, `list wins and output_mode is named: ${won}`);

  for (const mode of ["files_with_matches", "count"]) {
    const listed = answerOf(await client.call("session_grep", { pattern: "valve", output_mode: mode }));
    const sessions = listed.sessions as Record<string, unknown>[];
    assert.equal(sessions.length, 2, mode);
    assert.ok(
      sessions.every((s) => !("matches" in s)),
      `${mode}: no entries are listed`,
    );
    assert.equal("returned" in listed, false, mode);
    assert.equal(listed.matched, 2, mode);
    assert.equal(listed.entries, 3, mode);
    assert.equal(
      await asStrict(
        client,
        "session_grep",
        { pattern: "valve", output_mode: mode },
        { pattern: "valve", list: "sessions" },
      ),
      undefined,
      mode,
    );
  }
  assert.equal(
    await asStrict(client, "session_grep", { pattern: "valve", output_mode: "content" }, { pattern: "valve" }),
    undefined,
  );
  const sessionWon = await asStrict(
    client,
    "session_grep",
    { pattern: "valve", list: "entries", output_mode: "count" },
    { pattern: "valve", list: "entries" },
  );
  assert.match(sessionWon ?? "", /output_mode/, `list wins and output_mode is named: ${sessionWon}`);
});

test("head_limit is limit, and limit given too wins", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  // The only note is the one a cut listing always gives, which the call with limit gives too.
  const sameNote = async (name: string, lenient: Answer, strict: Answer): Promise<void> => {
    const note = await asStrict(client, name, lenient, strict);
    assert.equal(note, noteOf(answerOf(await client.call(name, strict))), JSON.stringify(lenient));
  };
  await sameNote("library_grep", { pattern: "lantern", head_limit: 1 }, { pattern: "lantern", limit: 1 });
  const one = answerOf(await client.call("library_grep", { pattern: "lantern", head_limit: 1 }));
  assert.equal(one.returned, 1);
  assert.equal(
    (one.documents as Doc[]).reduce((n, d) => n + d.matches.length, 0),
    1,
    "one line is returned",
  );
  assert.equal(one.lines, 3, "the counts stay whole");
  assert.equal(one.matched, 3);
  // limit given too wins: the answer is the one with limit 2, and the note names head_limit as ignored.
  const won = await asStrict(
    client,
    "library_grep",
    { pattern: "lantern", head_limit: 1, limit: 2 },
    { pattern: "lantern", limit: 2 },
  );
  assert.match(won ?? "", /head_limit/, `the note names head_limit: ${won}`);
  const two = answerOf(await client.call("library_grep", { pattern: "lantern", head_limit: 1, limit: 2 }));
  assert.equal(two.returned, 2);

  await sameNote("session_grep", { pattern: "valve", head_limit: 1 }, { pattern: "valve", limit: 1 });
  const session = answerOf(await client.call("session_grep", { pattern: "valve", head_limit: 1 }));
  assert.equal(session.returned, 1);
  assert.equal((session.sessions as unknown[]).length, 1);
  assert.equal(session.matched, 2);
  assert.equal(session.entries, 3);
});

test("glob, type, multiline and offset are ignored and each is named", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const values: Answer = { glob: "*.md", type: "markdown", multiline: true, offset: 1 };
  for (const name of Object.keys(values)) {
    const note = await asStrict(
      client,
      "library_grep",
      { pattern: "lantern", [name]: values[name] },
      { pattern: "lantern" },
    );
    assert.match(note ?? "", new RegExp(name), `library_grep ${name}: ${note}`);
    assert.match(note ?? "", /ignored/i, `library_grep ${name}: ${note}`);
    const sessionNote = await asStrict(
      client,
      "session_grep",
      { pattern: "valve", [name]: values[name] },
      { pattern: "valve" },
    );
    assert.match(sessionNote ?? "", new RegExp(name), `session_grep ${name}: ${sessionNote}`);
    assert.match(sessionNote ?? "", /ignored/i, `session_grep ${name}: ${sessionNote}`);
  }
  const all = answerOf(await client.call("library_grep", { pattern: "lantern", ...values }));
  assert.equal(all.matched, 3);
  assert.equal(all.lines, 3);
  for (const name of Object.keys(values)) assert.match(noteOf(all) ?? "", new RegExp(name));
});

test("path on session_grep is ignored and named; on library_grep it still narrows", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const note = await asStrict(client, "session_grep", { pattern: "valve", path: lib.alpha.dir }, { pattern: "valve" });
  assert.match(note ?? "", /path/, `${note}`);
  assert.match(note ?? "", /ignored/i, `${note}`);
  const narrowed = answerOf(await client.call("library_grep", { pattern: "lantern", path: "docs" }));
  assert.deepEqual(
    (narrowed.documents as Doc[]).map((d) => d.doc).sort(),
    [lib.alpha.docs.guide, lib.alpha.docs.notes].sort(),
  );
});

test("a native argument of the wrong type is refused as an invalid argument", async (t) => {
  const lib = library(t);
  placeSessions(lib);
  const client = await serverAt(t, lib, lib.alpha.dir);
  const bad: Answer[] = [{ "-i": "yes" }, { head_limit: "3" }, { output_mode: 5 }];
  for (const name of ["library_grep", "session_grep"]) {
    for (const args of bad) {
      const refused = await client.call(name, { pattern: "lantern", ...args });
      assert.equal(refused.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(refused.text, /^InvalidArgument: /, `${name} ${JSON.stringify(args)}: ${refused.text}`);
      // A native name of the wrong type is a known argument refused for its value, not an unknown one.
      assert.doesNotMatch(refused.text, /unknown argument/, `${name} ${JSON.stringify(args)}: ${refused.text}`);
    }
  }
});
