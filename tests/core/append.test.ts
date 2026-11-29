// Test append validation and write-transaction atomicity using synthetic events and temporary stores.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  type AppendInput,
  appendBodyInTx,
  appendInTx,
  type EventBody,
  type WriteTx,
  withStoreWriteTx,
} from "../../packages/core/src/append.ts";
import { CRASH_ENV } from "../../packages/core/src/crashpoints.ts";
import { InternalError } from "../../packages/core/src/errors.ts";
import { newDocId, newProjectId } from "../../packages/core/src/ids.ts";
import {
  EVIDENCE_MAX_BYTES,
  encodePayload,
  MAX_JSON_DEPTH,
  PAYLOAD_MAX_BYTES,
  requiredBlobs,
} from "../../packages/core/src/json.ts";
import { asHandle, openStore, type Store } from "../../packages/core/src/store.ts";
import { allRows, assertSeqsContiguous, openJournal, requiresOf } from "./journal-helpers.ts";
import { fixtures, newStore, tempDir, throwsStoreError } from "./store-helpers.ts";

/** Start the injected clock in 2033. */
const T = 2_000_000_000_000;

type Clock = { ms: number };

/** Open a handle with a controllable clock via openStore's now option, and close it at teardown. */
function openAt(t: TestContext, home: string, clock: Clock): Store {
  const store = openStore({ home, now: () => clock.ms, yieldCheck: false });
  t.after(() => store.close());
  return store;
}

/** Build valid append input with optional overrides. Registry events need not use a tier-coded subject ID. */
function event(overrides: Partial<AppendInput> = {}): AppendInput {
  return {
    scope: "user",
    tier: "open",
    stream: "registry",
    kind: "test.event",
    subject: "subject",
    actor: "human",
    entry: "test",
    payload: { n: 1 },
    ...overrides,
  };
}

/** Build a valid, already encoded body for appendBodyInTx, with optional overrides. */
function body(overrides: Partial<EventBody> = {}): EventBody {
  return {
    scope: "user",
    tier: "open",
    stream: "registry",
    kind: "test.body",
    subject: "subject",
    actor: "human",
    entry: "test",
    payloadText: '{"n":1}',
    evidenceText: null,
    ...overrides,
  };
}

