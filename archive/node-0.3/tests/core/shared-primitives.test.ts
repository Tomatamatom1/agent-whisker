// Characterization tests preserve accepted objects, ranking scores, and transaction ownership.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  derivedDbError,
  statementCache,
  withImmediateTransaction,
  withReadSnapshot,
} from "../../packages/core/src/db.ts";
import { StoreError } from "../../packages/core/src/errors.ts";
import { openStore } from "../../packages/core/src/index.ts";
import { rrfScore } from "../../packages/core/src/ranking.ts";
import { checkKnownFields, checkLimit, isPlainObject } from "../../packages/core/src/validation.ts";
import { newStore, tempDir } from "./store-helpers.ts";

function memory(t: TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE data(n INTEGER) STRICT");
  t.after(() => db.close());
  return db;
}

test("shared object checks preserve permissive prototypes and enumerable string field rules", () => {
  for (const value of [{}, Object.create(null), new Date(), Object.create({ inherited: true })]) {
    assert.equal(isPlainObject(value), true);
  }
  for (const value of [null, undefined, [], "text", 1, () => undefined]) assert.equal(isPlainObject(value), false);
  const input = Object.create({ inherited: true });
  Object.defineProperty(input, "hidden", { value: true });
  input[Symbol("symbol")] = true;
  input.known = 1;
  const allowed = new Set(["known"]);
  checkKnownFields({}, allowed, "input");
  checkKnownFields(input, allowed, "input");
  input.unknown = 2;
  assert.throws(
    () => checkKnownFields(input, allowed, "input"),
    (error) =>
      error instanceof StoreError &&
      error.code === "InvalidEvent" &&
      error.message === "input has an unknown field unknown",
  );
});

test("shared limits only validate numbers and leave defaults to each caller", () => {
  for (const value of [1, 8, 20, 50]) assert.equal(checkLimit(value, 50), value);
  for (const value of [undefined, null, 0, 51, -1, NaN, Infinity, 1.1, "8", true]) {
    assert.throws(
      () => checkLimit(value, 50),
      (error) =>
        error instanceof StoreError &&
        error.code === "InvalidArgument" &&
        error.message === "limit must be an integer from 1 to 50",
    );
  }
  // Without a maximum only the lower bound and integer checks remain.
  for (const value of [1, 51, Number.MAX_SAFE_INTEGER]) assert.equal(checkLimit(value), value);
  for (const value of [undefined, null, 0, -1, NaN, Infinity, 1.1, "8", true]) {
    assert.throws(
      () => checkLimit(value),
      (error) =>
        error instanceof StoreError &&
        error.code === "InvalidArgument" &&
        error.message === "limit must be a positive integer",
    );
  }
});

test("session limits preserve existing accessor reads and default only on the first undefined value", (t) => {
  const store = openStore({ home: newStore(tempDir(t)), yieldCheck: false });
  try {
    let reads = 0;
    store.searchSessions({
      get limit() {
        reads++;
        return 1;
      },
    });
    assert.equal(reads, 2);
    reads = 0;
    assert.throws(
      () =>
        store.searchSessions({
          get limit() {
            return ++reads === 1 ? 1 : undefined;
          },
        } as never),
      (error) => error instanceof StoreError && error.code === "InvalidArgument",
    );
    assert.equal(reads, 2);
    reads = 0;
    store.searchSessions({
      get limit() {
        reads++;
        return undefined;
      },
    } as never);
    assert.equal(reads, 1);
  } finally {
    store.close();
  }
});

test("shared RRF accumulation is stable under permutations and keeps repeated ranks", () => {
  assert.equal(rrfScore([]), 0);
  assert.equal(rrfScore([1]), 1 / 61);
  assert.equal(rrfScore([1, 1]), 2 / 61);
  assert.equal(rrfScore([3, 1, 2]), rrfScore([2, 3, 1]));
});

