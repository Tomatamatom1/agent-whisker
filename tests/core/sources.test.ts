// Tests whether a library document's file on this device moved on since its version entered the library
// (store.documentSources, then markSource): modified, gone and unchanged files, project files under a path alias, in a
// deleted folder or named in another normalisation form, pinned older versions, excluded directories, failed stats and
// other devices' locations. Synthetic files in temporary directories; the store's clock is injected so every ingest
// time is known and later than the files' own times.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { type TestContext, test } from "node:test";
import type { PathFs } from "../../packages/core/src/exclude.ts";
import { newProjectId, type Tier } from "../../packages/core/src/ids.ts";
import { type DocumentSource, markSource } from "../../packages/core/src/sources.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { ingestScoped } from "./search-helpers.ts";
import { newStore, scopeDir, tempDir, throwsStoreError } from "./store-helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const NO_MODES =
  process.platform === "win32" &&
  "Windows has no POSIX file modes, so chmod cannot make a file or folder unreadable there";

const DAY_MS = 86_400_000;

/** The mark of a document whose file here was not modified after its version entered the library: its own time. */
const unchanged = (path: string) => ({ modifiedMs: fs.statSync(path).mtimeMs });

/**
 * A store whose clock starts ten days ahead of the real one, so every event it writes has this clock's millisecond and
 * not the init time's. advance moves it on by a day; dir is the home directory ingest resolves `~/` against.
 */
function setUp(t: TestContext): { dir: string; store: Store; advance(): number } {
  const dir = tempDir(t);
  const home = newStore(dir);
  let clock = Date.now() + 10 * DAY_MS;
  const store = openStore({ home, yieldCheck: false, now: () => clock });
  t.after(() => store.close());
  return {
    dir,
    store,
    advance: () => {
      clock += DAY_MS;
      return clock;
    },
  };
}

/** Sets a file's access and modification time to ms. */
function touch(path: string, ms: number): void {
  utimesSync(path, ms / 1000, ms / 1000);
}

/** The one source store.documentSources reports for a document version. */
function sourceOf(store: Store, scope: string, docId: string, version: string, maxTier: Tier = "personal") {
  const [source] = store.documentSources({ scopes: [scope], maxTier, docs: [{ scope, docId, version }] });
  assert.ok(source !== undefined);
  return source;
}

/**
 * One file-system call markSource made through an observed PathFs: which function, on which path, and the error code
 * when it failed.
 */
type FsCall = { op: "lstat" | "stat" | "realpath" | "readdir"; path: string; failed?: string };

/**
 * A PathFs that records every call in calls before making it. With sensitive, it also behaves as a file system that
 * tells normalisation forms apart (as Linux file systems do, while APFS finds either form): stat, lstat, realpath and
 * readdir fail with ENOENT when any part of the path is not spelled exactly as an entry of the directory above it.
 */
function observedFs(calls: FsCall[], options: { sensitive?: boolean } = {}): PathFs {
  const exact = (path: string) => {
    for (let at = path; options.sensitive && dirname(at) !== at; at = dirname(at)) {
      if (!readdirSync(dirname(at)).includes(basename(at))) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: "ENOENT" });
      }
    }
  };
  const watched = <F extends (...args: never[]) => unknown>(op: FsCall["op"], call: F): F =>
    ((...args: Parameters<F>) => {
      const entry: FsCall = { op, path: String(args[0]) };
      calls.push(entry);
      try {
        exact(entry.path);
        return call(...args);
      } catch (error) {
        entry.failed = String((error as NodeJS.ErrnoException).code);
        throw error;
      }
    }) as F;
  return {
    lstatSync: watched("lstat", fs.lstatSync),
    statSync: watched("stat", fs.statSync),
    readdirSync: watched("readdir", fs.readdirSync),
    realpathSync: Object.assign(watched("realpath", fs.realpathSync), {
      native: watched("realpath", fs.realpathSync.native),
    }),
  };
}

const MARKER = ".agent-whisker-exclude";

/** The directories that hold path, nearest first, up to the file-system root. */
function ancestorsOf(path: string): string[] {
  const found: string[] = [];
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    found.push(dir);
    if (dirname(dir) === dir) return found;
  }
}

