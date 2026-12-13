import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { initStore, type Store, sessionRoots } from "../../packages/core/src/index.ts";
import { namedPaths } from "../../packages/mcp/src/tools/document-sessions.ts";
import { dirAt, fileAt, makeRepo, tempRoot } from "../cli/cli-helpers.ts";
import { writeRequest } from "../core/store-helpers.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import { type Step, writeClaude, writeCodex, writePi } from "../helpers/session-writers.ts";
import { startServer, withStore } from "./mcp-helpers.ts";

const SPEC = "docs/plans/retention.md";
const NOTE = "notes/Field Notes/鹭 survey.md";

/** The ISO time of 2026-03-<day> 09:<minute> UTC, and the same to the second as the lines give it. */
const at = (day: number, minute = 0) => new Date(Date.UTC(2026, 2, day, 9, minute)).toISOString();
const second = (day: number, minute = 0) => at(day, minute).replace(/\.\d{3}Z$/u, "Z");

/** The call each named_in line names, for these queries. */
const call = (query: string, project?: true) => ({
  queries: [query],
  role: "all",
  subagents: true,
  group: "session",
  ...(project ? { project } : {}),
});

type World = {
  home: string;
  homeDir: string;
  harbor: string;
  worktree: string;
  beta: string;
  other: string;
  docs: Record<"spec" | "readme" | "heron" | "quiet" | "secret" | "betaGuide" | "betaSpec", string>;
  host(cwd: string): ReturnType<typeof fakeHost>;
};

/**
 * A made-up home: the project harbor (registered, with an origin remote) and a worktree of it outside its registered
 * path; the project beta, which holds the spec's relative path too; an unregistered repository other with the same
 * relative paths; user notes, one under a folder with a space and a CJK character in the file name, one sensitive.
 * Sessions, synced unless sync is false:
 * - Claude Code in harbor: a Read of the spec by absolute path and `cat README.md`; its subagent edits the spec;
 * - Claude Code in the worktree: an Edit of the worktree's spec and an assistant mention of README.md;
 * - Claude Code in other: a Read of other's README.md and a sed of the same relative spec path (a false match);
 * - Claude Code in the home directory: the note in backquotes, a Read of beta's guide and of the sensitive note;
 * - Codex in harbor: apply_patch of the spec; pi in harbor: read README.md;
 * - Claude Code in beta: a Read of beta's spec, the latest session to name that relative path;
 * - Claude Code in harbor, extra only: one Bash call naming README.md and 69 other files, then a Read of the spec.
 */
