// Service-lock errors use SQLite primary codes and accept errcode only on actual Error instances.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { serviceLockHeld, servicePaths, tryServiceLock } from "../../packages/service/src/files.ts";
import { tempDir } from "../core/store-helpers.ts";

test("service locks recognize extended SQLITE_BUSY codes", (t) => {
  const paths = servicePaths(tempDir(t));
  mkdirSync(paths.run);
  writeFileSync(paths.lock, "");
  const busy = Object.assign(new Error("busy recovery"), { errcode: 5 | (1 << 8) });
  t.mock.method(DatabaseSync.prototype, "exec", () => {
    throw busy;
  });
  assert.equal(tryServiceLock(paths), null);
  assert.equal(serviceLockHeld(paths), true);
});

test("service locks do not mistake arbitrary errcode records for SQLite errors", (t) => {
  const paths = servicePaths(tempDir(t));
  mkdirSync(paths.run);
  writeFileSync(paths.lock, "");
  const record = { errcode: 5 };
  t.mock.method(DatabaseSync.prototype, "exec", () => {
    throw record;
  });
  assert.throws(
    () => tryServiceLock(paths),
    (e) => e === record,
  );
  assert.throws(
    () => serviceLockHeld(paths),
    (e) => e === record,
  );
});
