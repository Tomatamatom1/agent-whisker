// CLI skeleton tests: general usage, exit codes, project resolution, catalog and section reads. Implemented in
// packages/cli/src/: run.ts (runCli), command.ts (the contract and error lines) and the commands under commands/.
//
// Every command in the command table goes through the same usage checks; project, read and catalog also have
// their results tested. Read-only commands must not run a whole-store integrity check implicitly, so that a search
// does not pay for a full-store scan every time.
//
// Never touches the real environment: the fakeHost home is a directory under the system temp directory (tempRoot in
// cli-helpers.ts) and env is empty; runCli always gets an in-memory fake KeyStore. Repositories are hand-made
// .git/config files; git is never run. No child process is spawned. Each test ends with assertConfined, asserting
// that the data directory is under the temp directory and that no command was called (none of these commands runs
// other commands).
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { commands } from "../../packages/cli/src/commands/index.ts";
import type { Command } from "../../packages/cli/src/index.ts";
import { openStore, type Store } from "../../packages/core/src/index.ts";
import { fakeHost } from "../helpers/fake-host.ts";
import {
  assertConfined,
  assertExit,
  cli,
  dirAt,
  fileAt,
  hostTracker,
  jsonOf,
  makeRepo,
  memoryKeyStore,
  tempRoot,
} from "./cli-helpers.ts";

/**
 * A failed call's stdout: with --json (code given), one line `{ schema: 1, error: { code, message } }`; without it
 * (code null), nothing.
 */
function assertJsonError(stdout: string, code: string | null): void {
  if (code === null) {
    assert.equal(stdout, "");
    return;
  }
  assert.ok(stdout.endsWith("\n") && !stdout.slice(0, -1).includes("\n"), `one line: ${stdout}`);
  const value = JSON.parse(stdout);
  assert.deepEqual(Object.keys(value), ["schema", "error"]);
  assert.equal(value.schema, 1);
  assert.equal(value.error.code, code);
  assert.equal(typeof value.error.message, "string");
}

// ---------------------------------------------------------------------------
// Usage notation (the Command.usage convention in command.ts)
// ---------------------------------------------------------------------------

/**
 * Builds, from one usage line, a set of arguments that passes the usage check, following the Command.usage notation:
 * literal words (subcommands, and options a form requires) are copied, `a|b` takes the first, `<x>` and `<x>…` become one sample value, and `[…]`
 * is skipped entirely. Returns the arguments after `agent-whisker`, including the command name. That way, commands added
 * to the table later are covered by the first test automatically, without changing the test.
 */
function sampleArgv(command: Command, line: string): string[] {
  const prefix = `agent-whisker ${command.name}`;
  assert.ok(
    line === prefix || line.startsWith(`${prefix} `),
    `usage line of ${command.name} must start with "${prefix}"`,
  );
  const argv = [command.name];
  let depth = 0;
  let word = "";
  const flush = () => {
    if (word === "") return;
    if (word.startsWith("<")) {
      assert.match(word, /^<[^<> ]+>…?$/, `placeholder ${word} in the usage of ${command.name}`);
      argv.push("sample");
    } else {
      assert.match(
        word,
        /^(--)?[a-z][a-z0-9-]*(\|[a-z][a-z0-9-]*)*$/,
        `literal ${word} in the usage of ${command.name}`,
      );
      argv.push(word.split("|")[0] ?? word);
    }
    word = "";
  };
  for (const char of line.slice(prefix.length)) {
    if (char === "[") {
      flush();
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      assert.ok(depth >= 0, `unbalanced brackets in the usage of ${command.name}`);
    } else if (depth > 0) {
      // Skip the entire optional part.
    } else if (char === " ") flush();
    else word += char;
  }
  flush();
  assert.equal(depth, 0, `unbalanced brackets in the usage of ${command.name}`);
  return argv;
}

/** Each line of a command's usage. */
function usageLines(command: Command): string[] {
  const lines = command.usage.split("\n");
  assert.ok(
    lines.length >= 1 && lines.every((line) => line.trim() === line && line !== ""),
    `usage of ${command.name}`,
  );
  return lines;
}

/** Error line format (the last general rule): `error: <code>: <message>`, on one line. */
const USAGE_LINE = /^error: Usage: [^\n]+\n/;
test("global version and help work without a data directory; invalid hook configuration stays quiet", async (t) => {
  const host = fakeHost({ homeDir: tempRoot(t), env: { AGENT_WHISKER_HOME: "relative" } });
  for (const flag of ["version", "--version", "-V"]) {
    const result = await cli(host, ["--json", flag]);
    assertExit(result, 0, flag);
    assert.equal(JSON.parse(result.stdout).node, host.nodeVersion);
  }
  for (const flag of ["--help", "-h"]) {
    assert.match((await cli(host, [flag])).stdout, /commands:/);
    for (const name of ["search", "sessions"]) assert.match((await cli(host, [flag, name])).stdout, /1024 UTF-8 bytes/);
  }
  assert.match((await cli(host, ["help", "frobnicate"])).stderr, /unknown command 'frobnicate'/);
  const hook = await cli(host, ["nudge", "--from-herdr"]);
  assert.deepEqual([hook.code, hook.stdout, hook.stderr], [0, "", ""]);
  assert.match((await cli(host, ["nudge"])).stdout, /could not nudge the service/);
});

const NOT_A_STORE = /^error: NotAStore: [^\n]+\nrun: agent-whisker init\n$/;

