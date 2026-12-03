// Tests that the five MCP tools run calls whose arguments plainly say what the caller wants instead of refusing them,
// that each such answer names in note what it ignored or changed, and what the refusals that remain say.
// Synthetic documents and pi sessions in temporary stores, through the real protocol.
import assert from "node:assert/strict";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { newDocId } from "../../packages/core/src/ids.ts";
import { EXTRACT_ENV, sessionRoots } from "../../packages/core/src/index.ts";
import { TOOL_DEFINITIONS } from "../../packages/mcp/src/tools/definitions.ts";
import { callTool, UnknownToolError } from "../../packages/mcp/src/tools.ts";
import { dirAt, fileAt } from "../cli/cli-helpers.ts";
import { fixtures, tempDir } from "../core/store-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { asPoppler } from "../helpers/poppler.ts";
import { type Client, type Library, library, startServer, type ToolOutcome, withStore } from "./mcp-helpers.ts";

/** A Markdown guide in three sections (0 Guide, 1 One, 2 Two), one chunk each. */
const GUIDE =
  "# Guide\n\nIntro words about lanterns.\n\n## One\n\nFirst lantern words.\n\n## Two\n\nSecond lantern words.\n";

/** Two PDF pages, as a fake pdftotext prints them. */
const PDF_TEXT = "first page lantern words\n\fsecond page lantern words\n\f";

/** Ingest the guide and the PDF into the user scope and sync the index; return their doc ids. */
function ingestDocuments(lib: Library): { guide: string; pdf: string } {
  return withStore(lib.home, (store) => {
    const guide = store.ingestFile(
      { path: fileAt(join(lib.homeDir, "guide.md"), GUIDE), scope: "user", tier: "open" },
      { homeDir: lib.homeDir },
    ).docId;
    const pdf = store.ingestFile(
      { path: fileAt(join(lib.homeDir, "atlas.pdf"), "%PDF-1.4\nSynthetic\n"), scope: "user", tier: "open" },
      {
        homeDir: lib.homeDir,
        run: asPoppler((command) =>
          command === "pdftotext" ? { code: 0, stdout: PDF_TEXT, stderr: "" } : { code: 127, stdout: "", stderr: "" },
        ),
      },
    ).docId;
    store.syncIndex();
    return { guide, pdf };
  });
}

/** Write a pi session whose entries alternate user and assistant, recorded in cwd; sync with syncSessions. */
function writeSession(lib: Library, id: string, cwd: string, texts: readonly string[]): void {
  const dir = dirAt(lib.homeDir, ".pi", "agent", "sessions", `--${id}--`);
  const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-04-05T00:00:00.000Z", cwd })];
  texts.forEach((text, i) => {
    lines.push(
      JSON.stringify({
        type: "message",
        id: `${id}-${i}`,
        timestamp: `2026-04-05T00:00:${String(i).padStart(2, "0")}.000Z`,
        message: { role: i % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text }] },
      }),
    );
  });
  writeFileSync(join(dir, `2026-04-05T00-00-00-000Z_${id}.jsonl`), `${lines.join("\n")}\n`);
}

/** Catch the session index up with the sessions written under the fake home. */
function syncSessions(lib: Library): void {
  withStore(lib.home, (store) => store.syncSessions(sessionRoots({}, lib.homeDir)));
}

/** Twelve short entries about compost and a garden chain, recorded in cwd. */
const SHORT = Array.from({ length: 12 }, (_, i) => `entry ${i} about the compost heap and the garden chain`);

/** A successful outcome's value; fails with the outcome's text otherwise. */
function answerOf(outcome: ToolOutcome): Record<string, unknown> {
  assert.equal(outcome.isError, false, outcome.text);
  return outcome.value as Record<string, unknown>;
}

/**
 * Assert that the lenient call answers exactly as the strict one, plus note before the strict answer's own note,
 * strictNote (undefined: the strict answer has none).
 */
async function sameAnswer(
  client: Client,
  name: string,
  lenient: object,
  strict: object,
  note: string | undefined,
  strictNote?: string,
): Promise<void> {
  const loose = answerOf(await client.call(name, lenient));
  const exact = answerOf(await client.call(name, strict));
  assert.equal(exact.note, strictNote, `${name} ${JSON.stringify(strict)} note`);
  const { note: given, ...rest } = loose;
  const { note: _, ...expected } = exact;
  assert.deepEqual(rest, expected, `${name} ${JSON.stringify(lenient)} answers as ${JSON.stringify(strict)}`);
  assert.equal(
    given,
    note === undefined ? strictNote : strictNote === undefined ? note : `${note} ${strictNote}`,
    `${name} ${JSON.stringify(lenient)} note`,
  );
}

const LIBRARY_LOCATOR = "a read uses the first given of from, chunk, page and section";
const LIBRARY_WINDOW = "before and after widen only a chunk, page or section";
const LIBRARY_OFFSETS = "byte offsets give way to from, chunk, page and section";
const SESSION_LOCATOR = "a read uses the first given of whole, from, at and tail";
const WHOLE_CUT =
  "The whole session did not fit in max_bytes: pass next as from to read on, or leave out max_bytes to get all of it in one answer.";

