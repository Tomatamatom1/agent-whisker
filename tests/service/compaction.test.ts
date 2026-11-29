// Checks the compaction step at the end of a service round (compactHalf in service/src/runtime.ts): when it runs,
// what it logs, and how it spaces attempts. Stores are temporary or stubs and data synthetic; every service is stopped.
import assert from "node:assert/strict";
import { appendFileSync, cpSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  type CompactFile,
  type CompactResult,
  type Store,
  StoreError,
  sessionRoots,
} from "../../packages/core/src/index.ts";
import * as service from "../../packages/service/src/index.ts";
import { compactHalf } from "../../packages/service/src/runtime.ts";
import { fixtures, padFreePages, writeRequest } from "../core/store-helpers.ts";
import type { FakeHost } from "../helpers/fake-host.ts";
import { ingest, setup, state, until, withStore } from "./helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MiB = 1024 * 1024;

/** Free pages of a derived database through a fresh read-only connection. */
function freeOf(home: string, file: string): number {
  const db = new DatabaseSync(join(home, "derived", file), { readOnly: true });
  try {
    return Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count);
  } finally {
    db.close();
  }
}

function compactionLines(stderr: readonly string[]): string[] {
  return stderr.filter((line) => line.includes("compact"));
}

/** Nudge and wait for the round to finish, recognised by a new lastRunMs. */
async function nextRound(host: FakeHost, home: string): Promise<void> {
  const before = state(home).lastRunMs;
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.nudgeService(host);
  await until(() => state(home).lastRunMs !== before, "the nudged round");
}

/** An indexed store whose document index has 20 MiB of free pages. */
function indexWithFreePages(env: ReturnType<typeof setup>): void {
  ingest(env.home, "notes");
  withStore(env.home, (store) => store.syncIndex());
  padFreePages(join(env.home, "derived", "index.db"), 20);
}

/** Synthetic sessions at the fake home's default paths, synced, with 20 MiB of free pages in the session index. */
function sessionsWithFreePages(env: ReturnType<typeof setup>): void {
  cpSync(join(fixtures, "sessions", "claude"), join(env.homeDir, ".claude"), { recursive: true });
  withStore(env.home, (store) => store.syncSessions(sessionRoots({}, env.homeDir)));
  padFreePages(join(env.home, "derived", "sessions.db"), 20);
}

// Attempts on one database are spaced by the interval, counted by the host clock: a second round finds new free
// pages and leaves them; a clock that went back, or one past the interval, allows the next attempt.
test("a round compacts an index with enough free space, once per interval", {
  timeout: 60_000,
}, async (t: TestContext) => {
  const env = setup(t);
  indexWithFreePages(env);
  let offset = 0;
  const host = env.host({ now: () => Date.now() + offset });
  const running = env.start(host);
  assert.equal(state(env.home).lastError, null);
  assert.equal(freeOf(env.home, "index.db"), 0);
  const lines = compactionLines(host.stderr);
  assert.equal(lines.length, 1, lines.join(""));
  assert.match(
    lines[0] ?? "",
    /agent-whisker service compacted index\.db: [\d.]+ MiB to [\d.]+ MiB in \d+ ms \(20\.\d MiB free before\)/,
  );

  padFreePages(join(env.home, "derived", "index.db"), 20);
  await nextRound(host, env.home);
  assert.ok(freeOf(env.home, "index.db") > 0, "inside the interval the new free pages stay");
  assert.equal(compactionLines(host.stderr).length, 1);

  offset = -DAY_MS;
  await nextRound(host, env.home);
  assert.equal(freeOf(env.home, "index.db"), 0, "a clock that went back allows another attempt");
  padFreePages(join(env.home, "derived", "index.db"), 20);
  offset = 7 * DAY_MS;
  await nextRound(host, env.home);
  assert.equal(freeOf(env.home, "index.db"), 0, "after the interval the next attempt runs");
  assert.equal(compactionLines(host.stderr).length, 3);
  assert.equal(await running.stop(), "stopped");
});

// A writer holds index.db's write lock during the startup round: compaction gives up, logs nothing and tries again
// next round, which succeeds once the writer is done.
test("a busy index is retried next round without a log line", { timeout: 60_000 }, async (t: TestContext) => {
  const env = setup(t);
  indexWithFreePages(env);
  const writer = new DatabaseSync(join(env.home, "derived", "index.db"));
  t.after(() => {
    if (writer.isOpen) writer.close();
  });
  writer.exec("BEGIN IMMEDIATE");
  const host = env.host();
  const running = env.start(host);
  assert.equal(state(env.home).lastError, null, "a busy compaction does not fail the round");
  assert.ok(freeOf(env.home, "index.db") > 0);
  assert.deepEqual(compactionLines(host.stderr), []);
  writer.exec("ROLLBACK");
  writer.close();
  await nextRound(host, env.home);
  assert.equal(freeOf(env.home, "index.db"), 0);
  assert.equal(compactionLines(host.stderr).length, 1);
  assert.equal(await running.stop(), "stopped");
});