// Guards exit codes and error lines across every command and every usage line in the command table (arguments that
// pass the usage check are built from the Command.usage notation): an unknown option is 2, followed by the command's
// usage; a needsStore command on a nonexistent data directory is 3 (`run: agent-whisker init`) and does not create it;
// an unknown command is 2; no command, help and --help are 0 and list every summary. Commands added to the table
// later are covered by this test automatically.
test("every command reports usage errors with exit code 2 and an uninitialised home with 3", async (t: TestContext) => {
  const root = tempRoot(t);
  const host = fakeHost({ homeDir: dirAt(root, "home") });
  const home = join(root, "home", ".agent-whisker");
  const keyStore = memoryKeyStore();

  // The table is sorted by name with no duplicates, and all basic commands are present. New commands also go through
  // the loop below.
  const names = commands.map((command) => command.name);
  assert.deepEqual(names, [...names].sort(), "the command table is sorted by name");
  assert.equal(new Set(names).size, names.length, "command names are unique");
  for (const name of ["catalog", "extract", "ingest", "init", "project", "read", "version"]) {
    assert.ok(names.includes(name), `${name} is in the table`);
  }

  for (const command of commands) {
    assert.match(command.name, /^[a-z][a-z0-9-]*$/);
    assert.ok(command.summary.length > 0 && !command.summary.includes("\n"), `summary of ${command.name} is one line`);
    for (const line of usageLines(command)) {
      const argv = sampleArgv(command, line);

      // Unknown option: 2, the error line is followed by the command's usage; stdout is empty, or with --json the error
      // object; no data directory is created.
      for (const extra of [["--no-such-option"], ["--json", "--no-such-option"]]) {
        const bad = await cli(host, [...argv, ...extra], { keyStore });
        assertExit(bad, 2, `${argv.join(" ")} ${extra.join(" ")}`);
        assert.match(bad.stderr, USAGE_LINE, `the error line of ${argv.join(" ")}`);
        assert.ok(bad.stderr.includes("--no-such-option"), `the error names the option: ${bad.stderr}`);
        assert.ok(bad.stderr.includes(line), `the usage of ${command.name} follows the error line: ${bad.stderr}`);
        assertJsonError(bad.stdout, extra.includes("--json") ? "Usage" : null);
        assert.equal(existsSync(home), false, `${argv.join(" ")} created the data directory`);
      }

      // Commands that need a data directory: 3 on a nonexistent one, with `run: agent-whisker init` on stderr; with
      // --json the error object on stdout as well.
      if (command.needsStore) {
        for (const extra of [[], ["--json"]]) {
          const missing = await cli(host, [...argv, ...extra], { keyStore });
          assertExit(missing, 3, `${argv.join(" ")} ${extra.join(" ")} on an uninitialised home`);
          assert.match(missing.stderr, NOT_A_STORE);
          assertJsonError(missing.stdout, extra.includes("--json") ? "NotAStore" : null);
          assert.equal(existsSync(home), false, `${argv.join(" ")} created the data directory`);
        }
      }
    }
  }

  // General options may come before the command name and go through the same usage checks.
  const before = await cli(host, ["--json", "--cwd", root, "catalog"], { keyStore });
  assertExit(before, 3, "--json --cwd <dir> catalog");
  assert.match(before.stderr, NOT_A_STORE);
  assertJsonError(before.stdout, "NotAStore");
  // A usage error found before the command name still answers --json.
  const early = await cli(host, ["--json", "--no-such-option", "catalog"], { keyStore });
  assertExit(early, 2, "--json --no-such-option catalog");
  assertJsonError(early.stdout, "Usage");
  const missingCwd = await cli(host, ["catalog", "--cwd"], { keyStore });
  assertExit(missingCwd, 2, "--cwd without a directory");
  assert.match(missingCwd.stderr, USAGE_LINE);
  const jsonWithValue = await cli(host, ["catalog", "--json=yes"], { keyStore });
  assertExit(jsonWithValue, 2, "--json=yes");

  // Removed review command: 2. Unknown option before the command name: 2.
  const review = await cli(host, ["review"], { keyStore });
  assertExit(review, 2, "review");
  assert.match(review.stderr, /^error: Usage: unknown command 'review'\n/);
  const unknownOption = await cli(host, ["--no-such-option", "catalog"], { keyStore });
  assertExit(unknownOption, 2, "an unknown option before the command");
  assert.match(unknownOption.stderr, USAGE_LINE);

  // No command, help, --help: 0, listing every command's summary.
  for (const argv of [[], ["help"], ["--help"]]) {
    const help = await cli(host, argv, { keyStore });
    assertExit(help, 0, `agent-whisker ${argv.join(" ")}`);
    assert.equal(help.stderr, "");
    assert.doesNotMatch(help.stdout, /\breview\b/);
    for (const command of commands) {
      assert.ok(help.stdout.includes(command.name), `help lists ${command.name}`);
      assert.ok(help.stdout.includes(command.summary), `help lists the summary of ${command.name}`);
    }
  }
  // A command's --help: 0, prints that command's usage without running it (no 3 even without a data directory).
  const commandHelp = await cli(host, ["catalog", "--help"], { keyStore });
  assertExit(commandHelp, 0, "catalog --help");
  assert.ok(commandHelp.stdout.includes("agent-whisker catalog"));

  // version needs no data directory.
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "../../packages/cli/package.json"), "utf8"));
  const version = await cli(host, ["version", "--json"], { keyStore });
  assertExit(version, 0, "version --json");
  assert.deepEqual(jsonOf(version), { version: manifest.version, node: host.nodeVersion });
  const versionText = await cli(host, ["version"], { keyStore });
  assertExit(versionText, 0, "version");
  assert.equal(versionText.stdout, `agent-whisker ${manifest.version} (node ${host.nodeVersion})\n`);
  assert.equal(existsSync(home), false);

  // None of these calls touched private-key storage or ran any command.
  assert.deepEqual(keyStore.calls, []);
  assertConfined(host, root);
});

// ---------------------------------------------------------------------------
// project
// ---------------------------------------------------------------------------

/** An initialized home: root/home is the home directory and the data directory is root/home/.agent-whisker. */
async function initialised(
  t: TestContext,
): Promise<{ root: string; homeDir: string; home: string; hosts: ReturnType<typeof hostTracker> }> {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir });
  const result = await cli(host, ["init"], { keyStore: memoryKeyStore() });
  assertExit(result, 0, "init");
  return { root, homeDir, home: join(homeDir, ".agent-whisker"), hosts };
}

