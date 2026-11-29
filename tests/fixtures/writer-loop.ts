// Persistent writer child for barrier.test.ts's replacement-file commit test.
// Repeatedly calls store.append. On MaintenanceInProgress (a yielded handle or openStore blocked by a
// request file or exclusive lock), drops the unusable handle, waits 20 ms, reopens, and resumes.
// The parent takes the exclusive lock and replaces truth/journal.db during writing, then checks commit locations.
// Usage: <home> <afterReopen>; afterReopen is 1..200 appends to perform after reopening once.
// Synchronous output:
// - "appended <handle number> <seq> <subject>": committed; handles are numbered 1, 2 after reopening, etc.
// - "yielded": append reported MaintenanceInProgress and the handle yielded.
// - "blocked MaintenanceInProgress": openStore found a request file or the exclusive lock; retry later.
// - "done": stopped and closed the handle.
// Loops are bounded to 2000 appends and 2000 open attempts with 20 ms sleeps (about 40 s).
// The parent also sets a spawn SIGKILL deadline.
import { writeSync } from "node:fs";
import { StoreError } from "../../packages/core/src/errors.ts";
import { openStore, type Store } from "../../packages/core/src/store.ts";

const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

/** Sleeps synchronously for ms milliseconds without consuming CPU. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const home = process.argv[2] ?? "";
const afterReopen = Math.min(Math.max(Math.trunc(Number(process.argv[3] ?? "5")), 1), 200);

let store: Store | null = null;
let handles = 0;
let appendedAfterReopen = 0;
let appends = 0;
for (let attempt = 0; attempt < 2000 && appends < 2000 && appendedAfterReopen < afterReopen; attempt++) {
  if (store === null) {
    try {
      store = openStore({ home, yieldCheck: false });
      handles++;
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      if (error.code !== "MaintenanceInProgress") throw error;
      say(`blocked ${error.code}`);
      sleepSync(20);
      continue;
    }
  }
  try {
    const receipt = store.append({
      scope: "user",
      tier: "open",
      stream: "registry",
      kind: "test.append",
      subject: `w-${appends}`,
      actor: "system:writer",
      entry: "test",
      payload: { i: appends },
    });
    appends++;
    if (handles > 1) appendedAfterReopen++;
    say(`appended ${handles} ${receipt.seq} w-${appends - 1}`);
  } catch (error) {
    if (!(error instanceof StoreError) || error.code !== "MaintenanceInProgress") throw error;
    say("yielded");
    store.close();
    store = null;
  }
}
store?.close();
say("done");