/** Run fn in a write transaction on the handle's journal.db connection, the same one used by store.append. Commit on success; roll back if fn throws. */
function inTx<T>(store: Store, fn: (tx: WriteTx) => T): T {
  return asHandle(store).run((ctx) => withStoreWriteTx(ctx, fn));
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Snapshot the events and requires counts, to detect writes during failures. */
function snapshot(db: DatabaseSync) {
  return {
    rows: Number(db.prepare("SELECT count(*) AS n FROM events").get()?.n),
    requires: Number(db.prepare("SELECT count(*) AS n FROM requires").get()?.n),
  };
}

// The receipt names the stored event: its seq, from 1, and the injected time. The stored row holds the body as given,
// the payload encoded by encodePayload. Seqs count across every scope, tier and stream, in append order.
test("append writes one event and returns its seq and time", (t) => {
  const home = newStore(tempDir(t));
  const clock = { ms: T };
  const store = openAt(t, home, clock);
  const db = openJournal(t, home);

  const first = store.append(event({ payload: { b: 2, a: [1, "中"] }, evidence: { why: "test" } }));
  assert.deepEqual(first, { seq: 1, atMs: T });
  const [row] = allRows(db);
  assert.ok(row !== undefined);
  assert.equal(row.seq, 1);
  assert.equal(row.at_ms, T);
  assert.equal(row.payload, '{"b":2,"a":[1,"中"]}');
  assert.equal(row.payload, encodePayload({ b: 2, a: [1, "中"] }));
  assert.equal(row.evidence, '{"why":"test"}');
  assert.deepEqual(
    [row.scope, row.tier, row.stream, row.kind, row.actor, row.entry, row.subject],
    ["user", "open", "registry", "test.event", "human", "test", "subject"],
  );

  clock.ms = T + 5;
  assert.deepEqual(store.append(event({ subject: "other" })), { seq: 2, atMs: T + 5 });
  const others = [
    store.append(event({ tier: "personal" })),
    store.append(event({ stream: "trace" })),
    store.append(event({ scope: "agent:helper" })),
  ];
  assert.deepEqual(
    others.map((receipt) => receipt.seq),
    [3, 4, 5],
  );
  assertSeqsContiguous(allRows(db));
});

// A missing required blob fails with MissingBlob before writing. Once the blob is stored,
// the same append succeeds and the requires rows match the payload.
test("append refuses an event whose required blob is absent", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const db = openJournal(t, home);
  const needed = Buffer.from("needed");
  const neededHash = sha256Hex(needed);
  const before = snapshot(db);
  throwsStoreError(() => store.append(event({ requires: [neededHash] })), "MissingBlob", { blob: neededHash });
  assert.deepEqual(snapshot(db), before);

  // If either of two blobs is missing, report the missing one.
  assert.equal(store.blobs.put(needed), neededHash);
  const absent = sha256Hex("absent");
  throwsStoreError(() => store.append(event({ requires: [neededHash, absent] })), "MissingBlob", { blob: absent });
  assert.deepEqual(snapshot(db), before);

  assert.equal(store.blobs.put(Buffer.from("absent")), absent);
  const sorted = [neededHash, absent].sort();
  const receipt = store.append(event({ requires: [neededHash, absent, neededHash] }));
  const [row] = allRows(db);
  assert.equal(row?.payload, JSON.stringify({ n: 1, requires: sorted }));
  assert.deepEqual(requiresOf(db, receipt.seq), sorted);
});

// The time of an append is information only: a wall clock set back gives an earlier at_ms, and the seq still grows.
// A time that is not a non-negative safe integer fails with InvalidEvent and writes nothing.
test("a wall clock set back changes the time, never the order", (t) => {
  const home = newStore(tempDir(t));
  const clock = { ms: T };
  const store = openAt(t, home, clock);
  const db = openJournal(t, home);
  assert.deepEqual(store.append(event()), { seq: 1, atMs: T });
  clock.ms = T - 60_000; // Move the wall clock back one minute.
  assert.deepEqual(store.append(event()), { seq: 2, atMs: T - 60_000 });
  assert.deepEqual(
    allRows(db).map((row) => [row.seq, row.at_ms]),
    [
      [1, T],
      [2, T - 60_000],
    ],
  );

  const before = snapshot(db);
  for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    clock.ms = bad;
    throwsStoreError(() => store.append(event()), "InvalidEvent");
  }
  assert.deepEqual(snapshot(db), before);
});

// No kind is special: redact and refuse, which format v1 reserved for control events, land as ordinary events of an
// unknown kind on the registry stream; on the library stream their subject must be a document id like any other.
test("redact and refuse are ordinary kinds", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const db = openJournal(t, home);
  for (const kind of ["redact", "refuse"]) {
    throwsStoreError(() => store.append(event({ kind, stream: "library", subject: "not-a-document" })), "InvalidEvent");
    store.append(event({ kind, payload: { target: "anything" } }));
  }
  assert.deepEqual(
    allRows(db).map((row) => row.kind),
    ["redact", "refuse"],
  );
});

