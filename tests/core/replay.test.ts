// Tests projection against an independent model, rebuilds, snapshots and crashes during projection; temporary stores only.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type AppendInput, type AppendReceipt, appendInTx, withStoreWriteTx } from "../../packages/core/src/append.ts";
import { CRASH_ENV, CRASH_EXIT_CODE } from "../../packages/core/src/crashpoints.ts";
import { docVersion } from "../../packages/core/src/encoding.ts";
import { InternalError } from "../../packages/core/src/errors.ts";
import {
  docId,
  newProjectId,
  type Stream,
  TIERS,
  type Tier,
  tierAtMost,
  tierOfId,
} from "../../packages/core/src/ids.ts";
import { reducersVersion } from "../../packages/core/src/replay.ts";
import { REDUCERS, readStateInWriteTx } from "../../packages/core/src/state.ts";
import { asHandle, type Store } from "../../packages/core/src/store.ts";
import { openJournal } from "./journal-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import {
  catchUp,
  cursorOf,
  dumpState,
  freshHome,
  mulberry32,
  open,
  pick,
  pickTables,
  type Row,
  recordOutcomes,
  removeDerived,
  resolveAlias,
  type StateDump,
  sortRows,
} from "./state-helpers.ts";
import { startChild } from "./store-helpers.ts";

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** Registry project.put; subject defaults to the project ID. */
function putInput(projectId: string, name: unknown, tier: Tier = "open", subject = projectId): AppendInput {
  return {
    scope: `project:${projectId}`,
    tier,
    stream: "registry",
    kind: "project.put",
    subject,
    actor: "human",
    entry: "test",
    payload: { name },
  };
}

/** One project.alias event. */
function aliasInput(projectId: string, alias: unknown, tier: Tier = "open"): AppendInput {
  return {
    scope: `project:${projectId}`,
    tier,
    stream: "registry",
    kind: "project.alias",
    subject: projectId,
    actor: "human",
    entry: "test",
    payload: { alias },
  };
}

/** Fieldless registry-stream event. */
function emptyRegistryInput(projectId: string, kind: string, tier: Tier = "open"): AppendInput {
  return {
    scope: `project:${projectId}`,
    tier,
    stream: "registry",
    kind,
    subject: projectId,
    actor: "human",
    entry: "test",
    payload: {},
  };
}

/** Makes state.db's cursor name another journal, so that the next projection rebuilds; handles must be closed. */
function setCursorJournalId(home: string, journalId: string): void {
  const db = new DatabaseSync(join(home, "derived", "state.db"));
  try {
    db.prepare("UPDATE cursor SET journal_id = ? WHERE id = 1").run(journalId);
  } finally {
    db.close();
  }
}

/** Reads a project's sensitive-view name directly from state.db; undefined if absent. */
function nameIn(home: string, projectId: string, maxTier: Tier = "sensitive"): string | undefined {
  const row = dumpState(home).projects?.find((r) => r.max_tier === maxTier && r.scope === `project:${projectId}`);
  return row === undefined ? undefined : String(row.name);
}

// ---------------------------------------------------------------------------
// Independent model deriving expected state.db rows from the test's own event log
// ---------------------------------------------------------------------------

/** Recorded local append: input, receipt, and independently known skip reason; null means normal application. */
type Logged = { input: AppendInput; receipt: AppendReceipt; skip: string | null };

/** Model tables map table names to primary-key-to-row maps. */
class ModelTables {
  readonly tables = new Map<string, Map<string, Row>>();
  get(table: string, key: string): Row | undefined {
    return this.tables.get(table)?.get(key);
  }
  set(table: string, key: string, row: Row): void {
    let rows = this.tables.get(table);
    if (rows === undefined) {
      rows = new Map();
      this.tables.set(table, rows);
    }
    rows.set(key, row);
  }
  delete(table: string, key: string): void {
    this.tables.get(table)?.delete(key);
  }
}

/** Columns in DDL order for sorting, matching dumpState's PRAGMA table_info order. */
const COLUMNS: Record<string, readonly string[]> = {
  skipped: ["stream", "scope", "max_tier", "kind", "n"],
  projects: ["max_tier", "scope", "name", "removed"],
  project_aliases: ["max_tier", "scope", "type", "value", "device_id", "seq"],
  documents: [
    "max_tier",
    "scope",
    "doc_id",
    "tier",
    "source",
    "doc_kind",
    "title",
    "meta",
    "current_version",
    "deleted",
  ],
  versions: [
    "max_tier",
    "scope",
    "doc_id",
    "version",
    "source_hash",
    "text_hash",
    "outline_hash",
    "extractor",
    "bytes",
    "seq",
    "at_ms",
  ],
  locations: ["max_tier", "scope", "doc_id", "device", "path", "path_fold", "volume", "since_seq", "until_seq"],
};

