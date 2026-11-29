// Exercise the crash matrix for retained writes. Committed events and blob references must survive, and the store must reopen and accept new writes.
// Every child has a deadline. Removed maintenance operations are not part of the matrix.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import type { AppendInput } from "../../packages/core/src/append.ts";
import { CRASH_EXIT_CODE, CRASH_POINTS, type CrashPointName } from "../../packages/core/src/crashpoints.ts";
import { newProjectId, type Tier } from "../../packages/core/src/ids.ts";
import type { IngestFileInput } from "../../packages/core/src/ingest-file.ts";
import { requiredBlobs } from "../../packages/core/src/json.ts";
import { rebuildDerived } from "../../packages/core/src/recovery.ts";
import { initStore } from "../../packages/core/src/store.ts";
import { blobBytes } from "../fixtures/blob-bytes.ts";
import expectedCrashPoints from "../fixtures/crash-points.json" with { type: "json" };
import { copyStore, namedStore, openFast } from "./batch-helpers.ts";
import {
  assertEventsKept,
  assertJournalVerifies,
  assertOpensReadsAppends,
  assertRequiredBlobsPresent,
  type Committed,
  crashPointUses,
  fileSha256,
  journalEvents,
  killLiveChildren,
  liveChildren,
  runFixture,
  sourceFiles,
  withJournal,
} from "./crash-helpers.ts";
import {
  ageRequestFiles,
  buildingDirs,
  homeListing,
  readAllViews,
  registryEvent,
  storeBlobFile,
  withStore,
} from "./evidence-helpers.ts";
import { dumpState, type StateDump } from "./state-helpers.ts";
import { throwsStoreError } from "./store-helpers.ts";

/** Repository root. */
const REPO = join(import.meta.dirname, "..", "..");

/**
 * Limit concurrent crash runs to four. Full filesystem sync dominates child runtime, and more concurrency competes with unrelated tests without speeding these up.
 */
const CONCURRENCY = 4;

// Store fixtures

/** Append a user registry event, optionally with requires. The unknown kind is skipped and counted by projection. */
function userEvent(
  tier: Tier,
  kind: string,
  subject: string,
  payload: Record<string, unknown>,
  requires?: readonly string[],
): AppendInput {
  const input: AppendInput = {
    scope: "user",
    tier,
    stream: "registry",
    kind,
    subject,
    actor: "human",
    entry: "test",
    payload,
  };
  if (requires !== undefined) input.requires = requires;
  return input;
}

/**
 * Shared store fixture from buildBase, with all pre-crash journal events and projected state rows.
 */
type Base = {
  home: string;
  events: Committed[];
  state: StateDump;
};

/**
 * Create root/base: store three blobs and append project, alias, and blob events across the test scopes and tiers,
 * read state, then append a project update and a b3 reference without projecting again, which leaves projection
 * pending. Closing every handle checkpoints the WAL.
 */
function buildBase(root: string): Base {
  const enc = (text: string) => new TextEncoder().encode(text);
  const base = namedStore(root, "base", "device-a");
  const project = `project:${newProjectId()}`;
  const s = openFast(base.home);
  try {
    const [b1, b2, b3] = ["one", "two", "three"].map((name) => s.blobs.put(enc(`base blob ${name}`))) as [
      string,
      string,
      string,
    ];
    s.append(registryEvent(project, "open", "project.put", { name: "one" }));
    s.append(
      registryEvent(project, "open", "project.alias", {
        alias: { type: "git", value: "git@host:crash", deviceId: "" },
      }),
    );
    s.append(userEvent("open", "test.blob", "blob-1", { n: 1 }, [b1, b2]));
    s.append(registryEvent(project, "personal", "project.put", { name: "one, personal" }));
    s.state.projects({ maxTier: "open" });
    s.append(registryEvent(project, "open", "project.put", { name: "two" }));
    s.append(userEvent("open", "test.blob", "blob-2", { n: 2 }, [b3]));
  } finally {
    s.close();
  }
  return {
    home: base.home,
    events: journalEvents(base.home),
    state: dumpState(base.home),
  };
}

