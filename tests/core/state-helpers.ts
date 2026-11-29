// Helpers for replay, registry, and library tests: full state dumps, derived-file removal, projection
// path observation, alias resolution, and seeded randomness. Not a test file.
// The specification requires comparing every row of every table and view, not just a few query results.
// dumpState independently reads all tables, including cursor/skipped, and sorts by every column so product query
// bugs cannot validate themselves.
// Explicit projection observers distinguish fresh/rebuild/incremental paths; identical final state
// alone cannot prove incremental replay or a full rebuild.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { ProjectionOutcome } from "../../packages/core/src/observers.ts";
import { type AliasQuery, resolveAliasQuery } from "../../packages/core/src/reducers/registry.ts";
import { STATE_SCHEMA } from "../../packages/core/src/schema.ts";
import { readState } from "../../packages/core/src/state.ts";
import { asHandle, openStore, type Store } from "../../packages/core/src/store.ts";
import { observersFor } from "./observer-helpers.ts";
import { newStore, tempDir } from "./store-helpers.ts";

/** One state.db row keyed by column name; INTEGER values are numbers and TEXT values are strings. */
export type Row = Record<string, string | number | null>;

/** All state.db tables mapped to their rows, sorted by every column. */
export type StateDump = Record<string, Row[]>;

/** Creates a temporary directory and initialized store, returns the store path, and removes everything after the test. */
export function freshHome(t: TestContext): string {
  return newStore(tempDir(t));
}

/** Opens a handle without the yield timer and closes it after the test; closing an already closed handle is harmless. */
export function open(t: TestContext, home: string): Store {
  const store = openStore({ observers: observersFor(t), home, yieldCheck: false });
  t.after(() => store.close());
  return store;
}

/** Catches projection up to the journal tail; any store.state read updates every cell and view. */
export function catchUp(store: Store): void {
  store.state.projects({ maxTier: "open" });
}

/**
 * Resolves an alias in query.maxTier: readState catches up projection, then resolveAliasQuery looks it up,
 * as project.ts does. Defaults deviceId to ""; trusts test-supplied query values.
 * Returns the project ID, or null if no project claims the alias.
 */
export function resolveAlias(store: Store, query: AliasQuery): string | null {
  const checked = { ...query, deviceId: query.deviceId ?? "" };
  return asHandle(store).run((ctx) => readState(ctx, (db) => resolveAliasQuery(db, checked)));
}

/**
 * Independently reads every STATE_SCHEMA table, including cursor/skipped, sorted by columns
 * in PRAGMA table_info order. Converts node:sqlite's null-prototype rows to plain objects for deepStrictEqual.
 * Read-only, with no transaction or writes; other connections may remain open because WAL readers do not block writers.
 */
export function dumpState(home: string): StateDump {
  const db = new DatabaseSync(join(home, "derived", "state.db"), { timeout: 5000 });
  try {
    const dump: StateDump = {};
    for (const table of STATE_SCHEMA.tables) {
      const columns = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => String(row.name));
      const rows = db
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => ({ ...row }) as Row);
      dump[table] = sortRows(rows, columns);
    }
    return dump;
  } finally {
    db.close();
  }
}

/** Selects only specified tables from a dump for stream-specific comparisons. */
export function pickTables(dump: StateDump, tables: readonly string[]): StateDump {
  const picked: StateDump = {};
  for (const table of tables) picked[table] = dump[table] ?? [];
  return picked;
}

/**
 * Returns a new array sorted column by column: numeric order for numbers, JS < for strings, null first.
 * ASCII fixtures match SQLite BINARY collation. Sorts both expected and actual rows independently of SQL ORDER BY.
 */
export function sortRows(rows: readonly Row[], columns: readonly string[]): Row[] {
  const compare = (a: Row, b: Row): number => {
    for (const column of columns) {
      const x = a[column] ?? null;
      const y = b[column] ?? null;
      if (x === y) continue;
      if (x === null) return -1;
      if (y === null) return 1;
      return x < y ? -1 : 1;
    }
    return 0;
  };
  return [...rows].sort(compare);
}

/** Reads the state.db cursor directly, bypassing projection; undefined if absent. */
export function cursorOf(home: string): Row | undefined {
  return dumpState(home).cursor?.[0];
}

/** Removes derived/; handles must be closed. Next openStore creates empty state.db, and the next state read fully rebuilds it. */
export function removeDerived(home: string): void {
  rmSync(join(home, "derived"), { recursive: true, force: true });
}

/**
 * Records each projection result through observersFor(t).projection.onProjected in an array that grows
 * after every round; restores the previous hook after the test.
 */
export function recordOutcomes(t: TestContext): ProjectionOutcome[] {
  const outcomes: ProjectionOutcome[] = [];
  const previous = observersFor(t).projection.onProjected;
  observersFor(t).projection.onProjected = (outcome) => {
    outcomes.push(outcome);
    previous(outcome);
  };
  t.after(() => {
    observersFor(t).projection.onProjected = previous;
  });
  return outcomes;
}

/**
 * Seeded mulberry32 generator returning values in [0, 1). Tests print the seed on failure to reproduce
 * the same operation sequence; Math.random cannot be seeded.
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Chooses an item using rand; items must not be empty. */
export function pick<T>(rand: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rand() * items.length)];
  if (item === undefined) throw new Error("pick from an empty list");
  return item;
}
