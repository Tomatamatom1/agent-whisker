// Regression tests for the grep command's argument handling, through runCli with a fake Host: how the path argument is
// taken (as the file system resolves it, then as the place the documents' files are at or under), the single -e, a
// pattern that is itself a global option, and the bound on context lines.
// Everything is made up in temporary directories: notes under a fake home, a made-up project with a fake .git, and
// symbolic links created inside the same temporary root. Starts no child processes.
import assert from "node:assert/strict";
import { existsSync, symlinkSync } from "node:fs";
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

type Found = { documents: { scope: string; source: string }[]; searched: number };

/** An initialised home and a runner for the grep command with --cwd. */
async function setup(t: TestContext) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir, env: { AGENT_WHISKER_RERANK: "off" } });
  const home = join(homeDir, ".agent-whisker");
  const run = (cwd: string, args: readonly string[]): Promise<CliResult> =>
    baseCli(host, ["--cwd", cwd, ...args], { observers: observersFor(t), keyStore: memoryKeyStore() });
  assertExit(await run(homeDir, ["init"]), 0, "init");
  const withStore = <T>(fn: (store: Store) => T): T => {
    const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
    try {
      return fn(store);
    } finally {
      store.close();
    }
  };
  /** Ingests the user's files at paths (absolute) into the user scope. */
  const ingestUser = (...paths: string[]): void =>
    withStore((store) => {
      for (const path of paths) store.ingestFile({ scope: "user", tier: "open", path, entry: "test" }, { homeDir });
    });
  /** The sources and scopes grep --json lists for argv, from cwd. */
  const listed = async (cwd: string, argv: readonly string[]): Promise<string[]> => {
    const result = await run(cwd, ["--json", "grep", ...argv]);
    assertExit(result, 0, `grep ${argv.join(" ")}`);
    return (jsonOf(result) as Found).documents
      .map((d) => `${d.scope === "user" ? "user" : "project"}:${d.source}`)
      .sort();
  };
  return { root, homeDir, hosts, run, ingestUser, listed };
}

// 10. a path that exists is taken as the file system resolves it ---------------------------------------------------------------

test("grep: a path given in another case finds the documents under the folder the file system resolves it to", async (t) => {
  const { homeDir, ingestUser, listed, hosts } = await setup(t);
  ingestUser(
    fileAt(join(homeDir, "Notes", "a.md"), "a heron\n"),
    fileAt(join(homeDir, "Notes", "b.md"), "a heron too\n"),
  );
  fileAt(join(homeDir, "Other", "c.md"), "a heron elsewhere\n");
  ingestUser(join(homeDir, "Other", "c.md"));
  if (existsSync(join(homeDir, "notes")) === false) {
    t.skip("the temporary directory's file system is case-sensitive: `notes` does not name `Notes` here");
    return;
  }
  assert.deepEqual(await listed(homeDir, ["heron", "Notes"]), ["user:Notes/a.md", "user:Notes/b.md"], "the exact case");
  assert.deepEqual(await listed(homeDir, ["heron", "notes"]), ["user:Notes/a.md", "user:Notes/b.md"], "another case");
  assert.deepEqual(await listed(homeDir, ["heron", "NOTES/a.md"]), ["user:Notes/a.md"], "another case, one file");
  hosts.assertAll();
});

test("grep: a symbolic link to a folder, or to a file, is followed to the documents it leads to", async (t) => {
  const { homeDir, ingestUser, listed, hosts } = await setup(t);
  ingestUser(
    fileAt(join(homeDir, "real", "a.md"), "a heron\n"),
    fileAt(join(homeDir, "real", "b.md"), "a heron too\n"),
  );
  fileAt(join(homeDir, "other", "c.md"), "a heron elsewhere\n");
  ingestUser(join(homeDir, "other", "c.md"));
  symlinkSync(join(homeDir, "real"), join(homeDir, "link"));
  symlinkSync(join(homeDir, "real", "a.md"), join(homeDir, "link-a.md"));
  assert.deepEqual(await listed(homeDir, ["heron", "link"]), ["user:real/a.md", "user:real/b.md"], "a folder link");
  assert.deepEqual(
    await listed(homeDir, ["heron", join(homeDir, "link")]),
    ["user:real/a.md", "user:real/b.md"],
    "absolute",
  );
  assert.deepEqual(await listed(homeDir, ["heron", "link-a.md"]), ["user:real/a.md"], "a file link");
  hosts.assertAll();
});