/**
 * Asserts the order markSource must keep: every call, a marker lookup (lstat of <dir>/.agent-whisker-exclude) included,
 * comes after every directory that holds its path was cleared (its marker looked up and not found), but for a marker
 * lookup the directory it looks in; a listing (readdir) needs the directory it lists cleared as well. So nothing below
 * a marked directory is looked up, resolved, statted or listed, except that directory's own marker. The home
 * directory's realpath, which only places `~/`, is the one call let through.
 */
function assertClearedFirst(calls: readonly FsCall[], home: string, what: string): void {
  const cleared = new Set<string>();
  for (const call of calls) {
    if (call.op === "realpath" && call.path === home) continue;
    const lookup = call.op === "lstat" && basename(call.path) === MARKER;
    const holders = ancestorsOf(call.path);
    const needed = lookup ? holders.slice(1) : call.op === "readdir" ? [call.path, ...holders] : holders;
    const pending = needed.filter((dir) => !cleared.has(dir));
    assert.deepEqual(pending, [], `${what}: ${call.op} ${call.path} before these were cleared`);
    if (lookup && (call.failed === "ENOENT" || call.failed === "ENOTDIR")) cleared.add(dirname(call.path));
  }
}

/** markSource of source against home through an observed PathFs (options as observedFs takes them), cleared first. */
function observeMark(source: DocumentSource, home: string, what: string, options: { sensitive?: boolean } = {}) {
  const calls: FsCall[] = [];
  const mark = markSource(source, home, observedFs(calls, options));
  assertClearedFirst(calls, home, what);
  return { mark, calls };
}

// One file left alone, one edited after ingest, one deleted: the first gives its modification time only, the second
// the time the version entered the library (the doc.version event's time) beside it, the third that it is gone.
test("a modified file is marked with both times, a missing one as gone, an unchanged one with its own time", (t) => {
  const { dir, store } = setUp(t);
  const kept = ingestScoped(store, dir, "kept", "# Kept\n\nlantern kept\n");
  const edited = ingestScoped(store, dir, "edited", "# Edited\n\nlantern edited\n");
  const deleted = ingestScoped(store, dir, "deleted", "# Deleted\n\nlantern deleted\n");
  const sources = store.documentSources({
    scopes: ["user"],
    maxTier: "personal",
    docs: [kept, edited, deleted].map(({ docId, version }) => ({ scope: "user", docId, version })),
  });
  assert.equal(sources.length, 3);
  const [keptSource, editedSource, deletedSource] = sources as [DocumentSource, DocumentSource, DocumentSource];
  const versions = store.state.document({ scope: "user", docId: edited.docId, maxTier: "personal" })?.versions ?? [];
  assert.equal(editedSource.ingestedMs, versions[0]?.atMs);
  assert.equal(editedSource.device, "test-device");
  assert.deepEqual(editedSource.locations, [
    { device: "test-device", path: "~/notes/edited.md", volume: editedSource.locations[0]?.volume ?? null },
  ]);
  assert.equal(typeof editedSource.locations[0]?.volume, "string");

  const ingested = editedSource.ingestedMs ?? 0;
  touch(join(dir, "notes", "kept.md"), (keptSource.ingestedMs ?? 0) - DAY_MS);
  touch(join(dir, "notes", "edited.md"), ingested + 60_000);
  rmSync(join(dir, "notes", "deleted.md"));

  assert.deepEqual(markSource(keptSource, dir), unchanged(join(dir, "notes", "kept.md")));
  assert.deepEqual(markSource(editedSource, dir), { ingestedMs: ingested, modifiedMs: ingested + 60_000 });
  assert.deepEqual(markSource(deletedSource, dir), { gone: true });
  // A modification time equal to the ingest time is not after it.
  touch(join(dir, "notes", "edited.md"), ingested);
  assert.deepEqual(markSource(editedSource, dir), { modifiedMs: ingested });
});

