// Tests library transitions and queries: the journal's order (seq) chooses the current version and final
// delete/restore state; locations open and close by event seq, and a document's label is computed with the store's device id. A newer
// version does not change deleted.
// Blob reading, character ranges, and outline parsing belong to readSection's tests, not this file.
// Compare every documents, versions, locations and skipped row through dumpState; derive expectations from inputs and
// receipts.
import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  type AppendInput,
  type AppendReceipt,
  appendBodyInTx,
  withStoreWriteTx,
} from "../../packages/core/src/append.ts";
import { docVersion } from "../../packages/core/src/encoding.ts";
import { newDocId, newProjectId, TIERS, type Tier, tierOfId } from "../../packages/core/src/ids.ts";
import { pruneBlobs, rebuildDerived } from "../../packages/core/src/index.ts";
import { asHandle, type Store } from "../../packages/core/src/store.ts";
import { catchUp, dumpState, freshHome, open, type Row, removeDerived, sortRows } from "./state-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";

const SCOPE = "user";

/** Library event whose subject is a document ID and whose tier matches that ID, as append requires. */
function libraryInput(doc: string, kind: string, payload: Record<string, unknown>, extra: Partial<AppendInput> = {}) {
  const input: AppendInput = {
    scope: SCOPE,
    tier: tierOfId(doc),
    stream: "library",
    kind,
    subject: doc,
    actor: "human",
    entry: "test",
    payload,
    ...extra,
  };
  return input;
}

/**
 * Stores source/text/outline blobs and computes their document version.
 * bytes is extracted-text UTF-8 length, not source length; distinct source/text bytes make mistakes visible.
 */
type Version = {
  version: string;
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  extractor: string;
  bytes: number;
};

function makeVersion(store: Store, label: string): Version {
  const source = new TextEncoder().encode(`# ${label}\n`);
  const text = new TextEncoder().encode(`${label} text`);
  const sourceHash = store.blobs.put(source);
  const textHash = store.blobs.put(text);
  const outlineHash = store.blobs.put(new TextEncoder().encode(`${label} outline`));
  const extractor = "markdown@1";
  return {
    version: docVersion(sourceHash, textHash, outlineHash, extractor),
    sourceHash,
    textHash,
    outlineHash,
    extractor,
    bytes: text.byteLength,
  };
}

/** doc.locate input for one location of doc in scope; volume is left out when undefined. */
function locateInput(doc: string, device: string, path: string, volume?: string, scope = SCOPE): AppendInput {
  const payload = { location: { device, path }, ...(volume === undefined ? {} : { volume }) };
  return { ...libraryInput(doc, "doc.locate", payload), scope };
}

/** doc.unlocate input closing the rows of one location of doc that the listed opening events opened. */
function unlocateInput(doc: string, device: string, path: string, closes: unknown[], scope = SCOPE): AppendInput {
  return { ...libraryInput(doc, "doc.unlocate", { location: { device, path }, closes }), scope };
}

/** A locations row in one view: opened by since, closed by until (null while current). */
function locationRow(
  maxTier: Tier,
  doc: string,
  where: { device: string; path: string; volume?: string },
  since: AppendReceipt,
  until: AppendReceipt | null = null,
  scope = SCOPE,
): Row {
  return {
    max_tier: maxTier,
    scope,
    doc_id: doc,
    device: where.device,
    path: where.path,
    path_fold: where.path.normalize("NFC").toLowerCase(),
    volume: where.volume ?? null,
    since_seq: since.seq,
    until_seq: until?.seq ?? null,
  };
}

/** The label (documents.source) of doc in the open view of scope. */
function labelOf(home: string, doc: string, scope = SCOPE): unknown {
  return dumpState(home).documents?.find((r) => r.doc_id === doc && r.scope === scope && r.max_tier === "open")?.source;
}

/** doc.version input with six version fields and three required hashes; append sorts/deduplicates requires into the payload. */
function versionInput(doc: string, v: Version): AppendInput {
  return libraryInput(doc, "doc.version", { ...v }, { requires: [v.sourceHash, v.textHash, v.outlineHash] });
}