function world(t: TestContext, options: { sync?: boolean; extra?: boolean } = {}): World {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "mcp-test" });
  const harbor = makeRepo(dirAt(root, "work", "harbor"), "https://example.invalid/me/harbor.git");
  const gitDir = dirAt(harbor, ".git", "worktrees", "fix");
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  const worktree = dirAt(root, "work", "harbor-wt", "fix");
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  // As git writes it: the worktree's metadata names the worktree's .git file.
  writeFileSync(join(gitDir, "gitdir"), `${join(worktree, ".git")}\n`);
  const beta = makeRepo(dirAt(root, "work", "beta"), "https://example.invalid/me/beta.git");
  const other = makeRepo(dirAt(root, "work", "other"));
  const docs = withStore(home, (store) => {
    const scopeOf = (dir: string, name: string) =>
      `project:${store.addProject({ root: dir, name, actor: "human", entry: "test" }).projectId}`;
    const harborScope = scopeOf(harbor, "harbor");
    const betaScope = scopeOf(beta, "beta");
    const put = (scope: string, dir: string, rel: string, text: string, tier: "open" | "sensitive" = "open") =>
      store.ingestFile(
        { path: fileAt(join(dir, rel), text), scope, tier, docKind: "note", actor: "human", entry: "test" },
        { homeDir },
      ).docId;
    const ids = {
      spec: put(harborScope, harbor, SPEC, "# Retention\n\nKeep uploader logs for thirty days.\n"),
      readme: put(harborScope, harbor, "README.md", "# Harbor\n\nThe harbor readme.\n"),
      betaGuide: put(betaScope, beta, "docs/guide.md", "# Beta guide\n\nThe beta guide.\n"),
      betaSpec: put(betaScope, beta, SPEC, "# Beta retention\n\nBeta keeps its logs for a week.\n"),
      heron: put("user", homeDir, NOTE, "# Heron survey\n\nThe heron nests by the weir.\n"),
      quiet: put("user", homeDir, "notes/quiet.md", "# Quiet\n\nNo session names this note.\n"),
      secret: put("user", homeDir, "notes/secret.md", "# Secret\n\nA sensitive note.\n", "sensitive"),
    };
    store.syncIndex();
    return ids;
  });
  const roots = sessionRoots({}, homeDir);
  const read = (time: string, path: string): Step => ({ time, tool: "Read", input: { file_path: path } });
  const bash = (time: string, command: string): Step => ({ time, tool: "Bash", input: { command } });
  const main = "1a000000-0000-4000-8000-000000000001";
  writeClaude(roots, {
    id: main,
    cwd: harbor,
    steps: [
      { time: at(1), say: "user", text: "Tighten the retention rule" },
      read(at(1, 1), join(harbor, SPEC)),
      bash(at(1, 2), "cat README.md"),
    ],
  });
  writeClaude(
    roots,
    {
      id: "1a000000-0000-4000-8000-0000000000a1",
      cwd: harbor,
      steps: [
        { time: at(2), tool: "Edit", input: { file_path: join(harbor, SPEC), old_string: "a", new_string: "b" } },
      ],
    },
    { id: main, agent: "a1b2c3" },
  );
  writeClaude(roots, {
    id: "1a000000-0000-4000-8000-000000000002",
    cwd: worktree,
    steps: [
      { time: at(3), tool: "Edit", input: { file_path: join(worktree, SPEC), old_string: "a", new_string: "b" } },
      { time: at(3, 1), say: "assistant", text: "Updated README.md too." },
    ],
  });
  writeClaude(roots, {
    id: "1a000000-0000-4000-8000-000000000003",
    cwd: other,
    steps: [read(at(4), join(other, "README.md")), bash(at(4, 1), `sed -n 1,5p ${SPEC}`)],
  });
  writeClaude(roots, {
    id: "1a000000-0000-4000-8000-000000000004",
    cwd: homeDir,
    steps: [
      { time: at(5), say: "user", text: `Look at \`~/${NOTE}\` please` },
      read(at(5, 1), join(beta, "docs", "guide.md")),
      read(at(5, 2), join(homeDir, "notes", "secret.md")),
    ],
  });
  writeCodex(roots, {
    id: "2b000000-0000-4000-8000-000000000001",
    cwd: harbor,
    steps: [
      {
        time: at(7),
        tool: "apply_patch",
        input: `*** Begin Patch\n*** Update File: ${SPEC}\n@@\n-a\n+b\n*** End Patch\n`,
      },
    ],
  });
  writePi(roots, {
    id: "3c000000-0000-4000-8000-000000000001",
    cwd: harbor,
    steps: [{ time: at(6), tool: "read", input: { path: "README.md" } }],
  });
  writeClaude(roots, {
    id: "1a000000-0000-4000-8000-000000000007",
    cwd: beta,
    steps: [read(at(10), join(beta, SPEC))],
  });
  if (options.extra) {
    writeClaude(roots, {
      id: "1a000000-0000-4000-8000-000000000005",
      cwd: harbor,
      steps: [
        bash(at(8), `cat README.md ${Array.from({ length: 69 }, (_, n) => `f${n}.md`).join(" ")}`),
        read(at(8, 1), join(harbor, SPEC)),
      ],
    });
    // Long entries between a first one naming README.md and a last one naming the spec, for a read the budget cuts.
    const filler = "the tide gauge uploader keeps its logs ".repeat(40);
    writeClaude(roots, {
      id: "1a000000-0000-4000-8000-000000000006",
      cwd: harbor,
      steps: [
        { time: at(9), say: "user", text: "Start from README.md and the gauge" },
        ...[1, 2, 3, 4, 5].map((n): Step => ({ time: at(9, n), say: "assistant", text: `${n} ${filler}` })),
        { time: at(9, 6), say: "assistant", text: `Then ${SPEC} changed.` },
      ],
    });
  }
  if (options.sync !== false) withStore(home, (store) => store.syncSessions(roots));
  return { home, homeDir, harbor, worktree, beta, other, docs, host: (cwd) => fakeHost({ homeDir, cwd }) };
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

/** An answer without the field name. */
function without(value: Record<string, unknown>, name: string): Record<string, unknown> {
  const { [name]: _line, ...rest } = value;
  return rest;
}

