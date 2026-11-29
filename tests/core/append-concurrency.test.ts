// Verify that concurrent processes can append to the same journal without losing committed events or leaving a gap.
// Each child has a bounded workload and a 60-second kill deadline; teardown waits for any surviving children to exit.
// Read the journal independently. Use child receipts only to identify the commits that must survive unchanged.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openStore } from "../../packages/core/src/store.ts";
import { allRows, assertSeqsContiguous, type JournalRow, openJournal } from "./journal-helpers.ts";
import { type Child, newStore, startChild, tempDir } from "./store-helpers.ts";

/** The events every writer appends share one scope, tier and stream. */
const EVENTS = { scope: "user", tier: "personal", stream: "registry" } as const;

/** A child receipt: "appended <tag> <i> <seq> <atMs>". */
type Receipt = { tag: string; i: number; seq: number; atMs: number };

function receiptsOf(child: Child): Receipt[] {
  return child.lines
    .filter((line) => line.startsWith("appended "))
    .map((line) => {
      const [, tag = "", i, seq, atMs] = line.split(" ");
      return { tag, i: Number(i), seq: Number(seq), atMs: Number(atMs) };
    });
}

/** Start a child that appends count events with payloads { tag, i }; extra supplies other appender options. */
function startWriter(t: TestContext, home: string, tag: string, count: number, extra: Record<string, unknown> = {}) {
  const options = { tag, count, ...EVENTS, ...extra };
  return startChild(t, "appender.ts", [home, JSON.stringify(options)], { lifetimeMs: 60_000 });
}

/**
 * Reopen the store to recover the WAL and run its quick check. Use a separate connection to read the journal and
 * check that its seqs run from 1 without a gap.
 */
function readValidJournal(t: TestContext, home: string, label: string): JournalRow[] {
  openStore({ home, yieldCheck: false }).close();
  const db = openJournal(t, home);
  const rows = allRows(db);
  db.close();
  assertSeqsContiguous(rows, label);
  for (const row of rows) assert.deepEqual([row.scope, row.tier, row.stream], Object.values(EVENTS), label);
  return rows;
}

/** Match each receipt by seq, time and writer payload. */
function assertReceiptsHeld(rows: readonly JournalRow[], receipts: readonly Receipt[], label: string): void {
  for (const receipt of receipts) {
    const row = rows[receipt.seq - 1];
    const at = `${label}: ${receipt.tag} #${receipt.i}`;
    assert.ok(row !== undefined, `${at} is missing`);
    assert.equal(row.seq, receipt.seq, at);
    assert.equal(row.at_ms, receipt.atMs, at);
    assert.deepEqual(JSON.parse(row.payload), { tag: receipt.tag, i: receipt.i }, at);
  }
}

/** Count writer changes between adjacent events in seq order. With no interleaving, this is one less than the number of writers. */
function writerSwitches(rows: readonly JournalRow[]): number {
  let switches = 0;
  let previous: string | undefined;
  for (const row of rows) {
    const tag = (JSON.parse(row.payload) as { tag?: string }).tag;
    if (previous !== undefined && tag !== previous) switches += 1;
    previous = tag;
  }
  return switches;
}

