// Build temporary stores with a chosen device id, open them on an injected clock or without fsync, copy them, and
// snapshot journal.db. Handles opened without fsync do not test durability.
import { cpSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import { toHex } from "../../packages/core/src/encoding.ts";
import { asHandle, initStore, openStore, type Store } from "../../packages/core/src/store.ts";
import { observersFor } from "./observer-helpers.ts";

/** A test store's data directory. */
export type NamedStore = { home: string };

/**
 * Create a store named name under parent and return its path. The device id defaults to one made from name
 * (`device-<name>`, with characters a device id cannot hold replaced by -).
 */
export function namedStore(
  parent: string,
  name: string,
  deviceId = `device-${name.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`.slice(0, 63),
): NamedStore {
  const home = join(parent, name);
  initStore({ home, deviceId });
  return { home };
}

/** A controllable clock, measured in milliseconds. */
export type Clock = { ms: number };

/** Open home with the supplied clock, or real time if omitted. Disable yielding and close the handle at teardown. */
export function openAt(t: TestContext, home: string, clock?: Clock): Store {
  const store = openStore(
    clock === undefined
      ? { observers: observersFor(t), home, yieldCheck: false }
      : { observers: observersFor(t), home, now: () => clock.ms, yieldCheck: false },
  );
  t.after(() => store.close());
  return store;
}

/** Open home without yielding or quick_check, with fsync off on both connections (durability only), and inject clock if provided. The caller closes the handle. */
export function openFast(home: string, clock?: Clock, observers?: Parameters<typeof openStore>[0]["observers"]): Store {
  const store = openStore(
    clock === undefined
      ? { observers, home, yieldCheck: false, check: false }
      : { observers, home, now: () => clock.ms, yieldCheck: false, check: false },
  );
  asHandle(store).run((ctx) => {
    for (const db of [ctx.journal, ctx.state]) {
      db.exec("PRAGMA synchronous = OFF; PRAGMA fullfsync = OFF; PRAGMA checkpoint_fullfsync = OFF;");
    }
  });
  return store;
}

/** Copy the store from from to to. Close every handle on the source first so the copy is complete and quiescent. */
export function copyStore(from: string, to: string): void {
  cpSync(from, to, { recursive: true });
}

/** Snapshot all journal.db tables in primary-key order, encoding binary values as hex. Equal snapshots show that rejection left no changes. */
export function journalSnapshot(db: DatabaseSync): Record<string, unknown[]> {
  const tables: Record<string, string> = {
    meta: "SELECT * FROM meta ORDER BY key",
    events: "SELECT * FROM events ORDER BY seq",
    requires: "SELECT * FROM requires ORDER BY seq, blob",
  };
  const out: Record<string, unknown[]> = {};
  for (const [name, sql] of Object.entries(tables)) {
    out[name] = db
      .prepare(sql)
      .all()
      .map((row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? toHex(v) : v])),
      );
  }
  return out;
}