/** The main sessions by working directory and harness (`<harness> <cwd>`), from a listing. */
async function sessionsBy(server: ReturnType<typeof startServer>): Promise<Map<string, string>> {
  const listed = (await answer(server, "session_search", { limit: 50 })).sessions as {
    session: string;
    harness: string;
    cwd: string;
  }[];
  return new Map(listed.map((s) => [`${s.harness} ${s.cwd}`, s.session]));
}

/** The sessions of a grouped session_search answer that hold a complete hit (one without matched). */
function completeSessions(value: Record<string, unknown>): string[] {
  const groups = value.groups as { session: string; hits: { matched?: unknown }[] }[];
  return groups.filter((g) => g.hits.some((hit) => hit.matched === undefined)).map((g) => g.session);
}

test("a library_read answer ends with the sessions that named its file and the call that lists them", async (t) => {
  const w = world(t);
  const server = startServer(t, w.host(w.harbor));
  await server.initialize();
  const by = await sessionsBy(server);
  const main = by.get(`claude ${w.harbor}`) as string;
  const children = (await answer(server, "session_search", { parent: main })).sessions as { session: string }[];

  // A nested project file: the project's sessions only, its worktree's included (the main session, its subagent, the
  // worktree's session and the Codex patch), and the call says so. Neither the other repository's session nor the
  // project beta's, later than all of them, with the same relative path is counted or listed.
  const spec = await answer(server, "library_read", { doc: w.docs.spec });
  assert.equal(Object.keys(spec).at(-1), "named_in");
  assert.deepEqual(spec.named_in, { sessions: 4, last: second(7), session_search: call(SPEC, true) });
  const listed = await answer(server, "session_search", call(SPEC, true));
  assert.deepEqual(
    new Set(completeSessions(listed)),
    new Set([main, children[0]?.session, by.get(`claude ${w.worktree}`), by.get(`codex ${w.harbor}`)]),
  );
  // The document at the same relative path in beta, read from beta: beta's session only.
  const fromBeta = startServer(t, w.host(w.beta));
  await fromBeta.initialize();
  const betaSpec = await answer(fromBeta, "library_read", { doc: w.docs.betaSpec });
  assert.deepEqual(betaSpec.named_in, { sessions: 1, last: second(10), session_search: call(SPEC, true) });
  assert.deepEqual(completeSessions(await answer(fromBeta, "session_search", call(SPEC, true))), [
    by.get(`claude ${w.beta}`),
  ]);

  // A file at the project's top: the project's sessions, the worktree's included.
  const readme = await answer(server, "library_read", { doc: w.docs.readme });
  assert.deepEqual(readme.named_in, { sessions: 3, last: second(6), session_search: call("README.md", true) });
  const tops = await answer(server, "session_search", call("README.md", true));
  assert.deepEqual(
    new Set(completeSessions(tops)),
    new Set([main, by.get(`pi ${w.harbor}`), by.get(`claude ${w.worktree}`)]),
  );

  // A user note whose path holds a space and CJK characters.
  const heron = await answer(server, "library_read", { doc: w.docs.heron });
  assert.deepEqual(heron.named_in, { sessions: 1, last: second(5), session_search: call(NOTE) });
  assert.deepEqual(completeSessions(await answer(server, "session_search", call(NOTE))), [
    by.get(`claude ${w.homeDir}`),
  ]);

  // Nothing when no session named the file; the same line when the document is named by its path.
  const quiet = await answer(server, "library_read", { doc: w.docs.quiet });
  assert.equal("named_in" in quiet, false);
  assert.equal("note" in quiet, false);
  const byPath = await answer(server, "library_read", { file_path: join(w.harbor, SPEC) });
  assert.deepEqual(byPath.named_in, spec.named_in);
});

