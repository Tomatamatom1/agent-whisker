// Tests for the ingest command (how directories expand, scope
// decided per file and the label core computes from where it is, added/updated/unchanged, one failing file does not
// affect the others); it calls store.ingestFile. Implemented in packages/cli/src/commands/ingest.ts.
//
// Never touches the real environment: the fakeHost home, the project and files outside the project are all in the
// system temp directory (tempRoot in cli-helpers.ts); repositories are hand-made .git/config files. runCli gets an
// in-memory fake KeyStore. No child process is spawned. Each test ends by asserting with assertConfined that no
// command was called.
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { type TestContext, test } from "node:test";
import { openStore, type Store } from "../../packages/core/src/index.ts";
import { type FakeCall, fakeHost } from "../helpers/fake-host.ts";
import { POPPLER_V } from "../helpers/poppler.ts";
import {
  assertConfined,
  assertExit,
  cli,
  dirAt,
  fileAt,
  jsonOf,
  makeRepo,
  memoryKeyStore,
  tempRoot,
} from "./cli-helpers.ts";

/** The totals line ingest writes last on stderr. */
function totals(added: number, updated: number, unchanged: number, failed: number, moved = 0): string {
  return `ingest: ${added} added, ${moved} moved, ${updated} updated, ${unchanged} unchanged, ${failed} failed\n`;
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

/** { label (source) → document id } for every document in one scope (sensitive view, deleted ones included). */
function sourcesIn(home: string, scope: string): Map<string, string> {
  return withStore(
    home,
    (store) =>
      new Map(
        store.state
          .documents({ scope, maxTier: "sensitive", includeDeleted: true })
          .map((doc) => [doc.source, doc.docId] as const),
      ),
  );
}

/** Total number of documents in the data directory (all scopes), for asserting that nothing was ingested. */
function documentCount(home: string, scopes: readonly string[]): number {
  return scopes.reduce((sum, scope) => sum + sourcesIn(home, scope).size, 0);
}

test("ingest infers paper unless overridden and index reclassify-kinds repairs old notes", async (t) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  const host = fakeHost({ homeDir });
  assertExit(await cli(host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  const path = fileAt(
    join(homeDir, "synthetic.md"),
    "# Instruction-Following Evaluation for Large Language Models\n\n## Abstract\nSynthetic instruction compliance benchmark.\n\n## References\nInvented citation.\n",
  );
  assertExit(await cli(host, ["ingest", path]), 0, "automatic ingest");
  assert.equal(
    withStore(home, (store) => store.state.documents({ scope: "user", maxTier: "open" })[0]?.docKind),
    "paper",
  );
  assertExit(await cli(host, ["ingest", path, "--kind", "note"]), 0, "explicit note wins");
  const repaired = await cli(host, ["index", "reclassify-kinds", "--json"]);
  assertExit(repaired, 0, "reclassify");
  assert.deepEqual(jsonOf(repaired), { checked: 1, changed: 1 });
  assert.deepEqual(jsonOf(await cli(host, ["index", "reclassify-kinds", "--json"])), { checked: 0, changed: 0 });
  const catalog = await cli(host, ["catalog", "--kind", "paper", "--json"]);
  assertExit(catalog, 0, "paper catalog");
  assert.match(catalog.stdout, /Instruction-Following Evaluation/);
  const search = await cli(host, ["search", "compliance", "--kind", "paper", "--json"]);
  assertExit(search, 0, "paper search");
  assert.match(search.stdout, /synthetic\.md/);
  assertExit(await cli(host, ["index", "reclassify-kinds", "--rebuild"]), 2, "conflicting maintenance options");
  assertExit(await cli(host, ["index", "reclassify-kinds", "--status"]), 2, "conflicting status option");
  assertConfined(host, root);
});

// Guards ingest: scope is decided per file from its location and the label follows (inside a project → project,
// relative to the project root; inside home → user, relative to home; outside home → user, its absolute real path);
// --source is no longer an option; --scope project with a
// file outside any project fails only that file; directories take only .md, .markdown and .txt, skip dot-prefixed
// entries, node_modules and symlinks, and are sorted by path; more than 10 000 files or more than 32 levels ingests
// nothing; and how files are classified as added, updated or unchanged.
test("ingest picks the project and the label from where the file is", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  const host = fakeHost({ homeDir });
  assertExit(await cli(host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  const app = makeRepo(dirAt(homeDir, "code", "app"), "git@example.com:team/app.git");
  assertExit(await cli(host, ["project", "add", "--cwd", app]), 0, "project add");
  const projectScope = withStore(home, (store) => store.resolveProject({ cwd: app, maxTier: "personal" })?.scope);
  assert.ok(projectScope !== undefined);
  const scopes = [projectScope, "user"];

  // A directory inside the project: only .md, .markdown and .txt are taken (extensions are case-insensitive, as when
  // core picks an extractor); dot-prefixed entries, node_modules and symlinks are skipped (never followed); results
  // are sorted by path.
  const outside = dirAt(root, "outside");
  const outsideFile = fileAt(join(outside, "o.md"), "# Outside\n");
  fileAt(join(app, "docs", "a.md"), "# A\n\none\n");
  fileAt(join(app, "docs", "b.txt"), "bee\n");
  fileAt(join(app, "docs", "E.MD"), "# E\n");
  fileAt(join(app, "docs", "sub", "d.markdown"), "# D\n");
  fileAt(join(app, "docs", "c.json"), "{}\n");
  fileAt(join(app, "docs", ".hidden.md"), "# hidden\n");
  fileAt(join(app, "docs", ".dir", "x.md"), "# x\n");
  fileAt(join(app, "docs", "node_modules", "m.md"), "# m\n");
  symlinkSync(outsideFile, join(app, "docs", "link.md"));
  symlinkSync(outside, join(app, "docs", "linked"));

  const first = await cli(host, ["ingest", "docs", "--cwd", app]);
  assertExit(first, 0, "ingest docs");
  // c.json in the directory is skipped and counted by extension; the last line is the totals.
  assert.equal(first.stderr, `ingest: skipped by extension: .json 1\n${totals(4, 0, 0, 0)}`);
  const inProject = sourcesIn(home, projectScope);
  assert.deepEqual([...inProject.keys()].sort(), ["docs/E.MD", "docs/a.md", "docs/b.txt", "docs/sub/d.markdown"]);
  assert.equal(
    first.stdout,
    ["docs/E.MD", "docs/a.md", "docs/b.txt", "docs/sub/d.markdown"]
      .map((source) => `added ${inProject.get(source)} ${source}\n`)
      .join(""),
    "one line per file, in path order",
  );
  assert.equal(sourcesIn(home, "user").size, 0, "nothing went to user");

  // A second ingest is unchanged; changed content is updated. --json is one line with one entry per file.
  const aPath = join(app, "docs", "a.md");
  const again = await cli(host, ["ingest", "--json", "docs/a.md", "--cwd", app]);
  assertExit(again, 0, "ingest again");
  const aId = inProject.get("docs/a.md");
  const aVersion = withStore(home, (store) =>
    store.state.document({ scope: projectScope, docId: aId ?? "", maxTier: "sensitive" }),
  );
  assert.deepEqual(jsonOf(again), {
    skippedByExtension: {},
    excludedDirectories: 0,
    files: [
      {
        path: aPath,
        status: "unchanged",
        docId: aId,
        version: aVersion?.currentVersion,
        scope: projectScope,
        source: "docs/a.md",
      },
    ],
  });
  writeFileSync(aPath, "# A\n\ntwo\n");
  const updated = await cli(host, ["ingest", aPath]);
  assertExit(updated, 0, "ingest a changed file");
  assert.equal(
    updated.stdout,
    `updated ${aId} docs/a.md\n`,
    "the project comes from the file, not the working directory",
  );
  assert.equal(
    withStore(home, (store) => store.state.document({ scope: projectScope, docId: aId ?? "", maxTier: "sensitive" }))
      ?.versions.length,
    2,
  );

  // A file outside the project but inside home goes to user, labelled relative to home.
  fileAt(join(homeDir, "notes", "n.md"), "# Note\n");
  const note = await cli(host, ["ingest", "notes/n.md"]);
  assertExit(note, 0, "ingest a note in the home directory");
  const userDocs = sourcesIn(home, "user");
  assert.deepEqual([...userDocs.keys()], ["notes/n.md"]);
  assert.equal(note.stdout, `added ${userDocs.get("notes/n.md")} notes/n.md\n`);

  // A file outside home goes to user, labelled with its absolute real path.
  const outsideIngest = await cli(host, ["ingest", outsideFile]);
  assertExit(outsideIngest, 0, "ingest a file outside the home directory");
  const outsideLabel = realpathSync.native(outsideFile);
  assert.equal(outsideIngest.stdout, `added ${sourcesIn(home, "user").get(outsideLabel)} ${outsideLabel}\n`);
  assert.equal(sourcesIn(home, "user").size, 2);

  // --scope project with a file outside any project: that file fails, the others proceed, final exit code 1.
  fileAt(join(homeDir, "notes", "m.md"), "# M\n");
  const mixed = await cli(host, ["ingest", "--scope", "project", "notes/m.md", "code/app/docs/b.txt"]);
  assertExit(mixed, 1, "ingest --scope project with a file outside every project");
  assert.match(
    mixed.stderr,
    new RegExp(`^error: NoProject: ${RegExp.escape(join(homeDir, "notes", "m.md"))}: [^\\n]+\\n${totals(0, 0, 1, 1)}$`),
  );
  assert.equal(mixed.stdout, `unchanged ${inProject.get("docs/b.txt")} docs/b.txt\n`);
  assert.equal(sourcesIn(home, "user").has("notes/m.md"), false);

  // --scope user: files inside the project also go to user, labelled relative to home. --tier, --kind and
  // --title are passed through.
  const asUser = await cli(host, [
    "ingest",
    "--scope",
    "user",
    "--tier",
    "personal",
    "--kind",
    "paper",
    "--title",
    "B",
    "docs/b.txt",
    "--cwd",
    app,
  ]);
  assertExit(asUser, 0, "ingest --scope user");
  const bUser = withStore(home, (store) =>
    store.state.documents({ scope: "user", maxTier: "sensitive" }).find((doc) => doc.source === "code/app/docs/b.txt"),
  );
  assert.ok(bUser !== undefined);
  assert.deepEqual(
    [bUser.tier, bUser.docKind, bUser.title, bUser.docId.slice(0, 3)],
    ["personal", "paper", "B", "dp_"],
  );

  // A nonexistent path and a file with no extractor each fail on their own; the others proceed.
  const partly = await cli(host, ["ingest", "missing.md", "docs/c.json", "docs/b.txt", "--cwd", app]);
  assertExit(partly, 1, "ingest with a missing path and an unsupported file");
  assert.equal(partly.stdout, `unchanged ${inProject.get("docs/b.txt")} docs/b.txt\n`);
  assert.match(partly.stderr, new RegExp(`^error: NotFound: ${RegExp.escape(join(app, "missing.md"))}: [^\\n]+\\n`));
  assert.match(
    partly.stderr,
    new RegExp(
      `\\nerror: UnsupportedFormat: ${RegExp.escape(join(app, "docs", "c.json"))}: [^\\n]+\\n${totals(0, 0, 1, 2)}$`,
    ),
  );
  const partlyJson = jsonOf(await cli(host, ["ingest", "--json", "missing.md", "--cwd", app])) as {
    files: { status: string; error?: { code: string } }[];
  };
  assert.deepEqual(
    partlyJson.files.map((file) => [file.status, file.error?.code]),
    [["failed", "NotFound"]],
  );

  // Usage errors: no path; --title with several files; --source, which is no longer an option; an unknown scope,
  // tier or kind.
  for (const argv of [
    ["ingest"],
    ["ingest", "--title", "T", "docs/a.md", "docs/b.txt"],
    ["ingest", "--source", "s.md", "docs/a.md"],
    ["ingest", "--title", "T", "docs"],
    ["ingest", "--scope", "team", "docs/a.md"],
    ["ingest", "--tier", "secret", "docs/a.md"],
    ["ingest", "--kind", "book", "docs/a.md"],
  ]) {
    const before = documentCount(home, scopes);
    const bad = await cli(host, [...argv, "--cwd", app]);
    assertExit(bad, 2, argv.join(" "));
    assert.match(bad.stderr, /^error: Usage: [^\n]+\n/);
    assert.equal(documentCount(home, scopes), before, `${argv.join(" ")} ingested nothing`);
  }

  // More than 10 000 files: reports an error and ingests nothing.
  const big = dirAt(homeDir, "big");
  for (let i = 0; i <= 10_000; i++) writeFileSync(join(big, `f${String(i).padStart(5, "0")}.txt`), "x");
  const countBefore = documentCount(home, scopes);
  const tooMany = await cli(host, ["ingest", "big"]);
  assertExit(tooMany, 1, "ingest 10 001 files");
  assert.match(tooMany.stderr, /^error: TooManyFiles: [^\n]*10000[^\n]*\n$/);
  assert.equal(tooMany.stdout, "");
  assert.equal(documentCount(home, scopes), countBefore, "nothing is ingested over the limit");

  // The directory depth limit is 32 levels: a file at level 32 is taken, a directory at level 33 fails the whole ingest.
  let level = dirAt(homeDir, "deep");
  for (let i = 1; i <= 32; i++) level = dirAt(level, `d${i}`);
  fileAt(join(level, "ok.md"), "# deep\n");
  const deepOk = await cli(host, ["ingest", "deep"]);
  assertExit(deepOk, 0, "ingest 32 levels deep");
  assert.ok(sourcesIn(home, "user").has(`deep/${Array.from({ length: 32 }, (_, i) => `d${i + 1}`).join("/")}/ok.md`));
  mkdirSync(join(level, "d33"));
  fileAt(join(level, "d33", "too.md"), "# too deep\n");
  const deepCount = documentCount(home, scopes);
  const tooDeep = await cli(host, ["ingest", "deep"]);
  assertExit(tooDeep, 1, "ingest 33 levels deep");
  assert.match(tooDeep.stderr, /^error: TooDeep: [^\n]+\n$/);
  assert.equal(documentCount(home, scopes), deepCount);

  assertConfined(host, root);
});

// Guards the statuses, --doc and the restore note (format v1, "Ingest"): a renamed file is moved and keeps its
// document id, also in --json, where source is the label; a move plus an edit is added, and --doc <old id> links the
// file to the old document instead; --doc takes exactly one file and an existing document of the file's scope and
// tier; a file whose document is removed says how to restore it, on stderr before the totals.
test("ingest reports a moved file, links one with --doc and says how to restore a removed document", async (t) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  const host = fakeHost({ homeDir });
  assertExit(await cli(host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  const a = fileAt(join(homeDir, "notes", "a.md"), "# A\n");
  assertExit(await cli(host, ["ingest", a]), 0, "ingest a");
  const id = sourcesIn(home, "user").get("notes/a.md") ?? "";
  const version = withStore(home, (store) => store.state.document({ scope: "user", docId: id, maxTier: "open" }));
  const b = join(homeDir, "notes", "b.md");
  renameSync(a, b);
  const moved = await cli(host, ["ingest", "--json", b]);
  assertExit(moved, 0, "ingest the renamed file");
  assert.deepEqual(jsonOf(moved), {
    files: [
      { path: b, status: "moved", docId: id, version: version?.currentVersion, scope: "user", source: "notes/b.md" },
    ],
    skippedByExtension: {},
    excludedDirectories: 0,
  });
  assert.equal(moved.stderr, totals(0, 0, 0, 0, 1));

  const c = join(homeDir, "notes", "c.md");
  renameSync(b, c);
  writeFileSync(c, "# A\nedited\n");
  const added = await cli(host, ["ingest", c]);
  assert.equal(added.stdout, `added ${sourcesIn(home, "user").get("notes/c.md")} notes/c.md\n`);
  for (const argv of [
    ["ingest", "--doc", id, c, a],
    ["ingest", "--doc", id, "notes"],
  ]) {
    fileAt(a, "# Another\n");
    const before = documentCount(home, ["user"]);
    assertExit(await cli(host, argv), 2, argv.join(" "));
    assert.equal(documentCount(home, ["user"]), before, `${argv.join(" ")} ingested nothing`);
  }
  const missing = await cli(host, ["ingest", "--doc", "do_AAAAAAAAAAAAAAAAAAAAAA", c]);
  assertExit(missing, 1, "--doc with a document that does not exist");
  assert.match(missing.stderr, /^error: NoSuchDocument: /);
  const linked = await cli(host, ["ingest", "--doc", id, c]);
  assertExit(linked, 0, "ingest --doc");
  assert.deepEqual([linked.stdout, linked.stderr], [`moved ${id} notes/c.md\n`, totals(0, 0, 0, 0, 1)]);

  assertExit(await cli(host, ["document", "remove", id, "--scope", "user"]), 0, "remove the document");
  writeFileSync(c, "# A\nedited again\n");
  const removed = await cli(host, ["ingest", c]);
  assertExit(removed, 0, "ingest the removed document's file");
  assert.equal(removed.stdout, `updated ${id} notes/c.md\n`);
  assert.equal(
    removed.stderr,
    `note: document ${id} is removed; restore it with: agent-whisker document restore ${id} --scope user\n${totals(0, 1, 0, 0)}`,
  );
  assertConfined(host, root);
});

// Guards the rule that symlinks are never followed: when an argument is itself a symlink (only the last path
// component is checked), that argument fails with error code Symlink, without reading the file or entering the
// directory it points to. The counterexample is the one built here: links inside the project point at notes in
// home outside the project, which would enter user at the open tier if followed.
// - a link to a file and a link to a directory as arguments: exit code 1, that argument reports Symlink (the message
//   says it is a symlink and asks for the target path), and the document count does not grow;
// - another normal file in the same run is ingested as usual (the three --json entries follow argument order:
//   failed, added, failed);
// - a symlinked ancestor directory does not count (macOS /tmp is one): a file inside the project given through a
//   link to the project is ingested as usual, labelled with its path relative to the project root.
test("an argument that is itself a symbolic link is refused, not followed", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  const host = fakeHost({ homeDir });
  assertExit(await cli(host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  const app = makeRepo(dirAt(homeDir, "code", "app"), "git@example.com:team/app.git");
  assertExit(await cli(host, ["project", "add", "--cwd", app]), 0, "project add");
  const projectScope = withStore(home, (store) => store.resolveProject({ cwd: app, maxTier: "personal" })?.scope);
  assert.ok(projectScope !== undefined);
  const scopes = [projectScope, "user"];

  // Notes in home outside the project, and the two links to them inside the project.
  const notes = dirAt(homeDir, "private-notes");
  const diary = fileAt(join(notes, "diary.md"), "# Diary\n");
  fileAt(join(notes, "more", "plans.md"), "# Plans\n");
  const fileLink = join(app, "linked-note.md");
  const dirLink = join(app, "linked-notes");
  symlinkSync(diary, fileLink);
  symlinkSync(notes, dirLink);
  const readme = fileAt(join(app, "docs", "readme.md"), "# Readme\n");

  for (const [what, arg, path] of [
    ["a file", "linked-note.md", fileLink],
    ["a directory", "linked-notes", dirLink],
  ] as const) {
    const before = documentCount(home, scopes);
    const result = await cli(host, ["ingest", arg, "--cwd", app]);
    assertExit(result, 1, `ingest a link to ${what}`);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      new RegExp(
        `^error: Symlink: ${RegExp.escape(path)}: [^\\n]*symbolic link[^\\n]*points to[^\\n]*\\n${totals(0, 0, 0, 1)}$`,
      ),
    );
    assert.equal(documentCount(home, scopes), before, `a link to ${what} ingests nothing`);
  }

  const mixed = await cli(host, ["ingest", "--json", "linked-note.md", "docs/readme.md", "linked-notes", "--cwd", app]);
  assertExit(mixed, 1, "ingest two links and a file");
  const files = (jsonOf(mixed) as { files: { path: string; status: string; error?: { code: string } }[] }).files;
  assert.deepEqual(
    files.map((entry) => [entry.path, entry.status, entry.error?.code]),
    [
      [fileLink, "failed", "Symlink"],
      [readme, "added", undefined],
      [dirLink, "failed", "Symlink"],
    ],
  );
  assert.deepEqual([...sourcesIn(home, projectScope).keys()], ["docs/readme.md"]);
  assert.equal(sourcesIn(home, "user").size, 0, "nothing the links point to went to user");

  // Ancestor directory is a symlink: proceeds as usual.
  const appLink = join(root, "app-link");
  symlinkSync(app, appLink);
  fileAt(join(app, "docs", "second.md"), "# Second\n");
  const viaParent = await cli(host, ["ingest", join(appLink, "docs", "second.md")]);
  assertExit(viaParent, 0, "ingest a file below a linked directory");
  assert.equal(viaParent.stdout, `added ${sourcesIn(home, projectScope).get("docs/second.md")} docs/second.md\n`);

  assertConfined(host, root);
});

// Guards excluded directories:
// - a walk passes over every directory holding an entry named .agent-whisker-exclude (an empty file, a file with any
//   content, a directory, a dangling symlink), does not descend into it (a marked directory inside a marked one is
//   not counted, and its other files are not counted by extension), and reports how many it passed over on stderr
//   and as excludedDirectories in --json;
// - an argument that is a marked directory, or a file or directory anywhere below one, fails alone with Excluded,
//   also when it reaches the marked directory only through a symlinked parent directory;
// - a document ingested before its folder was marked keeps its one version and stays in the catalog: neither a walk
//   of its parent nor naming the file refreshes it, and nothing is removed.
test("a directory holding .agent-whisker-exclude is never ingested, walked to or named directly", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  const host = fakeHost({ homeDir });
  assertExit(await cli(host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  const notes = dirAt(homeDir, "notes");
  const marker = ".agent-whisker-exclude";

  // A document ingested before its folder is marked.
  const laterDoc = fileAt(join(notes, "later", "doc.md"), "# Later\n\nfirst\n");
  assertExit(await cli(host, ["ingest", laterDoc]), 0, "ingest before the marker");
  const laterId = sourcesIn(home, "user").get("notes/later/doc.md");
  assert.ok(laterId !== undefined);

  fileAt(join(notes, "a.md"), "# Public\n");
  fileAt(join(notes, "private", marker), "the content of the marker is never read\n");
  const secret = fileAt(join(notes, "private", "secret.md"), "# Secret\n");
  fileAt(join(notes, "private", "data.json"), "{}\n");
  const inner = fileAt(join(notes, "private", "deep", "inner.md"), "# Inner\n");
  fileAt(join(notes, "private", "deep", marker), "");
  fileAt(join(notes, "private", "sub", "leaf.md"), "# Leaf\n");
  fileAt(join(notes, "private", "sub", "more", "m.md"), "# More\n");
  fileAt(join(notes, "drafts", "draft.md"), "# Draft\n");
  dirAt(notes, "drafts", marker);
  fileAt(join(notes, "scratch", "s.md"), "# Scratch\n");
  symlinkSync(join(root, "no-such-target"), join(notes, "scratch", marker));
  fileAt(join(notes, "later", marker), "");
  writeFileSync(laterDoc, "# Later\n\nsecond\n");

  const walked = await cli(host, ["ingest", "notes"]);
  assertExit(walked, 0, "ingest a tree with marked directories");
  assert.equal(walked.stdout, `added ${sourcesIn(home, "user").get("notes/a.md")} notes/a.md\n`);
  assert.equal(walked.stderr, `ingest: excluded directories skipped: 4\n${totals(1, 0, 0, 0)}`);
  assert.deepEqual([...sourcesIn(home, "user").keys()].sort(), ["notes/a.md", "notes/later/doc.md"]);
  const walkedJson = jsonOf(await cli(host, ["ingest", "--json", "notes"])) as {
    files: { status: string }[];
    skippedByExtension: Record<string, number>;
    excludedDirectories: number;
  };
  assert.deepEqual(
    [walkedJson.files.map((file) => file.status), walkedJson.skippedByExtension, walkedJson.excludedDirectories],
    [["unchanged"], {}, 4],
  );

  // Named directly: the marked directory, a directory and files below it, and a file reached through a link to an
  // unmarked directory below it (only its real path lies below the marker). Each fails alone; nothing is ingested.
  const shortcut = join(homeDir, "shortcut");
  symlinkSync(join(notes, "private", "sub"), shortcut);
  for (const [what, path] of [
    ["the marked directory", join(notes, "private")],
    ["a file in it", secret],
    ["a marked directory below it", join(notes, "private", "deep")],
    ["an unmarked directory below it", join(notes, "private", "sub")],
    ["a file two levels below", inner],
    ["a file through a linked parent", join(shortcut, "leaf.md")],
    ["a directory through a linked parent", join(shortcut, "more")],
    ["a directory marked by a directory", join(notes, "drafts")],
    ["a file marked by a dangling link", join(notes, "scratch", "s.md")],
    ["the marker itself", join(notes, "private", marker)],
  ] as const) {
    const before = documentCount(home, ["user"]);
    const result = await cli(host, ["ingest", path]);
    assertExit(result, 1, `ingest ${what}`);
    assert.equal(result.stdout, "", what);
    assert.match(
      result.stderr,
      new RegExp(`^error: Excluded: ${RegExp.escape(path)}: [^\\n]*${marker}[^\\n]*\\n${totals(0, 0, 0, 1)}$`),
    );
    assert.equal(documentCount(home, ["user"]), before, `${what}: nothing is ingested`);
  }
  const mixed = await cli(host, ["ingest", "--json", secret, join(notes, "a.md"), join(notes, "private")]);
  assertExit(mixed, 1, "ingest excluded and ordinary arguments together");
  assert.deepEqual(
    (jsonOf(mixed) as { files: { path: string; status: string; error?: { code: string } }[] }).files.map((file) => [
      file.path,
      file.status,
      file.error?.code,
    ]),
    [
      [secret, "failed", "Excluded"],
      [join(notes, "a.md"), "unchanged", undefined],
      [join(notes, "private"), "failed", "Excluded"],
    ],
  );

  // The document marked after it was ingested: refused by name too, still one version, still listed and readable.
  const named = await cli(host, ["ingest", laterDoc]);
  assertExit(named, 1, "ingest the tracked file below the new marker");
  assert.match(named.stderr, /^error: Excluded: /);
  const tracked = withStore(home, (store) => store.state.document({ scope: "user", docId: laterId, maxTier: "open" }));
  assert.deepEqual([tracked?.versions.length, tracked?.deleted], [1, false]);
  const read = await cli(host, ["read", laterId]);
  assertExit(read, 0, "read the tracked document");
  assert.match(read.stdout, /first/);
  assert.doesNotMatch(read.stdout, /second/);

  assertConfined(host, root);
});

// Guards two precedences of excluded directories: a missing argument below a marked
// directory is NotFound, checked before markers (core alone says Excluded), and a file below two marked directories
// is refused naming the outermost.
test("a missing argument below a marked directory is NotFound, and two markers name the outer one", async (t) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const host = fakeHost({ homeDir });
  assertExit(await cli(host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  const vault = dirAt(homeDir, "notes", "vault");
  fileAt(join(vault, ".agent-whisker-exclude"), "");
  fileAt(join(vault, "inner", ".agent-whisker-exclude"), "");
  const deep = fileAt(join(vault, "inner", "deep.md"), "# Deep\n");
  const missing = join(vault, "missing.md");
  const gone = await cli(host, ["ingest", missing]);
  assertExit(gone, 1, "ingest a missing file below the marker");
  assert.equal(gone.stderr, `error: NotFound: ${missing}: no such file or directory\n${totals(0, 0, 0, 1)}`);
  const doubly = await cli(host, ["ingest", deep]);
  assertExit(doubly, 1, "ingest a file below two markers");
  assert.equal(
    doubly.stderr,
    `error: Excluded: ${deep}: ${vault} holds .agent-whisker-exclude, which keeps it and everything below it out of the library\n${totals(0, 0, 0, 1)}`,
  );
  assertConfined(host, root);
});

/** tests/fixtures/convert: converter sample files and the real programs' output for them (see make-fixtures.ts in that directory). */
const CONVERT_FIXTURES = join(import.meta.dirname, "..", "fixtures", "convert");

/**
 * fakeHost fallback: pdftotext, qpdf and pandoc answer with recorded output chosen by file name (case-insensitive);
 * the pdftotext answer can be replaced (null for pdftotext answers 127: not found). Other commands get no answer (127).
 */
function recordedConverters(
  pdftotext?: { code: number | null; stdout?: string; stderr?: string } | null,
): (call: FakeCall) => { code?: number | null; stdout?: string; stderr?: string } | undefined {
  return (call) => {
    const path = call.args.at(call.command === "pdftotext" ? -2 : -1) ?? "";
    const recorded = (suffix: string) => ({
      stdout: readFileSync(join(CONVERT_FIXTURES, `${basename(path).toLowerCase()}.${suffix}`), "utf8"),
    });
    if (call.command === "pdftotext") {
      if (pdftotext === null) return { code: 127 };
      if (call.args[0] === "-v") return { stderr: POPPLER_V };
      return pdftotext ?? recorded("pdftotext.txt");
    }
    if (call.command === "qpdf") return recorded("qpdf.json");
    if (call.command === "pandoc") return recorded("pandoc.md");
    if (call.command === "python3" || call.command === "python") return { stdout: "Table\nA1=test\n" };
    return undefined;
  };
}

// Unsupported extensions are skipped, and stderr
// ends with per-extension skip counts (skippedByExtension in --json); the last line gives the added, updated,
// unchanged and failed counts; a file whose conversion fails (NoTextLayer, NotAvailable) fails alone, and files
// after it in the same batch are ingested as usual.
test("a folder of PDF, docx and other files goes in, other extensions are counted as skipped, and totals close the run", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  const host = fakeHost({ homeDir, fallback: recordedConverters() });
  assertExit(await cli(host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  const content = dirAt(homeDir, "content");
  copyFileSync(join(CONVERT_FIXTURES, "orchard-handbook.pdf"), join(content, "orchard-handbook.pdf"));
  copyFileSync(join(CONVERT_FIXTURES, "scanned-page.pdf"), join(content, "scanned-page.pdf"));
  copyFileSync(join(CONVERT_FIXTURES, "garden-plan.docx"), join(content, "garden-plan.docx"));
  mkdirSync(join(content, "sub"));
  copyFileSync(join(CONVERT_FIXTURES, "river-survey.pdf"), join(content, "sub", "River-Survey.PDF"));
  fileAt(join(content, "notes.md"), "# Notes\n");
  fileAt(join(content, "data.json"), "{}\n");
  fileAt(join(content, "a.csv"), "x\n");
  fileAt(join(content, "sub", "b.CSV"), "y\n");
  fileAt(join(content, "README"), "readme\n");
  fileAt(join(content, ".DS_Store"), "hidden files are not counted\n");

  const first = await cli(host, ["ingest", "content"]);
  assertExit(first, 1, "one PDF has no text layer");
  const docs = sourcesIn(home, "user");
  const sources = [
    "content/a.csv",
    "content/garden-plan.docx",
    "content/notes.md",
    "content/orchard-handbook.pdf",
    "content/sub/River-Survey.PDF",
    "content/sub/b.CSV",
  ];
  assert.deepEqual([...docs.keys()].sort(), sources);
  assert.equal(first.stdout, sources.map((source) => `added ${docs.get(source)} ${source}\n`).join(""));
  const scanned = join(content, "scanned-page.pdf");
  assert.match(
    first.stderr,
    new RegExp(
      `^error: NoTextLayer: ${RegExp.escape(scanned)}: [^\\n]*OCR[^\\n]*\\n` +
        "ingest: skipped by extension: \\(none\\) 1, \\.json 1\\n" +
        "ingest: 6 added, 0 moved, 0 updated, 0 unchanged, 1 failed\\n$",
    ),
  );

  const noPdftotext = fakeHost({ homeDir, fallback: recordedConverters(null) });
  const second = await cli(noPdftotext, ["ingest", "--json", "content"]);
  assertExit(second, 1, "pdftotext is missing");
  const report = jsonOf(second) as {
    files: { path: string; status: string; error?: { code: string } }[];
    skippedByExtension: Record<string, number>;
  };
  assert.deepEqual(
    report.files.map((file) => [file.path.slice(content.length + 1), file.status, file.error?.code]),
    [
      ["a.csv", "unchanged", undefined],
      ["garden-plan.docx", "unchanged", undefined],
      ["notes.md", "unchanged", undefined],
      ["orchard-handbook.pdf", "unchanged", undefined],
      ["scanned-page.pdf", "failed", "NotAvailable"],
      [join("sub", "River-Survey.PDF"), "unchanged", undefined],
      [join("sub", "b.CSV"), "unchanged", undefined],
    ],
  );
  assert.deepEqual(report.skippedByExtension, { "": 1, ".json": 1 });
  assert.match(second.stderr, /\ningest: 0 added, 0 moved, 0 updated, 6 unchanged, 1 failed\n$/);
  assert.match(second.stderr, /NotAvailable: [^\n]*pdftotext/);

  assertConfined(host, root, { allowedCommands: ["pdftotext", "qpdf", "pandoc", "python", "python3"] });
  assertConfined(noPdftotext, root, { allowedCommands: ["pdftotext", "qpdf", "pandoc", "python", "python3"] });
});

// Guards --dry-run: it reports, from ingest's own walk and without a store, every file a real ingest then takes, and
// every entry the walk passes over with its reason; an argument that fails alone is reported as ingest reports it.
test("ingest --dry-run lists what ingest would take and what it skips, without a store", async (t: TestContext) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  const host = fakeHost({ homeDir });
  const notes = dirAt(homeDir, "notes");
  fileAt(join(notes, "a.md"), "# A\n");
  fileAt(join(notes, "sub", "b.txt"), "b\n");
  fileAt(join(notes, "data.json"), "{}\n");
  fileAt(join(notes, ".hidden.md"), "# Hidden\n");
  fileAt(join(notes, "node_modules", "x.md"), "# X\n");
  fileAt(join(notes, "kept", ".agent-whisker-exclude"), "");
  fileAt(join(notes, "kept", "k.md"), "# K\n");
  symlinkSync(join(notes, "a.md"), join(notes, "link.md"));
  const missing = join(homeDir, "nowhere.md");

  const dry = await cli(host, ["ingest", "--dry-run", "--json", "notes", missing]);
  assertExit(dry, 1, "a dry run with a missing argument");
  assert.equal(existsSync(home), false, "a dry run makes no store");
  const value = jsonOf(dry) as {
    dryRun: boolean;
    files: { path: string; status: string; bytes?: number; error?: { code: string } }[];
    skipped: { path: string; reason: string }[];
    skippedByExtension: Record<string, number>;
    excludedDirectories: number;
  };
  assert.equal(value.dryRun, true);
  assert.deepEqual(
    value.files.map((file) => [file.path, file.status, file.bytes ?? file.error?.code]),
    [
      [join(notes, "a.md"), "ready", 4],
      [join(notes, "sub", "b.txt"), "ready", 2],
      [missing, "failed", "NotFound"],
    ],
  );
  assert.deepEqual(value.skipped.map((skip) => [skip.path.slice(notes.length + 1), skip.reason]).sort(), [
    [".hidden.md", "hidden"],
    ["data.json", "extension"],
    ["kept", "excluded"],
    ["link.md", "symlink"],
    ["node_modules", "nodeModules"],
  ]);
  assert.deepEqual([value.skippedByExtension, value.excludedDirectories], [{ ".json": 1 }, 1]);

  // A real ingest of the same tree takes exactly the files the dry run called ready.
  assertExit(await cli(host, ["init"], { keyStore: memoryKeyStore() }), 0, "init");
  const real = jsonOf(await cli(host, ["ingest", "--json", "notes"])) as { files: { path: string }[] };
  assert.deepEqual(
    real.files.map((file) => file.path),
    value.files.filter((file) => file.status === "ready").map((file) => file.path),
  );
  assertConfined(host, root);
});

test("directory ingestion takes tables by default and images with --ocr, respecting exclusions", async (t) => {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const host = fakeHost({ homeDir });
  const docs = dirAt(homeDir, "docs");
  const names = ["a.CSV", "b.tsv", "c.XLSM", "d.xlsx", "e.JpEg", "f.png", "g.WebP", "h.TIFF"];
  for (const name of names) fileAt(join(docs, name), "");
  fileAt(join(docs, "private", ".agent-whisker-exclude"), "");
  fileAt(join(docs, "private", "scan.jpg"), "");
  const planned = async (...args: string[]) => {
    const report = await cli(host, ["ingest", "--dry-run", "--json", ...args]);
    assertExit(report, 0, "preview");
    const { files } = jsonOf(report) as { files: { path: string }[] };
    return files.map(({ path }) => basename(path));
  };
  assert.deepEqual(await planned("docs"), names.slice(0, 4));
  assert.deepEqual(await planned("--ocr", "--refresh", "docs"), names);
  assert.deepEqual(await planned("--ocr-lang", "chi_tra+eng", "docs"), names);
  const invalid = await cli(host, ["ingest", "--dry-run", "--ocr-lang", "../model", "docs"]);
  assert.notEqual(invalid.code, 0);
  assert.deepEqual(await planned(join(docs, "f.png")), ["f.png"]);
  assertConfined(host, root);
});