// source is the document's label as library answers show it: relative to the home
// directory without `~/` for a user document, relative to the project's directory for a project document.
test("documentSources gives each document's source as library answers show it", (t) => {
  const { dir, store } = setUp(t);
  const scope = `project:${newProjectId()}`;
  const note = ingestScoped(store, dir, "heron survey", "# Heron\n\nlantern heron\n", { folder: "notes/Field Notes" });
  const spec = ingestScoped(store, dir, "retention", "# Retention\n\nlantern retention\n", { scope, folder: "docs" });
  const [user, project] = store.documentSources({
    scopes: [scope, "user"],
    maxTier: "personal",
    docs: [
      { scope: "user", docId: note.docId, version: note.version },
      { scope, docId: spec.docId, version: spec.version },
    ],
  });
  assert.equal(user?.source, "notes/Field Notes/heron survey.md");
  assert.equal(project?.source, "docs/retention.md");
  const listed = store.catalog({ scopes: [scope, "user"], maxTier: "personal" }).documents;
  assert.deepEqual(
    [user?.source, project?.source],
    [note.docId, spec.docId].map((docId) => listed.find((entry) => entry.docId === docId)?.source),
  );
});

// A project location is relative to the project root, so it is checked under this device's path aliases of the project.
test("a project document is checked under its project's path alias here", (t) => {
  const { dir, store } = setUp(t);
  const scope = `project:${newProjectId()}`;
  const doc = ingestScoped(store, dir, "plan", "# Plan\n\nlantern plan\n", { scope });
  const source = sourceOf(store, scope, doc.docId, doc.version);
  assert.deepEqual(source.locations, [{ device: "", path: "notes/plan.md", volume: null }]);
  assert.ok(source.roots.length >= 1);
  const file = join(scopeDir(store, dir, scope), "notes", "plan.md");
  assert.deepEqual(markSource(source, dir), unchanged(file));
  touch(file, (source.ingestedMs ?? 0) + 5_000);
  assert.deepEqual(markSource(source, dir), {
    ingestedMs: source.ingestedMs ?? 0,
    modifiedMs: (source.ingestedMs ?? 0) + 5_000,
  });
  rmSync(file);
  assert.deepEqual(markSource(source, dir), { gone: true });
});

// A read pinned to an older version gets the time that version entered, so the file that moved on to the newer version
// marks the old one and not the new one.
test("an older version is marked when its file has moved on, and the current one is not", (t) => {
  const { dir, store, advance } = setUp(t);
  const first = ingestScoped(store, dir, "draft", "# Draft\n\nlantern first\n");
  const firstSource = sourceOf(store, "user", first.docId, first.version);
  const path = join(dir, "notes", "draft.md");
  writeFileSync(path, "# Draft\n\nlantern second\n");
  touch(path, (firstSource.ingestedMs ?? 0) + DAY_MS / 2);
  advance();
  const second = ingestScoped(store, dir, "draft", "# Draft\n\nlantern second\n");
  assert.equal(second.docId, first.docId);
  assert.notEqual(second.version, first.version);
  touch(path, (firstSource.ingestedMs ?? 0) + DAY_MS / 2);
  const secondSource = sourceOf(store, "user", second.docId, second.version);
  assert.ok((secondSource.ingestedMs ?? 0) > (firstSource.ingestedMs ?? 0));
  assert.deepEqual(markSource(firstSource, dir), {
    ingestedMs: firstSource.ingestedMs ?? 0,
    modifiedMs: (firstSource.ingestedMs ?? 0) + DAY_MS / 2,
  });
  assert.deepEqual(markSource(secondSource, dir), unchanged(path));
});

// A directory marked with .agent-whisker-exclude after ingest keeps its documents, but their files are never statted:
// neither an edit nor a deletion inside it is marked.
test("a file in an excluded directory gets no mark, edited or missing", (t) => {
  const { dir, store } = setUp(t);
  const edited = ingestScoped(store, dir, "private", "# Private\n\nlantern\n", { folder: "vault" });
  const gone = ingestScoped(store, dir, "removed", "# Removed\n\nlantern\n", { folder: "vault/deep" });
  const editedSource = sourceOf(store, "user", edited.docId, edited.version);
  const goneSource = sourceOf(store, "user", gone.docId, gone.version);
  touch(join(dir, "vault", "private.md"), (editedSource.ingestedMs ?? 0) + 60_000);
  rmSync(join(dir, "vault", "deep"), { recursive: true });
  assert.ok(markSource(editedSource, dir) !== null, "without the marker both are marked");
  assert.deepEqual(markSource(goneSource, dir), { gone: true });
  writeFileSync(join(dir, "vault", ".agent-whisker-exclude"), "");
  assert.equal(markSource(editedSource, dir), null);
  assert.equal(markSource(goneSource, dir), null);
});