test("a library_read answer says nothing of sessions without an index, and in note when it cannot read one", async (t) => {
  const unsynced = world(t, { sync: false });
  const fresh = startServer(t, unsynced.host(unsynced.harbor));
  await fresh.initialize();
  const unbuilt = await answer(fresh, "library_read", { doc: unsynced.docs.spec });
  assert.equal("named_in" in unbuilt, false);
  assert.equal("note" in unbuilt, false);

  const w = world(t);
  const server = startServer(t, w.host(w.harbor));
  await server.initialize();
  const whole = await answer(server, "library_read", { doc: w.docs.spec });

  // A maintenance request met by the lookup, the call's last access to the store.
  const handles = withStore(w.home, (store) => Object.getPrototypeOf(store) as Store);
  const original = handles.countSessions as (this: Store, query: unknown) => unknown;
  let request: string | undefined;
  const wrapped = t.mock.method(handles, "countSessions", function (this: Store, query: unknown) {
    request ??= writeRequest(w.home);
    return original.call(this, query);
  });
  try {
    const yielded = await answer(server, "library_read", { doc: w.docs.spec });
    assert.deepEqual(without(yielded, "note"), without(whole, "named_in"));
    assert.equal(yielded.note, "Sessions were not checked for this file (MaintenanceInProgress).");
  } finally {
    wrapped.mock.restore();
    if (request !== undefined) rmSync(request);
  }

  // A session index of a newer version.
  const db = new DatabaseSync(join(w.home, "derived", "sessions.db"));
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  db.exec(`PRAGMA user_version = ${user_version + 1}`);
  db.close();
  const tooNew = await answer(server, "library_read", { doc: w.docs.spec });
  assert.deepEqual(without(tooNew, "note"), without(whole, "named_in"));
  assert.equal(tooNew.note, "Sessions were not checked for this file (StoreTooNew).");
});

test("a session_read answer ends with the library documents among the files its entries name", async (t) => {
  const w = world(t);
  const server = startServer(t, w.host(w.harbor));
  await server.initialize();
  const by = await sessionsBy(server);
  const read = (key: string, extra: Record<string, unknown> = {}) =>
    answer(server, "session_read", { session: by.get(key), ...extra });

  // An absolute path in a tool call's arguments, and a relative one inside a command.
  const main = await read(`claude ${w.harbor}`);
  assert.equal(Object.keys(main).at(-1), "library_read");
  assert.deepEqual(main.library_read, [
    { doc: w.docs.spec, source: SPEC, at: [1] },
    { doc: w.docs.readme, source: "README.md", at: [2] },
  ]);
  // Only the entries the answer holds.
  assert.deepEqual((await read(`claude ${w.harbor}`, { at: 1, before: 0, after: 0 })).library_read, [
    { doc: w.docs.spec, source: SPEC, at: [1] },
  ]);
  // A worktree of the project: its files, absolute or relative, are the project's documents.
  assert.deepEqual((await read(`claude ${w.worktree}`)).library_read, [
    { doc: w.docs.spec, source: SPEC, at: [0] },
    { doc: w.docs.readme, source: "README.md", at: [1] },
  ]);
  // A Codex patch names its file relative to the session's directory.
  assert.deepEqual((await read(`codex ${w.harbor}`)).library_read, [{ doc: w.docs.spec, source: SPEC, at: [0] }]);
  // From the home directory: the note in backquotes; not the other project's guide, nor the sensitive note.
  assert.deepEqual((await read(`claude ${w.homeDir}`)).library_read, [{ doc: w.docs.heron, source: NOTE, at: [0] }]);
  // Another repository's files with the same relative paths are no documents of this library.
  assert.equal("library_read" in (await read(`claude ${w.other}`)), false);
});

test("a session_read answer the budget cuts names only the documents of the entries it holds", async (t) => {
  const w = world(t, { extra: true });
  const server = startServer(t, w.host(w.harbor));
  await server.initialize();
  const session = ((await answer(server, "session_search", { queries: ["gauge"] })).hits as { session: string }[])[0]
    ?.session;
  const whole = await answer(server, "session_read", { session, whole: true });
  assert.deepEqual(whole.library_read, [
    { doc: w.docs.readme, source: "README.md", at: [0] },
    { doc: w.docs.spec, source: SPEC, at: [6] },
  ]);
  for (const [read, kept] of [
    [{ at: 3, before: 2, after: 8, max_bytes: 4096 }, []],
    [{ at: 0, after: 8, max_bytes: 4096 }, [w.docs.readme]],
    [{ tail: 4, max_bytes: 4096 }, [w.docs.spec]],
  ] as const) {
    const cut = await answer(server, "session_read", { session, ...read });
    assert.equal(cut.truncated, true, JSON.stringify(read));
    const held = new Set((cut.items as { at?: number }[]).flatMap((item) => (item.at === undefined ? [] : [item.at])));
    const line = (cut.library_read ?? []) as { doc: string; at: number[] }[];
    assert.deepEqual(
      line.map((entry) => entry.doc),
      kept,
      JSON.stringify(read),
    );
    for (const entry of line) for (const n of entry.at) assert.ok(held.has(n), `entry ${n} is in the answer`);
  }
});

