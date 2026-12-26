// Child for blobs.test.ts: opens a store and puts deterministic blob-bytes.ts content, reporting each put.
// Usage: <home> <seed> <count> <size> [goFile]. Blob i is blobBytes(seed, i, size), i starts at 0, count <= 1000.
// If goFile is supplied, emits "ready" after open and waits for that file (2 ms polls, at most 10 s).
// Two children wait on the same file to race while storing identical bytes, exercising an existing rename target.
// Output is synchronous so a crash cannot lose earlier lines:
// - "ready": openStore succeeded.
// - "race <i>": beforeRename observed another writer's target for blob i; proves contention without changing put.
// - "put <i> <hash>": put returned hash for blob i.
// - "done": all puts finished and the handle closed.
// The parent's AGENT_WHISKER_CRASH_AT can stop blobs.put before "put" or "done".
// The parent sets a SIGKILL deadline; all loops here are bounded.
import { existsSync, writeSync } from "node:fs";
import { openStore } from "../../packages/core/src/store.ts";
import { createObservers } from "../core/observer-helpers.ts";
import { blobBytes } from "./blob-bytes.ts";

const observers = createObservers();

const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

/** Sleeps synchronously for ms milliseconds without consuming CPU. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const [home = "", seed = "seed", countText = "1", sizeText = "1024", goFile] = process.argv.slice(2);
const count = Math.min(Number(countText), 1000);
const size = Number(sizeText);

const store = openStore({ observers, home, yieldCheck: false });
say("ready");
if (goFile !== undefined) {
  for (let i = 0; i < 5000 && !existsSync(goFile); i++) sleepSync(2);
  if (!existsSync(goFile)) throw new Error("the go file never appeared");
}

let current = 0;
observers.host.storeIO.blobs.beforeRename = (target) => {
  if (existsSync(target)) say(`race ${current}`);
};
for (let i = 0; i < count; i++) {
  current = i;
  const hash = store.blobs.put(blobBytes(seed, i, size));
  say(`put ${i} ${hash}`);
}
store.close();
say("done");