/** The device id freshHome gives a store: the model's "here". */
const HERE = "test-device";

/** Tables covered by the model. */
const MODEL_TABLES = Object.keys(COLUMNS);

/** Applies one known-nonskipped event to a model stream view. */
type ModelReducer = (tables: ModelTables, event: Logged, maxTier: Tier) => void;

/** Independent registry transition model. */
const registryModel: ModelReducer = (tables, event, maxTier) => {
  const scope = event.input.scope;
  const key = `${maxTier}|${scope}`;
  const row = tables.get("projects", key);
  if (event.input.kind === "project.put") {
    tables.set("projects", key, {
      max_tier: maxTier,
      scope,
      name: String(event.input.payload.name),
      removed: row?.removed ?? 0,
    });
    return;
  }
  if (event.input.kind === "project.remove" || event.input.kind === "project.restore") {
    if (row !== undefined) row.removed = event.input.kind === "project.remove" ? 1 : 0;
    return;
  }
  const alias = event.input.payload.alias as { type: string; value: string; deviceId: string };
  const aliasKey = [maxTier, scope, alias.type, alias.value, alias.deviceId].join("|");
  // An unalias deletes the project's claim, so a later claim takes its own seq.
  if (event.input.kind === "project.unalias") {
    tables.delete("project_aliases", aliasKey);
    return;
  }
  // Repeating the same project's alias claim preserves the existing row and seq.
  if (tables.get("project_aliases", aliasKey) !== undefined) return;
  tables.set("project_aliases", aliasKey, {
    max_tier: maxTier,
    scope,
    type: alias.type,
    value: alias.value,
    device_id: alias.deviceId,
    seq: event.receipt.seq,
  });
};

/**
 * The label of a document in the model: the first of current here, current elsewhere, closed here, closed elsewhere
 * that has a row, taking the row whose opening (current) or closing (closed) event came last, by seq; else the title.
 */