/** Store fixtures and expected results from uninterrupted runs. */
type Fixtures = {
  root: string;
  base: Base;
  /** All state.db rows after an uninterrupted projection read. */
  projected: StateDump;
  /** State rows and store paths after an uninterrupted rebuildDerived followed by a read. */
  rebuilt: { state: StateDump; files: Record<string, string[]> };
  /** ingestFile input, uninterrupted event kinds, and the two blobs required by doc.version. */
  file: { input: IngestFileInput; kinds: (string | null)[]; blobs: string[] };
  /** Hash of the blob used in the blobs.put scenario. */
  blobHash: string;
};

/** Generate scenario bytes deterministically from seed, index, and length so the test and child write identical content. */
const BLOB_SEED = "crash-test";
const BLOB_SIZE = 4096;

async function buildFixtures(root: string): Promise<Fixtures> {
  const base = buildBase(root);

  const projectedHome = join(root, "reference-project");
  copyStore(base.home, projectedHome);
  readAllViews(projectedHome);
  const projected = dumpState(projectedHome);
  assert.notDeepEqual(projected, base.state, "the projector has events to catch up on");

  const rebuiltHome = join(root, "reference-rebuild");
  copyStore(base.home, rebuiltHome);
  rebuildDerived({ home: rebuiltHome });
  readAllViews(rebuiltHome);
  const rebuilt = { state: dumpState(rebuiltHome), files: homeListing(rebuiltHome) };

  const note = join(root, "note.md");
  // CRLF input normalizes to LF, so the source hash differs from both stored blobs.
  writeFileSync(
    note,
    "# Crash test\r\n\r\nA note the ingest scenario stores.\r\n\r\n## Second section\r\n\r\nMore text.\r\n",
  );
  // root stands in for the home directory, so the note is located at ~/note.md in every run.
  const input: IngestFileInput = { scope: "user", tier: "open", path: note };
  const fileHome = join(root, "reference-file");
  copyStore(base.home, fileHome);
  withStore(fileHome, (store) => store.ingestFile(input, { homeDir: root }));
  const added = journalEvents(fileHome).slice(base.events.length);
  const version = withJournal(fileHome, (db) =>
    String(db.prepare("SELECT payload FROM events WHERE kind = 'doc.version'").get()?.payload),
  );
  const blobs = requiredBlobs(version);
  assert.equal(blobs.length, 2, "doc.version requires the extracted text and the outline");

  return {
    root,
    base,
    projected,
    rebuilt,
    file: { input, kinds: added.map((event) => event.kind), blobs },
    blobHash: createHash("sha256")
      .update(blobBytes(BLOB_SEED, 0, BLOB_SIZE))
      .digest("hex"),
  };
}

// Crash scenarios

/** One run at one crash point. dir is the run's scratch directory; landed means the durable effect already occurred. */
type Run = { point: CrashPointName; dir: string; landed: boolean; label: string };

/**
 * Scenario for one operation. prepare produces the paths and other values used by the run and any recovery steps.
 * Only prepare, child, home, and kept are required.
 */
type Scenario<P> = {
  /** Operation label from the crash matrix, without backticks. */
  op: string;
  /** Prefix selecting the scenario's crash points. */
  prefix: string;
  /** Additional points with other prefixes that this scenario also exercises. */
  also?: readonly CrashPointName[];
  /** Points reached after the operation's durable effect, such as a commit or rename, has landed. */
  landedAt: readonly CrashPointName[];
  /** Whether the journal includes blob references. The new initStore journal does not; scenarios copied from the template do. */
  blobRefs?: boolean;
  prepare(run: Run, fx: Fixtures): P;
  child(p: P, fx: Fixtures): readonly [string, readonly string[]];
  afterCrash?(p: P, run: Run, fx: Fixtures): void;
  resume?(p: P, run: Run, fx: Fixtures): Promise<void>;
  compare?(p: P, run: Run, fx: Fixtures): void;
  /** Store directory used to check invariants. */
  home(p: P): string;
  /** Verify pre-crash commits and identify events added by the operation. */
  kept(p: P, run: Run, fx: Fixtures): void;
};