// A stat that fails for a reason other than a missing file (here an unreadable directory) is neither live nor gone: no
// mark, no error. Root ignores directory permissions, so the check is skipped there.
test("a file that cannot be checked gets no mark and raises nothing", { skip: NO_MODES }, (t) => {
  const { dir, store } = setUp(t);
  const doc = ingestScoped(store, dir, "locked", "# Locked\n\nlantern\n", { folder: "locked" });
  const source = sourceOf(store, "user", doc.docId, doc.version);
  touch(join(dir, "locked", "locked.md"), (source.ingestedMs ?? 0) + 60_000);
  assert.ok(markSource(source, dir) !== null);
  if (process.getuid?.() === 0) {
    t.diagnostic("running as root: directory permissions do not stop a stat");
    return;
  }
  chmodSync(join(dir, "locked"), 0o000);
  try {
    assert.equal(markSource(source, dir), null);
  } finally {
    chmodSync(join(dir, "locked"), 0o700);
  }
  // A home directory that cannot be resolved makes no user location checkable.
  assert.equal(markSource(source, join(dir, "no-such-home")), null);
});

// Only locations of this device are checked: a document whose one current location is another device's is not marked,
// even when a file at the same path here is gone.
test("another device's location is never checked", (t) => {
  const { dir, store } = setUp(t);
  const doc = ingestScoped(store, dir, "shared", "# Shared\n\nlantern\n");
  const opened = store.state.document({ scope: "user", docId: doc.docId, maxTier: "open" })?.locations[0];
  assert.ok(opened !== undefined);
  const append = (kind: string, payload: Record<string, unknown>) =>
    store.append({
      scope: "user",
      tier: "open",
      stream: "library",
      kind,
      subject: doc.docId,
      actor: "human",
      entry: "test",
      payload,
    });
  const location = { device: opened.device, path: opened.path };
  append("doc.unlocate", { location, closes: [opened.sinceSeq] });
  append("doc.locate", { location: { device: "other-device", path: opened.path }, volume: "~" });
  rmSync(join(dir, "notes", "shared.md"));
  const source = sourceOf(store, "user", doc.docId, doc.version);
  assert.deepEqual(source.locations, [{ device: "other-device", path: opened.path, volume: "~" }]);
  assert.equal(markSource(source, dir), null);
});

// What the view cannot see has no time and no locations; malformed queries are InvalidArgument.
test("a document outside the view has no source, and malformed queries are refused", (t) => {
  const { dir, store } = setUp(t);
  mkdirSync(join(dir, "notes"), { recursive: true });
  const secret = ingestScoped(store, dir, "secret", "# Secret\n\nlantern\n", { tier: "sensitive" });
  const hidden = sourceOf(store, "user", secret.docId, secret.version, "personal");
  assert.deepEqual(hidden, {
    scope: "user",
    docId: secret.docId,
    version: secret.version,
    ingestedMs: null,
    device: "test-device",
    source: "",
    locations: [],
    roots: [],
  });
  assert.equal(markSource(hidden, dir), null);
  const visible = sourceOf(store, "user", secret.docId, secret.version, "sensitive");
  assert.equal(typeof visible.ingestedMs, "number");
  const scopes = ["user"];
  assert.deepEqual(store.documentSources({ scopes, maxTier: "open", docs: [] }), []);
  const ref = { scope: "user", docId: secret.docId, version: secret.version };
  for (const query of [
    null,
    { scopes, maxTier: "open" },
    { scopes, maxTier: "secret", docs: [] },
    { maxTier: "open", docs: [] },
    { scopes: [], maxTier: "open", docs: [] },
    { scopes: ["nowhere"], maxTier: "open", docs: [] },
    { scopes, maxTier: "open", docs: [{ ...ref, scope: "nowhere" }] },
    { scopes, maxTier: "open", docs: [{ ...ref, docId: "x" }] },
    { scopes, maxTier: "open", docs: [{ ...ref, version: "abc" }] },
    { scopes, maxTier: "open", docs: [{ ...ref, extra: 1 }] },
    { scopes, maxTier: "open", docs: [], extra: 1 },
  ]) {
    throwsStoreError(() => store.documentSources(query as never), "InvalidArgument");
  }
});