// For library events, subject must be a document ID with the same tier as the event. A malformed or
// mismatched ID, including the retired memory-item form, fails with InvalidEvent without writing. Registry and trace
// events are exempt.
test("an event whose tier differs from its object id is refused", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const db = openJournal(t, home);
  const openDoc = newDocId("open");
  const personalDoc = newDocId("personal");
  const refused: Partial<AppendInput>[] = [
    { stream: "library", tier: "open", subject: personalDoc },
    { stream: "library", tier: "sensitive", subject: personalDoc },
    { stream: "library", tier: "personal", subject: `${personalDoc}x` },
    { stream: "library", tier: "open", subject: "not-an-id" },
    { stream: "library", tier: "open", subject: newProjectId() },
    { stream: "library", tier: "open", subject: `mo_${"A".repeat(22)}` },
  ];
  for (const overrides of refused) {
    throwsStoreError(() => store.append(event(overrides)), "InvalidEvent");
  }
  assert.deepEqual(snapshot(db).rows, 0);

  const accepted: Partial<AppendInput>[] = [
    { stream: "library", tier: "open", subject: openDoc },
    { stream: "library", tier: "personal", subject: personalDoc },
    { stream: "registry", tier: "sensitive", subject: openDoc },
    { stream: "trace", tier: "personal", subject: "anything" },
  ];
  for (const overrides of accepted) store.append(event(overrides));
  assert.equal(snapshot(db).rows, accepted.length);
});

// Validate the plain input object and each field. Callers do not supply the seq or the time.
// Payload must be an object without its own requires key; requires takes a list of blob hashes.
// encodeJson enforces the 1 MiB payload and 256 KiB evidence limits. Invalid input fails with InvalidEvent and writes nothing.
// Accept unknown kinds so older versions can store new event types.
test("append checks every field of its input before it writes anything", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const db = openJournal(t, home);
  const before = snapshot(db);
  const good = event();
  class Payload {
    n = 1;
  }
  const badInputs: [string, unknown][] = [
    ["null input", null],
    ["string input", "event"],
    ["array input", []],
    ["class instance input", Object.assign(new Payload(), good)],
    ["unknown field class", { ...good, class: "core" }],
    ["unknown field seq", { ...good, seq: 1 }],
    ["unknown field atMs", { ...good, atMs: 1 }],
    ["symbol key", { ...good, [Symbol("x")]: 1 }],
    ["missing scope", { ...good, scope: undefined }],
    ["bad scope", { ...good, scope: "users" }],
    ["bad project scope", { ...good, scope: "project:p_short" }],
    ["bad agent scope", { ...good, scope: "agent:Bad" }],
    ["bad tier", { ...good, tier: "secret" }],
    ["bad stream", { ...good, stream: "notes" }],
    ["retired memory stream", { ...good, stream: "memory", subject: `mo_${"A".repeat(22)}` }],
    ["bad kind", { ...good, kind: "Bad" }],
    ["kind starting with a digit", { ...good, kind: "1x" }],
    ["empty kind", { ...good, kind: "" }],
    ["long kind", { ...good, kind: `k${"x".repeat(63)}` }],
    ["subject not a string", { ...good, subject: 5 }],
    ["subject with U+0000", { ...good, subject: "a\u0000b" }],
    ["subject with a lone surrogate", { ...good, subject: "\ud800" }],
    ["subject over 1024 bytes", { ...good, subject: "中".repeat(342) }],
    ["bad actor", { ...good, actor: "robot" }],
    ["bad agent actor", { ...good, actor: "agent:" }],
    ["bad system actor", { ...good, actor: "system:Bad" }],
    ["bad entry", { ...good, entry: "Cli" }],
    ["long entry", { ...good, entry: `e${"x".repeat(31)}` }],
    ["missing payload", { ...good, payload: undefined }],
    ["null payload", { ...good, payload: null }],
    ["array payload", { ...good, payload: [] }],
    ["payload with requires", { ...good, payload: { requires: [] } }],
    ["payload with undefined", { ...good, payload: { a: undefined } }],
    ["payload with a Date", { ...good, payload: { d: new Date(0) } }],
    ["payload with NaN", { ...good, payload: { n: Number.NaN } }],
    ["payload with -0", { ...good, payload: { n: -0 } }],
    ["payload over 1 MiB", { ...good, payload: { s: "x".repeat(PAYLOAD_MAX_BYTES) } }],
    ["null evidence", { ...good, evidence: null }],
    ["array evidence", { ...good, evidence: [] }],
    ["evidence over 256 KiB", { ...good, evidence: { s: "x".repeat(256 * 1024) } }],
    ["requires not an array", { ...good, requires: "abc" }],
    ["requires with a bad hash", { ...good, requires: ["xyz"] }],
    ["requires with an upper-case hash", { ...good, requires: [sha256Hex("x").toUpperCase()] }],
  ];
  for (const [name, input] of badInputs) {
    const error = throwsStoreError(() => store.append(input as AppendInput), "InvalidEvent");
    assert.ok(error.message.length > 0, name);
  }
  assert.deepEqual(snapshot(db), before);

  // Accept unknown kinds, a 63-character kind, a 31-character entry, a 1,024-byte subject, and empty payload and evidence objects.
  store.append(event({ kind: "future.kind_v2" }));
  store.append(event({ kind: `k${"x".repeat(62)}`, entry: `e${"x".repeat(30)}`, subject: "s".repeat(1024) }));
  store.append(event({ payload: {}, evidence: {}, actor: "agent:helper.bot" }));
  assert.equal(snapshot(db).rows, 3);
  assert.equal(allRows(db).at(-1)?.evidence, "{}");

  // A closed handle fails with Closed before append runs.
  store.close();
  throwsStoreError(() => store.append(event()), "Closed");
});