// 11. inside a registered project ---------------------------------------------------------------------------------------------

test("grep: inside a project a path selects the documents whose files are there, whichever scope they are in", async (t) => {
  const { homeDir, run, ingestUser, listed, hosts } = await setup(t);
  const app = makeRepo(dirAt(homeDir, "code", "app"), "https://example.com/team/app.git");
  assertExit(await run(homeDir, ["project", "add", "--cwd", app]), 0, "project add");
  // Both documents are named docs/guide.md: relative to the project's root and relative to home.
  fileAt(join(app, "docs", "guide.md"), "# Guide\n\nthe heron of the project\n");
  fileAt(join(app, "docs", "extra.md"), "# Extra\n\nanother heron of the project\n");
  assertExit(await run(app, ["ingest", "docs"]), 0, "ingest project docs");
  ingestUser(fileAt(join(homeDir, "docs", "guide.md"), "# Guide\n\nthe heron of the user\n"));
  assert.equal(
    (await listed(app, ["heron"])).length,
    3,
    "premise: the project's two documents and the user's are all there",
  );
  const project = (name: string) => `project:docs/${name}.md`;

  assert.deepEqual(await listed(app, ["heron", "docs"]), [project("extra"), project("guide")], "a path under the root");
  assert.deepEqual(await listed(app, ["heron", join(app, "docs")]), [project("extra"), project("guide")], "absolute");
  assert.deepEqual(await listed(app, ["heron", join(app, "docs", "guide.md")]), [project("guide")], "one project file");
  assert.deepEqual(
    await listed(app, ["heron", join(homeDir, "docs")]),
    ["user:docs/guide.md"],
    "a path under home outside the project: the user's documents only",
  );
  assert.deepEqual(await listed(app, ["heron", join("..", "..", "docs")]), ["user:docs/guide.md"], "reached with ..");
  assert.deepEqual(
    await listed(app, ["heron", join(homeDir, "docs", "guide.md")]),
    ["user:docs/guide.md"],
    "one user file that has the same relative name as a project file",
  );
  assert.deepEqual(await listed(homeDir, ["heron", "docs"]), ["user:docs/guide.md"], "from home, outside the project");
  hosts.assertAll();
});

// 12. -e -------------------------------------------------------------------------------------------------------------------

test("grep: -e given twice is a usage error, and --regexp=--json searches for the text --json", async (t) => {
  const { homeDir, run, ingestUser, hosts } = await setup(t);
  ingestUser(fileAt(join(homeDir, "notes", "flags.md"), "run it with --json please\nnothing else\n"));
  const twice = await run(homeDir, ["grep", "-e", "a", "-e", "b"]);
  assertExit(twice, 2, "grep -e a -e b");
  assert.match(twice.stderr, /^error: Usage: /);
  assert.equal(twice.stdout, "");
  const literal = await run(homeDir, ["grep", "--regexp=--json"]);
  assertExit(literal, 0, "grep --regexp=--json");
  assert.match(
    literal.stdout,
    /^~\/notes\/flags\.md {2}\[do_[^\]]+\]\n1: run it with --json please\n\n1 line in 1 document \(1 searched\)\n$/,
  );
  hosts.assertAll();
});

// 13. context is bounded ---------------------------------------------------------------------------------------------------

test("grep: -C 21 is refused with the core's message, -C 20 works", async (t) => {
  const { homeDir, run, ingestUser, hosts } = await setup(t);
  ingestUser(fileAt(join(homeDir, "notes", "long.md"), `${"line\n".repeat(30)}needle\n${"line\n".repeat(30)}`));
  const refused = await run(homeDir, ["grep", "-C", "21", "needle"]);
  assert.notEqual(refused.code, 0, `a context of 21 is refused: ${refused.stdout}`);
  assert.match(refused.stderr, /^error: InvalidArgument: [^\n]*\b20\b/);
  assert.equal(refused.stdout, "");
  const accepted = await run(homeDir, ["--json", "grep", "-C", "20", "needle"]);
  assertExit(accepted, 0, "grep -C 20");
  const match = (jsonOf(accepted) as { documents: { matches: { before: string[]; after: string[] }[] }[] }).documents[0]
    ?.matches[0];
  assert.equal(match?.before.length, 20);
  assert.equal(match?.after.length, 20);
  hosts.assertAll();
});