// The exclusion check comes before anything else is done to a path: a document whose folder was marked after ingest is
// refused on the marker lookups alone, and nothing inside the marked folder is looked up but its marker, or resolved,
// statted or listed, however deep the document lies and whether a folder inside is marked too. The availability probes
// of a missing file (a recorded volume root and its parent, project roots) are cleared the same way, so a volume root
// inside a marked folder is not statted either. A document with only project locations does not resolve the home
// directory.
test("marks look up the exclusion marker before they resolve or stat anything", (t) => {
  const { dir, store } = setUp(t);
  const vaulted = ingestScoped(store, dir, "private", "# Private\n\nlantern\n", { folder: "vault" });
  const deeper = ingestScoped(store, dir, "deeper", "# Deeper\n\nlantern\n", { folder: "vault/inner/deep" });
  const plain = ingestScoped(store, dir, "plain", "# Plain\n\nlantern\n");
  const scope = `project:${newProjectId()}`;
  const planned = ingestScoped(store, dir, "plan", "# Plan\n\nlantern plan\n", { scope });
  const vaultedSource = sourceOf(store, "user", vaulted.docId, vaulted.version);
  const deeperSource = sourceOf(store, "user", deeper.docId, deeper.version);
  const plainSource = sourceOf(store, "user", plain.docId, plain.version);
  const plannedSource = sourceOf(store, scope, planned.docId, planned.version);
  const home = dir;
  const vault = join(realpathSync.native(dir), "vault");
  touch(join(dir, "vault", "private.md"), (vaultedSource.ingestedMs ?? 0) + 60_000);
  touch(join(dir, "vault", "inner", "deep", "deeper.md"), (deeperSource.ingestedMs ?? 0) + 60_000);
  writeFileSync(join(dir, "vault", MARKER), "");
  writeFileSync(join(dir, "vault", "inner", MARKER), "");
  const observe = (source: DocumentSource, what: string) => observeMark(source, home, what);
  for (const [source, what] of [
    [vaultedSource, "a file in a marked folder"],
    [deeperSource, "a file two folders below a marked folder, below another marked one"],
  ] as const) {
    const refused = observe(source, what);
    assert.equal(refused.mark, null, what);
    assert.deepEqual(
      refused.calls.filter((call) => call.path === vault || call.path.startsWith(`${vault}${sep}`)),
      [{ op: "lstat", path: join(vault, MARKER) }],
      `${what}: only the marker is looked up inside the marked folder`,
    );
  }
  assert.deepEqual(observe(plainSource, "an unchanged file").mark, unchanged(join(dir, "notes", "plain.md")));
  rmSync(join(dir, "notes", "plain.md"));
  assert.deepEqual(observe(plainSource, "a missing file").mark, { gone: true });
  const projectOnly = observe(plannedSource, "an unchanged project file");
  assert.deepEqual(projectOnly.mark, unchanged(join(scopeDir(store, dir, scope), "notes", "plan.md")));
  assert.deepEqual(
    projectOnly.calls.filter((call) => call.op === "realpath" && call.path === home),
    [],
    "a project location does not need the home directory",
  );
  rmSync(join(scopeDir(store, dir, scope), "notes", "plan.md"));
  assert.deepEqual(observe(plannedSource, "a missing project file").mark, { gone: true });
  // A recorded volume root inside the marked folder is not statted to decide whether the file is gone.
  const [location] = plainSource.locations;
  assert.ok(location !== undefined);
  const inVault = { ...plainSource, locations: [{ ...location, volume: "~/vault/disk" }] };
  mkdirSync(join(dir, "vault", "disk"));
  const probed = observe(inVault, "a volume root in a marked folder");
  assert.equal(probed.mark, null);
  assert.ok(
    probed.calls.every((call) => !call.path.startsWith(join(vault, "disk"))),
    JSON.stringify(probed.calls),
  );
});

