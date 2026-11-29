// Contract tests for service.log: a failure is written when it changes, not once per round; the first success after
// failures writes one line with the number of failed rounds; a restart forgets. The log is the fake host's stderr.
// Failures are provoked with a damaged derived/sessions.db (the session half) and a damaged index.db (the document
// half). Counts and the presence of the number are asserted, not wording.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import * as service from "../../packages/service/src/index.ts";
import { fixtures } from "../core/store-helpers.ts";
import type { FakeHost } from "../helpers/fake-host.ts";
import { ingest, pause, setup, until } from "./helpers.ts";

function lastRunMs(home: string): number | null {
  return JSON.parse(readFileSync(join(home, "run", "service.json"), "utf8")).lastRunMs;
}

function placeSessions(homeDir: string): void {
  cpSync(join(fixtures, "sessions", "claude"), join(homeDir, ".claude"), { recursive: true });
  cpSync(join(fixtures, "sessions", "codex"), join(homeDir, ".codex"), { recursive: true });
  cpSync(join(fixtures, "sessions", "pi"), join(homeDir, ".pi"), { recursive: true });
}

function damage(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  writeFileSync(path, "not a SQLite database");
}

function repair(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

/** The failure lines of the log: everything that is not the service's own start and stop, in order. */
function failureLines(host: FakeHost): string[] {
  return host.stderr.filter((line) => /fail|corrupt|error/i.test(line) && !/service (started|stopped)/.test(line));
}

/** Runs one more round and waits until its state is written and its log lines have had time to follow it. */
async function round(host: FakeHost, home: string): Promise<void> {
  const before = lastRunMs(home);
  service.nudgeService(host);
  await until(() => lastRunMs(home) !== before, "the next round");
  await pause(150);
}

test("three identical failures write one line, and a different failure writes another", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  const sessionsDb = join(env.home, "derived", "sessions.db");
  const indexDb = join(env.home, "derived", "index.db");
  damage(sessionsDb);
  const host = env.host();
  const running = env.start(host);
  await pause(150);
  assert.equal(failureLines(host).length, 1, failureLines(host).join(""));
  await round(host, env.home);
  await round(host, env.home);
  assert.equal(failureLines(host).length, 1, `still one line after three rounds: ${failureLines(host).join("")}`);

  // The document half failing is another failure: it is written.
  damage(indexDb);
  await round(host, env.home);
  assert.equal(failureLines(host).length, 2, failureLines(host).join(""));
  await round(host, env.home);
  assert.equal(failureLines(host).length, 2, "the new failure is not repeated either");
  assert.equal(await running.stop(), "stopped");
});

test("the first success after failures writes one line with the number of failed rounds", {
  timeout: 40_000,
}, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  const sessionsDb = join(env.home, "derived", "sessions.db");
  damage(sessionsDb);
  const host = env.host();
  const running = env.start(host);
  await round(host, env.home);
  await round(host, env.home);
  assert.equal(failureLines(host).length, 1);
  const seen = host.stderr.length;

  repair(sessionsDb);
  await round(host, env.home);
  const added = host.stderr.slice(seen);
  assert.equal(added.length, 1, `one line for the recovery: ${added.join("")}`);
  const text = (added[0] ?? "").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "");
  assert.match(text, /\b3\b/, `the line holds the number of failed rounds (3): ${added[0]}`);

  await round(host, env.home);
  assert.equal(host.stderr.length, seen + 1, "later successes write nothing");
  assert.equal(await running.stop(), "stopped");
});

test("a restart forgets the last failure and writes it again", { timeout: 40_000 }, async (t: TestContext) => {
  const env = setup(t);
  placeSessions(env.homeDir);
  ingest(env.home, "notes");
  damage(join(env.home, "derived", "sessions.db"));
  const host = env.host();
  const first = env.start(host);
  await round(host, env.home);
  assert.equal(failureLines(host).length, 1);
  assert.equal(await first.stop(), "stopped");

  const second = env.start(host);
  await pause(150);
  assert.equal(failureLines(host).length, 2, failureLines(host).join(""));
  await round(host, env.home);
  assert.equal(failureLines(host).length, 2, "and then once only");
  assert.equal(await second.stop(), "stopped");
});