// appendBodyInTx preserves the encoded payload and evidence byte for byte and populates requires from the payload.
// It still validates JSON objects, the requires shape, blob presence, and field formats.
// InvalidEvent or MissingBlob leaves the store unchanged. A missing or invalid write transaction is an internal error.
test("appendBodyInTx appends the given text byte for byte and checks it", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const db = openJournal(t, home);
  const [h1, h2] = [store.blobs.put(Buffer.from("one")), store.blobs.put(Buffer.from("two"))].sort() as [
    string,
    string,
  ];
  const payloadText = ` { "b" : 1,"a":[ 1,2 ] , "requires":["${h1}", "${h2}"] } `;
  const evidenceText = '{"k":"中文 \\u00e9","z":null}';
  const receipt = inTx(store, (tx) => appendBodyInTx(tx, body({ payloadText, evidenceText })));
  const [row] = allRows(db);
  assert.ok(row !== undefined);
  assert.equal(row.payload, payloadText);
  assert.equal(row.evidence, evidenceText);
  assert.deepEqual(requiresOf(db, receipt.seq), [h1, h2]);
  assert.deepEqual(requiresOf(db, receipt.seq), requiredBlobs(payloadText));

  const before = snapshot(db);
  const deep = `{"a":${"[".repeat(MAX_JSON_DEPTH)}${"]".repeat(MAX_JSON_DEPTH)}}`;
  const refused: [string, Partial<EventBody>, "InvalidEvent" | "MissingBlob"][] = [
    ["payload is not JSON", { payloadText: "{" }, "InvalidEvent"],
    ["payload is an array", { payloadText: "[]" }, "InvalidEvent"],
    ["payload is a string", { payloadText: '"x"' }, "InvalidEvent"],
    ["evidence is null JSON", { evidenceText: "null" }, "InvalidEvent"],
    ["evidence is not JSON", { evidenceText: "{,}" }, "InvalidEvent"],
    ["requires not sorted", { payloadText: `{"requires":["${h2}","${h1}"]}` }, "InvalidEvent"],
    ["requires empty", { payloadText: '{"requires":[]}' }, "InvalidEvent"],
    ["requires a missing blob", { payloadText: `{"requires":["${sha256Hex("missing")}"]}` }, "MissingBlob"],
    ["payload nested too deeply", { payloadText: deep }, "InvalidEvent"],
    [
      "text outside SQLite's JSON limit",
      { payloadText: `{"a":${"[".repeat(1001)}0${"]".repeat(1001)},"a":0}` },
      "InvalidEvent",
    ],
    ["evidence nested too deeply", { evidenceText: deep }, "InvalidEvent"],
    ["evidence over 256 KiB", { evidenceText: `{"s":"${"x".repeat(EVIDENCE_MAX_BYTES)}"}` }, "InvalidEvent"],
    ["payload over 1 MiB", { payloadText: `{"s":"${"x".repeat(PAYLOAD_MAX_BYTES)}"}` }, "InvalidEvent"],
    ["payload with a lone surrogate", { payloadText: '{"s":"\ud800"}' }, "InvalidEvent"],
    ["bad stream", { stream: "notes" as EventBody["stream"] }, "InvalidEvent"],
    ["bad scope", { scope: "users" }, "InvalidEvent"],
    ["bad kind", { kind: "Bad" }, "InvalidEvent"],
    ["bad actor", { actor: "robot" }, "InvalidEvent"],
    ["payload text not a string", { payloadText: undefined as unknown as string }, "InvalidEvent"],
  ];
  const finished = inTx(store, (tx) => {
    for (const [name, overrides, code] of refused) {
      throwsStoreError(() => appendBodyInTx(tx, body(overrides)), code);
      assert.equal(tx.hasAppended(), false, name);
    }
    return tx;
  });
  assert.throws(() => appendBodyInTx(finished, body()), InternalError);
  assert.throws(() => appendBodyInTx({} as WriteTx, body()), InternalError);
  assert.deepEqual(snapshot(db), before);
});