/** Initial document row with overrides applied. */
function docRow(maxTier: Tier, doc: string, overrides: Partial<Row> = {}): Row {
  return {
    max_tier: maxTier,
    scope: SCOPE,
    doc_id: doc,
    tier: tierOfId(doc),
    source: "",
    doc_kind: "note",
    title: "",
    meta: "{}",
    current_version: null,
    deleted: 0,
    ...overrides,
  };
}

function versionRow(maxTier: Tier, doc: string, v: Version, declared: AppendReceipt): Row {
  return {
    max_tier: maxTier,
    scope: SCOPE,
    doc_id: doc,
    version: v.version,
    source_hash: v.sourceHash,
    text_hash: v.textHash,
    outline_hash: v.outlineHash,
    extractor: v.extractor,
    bytes: v.bytes,
    seq: declared.seq,
    at_ms: declared.atMs,
  };
}

/** One row in each view starting at from. */
function views(row: (maxTier: Tier) => Row, from: Tier = "open"): Row[] {
  return TIERS.slice(TIERS.indexOf(from)).map(row);
}

function setUp(t: TestContext): { home: string; store: Store } {
  const home = freshHome(t);
  return { home, store: open(t, home) };
}

const DOC = newDocId("open");

test("legacy and lean version events replay identically after their raw sources are collected", (t) => {
  const { home, store } = setUp(t);
  const old = makeVersion(store, "legacy");
  const lean = makeVersion(store, "lean");
  store.append(versionInput(DOC, old));
  store.append({ ...versionInput(DOC, lean), requires: [lean.textHash, lean.outlineHash] });
  store.append(libraryInput(DOC, "doc.delete", {}));
  catchUp(store);
  const before = dumpState(home);
  assert.equal(before.versions?.length, 2 * TIERS.length);
  store.close();
  assert.equal(pruneBlobs({ home }).removed, 2);
  rebuildDerived({ home });
  const reopened = open(t, home);
  catchUp(reopened);
  assert.deepEqual(dumpState(home), before);
  for (const item of [old, lean]) {
    assert.ok(!reopened.blobs.has(item.sourceHash));
    assert.ok(reopened.blobs.has(item.textHash));
    assert.ok(reopened.blobs.has(item.outlineHash));
  }
});

test("a version that arrives before its put still builds the document", (t) => {
  // Any first event creates the document's default row before applying its transition.
  // doc.version before doc.put creates an empty label and title, note kind, {} meta, and the current version.
  // Later doc.put changes only doc_kind and title, and the label of a document without a location is its title.
  const { home, store } = setUp(t);
  const v = makeVersion(store, "a");
  const declared = store.append(versionInput(DOC, v));
  catchUp(store);
  assert.deepEqual(
    dumpState(home).documents,
    views((tier) => docRow(tier, DOC, { current_version: v.version })),
  );
  assert.deepEqual(
    dumpState(home).versions,
    views((tier) => versionRow(tier, DOC, v, declared)),
  );
  store.append(libraryInput(DOC, "doc.put", { docKind: "paper", title: "A" }));
  catchUp(store);
  assert.deepEqual(
    dumpState(home).documents,
    views((tier) => docRow(tier, DOC, { source: "A", doc_kind: "paper", title: "A", current_version: v.version })),
  );
});

test("doc.put sets kind and title and leaves the other columns alone", (t) => {
  // doc.put updates doc_kind and title only, creating a default row first if needed. A source key, which payloads
  // carried before v1, is an unknown key and ignored. Without a location the label (the source column) is the title.
  const { home, store } = setUp(t);
  const v = makeVersion(store, "a");
  store.append(libraryInput(DOC, "doc.put", { source: "notes/a.md", docKind: "web", title: "first" }));
  catchUp(store);
  assert.deepEqual(
    dumpState(home).documents,
    views((tier) => docRow(tier, DOC, { source: "first", doc_kind: "web", title: "first" })),
  );
  store.append(versionInput(DOC, v));
  store.append(libraryInput(DOC, "doc.meta", { meta: { year: 2026 } }));
  store.append(libraryInput(DOC, "doc.delete", {}));
  store.append(libraryInput(DOC, "doc.put", { docKind: "skill", title: "second" }));
  catchUp(store);
  assert.deepEqual(
    dumpState(home).documents,
    views((tier) =>
      docRow(tier, DOC, {
        source: "second",
        doc_kind: "skill",
        title: "second",
        meta: '{"year":2026}',
        current_version: v.version,
        deleted: 1,
      }),
    ),
  );
});