/** A scenario with its preparation type erased; execute runs the whole sequence. */
type AnyScenario = {
  op: string;
  prefix: string;
  also: readonly CrashPointName[];
  landedAt: readonly CrashPointName[];
  execute(run: Run, fx: Fixtures): Promise<void>;
};

/** Wrap a scenario so execute prepares it, runs the child, checks the crash, resumes and compares the result, then verifies common invariants. */
function scenario<P>(s: Scenario<P>): AnyScenario {
  return {
    op: s.op,
    prefix: s.prefix,
    also: s.also ?? [],
    landedAt: s.landedAt,
    async execute(run, fx) {
      mkdirSync(run.dir, { recursive: true });
      const p = s.prepare(run, fx);
      const [script, args] = s.child(p, fx);
      const child = await runFixture(script, args, run.point);
      assert.equal(
        child.code,
        CRASH_EXIT_CODE,
        `${run.label}: the child did not die at its crash point (code ${child.code}, signal ${child.signal})\n` +
          `stdout: ${child.stdout}\nstderr: ${child.stderr}`,
      );
      s.afterCrash?.(p, run, fx);
      await s.resume?.(p, run, fx);
      s.compare?.(p, run, fx);
      const home = s.home(p);
      s.kept(p, run, fx);
      assertJournalVerifies(run.label, home);
      const refs = assertRequiredBlobsPresent(run.label, home);
      if (s.blobRefs !== false)
        assert.ok(refs > 0, `${run.label}: some event requires a blob, so the check is not empty`);
      assertOpensReadsAppends(run.label, home);
    },
  };
}

/** Copy the standard template to run.dir/home and return that path. */
function copyBase(run: Run, fx: Fixtures): string {
  const home = join(run.dir, "home");
  copyStore(fx.base.home, home);
  return home;
}

/**
 * Assert all template events remain unchanged. Events with new local sequences must have the kinds in added, in order.
 */
function keptFromBase(run: Run, home: string, fx: Fixtures, added: readonly (string | null)[]): Committed[] {
  const now = assertEventsKept(run.label, home, fx.base.events);
  const known = new Set(fx.base.events.map((event) => event.seq));
  const extra = now.filter((event) => !known.has(event.seq));
  assert.deepEqual(
    extra.map((event) => event.kind),
    added,
    `${run.label}: events the crashed operation left in the journal`,
  );
  return extra;
}

/** Before publication, expect a partial sibling directory. After publication, expect a complete store with no BUILDING marker or temporary sibling. */
function assertBuiltBesideOrAbsent(run: Run, parent: string, home: string): void {
  if (run.landed) {
    assert.ok(existsSync(home), `${run.label}: home is in place`);
    assert.equal(existsSync(join(home, "BUILDING")), false, `${run.label}: no BUILDING in home`);
    assert.deepEqual(buildingDirs(parent), [], `${run.label}: no building directory is left`);
  } else {
    assert.equal(existsSync(home), false, `${run.label}: home does not exist`);
    assert.equal(buildingDirs(parent).length, 1, `${run.label}: one building directory is left`);
  }
}