test("a caught requires insert failure rolls back only that append", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const db = openJournal(t, home);
  const requires = ["first", "second"].map((value) => store.blobs.put(Buffer.from(value)));
  inTx(store, (tx) => {
    appendInTx(tx, event({ subject: "before" }));
    tx.db.exec(`CREATE TEMP TRIGGER refuse_second BEFORE INSERT ON requires
      WHEN EXISTS (SELECT 1 FROM requires WHERE seq = NEW.seq)
      BEGIN SELECT RAISE(ABORT, 'second blob refused'); END`);
    assert.throws(() => appendInTx(tx, event({ subject: "failed", requires })), /second blob refused/);
    appendInTx(tx, event({ subject: "after" }));
  });
  assert.deepEqual(
    allRows(db).map((row) => [row.seq, row.subject]),
    [
      [1, "before"],
      [2, "after"],
    ],
  );
  assert.equal(snapshot(db).requires, 0);
});

// A transaction flag prevents projection after the first append. It starts false, stays false after validation fails,
// becomes true after a successful appendInTx, and resets with each new transaction.
test("a write transaction records that it has appended", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const states: boolean[] = [];
  inTx(store, (tx) => {
    states.push(tx.hasAppended());
    throwsStoreError(() => appendInTx(tx, event({ kind: "Bad" })), "InvalidEvent");
    states.push(tx.hasAppended());
    appendInTx(tx, event());
    states.push(tx.hasAppended());
    appendInTx(tx, event());
    states.push(tx.hasAppended());
  });
  inTx(store, (tx) => {
    states.push(tx.hasAppended());
    appendBodyInTx(tx, body());
    states.push(tx.hasAppended());
  });
  assert.deepEqual(states, [false, false, true, true, false, true]);
});

// Multiple appendInTx calls in one transaction get consecutive seqs even before commit. Rollback must leave no events.
// Alternating between handles in one process also catches a cached position that would repeat a seq.
test("several appends in one write transaction follow each other", (t) => {
  const home = newStore(tempDir(t));
  const clock = { ms: T };
  const store = openAt(t, home, clock);
  const db = openJournal(t, home);
  const receipts = inTx(store, (tx) => [
    appendInTx(tx, event()),
    appendInTx(tx, event({ subject: "two" })),
    appendInTx(tx, event({ tier: "sensitive" })),
    appendInTx(tx, event({ subject: "three" })),
  ]);
  assert.deepEqual(
    receipts.map((receipt) => receipt.seq),
    [1, 2, 3, 4],
  );

  const before = snapshot(db);
  assert.throws(
    () =>
      inTx(store, (tx) => {
        appendInTx(tx, event());
        appendInTx(tx, event());
        throw new Error("roll back");
      }),
    /roll back/,
  );
  assert.deepEqual(snapshot(db), before);

  const other = openAt(t, home, clock);
  const interleaved = [store, other, store, other].map((handle) => handle.append(event()).seq);
  assert.deepEqual(interleaved, [5, 6, 7, 8]);
  assertSeqsContiguous(allRows(db));
});

