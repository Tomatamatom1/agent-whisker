// Contract tests for doctor's service row and what the service's last round did, on a made-up installed machine whose
// service is "running" (the test holds the service lock; no process starts). run/service.json is placed by the test.
// A failed document half (lastError) or session half (lastSessions.error) warns with code, message, time and
// run/service.log; a healthy service's row is what it is without the fields; an old lastRunMs alone is no warning.
import assert from "node:assert/strict";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import cliManifest from "../../packages/cli/package.json" with { type: "json" };
import { fakeMachine, guardRealEnvironment, installJson, MADE_UP_MACOS, machineCli } from "./fake-machine.ts";

type Row = { status: string; detail: string };

const AT = Date.UTC(2026, 10, 28, 12, 34, 56, 789);

/** The service row, from doctor --json and from the text form, which must agree on status and detail. */
async function serviceRow(host: Parameters<typeof machineCli>[0]): Promise<Row> {
  const json = await machineCli(host, ["doctor", "--json"]);
  const checks = (JSON.parse(json.stdout) as { checks: { id: string; status: string; detail: string }[] }).checks;
  const check = checks.find((entry) => entry.id === "service");
  assert.ok(check !== undefined, "doctor has a service row");
  const text = await machineCli(host, ["doctor"]);
  const line = text.stdout.split("\n").find((entry) => /^\S+\s+service\s/.test(entry));
  assert.ok(line !== undefined, "the text form has a service row");
  assert.equal(line.split(/ +/)[0], check.status, "text and json agree on the status");
  assert.ok(line.endsWith(check.detail), "text and json agree on the detail");
  return { status: check.status, detail: check.detail };
}

async function machineWithService(t: TestContext) {
  guardRealEnvironment(t);
  const machine = fakeMachine(t);
  const host = machine.host();
  const installed = await installJson(host, ["--apply", "all"]);
  assert.equal(installed.code, 0, installed.result.stdout);
  const home = join(machine.homeDir, ".agent-whisker");
  machine.state.sshAgentWhisker = join(machine.homeDir, ".local", "bin", "agent-whisker");
  const lock = join(home, "run", "service.lock");
  closeSync(openSync(lock, "a", 0o600));
  const db = new DatabaseSync(lock, { timeout: 0 });
  db.exec("BEGIN EXCLUSIVE");
  t.after(() => db.close());
  /** Places service.json: started after the wrapper was written and of this code's version, so the row is not stale. */
  const place = (extra: Record<string, unknown>) => {
    mkdirSync(join(home, "run"), { recursive: true });
    const state = {
      pid: 4242,
      startedMs: Date.now() + 5_000,
      lastRunMs: Date.now(),
      lastResult: { added: 0, replaced: 0, removed: 0, failed: 0 },
      lastError: null,
      version: cliManifest.version,
      ...extra,
    };
    writeFileSync(join(home, "run", "service.json"), `${JSON.stringify(state)}\n`);
  };
  return { host, place };
}

function assertNamesFailure(row: Row, code: string, message: string): void {
  assert.equal(row.status, "warn", row.detail);
  assert.ok(row.detail.includes(code), `the code: ${row.detail}`);
  assert.ok(row.detail.includes(message), `the message: ${row.detail}`);
  assert.ok(row.detail.includes("service.log"), `service.log: ${row.detail}`);
  assert.ok(
    row.detail.includes(new Date(AT).toISOString()) ||
      row.detail.includes(new Date(AT).toISOString().slice(0, 19)) ||
      row.detail.includes(String(AT)) ||
      /2026-11-2[78]/.test(row.detail),
    `the time: ${row.detail}`,
  );
}