const init = scenario<{ parent: string; home: string }>({
  op: "initStore",
  prefix: "init.",
  landedAt: ["init.renamed"],
  blobRefs: false,
  prepare: (run) => ({ parent: run.dir, home: join(run.dir, "home") }),
  child: (p) => ["init-store.ts", [p.home]],
  afterCrash: (p, run) => assertBuiltBesideOrAbsent(run, p.parent, p.home),
  async resume(p, run) {
    if (existsSync(p.home)) {
      throwsStoreError(() => initStore({ home: p.home, deviceId: "again" }), "AlreadyInitialized");
      return;
    }
    const again = await runFixture("init-store.ts", [p.home], null);
    assert.equal(again.code, 0, `${run.label}: initStore again: ${again.stdout} ${again.stderr}`);
    assert.equal(again.stdout, "done\n");
  },
  home: (p) => p.home,
  // A new store has no prior events. Verify its meta rows, including the original device ID instead of the retry's "again" ID.
  kept(p, run) {
    withJournal(p.home, (db) => {
      assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'device_id'").get()?.value, "crash-test", run.label);
      assert.deepEqual(
        db
          .prepare("SELECT key FROM meta ORDER BY key")
          .all()
          .map((row) => row.key),
        ["created_ms", "device_id", "journal_id"],
        run.label,
      );
    });
    assert.deepEqual(journalEvents(p.home), [], run.label);
  },
});

const blob = scenario<{ home: string }>({
  op: "blobs.put",
  prefix: "blob.",
  landedAt: ["blob.renamed", "blob.dir-synced"],
  prepare: (run, fx) => ({ home: copyBase(run, fx) }),
  child: (p) => ["blob-put.ts", [p.home, BLOB_SEED, "1", String(BLOB_SIZE)]],
  afterCrash(p, run, fx) {
    // A crash before rename leaves only a harmless temp file; after rename, the destination contains the complete blob.
    const path = storeBlobFile(p.home, fx.blobHash);
    assert.equal(existsSync(path), run.landed, `${run.label}: the blob file is in place`);
    if (run.landed) assert.equal(fileSha256(path), fx.blobHash, `${run.label}: the blob file is whole`);
  },
  // A fresh put succeeds after a crash at any point.
  async resume(p, run, fx) {
    withStore(p.home, (store) => {
      assert.equal(store.blobs.put(blobBytes(BLOB_SEED, 0, BLOB_SIZE)), fx.blobHash, run.label);
    });
    assert.equal(fileSha256(storeBlobFile(p.home, fx.blobHash)), fx.blobHash, run.label);
  },
  home: (p) => p.home,
  kept: (p, run, fx) => keptFromBase(run, p.home, fx, []),
});

const append = scenario<{ home: string }>({
  op: "append",
  prefix: "append.",
  landedAt: ["append.committed"],
  prepare: (run, fx) => ({ home: copyBase(run, fx) }),
  child: (p) => [
    "appender.ts",
    [p.home, JSON.stringify({ tag: "crash", count: 1, scope: "user", tier: "open", stream: "registry" })],
  ],
  kept(p, run, fx) {
    const extra = keptFromBase(run, p.home, fx, run.landed ? ["test.append"] : []);
    if (run.landed) assert.equal(extra[0]?.subject, "crash-0", run.label);
  },
  home: (p) => p.home,
});

const file = scenario<{ home: string }>({
  op: "ingestFile",
  prefix: "file.",
  landedAt: ["file.committed"],
  prepare: (run, fx) => ({ home: copyBase(run, fx) }),
  child: (p, fx) => ["ingest-op.ts", [p.home, JSON.stringify(fx.file.input), JSON.stringify({ homeDir: fx.root })]],
  // Referenced blobs reach disk before journal events. Both files are already complete at these points, but events appear only after commit.
  afterCrash(p, run, fx) {
    for (const hash of fx.file.blobs) {
      assert.equal(fileSha256(storeBlobFile(p.home, hash)), hash, `${run.label}: blob ${hash} was stored first`);
    }
  },
  home: (p) => p.home,
  kept: (p, run, fx) => keptFromBase(run, p.home, fx, run.landed ? fx.file.kinds : []),
});