test("doc.version adds each version once and the last one applied is current", (t) => {
  // doc.version inserts a missing version with the event seq and time, leaves existing versions unchanged,
  // and always sets current_version. v1, v2, v1 makes v1 current while retaining v1's original seq.
  const { home, store } = setUp(t);
  const [v1, v2] = [makeVersion(store, "one"), makeVersion(store, "two")];
  const first = store.append(versionInput(DOC, v1));
  const second = store.append(versionInput(DOC, v2));
  catchUp(store);
  assert.equal(dumpState(home).documents?.[0]?.current_version, v2.version);
  store.append(versionInput(DOC, v1));
  catchUp(store);
  const dump = dumpState(home);
  assert.deepEqual(
    dump.documents,
    views((tier) => docRow(tier, DOC, { current_version: v1.version })),
  );
  const expected = [
    ...views((tier) => versionRow(tier, DOC, v1, first)),
    ...views((tier) => versionRow(tier, DOC, v2, second)),
  ];
  assert.deepEqual(
    new Set(dump.versions?.map((r) => JSON.stringify(r))),
    new Set(expected.map((r) => JSON.stringify(r))),
  );
  assert.equal(dump.versions?.length, expected.length);
});

test("doc.meta replaces the whole meta object", (t) => {
  // doc.meta replaces the entire meta value rather than merging.
  const { home, store } = setUp(t);
  store.append(libraryInput(DOC, "doc.meta", { meta: { a: 1, b: { c: [true, null] } } }));
  catchUp(store);
  assert.equal(dumpState(home).documents?.[0]?.meta, '{"a":1,"b":{"c":[true,null]}}');
  store.append(libraryInput(DOC, "doc.meta", { meta: { z: "中文" } }));
  catchUp(store);
  assert.deepEqual(
    dumpState(home).documents,
    views((tier) => docRow(tier, DOC, { meta: '{"z":"中文"}' })),
  );
  assert.deepEqual(store.state.document({ scope: SCOPE, docId: DOC, maxTier: "open" })?.meta, { z: "中文" });
});

test("doc.meta stores the top-level object's compact JSON on replay and rebuild", (t) => {
  const { home, store } = setUp(t);
  const body = {
    ...libraryInput(DOC, "doc.meta", {}),
    payloadText: '{ "other": {"meta": {"wrong":true}}, "meta": { "雪": 1, "list": [null, true] } }',
    evidenceText: null,
  };
  asHandle(store).run((ctx) => withStoreWriteTx(ctx, (tx) => appendBodyInTx(tx, body)));
  catchUp(store);
  const expected = views((tier) => docRow(tier, DOC, { meta: '{"雪":1,"list":[null,true]}' }));
  assert.deepEqual(dumpState(home).documents, expected);
  store.close();
  removeDerived(home);
  catchUp(open(t, home));
  assert.deepEqual(dumpState(home).documents, expected);
});