// The round's own index sync and session scan come first: while each runs, the free pages are still there, and
// both databases are compacted in that same round.
test("compaction runs after both syncs of the same round", { timeout: 60_000 }, async (t: TestContext) => {
  const env = setup(t);
  indexWithFreePages(env);
  sessionsWithFreePages(env);
  ingest(env.home, "more");
  const session = join(
    env.homeDir,
    ".claude",
    "projects",
    "-Users-me-bikes",
    "1f0e2d3c-0000-4000-8000-000000000001.jsonl",
  );
  appendFileSync(session, "{}\n");
  const seen: { index?: number; sessions?: number } = {};
  const observers = {
    index: { beforeFinish: () => (seen.index = freeOf(env.home, "index.db")) },
    host: { storeIO: { sessions: { beforeFile: () => (seen.sessions ??= freeOf(env.home, "sessions.db")) } } },
  };
  const host = env.host();
  const running = env.start(host, { observers });
  assert.ok((seen.index ?? 0) > 0 && (seen.sessions ?? 0) > 0, JSON.stringify(seen));
  assert.equal(freeOf(env.home, "index.db"), 0);
  assert.equal(freeOf(env.home, "sessions.db"), 0);
  assert.equal(compactionLines(host.stderr).length, 2);
  assert.equal(await running.stop(), "stopped");
});

// Maintenance asks for the store during the round's session scan. The handle yields at its next call, which is the
// compaction: that ends compaction for the round without an attempt or a line, and the next round compacts.
test("a maintenance request ends the round's compaction quietly", { timeout: 60_000 }, async (t: TestContext) => {
  const env = setup(t);
  indexWithFreePages(env);
  cpSync(join(fixtures, "sessions", "claude"), join(env.homeDir, ".claude"), { recursive: true });
  let requested = false;
  const observers = {
    host: {
      storeIO: {
        sessions: {
          beforeFile: () => {
            if (!requested) writeRequest(env.home);
            requested = true;
          },
        },
      },
    },
  };
  const host = env.host();
  const running = env.start(host, { observers });
  assert.ok(requested);
  assert.equal(state(env.home).lastError, null);
  assert.ok(freeOf(env.home, "index.db") > 0, "the yielded handle compacted nothing");
  assert.deepEqual(compactionLines(host.stderr), []);
  const maintenance = join(env.home, "maintenance");
  for (const name of readdirSync(maintenance)) rmSync(join(maintenance, name));
  await nextRound(host, env.home);
  assert.equal(freeOf(env.home, "index.db"), 0);
  assert.equal(compactionLines(host.stderr).length, 1);
  assert.equal(await running.stop(), "stopped");
});

// A skip or a failure is logged once per interval, not every round: compactHalf records it as an attempt, as it does
// a compaction. A stub store gives the outcomes, since a database above the ceiling, a full disk or a failing VACUUM
// is out of a test's reach; compactHalf calls nothing but compactDerived.
test("a skip or a failure waits a full interval before the next attempt", () => {
  const cases: { file: CompactFile; answer: () => CompactResult; line: RegExp }[] = [
    {
      file: "sessions.db",
      answer: () => ({ file: "sessions.db", status: "too-large", bytes: 200 * MiB, freeBytes: 70 * MiB }),
      line: /^service compaction of sessions\.db skipped: 130\.0 MiB of live data is too large$/,
    },
    {
      file: "index.db",
      answer: () => ({
        file: "index.db",
        status: "low-disk",
        bytes: 60 * MiB,
        freeBytes: 30 * MiB,
        directory: "/synthetic/derived",
        neededBytes: 1084 * MiB,
        availableBytes: 900 * MiB,
      }),
      line: /^service compaction of index\.db skipped: \/synthetic\/derived has 900\.0 MiB free, needs 1084\.0 MiB$/,
    },
    {
      file: "index.db",
      answer: () => {
        throw new StoreError("Corrupt", "synthetic damage");
      },
      line: /^service compaction of index\.db failed: Corrupt: synthetic damage$/,
    },
  ];
  const start = Date.UTC(2026, 4, 1);
  for (const { file, answer, line } of cases) {
    const calls: CompactFile[] = [];
    const stub: Pick<Store, "compactDerived"> = {
      compactDerived: (name) => {
        calls.push(name);
        return answer();
      },
    };
    const store = stub as Store;
    const attempts = new Map();
    const first = compactHalf(store, [file], attempts, start);
    assert.equal(first.length, 1, first.join("\n"));
    assert.match(first[0] ?? "", line);
    for (const later of [60_000, DAY_MS, 7 * DAY_MS - 1]) {
      assert.deepEqual(compactHalf(store, [file], attempts, start + later), [], `${file}, ${later} ms later`);
    }
    assert.deepEqual(calls, [file], `${file}: no attempt inside the interval`);
    assert.equal(compactHalf(store, [file], attempts, start + 7 * DAY_MS).length, 1, "the next interval tries again");
    assert.equal(calls.length, 2);
  }
});
