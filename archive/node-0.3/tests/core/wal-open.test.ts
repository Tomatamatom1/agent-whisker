// Forces WAL switching on an empty database to contend with a writer; checks success after release and the total wait limit.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BUSY_TIMEOUT_MS } from "../../packages/core/src/db.ts";
import { STATE_SCHEMA } from "../../packages/core/src/schema.ts";
import { startChild, tempDir } from "./store-helpers.ts";

// RESERVED permits the initial read but blocks journal_mode's lock upgrade; no coincidental simultaneous opens are needed.
test("a fresh database WAL switch waits for a competing opener to release its lock", async (t) => {
  const path = join(tempDir(t), "state.db");
  using blocker = new DatabaseSync(path);
  blocker.exec("BEGIN IMMEDIATE");
  const child = startChild(t, "open-wal-db.ts", [path]);
  await child.waitForLine((line) => line === "snapshot", 10_000);
  await sleep(300);
  blocker.exec("ROLLBACK");
  assert.equal((await child.exited).code, 0, child.stderr());
  assert.ok(child.lines.includes(`opened ${BUSY_TIMEOUT_MS}`));
  using db = new DatabaseSync(path, { readOnly: true });
  assert.equal(db.prepare("PRAGMA application_id").get()?.application_id, STATE_SCHEMA.applicationId);
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, STATE_SCHEMA.userVersion);
  assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
});

// An unreleased lock must exhaust the shared budget before Busy, rather than fail immediately or retry forever.
test("a fresh database WAL switch reports Busy only after its wait budget expires", async (t) => {
  const path = join(tempDir(t), "state.db");
  using blocker = new DatabaseSync(path);
  blocker.exec("BEGIN IMMEDIATE");
  const child = startChild(t, "open-wal-db.ts", [path], { lifetimeMs: 15_000 });
  await child.waitForLine((line) => line === "snapshot", 10_000);
  assert.equal((await child.exited).code, 1, child.stderr());
  assert.match(child.stderr(), /state\.db is locked by another process; try again/);
  const elapsed = Number(child.lines.find((line) => line.startsWith("failed "))?.slice(7));
  assert.ok(elapsed >= BUSY_TIMEOUT_MS, `waited only ${elapsed} ms`);
  blocker.exec("ROLLBACK");
  assert.equal(blocker.prepare("PRAGMA application_id").get()?.application_id, 0);
  assert.equal(blocker.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
});
