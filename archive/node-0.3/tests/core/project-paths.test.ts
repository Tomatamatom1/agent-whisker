// Tests listing, adding and removing the paths of a registered project (store.projectPaths, addProjectPath and
// removeProjectPath in packages/core/src/project.ts) on temporary stores with synthetic directories only. What reaches
// the journal is read back from journal.db directly, and expectations are written out literally, so the code under
// test cannot vouch for itself.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { newProjectId } from "../../packages/core/src/ids.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { allRows, openJournal } from "./journal-helpers.ts";
import { open, removeDerived } from "./state-helpers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

/** Device id newStore gives the store; this device's path aliases carry it. */
const DEVICE = "test-device";

const human = { actor: "human", entry: "test" } as const;
const view = { maxTier: "personal" } as const;

/** A new store and handle, plus an empty work directory under a real temporary path. */
function setUp(t: TestContext): { home: string; store: Store; work: string } {
  const dir = realpathSync(tempDir(t));
  const home = newStore(dir);
  const work = join(dir, "work");
  mkdirSync(work);
  return { home, store: open(t, home), work };
}

/** Creates a directory and its parents and returns its path. */
function dirAt(...parts: string[]): string {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

/** Writes dir/.git/config, with an origin remote when url is given, and returns dir. Git is never run. */
function makeRepo(dir: string, url?: string): string {
  dirAt(dir, ".git");
  const remote = url === undefined ? "" : `[remote "origin"]\n\turl = ${url}\n`;
  writeFileSync(join(dir, ".git", "config"), `[core]\n\tbare = false\n${remote}`);
  return dir;
}

/** Creates a directory symlink, or returns false on platforms or accounts that cannot (Windows without the privilege). */
function symlinkOrSkip(t: TestContext, target: string, link: string): boolean {
  try {
    symlinkSync(target, link, "dir");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES" && code !== "ENOSYS") throw error;
    t.diagnostic(`directory symlinks unavailable (${code}); symlink case skipped`);
    return false;
  }
}

/** Asserts fn throws InvalidEvent whose message contains every one of mentions. */
function rejects(fn: () => unknown, ...mentions: string[]): void {
  const error = throwsStoreError(fn, "InvalidEvent");
  for (const text of mentions) assert.ok(error.message.includes(text), `${error.message} mentions ${text}`);
}

test("a project registered under a wrong path gains the right one and keeps the old one listed", (t) => {
  const { home, store, work } = setUp(t);
  const journal = openJournal(t, home);
  const rows = () => allRows(journal);

  // Registered under a misspelled name that the directory no longer has: nothing finds the project.
  const wrong = dirAt(work, "reserch");
  const { projectId } = store.addProject({ root: wrong, name: "Research", ...human });
  const right = join(work, "research");
  renameSync(wrong, right);
  assert.equal(store.resolveProject({ cwd: right, ...view }), null);
  assert.deepEqual(store.projectPaths({ projectId, ...view }), {
    projectId,
    name: "Research",
    removed: false,
    paths: [{ path: wrong, stale: true }],
  });

  // Adding the real directory appends one ordinary project.alias in the project's open registry stream.
  const before = rows().length;
  assert.deepEqual(store.addProjectPath({ projectId, path: right, ...view, ...human }), {
    projectId,
    path: right,
    changed: true,
    unclaimedRemote: null,
  });
  assert.deepEqual(
    rows()
      .slice(before)
      .map((row) => [row.scope, row.tier, row.stream, row.kind, row.subject, row.actor, String(row.payload)]),
    [
      [
        `project:${projectId}`,
        "open",
        "registry",
        "project.alias",
        projectId,
        "human",
        JSON.stringify({ alias: { type: "path", value: right, deviceId: DEVICE } }),
      ],
    ],
  );
  assert.deepEqual(store.resolveProject({ cwd: dirAt(right, "chapter"), ...view }), {
    projectId,
    scope: `project:${projectId}`,
    root: right,
    via: "path",
  });

  // Adding it again, also through a symlink where the platform has them, appends nothing.
  const link = join(work, "research-link");
  for (const path of symlinkOrSkip(t, right, link) ? [right, link] : [right]) {
    assert.equal(store.addProjectPath({ projectId, path, ...view, ...human }).changed, false);
  }
  assert.equal(rows().length, before + 1);

  // The old path stays, marked stale; state rebuilt from the journal alone gives the same answer.
  const expected = {
    projectId,
    name: "Research",
    removed: false,
    paths: [
      { path: wrong, stale: true },
      { path: right, stale: false },
    ],
  };
  assert.deepEqual(store.projectPaths({ projectId, ...view }), expected);
  store.close();
  removeDerived(home);
  assert.deepEqual(open(t, home).projectPaths({ projectId, ...view }), expected);
});

test("a listed path is removed by its exact value, whether or not its directory exists", (t) => {
  const { home, store, work } = setUp(t);
  const journal = openJournal(t, home);
  const rows = () => allRows(journal);
  const gone = dirAt(work, "reserch");
  const { projectId } = store.addProject({ root: gone, name: "Research", ...human });
  const live = dirAt(work, "research");
  store.addProjectPath({ projectId, path: live, ...view, ...human });
  renameSync(gone, join(work, "moved"));
  const otherDir = dirAt(work, "other");
  store.addProject({ root: otherDir, ...human });
  const remove = (path: string, id = projectId) => store.removeProjectPath({ projectId: id, path, ...view, ...human });

  // Refused, writing nothing: a path the list does not show byte for byte (another spelling of a listed path, another
  // project's path), and an unknown project.
  const count = rows().length;
  rejects(() => remove(`${gone}/`), `${gone}/`, `project path list ${projectId}`);
  rejects(() => remove(otherDir), otherDir);
  const unknown = newProjectId();
  rejects(() => remove(live, unknown), unknown);
  assert.equal(rows().length, count);

  // The stale path goes with one project.unalias in the project's open registry stream; the other still finds it.
  assert.deepEqual(remove(gone), { projectId, path: gone, remaining: 1 });
  assert.deepEqual(
    rows()
      .slice(count)
      .map((row) => [row.scope, row.tier, row.stream, row.kind, row.subject, row.actor, String(row.payload)]),
    [
      [
        `project:${projectId}`,
        "open",
        "registry",
        "project.unalias",
        projectId,
        "human",
        JSON.stringify({ alias: { type: "path", value: gone, deviceId: DEVICE } }),
      ],
    ],
  );
  assert.deepEqual(store.projectPaths({ projectId, ...view }).paths, [{ path: live, stale: false }]);
  assert.equal(store.resolveProject({ cwd: live, ...view })?.projectId, projectId);

  // Without its last path here, nothing on this device finds the project until a path is added again.
  assert.deepEqual(remove(live), { projectId, path: live, remaining: 0 });
  assert.equal(store.resolveProject({ cwd: live, ...view }), null);
  assert.equal(store.addProjectPath({ projectId, path: live, ...view, ...human }).changed, true);
  assert.equal(store.resolveProject({ cwd: live, ...view })?.projectId, projectId);
});

test("a path inside or around another path of the same project is refused", (t) => {
  // Ingest files a document under its path relative to the nearest project path, so research/plan.md and
  // research/notes/plan.md would both be plan.md: one document id for two files.
  const { home, store, work } = setUp(t);
  const journal = openJournal(t, home);
  const research = dirAt(work, "research");
  const notes = dirAt(research, "notes");
  const x = store.addProject({ root: research, ...human }).projectId;
  const inner = dirAt(work, "outer", "inner");
  const y = store.addProject({ root: inner, ...human }).projectId;
  const gone = dirAt(work, "gone", "sub");
  const z = store.addProject({ root: gone, ...human }).projectId;
  renameSync(gone, join(work, "elsewhere"));
  const count = allRows(journal).length;
  const add = (projectId: string, path: string) => store.addProjectPath({ projectId, path, ...view, ...human });

  rejects(() => add(x, notes), notes, "is inside", research);
  rejects(() => add(y, join(work, "outer")), "contains", inner);
  // A stored path whose directory is gone still counts: a directory there would be found again.
  rejects(() => add(z, join(work, "gone")), "contains", gone);
  assert.equal(allRows(journal).length, count);
  // Paths are compared by component, not as strings: research-v2 lies beside research, not inside it.
  assert.equal(add(x, dirAt(work, "research-v2")).changed, true);
  // Another project may nest: its documents live in a different scope.
  assert.equal(add(y, dirAt(research, "drafts")).changed, true);
});

test("a directory whose path or remote has another owner is refused, deregistered owners included", (t) => {
  const { home, store, work } = setUp(t);
  const journal = openJournal(t, home);
  const add = (projectId: string, path: string) => store.addProjectPath({ projectId, path, ...view, ...human });
  const a = dirAt(work, "a");
  const b = dirAt(work, "b");
  const pa = store.addProject({ root: a, ...human }).projectId;
  const pb = store.addProject({ root: b, ...human }).projectId;
  const active = makeRepo(dirAt(work, "active"), "git@github.com:Example/Active.git");
  const pActive = store.addProject({ root: active, ...human }).projectId;
  const shelved = makeRepo(dirAt(work, "shelved"), "git@github.com:Example/Shelved.git");
  const pShelved = store.addProject({ root: shelved, ...human }).projectId;
  store.setProjectRemoved({ projectId: pShelved, removed: true, ...view, ...human });
  store.setProjectRemoved({ projectId: pb, removed: true, ...view, ...human });
  const count = allRows(journal).length;

  rejects(() => add(pa, b), b, `deregistered project ${pb}`);
  rejects(
    () => add(pa, makeRepo(dirAt(work, "active-clone"), "https://github.com/Example/Active.git")),
    "github.com/Example/Active",
    pActive,
  );
  // Without this check the clone would resolve to pa now and move to pShelved on restore.
  const shelvedClone = makeRepo(dirAt(work, "shelved-clone"), "https://github.com/Example/Shelved");
  rejects(() => add(pa, shelvedClone), "github.com/Example/Shelved", `deregistered project ${pShelved}`, "restored");
  rejects(() => add(pa, dirAt(active, "src")), active);
  rejects(() => add(pa, join(work, "missing")));
  writeFileSync(join(work, "a-file"), "x");
  rejects(() => add(pa, join(work, "a-file")));
  rejects(() => add(pb, dirAt(work, "c")), "restore");
  const unknown = newProjectId();
  rejects(() => add(unknown, dirAt(work, "d")), unknown);
  throwsStoreError(() => store.projectPaths({ projectId: unknown, ...view }), "InvalidArgument");
  assert.equal(allRows(journal).length, count);
  // A deregistered project lists the paths it keeps for a restore.
  assert.deepEqual(store.projectPaths({ projectId: pb, ...view }), {
    projectId: pb,
    name: "b",
    removed: true,
    paths: [{ path: b, stale: false }],
  });

  for (const bad of [
    { projectId: pa, path: "relative", ...view, ...human },
    { projectId: "p_short", path: a, ...view, ...human },
    { projectId: pa, path: a, maxTier: "top", ...human },
    { projectId: pa, path: a, ...view, actor: "nobody", entry: "test" },
    { projectId: pa, path: a, ...view, entry: "test" },
    { projectId: pa, path: a, ...view, ...human, name: "x" },
    null,
  ]) {
    throwsStoreError(() => store.addProjectPath(bad as never), "InvalidEvent");
  }
  for (const bad of [{ projectId: pa }, { projectId: pa, ...view, path: a }, { projectId: 5, ...view }]) {
    throwsStoreError(() => store.projectPaths(bad as never), "InvalidArgument");
  }
});

test("a repository root added by path reports its unclaimed remote, which project add then claims", (t) => {
  // A path alias alone leaves the remote free: another clone registered with project add would become a new project
  // and take this checkout with it, because the git alias is looked up first.
  const { store, work } = setUp(t);
  const notes = store.addProject({ root: dirAt(work, "notes"), ...human }).projectId;
  const tool = makeRepo(dirAt(work, "tool"), "git@github.com:Example/Tool.git");
  assert.deepEqual(store.addProjectPath({ projectId: notes, path: tool, ...view, ...human }), {
    projectId: notes,
    path: tool,
    changed: true,
    unclaimedRemote: "github.com/Example/Tool",
  });
  // project add in that checkout claims the remote for the same project, so a second clone joins it.
  assert.deepEqual(store.addProject({ root: tool, ...human }), {
    projectId: notes,
    created: false,
    aliasesAdded: [{ type: "git", value: "github.com/Example/Tool" }],
  });
  const clone = makeRepo(dirAt(work, "tool-clone"), "https://github.com/Example/Tool");
  assert.equal(store.addProject({ root: clone, ...human }).projectId, notes);
  assert.equal(store.resolveProject({ cwd: tool, ...view })?.via, "git");
  assert.equal(
    store.addProjectPath({ projectId: notes, path: tool, ...view, ...human }).unclaimedRemote,
    null,
    "a claimed remote is not reported",
  );
});

test("a project visible only in a higher view gets its paths at that tier", (t) => {
  const { home, store, work } = setUp(t);
  const journal = openJournal(t, home);
  const projectId = newProjectId();
  const event = { scope: `project:${projectId}`, stream: "registry", subject: projectId, ...human } as const;
  store.append({ ...event, tier: "personal", kind: "project.put", payload: { name: "Private" } });
  const dir = dirAt(work, "private");
  rejects(() => store.addProjectPath({ projectId, path: dir, maxTier: "open", ...human }), projectId);
  throwsStoreError(() => store.projectPaths({ projectId, maxTier: "open" }), "InvalidArgument");
  store.addProjectPath({ projectId, path: dir, maxTier: "personal", ...human });
  assert.equal(allRows(journal).at(-1)?.tier, "personal");
  assert.equal(store.resolveProject({ cwd: dir, maxTier: "open" }), null);
  assert.equal(store.resolveProject({ cwd: dir, maxTier: "personal" })?.projectId, projectId);
  rejects(() => store.removeProjectPath({ projectId, path: dir, maxTier: "open", ...human }), projectId);
  store.removeProjectPath({ projectId, path: dir, maxTier: "personal", ...human });
  assert.deepEqual([allRows(journal).at(-1)?.kind, allRows(journal).at(-1)?.tier], ["project.unalias", "personal"]);
  assert.equal(store.resolveProject({ cwd: dir, maxTier: "personal" }), null);
});