test("named paths distinguish filenames from numbers, member expressions and URLs", (t) => {
  const home = tempRoot(t);
  const cwd = join(home, "repo");
  const noise = [
    "3.25 11.18 v26.13.1 0.8s store.grep console.log JSON.parse Object.keys performance.now Math.min",
    "a.length process.env.HOME db.prepare .all process.env.ts",
    "./3.25 ../v1.2.3 ~/0.8s versions/v1.2.3-rc.1 https://host/doc.pdf //example.org/a.md mailto:notes.md",
    "https://example.org/view?file=README.md www.example.org/doc.pdf",
  ];
  assert.deepEqual(namedPaths(noise.join(" "), cwd, home), []);
  const paths = ["notes.md", "SKILL.MD", "docs/guides/grep.md:7:2", "~/papers/attention.pdf", "../guide.txt"];
  assert.deepEqual(
    namedPaths([...paths, "src/types.d.ts", "v1.2.3/map.xyz", String.raw`src\file.ts`].join(" "), cwd, home),
    [
      join(cwd, "notes.md"),
      join(cwd, "SKILL.MD"),
      join(cwd, "docs/guides/grep.md"),
      join(home, "papers/attention.pdf"),
      join(home, "guide.txt"),
      join(cwd, "src/types.d.ts"),
      join(cwd, "v1.2.3/map.xyz"),
      join(cwd, "src/file.ts"),
    ],
  );
});

test("numeric and member-expression noise does not spend a session_read file lookup", async (t) => {
  const w = world(t);
  const roots = sessionRoots({}, w.homeDir);
  const session = "1a000000-0000-4000-8000-000000000030";
  const noise = Array.from({ length: 70 }, (_, index) => `${index}.25 object${index}.parse`).join(" ");
  writeClaude(roots, {
    id: session,
    cwd: w.harbor,
    steps: [{ time: at(12), say: "assistant", text: `${noise} README.md` }],
  });
  const handles = withStore(w.home, (store) => {
    store.syncSessions(roots);
    return Object.getPrototypeOf(store) as Store;
  });
  const lookup = t.mock.method(handles, "documentsAt");
  const server = startServer(t, w.host(w.harbor));
  await server.initialize();
  const result = await answer(server, "session_read", { session, whole: true });
  assert.equal(lookup.mock.callCount(), 1);
  assert.deepEqual(result.library_read, [{ doc: w.docs.readme, source: "README.md", at: [0] }]);
  assert.equal(result.note, undefined);
});

test("a session_read answer looks up at most 64 files and says so, and answers in full when the library fails", async (t) => {
  const w = world(t, { extra: true });
  const server = startServer(t, w.host(w.harbor));
  await server.initialize();
  const listed = (await answer(server, "session_search", { queries: ["f68.md"], role: "all" })).hits as {
    session: string;
  }[];
  const session = listed[0]?.session as string;

  // README.md and 69 other files in one call, then the spec, the 71st file: looked up are the first 64.
  const whole = await answer(server, "session_read", { session, whole: true });
  assert.deepEqual(whole.library_read, [{ doc: w.docs.readme, source: "README.md", at: [0] }]);
  assert.equal(whole.note, "Only 64 of the 71 files these entries name were looked up in the library.");

  const handles = withStore(w.home, (store) => Object.getPrototypeOf(store) as Store);
  const original = handles.documentsAt as (this: Store, query: unknown) => unknown;
  let request: string | undefined;
  const wrapped = t.mock.method(handles, "documentsAt", function (this: Store, query: unknown) {
    request ??= writeRequest(w.home);
    return original.call(this, query);
  });
  try {
    const plain = await answer(server, "session_read", { session, at: 1, before: 0, after: 0 });
    assert.equal("library_read" in plain, false);
    assert.equal(plain.note, "The library was not checked for the files these entries name (MaintenanceInProgress).");
    assert.equal((plain.items as unknown[]).length, 1);
  } finally {
    wrapped.mock.restore();
    if (request !== undefined) rmSync(request);
  }
});

