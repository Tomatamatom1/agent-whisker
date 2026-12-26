// Test shared locks, yielding, exclusive derived-store rebuilds, and the layout probe.
// Child processes have deadlines and are reaped at teardown.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { withMaintenance } from "../../packages/core/src/barrier.ts";
import { newProjectId } from "../../packages/core/src/ids.ts";
import { probeStore, rebuildDerived } from "../../packages/core/src/recovery.ts";
import { asHandle, openStore } from "../../packages/core/src/store.ts";
import { homeListing, readAllViews, readJournal, registryEvent, withStore } from "./evidence-helpers.ts";
import { observersFor } from "./observer-helpers.ts";
import { dumpState } from "./state-helpers.ts";
import {
  exclusiveAvailable,
  newStore,
  requestFiles,
  sleep,
  startChild,
  tempDir,
  throwsStoreError,
  writeRequest,
} from "./store-helpers.ts";

type MaintainerResult =
  | { ok: true; start: number; end: number; sawPeer: boolean; request: string }
  | { ok: false; code: string };

function lastJson(lines: readonly string[]): MaintainerResult {
  const last = lines.at(-1);
  assert.ok(last !== undefined, "the maintainer printed nothing");
  return JSON.parse(last) as MaintainerResult;
}

// Maintenance waits for an open store to release its shared lock. An idle handle polls for requests every two seconds,
// then closes its connections and releases the lock so maintenance can proceed before its deadline.
test("maintenance waits for an idle handle to yield", async (t) => {
  const home = newStore(tempDir(t));
  const holder = startChild(t, "store-holder.ts", [home, "yield", "20000"]);
  await holder.waitForLine((line) => line === "opened", 10_000);
  // Verify the child really holds a shared lock: an exclusive lock is unavailable.
  assert.equal(exclusiveAvailable(home), false);

  const started = Date.now();
  let ranAt = 0;
  const result = withMaintenance(
    home,
    (ctx) => {
      ranAt = Date.now();
      // While fn runs, the request file remains and no other connection can acquire the exclusive lock.
      assert.equal(exclusiveAvailable(home), false);
      assert.deepEqual(requestFiles(home), [basename(ctx.requestFile)]);
      return "ran";
    },
    { deadlineMs: 10_000 },
  );
  assert.equal(result, "ran");
  // Yielding should take just over one two-second poll interval at most, well within the deadline.
  assert.ok(ranAt - started < 5_000, `waited ${ranAt - started} ms`);

  // The child reports that its handle yielded, but the process itself is still alive.
  await holder.waitForLine((line) => line === "status yielded", 5_000);
  assert.equal(holder.alive(), true);
  // Maintenance removes its own request and releases the lock on completion.
  assert.deepEqual(requestFiles(home), []);
  assert.equal(exclusiveAvailable(home), true);
});

// If the holder never yields, maintenance reaches its deadline, reports BarrierTimeout, and removes its own request file.
test("maintenance gives up at its deadline", async (t) => {
  const home = newStore(tempDir(t));
  const holder = startChild(t, "store-holder.ts", [home, "no-yield", "20000"]);
  await holder.waitForLine((line) => line === "opened", 10_000);

  let called = false;
  const started = Date.now();
  throwsStoreError(
    () =>
      withMaintenance(
        home,
        () => {
          called = true;
        },
        { deadlineMs: 1_500 },
      ),
    "BarrierTimeout",
  );
  const waited = Date.now() - started;
  assert.equal(called, false);
  assert.ok(waited >= 1_500, `gave up after ${waited} ms`);
  assert.ok(waited < 3_000, `gave up after ${waited} ms`);
  assert.deepEqual(requestFiles(home), []);

  // With yieldCheck disabled, the holder still has its shared lock.
  assert.equal(holder.alive(), true);
  assert.equal(exclusiveAvailable(home), false);
  assert.equal(
    holder.lines.some((line) => line.startsWith("status")),
    false,
  );
  // Killing the holder makes the exclusive lock immediately available.
  holder.proc.kill("SIGKILL");
  await holder.exited;
  assert.equal(exclusiveAvailable(home), true);
});

