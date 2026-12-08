// Tests for `agent-whisker status`: the eight fields, field order, exit codes and read-only behaviour. Text and JSON
// output for the same state must agree and must represent missing or unreadable state correctly. Uses synthetic
// state and asserts JSON and text output separately.
//
// The four samples in tests/fixtures/status/*.json are the same bytes the Herdr app mod tests use: here the real
// `status --json` line is compared byte-for-byte with each sample after substituting only the two values that vary
// by machine or randomness (the data directory path and the project id), so the fields, their order and which ones
// are null all match. The samples are never edited.
//
// Never touches the real environment: the fakeHost home is under the system temp directory, env is empty (no
// AGENT_WHISKER_HOME), the private key lives in an in-memory fake KeyStore, and no process is spawned. "Service
// running" is simulated by the test holding the exclusive lock on `<home>/run/service.lock` (as in doctor.test.ts)
// and the test writes the service state file; "maintenance in progress" is simulated by placing a new request file
// under maintenance/, because openStore reports MaintenanceInProgress as soon as it sees a valid request. Every
// test asserts at the end that status ran no external command.
import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { writePreV1Store } from "../core/store-helpers.ts";
import type { FakeHost } from "../helpers/fake-host.ts";
import {
  assertExit,
  cli,
  dirAt,
  fileAt,
  hostTracker,
  jsonOf,
  makeRepo,
  memoryKeyStore,
  snapshotTree,
  tempRoot,
} from "./cli-helpers.ts";

/** Directory holding the four samples. */
const FIXTURES = join(import.meta.dirname, "..", "fixtures", "status");

/** The eight `--json` fields, in the order fixed by the specification. */
const FIELDS = ["schema", "home", "initialised", "device", "project", "index", "service", "error"];

/** The service's previous-round time (Unix milliseconds) in the full and unopenable samples. */
const LAST_RUN_MS = 1794000000000;

/** Private-key storage for the tests: init, ingest and project all go through it (these tests never touch the keychain). */
const keyStore = memoryKeyStore();

/**
 * The line a sample should produce: reads the sample file, substitutes this run's real home (and project.id when given)
 * and serialises it again. Substitution keeps key positions, so the comparison still checks the sample's field order.
 * Also asserts that the sample is itself in JSON.stringify form (one line, no whitespace), which is what makes a
 * byte-for-byte comparison after substitution meaningful.
 */
function expectedLine(name: string, home: string, projectId?: string): string {
  const text = readFileSync(join(FIXTURES, `${name}.json`), "utf8");
  const value = JSON.parse(text) as Record<string, unknown> & { project: { id: string } | null };
  assert.equal(`${JSON.stringify(value)}\n`, text, `${name}.json is one line of JSON.stringify output`);
  assert.deepEqual(Object.keys(value), FIELDS, `${name}.json has the eight fields in order`);
  value.home = home;
  if (projectId !== undefined && value.project !== null) value.project.id = projectId;
  return JSON.stringify(value);
}

/** Runs `status --json` (plus args), asserts exit code 0, empty stderr and a single output line, and returns that line and its parsed value. */
async function statusJson(host: FakeHost, args: readonly string[] = []): Promise<{ line: string; value: StatusValue }> {
  const result = await cli(host, ["status", "--json", ...args], { keyStore });
  assertExit(result, 0, `status --json ${args.join(" ")}`);
  assert.equal(result.stderr, "");
  const value = jsonOf(result) as StatusValue;
  assert.deepEqual(Object.keys(value), FIELDS.slice(1));
  return { line: result.stdout.trimEnd(), value };
}

/** Value of status --json (only the shape the tests use). */
type StatusValue = {
  initialised: boolean;
  device: string | null;
  project: { id: string; name: string } | null;
  index: { documents: number; failed: number; finished: boolean } | null;
  service: { running: boolean; lastRunMs: number | null; lastError: string | null };
  error: string | null;
};

/** Runs status without --json, asserts exit code 0 and returns the lines. */
async function statusText(host: FakeHost, args: readonly string[] = []): Promise<string[]> {
  const result = await cli(host, ["status", ...args], { keyStore });
  assertExit(result, 0, `status ${args.join(" ")}`);
  assert.equal(result.stderr, "");
  assert.ok(result.stdout.endsWith("\n"));
  return result.stdout.slice(0, -1).split("\n");
}