// Project paths are stored in NFC. On a file system that tells normalisation forms apart, a file whose name is in
// another form is not where the stored path points: one listing of its folder finds it, so it is neither marked gone
// while it is there nor missed when it changes, and it is gone only when the folder holds it in no form.
test("a project file whose name is not NFC is found under its own spelling", (t) => {
  const { dir, store } = setUp(t);
  const scope = `project:${newProjectId()}`;
  const name = "Cafe\u0301 notes";
  const doc = ingestScoped(store, dir, name, "# Cafe\n\nlantern\n", { scope });
  const source = sourceOf(store, scope, doc.docId, doc.version);
  assert.deepEqual(source.locations, [{ device: "", path: `notes/${name.normalize("NFC")}.md`, volume: null }]);
  const notes = join(scopeDir(store, dir, scope), "notes");
  assert.deepEqual(readdirSync(notes), [`${name}.md`], "the file keeps its decomposed name");
  const sensitive = () => observedFs([], { sensitive: true });
  assert.deepEqual(
    markSource(source, dir, sensitive()),
    unchanged(join(notes, `${name}.md`)),
    "an unchanged file is not gone",
  );
  touch(join(notes, `${name}.md`), (source.ingestedMs ?? 0) + 5_000);
  assert.deepEqual(markSource(source, dir, sensitive()), {
    ingestedMs: source.ingestedMs ?? 0,
    modifiedMs: (source.ingestedMs ?? 0) + 5_000,
  });
  rmSync(join(notes, `${name}.md`));
  assert.deepEqual(markSource(source, dir, sensitive()), { gone: true });
});

// A project document whose folder was deleted while the project root is still there is gone: the folder and the one
// above it are missing in every spelling. So is one whose folder became a regular file (the path fails with ENOTDIR).
// Each directory looked up on the way up is cleared before it is listed, whether or not forms are told apart.
test("a project document whose folder was deleted is marked gone", (t) => {
  const { dir, store } = setUp(t);
  const scope = `project:${newProjectId()}`;
  const doc = ingestScoped(store, dir, "plan", "# Plan\n\nlantern plan\n", { scope, folder: "drafts/old" });
  const source = sourceOf(store, scope, doc.docId, doc.version);
  assert.deepEqual(source.locations, [{ device: "", path: "drafts/old/plan.md", volume: null }]);
  const root = scopeDir(store, dir, scope);
  rmSync(join(root, "drafts"), { recursive: true });
  assert.deepEqual(markSource(source, dir), { gone: true });
  for (const sensitive of [false, true]) {
    const observed = observeMark(source, dir, `a deleted folder, sensitive ${sensitive}`, { sensitive });
    assert.deepEqual(observed.mark, { gone: true });
    const listed = observed.calls.filter((call) => call.op === "readdir").map((call) => call.path);
    const real = realpathSync.native(root);
    assert.deepEqual(listed, [join(real, "drafts", "old"), join(real, "drafts"), real], "one listing per level");
  }
  writeFileSync(join(root, "drafts"), "");
  assert.deepEqual(markSource(source, dir), { gone: true });
  for (const sensitive of [false, true]) {
    const observed = observeMark(source, dir, `a file in the folder's place, sensitive ${sensitive}`, { sensitive });
    assert.deepEqual(observed.mark, { gone: true });
  }
});

// A folder that exists only under another normalisation form of its stored name is there, so the file below it is not
// known to be gone; that spelling is not followed downwards either, so neither a change nor a deletion below it marks
// the document.
test("a project document below a folder named in another normalisation form gets no mark", (t) => {
  const { dir, store } = setUp(t);
  const scope = `project:${newProjectId()}`;
  const folder = "Cafe\u0301";
  const doc = ingestScoped(store, dir, "plan", "# Plan\n\nlantern plan\n", { scope, folder });
  const source = sourceOf(store, scope, doc.docId, doc.version);
  assert.deepEqual(source.locations, [{ device: "", path: `${folder.normalize("NFC")}/plan.md`, volume: null }]);
  const root = scopeDir(store, dir, scope);
  assert.deepEqual(readdirSync(root), [folder], "the folder keeps its decomposed name");
  const file = join(root, folder, "plan.md");
  touch(file, (source.ingestedMs ?? 0) + 5_000);
  const what = "a folder in another form";
  assert.equal(observeMark(source, dir, what, { sensitive: true }).mark, null, "a changed file below it");
  rmSync(file);
  assert.equal(observeMark(source, dir, what, { sensitive: true }).mark, null, "a deleted file below it");
});