test("the last delete or restore decides whether a document is deleted", (t) => {
  // doc.delete sets deleted=1; doc.restore sets it to 0. The last one in the journal wins.
  // doc.version never changes deleted, even after delete. Synchronization tests cover late, older versions.
  const { home, store } = setUp(t);
  const v = makeVersion(store, "a");
  const deletedNow = () => dumpState(home).documents?.map((r) => r.deleted);
  store.append(libraryInput(DOC, "doc.restore", {}));
  catchUp(store);
  assert.deepEqual(deletedNow(), [0, 0, 0], "a restore of a document that does not exist builds it undeleted");
  store.append(libraryInput(DOC, "doc.delete", {}));
  catchUp(store);
  assert.deepEqual(deletedNow(), [1, 1, 1]);
  store.append(versionInput(DOC, v));
  catchUp(store);
  assert.deepEqual(deletedNow(), [1, 1, 1], "a version after a delete leaves it deleted");
  assert.equal(dumpState(home).documents?.[0]?.current_version, v.version);
  store.append(libraryInput(DOC, "doc.restore", {}));
  store.append(libraryInput(DOC, "doc.delete", {}));
  store.append(libraryInput(DOC, "doc.delete", {}));
  catchUp(store);
  assert.deepEqual(deletedNow(), [1, 1, 1]);
  store.append(libraryInput(DOC, "doc.restore", {}));
  catchUp(store);
  assert.deepEqual(deletedNow(), [0, 0, 0]);
});

test("library events that do not match their definition are skipped and counted", (t) => {
  // Invalid payload fields are skipped as <kind>! without creating a document.
  // A subject that is not a document ID (here the retired memory-item form) is also skipped as <kind>!. append
  // refuses it, so appendBodyInTx bypasses that check solely to reach the reducer framework's guard.
  const { home, store } = setUp(t);
  const v = makeVersion(store, "a");
  const put = (payload: Record<string, unknown>) => libraryInput(DOC, "doc.put", payload);
  const version = (payload: Record<string, unknown>, requires = [v.sourceHash, v.textHash, v.outlineHash]) =>
    libraryInput(DOC, "doc.version", payload, { requires });
  const bad: AppendInput[] = [
    put({ docKind: "book", title: "x" }), // docKind is outside the four allowed values.
    put({ docKind: "note" }), // Missing title.
    put({ title: "x" }), // Missing docKind.
    put({ docKind: "note", title: ["x"] }), // title is not a string.
    version({ ...v, version: "A".repeat(64) }), // version is not lowercase hexadecimal.
    version({ ...v, textHash: "nope" }), // Invalid hash.
    version({ ...v, bytes: -1 }), // bytes is not a nonnegative integer.
    version({ ...v, bytes: 1.5 }),
    version({ ...v, extractor: 3 }), // extractor is not a string.
    version({ ...v, extractor: "" }), // extractor is empty.
    version({ ...v }, [v.sourceHash, v.textHash]), // Missing one required hash.
    version({ ...v }, [v.sourceHash, v.textHash, v.outlineHash, makeVersion(store, "b").sourceHash]), // Extra required hash.
    version({ ...v }, []), // Missing requires.
    libraryInput(DOC, "doc.meta", { meta: [1, 2] }), // meta is not an object.
    libraryInput(DOC, "doc.meta", { meta: null }),
    libraryInput(DOC, "doc.meta", { meta: "scalar" }),
    libraryInput(DOC, "doc.meta", {}), // Missing meta.
  ];
  for (const input of bad) store.append(input);
  asHandle(store).run((ctx) =>
    withStoreWriteTx(ctx, (tx) =>
      appendBodyInTx(tx, {
        scope: SCOPE,
        tier: "open",
        stream: "library",
        kind: "doc.delete",
        subject: `mo_${"A".repeat(22)}`, // Not a document ID.
        actor: "human",
        entry: "test",
        payloadText: "{}",
        evidenceText: null,
      }),
    ),
  );
  catchUp(store);
  const dump = dumpState(home);
  assert.deepEqual(dump.documents, []);
  assert.deepEqual(dump.versions, []);
  const counted = (kind: string, n: number) =>
    TIERS.map((maxTier) => ({ stream: "library", scope: SCOPE, max_tier: maxTier, kind, n }));
  const expected = [
    ...counted("doc.delete!", 1),
    ...counted("doc.meta!", 4),
    ...counted("doc.put!", 4),
    ...counted("doc.version!", 9),
  ];
  assert.deepEqual(
    new Set(dump.skipped?.map((r) => JSON.stringify(r))),
    new Set(expected.map((r) => JSON.stringify(r))),
  );
  assert.equal(dump.skipped?.length, expected.length);
});

