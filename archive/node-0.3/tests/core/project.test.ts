// Tests project registration, path/remote resolution, catalog queries, and section reads using only temporary synthetic data.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { AppendInput } from "../../packages/core/src/append.ts";
import type { Outline } from "../../packages/core/src/extract.ts";
import { extractFile, extractorFor } from "../../packages/core/src/extractors.ts";
import { newDocId, newProjectId, type Tier } from "../../packages/core/src/ids.ts";
import { normalizeGitUrl } from "../../packages/core/src/project.ts";
import type { DocKind } from "../../packages/core/src/reducers/library.ts";
import type { Store } from "../../packages/core/src/store.ts";
import { allRows, openJournal } from "./journal-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import { open, recordOutcomes, resolveAlias } from "./state-helpers.ts";
import { newStore, scopeDir, tempDir, throwsStoreError } from "./store-helpers.ts";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Device ID used by newStore; local path aliases carry this ID. */
const DEVICE = "test-device";

/** New store and open handle, plus an empty work directory under a real temporary path. */
function setUp(t: TestContext): { home: string; store: Store; work: string } {
  const dir = realpathSync(tempDir(t));
  const home = newStore(dir);
  const store = open(t, home);
  const work = join(dir, "work");
  mkdirSync(work);
  return { home, store, work };
}

/** Creates a directory and parents, returning its path. */
function dirAt(...parts: string[]): string {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

/** Git configuration text, including [remote "origin"] when url is supplied. */
function gitConfig(url?: string): string {
  const core = "[core]\n\trepositoryformatversion = 0\n\tbare = false\n";
  if (url === undefined) return core;
  return `${core}[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n`;
}

/** Creates dir/.git/config for a normal repository and returns dir. */
function makeRepo(dir: string, url?: string): string {
  dirAt(dir, ".git");
  writeFileSync(join(dir, ".git", "config"), gitConfig(url));
  return dir;
}

/** Appends project.alias directly, bypassing addProject to create a single-alias claim; tier defaults to open. */
function declare(
  store: Store,
  projectId: string,
  alias: { type: string; value: string; deviceId: string },
  tier: Tier = "open",
): void {
  store.append({
    scope: `project:${projectId}`,
    tier,
    stream: "registry",
    kind: "project.alias",
    subject: projectId,
    actor: "human",
    entry: "test",
    payload: { alias },
  });
}

/** Git alias with the required empty deviceId for non-path aliases. */
const gitAlias = (value: string) => ({ type: "git", value, deviceId: "" });
/** Path alias on the local device. */
const pathAlias = (value: string, deviceId = DEVICE) => ({ type: "path", value, deviceId });

/**
 * Writes name under scopeDir(store, dir, scope) and ingests it with dir as the home directory, so its label is name;
 * returns result, text bytes, and outline independently computed by extractFile.
 */
function ingest(
  store: Store,
  dir: string,
  options: { scope: string; tier?: Tier; name: string; content: string; docKind?: DocKind; title?: string },
): { docId: string; version: string; textBytes: Uint8Array; outline: Outline; title: string } {
  const path = join(scopeDir(store, dir, options.scope), options.name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, options.content);
  const input = {
    scope: options.scope,
    tier: options.tier ?? "open",
    path,
    docKind: options.docKind ?? "note",
    ...(options.title === undefined ? {} : { title: options.title }),
  };
  const result = store.ingestFile(input, { homeDir: dir });
  const extraction = extractFile(extractorFor(path), path, new Uint8Array(Buffer.from(options.content, "utf8")));
  const title = options.title ?? extraction.outline.sections.find((s) => s.level === 1)?.title ?? options.name;
  return {
    docId: result.docId,
    version: result.version,
    textBytes: extraction.textBytes,
    outline: extraction.outline,
    title,
  };
}

/** Decodes UTF-8 bytes in [start, end). */
const slice = (bytes: Uint8Array, start: number, end: number): string =>
  Buffer.from(bytes.subarray(start, end)).toString("utf8");

/** Direct library event for fixtures: deletion, put-only documents, or the same ID in multiple scopes. */
function libraryEvent(
  scope: string,
  tier: Tier,
  kind: string,
  subject: string,
  payload: Record<string, unknown>,
  requires?: string[],
): AppendInput {
  return {
    scope,
    tier,
    stream: "library",
    kind,
    subject,
    actor: "human",
    entry: "test",
    payload,
    ...(requires === undefined ? {} : { requires }),
  };
}

// ---------------------------------------------------------------------------
// normalizeGitUrl
// ---------------------------------------------------------------------------

test("git remotes written differently normalise to one alias and never keep credentials", () => {
  // Accept scheme://[user[:password]@]host[:port]/path and [user@]host:path.
  // Lowercase host, discard credentials/port, trim leading/trailing slashes and trailing .git, preserving path case.
  // Return null for local paths, file URLs, unknown syntax, or results violating string constraints.
  const same = [
    "git@github.com:Owner/Repo.git",
    "https://user:token@GitHub.com/Owner/Repo/",
    "https://github.com/Owner/Repo",
    "https://github.com/Owner/Repo.git",
    "https://github.com/Owner/Repo.git/",
    "http://github.com//Owner/Repo",
    "ssh://git@github.com/Owner/Repo.git",
    "ssh://git@github.com:22/Owner/Repo.git",
    "SSH://git@GITHUB.COM:2222/Owner/Repo",
    "git://github.com/Owner/Repo.git",
    "git+ssh://git@github.com/Owner/Repo.git",
    "github.com:Owner/Repo",
    "github.com:/Owner/Repo.git",
    "user:口令]@github.com:Owner/Repo.git",
  ];
  for (const url of same) assert.equal(normalizeGitUrl(url), "github.com/Owner/Repo", url);
  // Preserve path case and everything outside the host.
  assert.equal(normalizeGitUrl("git@gitlab.example.org:Group/Sub/Project.git"), "gitlab.example.org/Group/Sub/Project");
  assert.equal(normalizeGitUrl("https://example.org/owner/repo.GIT"), "example.org/owner/repo.GIT");
  assert.equal(normalizeGitUrl("ssh://[::1]:2222/srv/repo.git"), "[::1]/srv/repo");

  // Never persist passwords, tokens, users, or ports in aliases; discard query/fragment too because they may contain tokens.
  const secrets = [
    ["https://x-access-token:ghp_SECRET0123456789@github.com/Owner/Repo.git", "github.com/Owner/Repo"],
    ["https://oauth2:glpat-SECRET@gitlab.com:8443/team/app", "gitlab.com/team/app"],
    ["https://user:p%40ss:w@rd@host.example/a/b", "host.example/a/b"],
    ["https://host.example/a/b?private_token=SECRET#frag", "host.example/a/b"],
    ["ssh://deploy:SECRET@host.example:22/a/b.git", "host.example/a/b"],
  ] as const;
  for (const [url, expected] of secrets) {
    const normalised = normalizeGitUrl(url);
    assert.equal(normalised, expected, url);
    for (const secret of [
      "SECRET",
      "ghp_",
      "x-access-token",
      "oauth2",
      "glpat",
      "deploy",
      "p%40ss",
      "8443",
      ":22",
      "frag",
    ]) {
      assert.ok(!normalised?.includes(secret), `${url} kept ${secret}`);
    }
  }

  // Local paths, file URLs, and unknown syntax return null.
  const rejected = [
    "file:///Users/me/repo",
    "FILE://host/repo",
    "/Users/me/repo",
    "/srv/repo.git",
    "./repo",
    "../repo",
    ".",
    "",
    "repo",
    "https://github.com",
    "https://github.com/",
    "https:///Owner/Repo",
    "https://user@/Owner/Repo",
    "github.com:",
    "github.com:/",
    "github.com:.git",
    "@github.com:Owner/Repo",
    "https://host:port/Owner/Repo",
    "https://ho st/Owner/Repo",
    // An unescaped slash in a password ends the authority; the remainder and real host can land in the path,
    // separated by @. Reject that alias rather than risk writing credentials to the journal.
    "https://someone:123/tail@host.example/a/b",
    "someone:first/tail@host.example:a/b",
    "git@host.example:team@org/repo",
    // Check @ even after ? or #: stripping query/fragment first could hide it.
    // With an unescaped slash and ?/# in credentials, user:/secret#x can parse as host user and path /secret,
    // leaking part of the password into alias user/secret.
    "https://user:/secret#x@github.com/Owner/Repo",
    "https://user:123/456?x@github.com/Owner/Repo",
    "https://user:/sec?ret@github.com/Owner/Repo.git",
  ];
  for (const url of rejected) assert.equal(normalizeGitUrl(url), null, url);

  // Reject results over 1024 bytes, U+0000, or lone surrogates; exactly 1024 bytes is allowed.
  const host = "github.com/";
  assert.equal(
    normalizeGitUrl(`https://${host}${"a".repeat(1024 - host.length)}`),
    `${host}${"a".repeat(1024 - host.length)}`,
  );
  assert.equal(normalizeGitUrl(`https://${host}${"a".repeat(1025 - host.length)}`), null);
  assert.equal(normalizeGitUrl(`git@github.com:${"路".repeat(400)}`), null);
  assert.equal(normalizeGitUrl("https://github.com/Owner/a\u0000b"), null);
  assert.equal(normalizeGitUrl("https://github.com/Owner/\ud800"), null);

  // Long slash runs followed by other characters can trigger quadratic trailing-slash regex behavior
  // (40000 slashes took about half a second, while config permits 1 MiB).
  // Reject URLs over 4096 characters and use linear trimming; these three long cases must return null promptly,
  // since 900000 slashes would otherwise take minutes.
  const started = performance.now();
  assert.equal(normalizeGitUrl(`https://github.com/a${"/".repeat(900_000)}b`), null);
  assert.equal(normalizeGitUrl(`https://github.com/a${"/".repeat(900_000)}b.git`), null);
  assert.equal(normalizeGitUrl(`git@github.com:a${"/".repeat(900_000)}b`), null);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `three over-long remotes took ${Math.round(elapsed)} ms`);
  // Within the limit, trim all trailing slashes, including after .git; accept exactly 4096 characters but not 4097.
  assert.equal(normalizeGitUrl(`https://github.com/Owner/Repo${"/".repeat(2000)}`), "github.com/Owner/Repo");
  assert.equal(normalizeGitUrl(`https://github.com/Owner/Repo.git${"/".repeat(2000)}`), "github.com/Owner/Repo");
  assert.equal(normalizeGitUrl(`https://github.com${"/".repeat(2000)}Owner/Repo`), "github.com/Owner/Repo");
  const atCap = `https://github.com/Owner/Repo${"/".repeat(4096 - "https://github.com/Owner/Repo".length)}`;
  assert.equal(atCap.length, 4096);
  assert.equal(normalizeGitUrl(atCap), "github.com/Owner/Repo");
  assert.equal(normalizeGitUrl(`${atCap}/`), null);
});

