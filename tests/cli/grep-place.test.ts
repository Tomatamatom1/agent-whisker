// Regression tests for the positional path of grep as a place in the file system, through runCli with a fake Host:
// it selects the documents whose file is at or under that place, whatever their scope. Also `--folder`, which stays a
// folder as answers show a source, the line printed for a place with no documents, and a single -e for `sessions grep`.
// Everything is made up in temporary directories: notes under a fake home and a made-up project with a fake .git.
// Starts no child processes.
import assert from "node:assert/strict";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openStore, type Store } from "../../packages/core/src/index.ts";
import { observersFor } from "../core/observer-helpers.ts";
import {
  assertExit,
  cli as baseCli,
  type CliResult,
  dirAt,
  fileAt,
  hostTracker,
  jsonOf,
  makeRepo,
  memoryKeyStore,
  tempRoot,
} from "./cli-helpers.ts";

type Found = { documents: { scope: string; source: string }[] };

/**
 * A home with a project `app` registered under it. The project's own documents: docs/guide.md, docs/extra.md. The
 * user's documents: docs/other.md (home/docs), code/app/docs/mine.md (a user document inside the project's directory),
 * code/app/notes/mine.md, and notes/loose.md. Every text holds the word heron.
 */
async function setup(t: TestContext) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir, env: { AGENT_WHISKER_RERANK: "off" } });
  const home = join(homeDir, ".agent-whisker");
  const run = (cwd: string, args: readonly string[]): Promise<CliResult> =>
    baseCli(host, ["--cwd", cwd, ...args], { observers: observersFor(t), keyStore: memoryKeyStore() });
  assertExit(await run(homeDir, ["init"]), 0, "init");
  const app = makeRepo(dirAt(homeDir, "code", "app"), "https://example.com/team/app.git");
  assertExit(await run(homeDir, ["project", "add", "--cwd", app]), 0, "project add");
  fileAt(join(app, "docs", "guide.md"), "# Guide\n\nthe heron of the project\n");
  fileAt(join(app, "docs", "extra.md"), "# Extra\n\nanother heron of the project\n");
  assertExit(await run(app, ["ingest", "docs"]), 0, "ingest project docs");
  const store: Store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  try {
    for (const path of [
      fileAt(join(homeDir, "docs", "other.md"), "# Other\n\nthe heron of the user\n"),
      fileAt(join(app, "docs", "mine.md"), "# Mine\n\nthe heron kept by the user in the project\n"),
      fileAt(join(app, "notes", "mine.md"), "# Mine two\n\nthe heron kept by the user in the project\n"),
      fileAt(join(homeDir, "notes", "loose.md"), "# Loose\n\na loose heron\n"),
    ]) {
      store.ingestFile({ scope: "user", tier: "open", path, entry: "test" }, { homeDir });
    }
  } finally {
    store.close();
  }
  /** The scope kind and source of each document grep --json lists for argv from cwd, sorted. */
  const listed = async (cwd: string, argv: readonly string[]): Promise<string[]> => {
    const result = await run(cwd, ["--json", "grep", ...argv]);
    assertExit(result, 0, `grep ${argv.join(" ")}`);
    return (jsonOf(result) as Found).documents
      .map((d) => `${d.scope === "user" ? "user" : "project"}:${d.source}`)
      .sort();
  };
  return { root, homeDir, app, run, listed, hosts };
}

const PROJECT_DOCS = ["project:docs/extra.md", "project:docs/guide.md"];

// 10. a user's document inside a project's directory --------------------------------------------------------------------------

test("grep in a project: a user document inside the project's directory is found by its relative path", async (t) => {
  const { app, listed, hosts } = await setup(t);
  assert.deepEqual(await listed(app, ["heron", "notes/mine.md"]), ["user:code/app/notes/mine.md"]);
  hosts.assertAll();
});

test("grep in a project: a user document inside the project's directory is found by its absolute path", async (t) => {
  const { app, listed, hosts } = await setup(t);
  assert.deepEqual(await listed(app, ["heron", join(app, "notes", "mine.md")]), ["user:code/app/notes/mine.md"]);
  hosts.assertAll();
});