// Concurrent maintainers create separate requests and run in exclusive-lock order. The child in the first case holds its lock until it sees
// the parent maintainer's request, then releases it; the callback intervals must not overlap. In the second case, all three children
// start together and must finish without any pair of maintenance intervals overlapping.
test("two maintainers run one after the other", async (t) => {
  const home = newStore(tempDir(t));

  const first = startChild(t, "maintainer.ts", [home, "300", "10000", "peer"]);
  await first.waitForLine((line) => line === "holding", 10_000);
  let mine = { start: 0, end: 0, request: "" };
  withMaintenance(
    home,
    (ctx) => {
      mine = { start: Date.now(), end: 0, request: basename(ctx.requestFile) };
      mine.end = Date.now();
    },
    { deadlineMs: 15_000 },
  );
  await first.exited;
  const theirs = lastJson(first.lines);
  assert.ok(theirs.ok, JSON.stringify(theirs));
  assert.equal(theirs.sawPeer, true, "the first maintainer never saw the second one's request file");
  assert.notEqual(theirs.request, mine.request);
  assert.ok(theirs.end <= mine.start, `overlap: first ${theirs.start}..${theirs.end}, second ${mine.start}`);

  const racers = [0, 1, 2].map(() => startChild(t, "maintainer.ts", [home, "300", "15000", "alone"]));
  await Promise.all(racers.map((child) => child.exited));
  const runs = racers.map((child) => lastJson(child.lines));
  const spans: { start: number; end: number }[] = [];
  for (const run of runs) {
    assert.ok(run.ok, JSON.stringify(run));
    spans.push({ start: run.start, end: run.end });
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    const before = spans[i - 1];
    const after = spans[i];
    assert.ok(before !== undefined && after !== undefined);
    assert.ok(before.end <= after.start, `overlap: ${JSON.stringify(spans)}`);
  }
  assert.equal(new Set(runs.map((run) => (run.ok ? run.request : ""))).size, 3);
  assert.deepEqual(requestFiles(home), []);
  assert.equal(exclusiveAvailable(home), true);
});

// A .req file is valid if updated within 30 seconds. Stale files are treated as abandoned.
// Only the modification time matters: an old request with a live PID is ignored, and a fresh request with a nonexistent PID blocks.
test("a stale request left by a dead maintainer is ignored", (t) => {
  const home = newStore(tempDir(t));
  const stale = writeRequest(home, 60_000, process.pid);

  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  // The handle's pre-call check ignores the stale request too.
  assert.equal(
    asHandle(store).run(() => "used"),
    "used",
  );
  store.close();
  // Any observer can remove a stale request; openStore does so on open.
  assert.equal(existsSync(stale), false);

  // A fresh request blocks opening even with a nonexistent PID.
  const fresh = writeRequest(home, 0, 2 ** 31 - 1);
  throwsStoreError(() => openStore({ observers: observersFor(t), home }), "MaintenanceInProgress");
  // A request last updated 29 seconds ago is still valid.
  rmSync(fresh);
  writeRequest(home, 29_000);
  throwsStoreError(() => openStore({ observers: observersFor(t), home }), "MaintenanceInProgress");
});

// A yielding handle remains unusable until the caller opens a new one. Pre-call checks close the handle, release its shared lock,
// and report MaintenanceInProgress from then on, even after the request disappears. A user-closed handle reports Closed instead.
// The idle timer also yields, but waits for an in-flight call to finish before closing the handle.
test("a handle that yielded cannot be used again", async (t) => {
  const home = newStore(tempDir(t));

  // The pre-call check yields the handle.
  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  const handle = asHandle(store);
  assert.equal(
    handle.run(({ journal }) => journal.prepare("SELECT count(*) AS n FROM events").get()?.n),
    0,
  );
  assert.equal(exclusiveAvailable(home), false);
  const request = writeRequest(home);
  let called = false;
  throwsStoreError(
    () =>
      handle.run(() => {
        called = true;
      }),
    "MaintenanceInProgress",
  );
  assert.equal(called, false);
  assert.equal(handle.status, "yielded");
  assert.equal(exclusiveAvailable(home), true);
  rmSync(request);
  throwsStoreError(() => handle.run(() => 1), "MaintenanceInProgress");
  store.close();
  throwsStoreError(() => handle.run(() => 1), "MaintenanceInProgress");

  // A user-closed handle reports Closed, and repeated close calls do nothing.
  const closed = openStore({ observers: observersFor(t), home, yieldCheck: false });
  closed.close();
  closed.close();
  assert.equal(asHandle(closed).status, "closed");
  throwsStoreError(() => asHandle(closed).run(() => 1), "Closed");
  assert.equal(exclusiveAvailable(home), true);

  // An idle handle yields on its two-second timer.
  const idle = openStore({ observers: observersFor(t), home });
  assert.equal(exclusiveAvailable(home), false);
  const second = writeRequest(home);
  for (let i = 0; i < 40 && asHandle(idle).status === "open"; i++) await sleep(100);
  assert.equal(asHandle(idle).status, "yielded");
  assert.equal(exclusiveAvailable(home), true);
  throwsStoreError(() => asHandle(idle).run(() => 1), "MaintenanceInProgress");
  rmSync(second);

  // If the timer fires during a call, the call returns normally before the handle yields.
  const busy = openStore({ observers: observersFor(t), home, yieldCheck: false });
  const busyHandle = asHandle(busy);
  const value = busyHandle.run(({ journal }) => {
    writeRequest(home);
    busyHandle.yieldCheckTick();
    // The connection is still usable and the shared lock is still held.
    assert.equal(busyHandle.status, "open");
    assert.equal(exclusiveAvailable(home), false);
    return journal.prepare("SELECT count(*) AS n FROM meta").get()?.n;
  });
  assert.equal(value, 3, "device_id, created_ms and journal_id");
  assert.equal(busyHandle.status, "yielded");
  assert.equal(exclusiveAvailable(home), true);
  throwsStoreError(() => busyHandle.run(() => 1), "MaintenanceInProgress");
});