test("doc.propose is skipped as an unknown kind in phase 0", (t) => {
  // Unsupported legacy doc.propose is skipped as its kind, without creating a document.
  const { home, store } = setUp(t);
  store.append(libraryInput(DOC, "doc.propose", { title: "a" }));
  catchUp(store);
  assert.deepEqual(
    dumpState(home).skipped,
    TIERS.map((maxTier) => ({ stream: "library", scope: SCOPE, max_tier: maxTier, kind: "doc.propose", n: 1 })),
  );
  assert.deepEqual(dumpState(home).documents, []);
});

test("a library event whose tier differs from its document id is skipped as <kind>!tier", (t) => {
  // An event tier differing from its subject's tier is skipped as <kind>!tier.
  // append rejects these. Here appendBodyInTx bypasses object-tier
  // validation solely to exercise the reducer framework's guard.
  const { home, store } = setUp(t);
  const handle = asHandle(store);
  handle.run((ctx) =>
    withStoreWriteTx(ctx, (tx) =>
      appendBodyInTx(tx, {
        scope: SCOPE,
        tier: "personal",
        stream: "library",
        kind: "doc.put",
        subject: DOC, // The ID's tier letter is open.
        actor: "human",
        entry: "test",
        payloadText: '{"docKind":"note","title":"x"}',
        evidenceText: null,
      }),
    ),
  );
  catchUp(store);
  assert.deepEqual(dumpState(home).documents, []);
  assert.deepEqual(
    dumpState(home).skipped,
    views(
      (maxTier) => ({ stream: "library", scope: SCOPE, max_tier: maxTier, kind: "doc.put!tier", n: 1 }),
      "personal",
    ),
  );
});

test("documents and document read one view of one scope", (t) => {
  // documents lists undeleted scope/view documents by docId, including deleted ones only when includeDeleted=true.
  // document returns one document, even if deleted, plus all versions, or null outside the view.
  // Views cannot see documents whose ID tier exceeds maxTier.
  const { store } = setUp(t);
  const openDoc = newDocId("open");
  const personalDoc = newDocId("personal");
  const otherScopeDoc = newDocId("open");
  const v = makeVersion(store, "a");
  store.append(libraryInput(openDoc, "doc.put", { docKind: "note", title: "A" }));
  const declared = store.append(versionInput(openDoc, v));
  const located = store.append(locateInput(openDoc, "test-device", "~/notes/a.md", "~"));
  store.append(libraryInput(personalDoc, "doc.put", { docKind: "paper", title: "B" }));
  store.append(libraryInput(personalDoc, "doc.delete", {}));
  store.append({
    ...libraryInput(otherScopeDoc, "doc.put", { docKind: "web", title: "C" }),
    scope: "agent:helper",
  });

  const record = {
    docId: openDoc,
    scope: SCOPE,
    tier: "open",
    source: "notes/a.md",
    docKind: "note",
    title: "A",
    meta: {},
    currentVersion: v.version,
    deleted: false,
  };
  assert.deepEqual(store.state.documents({ scope: SCOPE, maxTier: "open" }), [record]);
  assert.deepEqual(
    store.state.documents({ scope: SCOPE, maxTier: "sensitive" }),
    [record],
    "the deleted one is hidden",
  );
  const all = store.state.documents({ scope: SCOPE, maxTier: "personal", includeDeleted: true });
  assert.deepEqual(
    all.map((d) => [d.docId, d.deleted]),
    [
      [openDoc, false],
      [personalDoc, true],
    ].sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
  );
  assert.deepEqual(store.state.document({ scope: SCOPE, docId: openDoc, maxTier: "open" }), {
    ...record,
    versions: [
      {
        version: v.version,
        sourceHash: v.sourceHash,
        textHash: v.textHash,
        outlineHash: v.outlineHash,
        extractor: v.extractor,
        bytes: v.bytes,
        seq: declared.seq,
        atMs: declared.atMs,
      },
    ],
    locations: [
      {
        device: "test-device",
        path: "~/notes/a.md",
        volume: "~",
        sinceSeq: located.seq,
        untilSeq: null,
      },
    ],
  });
  assert.equal(store.state.document({ scope: SCOPE, docId: personalDoc, maxTier: "open" }), null, "above the view");
  assert.equal(store.state.document({ scope: SCOPE, docId: personalDoc, maxTier: "personal" })?.deleted, true);
  assert.equal(store.state.document({ scope: SCOPE, docId: otherScopeDoc, maxTier: "open" }), null, "another scope");
  assert.equal(store.state.documents({ scope: "agent:helper", maxTier: "open" })[0]?.title, "C");
});

