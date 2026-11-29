// Contract tests for what service.json records of a round beyond the document half: lastRoundMs and lastSessions,
// and how `service status` shows them. Homes, stores and session files are made up under the OS temp directory.
// The state file is read raw (not through ServiceState) so the tests state the fields the contract names.
// Every service is stopped and awaited before cleanup.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import * as service from "../../packages/service/src/index.ts";
import { assertExit, cli, jsonOf } from "../cli/cli-helpers.ts";
import { fixtures } from "../core/store-helpers.ts";
import { ingest, setup, until } from "./helpers.ts";

type Raw = {
  lastRunMs: number | null;
  lastResult: unknown;
  lastError: { code: string; message: string; atMs: number; sinceMs?: number } | null;
  lastRoundMs?: number;
  lastSessions?: {
    atMs: number;
    files?: number;
    parsed?: number;
    removed?: number;
    unchanged?: number;
    missing?: unknown;
    error?: { code: string; message: string; sinceMs?: number };
  };
};

function raw(home: string): Raw {
  return JSON.parse(readFileSync(join(home, "run", "service.json"), "utf8"));
}

function placeSessions(homeDir: string): void {
  cpSync(join(fixtures, "sessions", "claude"), join(homeDir, ".claude"), { recursive: true });
  cpSync(join(fixtures, "sessions", "codex"), join(homeDir, ".codex"), { recursive: true });
  cpSync(join(fixtures, "sessions", "pi"), join(homeDir, ".pi"), { recursive: true });
}

/** Makes derived/sessions.db damaged, so the session half of the next round fails with Corrupt. */
function damageSessions(home: string): void {
  mkdirSync(join(home, "derived"), { recursive: true });
  writeFileSync(join(home, "derived", "sessions.db"), "not a SQLite database");
}

function repairSessions(home: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(home, "derived", `sessions.db${suffix}`), { force: true });
}

// The fixtures hold four session files (one of them a subagent's), so a first round scans and parses four, removes
// none and finds none unchanged; a second round with nothing changed parses none and finds four unchanged.
test("a successful round records its duration and what the session half did", {
  timeout: 30_000,
}, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  const host = env.host();
  const running = env.start(host);
  const first = raw(env.home);
  assert.equal(typeof first.lastRoundMs, "number");
  assert.ok((first.lastRoundMs ?? -1) >= 0, `lastRoundMs ${first.lastRoundMs}`);
  const sessions = first.lastSessions;
  assert.ok(sessions !== undefined, "lastSessions is recorded");
  assert.equal(typeof sessions.atMs, "number");
  assert.equal(sessions.error, undefined, "no error when the session half succeeded");
  assert.equal(sessions.files, 4);
  assert.equal(sessions.parsed, 4);
  assert.equal(sessions.removed, 0);
  assert.equal(sessions.unchanged, 0);
  assert.ok("missing" in sessions, "the missing count or list is there");

  const before = first.lastRunMs;
  service.nudgeService(host);
  await until(() => raw(env.home).lastRunMs !== before, "the second round");
  const second = raw(env.home).lastSessions;
  assert.equal(second?.parsed, 0);
  assert.equal(second?.unchanged, 4);
  assert.equal(second?.error, undefined);
  assert.equal(await running.stop(), "stopped");
});

// The session half failing is not the document half failing: lastError stays as it was (null), lastSessions carries
// the error, and the next successful round replaces it with counts.
test("a failing session half is recorded in lastSessions and not in lastError", {
  timeout: 30_000,
}, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  damageSessions(env.home);
  const host = env.host();
  const running = env.start(host);
  const failed = raw(env.home);
  assert.ok(failed.lastError === null || failed.lastError === undefined, JSON.stringify(failed.lastError));
  assert.equal(typeof failed.lastSessions?.atMs, "number");
  assert.equal(failed.lastSessions?.error?.code, "Corrupt");
  assert.equal(typeof failed.lastSessions?.error?.message, "string");
  assert.ok((failed.lastSessions?.error?.message ?? "").length > 0);
  assert.equal(failed.lastSessions?.parsed, undefined, "no counts beside an error");

  repairSessions(env.home);
  const before = failed.lastRunMs;
  service.nudgeService(host);
  await until(() => raw(env.home).lastRunMs !== before, "the next round");
  const healed = raw(env.home);
  assert.equal(healed.lastSessions?.error, undefined, JSON.stringify(healed.lastSessions));
  assert.equal(typeof healed.lastSessions?.files, "number");
  assert.equal(typeof healed.lastSessions?.parsed, "number");
  assert.equal(await running.stop(), "stopped");
});