/** A home directory: root/home; the data directory is root/home/.agent-whisker (not created yet). */
function homeOf(t: TestContext) {
  const root = tempRoot(t);
  const hosts = hostTracker(root);
  const homeDir = dirAt(root, "home");
  return { root, hosts, homeDir, home: join(homeDir, ".agent-whisker"), host: hosts.host({ homeDir }) };
}

/** `init --device-id <id>`. */
async function init(host: FakeHost, deviceId = "demo-laptop"): Promise<void> {
  assertExit(await cli(host, ["init", "--device-id", deviceId], { keyStore }), 0, "init");
}

/**
 * Holds the exclusive lock on `<home>/run/service.lock` like a running service and releases it when the test ends.
 * serviceStatus tries this lock and reports "running" when it cannot get it. run/ is created here (the service
 * creates it too), not by status.
 */
function holdServiceLock(t: TestContext, home: string): void {
  mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
  const lock = join(home, "run", "service.lock");
  closeSync(openSync(lock, "a", 0o600));
  const db = new DatabaseSync(lock, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  t.after(() => db.close());
}

/** Writes the service state file `<home>/run/service.json` (shaped like packages/service's ServiceState). */
function writeServiceState(home: string, lastError: { code: string; message: string; atMs: number } | null): void {
  fileAt(
    join(home, "run", "service.json"),
    `${JSON.stringify({ pid: 4242, startedMs: LAST_RUN_MS - 60_000, lastRunMs: LAST_RUN_MS, lastResult: null, lastError })}\n`,
  );
}

/** Places a new request file under maintenance/: openStore then reports MaintenanceInProgress until it is removed. Returns its path. */
function requestMaintenance(home: string): string {
  return fileAt(
    join(home, "maintenance", `${"ab".repeat(16)}.req`),
    JSON.stringify({ pid: 4242, createdMs: Date.now() }),
  );
}

/** Snapshot of the data directory excluding derived/ (status, like other read commands, catches the derived databases up). */
function withoutDerived(home: string): Map<string, string> {
  return new Map([...snapshotTree(home)].filter(([key]) => key !== "derived" && !key.startsWith("derived/")));
}

/** One line of text output: the name padded to 13 characters, then the value (the specified non-JSON form). */
const row = (label: string, value: string) => `${label.padEnd(13)}${value}`;

// Guards the specified `--json` output table and the non-JSON form: the real output in four situations matches the
// four samples byte-for-byte (after substituting the data directory and project id):
// - not initialized (directory absent): initialised is false; device, project, index and error are null; service is
//   not running with two nulls;
// - initialized with no project, no index database and a service that has never run: project and index are null,
//   the service has two nulls;
// - everything present: the project id and name, an index of 4 documents with 0 failures and the last sync
//   finished, a running service with its previous-round time;
// - unopenable (maintenance in progress): error is MaintenanceInProgress; device, project and index are null; the
//   service is still reported (running, previous round, previous round's error code).
// Text output: one line per item, names padded to 13 characters; absent values print none; an uninitialized store
// prints only two lines; a non-null error adds one final line.
test("status answers with the eight fields in order, matching the fixtures", async (t: TestContext) => {
  const { root, hosts, home, host } = homeOf(t);

  // Not initialized.
  assert.equal((await statusJson(host)).line, expectedLine("uninitialised", home));
  assert.deepEqual(await statusText(host), [row("home", home), row("initialised", "no"), "run: agent-whisker init"]);

  // Initialized, nothing else yet. The working directory is the home directory, outside any project.
  await init(host);
  assert.equal((await statusJson(host)).line, expectedLine("fresh", home));
  assert.deepEqual(await statusText(host), [
    row("home", home),
    row("initialised", "yes"),
    row("device", "demo-laptop"),
    row("project", "none"),
    row("index", "none"),
    row("service", "not running, last run none, last error none"),
  ]);

  // Everything present: a project named demo, 4 indexed documents, a running service.
  const repo = makeRepo(dirAt(root, "work", "demo"));
  assertExit(await cli(host, ["project", "add", repo, "--name", "demo"], { keyStore }), 0, "project add");
  const notes = [1, 2, 3, 4].map((n) => fileAt(join(repo, `note-${n}.md`), `# Note ${n}\n\nText number ${n}.\n`));
  assertExit(await cli(host, ["ingest", ...notes], { keyStore }), 0, "ingest");
  assertExit(await cli(host, ["index"], { keyStore }), 0, "index");
  holdServiceLock(t, home);
  writeServiceState(home, null);
  const full = await statusJson(host, ["--cwd", repo]);
  const projectId = full.value.project?.id ?? "";
  assert.match(projectId, /^p_[A-Za-z0-9_-]{22}$/);
  assert.equal(full.line, expectedLine("full", home, projectId));
  const lastRun = new Date(LAST_RUN_MS).toISOString();
  assert.deepEqual(await statusText(host, ["--cwd", repo]), [
    row("home", home),
    row("initialised", "yes"),
    row("device", "demo-laptop"),
    row("project", `demo (${projectId})`),
    row("index", "4 indexed documents, 0 failed, last sync finished"),
    row("service", `running, last run ${lastRun}, last error none`),
  ]);

  // Unopenable: maintenance in progress; the service's previous round recorded an error.
  writeServiceState(home, { code: "Busy", message: "the state database was busy", atMs: LAST_RUN_MS });
  const request = requestMaintenance(home);
  assert.equal((await statusJson(host, ["--cwd", repo])).line, expectedLine("unopenable", home));
  assert.deepEqual(await statusText(host, ["--cwd", repo]), [
    row("home", home),
    row("initialised", "yes"),
    row("device", "none"),
    row("project", "none"),
    row("index", "none"),
    row("service", `running, last run ${lastRun}, last error Busy`),
    row("error", "MaintenanceInProgress"),
  ]);
  rmSync(request);
  hosts.assertAll();
});

// Guards the specified fixed order, what status changes and what it leaves alone, and the exit codes:
// - not initialized (directory absent, empty, or a directory that is not a data directory): exit code 0,
//   initialised is false; no file is created (an absent data directory stays absent).
// - initialized but unusable (maintenance in progress, damaged journal.db): exit code 0, error is that error code,
//   device, project and index are null; apart from derived/ no file in the data directory changes; neither run/ (the
//   service is not notified) nor derived/index.db is created.
// - the same on a healthy data directory: no run/, no index database.
// - an exception that is not a StoreError (the service state file is a directory, so reading it fails with
//   EISDIR): following the general command-line convention, one `error: Internal: …` line on stderr, exit code 1,
//   nothing on stdout.
test("status never fails on a store it cannot use, and creates nothing", async (t: TestContext) => {
  const { root, hosts, home, host } = homeOf(t);

  const untouched = snapshotTree(root);
  assert.equal((await statusJson(host)).value.initialised, false);
  assert.equal(existsSync(home), false, "status did not create the data directory");
  assert.deepEqual(snapshotTree(root), untouched);

  dirAt(home);
  assert.equal((await statusJson(host)).value.initialised, false);
  assert.deepEqual(snapshotTree(home), new Map(), "nothing was created in an empty directory");
  fileAt(join(home, "notes.txt"), "not a store\n");
  const other = snapshotTree(home);
  assert.equal((await statusJson(host)).value.initialised, false);
  assert.deepEqual(snapshotTree(home), other);
  rmSync(home, { recursive: true });

  await init(host);
  const sound = withoutDerived(home);
  const fresh = await statusJson(host);
  assert.equal(fresh.value.error, null);
  assert.deepEqual(withoutDerived(home), sound);
  assert.equal(existsSync(join(home, "run")), false, "status did not create run/");
  assert.equal(existsSync(join(home, "derived", "index.db")), false, "status did not create the index");

  const cases: { what: string; code: string; setup(): void; undo(): void }[] = [
    {
      what: "a store under maintenance",
      code: "MaintenanceInProgress",
      setup: () => {
        requestMaintenance(home);
      },
      undo: () => rmSync(join(home, "maintenance", `${"ab".repeat(16)}.req`)),
    },
    {
      what: "a broken journal.db",
      code: "Corrupt",
      setup: () =>
        writeFileSync(join(home, "truth", "journal.db"), "this is not a SQLite database at all, only text\n"),
      undo: () => {},
    },
  ];
  // Exception that is not a StoreError: done on the healthy data directory first (the damaged journal.db case comes
  // last because it is not restored).
  mkdirSync(join(home, "run", "service.json"), { recursive: true });
  const failed = await cli(host, ["status", "--json"], { keyStore });
  assertExit(failed, 1, "status with an unreadable service state");
  assert.match(failed.stderr, /^error: Internal: [^\n]+\n$/);
  const answer = JSON.parse(failed.stdout);
  assert.equal(answer.schema, 1);
  assert.equal(answer.error.code, "Internal");
  rmSync(join(home, "run"), { recursive: true });

  for (const { what, code, setup, undo } of cases) {
    setup();
    const before = withoutDerived(home);
    const { value } = await statusJson(host);
    assert.equal(value.initialised, true, what);
    assert.equal(value.error, code, what);
    assert.deepEqual([value.device, value.project, value.index], [null, null, null], what);
    assert.deepEqual(value.service, { running: false, lastRunMs: null, lastError: null }, what);
    assert.deepEqual(withoutDerived(home), before, `${what}: nothing outside derived/ changed`);
    assert.equal(existsSync(join(home, "run")), false, `${what}: no run/`);
    assert.equal(existsSync(join(home, "derived", "index.db")), false, `${what}: no index`);
    const text = await statusText(host);
    assert.equal(text.at(-1), row("error", code), what);
    undo();
  }
  hosts.assertAll();
});

// A store from before agent-whisker's first public format passes the layout check, but its journal.db is refused at the
// version gate (NotAStore). status reports it exactly as an uninitialised directory, the same line as the
// uninitialised sample, and leaves every file of it as it was.
test("status reports a store from before format v1 as not initialised and changes nothing", async (t: TestContext) => {
  const { hosts, home, host } = homeOf(t);
  writePreV1Store(home);
  const before = snapshotTree(home);
  const { line, value } = await statusJson(host);
  assert.equal(value.initialised, false);
  assert.equal(line, expectedLine("uninitialised", home));
  assert.deepEqual(await statusText(host), [row("home", home), row("initialised", "no")]);
  assert.deepEqual(snapshotTree(home), before);
  hosts.assertAll();
});

// Guards the `project` row of the specified table and the second step of the fixed order: the project is found
// from the directory given by --cwd (resolveProject, up to personal), and named the way the project command names it:
// - --cwd is a registered repository or a subdirectory of one: that project's id and name; relative paths resolve
//   against the process working directory;
// - no --cwd: the process working directory;
// - an unregistered repository or a nonexistent directory: project is null and everything else is answered as
//   usual (device present, error null);
// - in text output it is `<name> (<id>)`.
test("status takes the project from --cwd", async (t: TestContext) => {
  const { root, hosts, homeDir, host } = homeOf(t);
  await init(host);
  const alpha = makeRepo(dirAt(root, "work", "alpha"), "https://example.invalid/alpha.git");
  assertExit(await cli(host, ["project", "add", alpha, "--name", "alpha"], { keyStore }), 0, "project add");
  const other = makeRepo(dirAt(root, "work", "other"));

  const found = (await statusJson(host, ["--cwd", alpha])).value;
  assert.equal(found.error, null);
  const id = found.project?.id ?? "";
  assert.match(id, /^p_/);
  assert.deepEqual(found.project, { id, name: "alpha" });
  const deep = dirAt(alpha, "src", "deep");
  assert.deepEqual((await statusJson(host, ["--cwd", deep])).value.project, { id, name: "alpha" });
  const nearby = hosts.host({ homeDir, cwd: join(root, "work") });
  assert.deepEqual((await statusJson(nearby, ["--cwd", "alpha"])).value.project, { id, name: "alpha" });
  const within = hosts.host({ homeDir, cwd: alpha });
  assert.deepEqual((await statusJson(within)).value.project, { id, name: "alpha" });

  for (const cwd of [other, join(root, "gone")]) {
    const answer = (await statusJson(host, ["--cwd", cwd])).value;
    assert.equal(answer.project, null, cwd);
    assert.equal(answer.device, "demo-laptop", cwd);
    assert.equal(answer.error, null, cwd);
  }
  assert.ok((await statusText(host, ["--cwd", alpha])).includes(row("project", `alpha (${id})`)));
  hosts.assertAll();
});