const project = scenario<{ home: string }>({
  op: "投影器",
  prefix: "project.",
  landedAt: ["project.committed"],
  prepare: (run, fx) => ({ home: copyBase(run, fx) }),
  child: (p) => ["state-reader.ts", [p.home]],
  // At project.written, state.db still matches the template. At project.committed, it matches the completed read.
  afterCrash(p, run, fx) {
    assert.deepEqual(
      dumpState(p.home),
      run.landed ? fx.projected : fx.base.state,
      `${run.label}: state.db after the kill`,
    );
  },
  // After any projection crash, the next read must return the same state as an uninterrupted run.
  compare(p, run, fx) {
    readAllViews(p.home);
    assert.deepEqual(dumpState(p.home), fx.projected, `${run.label}: the next read`);
  },
  home: (p) => p.home,
  kept: (p, run, fx) => keptFromBase(run, p.home, fx, []),
});

const derived = scenario<{ home: string }>({
  op: "removeDerived",
  prefix: "derived.",
  // Both crash points occur after moving derived/ aside.
  landedAt: ["derived.renamed", "derived.recreated"],
  prepare: (run, fx) => ({ home: copyBase(run, fx) }),
  child: (p) => ["maintenance-op.ts", [p.home, "rebuild", "{}"]],
  // rebuildDerived writes no phase marker: no recovery/ appears. It leaves the displaced derived.removing-* directory;
  // derived/ only reappears once recreated.
  afterCrash(p, run) {
    assert.equal(existsSync(join(p.home, "recovery")), false, run.label);
    const top = readdirSync(p.home);
    assert.ok(
      top.some((name) => name.startsWith("derived.removing-")),
      `${run.label}: the old derived/ was moved aside`,
    );
    assert.equal(top.includes("derived"), run.point === "derived.recreated", `${run.label}: derived/`);
    ageRequestFiles(p.home);
  },
  // Reopen to remove the displaced directory and recreate derived/. The next read rebuilds state.
  compare(p, run, fx) {
    readAllViews(p.home);
    assert.deepEqual(dumpState(p.home), fx.rebuilt.state, `${run.label}: state after the next read`);
    assert.deepEqual(homeListing(p.home), fx.rebuilt.files, `${run.label}: files under home`);
  },
  home: (p) => p.home,
  kept: (p, run, fx) => keptFromBase(run, p.home, fx, []),
});

/** All scenarios in crash matrix operation order. */
const SCENARIOS: readonly AnyScenario[] = [init, blob, append, file, project, derived];

// Crash matrix tests