test("documents and document check their query before reading", (t) => {
  // Invalid scope/maxTier/docId, nonboolean includeDeleted, and extra query fields throw InvalidEvent.
  const { store } = setUp(t);
  const bad: unknown[] = [
    { scope: "nobody", maxTier: "open" },
    { scope: SCOPE, maxTier: "top" },
    { scope: SCOPE, maxTier: "open", includeDeleted: "yes" },
    { scope: SCOPE, maxTier: "open", docId: DOC },
    undefined,
  ];
  for (const query of bad) throwsStoreError(() => store.state.documents(query as never), "InvalidEvent");
  const badOne: unknown[] = [
    { scope: SCOPE, maxTier: "open" },
    { scope: SCOPE, docId: "notes/a.md", maxTier: "open" },
    { scope: SCOPE, docId: `mo_${"A".repeat(22)}`, maxTier: "open" },
    { scope: SCOPE, docId: DOC, maxTier: "open", includeDeleted: true },
  ];
  for (const query of badOne) throwsStoreError(() => store.state.document(query as never), "InvalidEvent");
});

test("doc.locate and doc.unlocate accept each location form and skip each malformed payload", (t) => {
  // Accepted: a project path with device "" and no volume; in other scopes a device id with a path under home (~/…)
  // or an absolute POSIX, drive-letter or UNC path, and a volume of a path's form or ~. Every rejected case below is
  // one clause of the malformed-payload rule; each is counted as <kind>! and writes neither a document nor a row.
  const { home, store } = setUp(t);
  const project = `project:${newProjectId()}`;
  const [userDoc, projectDoc, bad] = [newDocId("open"), newDocId("open"), newDocId("open")];
  const forms = [
    { device: "test-device", path: "~/notes/a.md", volume: "~" },
    { device: "test-device", path: "/Volumes/disk/a.md", volume: "/Volumes/disk" },
    { device: "other-device", path: "/home/me/a.md", volume: "/" },
    { device: "test-device", path: "C:\\Users\\me\\a.md", volume: "C:\\" },
    { device: "test-device", path: "D:/notes/a.md", volume: "D:/" },
    { device: "test-device", path: "\\\\server\\share\\a.md", volume: "\\\\server\\share\\" },
    { device: "test-device", path: "~/Mounted/a.md", volume: "~/Mounted" },
  ];
  const userRows = forms.map((where) => ({
    where,
    since: store.append(locateInput(userDoc, where.device, where.path, where.volume)),
  }));
  const projectWhere = { device: "", path: "docs/a b/c.md" };
  const projectSince = store.append(locateInput(projectDoc, "", projectWhere.path, undefined, project));
  const first = userRows[0] as (typeof userRows)[number];
  const closed = store.append(unlocateInput(userDoc, first.where.device, first.where.path, [first.since.seq]));

  const badLocate: [string, string, string | undefined, string][] = [
    ["", "~/a.md", "~", "device is not a device id outside a project"],
    ["Mac", "~/a.md", "~", "device is not a device id outside a project"],
    ["test-device", "notes/a.md", "~", "a path neither under ~/ nor absolute"],
    ["test-device", "~/a//b.md", "~", "an empty segment after ~/"],
    ["test-device", "~/./a.md", "~", "a . segment after ~/"],
    ["test-device", "~/../a.md", "~", "a .. segment after ~/"],
    ["test-device", "~", "~", "~ without a segment"],
    ["test-device", "\\\\server", "/", "a UNC path without a share"],
    ["test-device", "C:a.md", "/", "a drive letter without a separator"],
    ["test-device", "~/a.md", undefined, "volume absent where required"],
    ["test-device", "~/a.md", "disk", "volume not of a path's form or ~"],
    ["test-device", "~/a\u0000.md", "~", "a path that breaks the general string rules (U+0000)"],
    ["test-device", `/${"a".repeat(1024)}`, "/", "a path longer than 1024 bytes"],
  ];
  for (const [device, path, volume, why] of badLocate) {
    t.diagnostic(why);
    store.append(locateInput(bad, device, path, volume));
  }
  const badProjectLocate: [string, string, string | undefined][] = [
    ["test-device", "docs/a.md", undefined], // device is not "" in a project scope
    ["", "/docs/a.md", undefined], // a project path that breaks checkSource's rules
    ["", "docs/../a.md", undefined],
    ["", "docs/a.md", "~"], // volume present for ""
  ];
  for (const [device, path, volume] of badProjectLocate) store.append(locateInput(bad, device, path, volume, project));
  store.append(libraryInput(bad, "doc.locate", { volume: "~" })); // no location
  store.append(libraryInput(bad, "doc.locate", { location: "~/a.md", volume: "~" })); // location not an object
  store.append(libraryInput(bad, "doc.locate", { location: { device: "test-device", path: 7 }, volume: "~" }));

  const badUnlocate: unknown[][] = [
    [], // closes empty
    [first.since.seq, first.since.seq], // closes repeats a seq
    ["1"], // closes holds something that is not a seq
    [0], // seqs start at 1
    [1.5],
    [first.since.seq, "7"],
  ];
  for (const closes of badUnlocate) store.append(unlocateInput(bad, "test-device", "~/notes/a.md", closes));
  store.append(libraryInput(bad, "doc.unlocate", { location: { device: "test-device", path: "~/a.md" } }));
  store.append(unlocateInput(bad, "test-device", "notes/a.md", [first.since.seq])); // the location rules apply too
  catchUp(store);

  const dump = dumpState(home);
  assert.deepEqual(
    dump.documents?.map((r) => r.doc_id),
    TIERS.flatMap(() => [projectDoc, userDoc]),
    "a malformed event creates no document",
  );
  const expectedRows = [
    ...userRows.flatMap(({ where, since }) =>
      views((tier) => locationRow(tier, userDoc, where, since, since === first.since ? closed : null)),
    ),
    ...views((tier) => locationRow(tier, projectDoc, projectWhere, projectSince, null, project)),
  ];
  assert.deepEqual(dump.locations, sortRows(expectedRows, Object.keys(expectedRows[0] ?? {})));
  const counted = (scope: string, kind: string, n: number) =>
    TIERS.map((maxTier) => ({ stream: "library", scope, max_tier: maxTier, kind, n }));
  assert.deepEqual(
    dump.skipped,
    sortRows(
      [
        ...counted(SCOPE, "doc.locate!", badLocate.length + 3),
        ...counted(SCOPE, "doc.unlocate!", badUnlocate.length + 2),
        ...counted(project, "doc.locate!", badProjectLocate.length),
      ],
      ["stream", "scope", "max_tier", "kind", "n"],
    ),
  );
});