// Two children and the parent can open the store with shared locks. After killing the children and closing the parent's handle,
// the exclusive lock is available immediately.
test("several processes hold the shared lock at once and a killed holder frees it", async (t) => {
  const home = newStore(tempDir(t));
  const a = startChild(t, "store-holder.ts", [home, "no-yield", "20000"]);
  const b = startChild(t, "store-holder.ts", [home, "no-yield", "20000"]);
  await Promise.all([a, b].map((child) => child.waitForLine((line) => line === "opened", 10_000)));
  const mine = openStore({ observers: observersFor(t), home, yieldCheck: false });
  assert.equal(exclusiveAvailable(home), false);
  a.proc.kill("SIGKILL");
  await a.exited;
  assert.equal(exclusiveAvailable(home), false);
  mine.close();
  assert.equal(exclusiveAvailable(home), false);
  b.proc.kill("SIGKILL");
  await b.exited;
  assert.equal(exclusiveAvailable(home), true);
  // An exclusive lock alone makes openStore report MaintenanceInProgress. Remove the request file in the callback to emulate an opener
  // that did not see it. SQLite file locks also conflict between connections in one process, so no child is needed.
  // Cleanup tolerates the already removed request.
  withMaintenance(home, (ctx) => {
    rmSync(ctx.requestFile);
    throwsStoreError(() => openStore({ observers: observersFor(t), home }), "MaintenanceInProgress");
  });
  assert.equal(exclusiveAvailable(home), true);
  openStore({ observers: observersFor(t), home, yieldCheck: false }).close();
});