// A separate BEGIN IMMEDIATE holds the journal write lock. Append waits up to 5 seconds, then fails with Busy without writing.
// A fresh append succeeds once the other connection releases the lock.
test("append reports Busy after waiting 5000 ms for the write lock", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const holder = openJournal(t, home);
  const before = snapshot(holder);
  holder.exec("BEGIN IMMEDIATE");
  const started = Date.now();
  try {
    throwsStoreError(() => store.append(event()), "Busy");
  } finally {
    holder.exec("ROLLBACK");
  }
  const waited = Date.now() - started;
  assert.ok(waited >= 4500, `append gave up after ${waited} ms`);
  assert.deepEqual(snapshot(holder), before);
  assert.equal(store.append(event()).seq, 1);
});

// Use real appends to verify that requires keeps referenced blobs out of unreferenced while leaving unreferenced blobs visible.
test("blobs required by an appended event are no longer unreferenced", (t) => {
  const home = newStore(tempDir(t));
  const store = openAt(t, home, { ms: T });
  const [a, b, c] = ["a", "b", "c"].map((text) => store.blobs.put(Buffer.from(text))) as [string, string, string];
  store.append(event({ requires: [a] }));
  store.append(event({ requires: [c, a] }));
  assert.deepEqual(store.blobs.unreferenced(), [b]);
});

/** Run a child that appends three events, then crashes at crashAt on the fourth. Return its exit code and stdout lines. */
function crashInChild(home: string, crashAt: string) {
  const options = { tag: "c", count: 4, scope: "user", tier: "open", stream: "registry", crashAt, crashAfter: 3 };
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== CRASH_ENV));
  const result = spawnSync(process.execPath, [join(fixtures, "appender.ts"), home, JSON.stringify(options)], {
    env,
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, result.stderr);
  return {
    status: result.status,
    lines: result.stdout.split("\n").filter((line) => line !== ""),
    stderr: result.stderr,
  };
}

// At append.inserted the fourth event is uncommitted; only three events survive.
// At append.committed all four survive, even though the caller never saw the fourth receipt.
// Both cases keep the acknowledged events at their seqs and times, and the next append takes the next seq.
test("an append killed before or after its commit keeps every committed event", (t) => {
  const parent = tempDir(t);
  for (const [point, kept] of [
    ["append.inserted", 3],
    ["append.committed", 4],
  ] as const) {
    const home = newStore(parent, point);
    const child = crashInChild(home, point);
    assert.equal(child.status, 137, `${point}: ${child.stderr}`);
    const appended = child.lines.filter((line) => line.startsWith("appended "));
    assert.deepEqual(child.lines, ["ready", ...appended], point);
    assert.equal(appended.length, 3, point);

    const store = openAt(t, home, { ms: T });
    const db = openJournal(t, home);
    const rows = allRows(db);
    assert.equal(rows.length, kept, point);
    assertSeqsContiguous(rows, point);
    for (const line of appended) {
      const [, , i, seq, atMs] = line.split(" ");
      const row = rows.find((candidate) => candidate.seq === Number(seq));
      assert.equal(row?.at_ms, Number(atMs), point);
      assert.equal(row?.subject, `c-${i}`, point);
    }
    const next = store.append(event());
    assert.equal(next.seq, kept + 1, point);
    assertSeqsContiguous(allRows(db), point);
  }
});
