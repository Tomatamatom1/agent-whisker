// Checks the session half of a background service round in service/runtime.ts's runRound.
// Homes, stores, and all three providers' session directories are temporary; files are synthetic fixtures.
// Empty fakeHost.env selects default paths under the fake home. Every service is stopped and awaited before cleanup.
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { agentsSetting } from "../../packages/core/src/index.ts";
import * as service from "../../packages/service/src/index.ts";
import { fixtures } from "../core/store-helpers.ts";
import { indexed, ingest, setup, state, until, withStore } from "./helpers.ts";

/** Why the tests named with it are skipped on Windows. */
const NO_MODES =
  process.platform === "win32" &&
  "Windows has no POSIX file modes, so chmod cannot make a file or folder unreadable there";

/** Installs synthetic sessions for all three providers at their default paths under the fake home. */
function placeSessions(homeDir: string): void {
  cpSync(join(fixtures, "sessions", "claude"), join(homeDir, ".claude"), { recursive: true });
  cpSync(join(fixtures, "sessions", "codex"), join(homeDir, ".codex"), { recursive: true });
  cpSync(join(fixtures, "sessions", "pi"), join(homeDir, ".pi"), { recursive: true });
}

/** Read-only sessionStatus count across providers, or 0 if the index is absent. */
function sessions(home: string): number {
  return withStore(home, (store) => {
    const status = store.sessionStatus();
    return status.present ? status.harnesses.reduce((sum, h) => sum + h.sessions, 0) : 0;
  });
}

/** The error service.json's lastSessions holds, or undefined when it holds counts or nothing. */
function sessionsError(home: string): { code: string; message: string } | undefined {
  const report = state(home).lastSessions;
  return report !== undefined && "error" in report ? report.error : undefined;
}

// Each round catches up the session index after the library index, using host home/env through sessionRoots.
// Successful session sync is silent; logs contain only startup, shutdown, and errors.
test("a service round indexes the sessions after the library", { timeout: 30_000 }, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  const host = env.host();
  const running = env.start(host);
  assert.equal(indexed(env.home), 1, "the library half ran");
  assert.equal(sessions(env.home), 4, "the session half ran in the same round");
  assert.equal(state(env.home).lastError, null);
  assert.deepEqual(
    host.stderr.filter((line) => line.includes("sessions")),
    [],
    "a successful session sync writes no log line",
  );
  assert.equal(await running.stop(), "stopped");
});

// Session sync failure (Corrupt sessions.db or a filesystem error from unreadable provider directories)
// does not prevent library sync or stop the service. The round succeeds: lastError is null and lastResult
// is syncIndex's result; lastSessions holds the session half's error (code Error for a non-StoreError). Log only one
// error line; the next round catches up after the session index is repaired, and lastSessions holds its counts again.
test("a failing session sync leaves the library half of a service round intact", {
  skip: NO_MODES,
  timeout: 30_000,
}, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  const sessionsDb = join(env.home, "derived", "sessions.db");
  mkdirSync(join(env.home, "derived"), { recursive: true });
  writeFileSync(sessionsDb, "not a SQLite database");
  const host = env.host();
  const running = env.start(host);
  assert.equal(indexed(env.home), 1, "the library index is built although the session half failed");
  const first = state(env.home);
  assert.equal(first.lastError, null, "the round does not count as failed");
  assert.deepEqual(first.lastResult, { added: 1, replaced: 0, removed: 0, failed: 0 });
  assert.equal(sessionsError(env.home)?.code, "Corrupt", "the session half's error is in lastSessions");
  const logged = host.stderr.filter((line) => line.includes("sessions"));
  assert.equal(logged.length, 1, `one log line for the session half: ${logged.join("")}`);
  assert.match(logged[0] ?? "", /service sessions sync failed: Corrupt: /);
  assert.equal(service.serviceStatus(host).running, true, "the service keeps running");

  // Non-StoreError filesystem failures from unreadable provider directories are also logged only.
  rmSync(sessionsDb, { force: true });
  const unreadable = join(env.homeDir, ".claude", "projects", "-Users-me-bikes");
  chmodSync(unreadable, 0o000);
  // Restore permissions in finally: setup registered cleanup earlier and cannot remove an unreadable directory.
  try {
    ingest(env.home, "more");
    service.nudgeService(host);
    await until(() => indexed(env.home) === 2, "the library index of the second round");
    await until(() => host.stderr.filter((line) => line.includes("sessions")).length === 2, "the second log line");
    assert.equal(state(env.home).lastError, null);
    assert.equal(sessionsError(env.home)?.code, "Error", "a filesystem error is reported with the code Error");
    assert.equal(service.serviceStatus(host).running, true);
  } finally {
    chmodSync(unreadable, 0o755);
  }
  service.nudgeService(host);
  await until(() => sessions(env.home) === 4, "the sessions once the directory is readable again");
  await until(() => sessionsError(env.home) === undefined, "the next round's session report");
  const healed = state(env.home).lastSessions;
  assert.ok(healed !== undefined && "files" in healed, JSON.stringify(healed));
  assert.equal(await running.stop(), "stopped");
});

// The agent list the service is given (the CLI gives it the one in force, from AGENT_WHISKER_AGENTS or the launcher's
// line): a round collects only the programs that are on; a wrong value is said once, at start, and the rounds index
// documents and collect no session.
test("a service round follows the agent list, and a wrong one is logged once and collects nothing", {
  timeout: 30_000,
}, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  const wrong = env.host();
  const refused = env.start(wrong, { agents: agentsSetting("claud") });
  assert.equal(indexed(env.home), 1, "the library half ran");
  assert.equal(sessions(env.home), 0, "no session is collected with a wrong list");
  assert.equal(await refused.stop(), "stopped");
  const said = wrong.stderr.filter((line) => line.includes("AGENT_WHISKER_AGENTS"));
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(
    said[0] ?? "",
    /names 'claud', which is no agent program .*; sessions are not collected until it is fixed and the service restarted/,
  );

  // The variable in the service's own environment is not read: the list it is given is.
  const some = env.host({ env: { AGENT_WHISKER_AGENTS: "codex" } });
  const running = env.start(some, { agents: agentsSetting("claude,pi") });
  const kept = withStore(env.home, (store) => {
    const status = store.sessionStatus();
    return status.present ? Object.fromEntries(status.harnesses.map((h) => [h.harness, h.sessions])) : {};
  });
  assert.equal(kept.codex, 0, "Codex is not collected");
  assert.ok((kept.claude ?? 0) > 0 && (kept.pi ?? 0) > 0, JSON.stringify(kept));
  assert.equal(await running.stop(), "stopped");
});