/** Reads the data directory through the test's own handle and closes it afterwards. */
function withStore<T>(home: string, fn: (store: Store) => T): T {
  const store = openStore({ home, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

// Guards the three project rows of the command table: add without a directory uses the root of the repository
// containing the working directory (the working directory itself when outside a repository), with actor human and
// entry cli, and a second add writes nothing; list shows only ids and names; show reports which project the working
// directory maps to and through which kind of alias, exiting with 0 even when none is found.
test("document removal is reversible, scoped, and does not rewrite the source", async (t: TestContext) => {
  const { homeDir, home, hosts } = await initialised(t);
  const host = hosts.host({ homeDir });
  const app = dirAt(homeDir, "work");
  const note = fileAt(join(app, "note.md"), "# Durable note\n\nThe blue lighthouse is visible.\n");
  assertExit(await cli(host, ["project", "add", "--cwd", app]), 0, "register project");
  assertExit(await cli(host, ["ingest", note, "--scope", "user", "--tier", "personal", "--cwd", app]), 0, "ingest");
  const userView = { scope: "user", maxTier: "personal" } as const;
  const [doc] = withStore(home, (store) => store.state.documents(userView));
  assert.ok(doc);
  await cli(host, ["index", "--cwd", app]);
  const run = (sub: string, ...opts: string[]) => cli(host, ["document", sub, doc.docId, ...opts, "--cwd", app]);
  assertExit(await run("remove"), 1, "wrong scope");
  assertExit(await run("remove", "--scope", "user"), 0, "remove");
  assert.deepEqual(jsonOf(await run("remove", "--scope", "user", "--json")), {
    documents: [{ docId: doc.docId, scope: "user", deleted: true, changed: false }],
  });
  assert.match((await cli(host, ["catalog", "--cwd", app])).stdout, /no documents/);
  const search = async () =>
    (jsonOf(await cli(host, ["search", "lighthouse", "--no-rerank", "--json", "--cwd", app])) as { hits: unknown[] })
      .hits;
  assert.deepEqual(await search(), []);
  assert.match(readFileSync(note, "utf8"), /blue lighthouse/);
  // A read of the removed document, of any version, is refused with the command that restores it.
  const read = (...opts: string[]) => cli(host, ["read", doc.docId, ...opts, "--cwd", app]);
  for (const opts of [[], ["--version", doc.currentVersion ?? ""]]) {
    const refused = await read(...opts);
    assertExit(refused, 1, `read ${opts.join(" ")} of a removed document`);
    assert.equal(
      refused.stderr,
      `error: NoSuchDocument: document ${doc.docId} is removed; restore it with: agent-whisker document restore ${doc.docId} --scope user\n`,
    );
  }
  assertExit(await cli(host, ["ingest", note, "--scope", "user", "--tier", "personal", "--cwd", app]), 0, "reingest");
  assert.deepEqual(await search(), []);
  assertExit(await run("restore", "--scope", "user"), 0, "restore");
  assert.ok((await search()).length > 0);
  assert.match((await read()).stdout, /blue lighthouse/);
  const current = withStore(home, (store) => store.state.document({ ...userView, docId: doc.docId }));
  assert.equal(current?.currentVersion, doc.currentVersion);
  hosts.assertAll();
});

test("document remove and restore take several ids, in one call, and stop at the first that fails", async (t: TestContext) => {
  const { homeDir, home, hosts } = await initialised(t);
  const host = hosts.host({ homeDir });
  for (const name of ["a", "b"]) fileAt(join(homeDir, "notes", `${name}.md`), `# Note ${name}\n`);
  assertExit(await cli(host, ["ingest", join(homeDir, "notes"), "--scope", "user"]), 0, "ingest");
  const view = { scope: "user", maxTier: "personal" } as const;
  const ids = withStore(home, (store) => store.state.documents(view).map((doc) => doc.docId));
  assert.equal(ids.length, 2);
  const removed = jsonOf(await cli(host, ["document", "remove", ...ids, "--scope", "user", "--json"])) as {
    documents: { docId: string; deleted: boolean; changed: boolean }[];
  };
  assert.deepEqual(
    removed.documents.map((doc) => [doc.docId, doc.deleted, doc.changed]),
    ids.map((id) => [id, true, true]),
  );
  const failed = await cli(host, [
    "document",
    "restore",
    ids[0] ?? "",
    `do_${"A".repeat(22)}`,
    "--scope",
    "user",
    "--json",
  ]);
  assertExit(failed, 1, "restore with an unknown id");
  assert.equal(JSON.parse(failed.stdout).error.code, "NoSuchDocument");
  assert.deepEqual(
    withStore(home, (store) => store.state.documents(view).map((doc) => doc.docId)),
    [ids[0]],
    "the id before the failing one is restored",
  );
  hosts.assertAll();
});

test("deregistering a project hides its aliases without erasing its library", async (t: TestContext) => {
  const { homeDir, home, hosts } = await initialised(t);
  const host = hosts.host({ homeDir });
  const remote = "git@github.com:Example/Archive.git";
  const app = makeRepo(dirAt(homeDir, "first"), remote);
  const otherCheckout = makeRepo(dirAt(homeDir, "second"), remote);
  const run = (cwd: string, ...args: string[]) => cli(host, [...args, "--cwd", cwd]);
  const add = await run(app, "project", "add", "--json");
  const { projectId } = jsonOf(add) as { projectId: string };
  assertExit(await run(otherCheckout, "project", "add"), 0, "register second checkout");
  const source = fileAt(join(app, "old.md"), "# Retained project note\n\nThe project records are kept.\n");
  assertExit(await run(app, "ingest", source), 0, "put a note in project scope");
  const remove = () => run(app, "project", "remove", projectId, "--json");
  assert.deepEqual(jsonOf(await remove()), { projectId, removed: true, changed: true });
  assert.deepEqual(jsonOf(await remove()), { projectId, removed: true, changed: false });
  assert.deepEqual(jsonOf(await run(app, "project", "list", "--json")), { projects: [] });
  assert.deepEqual(jsonOf(await run(app, "project", "list", "--removed", "--json")), {
    projects: [{ projectId, name: "first" }],
  });
  assert.deepEqual(jsonOf(await run(otherCheckout, "project", "show", "--json")), {
    cwd: otherCheckout,
    project: null,
  });
  assert.match((await run(otherCheckout, "project", "add")).stderr, /project restore/);
  assert.match((await run(app, "catalog")).stdout, /no documents/);
  const docs = withStore(home, (store) =>
    store.state.documents({ scope: `project:${projectId}`, maxTier: "personal" }),
  );
  assert.equal(docs.length, 1);
  rmSync(join(home, "derived", "state.db"));
  assert.deepEqual(jsonOf(await run(app, "project", "list", "--removed", "--json")), {
    projects: [{ projectId, name: "first" }],
  });
  assertExit(await run(otherCheckout, "project", "restore", projectId), 0, "restore same project and aliases");
  assert.match((await run(otherCheckout, "catalog")).stdout, /Retained project note/);
  hosts.assertAll();
});

test("CLI and doctor report newer stores with a restart hint, not corruption", async (t: TestContext) => {
  const { homeDir, home, hosts } = await initialised(t);
  const host = hosts.host({ homeDir });
  const state = new DatabaseSync(join(home, "derived", "state.db"));
  state.exec("PRAGMA user_version = 6");
  state.close();
  const result = await cli(host, ["project", "list"]);
  assertExit(result, 1, "newer store");
  assert.match(result.stderr, /StoreTooNew:.*on-disk v6, this process supports v5.*restart/i);
  const doctor = await cli(host, ["doctor"]);
  assertExit(doctor, 1, "doctor newer store");
  assert.match(doctor.stdout + doctor.stderr, /StoreTooNew:.*restart/i);
});

// state.db is derived: one of an older version is rebuilt from the journal at open, so registered projects survive.
test("an older state database is rebuilt and keeps registered projects", async (t: TestContext) => {
  const { homeDir, home, hosts } = await initialised(t);
  const host = hosts.host({ homeDir });
  const app = dirAt(homeDir, "old-project");
  const add = await cli(host, ["project", "add", "--json", "--cwd", app]);
  const { projectId } = jsonOf(add) as { projectId: string };
  const state = new DatabaseSync(join(home, "derived", "state.db"));
  try {
    state.exec("ALTER TABLE projects DROP COLUMN removed; PRAGMA user_version = 1;");
  } finally {
    state.close();
  }
  assert.deepEqual(jsonOf(await cli(host, ["project", "list", "--json"])), {
    projects: [{ projectId, name: "old-project" }],
  });
  assertExit(await cli(host, ["project", "remove", projectId]), 0, "remove after the rebuild");
  assert.deepEqual(jsonOf(await cli(host, ["project", "list", "--json"])), { projects: [] });
  hosts.assertAll();
});

// derived/ can still hold the catalog cache an earlier version wrote: a SQLite file with that cache's application id
// and version and one saved batch. No code names the file, so nothing reads, lists or changes it: status and doctor's
// data directory item (which opens the store with the integrity check) report the store as usual, index, catalog and
// search work, and the file keeps its bytes.
test("a catalog cache file left in derived/ by an earlier version is ignored", async (t: TestContext) => {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  const host = hosts.host({ homeDir });
  const keyStore = memoryKeyStore();
  assertExit(await cli(host, ["init"], { keyStore }), 0, "init");
  const home = join(homeDir, ".agent-whisker");
  const note = fileAt(join(homeDir, "notes", "lantern.md"), "# Lantern notes\n\nHow the lantern was mended.\n");
  assertExit(await cli(host, ["ingest", note], { keyStore }), 0, "ingest");
  const stale = join(home, "derived", "catalog-cache.db");
  const cache = new DatabaseSync(stale);
  cache.exec(`CREATE TABLE snapshots(id TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
    INSERT INTO snapshots VALUES ('AAAAAAAAAAAAAAAAAAAAAA', 0, '{"documents":[]}');
    PRAGMA application_id = 1095975745;
    PRAGMA user_version = 2;`);
  cache.close();
  const bytes = readFileSync(stale);

  const status = jsonOf(await cli(host, ["status", "--json"])) as { initialised: boolean; error: unknown };
  assert.deepEqual([status.initialised, status.error], [true, null]);
  assertExit(await cli(host, ["index"]), 0, "index");
  const listed = jsonOf(await cli(host, ["catalog", "--json"])) as { documents: { title: string }[] };
  assert.deepEqual(
    listed.documents.map((doc) => doc.title),
    ["Lantern notes"],
  );
  const found = await cli(host, ["search", "lantern", "--json"]);
  assertExit(found, 0, "search");
  assert.equal((jsonOf(found) as { hits: unknown[] }).hits.length, 1);
  hosts.assertAll();
  const doctor = await cli(host, ["doctor", "--json"], { keyStore });
  const checks = (jsonOf(doctor) as { checks: { id: string; status: string; detail: string }[] }).checks;
  const store = checks.find((check) => check.id === "store");
  assert.equal(store?.status, "ok", JSON.stringify(store));
  assert.ok(readFileSync(stale).equals(bytes), "the file keeps its bytes");
});

test("project add, list and show report the project of the working directory", async (t: TestContext) => {
  const { root, homeDir, home, hosts } = await initialised(t);
  const host = hosts.host({ homeDir });
  const app = makeRepo(dirAt(homeDir, "code", "app"), "git@github.com:Owner/App.git");
  const src = dirAt(app, "src");

  // Before registering: show reports no project (exit code 0) and list is empty.
  const none = await cli(host, ["project", "show", "--json", "--cwd", src]);
  assertExit(none, 0, "project show before add");
  assert.deepEqual(jsonOf(none), { cwd: src, project: null });
  const noneText = await cli(host, ["project", "show", "--cwd", src]);
  assert.equal(noneText.stdout, `no project for ${src}\n`);
  assert.deepEqual(jsonOf(await cli(host, ["project", "list", "--json"])), { projects: [] });

  // project add without a directory: walks up from the working directory (a subdirectory of the repository) to the
  // repository root. Two aliases: git's normalized form and the root path.
  const added = await cli(host, ["project", "add", "--json", "--cwd", src]);
  assertExit(added, 0, "project add");
  const addedJson = jsonOf(added) as { projectId: string; created: boolean; aliasesAdded: unknown[] };
  assert.match(addedJson.projectId, /^p_[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(addedJson, {
    projectId: addedJson.projectId,
    created: true,
    aliasesAdded: [
      { type: "git", value: "github.com/Owner/App" },
      { type: "path", value: app },
    ],
  });
  const projectId = addedJson.projectId;
  // What was written to the journal, checked through the test's own handle: the project name defaults to the last
  // component of the root, and the project is found from a subdirectory through the git alias.
  withStore(home, (store) => {
    assert.deepEqual(store.state.projects({ maxTier: "personal" }), [
      { projectId, scope: `project:${projectId}`, name: "app" },
    ]);
    assert.deepEqual(store.resolveProject({ cwd: src, maxTier: "personal" }), {
      projectId,
      scope: `project:${projectId}`,
      root: app,
      via: "git",
    });
  });

  // Second add: writes nothing. Text output says it is already registered.
  const again = await cli(host, ["project", "add", "--cwd", src]);
  assertExit(again, 0, "project add again");
  assert.equal(again.stdout, `project ${projectId} (app) is already registered at ${app}\n`);
  assert.deepEqual(jsonOf(await cli(host, ["project", "add", "--json", "--cwd", app])), {
    projectId,
    created: false,
    aliasesAdded: [],
  });

  // A directory outside any repository: the root is the working directory and there is only a path alias; --name sets
  // the project name. A given directory is resolved relative to the working directory.
  const notes = dirAt(homeDir, "notes");
  const deep = dirAt(notes, "deep");
  const notesAdded = await cli(host, ["project", "add", "--name", "Notes", "--cwd", notes]);
  assertExit(notesAdded, 0, "project add outside a repository");
  const notesId = withStore(home, (store) => store.resolveProject({ cwd: notes, maxTier: "personal" })?.projectId);
  assert.ok(notesId !== undefined);
  assert.equal(notesAdded.stdout, `created project ${notesId} (Notes)\nadded alias path ${notes}\n`);
  const lib = makeRepo(dirAt(homeDir, "code", "lib"));
  const libAdded = await cli(host, ["project", "add", "../lib", "--json", "--cwd", app]);
  assertExit(libAdded, 0, "project add ../lib");
  assert.deepEqual((jsonOf(libAdded) as { aliasesAdded: unknown }).aliasesAdded, [{ type: "path", value: lib }]);

  // list: ids and names, ordered by scope (the order of state.projects).
  const listed = jsonOf(await cli(host, ["project", "list", "--json"])) as { projects: { projectId: string }[] };
  const expected = withStore(home, (store) =>
    store.state.projects({ maxTier: "personal" }).map(({ projectId, name }) => ({ projectId, name })),
  );
  assert.equal(expected.length, 3);
  assert.deepEqual(listed, { projects: expected });
  const listText = await cli(host, ["project", "list"]);
  assert.equal(listText.stdout, expected.map((project) => `${project.projectId}  ${project.name}\n`).join(""));

  // show: which project the working directory maps to and through which kind of alias.
  const shown = await cli(host, ["project", "show", "--json", "--cwd", src]);
  assertExit(shown, 0, "project show");
  assert.deepEqual(jsonOf(shown), {
    cwd: src,
    project: { projectId, scope: `project:${projectId}`, name: "app", root: app, via: "git" },
  });
  const shownText = await cli(host, ["project", "show", "--cwd", src]);
  assert.equal(shownText.stdout, `project ${projectId} (app) via git, root ${app}\n`);
  const deepShown = jsonOf(await cli(host, ["project", "show", "--json", "--cwd", deep])) as {
    project: { projectId: string; via: string; root: string };
  };
  assert.deepEqual(
    [deepShown.project.projectId, deepShown.project.via, deepShown.project.root],
    [notesId, "path", notes],
  );

  // Usage errors: no subcommand, unknown subcommand, extra arguments.
  for (const argv of [["project"], ["project", "frob"], ["project", "list", "extra"], ["project", "add", "a", "b"]]) {
    const bad = await cli(host, argv);
    assertExit(bad, 2, argv.join(" "));
    assert.match(bad.stderr, USAGE_LINE);
  }
  // The directory to register does not exist: core reports InvalidEvent, exit code 1.
  const missingDir = await cli(host, ["project", "add", join(root, "nowhere")]);
  assertExit(missingDir, 1, "project add <missing dir>");
  assert.match(missingDir.stderr, /^error: InvalidEvent: [^\n]+\n$/);

  hosts.assertAll();
});

// Guards the project path rows of the command table on the failure they exist for: a project registered under a
// path its directory no longer has is found from nowhere, and ingesting in the real directory silently goes to the
// user scope. Adding the real path makes the project's documents visible there and sends new ingests to the project
// (the moved file keeps its document id); the old path stays listed as stale until path remove takes it out.
test("project path add repairs a project registered under the wrong path", async (t: TestContext) => {
  const { homeDir, hosts } = await initialised(t);
  const host = hosts.host({ homeDir });
  const run = (cwd: string, ...args: string[]) => cli(host, [...args, "--cwd", cwd]);
  const wrong = dirAt(homeDir, "work", "reserch");
  const { projectId } = jsonOf(await run(wrong, "project", "add", "--name", "Research", "--json")) as {
    projectId: string;
  };
  fileAt(join(wrong, "plan.md"), "# Field plan\n\nThe heron survey starts in May.\n");
  const first = jsonOf(await run(wrong, "ingest", "plan.md", "--json")) as { files: { docId: string }[] };
  const docId = first.files[0]?.docId;
  assert.ok(docId !== undefined);
  const right = join(homeDir, "work", "research");
  renameSync(wrong, right);
  const heron = async () => {
    assertExit(await run(right, "index"), 0, "index");
    return (jsonOf(await run(right, "search", "heron", "--no-rerank", "--json")) as { hits: unknown[] }).hits;
  };
  const ingest = async (file: string) =>
    (jsonOf(await run(right, "ingest", file, "--json")) as { files: Record<string, string>[] }).files[0] ?? {};
  const paths = async () => jsonOf(await run(right, "project", "path", "list", projectId, "--json"));

  // Before: the project and its document are invisible from the real directory, and a new file goes to the user scope.
  assert.deepEqual(jsonOf(await run(right, "project", "show", "--json")), { cwd: right, project: null });
  assert.match((await run(right, "catalog")).stdout, /no documents/);
  assert.deepEqual(await heron(), []);
  fileAt(join(right, "early.md"), "# Early note\n");
  assert.equal((await ingest("early.md")).scope, "user");
  assert.deepEqual(await paths(), {
    projectId,
    name: "Research",
    removed: false,
    paths: [{ path: wrong, stale: true }],
  });
  assert.equal(
    (await run(right, "project", "path", "list", projectId)).stdout,
    `${wrong}  (stale: no directory has this real path now)\n`,
  );

  // project path add without a directory adds the working directory; adding it again changes nothing.
  const added = await run(right, "project", "path", "add", projectId);
  assertExit(added, 0, "project path add");
  assert.deepEqual([added.stdout, added.stderr], [`project ${projectId}: added path ${right}\n`, ""]);
  assert.deepEqual(jsonOf(await run(homeDir, "project", "path", "add", projectId, right, "--json")), {
    projectId,
    path: right,
    changed: false,
    unclaimedRemote: null,
  });
  assert.equal(
    (await run(right, "project", "path", "add", projectId, ".")).stdout,
    `project ${projectId}: already has path ${right}\n`,
  );

  // After: the document is found from the real directory, the moved file is the same document, new files join it, and
  // the old path is still listed.
  const shown = jsonOf(await run(right, "project", "show", "--json")) as { project: { projectId: string } };
  assert.equal(shown.project.projectId, projectId);
  assert.match((await run(right, "catalog")).stdout, /Field plan/);
  assert.ok((await heron()).length > 0, "search finds the project document");
  const moved = await ingest("plan.md");
  assert.deepEqual([moved.status, moved.scope, moved.docId], ["unchanged", `project:${projectId}`, docId]);
  fileAt(join(right, "later.md"), "# Later note\n");
  assert.equal((await ingest("later.md")).scope, `project:${projectId}`);
  assert.deepEqual(await paths(), {
    projectId,
    name: "Research",
    removed: false,
    paths: [
      { path: wrong, stale: true },
      { path: right, stale: false },
    ],
  });

  // Run without a directory inside a subdirectory, add would nest a path in the project's own: refused.
  const nested = await run(dirAt(right, "notes"), "project", "path", "add", projectId);
  assertExit(nested, 1, "project path add inside a project path");
  assert.match(nested.stderr, /^error: InvalidEvent: .*is inside.*\n$/);

  // A repository root whose remote no project claims: added, with a warning saying how to claim the remote.
  const tool = makeRepo(dirAt(homeDir, "code", "tool"), "git@github.com:Example/Tool.git");
  const repo = await run(homeDir, "project", "path", "add", projectId, tool);
  assertExit(repo, 0, "project path add <repository>");
  assert.match(repo.stderr, /^warning: no project claims the remote github\.com\/Example\/Tool, .*project add in /);

  // Errors, exit code 1: another project's directory, an unknown project. Usage errors, exit code 2.
  const other = dirAt(homeDir, "other");
  const { projectId: otherId } = jsonOf(await run(other, "project", "add", "--json")) as { projectId: string };
  const taken = await run(right, "project", "path", "add", projectId, other);
  assertExit(taken, 1, "add another project's directory");
  assert.ok(taken.stderr.includes(otherId), taken.stderr);
  const unknown = `p_${"A".repeat(22)}`;
  for (const argv of [
    ["project", "path", "list", unknown],
    ["project", "path", "add", unknown],
  ]) {
    const result = await run(right, ...argv);
    assertExit(result, 1, argv.join(" "));
    assert.ok(result.stderr.includes(unknown), result.stderr);
  }
  // path remove takes a path exactly as path list shows it: the stale one goes although its directory is gone, one the
  // list does not show is refused, and removing the last path on this device warns that nothing here finds the project.
  const removed = await run(homeDir, "project", "path", "remove", projectId, wrong);
  assertExit(removed, 0, "project path remove <stale path>");
  assert.deepEqual([removed.stdout, removed.stderr], [`project ${projectId}: removed path ${wrong}\n`, ""]);
  for (const path of [wrong, `${right}/`]) {
    const refused = await run(homeDir, "project", "path", "remove", projectId, path);
    assertExit(refused, 1, `project path remove ${path}`);
    assert.match(refused.stderr, /^error: InvalidEvent: .* is not a path of project .*project path list/);
  }
  assert.deepEqual(jsonOf(await run(homeDir, "project", "path", "remove", projectId, tool, "--json")), {
    projectId,
    path: tool,
    remaining: 1,
  });
  const last = await run(homeDir, "project", "path", "remove", projectId, right);
  assertExit(last, 0, "project path remove <last path>");
  assert.equal(last.stdout, `project ${projectId}: removed path ${right}\n`);
  assert.match(last.stderr, /^warning: project p_\S+ has no other path on this device, .*project path add /);
  assert.deepEqual(jsonOf(await run(right, "project", "show", "--json")), { cwd: right, project: null });

  for (const argv of [
    ["project", "path"],
    ["project", "path", "remove", projectId],
    ["project", "path", "list"],
    ["project", "path", "add", projectId, "a", "b"],
  ]) {
    const bad = await run(right, ...argv);
    assertExit(bad, 2, argv.join(" "));
    assert.match(bad.stderr, USAGE_LINE);
  }
  hosts.assertAll();
});

// ---------------------------------------------------------------------------
// read, catalog
// ---------------------------------------------------------------------------

// Guards the read and catalog rows of the command table: --json output is exactly the object store.readSection and
// store.catalog return for "current project plus user, up to personal"; documents of other projects and sensitive
// documents are invisible; the text output format; malformed arguments are 2, arguments rejected by core are 1.
test("read and catalog print what the store returns, as text and as JSON", async (t: TestContext) => {
  const { homeDir, home, hosts } = await initialised(t);
  const host = hosts.host({ homeDir });
  const app = makeRepo(dirAt(homeDir, "code", "app"), "https://example.com/team/app.git");
  const other = makeRepo(dirAt(homeDir, "code", "other"), "https://example.com/team/other.git");
  assertExit(await cli(host, ["project", "add", "--cwd", app]), 0, "project add app");
  assertExit(await cli(host, ["project", "add", "--cwd", other]), 0, "project add other");

  // Documents are ingested directly through store.ingestFile rather than the ingest command: this test only looks at
  // how read and catalog print the store's results.
  const guide = fileAt(
    join(app, "docs", "guide.md"),
    "# Guide\n\nIntro.\n\n## Install\n\nRun the installer.\n\n## Use\n\n中文。\n",
  );
  const todo = fileAt(join(homeDir, "notes", "todo.md"), "# Todo\n\nBuy milk.\n");
  const secret = fileAt(join(homeDir, "notes", "secret.md"), "# Secret\n\nHidden.\n");
  const elsewhere = fileAt(join(other, "x.md"), "# Other\n\nNot here.\n");
  const ids = withStore(home, (store) => {
    const scopeOf = (cwd: string) => store.resolveProject({ cwd, maxTier: "personal" })?.scope ?? "";
    // Labels follow from where the files are: docs/guide.md, notes/todo.md, notes/secret.md and x.md.
    const ingest = (scope: string, tier: "open" | "personal" | "sensitive", path: string) =>
      store.ingestFile({ scope, tier, path, actor: "human", entry: "cli" }, { homeDir }).docId;
    return {
      appScope: scopeOf(app),
      guide: ingest(scopeOf(app), "open", guide),
      todo: ingest("user", "personal", todo),
      secret: ingest("user", "sensitive", secret),
      elsewhere: ingest(scopeOf(other), "open", elsewhere),
    };
  });
  const appView = { scopes: [ids.appScope, "user"], maxTier: "personal" as const };
  const userView = { scopes: ["user"], maxTier: "personal" as const };
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

  // catalog --json: exactly store.catalog's result for "current project plus user, up to personal". Documents of other
  // projects and sensitive documents are absent.
  const appCatalog = withStore(home, (store) => store.catalog(appView));
  assert.deepEqual(
    appCatalog.documents.map((entry) => entry.docId).sort(),
    [ids.guide, ids.todo].sort(),
    "the view is the current project and user, up to personal",
  );
  const catalogJson = await cli(host, ["catalog", "--json", "--cwd", join(app, "docs")]);
  assertExit(catalogJson, 0, "catalog --json");
  assert.deepEqual(jsonOf(catalogJson), plain(appCatalog));
  // Outside any project: user only.
  const userCatalog = withStore(home, (store) => store.catalog(userView));
  assert.deepEqual(jsonOf(await cli(host, ["catalog", "--json", "--cwd", homeDir])), plain(userCatalog));
  assert.deepEqual(
    userCatalog.documents.map((entry) => entry.docId),
    [ids.todo],
  );
  // --kind, --limit and --after are passed to the store unchanged.
  assert.deepEqual(jsonOf(await cli(host, ["catalog", "--json", "--kind", "paper", "--cwd", app])), {
    documents: [],
    total: 0,
  });
  const page1 = jsonOf(await cli(host, ["catalog", "--json", "--limit", "1", "--cwd", app])) as { next?: string };
  assert.deepEqual(page1, plain(withStore(home, (store) => store.catalog({ ...appView, limit: 1 }))));
  assert.equal(typeof page1.next, "string");
  const page2 = await cli(host, ["catalog", "--json", "--limit", "1", "--after", page1.next ?? "", "--cwd", app]);
  assert.deepEqual(
    jsonOf(page2),
    plain(withStore(home, (store) => store.catalog({ ...appView, limit: 1, after: page1.next ?? "" }))),
  );
  // --folder too: the documents under one folder, given as the instructions' map prints it.
  const folderJson = jsonOf(await cli(host, ["catalog", "--json", "--folder", "~/notes", "--cwd", app]));
  assert.deepEqual(folderJson, plain(withStore(home, (store) => store.catalog({ ...appView, folder: "~/notes" }))));
  assert.deepEqual(
    (folderJson as { documents: { docId: string }[] }).documents.map((entry) => entry.docId),
    [ids.todo],
  );
  assert.equal((await cli(host, ["catalog", "--folder", "nowhere", "--cwd", app])).stdout, "no documents\n");

  // catalog text: one line per document (id, scope, kind, byte count, source, title); when there are more, the last
  // line is the command to continue listing.
  const catalogText = await cli(host, ["catalog", "--cwd", app]);
  assertExit(catalogText, 0, "catalog");
  assert.equal(
    catalogText.stdout,
    "doc  scope  kind  bytes  source  title\n" +
      appCatalog.documents
        .map((d) => `${d.docId}  ${d.scope}  ${d.docKind}  ${d.bytes}  ${d.source}  ${d.title}\n`)
        .join(""),
  );
  // The CLI shares core's checks, so --limit has no maximum either.
  assert.deepEqual(jsonOf(await cli(host, ["catalog", "--json", "--limit", "201", "--cwd", app])), plain(appCatalog));
  const pagedText = await cli(host, ["catalog", "--limit", "1", "--cwd", app]);
  assert.ok(pagedText.stdout.endsWith(`next: agent-whisker catalog --after '${page1.next}'\n`), pagedText.stdout);
  const emptyText = await cli(host, ["catalog", "--kind", "skill", "--cwd", app]);
  assert.equal(emptyText.stdout, "no documents\n");

  // read --json: exactly store.readSection's result. By section, by range, truncated, with an outline.
  const cases: { argv: string[]; query: Record<string, unknown> }[] = [
    { argv: ["--section", "1"], query: { section: 1 } },
    { argv: ["--start", "0", "--end", "7"], query: { start: 0, end: 7 } },
    { argv: ["--max-bytes", "4"], query: { maxBytes: 4 } },
    { argv: ["--max-bytes", "300000"], query: { maxBytes: 300_000 } },
    { argv: ["--outline", "--section", "2"], query: { outline: true, section: 2 } },
  ];
  for (const { argv, query } of cases) {
    const expected = withStore(home, (store) => store.readSection({ ...appView, docId: ids.guide, ...query }));
    const got = await cli(host, ["read", ids.guide, "--json", ...argv, "--cwd", app]);
    assertExit(got, 0, `read ${argv.join(" ")}`);
    assert.deepEqual(jsonOf(got), plain(expected), `read ${argv.join(" ")}`);
    // --version is passed through: continuing a read reads the same version.
    const pinned = await cli(host, ["read", ids.guide, "--json", "--version", expected.version, ...argv, "--cwd", app]);
    assert.deepEqual(jsonOf(pinned), plain(expected));
  }

  // read text: the original text is printed as is (with a trailing newline added when missing); when truncated, a
  // separate line says how to continue; --outline lists the sections first.
  const section = withStore(home, (store) => store.readSection({ ...appView, docId: ids.guide, section: 1 }));
  const sectionText = await cli(host, ["read", ids.guide, "--section", "1", "--cwd", app]);
  assertExit(sectionText, 0, "read --section 1");
  assert.equal(sectionText.stdout, section.text);
  const cut = withStore(home, (store) => store.readSection({ ...appView, docId: ids.guide, maxBytes: 4 }));
  const cutText = await cli(host, ["read", ids.guide, "--max-bytes", "4", "--cwd", app]);
  assert.equal(cutText.stdout, `${cut.text}\n[more: agent-whisker read ${ids.guide} --from ${cut.next}]\n`);
  const outlined = withStore(home, (store) =>
    store.readSection({ ...appView, docId: ids.guide, outline: true, section: 2 }),
  );
  const outlineText = await cli(host, ["read", ids.guide, "--outline", "--section", "2", "--cwd", app]);
  const outlineLines = (outlined.outline?.sections ?? []).map(
    (s, i) => `${i}  ${"#".repeat(s.level)} ${s.title}  [${s.start}, ${s.end})`,
  );
  assert.equal(outlineText.stdout, `${outlineLines.join("\n")}\n\n${outlined.text}`);

  // Scopes and tiers: documents of other projects and sensitive documents cannot be read (NoSuchDocument, exit code 1).
  // Outside a project, project documents cannot be read either.
  for (const [docId, cwd] of [
    [ids.elsewhere, app],
    [ids.secret, app],
    [ids.guide, homeDir],
  ] as const) {
    const hidden = await cli(host, ["read", docId, "--cwd", cwd]);
    assertExit(hidden, 1, `read ${docId} from ${cwd}`);
    assert.match(hidden.stderr, /^error: NoSuchDocument: [^\n]+\n$/);
    assert.equal(hidden.stdout, "");
  }
  // user documents can be read both inside and outside projects.
  assertExit(await cli(host, ["read", ids.todo, "--cwd", app]), 0, "read the user's note from the project");

  // Usage errors are 2; argument errors rejected by core are 1 (InvalidArgument).
  for (const argv of [
    ["read"],
    ["read", "a", "b"],
    ["read", ids.guide, "--section", "one"],
    ["read", ids.guide, "--start=-1"],
    ["read", ids.guide, "--outline=yes"],
    ["catalog", "extra"],
    ["catalog", "--limit", "x"],
    ["catalog", "--kind", "bogus"],
  ]) {
    const bad = await cli(host, [...argv, "--cwd", app]);
    assertExit(bad, 2, argv.join(" "));
    assert.match(bad.stderr, USAGE_LINE);
  }
  // A section beside a byte range is not refused: the range comes first, and the output names what was ignored.
  const ranged = await cli(host, ["read", ids.guide, "--section", "1", "--start", "0", "--cwd", app]);
  assertExit(ranged, 0, "read --section 1 --start 0");
  assert.ok(
    ranged.stdout.endsWith(
      "[ignored --section: a read uses the first given of --from, --start/--end, --chunk, --page and --section]\n",
    ),
    ranged.stdout,
  );
  for (const argv of [
    ["read", ids.guide, "--section", "99"],
    ["catalog", "--limit", "0"],
    ["catalog", "--after", "garbage"],
  ]) {
    const bad = await cli(host, [...argv, "--cwd", app]);
    assertExit(bad, 1, argv.join(" "));
    assert.match(bad.stderr, /^error: InvalidArgument: [^\n]+\n$/);
  }

  hosts.assertAll();
});

// ---------------------------------------------------------------------------
// Whether opening the store runs an integrity check (CLI read commands do not run an integrity check when opening
// the store)
// ---------------------------------------------------------------------------

/**
 * Makes a SQLite database fail PRAGMA quick_check while ordinary queries still read it: adds a table, inserts a NULL,
 * then changes the table definition to NOT NULL (through writable_schema, which requires turning defensive off).
 * quick_check reports `NULL value in …`, and core's queries never read this table. Measured on Node 26.13.1:
 * quick_check does not verify CHECK constraints but does verify NOT NULL, hence the latter. Only done on the test's
 * temporary data directory, with no other connection open.
 */
function failQuickCheck(path: string): void {
  const db = new DatabaseSync(path, { defensive: false });
  try {
    db.exec("CREATE TABLE probe_quick_check (x INTEGER) STRICT");
    db.exec("INSERT INTO probe_quick_check VALUES (NULL)");
    db.exec("PRAGMA writable_schema = ON");
    db.exec(
      "UPDATE sqlite_schema SET sql = 'CREATE TABLE probe_quick_check (x INTEGER NOT NULL) STRICT' WHERE name = 'probe_quick_check'",
    );
    db.exec("PRAGMA writable_schema = OFF");
  } finally {
    db.close();
  }
}

// Guards the supplementary rule that CLI read commands do not run an integrity check when opening the store (a
// performance measurement showed quick_check costing 0.45 s per read command on a 70 MB index.db):
// - declaration: every command in the table has checksIntegrity, true only for init, ingest, project (which append
//   events to the journal) and doctor, false for all others.
// - withStore passes check to openStore as declared: after making journal.db fail quick_check while staying readable,
//   every command in the table that needs a data directory is run (every usage line, arguments built as in the first
//   test): those with checksIntegrity true report `error: Corrupt:` with exit code 1; those with it false do not
//   report Corrupt (they work as usual, or report some other error because of the sample arguments). Three more
//   commands open the store themselves: status does not check and answers as usual (error is null); doctor checks,
//   and its data directory item fails; init checks and reports Corrupt.
// - before the damage, none of the same commands reports Corrupt, so the Corrupt above comes from quick_check, not
//   from the sample arguments.
test("only doctor and the commands that append to the journal open the store with the integrity check", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const host = fakeHost({ homeDir });
  const home = join(homeDir, ".agent-whisker");
  const keyStore = memoryKeyStore();
  assertExit(await cli(host, ["init"], { keyStore }), 0, "init");

  const withCheck = ["doctor", "document", "evidence", "exclude", "ingest", "init", "project"];
  for (const command of commands) {
    assert.equal(typeof command.checksIntegrity, "boolean", `${command.name} declares checksIntegrity`);
    assert.equal(command.checksIntegrity, withCheck.includes(command.name), `checksIntegrity of ${command.name}`);
  }
  assert.ok(
    commands.some((command) => command.name === "status"),
    "status is in the table",
  );

  const runAll = async (): Promise<
    { argv: string[]; checks: boolean; corrupt: boolean; code: number; stderr: string }[]
  > => {
    const out = [];
    for (const command of commands.filter((entry) => entry.needsStore)) {
      for (const line of usageLines(command)) {
        const argv = sampleArgv(command, line);
        const result = await cli(host, argv, { keyStore });
        out.push({
          argv,
          checks: command.checksIntegrity,
          corrupt: /^error: Corrupt: /m.test(result.stderr),
          code: result.code,
          stderr: result.stderr,
        });
      }
    }
    return out;
  };

  for (const run of await runAll())
    assert.equal(run.corrupt, false, `${run.argv.join(" ")} on a sound store: ${run.stderr}`);

  failQuickCheck(join(home, "truth", "journal.db"));
  assert.throws(
    () => openStore({ home, yieldCheck: false }),
    (error: unknown) => (error as { code?: unknown }).code === "Corrupt",
    "the probe makes quick_check fail",
  );
  openStore({ home, check: false, yieldCheck: false }).close();

  const runs = await runAll();
  assert.ok(runs.some((run) => run.checks) && runs.some((run) => !run.checks), "both kinds were run");
  for (const run of runs) {
    assert.equal(run.corrupt, run.checks, `${run.argv.join(" ")}: ${run.stderr}`);
    if (run.checks) assert.equal(run.code, 1, run.argv.join(" "));
  }

  const status = await cli(host, ["status", "--json"], { keyStore });
  assertExit(status, 0, "status");
  const answer = jsonOf(status) as { error: unknown; device: unknown };
  assert.equal(answer.error, null, "status opens the store without the check");
  assert.equal(typeof answer.device, "string");
  const init = await cli(host, ["init"], { keyStore });
  assertExit(init, 1, "init on a store that fails quick_check");
  assert.match(init.stderr, /^error: Corrupt: /);
  assertConfined(host, root);

  // doctor uses a separate host: it queries the login shell (fakeHost answers 127), so it is outside the "no command
  // runs at all" assertion above.
  const doctorHost = fakeHost({ homeDir });
  const doctor = await cli(doctorHost, ["doctor", "--json"], { keyStore });
  const checks = (jsonOf(doctor) as { checks: { id: string; status: string; detail: string }[] }).checks;
  const store = checks.find((check) => check.id === "store");
  assert.equal(store?.status, "fail", store?.detail ?? "");
  assert.match(store?.detail ?? "", /Corrupt/);
});