// ---------------------------------------------------------------------------
// resolveProject
// ---------------------------------------------------------------------------

test("a directory resolves to its project by git remote, then by path", (t) => {
  // Resolve real cwd and search upward for a .git file/directory. At that root, try normalized remote first,
  // then the root's local-device path alias. Without a root, try ancestor paths nearest first.
  // Resolve all candidates in one state read, with only one projection round.
  const { store, work } = setUp(t);
  const resolve = (cwd: string, maxTier: Tier = "personal") => store.resolveProject({ cwd, maxTier });
  const found = (projectId: string, root: string, via: "git" | "path") => ({
    projectId,
    scope: `project:${projectId}`,
    root,
    via,
  });

  // Registered A has git/path aliases; resolving a deep child finds A by git with A as root.
  const a = makeRepo(join(work, "a"), "git@github.com:Owner/A.git");
  const deep = dirAt(a, "src", "deep", "er");
  const pa = store.addProject({ root: a, actor: "human", entry: "test" }).projectId;
  assert.deepEqual(resolve(deep), found(pa, a, "git"));
  assert.deepEqual(resolve(a), found(pa, a, "git"));
  // A second checkout with an equivalent remote URL resolves to the same project, but uses its own checkout root.
  const aCopy = makeRepo(join(work, "a-copy"), "https://github.com/Owner/A");
  assert.deepEqual(resolve(aCopy), found(pa, aCopy, "git"));

  // B registered before adding its remote has only a path alias, so an unregistered remote falls back to path.
  const b = makeRepo(join(work, "b"));
  const pb = store.addProject({ root: b, actor: "human", entry: "test" }).projectId;
  writeFileSync(join(b, ".git", "config"), gitConfig("git@github.com:Owner/B.git"));
  assert.deepEqual(resolve(dirAt(b, "docs")), found(pb, b, "path"));
  // Git precedes path: C's path claims X, remote claims Y, and Y wins.
  const c = makeRepo(join(work, "c"), "git@github.com:Owner/C.git");
  const [px, py] = [newProjectId(), newProjectId()];
  declare(store, px, pathAlias(c));
  declare(store, py, gitAlias("github.com/Owner/C"));
  assert.deepEqual(resolve(c), found(py, c, "git"));
  // Path aliases are device-local; the same path on another device must not match.
  const d = makeRepo(join(work, "d"));
  declare(store, newProjectId(), pathAlias(d, "other-device"));
  assert.equal(resolve(d), null);
  // Resolve in maxTier's view: sensitive claims are visible only in sensitive.
  const e = makeRepo(join(work, "e"));
  const pe = newProjectId();
  declare(store, pe, pathAlias(e), "sensitive");
  assert.equal(resolve(e, "personal"), null);
  assert.deepEqual(resolve(e, "sensitive"), found(pe, e, "path"));

  // Outside repositories, try ancestor path aliases nearest first.
  const plain = dirAt(work, "plain");
  const inner = dirAt(plain, "inner");
  const leaf = dirAt(inner, "x", "y");
  const pPlain = store.addProject({ root: plain, actor: "human", entry: "test" }).projectId;
  const pInner = store.addProject({ root: inner, actor: "human", entry: "test" }).projectId;
  assert.deepEqual(resolve(leaf), found(pInner, inner, "path"));
  assert.deepEqual(resolve(inner), found(pInner, inner, "path"));
  assert.deepEqual(resolve(dirAt(plain, "other")), found(pPlain, plain, "path"));
  // Even with many ancestors from leaf, resolve all candidates in one projection round.
  const outcomes = recordOutcomes(t);
  const before = outcomes.length;
  resolve(leaf);
  assert.equal(outcomes.length - before, 1, "resolveProject read the state more than once");
  // Once a repository root is found, ignore higher path aliases; an unregistered repo under plain cannot resolve as plain.
  assert.equal(resolve(makeRepo(join(plain, "nested-repo"))), null);

  // Worktree .git points to the main repo's .git/worktrees/<name>; its relative commondir locates the main config.
  const main = makeRepo(join(work, "main"), "https://github.com/Owner/Wt.git");
  const wtGitDir = dirAt(main, ".git", "worktrees", "wt");
  writeFileSync(join(wtGitDir, "commondir"), "../..\n");
  writeFileSync(join(wtGitDir, "config"), gitConfig("git@github.com:Owner/NotThisOne.git"));
  const wt = dirAt(work, "wt");
  writeFileSync(join(wt, ".git"), `gitdir: ${wtGitDir}\n`);
  const pWt = newProjectId();
  declare(store, pWt, gitAlias("github.com/Owner/Wt"));
  assert.deepEqual(resolve(dirAt(wt, "lib")), found(pWt, wt, "git"));
  // Submodule .git points to a root-relative gitdir without commondir; read its own config.
  const sup = makeRepo(join(work, "super"), "git@github.com:Owner/Super.git");
  const modules = dirAt(sup, ".git", "modules", "sub");
  writeFileSync(join(modules, "config"), gitConfig("git@example.org:Owner/Sub.git"));
  const sub = dirAt(sup, "sub");
  writeFileSync(join(sub, ".git"), "gitdir: ../.git/modules/sub\n");
  const pSub = newProjectId();
  declare(store, pSub, gitAlias("example.org/Owner/Sub"));
  assert.deepEqual(resolve(dirAt(sub, "src")), found(pSub, sub, "git"));

  // An unreadable remote still establishes the root but contributes no git candidate.
  // Each malformed repo sits under registered plain and has a registered remote; null proves neither fallback leaked.
  // Registering its path afterward must make path resolution succeed.
  const pBroken = newProjectId();
  declare(store, pBroken, gitAlias("github.com/Owner/Broken"));
  const brokenUrl = "git@github.com:Owner/Broken.git";
  const broken: Record<string, string> = {};
  // Config exceeds 1 MiB.
  broken.bigConfig = makeRepo(join(plain, "big-config"));
  writeFileSync(join(broken.bigConfig, ".git", "config"), `${gitConfig(brokenUrl)}#${"x".repeat(1024 * 1024)}\n`);
  // Malformed .git file.
  broken.badGitFile = dirAt(plain, "bad-git-file");
  writeFileSync(join(broken.badGitFile, ".git"), `not a gitdir line\n${gitConfig(brokenUrl)}`);
  // Syntactically valid .git file exceeds 4096 bytes.
  const goodGitDir = dirAt(plain, "real-git-dir");
  writeFileSync(join(goodGitDir, "config"), gitConfig(brokenUrl));
  broken.bigGitFile = dirAt(plain, "big-git-file");
  writeFileSync(join(broken.bigGitFile, ".git"), `gitdir: ${goodGitDir}\n${" ".repeat(4096)}`);
  // commondir exceeds 4096 bytes.
  const bigCommon = dirAt(plain, "big-common-git");
  writeFileSync(join(bigCommon, "commondir"), `${goodGitDir}\n${" ".repeat(4096)}`);
  // An unreadable commondir must not fall back to gitdir/config; plant a remote there to detect that mistake.
  writeFileSync(join(bigCommon, "config"), gitConfig(brokenUrl));
  broken.bigCommondir = dirAt(plain, "big-commondir");
  writeFileSync(join(broken.bigCommondir, ".git"), `gitdir: ${bigCommon}\n`);
  // gitdir points to a missing directory.
  broken.missingGitDir = dirAt(plain, "missing-git-dir");
  writeFileSync(join(broken.missingGitDir, ".git"), `gitdir: ${join(plain, "nowhere")}\n`);
  // Remote subsection is not exactly origin (case differs), or only another remote exists.
  broken.otherRemote = makeRepo(join(plain, "other-remote"));
  writeFileSync(
    join(broken.otherRemote, ".git", "config"),
    `[remote "Origin"]\n\turl = ${brokenUrl}\n[remote "upstream"]\n\turl = ${brokenUrl}\n`,
  );
  for (const [label, root] of Object.entries(broken)) {
    assert.equal(resolve(root), null, `${label}: resolved past its root or read a remote it should not`);
    const added = store.addProject({ root, actor: "human", entry: "test" });
    assert.deepEqual(added.aliasesAdded, [{ type: "path", value: root }], label);
    assert.deepEqual(resolve(root), found(added.projectId, root, "path"), label);
  }
  // Section names are case-insensitive; use the last URL, trimming surrounding whitespace and paired quotes.
  const quoted = makeRepo(join(work, "quoted"));
  writeFileSync(
    join(quoted, ".git", "config"),
    `[REMOTE "origin"]\n\turl = git@github.com:Owner/First.git\n[core]\n\tbare = false\n[Remote "origin"]\n  url  =  "git@github.com:Owner/Quoted.git"  \n`,
  );
  const pQuoted = newProjectId();
  declare(store, pQuoted, gitAlias("github.com/Owner/Quoted"));
  assert.deepEqual(resolve(quoted), found(pQuoted, quoted, "git"));

  // Resolve symlink cwd to the real repository root.
  const link = join(work, "link-to-a-src");
  symlinkSync(join(a, "src"), link);
  assert.deepEqual(resolve(link), found(pa, a, "git"));
  // Missing directories and files return null.
  assert.equal(resolve(join(work, "no-such-dir")), null);
  writeFileSync(join(work, "a-file"), "x");
  assert.equal(resolve(join(work, "a-file")), null);
  // No match returns null.
  assert.equal(resolve(dirAt(work, "unregistered", "deeper")), null);

  // Require absolute cwd, valid maxTier, and no unknown fields.
  for (const bad of [
    { cwd: "relative/dir", maxTier: "open" },
    { cwd: "./a", maxTier: "open" },
    { cwd: "", maxTier: "open" },
    { cwd: 42, maxTier: "open" },
    { cwd: `${a}\u0000x`, maxTier: "open" },
    { cwd: a, maxTier: "secret" },
    { cwd: a },
    { cwd: a, maxTier: "open", scope: "user" },
    null,
    [a],
  ]) {
    throwsStoreError(() => store.resolveProject(bad as never), "InvalidArgument");
  }
});