test("a kill at any crash point loses no committed event and leaves no dangling blob reference", {
  concurrency: CONCURRENCY,
}, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agent-whisker-crash-"));
  // Kill and reap children before deleting the directories. Otherwise active writes can prevent cleanup or fail elsewhere.
  t.after(async () => {
    await killLiveChildren();
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("layer 1: every crash point is called at exactly one place in the source", () => {
    // First test the scanner. Ignore comments, strings, regexes, and literal template text, but count calls with literal arguments inside interpolations.
    // Classify dynamic arguments and references as other, and imports and definitions separately.
    // Build the interpolation opener from pieces so Biome does not mistake the synthetic source for an accidental string literal.
    const open = String.fromCharCode(36, 123);
    const sample = [
      'import { crashPoint } from "./crashpoints.ts";',
      '// crashPoint("in.a-comment")',
      '/* crashPoint("in.a-block") */ const a = 1 / 2; // crashPoint("x")',
      'const s = "crashPoint(\\"in.a-string\\")" + \'crashPoint("y")\';',
      'const r = /crashPoint\\("in.a-regex"\\)/u.test(s);',
      `const tpl = \`crashPoint("in.a-template") ${open}crashPoint("in.template-code")} ${open}\`${open}"}"}\`}\`;`,
      '  crashPoint("real.call"); // crashPoint("after.a-call")',
      "crashPoint(name);",
      "const alias = crashPoint;",
      "export function crashPoint(name: string): void {}",
      "crashPoint(`in.backticks`);",
    ].join("\n");
    assert.deepEqual(
      crashPointUses("sample.ts", sample).map((use) => [use.kind, use.line, use.kind === "call" ? use.name : ""]),
      [
        ["import", 1, ""],
        ["call", 6, "in.template-code"],
        ["call", 7, "real.call"],
        ["other", 8, ""],
        ["other", 9, ""],
        ["definition", 10, ""],
        ["other", 11, ""],
      ],
    );

    const uses = sourceFiles(join(REPO, "packages", "core", "src")).flatMap((path) =>
      crashPointUses(relative(REPO, path), readFileSync(path, "utf8")),
    );
    assert.deepEqual(
      uses.filter((use) => use.kind === "other"),
      [],
      "crashPoint used without a literal name: the source does not say which point it is",
    );
    assert.deepEqual(
      uses.filter((use) => use.kind === "definition").map((use) => use.file),
      [join("packages", "core", "src", "crashpoints.ts")],
    );
    const calls = new Map<string, string[]>();
    for (const use of uses) {
      if (use.kind === "call") calls.set(use.name, [...(calls.get(use.name) ?? []), `${use.file}:${use.line}`]);
    }
    const known = new Set<string>(CRASH_POINTS);
    const problems = [
      ...CRASH_POINTS.filter((name) => calls.get(name)?.length !== 1).map(
        (name) => `${name} is called at ${JSON.stringify(calls.get(name) ?? [])}`,
      ),
      ...[...calls.keys()].filter((name) => !known.has(name)).map((name) => `${name} is not in CRASH_POINTS`),
    ];
    assert.deepEqual(problems, []);
    assert.equal([...calls.values()].flat().length, CRASH_POINTS.length);

    // The registry must match the crash matrix's names and order.
    assert.deepEqual(
      expectedCrashPoints.map((row) => row.name),
      [...CRASH_POINTS],
    );
  });

  // Assign each name to exactly one scenario, with the names for an operation matching its crash matrix rows.
  const owners = new Map<string, AnyScenario[]>(
    CRASH_POINTS.map((name) => [name, SCENARIOS.filter((s) => name.startsWith(s.prefix))]),
  );
  await t.test("layer 2: every crash point belongs to exactly one scenario, grouped as in the crash matrix", () => {
    for (const [name, list] of owners) {
      assert.equal(list.length, 1, `${name} has ${list.length} scenarios: ${JSON.stringify(list.map((s) => s.op))}`);
    }
    assert.deepEqual(
      SCENARIOS.map((s) => s.op),
      [...new Set(expectedCrashPoints.map((row) => row.op))],
      "one scenario per operation of the spec's table",
    );
    for (const s of SCENARIOS) {
      assert.deepEqual(
        CRASH_POINTS.filter((name) => name.startsWith(s.prefix)),
        expectedCrashPoints.filter((row) => row.op === s.op).map((row) => row.name),
        s.op,
      );
    }
  });

  const fx = await buildFixtures(root);
  const runs: { s: AnyScenario; run: Run }[] = [];
  for (const name of CRASH_POINTS) {
    const list = owners.get(name) ?? [];
    if (list.length !== 1) continue; // The preceding subtest already reports a missing or duplicate scenario.
    runs.push(runOf(list[0] as AnyScenario, name, fx));
  }
  for (const s of SCENARIOS) for (const name of s.also) runs.push(runOf(s, name, fx));
  assert.equal(runs.length, CRASH_POINTS.length + SCENARIOS.reduce((n, s) => n + s.also.length, 0));

  await Promise.all(runs.map(({ s, run }) => t.test(run.label, () => s.execute(run, fx))));
  assert.equal(liveChildren(), 0, "every child has exited");
});

/** Parameters for one run, stored under fx.root/runs/<scenario>/<name>. */
function runOf(s: AnyScenario, point: CrashPointName, fx: Fixtures): { s: AnyScenario; run: Run } {
  return {
    s,
    run: {
      point,
      dir: join(fx.root, "runs", s.op.replace(/[^A-Za-z0-9.-]/g, "_"), point),
      landed: s.landedAt.includes(point),
      label: `${point} in ${s.op}`,
    },
  };
}