/** Makes derived/state.db look rebuilt by a newer agent-whisker, so the next round's open fails with StoreTooNew. */
function newerState(home: string): void {
  const db = new DatabaseSync(join(home, "derived", "state.db"));
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  db.exec(`PRAGMA user_version = ${version + 1}`);
  db.close();
}

/** Runs one more round and returns the state it wrote. */
async function nextRound(host: Parameters<typeof service.nudgeService>[0], home: string): Promise<Raw> {
  const before = raw(home).lastRunMs;
  service.nudgeService(host);
  await until(() => raw(home).lastRunMs !== before, "the next round");
  return raw(home);
}

// sinceMs is the first round of the present run of identical failures, per half: absent for a single failure, the
// first one's time from the second on, and started again by a different failure. The log writes such a run once.
test("a run of identical failures records since when, per half, and a different failure starts a new run", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  damageSessions(env.home);
  const host = env.host();
  const running = env.start(host);
  const first = raw(env.home);
  assert.equal(first.lastSessions?.error?.code, "Corrupt");
  assert.equal(first.lastSessions?.error?.sinceMs, undefined, "a single failure has no sinceMs");
  const firstAt = first.lastSessions?.atMs ?? 0;
  const again = await nextRound(host, env.home);
  assert.equal(again.lastSessions?.error?.sinceMs, firstAt, "the run began at the first failure");
  assert.ok((again.lastSessions?.atMs ?? 0) > firstAt, "atMs is the latest");

  // The document half: Corrupt twice, then StoreTooNew, a different failure, twice.
  const index = join(env.home, "derived", "index.db");
  for (const suffix of ["-wal", "-shm"]) rmSync(`${index}${suffix}`, { force: true });
  writeFileSync(index, "not a SQLite database");
  const corrupt = await nextRound(host, env.home);
  assert.equal(corrupt.lastError?.code, "Corrupt");
  assert.equal(corrupt.lastError?.sinceMs, undefined);
  const corruptAgain = await nextRound(host, env.home);
  assert.equal(corruptAgain.lastError?.sinceMs, corrupt.lastError?.atMs);
  newerState(env.home);
  const tooNew = await nextRound(host, env.home);
  assert.equal(tooNew.lastError?.code, "StoreTooNew");
  assert.equal(tooNew.lastError?.sinceMs, undefined, "a different failure starts a new run");
  const tooNewAgain = await nextRound(host, env.home);
  assert.equal(tooNewAgain.lastError?.sinceMs, tooNew.lastError?.atMs);
  assert.equal(await running.stop(), "stopped");
});

// A document half that fails (a damaged index.db) records lastError as before; lastSessions still holds the session
// half's report (the last one, when the failed round did not reach the session half).
test("a failing document half sets lastError and leaves lastSessions reporting the session half", {
  timeout: 30_000,
}, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  const host = env.host();
  const running = env.start(host);
  const ok = raw(env.home);
  assert.equal(ok.lastError, null);
  assert.equal(ok.lastSessions?.parsed, 4);

  const index = join(env.home, "derived", "index.db");
  rmSync(`${index}-wal`, { force: true });
  rmSync(`${index}-shm`, { force: true });
  writeFileSync(index, "not a SQLite database");
  service.nudgeService(host);
  await until(() => raw(env.home).lastError?.code === "Corrupt", "the document half's error");
  const failed = raw(env.home);
  assert.ok(failed.lastSessions !== undefined, "lastSessions is kept");
  assert.equal(failed.lastSessions.error, undefined, "the session half did not fail");
  assert.equal(typeof failed.lastSessions.files, "number");
  assert.equal(typeof failed.lastRoundMs, "number");
  assert.equal(await running.stop(), "stopped");
});

const SESSIONS_OK = {
  atMs: Date.UTC(2026, 10, 28, 12, 0, 0),
  files: 4,
  parsed: 3,
  removed: 0,
  unchanged: 1,
  missing: [],
};
const OLD_STATE = {
  pid: 4242,
  startedMs: Date.UTC(2026, 10, 28, 11, 0, 0),
  lastRunMs: Date.UTC(2026, 10, 28, 12, 0, 0),
  lastResult: { added: 1, replaced: 0, removed: 0, failed: 0 },
  lastError: null,
};

function putState(home: string, value: unknown): void {
  mkdirSync(join(home, "run"), { recursive: true });
  writeFileSync(join(home, "run", "service.json"), `${JSON.stringify(value)}\n`);
}