// query is read as queries: [query] (an array as those queries), added after the queries given and without a repeat,
// so nothing the caller named in queries moves; it is in no schema, and other unknown names stay refused with the
// accepted names.
test("library_search and session_search read query as queries: [query]", async (t) => {
  const lib = library(t);
  ingestDocuments(lib);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const same = async (name: string, lenient: object, strict: object) => {
    const loose = await client.call(name, lenient);
    assert.equal(loose.isError, false, loose.text);
    assert.equal(loose.text, (await client.call(name, strict)).text, `${JSON.stringify(lenient)}`);
  };
  await same("library_search", { query: "lantern" }, { queries: ["lantern"] });
  await same("library_search", { query: "umbrella", queries: ["lantern"] }, { queries: ["lantern", "umbrella"] });
  await same(
    "library_search",
    { query: "lantern", queries: ["umbrella", "lantern"] },
    { queries: ["umbrella", "lantern"] },
  );
  // Only the term from query matches: it is the second query, after those queries gave, and the hits say so.
  const onlyQuery = { query: "lantern", queries: ["quasar"], rerank: false };
  await same("library_search", onlyQuery, { queries: ["quasar", "lantern"], rerank: false });
  const matched = answerOf(await client.call("library_search", onlyQuery)) as { hits: { matched_queries: number[] }[] };
  assert.ok(matched.hits.length > 0);
  assert.deepEqual(new Set(matched.hits.map((hit) => JSON.stringify(hit.matched_queries))), new Set(["[1]"]));
  await same(
    "library_search",
    { query: ["lantern", "umbrella"], rerank: false },
    { queries: ["lantern", "umbrella"], rerank: false },
  );
  await same("session_search", { query: "compost" }, { queries: ["compost"] });
  await same("session_search", { query: "chain", queries: ["compost"] }, { queries: ["compost", "chain"] });
  const searched = answerOf(await client.call("session_search", { query: "compost" })) as { hits: unknown[] };
  assert.ok(searched.hits.length > 0, "the session search found the entries");

  for (const tool of TOOL_DEFINITIONS) assert.equal("query" in tool.inputSchema.properties, false, tool.name);
  const refused: [string, object, RegExp][] = [
    ["library_search", { queries: ["lantern"], doc: "x" }, /^InvalidArgument: unknown argument "doc" \(accepted: /],
    ["library_read", { doc: lib.user.global, uri: "/x" }, /^InvalidArgument: unknown argument "uri" \(/],
    ["library_read", { doc: lib.user.global, query: "lantern" }, /^InvalidArgument: unknown argument "query" \(/],
    ["library_search", { query: 7 }, /^InvalidArgument: argument 'query' must be a string$/],
    [
      "library_search",
      { query: "a", queries: ["b", "c", "d", "e", "f", "g", "h", "i"] },
      /^InvalidArgument: argument 'queries' must have 1 to 8 items$/,
    ],
  ];
  for (const [name, args, pattern] of refused) {
    const outcome = await client.call(name, args);
    assert.equal(outcome.isError, true, `${name} ${JSON.stringify(args)}: ${outcome.text}`);
    assert.match(outcome.text, pattern);
  }
});

test("library_search accepts either question or queries in place of the other", async (t) => {
  const lib = library(t);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const strict = { question: "lantern", queries: ["lantern"] };
  await sameAnswer(
    client,
    "library_search",
    { question: "lantern" },
    strict,
    "queries was not given, so question was searched as the one query.",
  );
  for (const args of [{ queries: ["lantern"] }, { query: "lantern" }, { queries: "lantern" }]) {
    await sameAnswer(client, "library_search", args, strict, undefined);
  }
  const refused: [object, string][] = [
    [{}, "missing argument 'question'"],
    [{ queries: null }, "missing argument 'question'"],
    [{ question: "   " }, "missing argument 'queries'"],
    [{ question: 5 }, "missing argument 'queries'"],
    [{ question: 5, queries: ["lantern"] }, "argument 'question' must be a string"],
  ];
  for (const [args, reason] of refused) {
    const outcome = await client.call("library_search", args);
    assert.deepEqual([outcome.isError, outcome.text], [true, `InvalidArgument: ${reason}`], JSON.stringify(args));
  }
});

// library_read reads by the first given of from, chunk, page and section, ignores before and after where they have
// no unit, and says so in note; the answer is otherwise that of the call without the ignored arguments.
test("library_read uses the first given locator and names what it ignored", async (t) => {
  const lib = library(t);
  const { guide, pdf } = ingestDocuments(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const next = answerOf(await client.call("library_read", { doc: guide, section: 1, max_bytes: 10 })).next as string;
  assert.equal(typeof next, "string");
  const cases: [object, object, string][] = [
    [{ doc: pdf, chunk: 0, page: 2 }, { doc: pdf, chunk: 0 }, `Ignored page: ${LIBRARY_LOCATOR}.`],
    [{ doc: guide, chunk: 1, page: 3 }, { doc: guide, chunk: 1 }, `Ignored page: ${LIBRARY_LOCATOR}.`],
    [{ doc: pdf, page: 2, section: 0 }, { doc: pdf, page: 2 }, `Ignored section: ${LIBRARY_LOCATOR}.`],
    [
      { doc: guide, section: 2, chunk: 0, page: 1, from: next },
      { doc: guide, from: next },
      `Ignored chunk, page and section: ${LIBRARY_LOCATOR}.`,
    ],
    [
      { doc: guide, chunk: 1, section: 0, after: 1 },
      { doc: guide, chunk: 1, after: 1 },
      `Ignored section: ${LIBRARY_LOCATOR}.`,
    ],
    [{ doc: guide, from: next, after: 1 }, { doc: guide, from: next }, `Ignored after: ${LIBRARY_WINDOW}.`],
    [{ doc: guide, before: 1, after: 2 }, { doc: guide }, `Ignored before and after: ${LIBRARY_WINDOW}.`],
    [
      { doc: guide, from: next, chunk: 0, before: 2 },
      { doc: guide, from: next },
      `Ignored chunk and before: ${LIBRARY_LOCATOR}; ${LIBRARY_WINDOW}.`,
    ],
  ];
  for (const [lenient, strict, note] of cases) await sameAnswer(client, "library_read", lenient, strict, note);
  // The note comes before the text.
  const keys = Object.keys(answerOf(await client.call("library_read", { doc: guide, chunk: 0, page: 1 })));
  assert.equal(keys.indexOf("note"), keys.indexOf("text") - 1, keys.join(","));
});

// session_read reads by the first given of whole, from, at and tail, ignores before and after where they do not apply,
// and says so in note, before the note of an answer the budget cut. Beside an explicit max_bytes, whole reads forward
// within it, from from when given, and a whole that did not fit says so in one sentence instead of the cut note.
test("session_read uses the first given locator and names what it ignored", async (t) => {
  const lib = library(t);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  writeSession(
    lib,
    "garden-long",
    lib.elsewhere,
    Array.from({ length: 12 }, (_, i) => `long entry ${i} ${"compost ".repeat(120)}`),
  );
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const read = (args: object) => ({ session: "garden-one", ...args });
  const cases: [object, object, string | undefined][] = [
    [read({ at: 3, tail: 2 }), read({ at: 3 }), `Ignored tail: ${SESSION_LOCATOR}.`],
    [read({ tail: 2, at: 3, whole: false }), read({ at: 3 }), `Ignored tail: ${SESSION_LOCATOR}.`],
    [read({ from: 4, at: 1 }), read({ from: 4 }), `Ignored at: ${SESSION_LOCATOR}.`],
    [read({ from: 4, before: 2 }), read({ from: 4 }), "Ignored before: before counts entries before at."],
    [
      read({ tail: 3, before: 1, after: 1 }),
      read({ tail: 3 }),
      "Ignored before and after: before counts entries before at; after counts entries after at or from.",
    ],
    [
      read({ whole: true, at: 2, max_bytes: 8192 }),
      read({ from: 0, max_bytes: 8192 }),
      `Ignored at: ${SESSION_LOCATOR}.`,
    ],
    [
      read({ whole: true, tail: 2, at: 3, before: 1, max_bytes: 8192 }),
      read({ from: 0, max_bytes: 8192 }),
      `Ignored at, tail and before: ${SESSION_LOCATOR}; before counts entries before at.`,
    ],
    [read({ whole: true, from: 5, max_bytes: 8192 }), read({ from: 5, max_bytes: 8192 }), undefined],
    [
      read({ whole: true, from: 1, tail: 2, after: 3 }),
      read({ whole: true }),
      `Ignored from, tail and after: ${SESSION_LOCATOR}; after counts entries after at or from.`,
    ],
  ];
  for (const [lenient, strict, note] of cases) await sameAnswer(client, "session_read", lenient, strict, note);
  const cut = "The byte budget cut this answer: pass next as from to read on, or raise max_bytes.";
  await sameAnswer(
    client,
    "session_read",
    { session: "garden-long", from: 0, after: 11, before: 1, max_bytes: 4096 },
    { session: "garden-long", from: 0, after: 11, max_bytes: 4096 },
    "Ignored before: before counts entries before at.",
    `${cut} role: "dialogue" leaves out tool calls.`,
  );
  // Beside an explicit max_bytes, whole is the read from entry 0 within that budget, with next to read on and a note
  // that says the whole session did not fit and how to get the rest; a max_bytes below the minimum is raised first.
  // Kept beside the next passed as from, it reads on. whole alone still has no budget.
  const long = { session: "garden-long" };
  for (const [given, used, raised] of [
    [4096, 4096, ""],
    [1024, 4096, "max_bytes 1024 is below the minimum, so 4096 was used. "],
  ] as const) {
    const { note, ...budgeted } = answerOf(
      await client.call("session_read", { ...long, whole: true, max_bytes: given }),
    );
    const { note: cutNote, ...alone } = answerOf(
      await client.call("session_read", { ...long, from: 0, max_bytes: used }),
    );
    assert.deepEqual(budgeted, alone, String(given));
    assert.equal(cutNote, `${cut} role: "dialogue" leaves out tool calls.`);
    assert.equal(note, `${raised}${WHOLE_CUT} role: "dialogue" leaves out tool calls.`);
  }
  const budgeted = await client.call("session_read", { ...long, whole: true, max_bytes: 4096 });
  assert.ok(Buffer.byteLength(budgeted.text) <= 4096, `${Buffer.byteLength(budgeted.text)} bytes`);
  const next = answerOf(budgeted).next as number;
  const { note: onwardNote, ...onward } = answerOf(
    await client.call("session_read", { ...long, whole: true, max_bytes: 4096, from: next }),
  );
  const { note: _, ...fromNext } = answerOf(
    await client.call("session_read", { ...long, from: next, max_bytes: 4096 }),
  );
  assert.deepEqual([onward, onward.from], [fromNext, next]);
  assert.equal(onwardNote, `${WHOLE_CUT} role: "dialogue" leaves out tool calls.`);
  const roomy = answerOf(await client.call("session_read", { ...long, whole: true, max_bytes: 1 << 20 }));
  assert.deepEqual([(roomy.items as unknown[]).length, roomy.next, roomy.note], [12, undefined, undefined]);
  const whole = answerOf(await client.call("session_read", { ...long, whole: true }));
  assert.deepEqual([(whole.items as unknown[]).length, whole.next, whole.note], [12, undefined, undefined]);
});

// library_catalog counts with count_by whatever limit, after and fields say, and session_search with queries ignores
// the listing cursor after; both name what they ignored.
test("library_catalog count_by and session_search with queries name the listing arguments they ignored", async (t) => {
  const lib = library(t);
  ingestDocuments(lib);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  writeSession(lib, "garden-two", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const after = answerOf(await client.call("library_catalog", { limit: 1 })).next as string;
  assert.equal(typeof after, "string");
  for (const count_by of ["kind", "folder", "both"]) {
    await sameAnswer(
      client,
      "library_catalog",
      { count_by, limit: 1, after, fields: ["title"] },
      { count_by },
      "Ignored limit, after and fields: count_by counts every matching document.",
    );
  }
  await sameAnswer(
    client,
    "library_catalog",
    { count_by: "kind", limit: 5 },
    { count_by: "kind" },
    "Ignored limit: count_by counts every matching document.",
  );
  const cursor = answerOf(await client.call("session_search", { limit: 1 })).next as string;
  assert.equal(typeof cursor, "string");
  await sameAnswer(
    client,
    "session_search",
    { queries: ["compost"], after: cursor },
    { queries: ["compost"] },
    "Ignored after: it continues a listing without queries; raise limit for more hits.",
  );
  // A listing still pages with after.
  const page = answerOf(await client.call("session_search", { after: cursor }));
  assert.equal(page.note, undefined);
});

// A listing has no entries for role to filter: an explicit role, any of its values, is ignored and named, while the
// default role this layer applies to a search (dialogue) is never named; a search with queries uses role.
test("session_search lists sessions whatever role says and names an explicit role", async (t) => {
  const lib = library(t);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  writeSession(lib, "garden-two", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const ignoredRole = "Ignored role: a listing has no entries to filter; role filters the entries of a search.";
  const listed = answerOf(await client.call("session_search", {})) as { note?: string; sessions: unknown[] };
  assert.deepEqual([listed.note, listed.sessions.length], [undefined, 2], "the default role is not named");
  assert.equal(answerOf(await client.call("session_search", { queries: [] })).note, undefined);
  for (const role of ["tool", "user", "dialogue", "all"]) {
    await sameAnswer(client, "session_search", { role }, {}, ignoredRole);
  }
  const cursor = answerOf(await client.call("session_search", { limit: 1 })).next as string;
  await sameAnswer(client, "session_search", { after: cursor, role: "tool" }, { after: cursor }, ignoredRole);
  const searched = answerOf(await client.call("session_search", { queries: ["compost"], role: "user" }));
  assert.equal(searched.note, undefined, "a search uses role");
  assert.ok((searched.hits as { who: string }[]).every((hit) => hit.who === "user"));
});

// max_bytes below the minimum (4 for library_read, 4096 for session_read) is raised to it, and the answer says so.
test("a max_bytes below the minimum is raised to it in both read tools", async (t) => {
  const lib = library(t);
  const { guide } = ingestDocuments(lib);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  for (const max_bytes of [1, 0, -5]) {
    await sameAnswer(
      client,
      "library_read",
      { doc: guide, max_bytes },
      { doc: guide, max_bytes: 4 },
      `max_bytes ${max_bytes} is below the minimum, so 4 was used.`,
    );
  }
  await sameAnswer(
    client,
    "library_read",
    { doc: guide, chunk: 0, page: 1, max_bytes: 2 },
    { doc: guide, chunk: 0, max_bytes: 4 },
    `Ignored page: ${LIBRARY_LOCATOR}. max_bytes 2 is below the minimum, so 4 was used.`,
  );
  await sameAnswer(
    client,
    "session_read",
    { session: "garden-one", max_bytes: 1024 },
    { session: "garden-one", max_bytes: 4096 },
    "max_bytes 1024 is below the minimum, so 4096 was used.",
  );
  for (const name of ["library_read", "session_read"]) {
    const field = TOOL_DEFINITIONS.find((tool) => tool.name === name)?.inputSchema.properties as Record<string, object>;
    assert.equal("minimum" in (field.max_bytes ?? {}), false, `${name}.max_bytes has no minimum`);
  }
});

// An at or from past the last entry of a session reads its end: the answer is that of the read of the last entry (of
// role), plus a note naming the entry used, after the note on ignored arguments.
test("session_read at or from past the last entry reads the end and names the entry used", async (t) => {
  const lib = library(t);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const read = (args: object) => ({ session: "garden-one", ...args });
  const cases: [object, object, string][] = [
    [read({ at: 99 }), read({ at: 11 }), "at 99 is past the last entry, so 11 was used."],
    [read({ from: 12 }), read({ from: 11 }), "from 12 is past the last entry, so 11 was used."],
    [
      read({ from: 40, role: "user" }),
      read({ from: 10, role: "user" }),
      "from 40 is past the last entry, so 10 was used.",
    ],
    [
      read({ at: 12, tail: 1 }),
      read({ at: 11 }),
      `Ignored tail: ${SESSION_LOCATOR}. at 12 is past the last entry, so 11 was used.`,
    ],
  ];
  for (const [lenient, strict, note] of cases) await sameAnswer(client, "session_read", lenient, strict, note);
});

// Outside a registered project, scope: "project" searches what an omitted scope searches there (the hint says that no
// project is registered), and project: true keeps the sessions recorded in the server's directory or below it.
test("scope project and project true where no project is registered answer from what is visible here", async (t) => {
  const lib = library(t);
  writeSession(lib, "here-one", join(lib.elsewhere, "sub"), SHORT);
  writeSession(lib, "away-one", "/somewhere/else", SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const scoped = await client.call("library_search", { queries: ["lantern"], scope: "project" });
  assert.equal(scoped.isError, false, scoped.text);
  assert.equal(scoped.text, (await client.call("library_search", { queries: ["lantern"] })).text);
  const value = scoped.value as { project: unknown; hint: string; docs: Record<string, unknown> };
  assert.equal(value.project, null);
  assert.equal(value.hint, "No registered project matches this directory; only the user scope is searched.");
  assert.deepEqual(Object.keys(value.docs), [lib.user.global]);

  const note = `No registered project matches ${lib.elsewhere}; searched the sessions recorded in it or below it.`;
  type Listed = { note?: string; sessions: { cwd: string }[] };
  const listed = answerOf(await client.call("session_search", { project: true })) as Listed;
  assert.deepEqual(
    listed.sessions.map((s) => s.cwd),
    [join(lib.elsewhere, "sub")],
  );
  assert.equal(listed.note, note);
  type Found = { note?: string; sessions: { cwd: string }[]; hits: unknown[] };
  const found = answerOf(await client.call("session_search", { project: true, queries: ["compost"] })) as Found;
  assert.ok(found.hits.length > 0 && found.sessions.every((s) => s.cwd === join(lib.elsewhere, "sub")));
  assert.equal(found.note, note);
  const all = answerOf(await client.call("session_search", {})) as Listed;
  assert.equal(all.sessions.length, 2, "without project: true every session is listed");
  await client.end();

  // Inside a registered project the project's own paths apply, with no such note.
  const inside = startServer(t, lib.host(lib.alpha.dir));
  await inside.initialize();
  const own = answerOf(await inside.call("session_search", { project: true })) as Listed;
  assert.deepEqual([own.sessions, own.note], [[], undefined]);
});

// The refusals that remain say what to pass instead or what to do next; an empty catalog of a folder says so.
test("a refusal that remains says what to pass instead or what to do next", async (t) => {
  const lib = library(t);
  const { guide, pdf } = ingestDocuments(lib);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const first = answerOf(await client.call("library_read", { doc: guide, max_bytes: 10 }));
  const next = first.next as string;
  withStore(lib.home, (store) => {
    store.ingestFile(
      { path: fileAt(join(lib.homeDir, "guide.md"), "# Guide\n\nRewritten.\n"), scope: "user", tier: "open" },
      { homeDir: lib.homeDir },
    );
  });
  const current = answerOf(await client.call("library_read", { doc: guide })).version as string;
  assert.notEqual(current, first.version);
  // A document without a version (a doc.put alone) stays visible, with nothing of it to read.
  const emptied = withStore(lib.home, (store) => {
    const doc = newDocId("open");
    store.append({
      scope: "user",
      tier: "open",
      stream: "library",
      kind: "doc.put",
      subject: doc,
      actor: "human",
      entry: "test",
      payload: { docKind: "note", title: "Drafts" },
    });
    return doc;
  });
  const refused: [string, object, string | RegExp][] = [
    [
      "library_read",
      { doc: pdf, page: 9 },
      `InvalidArgument: page 9 is out of range: document ${pdf} has 2 pages; pass a page from 1 to 2`,
    ],
    [
      "library_read",
      { doc: guide, page: 1 },
      `InvalidArgument: document ${guide} has no pages: it was not converted from a PDF; read it by chunk or section instead`,
    ],
    [
      "library_read",
      { doc: guide, version: first.version, chunk: 9 },
      "InvalidArgument: chunk 9 is out of range: the document has 3 chunks; pass a chunk from 0 to 2",
    ],
    [
      "library_read",
      { doc: guide, version: first.version, section: 9 },
      `InvalidArgument: section 9 is out of range: document ${guide} has 3 sections; pass a section from 0 to 2 (an outline read lists them)`,
    ],
    [
      "library_read",
      { doc: guide, section: 1 },
      `InvalidArgument: section 1 is out of range: document ${guide} has 1 section; pass section 0 (an outline read lists them)`,
    ],
    [
      "library_read",
      { doc: "guide.md" },
      "InvalidArgument: document id has the wrong format; pass one exactly as search or catalog returned it",
    ],
    [
      "library_read",
      { doc: lib.alpha.docs.guide },
      /^NoSuchDocument: no document \S+ in user at personal; search or catalog lists the documents readable from this directory$/,
    ],
    [
      "library_read",
      { doc: emptied },
      `NoSuchDocument: document ${emptied} has no current version: nothing of it can be read; ingest its file again, or search for another document`,
    ],
    [
      "library_read",
      { doc: guide, from: next, version: current },
      `InvalidArgument: from was returned for version ${(first.version as string).slice(0, 12)}…, not for version ${current.slice(0, 12)}…; leave out version to read on, or from to read that version`,
    ],
    [
      "session_read",
      { session: "nope" },
      'NoSuchSession: no session "nope" in the session index; pass a session id from a session search',
    ],
    [
      "session_search",
      { parent: "nope" },
      'NoSuchSession: no primary session "nope" in the session index; pass a main session\'s id from a session search',
    ],
    [
      "session_search",
      { since: "2026-05-01", until: "2026-03-01" },
      "InvalidArgument: since must be earlier than until; pass the earlier time as since",
    ],
  ];
  for (const [name, args, expected] of refused) {
    const outcome = await client.call(name, args);
    assert.equal(outcome.isError, true, `${name} ${JSON.stringify(args)}: ${outcome.text}`);
    if (typeof expected === "string") assert.equal(outcome.text, expected);
    else assert.match(outcome.text, expected);
  }

  // A folder that holds nothing says so, in a listing and in a count.
  const folderNote =
    'Nothing matched under folder nowhere; count_by: "folder" without folder lists the folders that hold documents.';
  for (const args of [{ folder: "nowhere" }, { folder: "nowhere", count_by: "folder" }]) {
    assert.equal(answerOf(await client.call("library_catalog", args)).note, folderNote, JSON.stringify(args));
  }
  assert.equal(answerOf(await client.call("library_catalog", { folder: "notes" })).note, undefined);
  // A long folder is quoted cut to 60 bytes at a character boundary, ending in `…`, in a listing and in a search.
  const long = `a/${"长".repeat(40)}`;
  const quoted = `a/${"长".repeat(18)}…`;
  const listed = answerOf(await client.call("library_catalog", { folder: long })).note;
  assert.equal(listed, folderNote.replace("nowhere", quoted));
  const searched = String(
    answerOf(await client.call("library_search", { queries: ["lantern"], folder: long, rerank: false })).note,
  );
  assert.ok(searched.includes(`(folder ${quoted})`) && !searched.includes(long), searched);

  // Maintenance asks the caller to try again.
  const request = fileAt(
    join(lib.home, "maintenance", `${"ab".repeat(16)}.req`),
    JSON.stringify({ pid: process.pid, createdMs: Date.now() }),
  );
  const blocked = await client.call("library_catalog", {});
  assert.equal(blocked.text, "MaintenanceInProgress: maintenance is in progress or waiting; try again later");
  rmSync(request);
  assert.equal((await client.call("library_catalog", {})).isError, false, "calls recover when maintenance ends");
});

/** A read's locator fields, as library_read answers them. */
type Span = { start: number; end: number; bytes: number };

// start and end, the byte offsets a hit shows (its own or its context's), are in no schema; alone they are read as
// whole chunks, as a chunk read with after reaching the last of them, and the note names those chunks, also where the
// range lies in a blank stretch between chunks or is empty at the end of the text. They come last among the locators,
// and before and after have no unit beside them. Offsets outside the text are refused.
test("library_read reads a hit's start and end as whole chunks", async (t) => {
  const lib = library(t);
  const { guide, pdf } = ingestDocuments(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const span = async (args: object) => answerOf(await client.call("library_read", args)) as Span;
  const [c0, c1, c2] = [
    await span({ doc: guide, chunk: 0 }),
    await span({ doc: guide, chunk: 1 }),
    await span({ doc: guide, chunk: 2 }),
  ];
  assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined);
  const bytes = c0.bytes;
  const next = answerOf(await client.call("library_read", { doc: guide, section: 1, max_bytes: 10 })).next as string;
  const found = answerOf(await client.call("library_search", { queries: ["lantern"], rerank: false })) as {
    hits: { doc: string; context?: { start: number; end: number; chunks: [number, number] } }[];
  };
  const widened = found.hits.find((hit) => hit.doc === guide && hit.context?.chunks !== undefined)?.context;
  assert.ok(widened !== undefined, JSON.stringify(found.hits));
  const [first, last] = widened.chunks;
  // A run of spaces too long to join the chunk before it is a chunk of its own, which the chunker drops: bytes in it
  // lie in no chunk.
  const gap = withStore(
    lib.home,
    (store) =>
      store.ingestFile(
        {
          path: fileAt(join(lib.homeDir, "gap.md"), `# Gap\n\n${"a ".repeat(950)}\n\n${" ".repeat(2000)}\n\nAfter.\n`),
          scope: "user",
          tier: "open",
        },
        { homeDir: lib.homeDir },
      ).docId,
  );
  const [g0, g1] = [await span({ doc: gap, chunk: 0 }), await span({ doc: gap, chunk: 1 })];
  assert.ok(g0 !== undefined && g1 !== undefined && g0.end < g1.start, `a blank stretch: ${g0?.end}, ${g1?.start}`);
  const cases: [object, object, string][] = [
    // A range in the blank stretch between two chunks is the chunk after it, and an empty one at the end of the text
    // the last chunk: neither holds those bytes, and the note does not say it does.
    [{ doc: gap, start: g0.end, end: g1.start }, { doc: gap, chunk: 1 }, "start and end were read as whole chunk 1."],
    [{ doc: guide, start: bytes, end: bytes }, { doc: guide, chunk: 2 }, "start and end were read as whole chunk 2."],
    [
      { doc: guide, start: c1.start, end: c1.end },
      { doc: guide, chunk: 1 },
      "start and end were read as whole chunk 1.",
    ],
    [
      { doc: guide, start: c0.start + 1, end: c1.start + 1 },
      { doc: guide, chunk: 0, after: 1 },
      "start and end were read as whole chunks 0 to 1.",
    ],
    [
      { doc: guide, start: widened.start, end: widened.end },
      { doc: guide, chunk: first, after: last - first },
      `start and end were read as whole ${first === last ? `chunk ${first}` : `chunks ${first} to ${last}`}.`,
    ],
    [{ doc: guide, start: c1.start }, { doc: guide, chunk: 1, after: 1 }, "start was read as whole chunks 1 to 2."],
    [{ doc: guide, end: c1.end }, { doc: guide, chunk: 0, after: 1 }, "end was read as whole chunks 0 to 1."],
    [
      { doc: guide, start: c2.start, end: c2.start },
      { doc: guide, chunk: 2 },
      "start and end were read as whole chunk 2.",
    ],
    [
      { doc: guide, start: c1.start, end: c1.end, before: 1, after: 1 },
      { doc: guide, chunk: 1 },
      `Ignored before and after: ${LIBRARY_WINDOW}. start and end were read as whole chunk 1.`,
    ],
    [
      { doc: guide, chunk: 2, start: c0.start, end: c0.end },
      { doc: guide, chunk: 2 },
      `Ignored start and end: ${LIBRARY_OFFSETS}.`,
    ],
    [{ doc: pdf, page: 2, start: 0 }, { doc: pdf, page: 2 }, `Ignored start: ${LIBRARY_OFFSETS}.`],
    [
      { doc: guide, from: next, end: 1, section: 0 },
      { doc: guide, from: next },
      `Ignored section and end: ${LIBRARY_LOCATOR}; ${LIBRARY_OFFSETS}.`,
    ],
  ];
  for (const [lenient, strict, note] of cases) await sameAnswer(client, "library_read", lenient, strict, note);
  // An offset beside another locator is not looked at, so it may lie outside the text.
  await sameAnswer(
    client,
    "library_read",
    { doc: guide, chunk: 0, end: bytes + 5 },
    { doc: guide, chunk: 0 },
    `Ignored end: ${LIBRARY_OFFSETS}.`,
  );

  assert.equal("start" in TOOL_DEFINITIONS[1].inputSchema.properties, false);
  assert.equal("end" in TOOL_DEFINITIONS[1].inputSchema.properties, false);
  const range = `document ${guide} has ${bytes} bytes; pass start and end from 0 to ${bytes}, start not after end, or read by chunk instead`;
  const refused: [object, string][] = [
    [
      { doc: guide, start: 0, end: bytes + 1 },
      `InvalidArgument: start 0 and end ${bytes + 1} are out of range: ${range}`,
    ],
    [{ doc: guide, start: 20, end: 10 }, `InvalidArgument: start 20 and end 10 are out of range: ${range}`],
    [{ doc: guide, start: -1 }, `InvalidArgument: start -1 is out of range: ${range}`],
    [{ doc: guide, end: bytes + 1 }, `InvalidArgument: end ${bytes + 1} is out of range: ${range}`],
    [{ doc: guide, start: "0" }, "InvalidArgument: argument 'start' must be an integer"],
    [{ doc: guide, chunk: 0, end: 1.5 }, "InvalidArgument: argument 'end' must be an integer"],
  ];
  for (const [args, expected] of refused) {
    const outcome = await client.call("library_read", args);
    assert.equal(outcome.text, expected, JSON.stringify(args));
    assert.equal(outcome.isError, true);
  }
});

// A document whose text is blank has no chunks: a read by start and end, or by chunk, is refused naming what the caller
// passed, and the read without it that the refusal advises answers.
test("library_read by start and end of a blank document says to read it without them", async (t) => {
  const lib = library(t);
  const blank = withStore(
    lib.home,
    (store) =>
      store.ingestFile(
        { path: fileAt(join(lib.homeDir, "blank.md"), "\n  \n\n"), scope: "user", tier: "open" },
        { homeDir: lib.homeDir },
      ).docId,
  );
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const none = "InvalidArgument: the document has no chunks: its text is empty or blank; read it without";
  const refused: [object, string][] = [
    [{ doc: blank, start: 0, end: 2 }, `${none} start and end`],
    [{ doc: blank, start: 1 }, `${none} start`],
    [{ doc: blank, end: 0 }, `${none} end`],
    [{ doc: blank, chunk: 0 }, `${none} chunk`],
  ];
  for (const [args, expected] of refused) {
    const outcome = await client.call("library_read", args);
    assert.equal(outcome.text, expected, JSON.stringify(args));
    assert.equal(outcome.isError, true);
  }
  assert.equal(answerOf(await client.call("library_read", { doc: blank })).text, "\n  \n\n");
});

// max_results is read as limit by the three tools that have limit, without a note; beside limit, limit wins and
// max_results is named. It is in no schema, and a tool without limit still refuses it.
test("max_results is taken as limit where a tool has limit", async (t) => {
  const lib = library(t);
  ingestDocuments(lib);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  writeSession(lib, "garden-two", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const same = async (name: string, lenient: object, strict: object) => {
    const loose = await client.call(name, lenient);
    assert.equal(loose.isError, false, loose.text);
    assert.equal(loose.text, (await client.call(name, strict)).text, `${name} ${JSON.stringify(lenient)}`);
  };
  const search = { queries: ["lantern"], rerank: false };
  await same("library_search", { ...search, max_results: 1 }, { ...search, limit: 1 });
  await same(
    "library_search",
    { ...search, group: "document", max_results: 1 },
    { ...search, group: "document", limit: 1 },
  );
  await same("library_catalog", { max_results: 1 }, { limit: 1 });
  await same("session_search", { max_results: 1 }, { limit: 1 });
  await same("session_search", { queries: ["compost"], max_results: 1 }, { queries: ["compost"], limit: 1 });
  const ignored = "Ignored max_results: limit was given too.";
  await sameAnswer(client, "library_search", { ...search, max_results: 1, limit: 2 }, { ...search, limit: 2 }, ignored);
  await sameAnswer(client, "library_catalog", { max_results: 1, limit: 2 }, { limit: 2 }, ignored);
  await sameAnswer(client, "session_search", { max_results: 2, limit: 1 }, { limit: 1 }, ignored);
  await sameAnswer(
    client,
    "library_catalog",
    { count_by: "kind", max_results: 1 },
    { count_by: "kind" },
    "Ignored max_results: count_by counts every matching document.",
  );
  for (const tool of TOOL_DEFINITIONS) assert.equal("max_results" in tool.inputSchema.properties, false, tool.name);
  const refused: [string, object, RegExp][] = [
    ["library_search", { ...search, max_results: "3" }, /^InvalidArgument: argument 'max_results' must be an integer$/],
    ["library_read", { doc: lib.user.global, max_results: 1 }, /^InvalidArgument: unknown argument "max_results" \(/],
    ["session_read", { session: "garden-one", max_results: 1 }, /^InvalidArgument: unknown argument "max_results" \(/],
  ];
  for (const [name, args, pattern] of refused) {
    const outcome = await client.call(name, args);
    assert.equal(outcome.isError, true, `${name} ${JSON.stringify(args)}: ${outcome.text}`);
    assert.match(outcome.text, pattern);
  }
});

// A session has no outline: outline: true on session_read is ignored and named, before the note of a cut answer;
// outline: false asks for nothing and has no note. outline is in no session_read schema.
test("session_read ignores outline and names it", async (t) => {
  const lib = library(t);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  writeSession(
    lib,
    "garden-long",
    lib.elsewhere,
    Array.from({ length: 12 }, (_, i) => `long entry ${i} ${"compost ".repeat(120)}`),
  );
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const note = "Ignored outline: a session has no outline.";
  await sameAnswer(client, "session_read", { session: "garden-one", outline: true }, { session: "garden-one" }, note);
  await sameAnswer(
    client,
    "session_read",
    { session: "garden-one", at: 3, tail: 2, outline: true },
    { session: "garden-one", at: 3 },
    `Ignored tail and outline: a read uses the first given of whole, from, at and tail; a session has no outline.`,
  );
  await sameAnswer(
    client,
    "session_read",
    { session: "garden-long", from: 0, after: 11, max_bytes: 4096, outline: true },
    { session: "garden-long", from: 0, after: 11, max_bytes: 4096 },
    note,
    'The byte budget cut this answer: pass next as from to read on, or raise max_bytes. role: "dialogue" leaves out tool calls.',
  );
  const plain = await client.call("session_read", { session: "garden-one" });
  assert.equal((await client.call("session_read", { session: "garden-one", outline: false })).text, plain.text);
  const refused = await client.call("session_read", { session: "garden-one", outline: "yes" });
  assert.equal(refused.text, "InvalidArgument: argument 'outline' must be true or false");
  assert.equal("outline" in TOOL_DEFINITIONS[4].inputSchema.properties, false);
});

// queries given as one string is that one query, in both search tools, as query is; nothing is ignored, so no note.
test("queries given as one string is one query", async (t) => {
  const lib = library(t);
  ingestDocuments(lib);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const same = async (name: string, lenient: object, strict: object) => {
    const loose = await client.call(name, lenient);
    assert.equal(loose.isError, false, loose.text);
    assert.equal(loose.text, (await client.call(name, strict)).text, `${name} ${JSON.stringify(lenient)}`);
  };
  await same("library_search", { queries: "lantern" }, { queries: ["lantern"] });
  await same("library_search", { queries: "lantern", query: "umbrella" }, { queries: ["lantern", "umbrella"] });
  await same("session_search", { queries: "compost" }, { queries: ["compost"] });
  const searched = answerOf(await client.call("session_search", { queries: "compost" })) as {
    hits: unknown[];
    note?: string;
  };
  assert.deepEqual([searched.hits.length > 0, searched.note], [true, undefined]);
  // Each search's line on the other store is looked up for that one query too.
  type Line = { first?: unknown[]; note?: string };
  const passages = answerOf(await client.call("library_search", { queries: "compost" })) as { session_search: Line };
  assert.ok((passages.session_search.first ?? []).length > 0, JSON.stringify(passages.session_search));
  const sessions = answerOf(await client.call("session_search", { queries: "lantern" })) as { library_search: Line };
  assert.ok((sessions.library_search.first ?? []).length > 0, JSON.stringify(sessions.library_search));
  const refused = await client.call("library_search", { queries: 7 });
  assert.equal(refused.text, "InvalidArgument: argument 'queries' must be an array of strings");
});

// A limit outside its bounds is moved to the bound, and the answer says which value was used: below 1 in the three
// tools with limit, above 50 in library_search. The schemas keep their bounds; a limit count_by ignores is only named.
test("a limit outside its bounds is moved to the bound and named", async (t) => {
  const lib = library(t);
  ingestDocuments(lib);
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  writeSession(lib, "garden-two", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const search = { queries: ["lantern"], rerank: false };
  for (const limit of [0, -3]) {
    const note = `limit ${limit} is below the minimum, so 1 was used.`;
    await sameAnswer(client, "library_search", { ...search, limit }, { ...search, limit: 1 }, note);
    await sameAnswer(client, "library_catalog", { limit }, { limit: 1 }, note);
    await sameAnswer(client, "session_search", { limit }, { limit: 1 }, note);
    await sameAnswer(
      client,
      "session_search",
      { queries: ["compost"], limit },
      { queries: ["compost"], limit: 1 },
      note,
    );
  }
  await sameAnswer(
    client,
    "library_search",
    { ...search, limit: 80 },
    { ...search, limit: 50 },
    "limit 80 is above the maximum, so 50 was used.",
  );
  await sameAnswer(
    client,
    "library_search",
    { ...search, group: "document", limit: 51 },
    { ...search, group: "document", limit: 50 },
    "limit 51 is above the maximum, so 50 was used.",
  );
  await sameAnswer(
    client,
    "library_search",
    { ...search, max_results: 0 },
    { ...search, limit: 1 },
    "max_results 0 is below the minimum, so 1 was used.",
  );
  await sameAnswer(
    client,
    "library_catalog",
    { count_by: "kind", limit: 0 },
    { count_by: "kind" },
    "Ignored limit: count_by counts every matching document.",
  );
  // Before an existing note: a search with no hit says what it searched.
  const empty = { queries: ["quasar"], rerank: false };
  const miss = answerOf(await client.call("library_search", { ...empty, limit: 1 })).note as string;
  await sameAnswer(
    client,
    "library_search",
    { ...empty, limit: 0 },
    { ...empty, limit: 1 },
    "limit 0 is below the minimum, so 1 was used.",
    miss,
  );
  const bounds = (name: string) =>
    ((TOOL_DEFINITIONS.find((tool) => tool.name === name)?.inputSchema.properties ?? {}) as Record<string, object>)
      .limit;
  assert.deepEqual(bounds("library_search"), {
    type: "integer",
    minimum: 1,
    maximum: 50,
    description: "Max hits; default 8 passages or 20 documents.",
  });
  assert.equal((bounds("library_catalog") as { minimum: number }).minimum, 1);
  assert.equal((bounds("session_search") as { minimum: number }).minimum, 1);
  const refused = await client.call("library_search", { ...search, limit: 2.5 });
  assert.equal(refused.text, "InvalidArgument: argument 'limit' must be an integer");
});

// A parent's children are subagent sessions, so subagents: false beside parent is ignored and named; a listing is
// already by session, so group beside no queries is ignored and named. Neither is dropped silently any longer.
test("session_search names subagents beside parent and group on a listing as ignored", async (t) => {
  const lib = library(t);
  cpSync(join(fixtures, "sessions", "claude"), join(lib.homeDir, ".claude"), { recursive: true });
  writeSession(lib, "garden-one", lib.elsewhere, SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  type Listed = { sessions: { subagent?: true; parent?: string }[] };
  const all = answerOf(await client.call("session_search", { subagents: true })) as Listed;
  const parent = all.sessions.find((s) => s.subagent)?.parent;
  assert.equal(typeof parent, "string");
  const children = answerOf(await client.call("session_search", { parent })) as Listed;
  assert.equal(children.sessions.length, 1);
  const subagents = "Ignored subagents: a parent's children are subagent sessions.";
  await sameAnswer(client, "session_search", { parent, subagents: false }, { parent }, subagents);
  await sameAnswer(
    client,
    "session_search",
    { parent, subagents: false, queries: ["spoke"] },
    { parent, queries: ["spoke"] },
    subagents,
  );
  assert.equal(
    (await client.call("session_search", { parent, subagents: true })).text,
    (await client.call("session_search", { parent })).text,
  );
  const group = "Ignored group: a listing already lists sessions; group groups the hits of a search.";
  await sameAnswer(client, "session_search", { group: "session" }, {}, group);
  await sameAnswer(client, "session_search", { group: "session", queries: [] }, {}, group);
  await sameAnswer(
    client,
    "session_search",
    { group: "session", role: "user" },
    {},
    "Ignored role and group: a listing has no entries to filter; role filters the entries of a search; a listing already lists sessions; group groups the hits of a search.",
  );
  const grouped = answerOf(await client.call("session_search", { group: "session", queries: ["compost"] }));
  assert.deepEqual([Array.isArray(grouped.groups), grouped.note], [true, undefined]);
});

// Without doc, a file's path (file_path, path or source, in no schema) opens the visible document whose source it is:
// the source as answers show it, with a leading ~/, or absolute. The note names the document read; beside doc the path
// is ignored and named. No such document, or several, is refused saying to pass doc.
test("library_read opens the document a file_path names when doc is absent", async (t) => {
  const lib = library(t);
  const { guide } = ingestDocuments(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const listed = answerOf(await client.call("library_catalog", {})) as { documents: { doc: string; source: string }[] };
  const source = listed.documents.find((entry) => entry.doc === guide)?.source;
  assert.equal(source, "guide.md");
  const taken = (name: string, doc: string, shown: string) =>
    `${name} was taken as doc ${doc}, the document whose source is ${JSON.stringify(shown)}.`;
  const pathRule = "a read opens doc, or else the first given of file_path, path and source";
  const cases: [object, object, string][] = [
    [{ file_path: source }, { doc: guide }, taken("file_path", guide, source)],
    [{ file_path: `~/${source}` }, { doc: guide }, taken("file_path", guide, source)],
    [{ file_path: join(lib.homeDir, source) }, { doc: guide }, taken("file_path", guide, source)],
    [{ path: source, chunk: 1 }, { doc: guide, chunk: 1 }, taken("path", guide, source)],
    [{ source: "notes/global.md" }, { doc: lib.user.global }, taken("source", lib.user.global, "notes/global.md")],
    [{ doc: guide, file_path: "notes/global.md" }, { doc: guide }, `Ignored file_path: ${pathRule}.`],
    [
      { file_path: source, source: "notes/global.md" },
      { doc: guide },
      `Ignored source: ${pathRule}. ${taken("file_path", guide, source)}`,
    ],
  ];
  for (const [lenient, strict, note] of cases) await sameAnswer(client, "library_read", lenient, strict, note);
  for (const name of ["file_path", "path", "source"]) {
    assert.equal(name in TOOL_DEFINITIONS[1].inputSchema.properties, false, name);
  }
  await client.end();

  // Inside a project, a path relative to the project's directory or absolute in it opens the project's document, and a
  // source two visible documents share is refused.
  const shared = withStore(
    lib.home,
    (store) =>
      store.ingestFile(
        {
          path: fileAt(join(lib.homeDir, "docs", "guide.md"), "# Home guide\n\nA lantern at home.\n"),
          scope: "user",
          tier: "open",
        },
        { homeDir: lib.homeDir },
      ).docId,
  );
  const inside = startServer(t, lib.host(lib.alpha.dir));
  await inside.initialize();
  const notes = lib.alpha.docs.notes;
  await sameAnswer(
    inside,
    "library_read",
    { file_path: "docs/notes.md" },
    { doc: notes },
    taken("file_path", notes, "docs/notes.md"),
  );
  await sameAnswer(
    inside,
    "library_read",
    { file_path: join(lib.alpha.dir, "docs", "notes.md") },
    { doc: notes },
    taken("file_path", notes, "docs/notes.md"),
  );
  const refused: [object, string][] = [
    [
      { file_path: "docs/guide.md" },
      `InvalidArgument: 2 documents have the source "docs/guide.md": ${lib.alpha.docs.guide} and ${shared}; pass one of them as doc`,
    ],
    [
      { file_path: "nothing/here.md" },
      'NoSuchDocument: no document readable from this directory has the source "nothing/here.md" on this machine; pass doc as library_search or library_catalog returns it',
    ],
    [{ file_path: 7 }, "InvalidArgument: argument 'file_path' must be a string"],
    [{}, "InvalidArgument: missing argument 'doc'"],
  ];
  for (const [args, expected] of refused) {
    const outcome = await inside.call("library_read", args);
    assert.equal(outcome.text, expected, JSON.stringify(args));
    assert.equal(outcome.isError, true);
  }
});

// null for an argument says that it is not given: in every tool, an optional argument (a name read in place of a
// schema's one included) given as null answers exactly as the call without it, with no note, and a required one given
// as null is refused as missing. null inside an array is still a wrong value.
test("an argument given as null answers as the call without it", async (t) => {
  const lib = library(t);
  const { guide } = ingestDocuments(lib);
  writeSession(lib, "aa000000-0000-4000-8000-0000000000n1", "/work/garden", SHORT);
  syncSessions(lib);
  const client = startServer(t, lib.host(lib.elsewhere));
  await client.initialize();
  const listed = answerOf(await client.call("session_search", {})) as { sessions: { session: string }[] };
  const session = listed.sessions[0]?.session ?? "";
  const cases: [string, object, object][] = [
    [
      "library_search",
      { queries: ["lantern"], folder: null, kind: null, query: null, max_results: null },
      { queries: ["lantern"] },
    ],
    ["library_search", { query: "lantern", queries: null }, { queries: ["lantern"] }],
    ["library_read", { doc: guide, chunk: 0, page: null, file_path: null, version: null }, { doc: guide, chunk: 0 }],
    ["library_read", { doc: null, path: "guide.md", chunk: 0 }, { path: "guide.md", chunk: 0 }],
    ["library_catalog", { kind: null, after: null, count_by: null, fields: null }, {}],
    [
      "session_search",
      { queries: ["compost"], role: null, subagents: null, after: null, limit: null },
      { queries: ["compost"] },
    ],
    ["session_search", { after: null, harness: null }, {}],
    ["session_read", { session, tail: null, at: null, outline: null }, { session }],
  ];
  for (const [name, lenient, strict] of cases) {
    const loose = await client.call(name, lenient);
    const exact = await client.call(name, strict);
    assert.equal(exact.isError, false, exact.text);
    assert.equal(loose.text, exact.text, `${name} ${JSON.stringify(lenient)} answers as ${JSON.stringify(strict)}`);
  }
  const refused: [string, object, string][] = [
    ["library_read", { doc: null }, "InvalidArgument: missing argument 'doc'"],
    ["session_read", { session: null }, "InvalidArgument: missing argument 'session'"],
    ["library_search", { queries: null }, "InvalidArgument: missing argument 'question'"],
  ];
  for (const [name, args, expected] of refused) {
    const outcome = await client.call(name, args);
    assert.deepEqual([outcome.isError, outcome.text], [true, expected], `${name} ${JSON.stringify(args)}`);
  }
  const inArray = await client.call("library_search", { queries: [null] });
  assert.equal(inArray.isError, true, "null inside an array is a wrong value, not a missing one");
  assert.match(inArray.text, /^InvalidArgument: argument 'queries'/u);
});

test("an unknown tool's refusal names the tools that exist, library_extract only when extraction is configured", (t) => {
  const home = join(tempDir(t), "absent");
  const refusal = (env: Record<string, string>): string => {
    try {
      callTool({ name: "search" }, { home, cwd: home, host: fakeHost({ homeDir: home, env }) });
    } catch (error) {
      assert.ok(error instanceof UnknownToolError);
      return error.message;
    }
    assert.fail("an unknown tool is refused");
  };
  const core = TOOL_DEFINITIONS.map((tool) => tool.name).join(", ");
  assert.equal(refusal({}), `unknown tool "search"; the tools are ${core}`);
  assert.equal(
    refusal({ [EXTRACT_ENV.url]: "http://127.0.0.1:8093/v1/systemone" }),
    `unknown tool "search"; the tools are ${core}, library_extract`,
  );
  assert.equal(
    refusal({ [EXTRACT_ENV.enabled]: "off", [EXTRACT_ENV.url]: "http://127.0.0.1:8093/v1/systemone" }),
    `unknown tool "search"; the tools are ${core}`,
  );
});