function modelLabel(tables: ModelTables, maxTier: Tier, scope: string, doc: string, title: string): string {
  const rows = [...(tables.tables.get("locations")?.values() ?? [])].filter(
    (r) => r.max_tier === maxTier && r.scope === scope && r.doc_id === doc,
  );
  const here = (r: Row) => r.device === "" || r.device === HERE;
  const steps: [Row[], "since_seq" | "until_seq"][] = [
    [rows.filter((r) => r.until_seq === null && here(r)), "since_seq"],
    [rows.filter((r) => r.until_seq === null && !here(r)), "since_seq"],
    [rows.filter((r) => r.until_seq !== null && here(r)), "until_seq"],
    [rows.filter((r) => r.until_seq !== null && !here(r)), "until_seq"],
  ];
  for (const [candidates, column] of steps) {
    const last = candidates.sort((a, b) => Number(a[column]) - Number(b[column])).at(-1);
    if (last !== undefined) return String(last.path).replace(/^~\//, "");
  }
  return title;
}

/** Independent library transitions and initial document values. */
const libraryModel: ModelReducer = (tables, event, maxTier) => {
  const scope = event.input.scope;
  const doc = event.input.subject;
  const key = `${maxTier}|${scope}|${doc}`;
  const row: Row = tables.get("documents", key) ?? {
    max_tier: maxTier,
    scope,
    doc_id: doc,
    tier: tierOfId(doc),
    source: "",
    doc_kind: "note",
    title: "",
    meta: "{}",
    current_version: null,
    deleted: 0,
  };
  const payload = event.input.payload;
  const location = payload.location as { device: string; path: string } | undefined;
  switch (event.input.kind) {
    case "doc.put":
      Object.assign(row, { doc_kind: payload.docKind, title: payload.title });
      break;
    case "doc.locate":
      tables.set("locations", [key, location?.device, location?.path, event.receipt.seq].join("|"), {
        max_tier: maxTier,
        scope,
        doc_id: doc,
        device: String(location?.device),
        path: String(location?.path),
        path_fold: String(location?.path).normalize("NFC").toLowerCase(),
        volume: payload.volume === undefined ? null : String(payload.volume),
        since_seq: event.receipt.seq,
        until_seq: null,
      });
      break;
    case "doc.unlocate":
      for (const opened of payload.closes as number[]) {
        const located = tables.get("locations", [key, location?.device, location?.path, opened].join("|"));
        if (located !== undefined && located.until_seq === null) located.until_seq = event.receipt.seq;
      }
      break;
    case "doc.version": {
      const versionKey = `${key}|${String(payload.version)}`;
      if (tables.get("versions", versionKey) === undefined) {
        tables.set("versions", versionKey, {
          max_tier: maxTier,
          scope,
          doc_id: doc,
          version: String(payload.version),
          source_hash: String(payload.sourceHash),
          text_hash: String(payload.textHash),
          outline_hash: String(payload.outlineHash),
          extractor: String(payload.extractor),
          bytes: Number(payload.bytes),
          seq: event.receipt.seq,
          at_ms: event.receipt.atMs,
        });
      }
      row.current_version = String(payload.version);
      break;
    }
    case "doc.meta":
      row.meta = JSON.stringify(payload.meta);
      break;
    case "doc.delete":
      row.deleted = 1;
      break;
    case "doc.restore":
      row.deleted = 0;
      break;
  }
  if (["doc.put", "doc.locate", "doc.unlocate"].includes(event.input.kind)) {
    row.source = modelLabel(tables, maxTier, scope, doc, String(row.title));
  }
  tables.set("documents", key, row);
};

/** Streams with reducers and their models. */
const MODELS: Partial<Record<Stream, ModelReducer>> = {
  registry: registryModel,
  library: libraryModel,
};

/** Computes expected rows per view from the events at or below maxTier, applied in log order, which is seq order. */
function expectedState(log: readonly Logged[]): StateDump {
  const tables = new ModelTables();
  for (const maxTier of TIERS) {
    for (const event of log) {
      const model = MODELS[event.input.stream];
      if (model === undefined) continue;
      if (!tierAtMost(event.input.tier, maxTier)) continue;
      const { stream, scope } = event.input;
      if (event.skip !== null) {
        const key = [stream, scope, maxTier, event.skip].join("|");
        const n = Number(tables.get("skipped", key)?.n ?? 0);
        tables.set("skipped", key, { stream, scope, max_tier: maxTier, kind: event.skip, n: n + 1 });
        continue;
      }
      model(tables, event, maxTier);
    }
  }
  const dump: StateDump = {};
  for (const table of MODEL_TABLES) {
    dump[table] = sortRows([...(tables.tables.get(table)?.values() ?? [])], COLUMNS[table] ?? []);
  }
  return dump;
}

// ---------------------------------------------------------------------------
// Random local appends
// ---------------------------------------------------------------------------

/** doc.version payload without requires, which append injects through its requires argument. */
type VersionPayload = {
  version: string;
  sourceHash: string;
  textHash: string;
  outlineHash: string;
  extractor: string;
  bytes: number;
};

/** Generator context: scoped document pools and versions whose blobs are already stored. */
type GenContext = {
  rand: () => number;
  projects: readonly string[];
  docs: readonly { doc: string; scope: string }[];
  versions: readonly VersionPayload[];
  log: readonly Logged[];
  step: number;
};

/** Random operation returning append input and expected skip label; null means append nothing. */
type Generator = (ctx: GenContext) => { input: AppendInput; skip: string | null } | null;

const ALIAS_POOL = {
  git: ["git@a", "git@b"],
  path: ["/src/a", "/src/b"],
} as const;

/** Registry operations include registrations, aliases, unknown kinds, and invalid payloads. */
const REGISTRY_GENERATORS: readonly (readonly [number, Generator])[] = [
  [
    28,
    ({ rand, projects, step }) => ({
      input: putInput(pick(rand, projects), `name-${step}`, pick(rand, TIERS)),
      skip: null,
    }),
  ],
  [
    30,
    ({ rand, projects }) => {
      const type = pick(rand, ["git", "path"] as const);
      const value = pick(rand, ALIAS_POOL[type]);
      const deviceId = type === "path" ? pick(rand, ["mac", "mini"]) : "";
      const input = aliasInput(pick(rand, projects), { type, value, deviceId }, pick(rand, TIERS));
      // About a quarter retract the claim instead; with a small pool, many match a claim and some match none.
      if (rand() < 0.25) input.kind = "project.unalias";
      return { input, skip: null };
    },
  ],
  [
    5,
    ({ rand, projects }) => {
      const kind = pick(rand, ["project.rename", "project.archive"]);
      return { input: emptyRegistryInput(pick(rand, projects), kind, pick(rand, TIERS)), skip: kind };
    },
  ],
  [
    5,
    ({ rand, projects }) => {
      const project = pick(rand, projects);
      const tier = pick(rand, TIERS);
      const other = projects.find((p) => p !== project) ?? project;
      return pick(rand, [
        { input: putInput(project, 7, tier), skip: "project.put!" },
        { input: putInput(project, "wrong subject", tier, other), skip: "project.put!" },
        { input: aliasInput(project, { type: "svn", value: "x", deviceId: "" }, tier), skip: "project.alias!" },
        { input: aliasInput(project, { type: "git", value: "git@a", deviceId: "mac" }, tier), skip: "project.alias!" },
        {
          input: {
            ...aliasInput(project, { type: "path", value: "/src/a", deviceId: "" }, tier),
            kind: "project.unalias",
          },
          skip: "project.unalias!",
        },
      ]);
    },
  ],
];

/** Library event whose tier comes from the document ID. */
function docInput(target: { doc: string; scope: string }, kind: string, payload: Record<string, unknown>): AppendInput {
  return {
    scope: target.scope,
    tier: tierOfId(target.doc),
    stream: "library",
    kind,
    subject: target.doc,
    actor: "human",
    entry: "test",
    payload,
  };
}

/** Locations a generated doc.locate or doc.unlocate names, by scope form: here, on another device, or in a project. */
const LOCATION_POOL = {
  user: [
    { device: HERE, path: "~/a.md", volume: "~" },
    { device: HERE, path: "/Volumes/x/b.md", volume: "/Volumes/x" },
    { device: "other-device", path: "~/a.md", volume: "~" },
  ],
  project: [
    { device: "", path: "a.md" },
    { device: "", path: "docs/b.md" },
  ],
} as const;

/** A doc.locate or doc.unlocate location for target's scope, with volume where the scope requires one. */
function pickLocation(
  rand: () => number,
  target: { scope: string },
): { device: string; path: string; volume?: string } {
  const pool: readonly { device: string; path: string; volume?: string }[] =
    target.scope === "user" ? LOCATION_POOL.user : LOCATION_POOL.project;
  return pick(rand, pool);
}

/**
 * Library operations include put/locate/unlocate/version/meta/delete/restore, unknown doc.propose, and invalid docKind,
 * location and closes; a small version pool exercises duplicates and reversions, and a small location pool repeated
 * locates of one location, closes of rows already closed, and labels moving between the five steps.
 */
const LIBRARY_GENERATORS: readonly (readonly [number, Generator])[] = [
  [
    8,
    ({ rand, docs, step }) => ({
      input: docInput(pick(rand, docs), "doc.put", {
        docKind: pick(rand, ["note", "paper", "web", "skill"]),
        title: `title-${step}`,
      }),
      skip: null,
    }),
  ],
  [
    6,
    ({ rand, docs }) => {
      const target = pick(rand, docs);
      const { volume, ...location } = pickLocation(rand, target);
      return {
        input: docInput(target, "doc.locate", { location, ...(volume === undefined ? {} : { volume }) }),
        skip: null,
      };
    },
  ],
  [
    5,
    ({ rand, docs, log }) => {
      // closes lists some opening events of this location on this document (closed ones included) and sometimes an
      // event that opened nothing.
      const target = pick(rand, docs);
      const { volume: _volume, ...location } = pickLocation(rand, target);
      const opened = log
        .filter((e) => e.input.kind === "doc.locate" && e.skip === null && e.input.subject === target.doc)
        .filter((e) => JSON.stringify(e.input.payload.location) === JSON.stringify(location))
        .map((e) => e.receipt.seq);
      const closes = opened.filter(() => rand() < 0.6);
      if (rand() < 0.2 || closes.length === 0) {
        const other = log.at(-1)?.receipt.seq;
        if (other !== undefined && !closes.includes(other)) closes.push(other);
      }
      if (closes.length === 0) return null;
      return { input: docInput(target, "doc.unlocate", { location, closes }), skip: null };
    },
  ],
  [
    8,
    ({ rand, docs, versions }) => {
      const v = pick(rand, versions);
      const input = { ...docInput(pick(rand, docs), "doc.version", { ...v }) };
      input.requires = [v.sourceHash, v.textHash, v.outlineHash];
      return { input, skip: null };
    },
  ],
  [4, ({ rand, docs, step }) => ({ input: docInput(pick(rand, docs), "doc.meta", { meta: { step } }), skip: null })],
  [4, ({ rand, docs }) => ({ input: docInput(pick(rand, docs), "doc.delete", {}), skip: null })],
  [3, ({ rand, docs }) => ({ input: docInput(pick(rand, docs), "doc.restore", {}), skip: null })],
  [1, ({ rand, docs }) => ({ input: docInput(pick(rand, docs), "doc.propose", {}), skip: "doc.propose" })],
  [
    1,
    ({ rand, docs }) => ({
      input: docInput(pick(rand, docs), "doc.put", { docKind: "book", title: "x" }),
      skip: "doc.put!",
    }),
  ],
  [
    2,
    ({ rand, docs, log }) => {
      const target = pick(rand, docs);
      const user = target.scope === "user";
      const anySeq = log.at(-1)?.receipt.seq ?? 1;
      return pick(rand, [
        {
          // A project location on a device, or a user location without one.
          input: docInput(target, "doc.locate", { location: { device: user ? "" : HERE, path: "a.md" } }),
          skip: "doc.locate!",
        },
        {
          input: docInput(target, "doc.locate", { location: { device: HERE, path: "a.md" }, volume: "~" }),
          skip: "doc.locate!",
        },
        {
          input: docInput(target, "doc.unlocate", { location: pickLocation(rand, target), closes: [] }),
          skip: "doc.unlocate!",
        },
        {
          input: docInput(target, "doc.unlocate", { location: pickLocation(rand, target), closes: [anySeq, anySeq] }),
          skip: "doc.unlocate!",
        },
      ]);
    },
  ],
];

/** Picks a generator by weight. */
function pickWeighted(rand: () => number, generators: readonly (readonly [number, Generator])[]): Generator {
  const total = generators.reduce((sum, [weight]) => sum + weight, 0);
  let roll = rand() * total;
  for (const [weight, generator] of generators) {
    roll -= weight;
    if (roll < 0) return generator;
  }
  const last = generators.at(-1);
  if (last === undefined) throw new Error("no generators");
  return last[1];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("state rebuilt from an empty derived directory equals the incremental state", (t) => {
  // Interleave seeded local appends and reads, comparing every table with the independent model.
  // Deleting derived data and rereading must reproduce incremental state row for row.
  const seed = 0x7e570007;
  t.diagnostic(`seed ${seed}`);
  const rand = mulberry32(seed);
  const home = freshHome(t);
  const outcomes = recordOutcomes(t);
  const projects = [newProjectId(), newProjectId(), newProjectId()];
  const docScopes = ["user", `project:${projects[0]}`];
  const docs = docScopes.flatMap((scope) =>
    TIERS.flatMap((tier) => ["a.md", "b.md"].map((source) => ({ doc: docId(scope, tier, source), scope }))),
  );
  const generators = [...REGISTRY_GENERATORS, ...LIBRARY_GENERATORS];
  const log: Logged[] = [];
  let store: Store = open(t, home);
  // bytes is extracted-text UTF-8 length, not source-file length.
  const versions: VersionPayload[] = ["v1", "v2", "v3"].map((label) => {
    const text = new TextEncoder().encode(`${label} text`);
    const sourceHash = store.blobs.put(new TextEncoder().encode(label));
    const textHash = store.blobs.put(text);
    const outlineHash = store.blobs.put(new TextEncoder().encode(`${label} outline`));
    const extractor = "markdown@1";
    const version = docVersion(sourceHash, textHash, outlineHash, extractor);
    return { version, sourceHash, textHash, outlineHash, extractor, bytes: text.byteLength };
  });
  let reads = 0;
  // Labels seen at any read, to show that the run moved labels through locations here and elsewhere and titles.
  const labels = new Set<unknown>();
  for (let step = 0; step < 400; step++) {
    const roll = rand();
    if (roll < 0.25) {
      resolveAlias(store, { type: "git", value: "git@a", maxTier: pick(rand, TIERS) });
      reads++;
      const dump = dumpState(home);
      for (const row of dump.documents ?? []) labels.add(row.source);
      assert.deepEqual(pickTables(dump, MODEL_TABLES), expectedState(log), `seed ${seed}, step ${step}`);
      continue;
    }
    if (roll < 0.27) {
      store.close();
      store = open(t, home);
      continue;
    }
    const made = pickWeighted(rand, generators)({ rand, projects, docs, versions, log, step });
    if (made === null) continue;
    log.push({ input: made.input, receipt: store.append(made.input), skip: made.skip });
  }
  const lifecycleProject = newProjectId();
  for (const input of [
    putInput(lifecycleProject, "old name"),
    emptyRegistryInput(lifecycleProject, "project.remove", "personal"),
    putInput(lifecycleProject, "new name"),
    emptyRegistryInput(lifecycleProject, "project.restore", "sensitive"),
  ]) {
    log.push({ input, receipt: store.append(input), skip: null });
    catchUp(store);
    assert.deepEqual(pickTables(dumpState(home), MODEL_TABLES), expectedState(log), input.kind);
  }
  catchUp(store);
  const incremental = dumpState(home);
  assert.deepEqual(pickTables(incremental, MODEL_TABLES), expectedState(log), `seed ${seed}, final`);
  store.close();

  // Prove incremental rounds append without view replay.
  const paths = outcomes.map((o) => o.path);
  assert.ok(reads > 50, `only ${reads} reads`);
  assert.ok(
    outcomes.some((o) => o.path === "incremental" && o.viewsReplayed === 0 && o.eventsApplied > 0),
    `no purely incremental round: ${paths.join(",")}`,
  );
  assert.ok((incremental.projects?.length ?? 0) > 0 && (incremental.project_aliases?.length ?? 0) > 0);
  assert.ok((incremental.documents?.length ?? 0) > 0 && (incremental.versions?.length ?? 0) > 0);
  const located = incremental.locations ?? [];
  assert.ok(located.some((r) => r.until_seq === null) && located.some((r) => r.until_seq !== null));
  for (const label of ["a.md", "/Volumes/x/b.md", "docs/b.md"]) assert.ok(labels.has(label), `no label ${label}`);
  assert.ok(
    [...labels].some((label) => String(label).startsWith("title-")),
    "no label from a title",
  );
  assert.ok(incremental.documents?.some((r) => r.deleted === 1) && incremental.documents?.some((r) => r.deleted === 0));
  assert.ok((incremental.skipped?.length ?? 0) > 0, "the script never produced a skipped event");

  removeDerived(home);
  const reopened = open(t, home);
  const before = outcomes.length;
  catchUp(reopened);
  assert.equal(outcomes[before]?.path, "rebuild");
  assert.deepEqual(dumpState(home), incremental);
});

test("the registry and library reducers are the whole roster, and the state reader has no memory methods", (t) => {
  // cursor.reducers names the replay rules and one reducer per projected stream. Trace has no reducer, and the
  // retired memory stream has neither a reducer nor reader methods.
  assert.equal(reducersVersion(REDUCERS), "replay@4 library@5 registry@4");
  const store = open(t, freshHome(t));
  assert.deepEqual(Object.keys(store.state).sort(), ["document", "documents", "projects"]);
});

test("appends after a read are applied incrementally without replaying the cell", (t) => {
  // Pure appends are incremental: apply an open event once per view without replaying any whole view.
  const home = freshHome(t);
  const store = open(t, home);
  const outcomes = recordOutcomes(t);
  const project = newProjectId();
  store.append(putInput(project, "first"));
  catchUp(store);
  assert.equal(outcomes.at(-1)?.path, "rebuild", "the first read has no cursor and rebuilds");
  store.append(putInput(project, "second"));
  catchUp(store);
  assert.deepEqual(
    { path: outcomes.at(-1)?.path, viewsReplayed: outcomes.at(-1)?.viewsReplayed },
    { path: "incremental", viewsReplayed: 0 },
  );
  assert.equal(outcomes.at(-1)?.eventsApplied, 3);
  for (const tier of TIERS) assert.equal(nameIn(home, project, tier), "second");
  catchUp(store);
  assert.equal(outcomes.at(-1)?.path, "fresh", "nothing new: the cursor is current");
});

test("an unknown kind is skipped and counted, not fatal", (t) => {
  // Unknown kinds preserve state and increment the per-cell/view/kind skipped count; forward compatibility must not prevent later events applying.
  const home = freshHome(t);
  const store = open(t, home);
  const project = newProjectId();
  const scope = `project:${project}`;
  store.append(putInput(project, "a"));
  store.append(emptyRegistryInput(project, "project.rename"));
  store.append(emptyRegistryInput(project, "project.rename"));
  store.append(emptyRegistryInput(project, "project.archive", "personal"));
  assert.deepEqual(store.state.projects({ maxTier: "open" }), [{ projectId: project, scope, name: "a" }]);
  const skipped = (maxTier: Tier, kind: string, n: number): Row => ({
    stream: "registry",
    scope,
    max_tier: maxTier,
    kind,
    n,
  });
  assert.deepEqual(dumpState(home).skipped, [
    skipped("open", "project.rename", 2),
    skipped("personal", "project.archive", 1),
    skipped("personal", "project.rename", 2),
    skipped("sensitive", "project.archive", 1),
    skipped("sensitive", "project.rename", 2),
  ]);
  store.append(putInput(project, "b"));
  assert.deepEqual(store.state.projects({ maxTier: "open" }), [{ projectId: project, scope, name: "b" }]);
  assert.equal(dumpState(home).skipped?.length, 5);
});

test("a redact is skipped as an unknown kind and leaves its target in effect", (t) => {
  // No kind is a control kind: replay counts a redact like any unknown kind, and the event it names still applies.
  const home = freshHome(t);
  const store = open(t, home);
  const project = newProjectId();
  const target = store.append(putInput(project, "kept"));
  store.append({
    ...emptyRegistryInput(project, "redact"),
    subject: String(target.seq),
    payload: { target: { seq: target.seq } },
  });
  catchUp(store);
  for (const tier of TIERS) assert.equal(nameIn(home, project, tier), "kept");
  assert.deepEqual(
    dumpState(home).skipped?.map((row) => [row.max_tier, row.kind, row.n]),
    TIERS.map((tier) => [tier, "redact", 1]),
  );
});

test("a cursor written under other reducer rules forces a full rebuild", (t) => {
  // A different cursor.reducers revision clears/rebuilds state.db; edit a derived cursor row to simulate an older version.
  const home = freshHome(t);
  let store = open(t, home);
  const outcomes = recordOutcomes(t);
  const project = newProjectId();
  store.append(putInput(project, "a"));
  catchUp(store);
  const expected = dumpState(home);
  store.close();
  const state = new DatabaseSync(join(home, "derived", "state.db"));
  state.exec("UPDATE cursor SET reducers = 'replay@4 library@4 registry@4'; DELETE FROM projects;");
  state.close();
  store = open(t, home);
  catchUp(store);
  assert.equal(outcomes.at(-1)?.path, "rebuild");
  assert.deepEqual(dumpState(home), expected);
});

test("a projector holding an older snapshot never moves state back", (t) => {
  // After projector A snapshots seq 2, B appends a third event and projects/commits cursor seq 3.
  // A then acquires the state write lock, observes the newer cursor, stays fresh, and queries B's state.
  // Without revalidation A would move state back to its older snapshot.
  const home = freshHome(t);
  const a = open(t, home);
  const b = open(t, home);
  const outcomes = recordOutcomes(t);
  const project = newProjectId();
  const scope = `project:${project}`;
  a.append(putInput(project, "first"));
  catchUp(a);
  a.append(putInput(project, "second")); // Not yet projected.

  let snapshot: { seq: number; journalId: string } | undefined;
  let stateAfterB: StateDump | undefined;
  const previous = observersFor(t).projection.afterSnapshot;
  t.after(() => {
    observersFor(t).projection.afterSnapshot = previous;
  });
  observersFor(t).projection.afterSnapshot = (seen) => {
    if (snapshot !== undefined) return; // B also passes this hook; act only during A's first round.
    snapshot = seen;
    b.append(putInput(project, "third"));
    assert.deepEqual(b.state.projects({ maxTier: "open" }), [{ projectId: project, scope, name: "third" }]);
    stateAfterB = dumpState(home);
  };
  const seenByA = a.state.projects({ maxTier: "open" });

  assert.deepEqual(snapshot, { seq: 2, journalId: cursorOf(home)?.journal_id });
  assert.deepEqual(seenByA, [{ projectId: project, scope, name: "third" }]);
  assert.deepEqual(
    outcomes.slice(-2).map((o) => o.path),
    ["incremental", "fresh"],
    "B catches up incrementally; A finds the cursor ahead of its snapshot and changes nothing",
  );
  assert.deepEqual(dumpState(home), stateAfterB, "A wrote nothing");
  assert.equal(cursorOf(home)?.seq, 3);
});

test("projecting after an append in the same transaction is refused", (t) => {
  // Within a write transaction projection is allowed before the first append and catches up to visible journal rows; afterward InternalError prevents cursoring uncommitted rows that may roll back.
  const home = freshHome(t);
  const store = open(t, home);
  const project = newProjectId();
  store.append(putInput(project, "first"));
  catchUp(store);
  store.append(putInput(project, "second")); // Committed but not yet projected.
  const handle = asHandle(store);
  const nameQuery = (db: DatabaseSync) =>
    db.prepare("SELECT name FROM projects WHERE max_tier = 'open' AND scope = ?").get(`project:${project}`)?.name;

  let seenBeforeAppend: unknown;
  assert.throws(
    () =>
      handle.run((ctx) =>
        withStoreWriteTx(ctx, (tx) => {
          seenBeforeAppend = readStateInWriteTx(tx, ctx, nameQuery);
          appendInTx(tx, putInput(project, "inside"));
          return readStateInWriteTx(tx, ctx, nameQuery);
        }),
      ),
    InternalError,
  );
  assert.equal(seenBeforeAppend, "second", "before the first append the projector runs inside the write transaction");
  const cursor = cursorOf(home);
  assert.equal(cursor?.seq, 2, "the refused call did not touch the cursor");
  // The whole write transaction rolled back: inside is absent from the journal and the name remains second.
  catchUp(store);
  assert.equal(nameIn(home, project, "open"), "second");
  assert.equal(Number(openJournal(t, home).prepare("SELECT count(*) AS n FROM events").get()?.n), 2);
});

test("an expired write transaction cannot append or project during a later transaction", (t) => {
  const store = open(t, freshHome(t));
  const input = putInput(newProjectId(), "uncommitted");
  asHandle(store).run((ctx) => {
    const expired = withStoreWriteTx(ctx, (tx) => tx);
    withStoreWriteTx(ctx, (tx) => {
      appendInTx(tx, input);
      assert.throws(() => readStateInWriteTx(expired, ctx, () => 0), InternalError);
      assert.throws(() => appendInTx(expired, input), InternalError);
    });
  });
});

for (const point of ["project.written", "project.committed"] as const) {
  for (const variant of ["incremental", "rebuild"] as const) {
    const round = variant === "incremental" ? "an incremental" : "a rebuild";
    test(`a projector killed at ${point} during ${round} round reads back the uninterrupted state`, async (t) => {
      // Crash at project.written before state commit or project.committed before ending the journal read transaction.
      // The child exits 137; the former leaves the cursor unchanged, the latter commits the snapshot cursor.
      // A subsequent parent read must equal a clean rebuild row for row, regardless of crash location.
      const home = freshHome(t);
      let store = open(t, home);
      const [p1, p2] = [newProjectId(), newProjectId()];
      store.append(putInput(p1, "a"));
      store.append(aliasInput(p1, { type: "git", value: "git@x", deviceId: "" }));
      catchUp(store);
      store.append(putInput(p2, "b", "personal"));
      store.append(putInput(p1, "c"));
      store.append(aliasInput(p2, { type: "path", value: "/src", deviceId: "mac" }, "sensitive"));
      store.close();
      // A cursor that names another journal makes the next round a rebuild.
      if (variant === "rebuild") setCursorJournalId(home, "another-journal");
      const before = cursorOf(home);
      const journal = openJournal(t, home);
      const snapshot = Number(journal.prepare("SELECT max(seq) AS m FROM events").get()?.m);
      journal.close();

      const child = startChild(t, "state-reader.ts", [home], { env: { ...process.env, [CRASH_ENV]: point } });
      const exit = await child.exited;
      assert.equal(exit.code, CRASH_EXIT_CODE, `the child did not die at ${point}: ${child.lines} ${child.stderr()}`);
      const after = cursorOf(home);
      if (point === "project.written") {
        assert.deepEqual(after, before, "the state.db transaction never committed");
      } else {
        assert.equal(after?.seq, snapshot);
      }

      const outcomes = recordOutcomes(t);
      store = open(t, home);
      catchUp(store);
      assert.equal(outcomes.at(-1)?.path, point === "project.written" ? variant : "fresh");
      const resumed = dumpState(home);
      store.close();
      removeDerived(home);
      store = open(t, home);
      catchUp(store);
      assert.deepEqual(resumed, dumpState(home));
      assert.equal(nameIn(home, p1, "open"), "c");
    });
  }
}

test("a read state call on a closed handle reports Closed", (t) => {
  // StoreHandle.run checks state calls before database access; closed handles report Closed.
  const home = freshHome(t);
  const store = open(t, home);
  store.close();
  assert.throws(
    () => store.state.projects({ maxTier: "open" }),
    (error: unknown) => (error as { code?: string }).code === "Closed",
  );
});