test("grep in a project: the directory that holds a user document finds it", async (t) => {
  const { app, listed, hosts } = await setup(t);
  assert.deepEqual(await listed(app, ["heron", "notes"]), ["user:code/app/notes/mine.md"]);
  assert.deepEqual(await listed(app, ["heron", join(app, "notes")]), ["user:code/app/notes/mine.md"]);
  hosts.assertAll();
});

test("grep in a project: a directory finds the project's own documents and the user's documents in it", async (t) => {
  const { app, listed, hosts } = await setup(t);
  const expected = [...PROJECT_DOCS, "user:code/app/docs/mine.md"].sort();
  assert.deepEqual(await listed(app, ["heron", "docs"]), expected, "relative");
  assert.deepEqual(await listed(app, ["heron", join(app, "docs")]), expected, "absolute");
  hosts.assertAll();
});

// 11. ~ -------------------------------------------------------------------------------------------------------------------------

test("grep ~ from a project inside home searches everything under home, the project's documents included", async (t) => {
  const { app, listed, hosts } = await setup(t);
  assert.deepEqual(
    await listed(app, ["heron", "~"]),
    [
      ...PROJECT_DOCS,
      "user:code/app/docs/mine.md",
      "user:code/app/notes/mine.md",
      "user:docs/other.md",
      "user:notes/loose.md",
    ].sort(),
  );
  hosts.assertAll();
});

// 12. a literal ~/docs ------------------------------------------------------------------------------------------------------

test("grep with a literal ~/docs from inside a project means the home directory's docs", async (t) => {
  const { app, listed, hosts } = await setup(t);
  assert.deepEqual(await listed(app, ["heron", "~/docs"]), ["user:docs/other.md"]);
  hosts.assertAll();
});

// 13. --folder keeps its meaning ----------------------------------------------------------------------------------------------

test("grep --folder is a folder as answers show a source, matched across the view", async (t) => {
  const { app, listed, hosts } = await setup(t);
  assert.deepEqual(
    await listed(app, ["--folder", "docs", "heron"]),
    [...PROJECT_DOCS, "user:docs/other.md"].sort(),
    "docs: the project's source form and the user's home-relative form",
  );
  assert.deepEqual(await listed(app, ["--folder", "code/app/docs", "heron"]), ["user:code/app/docs/mine.md"]);
  assert.deepEqual(await listed(app, ["--folder", "docs/guide.md", "heron"]), ["project:docs/guide.md"]);
  hosts.assertAll();
});

// 14. a path that does not exist, whose parent does ---------------------------------------------------------------------------

test("grep: a deleted file under a real folder prints the no-documents line and exits 0", async (t) => {
  const { homeDir, run, hosts } = await setup(t);
  const gone = await run(homeDir, ["grep", "heron", "notes/gone.md"]);
  assertExit(gone, 0, "grep heron notes/gone.md");
  assert.equal(gone.stdout, "no documents at notes/gone.md; without a path the whole library is searched\n");
  const absolute = join(homeDir, "notes", "gone.md");
  const again = await run(homeDir, ["grep", "heron", absolute]);
  assertExit(again, 0, "grep heron <absolute gone>");
  assert.equal(again.stdout, `no documents at ${absolute}; without a path the whole library is searched\n`);
  hosts.assertAll();
});

test("grep: a deleted file under a real folder with --kind names the kind", async (t) => {
  const { homeDir, run, hosts } = await setup(t);
  const gone = await run(homeDir, ["grep", "--kind", "note", "heron", "notes/gone.md"]);
  assertExit(gone, 0, "grep --kind note heron notes/gone.md");
  assert.equal(
    gone.stdout,
    "no documents of kind note at notes/gone.md; without a path the whole library is searched\n",
  );
  hosts.assertAll();
});

// 15. sessions grep takes one -e -------------------------------------------------------------------------------------------------

test("sessions grep -e a -e b is a usage error", async (t) => {
  const { homeDir, run, hosts } = await setup(t);
  const twice = await run(homeDir, ["sessions", "grep", "-e", "a", "-e", "b"]);
  assertExit(twice, 2, "sessions grep -e a -e b");
  assert.match(twice.stderr, /^error: Usage: /);
  assert.equal(twice.stdout, "");
  hosts.assertAll();
});