// One command naming 20 user notes, another naming 21: the answer lists the first 20 documents in the order they are
// named, and for 21 says how many there are.
test("a session_read answer lists at most 20 library documents and says how many its entries name", async (t) => {
  const w = world(t);
  const names = Array.from({ length: 21 }, (_, n) => `notes/many/d${String(n).padStart(2, "0")}.md`);
  const ids = withStore(w.home, (store) => {
    const made = names.map(
      (rel) =>
        store.ingestFile(
          {
            path: fileAt(join(w.homeDir, rel), `# Note ${rel}\n`),
            scope: "user",
            tier: "open",
            docKind: "note",
            actor: "human",
            entry: "test",
          },
          { homeDir: w.homeDir },
        ).docId,
    );
    store.syncIndex();
    return made;
  });
  const roots = sessionRoots({}, w.homeDir);
  const command = (count: number) =>
    `cat ${names
      .slice(0, count)
      .map((rel) => `~/${rel}`)
      .join(" ")}`;
  const sessions = { 20: "1a000000-0000-4000-8000-000000000020", 21: "1a000000-0000-4000-8000-000000000021" };
  for (const count of [20, 21] as const) {
    const steps: Step[] = [{ time: at(11), tool: "Bash", input: { command: command(count) } }];
    writeClaude(roots, { id: sessions[count], cwd: w.homeDir, steps });
  }
  withStore(w.home, (store) => store.syncSessions(roots));
  const server = startServer(t, w.host(w.harbor));
  await server.initialize();
  for (const count of [20, 21] as const) {
    const read = await answer(server, "session_read", { session: sessions[count], whole: true });
    assert.deepEqual(
      read.library_read,
      ids.slice(0, 20).map((doc, n) => ({ doc, source: names[n], at: [0] })),
      `${count} named`,
    );
    assert.equal(
      read.note,
      count === 20 ? undefined : "Only 20 of the 21 library documents these entries name are listed.",
      `${count} named`,
    );
  }
});

// One command naming 16 user notes under a long folder name, read alone within 4096 bytes: the line's documents would
// take the answer past max_bytes, so the last of them go, and note says how many are listed. Read with a large budget,
// the same entry lists all 16 and says nothing of it.
test("a session_read answer keeps max_bytes by listing fewer documents, and says how many", async (t) => {
  const w = world(t);
  const folder = `notes/${"a-folder-with-a-rather-long-name-".repeat(3)}many`;
  const names = Array.from({ length: 16 }, (_, n) => `${folder}/d${String(n).padStart(2, "0")}.md`);
  const ids = withStore(w.home, (store) => {
    const made = names.map(
      (rel) =>
        store.ingestFile(
          {
            path: fileAt(join(w.homeDir, rel), `# Note ${rel}\n`),
            scope: "user",
            tier: "open",
            docKind: "note",
            actor: "human",
            entry: "test",
          },
          { homeDir: w.homeDir },
        ).docId,
    );
    store.syncIndex();
    return made;
  });
  const roots = sessionRoots({}, w.homeDir);
  const session = "1a000000-0000-4000-8000-000000000016";
  const command = `cat ${names.map((rel) => `~/${rel}`).join(" ")}`;
  writeClaude(roots, { id: session, cwd: w.homeDir, steps: [{ time: at(12), tool: "Bash", input: { command } }] });
  withStore(w.home, (store) => store.syncSessions(roots));
  const server = startServer(t, w.host(w.harbor));
  await server.initialize();
  const all = ids.map((doc, n) => ({ doc, source: names[n], at: [0] }));
  const roomy = await answer(server, "session_read", { session, at: 0, max_bytes: 1 << 20 });
  assert.deepEqual(roomy.library_read, all);
  assert.equal(roomy.note, undefined);
  const outcome = await server.call("session_read", { session, from: 0, max_bytes: 4096 });
  assert.ok(Buffer.byteLength(outcome.text) <= 4096, `${Buffer.byteLength(outcome.text)} bytes`);
  const cut = outcome.value as { library_read?: unknown[]; note?: string };
  const listed = cut.library_read?.length ?? 0;
  assert.ok(listed > 0 && listed < 16, `${listed} listed`);
  t.diagnostic(`${listed} of 16 documents listed in ${Buffer.byteLength(outcome.text)} bytes`);
  assert.deepEqual(cut.library_read, all.slice(0, listed));
  assert.equal(cut.note, `Only ${listed} of the 16 library documents these entries name are listed.`);
});

test("namedPaths runs in linear time on a long run of dots, at the end of the text and followed by a letter", () => {
  for (const text of [`foo${".".repeat(40_000)}`, `foo${".".repeat(40_000)}x`]) {
    const t0 = performance.now();
    assert.deepEqual(namedPaths(text, "/tmp", "/tmp"), []);
    const ms = performance.now() - t0;
    assert.ok(ms < 50, `namedPaths took ${Math.round(ms)} ms on ${text.length} characters ending in ${text.at(-1)}`);
  }
});