test("the label is the first of five candidates that exists", (t) => {
  // (1) the current location here whose doc.locate came last; (2) the same among current locations on other
  // devices; (3) the closed location here whose doc.unlocate came last; (4) the same elsewhere; (5) the title.
  // A location's label is its path without ~/. This store's device id is test-device.
  const { home, store } = setUp(t);
  const doc = newDocId("open");
  const step = (input: AppendInput): AppendReceipt => {
    const receipt = store.append(input);
    catchUp(store);
    return receipt;
  };
  step(libraryInput(doc, "doc.put", { docKind: "note", title: "Title" }));
  assert.equal(labelOf(home, doc), "Title", "5: no location");
  const there = step(locateInput(doc, "other-device", "/x/there.md", "/"));
  assert.equal(labelOf(home, doc), "/x/there.md", "2: a current location on another device");
  const a = step(locateInput(doc, "test-device", "~/notes/a.md", "~"));
  assert.equal(labelOf(home, doc), "notes/a.md", "1: a current location here wins, without its ~/");
  const b = step(locateInput(doc, "test-device", "/Volumes/x/b.md", "/Volumes/x"));
  assert.equal(labelOf(home, doc), "/Volumes/x/b.md", "1: the current one here whose doc.locate came last");
  step(unlocateInput(doc, "test-device", "/Volumes/x/b.md", [b.seq]));
  assert.equal(labelOf(home, doc), "notes/a.md", "1: the remaining current one here");
  step(unlocateInput(doc, "test-device", "~/notes/a.md", [a.seq]));
  assert.equal(labelOf(home, doc), "/x/there.md", "2: nothing current here");
  step(libraryInput(doc, "doc.put", { docKind: "note", title: "Renamed" }));
  assert.equal(labelOf(home, doc), "/x/there.md", "a title does not replace a location");
  step(unlocateInput(doc, "other-device", "/x/there.md", [there.seq]));
  assert.equal(labelOf(home, doc), "notes/a.md", "3: the closed one here whose doc.unlocate came last");

  const elsewhere = newDocId("open");
  const c = step(locateInput(elsewhere, "other-device", "~/c.md", "~"));
  const d = step(locateInput(elsewhere, "third-device", "~/d.md", "~"));
  assert.equal(labelOf(home, elsewhere), "d.md", "2: the current one elsewhere whose doc.locate came last");
  step(unlocateInput(elsewhere, "third-device", "~/d.md", [d.seq]));
  step(unlocateInput(elsewhere, "other-device", "~/c.md", [c.seq]));
  assert.equal(labelOf(home, elsewhere), "c.md", "4: the closed one elsewhere whose doc.unlocate came last");

  const project = `project:${newProjectId()}`;
  const shared = newDocId("open");
  step(locateInput(shared, "", "docs/guide.md", undefined, project));
  assert.equal(labelOf(home, shared, project), "docs/guide.md", "1: a project location is here on every device");
});