// Four processes wait on one start file, then each append 40 events to the same journal with random 0–3 ms pauses.
// One uses a clock fixed at 1970: its events take that time, which orders nothing, and seqs stay contiguous.
// Verify contiguous seqs, every receipt, and each writer's order.
// Require more writer changes than a serial run would produce so the test proves actual interleaving.
test("concurrent writers keep the journal contiguous and each writer's events in order", async (t) => {
  const parent = tempDir(t);
  const home = newStore(parent);
  const go = join(parent, "go");
  const writers = 4;
  const count = 40;
  const children = Array.from({ length: writers }, (_, k) =>
    startWriter(t, home, `w${k}`, count, { go, pauseMs: 3, ...(k === writers - 1 ? { clockMs: 1_000_000 } : {}) }),
  );
  for (const child of children) await child.waitForLine((line) => line === "ready", 10_000);
  writeFileSync(go, "");
  const results = await Promise.all(children.map((child) => child.exited));
  for (const [k, result] of results.entries()) {
    assert.deepEqual(result, { code: 0, signal: null }, children[k]?.stderr() ?? "");
  }

  const rows = readValidJournal(t, home, "after the concurrent run");
  assert.equal(rows.length, writers * count);
  for (const [k, child] of children.entries()) {
    const receipts = receiptsOf(child);
    assert.equal(receipts.length, count);
    if (k === writers - 1)
      assert.ok(
        receipts.every((receipt) => receipt.atMs === 1_000_000),
        "the fixed clock's time",
      );
    assertReceiptsHeld(rows, receipts, "concurrent");
    for (let i = 1; i < receipts.length; i++) {
      assert.ok((receipts[i]?.seq ?? 0) > (receipts[i - 1]?.seq ?? 0), "a writer's own events keep their order");
    }
  }
  const busy = children.flatMap((child) => child.lines.filter((line) => line.startsWith("busy ")));
  const switches = writerSwitches(rows);
  t.diagnostic(
    `writer switches along the journal: ${switches} (sequential would be ${writers - 1}); Busy retries: ${busy.length}`,
  );
  assert.ok(switches > writers - 1, `the writers did not interleave (${switches} switches)`);
});

// Kill all four writers after each has acknowledged at least 10 commits, regardless of whether a transaction, commit, or fsync is in progress.
// Each writer is capped at 2,000 appends. After each of two rounds, reopening must recover a contiguous journal with every
// acknowledged event intact. Then let four writers append 25 events apiece and verify that they continue after the old tail.
test("the journal stays contiguous after every writer is killed and restarted", async (t) => {
  const home = newStore(tempDir(t));
  const writers = 4;
  const committed: Receipt[] = [];
  let length = 0;
  for (let round = 0; round < 2; round++) {
    const children = Array.from({ length: writers }, (_, k) =>
      startWriter(t, home, `r${round}w${k}`, 2000, { pauseMs: 2 }),
    );
    for (const [k, child] of children.entries()) {
      await child.waitForLine((line) => line.startsWith(`appended r${round}w${k} 9 `), 30_000);
    }
    for (const child of children) child.proc.kill("SIGKILL");
    const results = await Promise.all(children.map((child) => child.exited));
    for (const [k, result] of results.entries()) {
      assert.deepEqual(result, { code: null, signal: "SIGKILL" }, `round ${round} writer ${k} was not killed mid-run`);
    }
    const label = `after kill round ${round}`;
    const rows = readValidJournal(t, home, label);
    const printed = children.flatMap(receiptsOf);
    committed.push(...printed);
    assertReceiptsHeld(rows, committed, label);
    // A writer may be killed after committing but before printing its receipt, so allow at most one extra row per writer.
    assert.ok(rows.length >= length + printed.length, label);
    assert.ok(rows.length <= length + printed.length + writers, label);
    t.diagnostic(
      `${label}: ${rows.length} events, ${printed.length} receipts this round, switches ${writerSwitches(rows)}`,
    );
    length = rows.length;
  }

  const finals = Array.from({ length: writers }, (_, k) => startWriter(t, home, `final${k}`, 25, { pauseMs: 2 }));
  const results = await Promise.all(finals.map((child) => child.exited));
  for (const [k, result] of results.entries()) {
    assert.deepEqual(result, { code: 0, signal: null }, finals[k]?.stderr() ?? "");
  }
  const rows = readValidJournal(t, home, "after the restart");
  assert.equal(rows.length, length + writers * 25);
  const restarted = finals.flatMap(receiptsOf);
  assertReceiptsHeld(rows, [...committed, ...restarted], "after the restart");
  assert.ok(Math.min(...restarted.map((receipt) => receipt.seq)) > length, "new events continue after the old tail");
});