// Always remove our request and release the lock. If fn throws, rethrow the original error after cleanup.
test("withMaintenance cleans up after fn returns or throws", (t) => {
  const home = newStore(tempDir(t));
  let called = false;
  withMaintenance(home, () => {
    called = true;
  });
  assert.equal(called, true);
  assert.deepEqual(requestFiles(home), []);
  assert.equal(exclusiveAvailable(home), true);

  assert.throws(
    () =>
      withMaintenance(home, () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.deepEqual(requestFiles(home), []);
  assert.equal(exclusiveAvailable(home), true);
});

// While waiting for the lock, maintenance refreshes its request every five seconds so it never goes stale.
// Give a maintainer 6.5 seconds against a holder that won't yield and check that its request's mtime advances after five seconds.
test("a waiting maintainer refreshes its request file every 5 seconds", async (t) => {
  const home = newStore(tempDir(t));
  const holder = startChild(t, "store-holder.ts", [home, "no-yield", "20000"]);
  await holder.waitForLine((line) => line === "opened", 10_000);
  const maintainer = startChild(t, "maintainer.ts", [home, "0", "6500", "alone"]);
  let name: string | undefined;
  for (let i = 0; i < 100 && name === undefined; i++) {
    name = requestFiles(home)[0];
    if (name === undefined) await sleep(20);
  }
  assert.ok(name !== undefined, "the maintainer never created its request file");
  const path = join(home, "maintenance", name);
  const created = statSync(path).mtimeMs;
  await sleep(5_600);
  const refreshed = statSync(path).mtimeMs;
  assert.ok(refreshed - created >= 4_500, `mtime moved by ${refreshed - created} ms`);
  await maintainer.exited;
  assert.deepEqual(lastJson(maintainer.lines), { ok: false, code: "BarrierTimeout" });
  assert.equal(existsSync(path), false);
});

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

/** Return a file's SHA-256 as hex. */
function fileDigest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// An active writer must yield before maintenance can replace journal.db, then reopen before resuming.
// The old file must remain byte-for-byte unchanged with no WAL or SHM sidecars, and must contain exactly the commits acknowledged before replacement.
// Later commits go to the new file. A connection that survived the barrier would write to the old inode and change its digest.
test("no commit lands in a replaced file", async (t) => {
  const home = newStore(tempDir(t));
  const truth = join(home, "truth");
  const replaced = join(truth, "journal.replaced.db");
  const writer = startChild(t, "writer-loop.ts", [home, "5"], { lifetimeMs: 45_000 });
  const firstHandle = () => writer.lines.filter((line) => line.startsWith("appended 1 ")).length;
  for (let i = 0; i < 500 && firstHandle() < 3; i++) await sleep(20);
  assert.ok(firstHandle() >= 3, `the writer did not get going: ${writer.stderr()}`);

  let swapped: string[] = [];
  let digest = "";
  withMaintenance(
    home,
    () => {
      // The exclusive lock confirms the writer has yielded and no other connection has journal.db open. Read its events and swap in a copy.
      const next = join(truth, "journal.next.db");
      const db = new DatabaseSync(join(truth, "journal.db"), { timeout: 0 });
      try {
        swapped = db
          .prepare("SELECT seq, subject FROM events ORDER BY seq")
          .all()
          .map((row) => `${row.seq} ${row.subject}`);
        db.prepare("VACUUM INTO ?").run(next);
      } finally {
        db.close();
      }
      // Closing the last connection checkpoints the WAL, so only journal.db needs replacing.
      assert.deepEqual(
        readdirSync(truth).filter((name) => name.startsWith("journal.db")),
        ["journal.db"],
      );
      renameSync(join(truth, "journal.db"), replaced);
      renameSync(next, join(truth, "journal.db"));
      digest = fileDigest(replaced);
    },
    { deadlineMs: 15_000 },
  );

  const { code } = await writer.exited;
  assert.equal(code, 0, writer.stderr());
  const appended = writer.lines
    .filter((line) => line.startsWith("appended "))
    .map((line) => {
      const [, handle, seq, subject] = line.split(" ");
      return { handle: Number(handle), event: `${seq} ${subject}` };
    });
  const before = appended.filter((entry) => entry.handle === 1);
  const after = appended.filter((entry) => entry.handle > 1);

  // Check both the displaced file and its replacement before inspecting the writer's receipts.
  assert.equal(fileDigest(replaced), digest);
  assert.deepEqual(
    readdirSync(truth).filter((name) => name.startsWith("journal.replaced")),
    ["journal.replaced.db"],
  );
  assert.deepEqual(
    before.map((entry) => entry.event),
    swapped,
  );
  const current = readJournal(home, (db) =>
    db
      .prepare("SELECT seq, subject FROM events ORDER BY seq")
      .all()
      .map((row) => `${row.seq} ${row.subject}`),
  );
  assert.deepEqual(current, [...swapped, ...after.map((entry) => entry.event)]);

  // Verify the writer yielded between the two runs and made five more commits after replacement.
  const yieldedAt = writer.lines.indexOf("yielded");
  assert.ok(yieldedAt > 0, JSON.stringify(writer.lines));
  assert.equal(after.length, 5);
  assert.ok(writer.lines.findIndex((line) => line.startsWith("appended 2 ")) > yieldedAt);
});

// An unreadable state.db or an invalid identity or integrity check reports Corrupt with details.file set to state.db.
// openStore releases its shared lock and leaves the file alone. rebuildDerived removes the derived store under the maintenance barrier;
// the next state read reconstructs the original state. Exercise both invalid SQLite bytes and a changed application_id.
test("a corrupt state.db is reported and rebuildDerived repairs it", (t) => {
  const home = newStore(tempDir(t));
  const scope = `project:${newProjectId()}`;
  withStore(home, (store) => {
    store.append(registryEvent(scope, "open", "project.put", { name: "kept" }));
    store.append(
      registryEvent(scope, "personal", "project.alias", {
        alias: { type: "git", value: "git@host:kept", deviceId: "" },
      }),
    );
  });
  readAllViews(home);
  const good = dumpState(home);
  const state = join(home, "derived", "state.db");
  const corruptions: [string, () => void][] = [
    ["not a database", () => writeFileSync(state, "this is not an SQLite database\n".repeat(64))],
    [
      "wrong identity",
      () => {
        const db = new DatabaseSync(state);
        db.exec("PRAGMA application_id = 7");
        db.close();
      },
    ],
  ];
  for (const [label, corrupt] of corruptions) {
    corrupt();
    throwsStoreError(() => openStore({ observers: observersFor(t), home, yieldCheck: false }), "Corrupt", {
      file: "state.db",
    });
    assert.equal(exclusiveAvailable(home), true, label);
    // openStore leaves the corrupt file untouched.
    assert.ok(existsSync(state), label);

    rebuildDerived({ home });
    assert.deepEqual(readdirSync(join(home, "derived")), [], label);
    assert.equal(
      readdirSync(home).some((name) => name.startsWith("derived.removing-")),
      false,
      label,
    );
    readAllViews(home);
    assert.deepEqual(dumpState(home), good, label);
  }
});

// probeStore checks the layout that exists before the lock (home, maintenance/, store.lock) without opening databases
// or taking locks. The pi extension uses it at session start, where it cannot wait for a lock. A missing entry fails
// with NotAStore naming it; an invalid home fails with InvalidEvent. Probing under an exclusive lock does not wait,
// change the store or leave any locks behind. The child holds its lock until it sees another request, so the test
// does not rely on timing.
test("probeStore checks the layout without opening or locking anything", async (t) => {
  const dir = tempDir(t);
  throwsStoreError(() => probeStore({ home: join(dir, "missing") }), "NotAStore", { missing: "." });
  assert.equal(existsSync(join(dir, "missing")), false, "probing a missing home creates nothing");
  throwsStoreError(() => probeStore({ home: "" }), "InvalidEvent");

  const home = newStore(dir);
  const fresh = homeListing(home);
  assert.equal(probeStore({ home }), undefined);
  assert.deepEqual(homeListing(home), fresh, "probing changes nothing in the store");
  assert.equal(exclusiveAvailable(home), true, "probing holds no lock");

  for (const entry of ["store.lock", "maintenance"]) {
    renameSync(join(home, entry), join(dir, `${entry}.aside`));
    throwsStoreError(() => probeStore({ home }), "NotAStore", { missing: entry });
    renameSync(join(dir, `${entry}.aside`), join(home, entry));
  }

  const maintainer = startChild(t, "maintainer.ts", [home, "0", "10000", "peer"]);
  await maintainer.waitForLine((line) => line === "holding", 10_000);
  assert.equal(exclusiveAvailable(home), false, "the maintainer holds the exclusive lock");
  assert.equal(probeStore({ home }), undefined, "probing does not wait for the maintainer");
  // Release the maintainer, which is waiting for a request other than its own.
  const peer = writeRequest(home);
  await maintainer.exited;
  assert.equal(lastJson(maintainer.lines).ok, true, maintainer.stderr());
  rmSync(peer);
  assert.deepEqual(homeListing(home), fresh);
  assert.equal(exclusiveAvailable(home), true);
});

// recovery/, PENDING.json and quarantine/ mean nothing to a store: openStore, maintenance and probeStore neither
// require nor read them, and leave a stray copy where it is.
test("recovery/, PENDING.json and quarantine/ are neither required nor read", (t) => {
  const home = newStore(tempDir(t));
  mkdirSync(join(home, "recovery"));
  mkdirSync(join(home, "quarantine"));
  const pending = join(home, "recovery", "PENDING.json");
  const text = JSON.stringify({ op: "rebuild-derived", input: {}, generated: {}, stage: "removed" });
  writeFileSync(pending, text);
  probeStore({ home });
  const scope = `project:${newProjectId()}`;
  withStore(home, (store) => store.append(registryEvent(scope, "open", "project.put", { name: "kept" })));
  rebuildDerived({ home });
  readAllViews(home);
  assert.equal(readFileSync(pending, "utf8"), text);
  assert.deepEqual(readdirSync(join(home, "quarantine")), []);
  assert.equal(exclusiveAvailable(home), true);
});