// A path two projects claim belongs to the claim that wins (resolveAliasQuery), so a newer file there that belongs to
// the other project does not mark this project's document.
test("a disputed project path is used only for the project that owns it", (t) => {
  const { dir, store } = setUp(t);
  const scope = `project:${newProjectId()}`;
  const other = `project:${newProjectId()}`;
  const doc = ingestScoped(store, dir, "plan", "# Plan\n\nlantern plan\n", { scope });
  const own = realpathSync.native(scopeDir(store, dir, scope));
  const disputed = join(dir, "disputed");
  mkdirSync(join(disputed, "notes"), { recursive: true });
  const claim = (claimant: string) =>
    store.append({
      scope: claimant,
      tier: "open",
      stream: "registry",
      kind: "project.alias",
      subject: claimant.slice("project:".length),
      actor: "human",
      entry: "test",
      payload: { alias: { type: "path", value: realpathSync.native(disputed), deviceId: store.identity().deviceId } },
    });
  claim(scope);
  claim(other);
  const source = sourceOf(store, scope, doc.docId, doc.version);
  const theirs = join(disputed, "notes", "plan.md");
  writeFileSync(theirs, "# Their plan\n");
  touch(theirs, (source.ingestedMs ?? 0) + 60_000);
  assert.deepEqual(
    markSource(source, dir),
    unchanged(join(own, "notes", "plan.md")),
    "only this project's own file counts, not the other project's newer one",
  );
  assert.deepEqual(source.roots, [own]);
});

// A deregistered project has no roots for source marks: another project may own its old directory now, and that
// project's newer file at the same relative path must not mark the old document, nor its deletion make it gone.
// `project add` refuses a directory a deregistered project still claims, so the second project claims it with core's
// append. Answers of library_search and library_read name documents of the active project of the working directory
// and the user scope only, so this guards the core call itself.
test("a deregistered project's document gets no mark from the project that owns its directory now", (t) => {
  const { dir, store } = setUp(t);
  const shared = join(dir, "shared");
  mkdirSync(join(shared, "notes"), { recursive: true });
  const human = { actor: "human", entry: "test" };
  const first = store.addProject({ root: shared, ...human }).projectId;
  const scope = `project:${first}`;
  const path = join(shared, "notes", "plan.md");
  writeFileSync(path, "# Plan\n\nlantern plan\n");
  const doc = store.ingestFile({ scope, tier: "open", path, entry: "test" }, { homeDir: dir });
  assert.ok(sourceOf(store, scope, doc.docId, doc.version).roots.length === 1, "registered, the project has its root");
  store.setProjectRemoved({ projectId: first, maxTier: "personal", removed: true, ...human });
  const second = newProjectId();
  const event = { scope: `project:${second}`, tier: "open", stream: "registry", subject: second, ...human } as const;
  store.append({ ...event, kind: "project.put", payload: { name: "second" } });
  const alias = { type: "path", value: realpathSync.native(shared), deviceId: store.identity().deviceId };
  store.append({ ...event, kind: "project.alias", payload: { alias } });
  assert.equal(store.resolveProject({ cwd: shared, maxTier: "personal" })?.projectId, second);
  const source = sourceOf(store, scope, doc.docId, doc.version);
  writeFileSync(path, "# Their plan\n");
  touch(path, (source.ingestedMs ?? 0) + 60_000);
  assert.equal(markSource(source, dir), null, "the other project's file marks nothing");
  assert.deepEqual(source.roots, []);
  rmSync(path);
  assert.equal(markSource(source, dir), null, "nor does its deletion");
});