test("read snapshots keep their rollback or commit end policy, including empty results", (t) => {
  const db = memory(t);
  assert.equal(
    withReadSnapshot(db, () => undefined),
    undefined,
  );
  assert.equal(db.isTransaction, false);
  assert.equal(
    withReadSnapshot(db, () => {
      db.exec("INSERT INTO data VALUES (1)");
      return 42;
    }),
    42,
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM data").get()?.n, 0);
  withReadSnapshot(db, () => db.exec("INSERT INTO data VALUES (2)"), "COMMIT");
  assert.equal(db.prepare("SELECT count(*) AS n FROM data").get()?.n, 1);
  assert.equal(db.isTransaction, false);
});

test("shared transaction helpers never roll back a transaction whose BEGIN they did not own", (t) => {
  const db = memory(t);
  db.exec("BEGIN; INSERT INTO data VALUES (1)");
  let called = false;
  const fn = () => {
    called = true;
  };
  assert.throws(() => withReadSnapshot(db, fn));
  assert.equal(db.isTransaction, true);
  assert.throws(() => withImmediateTransaction(db, fn, (error) => error));
  assert.equal(db.isTransaction, true);
  assert.equal(called, false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM data").get()?.n, 1);
  db.exec("ROLLBACK");
});

test("write transaction failures preserve the original error, and successful writes commit", (t) => {
  const db = memory(t);
  const map = (error: unknown) => error;
  assert.equal(
    withImmediateTransaction(
      db,
      () => {
        db.exec("INSERT INTO data VALUES (1)");
        return 42;
      },
      map,
    ),
    42,
  );
  const original = new Error("write failed");
  const exec = db.exec;
  t.mock.method(db, "exec", (sql: string) => {
    exec.call(db, sql);
    if (sql === "ROLLBACK") throw new Error("rollback failed");
  });
  assert.throws(
    () =>
      withImmediateTransaction(
        db,
        () => {
          db.exec("INSERT INTO data VALUES (2)");
          throw original;
        },
        map,
      ),
    (error) => error === original,
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM data").get()?.n, 1);
  assert.equal(db.isTransaction, false);
});

test("a read snapshot still reports an end failure after a successful callback", (t) => {
  const db = memory(t);
  const endError = new Error("rollback failed");
  const exec = db.exec;
  t.mock.method(db, "exec", (sql: string) => {
    exec.call(db, sql);
    if (sql === "ROLLBACK") throw endError;
  });
  assert.throws(
    () => withReadSnapshot(db, () => 42),
    (error) => error === endError,
  );
});

test("the shared derived database mapper preserves file names, causes and existing errors", () => {
  const existing = new StoreError("Corrupt", "already classified");
  assert.equal(derivedDbError(existing, "index.db"), existing);
  const record = { errcode: 5 };
  assert.equal(derivedDbError(record, "sessions.db"), record);
  for (const file of ["index.db", "sessions.db"] as const) {
    for (const code of [5, 11, 26]) {
      const cause = Object.assign(new Error("sqlite failure"), { errcode: code | 256 });
      const result = derivedDbError(cause, file);
      assert.ok(result instanceof StoreError);
      assert.equal(result.code, code === 5 ? "Busy" : "Corrupt");
      assert.equal(result.cause, cause);
      assert.deepEqual(result.details, code === 5 ? { file } : { file, sqlite: code });
    }
    // A failure to read or write (READONLY, IOERR, FULL, CANTOPEN) is StorageFailed with the extended code; SQL and
    // constraint errors are not the file's and stay as they are.
    for (const code of [8, 10, 13, 14]) {
      const cause = Object.assign(new Error("sqlite failure"), { errcode: code | 256 });
      const result = derivedDbError(cause, file);
      assert.ok(result instanceof StoreError);
      assert.equal(result.code, "StorageFailed");
      assert.equal(result.cause, cause);
      assert.deepEqual(result.details, { file, sqlite: code | 256 });
      assert.equal(result.message, `${file} cannot be read or written: sqlite failure`);
    }
    for (const code of [1, 19 | 256]) {
      const cause = Object.assign(new Error("sql error"), { errcode: code });
      assert.equal(derivedDbError(cause, file), cause);
    }
  }
});

test("statement caches compile each SQL text once per cache and do not cache compile failures", (t) => {
  const db = memory(t);
  const prepare = statementCache(db);
  const insert = prepare("INSERT INTO data(n) VALUES (?)");
  assert.equal(prepare("INSERT INTO data(n) VALUES (?)"), insert);
  insert.run(1);
  prepare("INSERT INTO data(n) VALUES (?)").run(2);
  const count = prepare("SELECT count(*) AS n FROM data");
  assert.notEqual(count, insert);
  assert.deepEqual({ ...count.get() }, { n: 2 });
  assert.notEqual(statementCache(db)("INSERT INTO data(n) VALUES (?)"), insert);
  assert.throws(() => prepare("SELECT * FROM later"));
  db.exec("CREATE TABLE later(n INTEGER) STRICT");
  assert.equal(prepare("SELECT * FROM later").get(), undefined);
});
