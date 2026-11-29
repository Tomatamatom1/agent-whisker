// Child for append and concurrency tests: appends events, reporting each committed append.
// Usage: <home> <options JSON>. All output is synchronous so kills do not lose earlier lines.
// Options: tag names the writer in payload { tag, i } and output; count is 1..5000.
// scope/tier/stream are the events' own; children share one journal.
// go optionally waits for a shared file after "ready" (2 ms polls, at most 10 s) to race for the write lock.
// clockMs optionally fixes openStore's clock to test local time behind journal time; otherwise uses real time.
// pauseMs sleeps randomly for 0..pauseMs ms after each append to let other writers run; defaults to 0.
// crashAt/crashAfter set AGENT_WHISKER_CRASH_AT after crashAfter appends, so the next append crashes
// at append.inserted or append.committed; crashPoint rereads the variable each time.
// Output: "ready" after open; "appended <tag> <i> <seq> <atMs>" after commit (i starts at 0).
// "busy <i>" means the 5000 ms write-lock wait expired; retry as a fresh append, at most five retries per event.
// "done" means all appends finished and the handle closed. The parent sets a SIGKILL deadline; loops are bounded.
import { existsSync, writeSync } from "node:fs";
import { CRASH_ENV, type CrashPointName } from "../../packages/core/src/crashpoints.ts";
import { StoreError } from "../../packages/core/src/errors.ts";
import type { Stream, Tier } from "../../packages/core/src/ids.ts";
import { type OpenStoreOptions, openStore } from "../../packages/core/src/store.ts";

type Options = {
  tag: string;
  count: number;
  scope: string;
  tier: Tier;
  stream: Stream;
  go?: string;
  clockMs?: number;
  pauseMs?: number;
  crashAt?: CrashPointName;
  crashAfter?: number;
};

const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

/** Sleeps synchronously for ms milliseconds without consuming CPU. */
function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const home = process.argv[2] ?? "";
const options = JSON.parse(process.argv[3] ?? "{}") as Options;
const count = Math.min(Math.max(Math.trunc(options.count), 1), 5000);

const openOptions: OpenStoreOptions = { home, yieldCheck: false };
if (options.clockMs !== undefined) {
  const frozen = options.clockMs;
  openOptions.now = () => frozen;
}
const store = openStore(openOptions);
say("ready");
if (options.go !== undefined) {
  for (let i = 0; i < 5000 && !existsSync(options.go); i++) sleepSync(2);
  if (!existsSync(options.go)) throw new Error("the go file never appeared");
}

for (let i = 0; i < count; i++) {
  if (options.crashAt !== undefined && i === options.crashAfter) process.env[CRASH_ENV] = options.crashAt;
  for (let attempt = 0; ; attempt++) {
    try {
      const receipt = store.append({
        scope: options.scope,
        tier: options.tier,
        stream: options.stream,
        kind: "test.append",
        subject: `${options.tag}-${i}`,
        actor: "system:appender",
        entry: "test",
        payload: { tag: options.tag, i },
      });
      say(`appended ${options.tag} ${i} ${receipt.seq} ${receipt.atMs}`);
      break;
    } catch (error) {
      if (!(error instanceof StoreError) || error.code !== "Busy" || attempt >= 5) throw error;
      say(`busy ${i}`);
    }
  }
  sleepSync(Math.floor(Math.random() * ((options.pauseMs ?? 0) + 1)));
}
store.close();
say("done");