// ---------------------------------------------------------------------------
// addProject
// ---------------------------------------------------------------------------

test("adding a project twice adds nothing, and from a second checkout adds only the path alias", (t) => {
  // Register in one write transaction: acquire the lock, read sensitive state, then append.
  // Reuse an existing alias owner and add missing aliases. Conflicting owners throw InvalidEvent without writes.
  // With no owner append project.put (default name is root's basename) and one project.alias per alias.
  // Events use project:<ID>/open/registry; aliasesAdded contains { type, value }, git before path.
  const { home, store, work } = setUp(t);
  const db = openJournal(t, home);
  const rows = () => allRows(db);

  const app = makeRepo(join(work, "app"), "git@github.com:Owner/App.git");
  const first = store.addProject({ root: app, actor: "agent:pi", entry: "cli" });
  assert.equal(first.created, true);
  assert.match(first.projectId, /^p_[A-Za-z0-9_-]{21}[AQgw]$/);
  assert.deepEqual(first.aliasesAdded, [
    { type: "git", value: "github.com/Owner/App" },
    { type: "path", value: app },
  ]);
  // Append put/git alias/path alias in the project's open registry stream, with project ID as subject.
  const written = rows();
  assert.equal(written.length, 3);
  assert.deepEqual(
    written.map((row) => ({
      scope: row.scope,
      tier: row.tier,
      stream: row.stream,
      kind: row.kind,
      subject: row.subject,
      actor: row.actor,
      entry: row.entry,
      payload: JSON.parse(String(row.payload)),
    })),
    [
      { kind: "project.put", payload: { name: "app" } },
      { kind: "project.alias", payload: { alias: gitAlias("github.com/Owner/App") } },
      { kind: "project.alias", payload: { alias: pathAlias(app) } },
    ].map((event) => ({
      scope: `project:${first.projectId}`,
      tier: "open",
      stream: "registry",
      subject: first.projectId,
      actor: "agent:pi",
      entry: "cli",
      ...event,
    })),
  );
  assert.deepEqual(store.state.projects({ maxTier: "open" }), [
    { projectId: first.projectId, scope: `project:${first.projectId}`, name: "app" },
  ]);
  assert.equal(resolveAlias(store, { type: "git", value: "github.com/Owner/App", maxTier: "open" }), first.projectId);

  // Re-registering is a no-op even through a symlink or with name supplied; real paths match and existing projects are not renamed.
  assert.deepEqual(store.addProject({ root: app, actor: "human", entry: "cli" }), {
    projectId: first.projectId,
    created: false,
    aliasesAdded: [],
  });
  const link = join(work, "app-link");
  symlinkSync(app, link);
  assert.deepEqual(store.addProject({ root: link, name: "Renamed", actor: "human", entry: "cli" }), {
    projectId: first.projectId,
    created: false,
    aliasesAdded: [],
  });
  assert.equal(rows().length, 3);

  // Equivalent remote in another checkout adds only its path alias.
  const app2 = makeRepo(join(work, "checkouts", "app"), "https://github.com/Owner/App.git");
  assert.deepEqual(store.addProject({ root: app2, actor: "human", entry: "cli" }), {
    projectId: first.projectId,
    created: false,
    aliasesAdded: [{ type: "path", value: app2 }],
  });
  const afterSecond = rows();
  assert.equal(afterSecond.length, 4);
  assert.equal(afterSecond[3]?.kind, "project.alias");
  assert.equal(afterSecond[3]?.scope, `project:${first.projectId}`);
  assert.deepEqual(JSON.parse(String(afterSecond[3]?.payload)), { alias: pathAlias(app2) });
  // A registered path with a newly added remote gains its git alias.
  const lib = makeRepo(join(work, "lib"));
  const libProject = store.addProject({ root: lib, actor: "human", entry: "cli" });
  assert.deepEqual(libProject.aliasesAdded, [{ type: "path", value: lib }]);
  writeFileSync(join(lib, ".git", "config"), gitConfig("git@github.com:Owner/Lib.git"));
  assert.deepEqual(store.addProject({ root: lib, actor: "human", entry: "cli" }), {
    projectId: libProject.projectId,
    created: false,
    aliasesAdded: [{ type: "git", value: "github.com/Owner/Lib" }],
  });

  // Conflicting alias owners throw InvalidEvent naming both projects, without writes.
  const clash = makeRepo(join(work, "clash"));
  const clashProject = store.addProject({ root: clash, actor: "human", entry: "cli" }).projectId;
  writeFileSync(join(clash, ".git", "config"), gitConfig("git@github.com:Owner/App.git"));
  const before = rows().length;
  const error = throwsStoreError(() => store.addProject({ root: clash, actor: "human", entry: "cli" }), "InvalidEvent");
  assert.ok(error.message.includes(first.projectId) && error.message.includes(clashProject), error.message);
  assert.equal(rows().length, before);

  // Directories without remotes get only path aliases; name uses the supplied value or root's basename.
  const notes = dirAt(work, "my notes");
  const plain = store.addProject({ root: notes, actor: "human", entry: "cli" });
  assert.equal(plain.created, true);
  assert.deepEqual(plain.aliasesAdded, [{ type: "path", value: notes }]);
  const named = store.addProject({ root: dirAt(work, "named"), name: "A Better Name", actor: "human", entry: "cli" });
  const names = new Map(store.state.projects({ maxTier: "sensitive" }).map((p) => [p.projectId, p.name]));
  assert.equal(names.get(plain.projectId), "my notes");
  assert.equal(names.get(named.projectId), "A Better Name");
  const plainRows = rows().filter((row) => row.scope === `project:${plain.projectId}`);
  assert.deepEqual(
    plainRows.map((row) => [row.kind, JSON.parse(String(row.payload))]),
    [
      ["project.put", { name: "my notes" }],
      ["project.alias", { alias: pathAlias(notes) }],
    ],
  );

  // Invalid arguments throw InvalidEvent without writes.
  const count = rows().length;
  writeFileSync(join(work, "a-file"), "x");
  for (const bad of [
    { root: "relative", actor: "human", entry: "cli" },
    { root: join(work, "missing"), actor: "human", entry: "cli" },
    { root: join(work, "a-file"), actor: "human", entry: "cli" },
    { root: app, actor: "nobody", entry: "cli" },
    { root: app, actor: "human", entry: "CLI" },
    { root: app, entry: "cli" },
    { root: app, actor: "human" },
    { root: app, name: 7, actor: "human", entry: "cli" },
    { root: app, name: "\ud800", actor: "human", entry: "cli" },
    { root: app, actor: "human", entry: "cli", scope: "user" },
    null,
  ]) {
    throwsStoreError(() => store.addProject(bad as never), "InvalidEvent");
  }
  assert.equal(rows().length, count);
});