test("doctor's service row warns when the last round failed in either half, and otherwise is unchanged", {
  skip: MADE_UP_MACOS,
  timeout: 120_000,
}, async (t: TestContext) => {
  const { host, place } = await machineWithService(t);

  place({});
  const healthy = await serviceRow(host);
  assert.equal(healthy.status, "ok", healthy.detail);
  assert.match(healthy.detail, /running/);

  // The new optional fields of a healthy round change nothing.
  place({
    lastRoundMs: 80,
    lastSessions: { atMs: AT, files: 4, parsed: 4, removed: 0, unchanged: 0, missing: [] },
  });
  assert.deepEqual(await serviceRow(host), healthy, "a healthy round's fields leave the row as it is");

  // An old last round alone is no warning.
  place({ lastRunMs: Date.now() - 30 * 24 * 3600 * 1000 });
  assert.deepEqual(await serviceRow(host), healthy, "an old lastRunMs alone gives no warning");

  // The document half failed.
  place({ lastError: { code: "Corrupt", message: "index.db is damaged beyond use", atMs: AT } });
  assertNamesFailure(await serviceRow(host), "Corrupt", "index.db is damaged beyond use");

  // The session half failed.
  place({
    lastRoundMs: 12,
    lastSessions: { atMs: AT, error: { code: "Busy", message: "sessions.db stayed locked" } },
  });
  assertNamesFailure(await serviceRow(host), "Busy", "sessions.db stayed locked");

  // Both failed: both are named.
  place({
    lastError: { code: "Corrupt", message: "index.db is damaged beyond use", atMs: AT },
    lastSessions: { atMs: AT, error: { code: "Busy", message: "sessions.db stayed locked" } },
  });
  const both = await serviceRow(host);
  assertNamesFailure(both, "Corrupt", "index.db is damaged beyond use");
  assert.ok(both.detail.includes("Busy") && both.detail.includes("sessions.db stayed locked"), both.detail);

  // Back to healthy: the row is the healthy one again.
  place({});
  assert.deepEqual(await serviceRow(host), healthy);
});

/** Unix milliseconds as doctor writes a time: this machine's local time, to the second. */
function local(ms: number): string {
  const at = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

// A lastSessions of another form than the service writes (a file someone else wrote) is skipped, as every field of the
// wrong form is: the row is the healthy one, never Internal. A run of identical failures, which service.log writes
// once with its first time, is said as failing since its first round and last at the latest; a single failure reads
// as it always did.
test("doctor's service row skips a lastSessions of another form and says since when a failure repeats", {
  skip: MADE_UP_MACOS,
  timeout: 120_000,
}, async (t: TestContext) => {
  const { host, place } = await machineWithService(t);
  place({});
  const healthy = await serviceRow(host);
  assert.equal(healthy.status, "ok", healthy.detail);
  for (const lastSessions of [null, "boom", 42, {}, { atMs: AT, error: "boom" }, { atMs: AT, files: "4" }]) {
    place({ lastSessions });
    assert.deepEqual(await serviceRow(host), healthy, `lastSessions ${JSON.stringify(lastSessions)}`);
  }

  const SINCE = AT - 3 * 3600 * 1000;
  place({ lastError: { code: "Corrupt", message: "index.db is damaged beyond use", atMs: AT, sinceMs: SINCE } });
  const repeated = await serviceRow(host);
  assertNamesFailure(repeated, "Corrupt", "index.db is damaged beyond use");
  assert.ok(repeated.detail.includes(`failing since ${local(SINCE)}, last at ${local(AT)}`), repeated.detail);
  place({
    lastSessions: { atMs: AT, error: { code: "Busy", message: "sessions.db stayed locked", sinceMs: SINCE } },
  });
  const sessions = await serviceRow(host);
  assert.ok(sessions.detail.includes(`failing since ${local(SINCE)}, last at ${local(AT)}`), sessions.detail);

  // A single failure: no sinceMs, or one equal to atMs, reads as before.
  for (const sinceMs of [undefined, AT]) {
    place({ lastError: { code: "Corrupt", message: "index.db is damaged beyond use", atMs: AT, sinceMs } });
    const single = await serviceRow(host);
    assert.ok(single.detail.includes(`the last round failed at ${local(AT)} with Corrupt`), single.detail);
    assert.doesNotMatch(single.detail, /since/);
  }
});
