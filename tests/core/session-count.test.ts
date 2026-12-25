// Tests store.countSessions: the sessions, main and subagent (main only with subagents false), with
// a shown entry of any role holding every word of one of the queries as session search reads them, the latest such
// entry's time, the project filter, and what an unusable index and a malformed query give. Sessions are made-up files
// under a temporary directory; no real store or session is read. countSessionsUpTo gives countSessions' numbers for main
// sessions, counted no further than its limit.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { type TestContext, test } from "node:test";
import type { SessionRoots } from "../../packages/core/src/index.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { type Step, writeClaude, writeCodex, writePi } from "../helpers/session-writers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

const SPEC = "docs/plans/retention.md";
const NOTE = "notes/Field Notes/鹭 survey.md";

/** A store with a registered project harbor, another directory, and made-up sessions in both (not yet synced). */
function setUp(t: TestContext): { store: Store; roots: SessionRoots; harbor: string; other: string; homeDir: string } {
  const root = realpathSync(tempDir(t));
  const homeDir = join(root, "home");
  const roots: SessionRoots = {
    claude: join(homeDir, ".claude", "projects"),
    codex: join(homeDir, ".codex", "sessions"),
    pi: join(homeDir, ".pi", "agent", "sessions"),
    antigravity: join(homeDir, ".gemini"),
    dsh: join(homeDir, ".dsh", "sessions"),
  };
  const harbor = join(root, "work", "harbor");
  const other = join(root, "work", "other");
  for (const dir of [harbor, other, roots.antigravity, roots.dsh]) mkdirSync(dir, { recursive: true });
  const store = openStore({ home: newStore(root, "store"), yieldCheck: false });
  t.after(() => store.close());
  store.addProject({ root: harbor, name: "harbor", actor: "human", entry: "test" });
  const at = (day: number, minute = 0) => new Date(Date.UTC(2026, 2, day, 9, minute)).toISOString();
  const read = (path: string): Step => ({ time: at(1, 1), tool: "Read", input: { file_path: path } });
  // A user message, a tool call and a kept failed result in one main session; an edit in its subagent.
  writeClaude(roots, {
    id: "1a000000-0000-4000-8000-000000000001",
    cwd: harbor,
    steps: [
      { time: at(1), say: "user", text: `Tighten ${SPEC} please` },
      read(join(harbor, SPEC)),
      { time: at(1, 2), tool: "Bash", input: { command: `wc -l ${SPEC}` }, error: true },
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
    { id: "1a000000-0000-4000-8000-000000000001", agent: "a1b2c3" },
  );
  // A local command names the path in a hidden entry only: not counted.
  writeClaude(roots, {
    id: "1a000000-0000-4000-8000-000000000002",
    cwd: other,
    steps: [{ time: at(3), say: "user", text: `<command-name>/open</command-name> ${SPEC}` }],
  });
  // Another directory's file with the same relative path, and a note with a space and CJK characters in its path.
  writeClaude(roots, {
    id: "1a000000-0000-4000-8000-000000000003",
    cwd: other,
    steps: [
      { time: at(4), say: "assistant", text: `I read ${SPEC} here too.` },
      { time: at(4, 1), say: "user", text: `and ~/${NOTE}` },
    ],
  });
  writeCodex(roots, {
    id: "2b000000-0000-4000-8000-000000000001",
    cwd: harbor,
    steps: [
      {
        time: at(6),
        tool: "apply_patch",
        input: `*** Begin Patch\n*** Update File: ${SPEC}\n@@\n-a\n+b\n*** End Patch\n`,
      },
    ],
  });
  writePi(roots, {
    id: "3c000000-0000-4000-8000-000000000001",
    cwd: harbor,
    steps: [{ time: at(5), tool: "read", input: { path: "README.md" } }],
  });
  return { store, roots, harbor, other, homeDir };
}

test("countSessions counts every role and subagent sessions, leaves hidden entries out and gives the latest time", (t) => {
  const { store, roots } = setUp(t);
  assert.deepEqual(store.countSessions({ queries: [SPEC] }), { syncedMs: null, sessions: 0, lastMs: null });
  store.syncSessions(roots);
  const counted = store.countSessions({ queries: [SPEC] });
  assert.ok(counted.syncedMs !== null);
  // The main session, its subagent, the other directory's session and the Codex patch; not the hidden entry.
  assert.equal(counted.sessions, 4);
  assert.equal(counted.lastMs, Date.UTC(2026, 2, 6, 9, 0));
  // Words of a spaced, CJK path, each matched as session search matches a query's words.
  assert.equal(store.countSessions({ queries: [NOTE] }).sessions, 1);
  // Several queries: a session holding either counts once.
  assert.equal(store.countSessions({ queries: [SPEC, NOTE] }).sessions, 4);
  assert.equal(store.countSessions({ queries: ["README.md", NOTE] }).sessions, 2);
  assert.deepEqual(store.countSessions({ queries: ["absentword.md"] }), {
    syncedMs: counted.syncedMs,
    sessions: 0,
    lastMs: null,
  });
});

test("countSessions with subagents false counts main sessions only, as a search without subagents finds them", (t) => {
  const { store, roots } = setUp(t);
  store.syncSessions(roots);
  // The main session, the other directory's session and the Codex patch; not the main session's subagent.
  assert.equal(store.countSessions({ queries: [SPEC], subagents: false }).sessions, 3);
  assert.equal(store.countSessions({ queries: [SPEC], subagents: true }).sessions, 4);
  assert.deepEqual(
    store.countSessions({ queries: [SPEC], subagents: undefined }),
    store.countSessions({ queries: [SPEC] }),
  );
  const found = store.searchSessions({ queries: [SPEC], subagents: false, group: "session", limit: 50 });
  const complete =
    found.mode === "groups" ? found.groups.filter((g) => g.hits.some((h) => h.matched === undefined)) : [];
  assert.equal(complete.length, 3);
  throwsStoreError(
    () => store.countSessions({ queries: [SPEC], subagents: "no" as unknown as boolean }),
    "InvalidArgument",
  );
});

test("countSessions with each gives every query's own count, as one call per query would", (t) => {
  const { store, roots } = setUp(t);
  assert.deepEqual(store.countSessions({ queries: [SPEC, NOTE], each: true }).each, [
    { sessions: 0, lastMs: null },
    { sessions: 0, lastMs: null },
  ]);
  store.syncSessions(roots);
  const queries = [SPEC, NOTE, "README.md", "absentword.md"];
  for (const subagents of [true, false]) {
    const both = store.countSessions({ queries, subagents, each: true });
    const alone = queries.map((query) => store.countSessions({ queries: [query], subagents }));
    assert.deepEqual(
      both.each,
      alone.map(({ sessions, lastMs }) => ({ sessions, lastMs })),
    );
    const { each: _, ...union } = both;
    assert.deepEqual(union, store.countSessions({ queries, subagents }), "the union is as without each");
  }
  assert.equal("each" in store.countSessions({ queries: [SPEC] }), false);
  throwsStoreError(() => store.countSessions({ queries: [SPEC], each: 1 as unknown as boolean }), "InvalidArgument");
});

test("countSessions agrees with the complete groups of the session search it stands for", (t) => {
  const { store, roots } = setUp(t);
  store.syncSessions(roots);
  for (const query of [SPEC, NOTE, "README.md"]) {
    const found = store.searchSessions({ queries: [query], subagents: true, group: "session", limit: 50 });
    assert.equal(found.mode, "groups");
    const complete =
      found.mode === "groups" ? found.groups.filter((g) => g.hits.some((h) => h.matched === undefined)) : [];
    assert.equal(store.countSessions({ queries: [query] }).sessions, complete.length, query);
  }
});

test("countSessions keeps to a project's sessions with projectCwd", (t) => {
  const { store, roots, harbor, other } = setUp(t);
  store.syncSessions(roots);
  // The other directory's session is left out; the main session, its subagent and the Codex patch stay.
  assert.equal(store.countSessions({ queries: [SPEC], projectCwd: harbor }).sessions, 3);
  assert.equal(store.countSessions({ queries: ["README.md"], projectCwd: harbor }).sessions, 1);
  // A directory no registered project matches keeps the sessions recorded in it or below it.
  const outside = store.countSessions({ queries: [SPEC], projectCwd: other });
  assert.equal(outside.sessions, 1);
  assert.equal(outside.noProject, true);
});

// A project whose checkout is a git repository with worktrees outside its registered path: one named by an absolute
// gitdir, one by a relative one (as git writes them with worktree.useRelativePaths), one whose directory is gone while
// git keeps its entry. Their sessions are the project's, counted from the checkout and from a worktree alike.
test("countSessions with projectCwd takes in the git worktrees of the project's checkout", (t) => {
  const { store, roots, harbor } = setUp(t);
  const work = dirname(harbor);
  const dock = join(work, "dock");
  mkdirSync(join(dock, ".git"), { recursive: true });
  writeFileSync(join(dock, ".git", "config"), '[remote "origin"]\n\turl = https://example.invalid/me/dock.git\n');
  store.addProject({ root: dock, name: "dock", actor: "human", entry: "test" });
  const trees = ["a", "b", "c"].map((name) => join(work, "dock-wt", name));
  trees.forEach((tree, n) => {
    const entry = join(dock, ".git", "worktrees", `w${n}`);
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, "commondir"), "../..\n");
    const gitFile = join(tree, ".git");
    writeFileSync(join(entry, "gitdir"), `${n === 1 ? relative(entry, gitFile) : gitFile}\n`);
    if (n === 2) return;
    mkdirSync(tree, { recursive: true });
    writeFileSync(gitFile, `gitdir: ${entry}\n`);
  });
  const at = (day: number) => new Date(Date.UTC(2026, 2, day, 9, 0)).toISOString();
  [dock, ...trees].forEach((cwd, n) => {
    const steps: Step[] = [{ time: at(10 + n), tool: "Read", input: { file_path: join(cwd, SPEC) } }];
    writeClaude(roots, { id: `4d000000-0000-4000-8000-00000000000${n}`, cwd, steps });
  });
  store.syncSessions(roots);
  for (const from of [dock, trees[0] as string]) {
    assert.deepEqual(
      store.countSessions({ queries: [SPEC], projectCwd: from }),
      { syncedMs: store.countSessions({ queries: [SPEC] }).syncedMs, sessions: 4, lastMs: Date.UTC(2026, 2, 13, 9, 0) },
      from,
    );
  }
  // harbor's count holds only harbor's sessions still.
  assert.equal(store.countSessions({ queries: [SPEC], projectCwd: harbor }).sessions, 3);
});