// --json carries the state unchanged, so both fields appear; the text names the round's duration and the session
// half's outcome (a count or the error's code); a state file without the fields prints as it always did.
test("service status shows lastRoundMs and lastSessions in both forms, and an old state file as before", async (t: TestContext) => {
  const env = setup(t);
  const host = env.host();

  putState(env.home, OLD_STATE);
  const oldText = await cli(host, ["service", "status"]);
  assertExit(oldText, 0, "status of an old state file");
  assert.equal(
    oldText.stdout,
    `the service is not running; last run 2026-11-28T12:00:00.000Z; result: added 1, replaced 0, removed 0, failed 0; last error: none\n`,
  );
  const oldJson = jsonOf(await cli(host, ["service", "status", "--json"])) as { state: Record<string, unknown> };
  assert.deepEqual(oldJson.state, OLD_STATE);

  putState(env.home, { ...OLD_STATE, lastRoundMs: 1234, lastSessions: SESSIONS_OK });
  const okJson = jsonOf(await cli(host, ["service", "status", "--json"])) as { state: Raw };
  assert.equal(okJson.state.lastRoundMs, 1234);
  assert.deepEqual(okJson.state.lastSessions, SESSIONS_OK);
  const okText = (await cli(host, ["service", "status"])).stdout;
  assert.ok(okText.includes("1234"), okText);
  assert.match(okText, /session/i);
  assert.equal(okText.trimEnd().split("\n").length, 1, "still one line");

  const bad = { atMs: SESSIONS_OK.atMs, error: { code: "Corrupt", message: "sessions index is damaged" } };
  putState(env.home, { ...OLD_STATE, lastRoundMs: 55, lastSessions: bad });
  const badJson = jsonOf(await cli(host, ["service", "status", "--json"])) as { state: Raw };
  assert.deepEqual(badJson.state.lastSessions, bad);
  const badText = (await cli(host, ["service", "status"])).stdout;
  assert.ok(badText.includes("Corrupt") && badText.includes("sessions index is damaged"), badText);
  assert.ok(badText.includes("55"), badText);
});

// A lastSessions of another form than the service writes is skipped: the line is the one without it, exit 0. A run of
// identical failures is said as failing since its first round and last at the latest, in either half; a single one
// reads as before.
test("service status skips a lastSessions of another form and says since when a failure repeats", async (t: TestContext) => {
  const env = setup(t);
  const host = env.host();
  putState(env.home, OLD_STATE);
  const plain = (await cli(host, ["service", "status"])).stdout;
  for (const lastSessions of [
    null,
    "boom",
    42,
    {},
    { atMs: SESSIONS_OK.atMs, error: "boom" },
    { atMs: 1, files: "4" },
  ]) {
    putState(env.home, { ...OLD_STATE, lastSessions });
    const text = await cli(host, ["service", "status"]);
    assertExit(text, 0, `lastSessions ${JSON.stringify(lastSessions)}`);
    assert.equal(text.stdout, plain, `lastSessions ${JSON.stringify(lastSessions)}`);
    assert.deepEqual((jsonOf(await cli(host, ["service", "status", "--json"])) as { state: unknown }).state, {
      ...OLD_STATE,
      lastSessions,
    });
  }

  const at = Date.UTC(2026, 10, 28, 12, 0, 0);
  const since = Date.UTC(2026, 10, 28, 9, 0, 0);
  putState(env.home, { ...OLD_STATE, lastError: { code: "Busy", message: "locked", atMs: at, sinceMs: since } });
  const repeated = (await cli(host, ["service", "status"])).stdout;
  assert.ok(
    repeated.includes(
      "last error: Busy: locked, failing since 2026-11-28T09:00:00.000Z, last at 2026-11-28T12:00:00.000Z",
    ),
    repeated,
  );
  putState(env.home, {
    ...OLD_STATE,
    lastSessions: { atMs: at, error: { code: "Corrupt", message: "damaged", sinceMs: since } },
  });
  const sessions = (await cli(host, ["service", "status"])).stdout;
  assert.ok(
    sessions.includes(
      "sessions: failed: Corrupt: damaged, failing since 2026-11-28T09:00:00.000Z, last at 2026-11-28T12:00:00.000Z",
    ),
    sessions,
  );
  putState(env.home, { ...OLD_STATE, lastError: { code: "Busy", message: "locked", atMs: at, sinceMs: at } });
  const single = (await cli(host, ["service", "status"])).stdout;
  assert.ok(single.includes("last error: Busy: locked at 2026-11-28T12:00:00.000Z"), single);
  assert.doesNotMatch(single, /since/);
});
