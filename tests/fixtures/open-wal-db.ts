// Notifies the parent after the initial empty snapshot, then switches to WAL through the real open path; startChild bounds its lifetime.
import { writeSync } from "node:fs";
import { openStateDb } from "../../packages/core/src/db.ts";
import { createObservers } from "../core/observer-helpers.ts";

const observers = createObservers();
observers.host.storeIO.stateOpen.afterIdentityRead = () => writeSync(1, "snapshot\n");
const start = performance.now();
try {
  const db = openStateDb(process.argv[2] ?? "", { check: true }, observers.host);
  writeSync(1, `opened ${db.prepare("PRAGMA busy_timeout").get()?.timeout}\n`);
  db.close();
} catch (error) {
  if (!(error instanceof Error)) throw error;
  writeSync(2, `${error.message}\n`);
  writeSync(1, `failed ${performance.now() - start}\n`);
  process.exitCode = 1;
}