// ---------------------------------------------------------------------------
// catalog and readSection
// ---------------------------------------------------------------------------

test("catalog pages through documents and readSection cuts on a character boundary", (t) => {
  // catalog lists visible undeleted documents by (scope, docId), with limit 1..200 (default 50).
  // Pass next unchanged as after; after is <scope> <docId>, with malformed cursors producing InvalidArgument.
  // Items include docId/scope/tier/docKind/title/source/version/bytes; unversioned documents use null/0.
  // docKinds optionally filters kinds. readSection uses an outline interval, mutually exclusive with start/end;
  // otherwise start defaults to 0 and end to EOF. Non-character boundaries throw NotACharBoundary.
  // outline=true includes parsed outline. Deleted documents are hidden from catalog and from readSection, even by known ID.
  const { store, work } = setUp(t);
  const files = dirAt(work, "files");
  const project = `project:${newProjectId()}`;

  const docs = [
    ingest(store, files, { scope: "user", name: "u1.md", content: "# User one\n\nhello\n" }),
    ingest(store, files, { scope: "user", name: "u2.txt", content: "plain 文本\n", docKind: "paper" }),
    ingest(store, files, { scope: "user", name: "u3.md", content: "# Three\n", docKind: "skill" }),
    ingest(store, files, { scope: project, name: "p1.md", content: "# P one\n\n## 小节\n\n内容😀\n" }),
    ingest(store, files, { scope: project, name: "p2.md", content: "no heading\n", docKind: "paper", title: "Custom" }),
    ingest(store, files, { scope: project, name: "p3.md", content: "# Web\n", docKind: "web" }),
    ingest(store, files, { scope: project, name: "p4.md", content: "# Gone\n" }),
  ];
  const sourceOf = ["u1.md", "u2.txt", "u3.md", "p1.md", "p2.md", "p3.md", "p4.md"];
  const scopeOf = ["user", "user", "user", project, project, project, project];
  const kindOf: DocKind[] = ["note", "paper", "skill", "note", "paper", "web", "note"];
  // Delete p4 and create a user-scope put-only document with no version.
  const gone = docs[6];
  assert.ok(gone !== undefined);
  store.append(libraryEvent(project, "open", "doc.delete", gone.docId, {}));
  // Without a location, its label is its title.
  const pending = newDocId("open");
  store.append(libraryEvent("user", "open", "doc.put", pending, { docKind: "web", title: "Not yet" }));

  // Expected catalog uses byte order by (scope, docId); ASCII makes JS < equivalent.
  const expected = [
    ...docs.slice(0, 6).map((doc, i) => ({
      docId: doc.docId,
      scope: scopeOf[i] as string,
      tier: "open",
      docKind: kindOf[i],
      title: doc.title,
      source: sourceOf[i],
      version: doc.version as string | null,
      bytes: doc.textBytes.byteLength,
    })),
    {
      docId: pending,
      scope: "user",
      tier: "open",
      docKind: "web",
      title: "Not yet",
      source: "Not yet",
      version: null,
      bytes: 0,
    },
  ].sort((x, y) =>
    x.scope < y.scope ? -1 : x.scope > y.scope ? 1 : x.docId < y.docId ? -1 : x.docId > y.docId ? 1 : 0,
  );
  const scopes = [project, "user"];

  // Default limit 50 fits all results, with no next.
  assert.deepEqual(store.catalog({ scopes, maxTier: "open" }), { documents: expected, total: expected.length });
  // Pages of two or three must reproduce the full ordering without duplicates/omissions; final page has no next.
  for (const limit of [1, 2, 3, 6, 7, 200]) {
    const pages: (typeof expected)[] = [];
    let after: string | undefined;
    for (let round = 0; round < 20; round++) {
      const page = store.catalog({ scopes, maxTier: "open", limit, ...(after === undefined ? {} : { after }) });
      assert.ok(page.documents.length <= limit);
      assert.equal(page.total, expected.length);
      pages.push(page.documents as typeof expected);
      if (page.next === undefined) break;
      const last = page.documents.at(-1);
      assert.equal(page.next, `${last?.scope} ${last?.docId}`);
      after = page.next;
    }
    assert.deepEqual(pages.flat(), expected, `limit ${limit}`);
    assert.equal(pages.length, Math.max(1, Math.ceil(expected.length / limit)), `limit ${limit}`);
  }
  // after is a position, not necessarily an existing document; ds_ follows all do_ IDs, leaving only user documents.
  assert.deepEqual(
    store.catalog({ scopes, maxTier: "open", after: `${project} ds_${"A".repeat(22)}` }).documents,
    expected.filter((d) => d.scope === "user"),
  );
  // Filter by docKinds.
  assert.deepEqual(
    store
      .catalog({ scopes, maxTier: "open", docKinds: ["paper"] })
      .documents.map((d) => d.source)
      .sort(),
    ["p2.md", "u2.txt"],
  );
  assert.deepEqual(
    store
      .catalog({ scopes, maxTier: "open", docKinds: ["web", "skill"] })
      .documents.map((d) => d.source)
      .sort(),
    ["Not yet", "p3.md", "u3.md"],
  );
  // Omit deleted documents.
  assert.ok(!store.catalog({ scopes, maxTier: "sensitive", limit: 200 }).documents.some((d) => d.docId === gone.docId));
  // limit has no maximum: a page larger than the library lists everything without next.
  for (const limit of [201, Number.MAX_SAFE_INTEGER]) {
    const page = store.catalog({ scopes, maxTier: "open", limit });
    assert.deepEqual(page.documents, expected, `limit ${limit}`);
    assert.equal(page.next, undefined);
  }

  // Invalid arguments throw InvalidArgument.
  for (const bad of [
    { scopes, maxTier: "open", after: "user" },
    { scopes, maxTier: "open", after: `user  ${pending}` },
    { scopes, maxTier: "open", after: `user ${pending} x` },
    { scopes, maxTier: "open", after: `nobody ${pending}` },
    { scopes, maxTier: "open", after: "user not-a-doc-id" },
    { scopes, maxTier: "open", after: 5 },
    { scopes, maxTier: "open", limit: 0 },
    { scopes, maxTier: "open", limit: 1.5 },
    { scopes, maxTier: "open", limit: "5" },
    { scopes, maxTier: "open", docKinds: [] },
    { scopes, maxTier: "open", docKinds: ["note", "note"] },
    { scopes, maxTier: "open", docKinds: ["memo"] },
    { scopes, maxTier: "open", docKinds: ["note", "paper", "web", "skill", "note"] },
    { scopes, maxTier: "open", docKinds: "note" },
    { scopes: [], maxTier: "open" },
    { scopes: ["user", "user"], maxTier: "open" },
    { scopes: ["users"], maxTier: "open" },
    { scopes: Array.from({ length: 9 }, (_, i) => `agent:a${i}`), maxTier: "open" },
    { scopes: "user", maxTier: "open" },
    { scopes, maxTier: "top" },
    { scopes },
    { scopes, maxTier: "open", query: "x" },
  ]) {
    throwsStoreError(() => store.catalog(bad as never), "InvalidArgument");
  }
  // Eight scopes are allowed.
  assert.deepEqual(store.catalog({ scopes: Array.from({ length: 8 }, (_, i) => `agent:a${i}`), maxTier: "open" }), {
    documents: [],
    total: 0,
  });
  const papers = store.catalog({ scopes, maxTier: "open", docKinds: ["paper"], title: "Custom", limit: 1 });
  assert.equal(papers.total, 1);
  const exhausted = store.catalog({
    scopes,
    maxTier: "open",
    after: `${expected.at(-1)?.scope} ${expected.at(-1)?.docId}`,
  });
  assert.equal(exhausted.total, expected.length);
  assert.deepEqual(exhausted.documents, []);

  // Read sections from p1's two-entry outline.
  const p1 = docs[3];
  assert.ok(p1 !== undefined);
  const base = { scopes, docId: p1.docId, maxTier: "open" } as const;
  const bytes = p1.textBytes.byteLength;
  for (const [index, section] of p1.outline.sections.entries()) {
    assert.deepEqual(store.readSection({ ...base, section: index }), {
      docId: p1.docId,
      scope: project,
      version: p1.version,
      start: section.start,
      end: section.end,
      text: slice(p1.textBytes, section.start, section.end),
      more: false,
      bytes,
    });
  }
  // Outline-only requests omit body text; an explicit start also requests text.
  const contents = store.readSection({ ...base, outline: true });
  assert.deepEqual(contents, {
    docId: p1.docId,
    scope: project,
    version: p1.version,
    start: 0,
    end: 0,
    text: "",
    more: false,
    bytes,
    outline: p1.outline,
  });
  const whole = store.readSection({ ...base, outline: true, start: 0 });
  assert.deepEqual(whole, { ...contents, end: bytes, text: slice(p1.textBytes, 0, bytes) });
  // Read a byte interval; end defaults to EOF.
  const emoji = Buffer.from(p1.textBytes).indexOf(Buffer.from("😀"));
  assert.ok(emoji > 0);
  assert.equal(store.readSection({ ...base, start: emoji }).text, "😀\n");
  assert.equal(store.readSection({ ...base, start: emoji, end: emoji + 4 }).text, "😀");
  assert.equal(store.readSection({ ...base, start: 3, end: 3 }).text, "");
  // Offsets inside a character widen to the whole character and report the range read.
  const inside = store.readSection({ ...base, start: emoji + 1, end: emoji + 2 });
  assert.deepEqual([inside.start, inside.end, inside.text], [emoji, emoji + 4, "😀"]);
  assert.equal(store.readSection({ ...base, start: emoji + 3 }).text, "😀\n");
  // Out-of-range or reversed intervals throw NotACharBoundary through the shared range check (checkCharRange).
  for (const range of [{ start: -1 }, { start: 0, end: bytes + 1 }, { start: 5, end: 4 }]) {
    throwsStoreError(() => store.readSection({ ...base, ...range }), "NotACharBoundary");
  }
  // Invalid section indexes or wrong argument types throw InvalidArgument; a section beside a byte range is ignored.
  assert.deepEqual(store.readSection({ ...base, section: 0, start: 0 }).ignored, ["section"]);
  assert.deepEqual(store.readSection({ ...base, section: 0, end: 4 }).ignored, ["section"]);
  for (const bad of [
    { ...base, section: p1.outline.sections.length },
    { ...base, section: -1 },
    { ...base, section: 0.5 },
    { ...base, section: "0" },
    { ...base, start: 1.5 },
    { ...base, end: "4" },
    { ...base, outline: "yes" },
    // null is not omission; nullish defaulting would silently accept it as false.
    { ...base, outline: null },
    { ...base, version: "abc" },
    { ...base, docId: "not-a-doc" },
    { ...base, scopes: [] },
    { ...base, maxTier: "all" },
    { ...base, extra: true },
  ]) {
    throwsStoreError(() => store.readSection(bad as never), "InvalidArgument");
  }
  // A text file without sections makes section 0 out of range.
  const u2 = docs[1];
  assert.ok(u2 !== undefined);
  throwsStoreError(
    () => store.readSection({ scopes, docId: u2.docId, maxTier: "open", section: 0 }),
    "InvalidArgument",
  );

  // Unversioned/missing documents and missing versions throw NoSuchDocument.
  throwsStoreError(() => store.readSection({ scopes, docId: pending, maxTier: "open" }), "NoSuchDocument");
  throwsStoreError(() => store.readSection({ scopes, docId: newDocId("open"), maxTier: "open" }), "NoSuchDocument");
  throwsStoreError(() => store.readSection({ ...base, version: "0".repeat(64) }), "NoSuchDocument");
  // A deleted document is not there, even by its known ID.
  throwsStoreError(() => store.readSection({ scopes, docId: gone.docId, maxTier: "open" }), "NoSuchDocument");
  // Explicit version reads the old content even after p1 changes.
  const p1New = ingest(store, files, { scope: project, name: "p1.md", content: "# P one\n\nrewritten\n" });
  assert.notEqual(p1New.version, p1.version);
  assert.equal(store.readSection({ ...base }).text, "# P one\n\nrewritten\n");
  assert.equal(store.readSection({ ...base, version: p1.version }).text, slice(p1.textBytes, 0, bytes));
  // Default maxBytes is 16384; long reads return that many bytes and more=true.
  const long = ingest(store, files, { scope: "user", name: "long.txt", content: "ab".repeat(10_000) });
  const firstPage = store.readSection({ scopes, docId: long.docId, maxTier: "open" });
  assert.deepEqual([firstPage.start, firstPage.end, firstPage.more, firstPage.bytes], [0, 16384, true, 20_000]);
  const lastPage = store.readSection({ scopes, docId: long.docId, maxTier: "open", start: 16384, maxBytes: 262144 });
  assert.deepEqual([lastPage.start, lastPage.end, lastPage.more], [16384, 20_000, false]);
  // maxBytes has no maximum; a larger cap only stops truncating earlier.
  const uncapped = store.readSection({ scopes, docId: long.docId, maxTier: "open", maxBytes: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(
    [uncapped.start, uncapped.end, uncapped.more, uncapped.text],
    [0, 20_000, false, "ab".repeat(10_000)],
  );
});

test("readSection reads one version throughout and always advances", (t) => {
  // Read state once to pin version and both hashes, then read blobs by hash. A concurrent version change
  // must not affect the returned version. maxBytes is at least 4; truncate to the last character boundary
  // at or below start+maxBytes, always advancing nonempty intervals. Continue with returned version/end
  // until more=false; concatenation must reconstruct the full text.
  const { store, work } = setUp(t);
  const files = dirAt(work, "files");
  // Interleave one-, two-, three-, and four-byte characters so different starts encounter multibyte interiors.
  const content = `${"a中😀b文𝄞\n".repeat(5)}é€𐍈x\n`;
  const v1 = ingest(store, files, { scope: "user", name: "mixed.txt", content });
  const query = { scopes: ["user"], docId: v1.docId, maxTier: "open" } as const;

  // Ingest a new version after state read but before blob read; response must still contain v1's text and version.
  const previous = observersFor(t).section.afterStateRead;
  let v2: ReturnType<typeof ingest> | undefined;
  observersFor(t).section.afterStateRead = () => {
    observersFor(t).section.afterStateRead = previous;
    v2 = ingest(store, files, { scope: "user", name: "mixed.txt", content: "# Replaced\n\nnew text\n" });
  };
  let raced: ReturnType<Store["readSection"]>;
  try {
    raced = store.readSection({ ...query, outline: true, start: 0 });
  } finally {
    observersFor(t).section.afterStateRead = previous;
  }
  assert.ok(v2 !== undefined, "the hook did not run");
  assert.notEqual(v2.version, v1.version);
  assert.equal(store.state.document({ scope: "user", docId: v1.docId, maxTier: "open" })?.currentVersion, v2.version);
  assert.equal(raced.version, v1.version);
  assert.equal(raced.text, content);
  assert.equal(raced.bytes, v1.textBytes.byteLength);
  assert.deepEqual(raced.outline, v1.outline);
  // Without an explicit version, the next read now returns v2.
  assert.equal(store.readSection(query).text, "# Replaced\n\nnew text\n");

  // Read state only once, with one projection round.
  const outcomes = recordOutcomes(t);
  const before = outcomes.length;
  store.readSection({ ...query, version: v1.version, outline: false });
  assert.equal(outcomes.length - before, 1, "readSection read the state more than once");

  // Every maxBytes value must make progress and reconstruct the full text; cap iterations at byte length + 1.
  const total = v1.textBytes.byteLength;
  for (const maxBytes of [4, 5, 6, 7, 8, 64]) {
    const pieces: string[] = [];
    let start = 0;
    let finished = false;
    for (let round = 0; round <= total; round++) {
      const page = store.readSection({ ...query, version: v1.version, start, maxBytes });
      assert.equal(page.version, v1.version);
      assert.equal(page.start, start);
      assert.ok(page.end > page.start, `maxBytes ${maxBytes}: no progress at ${start}`);
      assert.ok(page.end - page.start <= maxBytes, `maxBytes ${maxBytes}: ${page.end - page.start} bytes`);
      assert.equal(page.bytes, total);
      pieces.push(page.text);
      if (!page.more) {
        assert.equal(page.end, total);
        finished = true;
        break;
      }
      // The cut is a character boundary <=start+maxBytes, and including the next whole character would exceed maxBytes.
      const lead = v1.textBytes[page.end];
      assert.ok(lead !== undefined && (lead & 0xc0) !== 0x80, "the cut is not on a character boundary");
      const width = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
      assert.ok(page.end + width > start + maxBytes, `maxBytes ${maxBytes}: cut at ${page.end}, not the last boundary`);
      start = page.end;
    }
    assert.ok(finished, `maxBytes ${maxBytes}: did not reach the end within ${total + 1} reads`);
    assert.equal(pieces.join(""), content, `maxBytes ${maxBytes}`);
  }
  // Starting at the three-byte CJK character with maxBytes=4 lands inside the following four-byte emoji,
  // so truncate before the emoji. Starting at the emoji with maxBytes=4 includes it whole.
  const emoji = Buffer.from(v1.textBytes).indexOf(Buffer.from("😀"));
  const cut = store.readSection({ ...query, version: v1.version, start: emoji - 3, maxBytes: 4 });
  assert.deepEqual([cut.start, cut.end, cut.text, cut.more], [emoji - 3, emoji, "中", true]);
  const four = store.readSection({ ...query, version: v1.version, start: emoji, maxBytes: 4 });
  assert.deepEqual([four.end, four.text], [emoji + 4, "😀"]);

  // A noninteger maxBytes throws InvalidArgument; one below 4 reads with 4 and says so in raisedMaxBytes.
  for (const maxBytes of [4.5, Number.NaN, Number.POSITIVE_INFINITY, "4", null]) {
    throwsStoreError(() => store.readSection({ ...query, maxBytes } as never), "InvalidArgument");
  }
  for (const maxBytes of [3, 1, 0, -4]) {
    const { raisedMaxBytes, ...raised } = store.readSection({ ...query, maxBytes });
    assert.equal(raisedMaxBytes, 4, `maxBytes ${maxBytes}`);
    assert.deepEqual(raised, store.readSection({ ...query, maxBytes: 4 }), `maxBytes ${maxBytes}`);
  }
  assert.equal("raisedMaxBytes" in store.readSection({ ...query, maxBytes: 4 }), false);
  // The lower bound is accepted; v2's first four bytes are ASCII.
  assert.deepEqual((({ end, text, more }) => [end, text, more])(store.readSection({ ...query, maxBytes: 4 })), [
    4,
    "# Re",
    true,
  ]);
});

test("catalog projections group all matching documents and paging survives library changes", (t) => {
  const { store, work } = setUp(t);
  const files = dirAt(work, "files");
  // Each label is a copy of the same synthetic file under files, the home directory.
  const sources = ["top.md", "one/a.md", "one/two/b.md", "one/two/deep/c.md", "__proto__/x.md"];
  const put = (source: string, docKind: DocKind, content = "# Synthetic\n\nText.\n") =>
    ingest(store, files, { scope: "user", name: source, content, docKind });
  const docs = sources.map((source, i) => put(source, i === 1 ? "paper" : "note"));
  ingest(store, files, { scope: `project:${newProjectId()}`, name: "hidden.md", content: "# Synthetic\n" });
  const base = { scopes: ["user"], maxTier: "personal" } as const;
  const byKind = { note: 4, paper: 1, web: 0, skill: 0 };
  const byFolder = { "": 1, one: 1, "one/two": 2, ["__proto__"]: 1 };
  const groups = store.catalog({ ...base, countBy: "kind", title: "Synthetic" });
  assert.deepEqual(groups, { documents: [], total: 5, byKind });
  const folders = store.catalog({ ...base, countBy: "folder" });
  assert.deepEqual(folders, { documents: [], total: 5, byFolder });
  // both gives the two maps of one read.
  assert.deepEqual(store.catalog({ ...base, countBy: "both", title: "Synthetic" }), {
    documents: [],
    total: 5,
    byKind,
    byFolder,
  });
  assert.deepEqual(store.catalog({ ...base, countBy: "folder", title: "not present" }).byFolder, {});
  assert.deepEqual(store.catalog({ ...base, countBy: "kind", title: "not present" }).byKind, {
    note: 0,
    paper: 0,
    web: 0,
    skill: 0,
  });
  // countBy counts every matching document: limit and after are ignored and named; each is still checked on its own.
  const cursor = store.catalog({ ...base, limit: 1 }).next ?? assert.fail("a page of one document has next");
  for (const [extra, ignored] of [
    [{ limit: 1 }, ["limit"]],
    [{ after: cursor }, ["after"]],
    [{ limit: 2, after: cursor }, ["limit", "after"]],
  ] as const) {
    for (const countBy of ["kind", "folder", "both"] as const) {
      const { ignored: named, ...counted } = store.catalog({ ...base, countBy, ...extra });
      assert.deepEqual(named, ignored, `${countBy} ${JSON.stringify(extra)}`);
      assert.deepEqual(counted, store.catalog({ ...base, countBy }), `${countBy} ${JSON.stringify(extra)}`);
    }
  }
  assert.equal("ignored" in store.catalog({ ...base, countBy: "kind" }), false);
  for (const bad of [{ countBy: "folder", after: "bad" }, { countBy: "both", limit: 0 }, { countBy: "all" }])
    throwsStoreError(() => store.catalog({ ...base, ...bad } as never), "InvalidArgument");

  // next is a position in (scope, doc_id) order, so a library that changes between pages (an added document, a new
  // version, a reclassification, a removal) neither skips nor repeats a document that stays visible throughout.
  const changes = [
    () => put("added.md", "note"),
    () => put(sources[1] as string, "paper", "# Synthetic\n\nNew version.\n"),
    () =>
      store.append(
        libraryEvent("user", "open", "doc.put", docs[2]?.docId as string, { docKind: "web", title: "Synthetic" }),
      ),
    () =>
      store.setDocumentDeleted({
        scope: "user",
        docId: docs[0]?.docId as string,
        maxTier: "personal",
        deleted: true,
        actor: "human",
        entry: "test",
      }),
  ];
  const seen: string[] = [];
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const listed = store.catalog({ ...base, limit: 1, ...(after === undefined ? {} : { after }) });
    seen.push(...listed.documents.map((doc) => doc.docId));
    changes[page]?.();
    after = listed.next;
    if (after === undefined) break;
  }
  const stayed = docs.slice(1).map((doc) => doc.docId);
  for (const docId of stayed) assert.equal(seen.filter((id) => id === docId).length, 1, docId);
  assert.equal(new Set(seen).size, seen.length, "no document was listed twice");
});

// folder keeps the documents whose source lies under one folder, at any depth, and count_by folder then counts the
// folders one level below it, so an agent can walk a large library down one level at a time. It takes the folder as the
// catalog prints it (a count_by folder key) or as the instructions' map does (with ~/), and a folder that holds nothing
// is an empty answer, not an error.
test("catalog folder lists and counts the documents under one folder", {
  skip:
    process.platform === "win32" &&
    "on Windows a source outside the home is stored as its native path (C:\\…), which catalog folders do not split at its backslashes; how it is counted there is not decided",
}, (t) => {
  const { store, work } = setUp(t);
  const files = dirAt(work, "files");
  // one-more and onex share one's first letters and sort just before and after one/ in byte order.
  const sources = ["top.md", "one/a.md", "one/two/b.md", "one/two/deep/c.md", "one-more/d.md", "onex/e.md"];
  for (const [i, source] of sources.entries()) {
    const docKind = i === 1 ? "paper" : "note";
    ingest(store, files, { scope: "user", name: source, content: `# Synthetic ${i}\n\nText.\n`, docKind });
  }
  // A file outside the home directory keeps its absolute path as its source.
  const outside = dirAt(work, "outside", "deep");
  writeFileSync(join(outside, "f.md"), "# Outside\n");
  store.ingestFile({ scope: "user", tier: "open", path: join(outside, "f.md"), docKind: "note" }, { homeDir: files });
  const base = { scopes: ["user"], maxTier: "personal" } as const;
  const sourcesUnder = (folder: string, extra: object = {}) =>
    store
      .catalog({ ...base, folder, ...extra })
      .documents.map((doc) => doc.source)
      .sort();
  const countsUnder = (folder: string) => store.catalog({ ...base, folder, countBy: "folder" }).byFolder;

  assert.deepEqual(sourcesUnder("one"), ["one/a.md", "one/two/b.md", "one/two/deep/c.md"]);
  for (const form of ["one/two", "~/one/two", "one/two/", "~/one/two/"])
    assert.deepEqual(sourcesUnder(form), ["one/two/b.md", "one/two/deep/c.md"], form);
  // Without folder, a folder is the first two components; with it, one level below it, and a document directly in the
  // folder counts under the folder itself. Every key is a folder to pass on.
  assert.deepEqual(store.catalog({ ...base, countBy: "folder" }).byFolder, {
    "": 1,
    [`/${work.split("/")[1]}`]: 1,
    one: 1,
    "one/two": 2,
    "one-more": 1,
    onex: 1,
  });
  assert.deepEqual(countsUnder("one"), { one: 1, "one/two": 2 });
  assert.deepEqual(countsUnder("~/one/two"), { "one/two": 1, "one/two/deep": 1 });
  assert.deepEqual(countsUnder("one/two/deep"), { "one/two/deep": 1 });
  assert.deepEqual(countsUnder(join(work, "outside")), { [outside]: 1 });
  assert.deepEqual(sourcesUnder(work), [join(outside, "f.md")]);
  assert.equal(store.catalog({ ...base, folder: "one", countBy: "folder" }).total, 3);

  // It combines with kind, title, kind counts and paging.
  assert.deepEqual(sourcesUnder("one", { docKinds: ["paper"] }), ["one/a.md"]);
  assert.deepEqual(sourcesUnder("one", { title: "Synthetic 2" }), ["one/two/b.md"]);
  assert.deepEqual(store.catalog({ ...base, folder: "one", countBy: "kind" }).byKind, {
    note: 2,
    paper: 1,
    web: 0,
    skill: 0,
  });
  assert.deepEqual(store.catalog({ ...base, folder: "one", countBy: "both" }), {
    documents: [],
    total: 3,
    byKind: { note: 2, paper: 1, web: 0, skill: 0 },
    byFolder: { one: 1, "one/two": 2 },
  });
  const paged: string[] = [];
  let after: string | undefined;
  for (let i = 0; i < 5; i++) {
    const page = store.catalog({ ...base, folder: "one", limit: 1, ...(after === undefined ? {} : { after }) });
    assert.equal(page.total, 3);
    paged.push(...page.documents.map((doc) => doc.source));
    after = page.next;
    if (after === undefined) break;
  }
  assert.deepEqual(paged.sort(), sourcesUnder("one"));

  // A folder that holds nothing, a file name, or a name's first letters: an empty answer.
  for (const folder of ["nowhere", "one/a.md", "on", "ONE"]) {
    const empty = store.catalog({ ...base, folder });
    assert.deepEqual([empty.documents, empty.total, empty.next], [[], 0, undefined], folder);
    assert.deepEqual(countsUnder(folder), {}, folder);
  }
  for (const bad of [{ folder: "" }, { folder: "~" }, { folder: "~/" }, { folder: "/" }, { folder: 1 }])
    throwsStoreError(() => store.catalog({ ...base, ...bad } as never), "InvalidArgument");
});

// The catalog only reads: no list, page, filter or count creates a file under derived/, and it saves no batch for
// later, so includeRef and ref are unknown fields and next is the only token a caller passes back.
test("catalog calls create no file and take no reference options", (t) => {
  const { home, store, work } = setUp(t);
  const files = dirAt(work, "files");
  for (const [i, source] of ["top.md", "one/a.md", "one/two/b.md"].entries())
    ingest(store, files, { scope: "user", name: source, content: `# Synthetic ${i}\n\nText.\n`, docKind: "note" });
  const derived = join(home, "derived");
  const before = readdirSync(derived).sort();
  const base = { scopes: ["user"], maxTier: "personal" } as const;
  const first = store.catalog({ ...base, limit: 1 });
  for (const extra of [
    {},
    { after: first.next },
    { title: "Synthetic 1" },
    { folder: "one" },
    { docKinds: ["note"] },
    { countBy: "kind" },
    { countBy: "folder", folder: "one" },
    { countBy: "both", title: "Synthetic" },
  ])
    store.catalog({ ...base, ...extra } as never);
  for (const extra of [
    { includeRef: true },
    { includeRef: false },
    { includeRef: true, countBy: "both" },
    { ref: "AAAAAAAAAAAAAAAAAAAAAA" },
  ]) {
    const error = throwsStoreError(() => store.catalog({ ...base, ...extra } as never), "InvalidArgument");
    assert.match(error.message, /unknown field/, JSON.stringify(extra));
  }
  assert.deepEqual(readdirSync(derived).sort(), before, "no catalog call created a file");
});

// The kind counts follow the same visibility as the totals and list every kind, as catalog count_by kind does. Folders
// come from user-scope documents only: their sources are relative to home, while a project's are relative to its own
// root, so merging the two by name would give rows that match no path.
test("library overview counts user and registered projects but not removed or unregistered scopes", (t) => {
  const { store, work } = setUp(t);
  const files = dirAt(work, "files");
  const registered = store.addProject({
    root: dirAt(work, "registered"),
    name: "registered",
    actor: "human",
    entry: "test",
  });
  const removed = store.addProject({ root: dirAt(work, "removed"), name: "removed", actor: "human", entry: "test" });
  for (const [i, scope] of [
    "user",
    `project:${registered.projectId}`,
    `project:${removed.projectId}`,
    `project:${newProjectId()}`,
    "agent:test",
  ].entries()) {
    ingest(store, files, { scope, name: `${i}.md`, content: "# Synthetic\n", docKind: i === 0 ? "paper" : "note" });
  }
  store.setProjectRemoved({
    projectId: removed.projectId,
    maxTier: "personal",
    removed: true,
    actor: "human",
    entry: "test",
  });
  store.catalog({ scopes: ["user"], maxTier: "personal" });
  const overview = store.libraryOverview();
  assert.equal(overview.documents, 2);
  assert.equal(overview.userDocuments, 1);
  assert.deepEqual(overview.byKind, { note: 1, paper: 1, web: 0, skill: 0 });
  assert.deepEqual(overview.folders, [{ folder: "", documents: 1 }], "the registered project's document has no row");
});

test("catalog and readSection see only the caller's scopes and tier", (t) => {
  // catalog restricts documents to caller scopes and maxTier. readSection searches scopes in supplied order
  // within maxTier's view, returns the first match, or throws NoSuchDocument.
  const { store, work } = setUp(t);
  const files = dirAt(work, "files");
  const mine = `project:${newProjectId()}`;
  const theirs = `project:${newProjectId()}`;
  const userOpen = ingest(store, files, { scope: "user", name: "open.md", content: "# Open\n" });
  const userPersonal = ingest(store, files, {
    scope: "user",
    tier: "personal",
    name: "personal.md",
    content: "# Personal\n",
  });
  const userSensitive = ingest(store, files, {
    scope: "user",
    tier: "sensitive",
    name: "secret.md",
    content: "# Secret\n",
  });
  const mineDoc = ingest(store, files, { scope: mine, name: "mine.md", content: "# Mine\n" });
  const theirsDoc = ingest(store, files, { scope: theirs, name: "theirs.md", content: "# Theirs\n" });
  const agentDoc = ingest(store, files, { scope: "agent:pi", name: "agent.md", content: "# Agent\n" });

  const listed = (scopes: string[], maxTier: Tier) =>
    store
      .catalog({ scopes, maxTier, limit: 200 })
      .documents.map((d) => d.docId)
      .sort();
  const ids = (...docs: { docId: string }[]) => docs.map((d) => d.docId).sort();
  assert.deepEqual(listed([mine, "user"], "open"), ids(mineDoc, userOpen));
  assert.deepEqual(listed([mine, "user"], "personal"), ids(mineDoc, userOpen, userPersonal));
  assert.deepEqual(listed([mine, "user"], "sensitive"), ids(mineDoc, userOpen, userPersonal, userSensitive));
  assert.deepEqual(listed([theirs], "sensitive"), ids(theirsDoc));
  assert.deepEqual(listed(["agent:other"], "sensitive"), []);
  // Each result's tier is the document's own tier.
  assert.deepEqual(
    store
      .catalog({ scopes: ["user"], maxTier: "sensitive" })
      .documents.map((d) => [d.source, d.tier])
      .sort(),
    [
      ["open.md", "open"],
      ["personal.md", "personal"],
      ["secret.md", "sensitive"],
    ],
  );

  const read = (doc: { docId: string }, scopes: string[], maxTier: Tier) =>
    store.readSection({ scopes, docId: doc.docId, maxTier });
  // A document in another scope throws NoSuchDocument.
  throwsStoreError(() => read(theirsDoc, [mine, "user"], "sensitive"), "NoSuchDocument");
  throwsStoreError(() => read(agentDoc, [mine, "user"], "sensitive"), "NoSuchDocument");
  // Above maxTier throws NoSuchDocument; sufficient maxTier makes it readable.
  throwsStoreError(() => read(userSensitive, [mine, "user"], "personal"), "NoSuchDocument");
  throwsStoreError(() => read(userPersonal, ["user"], "open"), "NoSuchDocument");
  assert.equal(read(userSensitive, [mine, "user"], "sensitive").text, "# Secret\n");
  assert.equal(read(userPersonal, ["user"], "personal").scope, "user");
  assert.equal(read(agentDoc, [mine, "agent:pi"], "open").scope, "agent:pi");

  // If the ID exists in multiple scopes, choose the first supplied scope; append the same ID in theirs using theirsDoc's blobs.
  const borrowed = store.state.document({ scope: theirs, docId: theirsDoc.docId, maxTier: "open" })?.versions[0];
  assert.ok(borrowed !== undefined);
  const { version, sourceHash, textHash, outlineHash, extractor, bytes } = borrowed;
  store.append(libraryEvent(theirs, "open", "doc.put", mineDoc.docId, { docKind: "note", title: "Twin" }));
  store.append(
    libraryEvent(
      theirs,
      "open",
      "doc.version",
      mineDoc.docId,
      { version, sourceHash, textHash, outlineHash, extractor, bytes },
      [sourceHash, textHash, outlineHash],
    ),
  );
  assert.deepEqual(
    [read(mineDoc, [mine, theirs], "open").scope, read(mineDoc, [mine, theirs], "open").text],
    [mine, "# Mine\n"],
  );
  assert.deepEqual(
    [read(mineDoc, [theirs, mine], "open").scope, read(mineDoc, [theirs, mine], "open").text],
    [theirs, "# Theirs\n"],
  );
  assert.equal(read(mineDoc, ["user", theirs], "open").scope, theirs);
  // If the first scope's copy is invisible at maxTier, continue to the next scope.
  // An open view cannot see the personal ID in user, and theirs lacks it, so throw NoSuchDocument.
  throwsStoreError(() => read(userPersonal, ["user", theirs], "open"), "NoSuchDocument");
});
