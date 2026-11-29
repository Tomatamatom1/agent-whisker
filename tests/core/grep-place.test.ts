// Regression tests for grep's place (`at`, `homeDir`) in core: a project document found under the checkout the project
// was resolved at even when that checkout is no registered path of it (the query's root field), a stored location that
// is not absolute on this platform is no place here, and the boundary of the view (project, deleted, tier, closed
// location) that the root does not move. Everything is made up in temporary directories: repositories are a fake .git
// directory with a remote, and a location no ingest would write is appended to the journal as an ordinary event.
// Starts no child processes.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { type TestContext, test } from "node:test";
import type { GrepQuery } from "../../packages/core/src/grep.ts";
import type { Tier } from "../../packages/core/src/ids.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { assertExit, cli, dirAt as cliDirAt, hostTracker, memoryKeyStore, tempRoot } from "../cli/cli-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import { setupSearch } from "./search-helpers.ts";

/** The query field that carries the root the project was resolved at. */
const ROOT_FIELD = "root";

const human = { actor: "human", entry: "test" } as const;

/** Creates a directory and its parents and returns its path. */
function dirAt(...parts: string[]): string {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

/** Writes dir/.git/config with an origin remote, and returns dir. Git is never run. */
function makeRepo(dir: string, url: string): string {
  dirAt(dir, ".git");
  writeFileSync(join(dir, ".git", "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n`);
  return dir;
}

/** Writes a file with its folders and returns its path. */
function fileAt(path: string, text: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** A store, a real temporary directory under it, and the home directory ingest resolves `~/` against. */
function setUp(t: TestContext): { store: Store; work: string; home: string } {
  const { dir, store } = setupSearch(t);
  const home = realpathSync(dir);
  return { store, work: dirAt(home, "work"), home };
}

/** Registers a project at a new repository with the given remote and returns its id, scope and root. */
function register(store: Store, work: string, name: string, url: string) {
  const root = makeRepo(dirAt(work, name), url);
  const { projectId } = store.addProject({ root, name, ...human });
  return { projectId, scope: `project:${projectId}`, root };
}

/** Ingests a project document from a checkout that resolves to the project and returns its id. */
function putFrom(
  store: Store,
  home: string,
  scope: string,
  checkout: string,
  source: string,
  tier: Tier = "open",
): string {
  const path = fileAt(join(checkout, source), `# ${source}\n\nthe heron of ${source}\n`);
  return store.ingestFile({ scope, tier, path, entry: "test" }, { homeDir: home }).docId;
}

/** The ids of the documents grep selects for the place, sorted. */
function placed(store: Store, home: string, query: Partial<GrepQuery> & { scopes: string[]; at: string }): string[] {
  return store
    .grep({ maxTier: "open", pattern: "heron", homeDir: home, ...query })
    .documents.map((d) => d.docId)
    .sort();
}

// 1. a checkout the project was resolved at, which is no registered path ----------------------------------------------------------

test("place: a checkout that resolves to the project without being a registered path of it holds its documents", (t) => {
  const { store, work, home } = setUp(t);
  const url = "https://example.com/team/app.git";
  const app = register(store, work, "app", url);
  const second = makeRepo(dirAt(work, "app-second"), url);
  assert.equal(store.resolveProject({ cwd: second, maxTier: "open" })?.projectId, app.projectId);
  assert.equal(store.resolveProject({ cwd: second, maxTier: "open" })?.root, second);
  assert.ok(
    !store.projectPaths({ projectId: app.projectId, maxTier: "open" }).paths.some((p) => p.path === second),
    "the second checkout is no registered path",
  );
  const doc = putFrom(store, home, app.scope, second, "docs/w.md");
  const scopes = ["user", app.scope];
  for (const [what, at] of [
    ["the file", join(second, "docs", "w.md")],
    ["the folder holding it", join(second, "docs")],
    ["the checkout itself", second],
  ] as const) {
    assert.deepEqual(placed(store, home, { scopes, at, [ROOT_FIELD]: second }), [doc], `with the root: ${what}`);
    assert.deepEqual(placed(store, home, { scopes, at }), [], `without the root: ${what}`);
  }
});

// 2. a stored location that is not absolute on this platform ------------------------------------------------------------------------

test("place: a stored drive-letter or UNC path is no place under the working directory or any ancestor of it", (t) => {
  if (process.platform === "win32") {
    t.skip("a drive-letter and a UNC path are absolute on Windows, so they are places there");
    return;
  }
  const { store, home } = setUp(t);
  const device = store.identity().deviceId;
  const relocate = (docId: string, path: string): void => {
    const opened = store.state.document({ scope: "user", docId, maxTier: "open" })?.locations[0];
    assert.ok(opened !== undefined);
    const append = (kind: string, payload: Record<string, unknown>) =>
      store.append({
        scope: "user",
        tier: "open",
        stream: "library",
        kind,
        subject: docId,
        actor: "human",
        entry: "test",
        payload,
      });
    append("doc.unlocate", { location: { device: opened.device, path: opened.path }, closes: [opened.sinceSeq] });
    append("doc.locate", {
      location: { device, path },
      volume: path.startsWith("\\\\") ? "\\\\server\\share\\" : "C:\\",
    });
  };
  const ingest = (name: string): string =>
    store.ingestFile(
      {
        scope: "user",
        tier: "open",
        path: fileAt(join(home, "notes", `${name}.md`), `the heron of ${name}\n`),
        entry: "test",
      },
      { homeDir: home },
    ).docId;
  const drive = ingest("drive");
  const unc = ingest("unc");
  const control = ingest("control");
  const cwd = realpathSync(process.cwd());
  relocate(drive, "C:\\Users\\me\\w.md");
  relocate(unc, "\\\\server\\share\\w.md");
  relocate(control, join(cwd, "zz-grep-place-control.md"));
  const ancestors: string[] = [];
  for (let dir = cwd; ; dir = dirname(dir)) {
    ancestors.push(dir);
    if (dir === parse(dir).root) break;
  }
  assert.ok(ancestors.includes("/"));
  for (const at of ancestors) {
    assert.deepEqual(
      placed(store, home, { scopes: ["user"], at }),
      [control],
      `at ${at}: only the document at a real absolute path under it`,
    );
  }
});

// 3. the view's boundary is the root's no more ------------------------------------------------------------------------------------

test("place: the root moves no boundary of the view (project, deleted, tier, closed location)", (t) => {
  const { store, work, home } = setUp(t);
  const url = "https://example.com/team/app.git";
  const app = register(store, work, "app", url);
  const other = register(store, work, "other", "https://example.com/team/other.git");
  const second = makeRepo(dirAt(work, "app-second"), url);
  const scopes = ["user", app.scope];
  const query = { scopes, at: second, [ROOT_FIELD]: second };

  const live = putFrom(store, home, app.scope, second, "docs/live.md");
  assert.deepEqual(placed(store, home, query), [live], "control: the live document is selected");

  // A document of another registered project, whose file lies under a place that contains it.
  const foreign = putFrom(store, home, other.scope, other.root, "docs/foreign.md");
  assert.deepEqual(placed(store, home, { scopes, at: work, [ROOT_FIELD]: second }), [live], "another project");
  assert.ok(foreign.length > 0);

  // A deleted document.
  const gone = putFrom(store, home, app.scope, second, "docs/gone.md");
  assert.deepEqual(placed(store, home, query), [gone, live].sort(), "control: before the deletion");
  store.setDocumentDeleted({ scope: app.scope, docId: gone, maxTier: "open", deleted: true, ...human });
  assert.deepEqual(placed(store, home, query), [live], "a deleted document");

  // A document above maxTier.
  const secret = putFrom(store, home, app.scope, second, "docs/secret.md", "personal");
  assert.deepEqual(placed(store, home, query), [live], "above maxTier");
  assert.deepEqual(
    placed(store, home, { ...query, maxTier: "personal" }),
    [live, secret].sort(),
    "control: visible at personal",
  );

  // A document whose location was closed.
  const closed = putFrom(store, home, app.scope, second, "docs/closed.md");
  assert.deepEqual(placed(store, home, query), [closed, live].sort(), "control: before the location is closed");
  const opened = store.state.document({ scope: app.scope, docId: closed, maxTier: "open" })?.locations[0];
  assert.ok(opened !== undefined);
  store.append({
    scope: app.scope,
    tier: "open",
    stream: "library",
    kind: "doc.unlocate",
    subject: closed,
    actor: "human",
    entry: "test",
    payload: { location: { device: opened.device, path: opened.path }, closes: [opened.sinceSeq] },
  });
  assert.deepEqual(placed(store, home, query), [live], "a closed location");
});

// An empty path argument ---------------------------------------------------------------------------------------------------------

test('agent-whisker grep <pattern> "" (an empty path argument) is a usage error', async (t) => {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = cliDirAt(root, "home");
  const host = hosts.host({ homeDir, env: { AGENT_WHISKER_RERANK: "off" } });
  const run = (args: readonly string[]) =>
    cli(host, ["--cwd", homeDir, ...args], { observers: observersFor(t), keyStore: memoryKeyStore() });
  assertExit(await run(["init"]), 0, "init");
  const empty = await run(["grep", "heron", ""]);
  assertExit(empty, 2, "grep heron ''");
  assert.equal(empty.stdout, "");
  hosts.assertAll();
});