test("countSessions refuses a malformed query", (t) => {
  const { store } = setUp(t);
  throwsStoreError(() => store.countSessions({ queries: "x" as unknown as string[] }), "InvalidArgument");
  throwsStoreError(() => store.countSessions({ queries: ["x".repeat(1025)] }), "InvalidArgument");
  throwsStoreError(
    () => store.countSessions({ queries: [SPEC], role: "user" } as unknown as { queries: string[] }),
    "InvalidArgument",
  );
});

test("countSessionsUpTo agrees with countSessions on main sessions up to its limit, a session that grew included", (t) => {
  const { store, roots, other } = setUp(t);
  const words = ["retention", "read", "tighten", "and", "鹭", "absentword", SPEC];
  const agree = (exceptSession?: string) => {
    const exact = store.countSessions({ queries: words, subagents: false, each: true, exceptSession }).each;
    assert.ok(exact);
    for (const atMost of [0, 1, 2, 50]) {
      const limit = exceptSession === undefined ? { atMost } : { atMost, exceptSession };
      assert.deepEqual(
        store.countSessionsUpTo(words, limit),
        exact.map(({ sessions }) => Math.min(sessions, atMost + 1)),
        `at most ${atMost}`,
      );
    }
    return exact.map(({ sessions }) => sessions);
  };
  assert.equal(store.countSessionsUpTo(words, { atMost: 5 }), null, "no index yet");
  store.syncSessions(roots);
  const before = agree();
  assert.ok((before[0] ?? 0) >= 2 && before[5] === 0, JSON.stringify(before));
  assert.equal(agree("1a000000-0000-4000-8000-000000000003")[0], (before[0] ?? 0) - 1);
  // The session whose only mention is hidden grows an entry that shows it.
  writeClaude(roots, {
    id: "1a000000-0000-4000-8000-000000000002",
    cwd: other,
    steps: [
      { time: "2026-03-03T09:00:00.000Z", say: "user", text: `<command-name>/open</command-name> ${SPEC}` },
      { time: "2026-03-03T09:01:00.000Z", say: "assistant", text: `Opened ${SPEC}` },
    ],
  });
  store.syncSessions(roots);
  assert.equal(agree()[0], (before[0] ?? 0) + 1);
});
