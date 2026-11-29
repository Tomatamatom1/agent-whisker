// Checks the platform features the design depends on. If one of these fails,
// the plan's "zero runtime dependency" assumption no longer holds on this machine.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

test("sqlite: STRICT, WITHOUT ROWID and json_valid checks are enforced", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE events(
    device_id TEXT NOT NULL, seq INTEGER NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    PRIMARY KEY(device_id, seq)) WITHOUT ROWID, STRICT`);
  const insert = db.prepare("INSERT INTO events VALUES (?, ?, ?)");
  insert.run("d1", 1, "{}");
  assert.throws(() => insert.run("d1", "not-a-number", "{}"), /cannot store TEXT value in INTEGER column/);
  assert.throws(() => insert.run("d1", 2, "{broken"), /CHECK constraint failed/);
  assert.throws(() => insert.run("d1", 1, "{}"), /UNIQUE constraint failed/);
  db.close();
});

test("crypto: Ed25519 signatures verify and reject a changed message", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const message = Buffer.from("batch head hash");
  const signature = sign(null, message, privateKey);
  assert.equal(verify(null, message, publicKey, signature), true);
  assert.equal(verify(null, Buffer.from("another message"), publicKey, signature), false);
});

// node:sqlite is synchronous and has no interrupt. worker.terminate() waits for the running
// statement to finish, so a query deadline has to be a child process that gets killed.
// The query is bounded (about 2 s if the kill failed), so this test cannot hang.
test("a child process running a query is killed at its deadline", async () => {
  const fixture = join(import.meta.dirname, "fixtures", "bounded-query.ts");
  const started = Date.now();
  const child = spawn(process.execPath, [fixture, "30000000"], { stdio: "ignore" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 200);
  const signal = await new Promise((resolve) => child.once("exit", (_code, sig) => resolve(sig)));
  clearTimeout(timer);
  assert.equal(signal, "SIGKILL");
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});
