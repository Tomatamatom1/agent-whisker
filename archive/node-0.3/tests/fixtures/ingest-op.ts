// Child for ingest.test.ts: opens a store, calls store.ingestFile once, and closes the handle.
// Usage: <home> <ingestFile input JSON> [<options JSON>].
// Passes { scope, tier, path, docKind?, title?, docId?, actor?, entry? } unchanged to store.ingestFile, with the options'
// homeDir as the host's home directory, which a user-scope file needs.
// Optional hold: after all three blobs are stored, emits "stored" at observers.ingestFile.afterBlobsStored
// (after file.blobs-stored), then waits for that file before starting the transaction; no journal.db write lock.
// Optional holdCommit: emits "appended" at observers.ingestFile.beforeCommit (after file.appended), then
// waits for that file before commit while holding journal.db's write lock; other BEGIN IMMEDIATE calls wait.
// These gates let the parent deterministically interleave two ingests of the same file.
// Only crashPoint reads the parent's AGENT_WHISKER_CRASH_AT (file.blobs-stored, file.appended, file.committed);
// a crash exits 137. Output is synchronous because process.exit does not flush async stdout:
// "stored", "appended", "result <ingestFile JSON>", or "error <code>" for StoreError (exit 2).
// The parent sets spawn/spawnSync SIGKILL deadlines; both waits allow at most 5000 polls of 2 ms (10 s).
import { existsSync, writeSync } from "node:fs";
import { StoreError } from "../../packages/core/src/errors.ts";
import type { IngestFileInput } from "../../packages/core/src/ingest-file.ts";
import { openStore } from "../../packages/core/src/store.ts";
import { createObservers } from "../core/observer-helpers.ts";

const observers = createObservers();

const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

/** Sleeps synchronously for ms milliseconds without consuming CPU; synchronous ingestFile hooks cannot use timers. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Waits at most 10 seconds for path, then throws; the nonzero child exit exposes stderr to the parent's assertion. */
function waitForFile(path: string): void {
  for (let i = 0; i < 5000 && !existsSync(path); i++) sleepSync(2);
  if (!existsSync(path)) throw new Error(`${path} never appeared`);
}

const [home = "", inputText = "{}", optionsText = "{}"] = process.argv.slice(2);
const options = JSON.parse(optionsText) as { hold?: string; holdCommit?: string; homeDir?: string };

if (options.hold !== undefined) {
  const hold = options.hold;
  observers.ingestFile.afterBlobsStored = () => {
    say("stored");
    waitForFile(hold);
  };
}
if (options.holdCommit !== undefined) {
  const holdCommit = options.holdCommit;
  observers.ingestFile.beforeCommit = () => {
    say("appended");
    waitForFile(holdCommit);
  };
}

const store = openStore({ observers, home, yieldCheck: false });
try {
  const host = options.homeDir === undefined ? undefined : { homeDir: options.homeDir };
  const result = store.ingestFile(JSON.parse(inputText) as IngestFileInput, host);
  say(`result ${JSON.stringify(result)}`);
} catch (error) {
  if (error instanceof StoreError) {
    say(`error ${error.code}`);
    process.exit(2);
  }
  throw error;
} finally {
  store.close();
}