test("a second doc.locate of an open location opens a second row, and doc.unlocate closes only listed rows", (t) => {
  // closes names opening events: the unlocate closes those of its own location that are still open. An id of
  // another location's row, an id that opened nothing, and a row already closed are left as they are.
  const { home, store } = setUp(t);
  const doc = newDocId("open");
  const a = { device: "test-device", path: "~/a.md", volume: "~" };
  const b = { device: "test-device", path: "~/b.md", volume: "~" };
  const first = store.append(locateInput(doc, a.device, a.path, a.volume));
  const second = store.append(locateInput(doc, a.device, a.path, a.volume));
  const other = store.append(locateInput(doc, b.device, b.path, b.volume));
  const nothing = 999;
  const close = store.append(unlocateInput(doc, a.device, a.path, [first.seq, other.seq, nothing]));
  catchUp(store);
  const expected = sortRows(
    [
      ...views((tier) => locationRow(tier, doc, a, first, close)),
      ...views((tier) => locationRow(tier, doc, a, second)),
      ...views((tier) => locationRow(tier, doc, b, other)),
    ],
    ["max_tier", "scope", "doc_id", "device", "path", "path_fold", "volume", "since_seq", "until_seq"],
  );
  assert.deepEqual(dumpState(home).locations, expected);
  store.append(unlocateInput(doc, a.device, a.path, [first.seq]));
  catchUp(store);
  assert.deepEqual(dumpState(home).locations, expected, "a closed row keeps the event that closed it");
  assert.equal(labelOf(home, doc), "b.md");
});
