// Syncs synthetic sessions, pausing before the first parse so both processes read the old version before committing.
import { existsSync, writeSync } from "node:fs";
import { openStore } from "../../packages/core/src/index.ts";
import { createObservers } from "../core/observer-helpers.ts";

const observers = createObservers();

const [home = "", roots = "", gate = ""] = process.argv.slice(2);
observers.host.storeIO.sessions.beforeFile = () => {
  observers.host.storeIO.sessions.beforeFile = () => {};
  writeSync(1, "ready\n");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 500 && !existsSync(gate); i++) Atomics.wait(wait, 0, 0, 20);
  if (!existsSync(gate)) throw new Error("sync was not released");
};
const store = openStore({ observers, home, now: () => Date.UTC(2026, 4, 1), yieldCheck: false });
try {
  store.syncSessions(JSON.parse(roots));
} finally {
  store.close();
}
