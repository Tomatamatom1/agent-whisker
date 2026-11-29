// Tests that store.documentSources reads only the caller's view (its scopes, and documents not removed): a reference
// outside the scopes or to a removed document is answered as a version the view cannot see, a query without scopes is
// refused, and no read of a document's text on the store returns a removed document.
// Synthetic files in temporary directories.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { newProjectId } from "../../packages/core/src/ids.ts";
import type { DocumentSource } from "../../packages/core/src/sources.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";
import { ingestScoped } from "./search-helpers.ts";
import { newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

type Made = { scope: string; docId: string; version: string };

/** A store with one user-scope document and one in a project scope. */
function setUp(t: TestContext): { dir: string; store: Store; user: Made; project: Made } {
  const dir = tempDir(t);
  const store = openStore({ home: newStore(dir), yieldCheck: false });
  t.after(() => store.close());
  const projectScope = `project:${newProjectId()}`;
  const user = ingestScoped(store, dir, "user-note", "# User\n\nlantern user\n");
  const project = ingestScoped(store, dir, "project-note", "# Project\n\nlantern project\n", { scope: projectScope });
  return {
    dir,
    store,
    user: { scope: "user", docId: user.docId, version: user.version },
    project: { scope: projectScope, docId: project.docId, version: project.version },
  };
}

/** The sources of refs in the view of scopes (open tier maximum is enough: the documents are open). */
function sources(store: Store, scopes: readonly string[], refs: readonly Made[]): DocumentSource[] {
  return store.documentSources({ maxTier: "personal", scopes, docs: refs });
}

/** What a version the view cannot see is answered as. */
function invisible(ref: Made, device: string): DocumentSource {
  return { ...ref, ingestedMs: null, device, source: "", locations: [], roots: [] };
}

function setDeleted(store: Store, ref: Made, deleted: boolean): void {
  store.setDocumentDeleted({
    scope: ref.scope,
    docId: ref.docId,
    maxTier: "personal",
    deleted,
    actor: "human",
    entry: "test",
  });
}

// With the user scope alone the project document's reference is a version the view cannot see; the user document's is
// answered as it always was. With both scopes, both are.
test("documentSources answers a reference outside the query's scopes as an invisible version", (t) => {
  const { store, user, project } = setUp(t);
  const both = sources(store, ["user", project.scope], [user, project]);
  const [userBoth, projectBoth] = both;
  assert.ok(userBoth !== undefined && projectBoth !== undefined);
  assert.equal(typeof userBoth.ingestedMs, "number");
  assert.equal(typeof projectBoth.ingestedMs, "number");
  assert.notEqual(userBoth.source, "");
  assert.notEqual(projectBoth.source, "");
  assert.ok(projectBoth.locations.length > 0);
  assert.deepEqual(sources(store, ["user"], [user, project]), [userBoth, invisible(project, userBoth.device)]);
  assert.deepEqual(sources(store, [project.scope], [user, project]), [invisible(user, userBoth.device), projectBoth]);
  assert.deepEqual(sources(store, ["user"], [user]), [userBoth]);
});

// A removed document's reference is answered as invisible, and as it was once the document is restored.
test("documentSources answers a removed document as an invisible version until it is restored", (t) => {
  const { store, user, project } = setUp(t);
  const scopes = ["user", project.scope];
  const before = sources(store, scopes, [user, project]);
  const device = before[0]?.device ?? "";
  setDeleted(store, project, true);
  assert.deepEqual(sources(store, scopes, [user, project]), [before[0], invisible(project, device)]);
  setDeleted(store, user, true);
  assert.deepEqual(sources(store, scopes, [user, project]), [invisible(user, device), invisible(project, device)]);
  setDeleted(store, project, false);
  setDeleted(store, user, false);
  assert.deepEqual(sources(store, scopes, [user, project]), before);
});

// The scopes are required: a query without them is refused as the function's other malformed queries are, and so is
// one with an empty list or a malformed scope.
test("documentSources refuses a query without valid scopes", (t) => {
  const { store, user } = setUp(t);
  const docs = [user];
  const run = (query: object) => () => store.documentSources({ maxTier: "personal", docs, ...query } as never);
  const missing = throwsStoreError(run({}), "InvalidArgument");
  assert.match(missing.message, /scopes/u);
  throwsStoreError(run({ scopes: [] }), "InvalidArgument");
  throwsStoreError(run({ scopes: ["nonsense"] }), "InvalidArgument");
  throwsStoreError(run({ scopes: "user" }), "InvalidArgument");
  // The refusal for an unknown field stays what it was.
  throwsStoreError(run({ scopes: ["user"], extra: 1 }), "InvalidArgument");
});

// Every read of a document's text on the store treats a removed document as one that does not exist; readText and
// readOutline are looked up by name, since the store may no longer have them.
test("no read of a document's text on the store returns a removed document", (t) => {
  const { store, user } = setUp(t);
  const view = { scopes: ["user"], maxTier: "personal" as const, docId: user.docId };
  assert.match(store.readSection(view).text, /lantern user/u);
  setDeleted(store, user, true);
  throwsStoreError(() => store.readSection(view), "NoSuchDocument");
  throwsStoreError(() => store.readSection({ ...view, version: user.version }), "NoSuchDocument");
  throwsStoreError(() => store.readSection({ ...view, outline: true }), "NoSuchDocument");
  const single = { scope: "user", docId: user.docId, maxTier: "personal" as const };
  for (const name of ["readText", "readOutline"]) {
    const read: unknown = Reflect.get(store, name);
    if (typeof read !== "function") continue;
    throwsStoreError(() => read.call(store, single), "NoSuchDocument");
    throwsStoreError(() => read.call(store, { ...single, version: user.version }), "NoSuchDocument");
  }
  setDeleted(store, user, false);
  assert.match(store.readSection(view).text, /lantern user/u);
});
