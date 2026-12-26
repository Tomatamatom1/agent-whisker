// Child for index.test.ts: opens a store, calls store.syncIndex once, and closes the handle.
import { writeSync } from "node:fs";
import { StoreError } from "../../packages/core/src/errors.ts";
import { openStore } from "../../packages/core/src/store.ts";
import { createObservers } from "../core/observer-helpers.ts";

const observers = createObservers();

const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

/**
 * Kills this process with SIGKILL: no close, finally, or rollback, just like an external kill.
 * Waits synchronously for at most 10 seconds after signaling, preventing sync from advancing
 * if signal delivery is delayed. Write any required output synchronously with say before calling.
 */
const killSelf = (): void => {
  process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10_000);
};

/** The three dieAt values name hooks in observers.index. */
const DIE_POINTS = ["afterStateRead", "afterRegister", "beforeFinish"] as const;

const [home = "", optionsText = "{}"] = process.argv.slice(2);
const options = JSON.parse(optionsText) as { dieAfterDocs?: number; registered?: boolean; dieAt?: string };

if (options.registered === true) {
  observers.index.afterRegister = (registration) => {
    say(`registered ${registration.buildId} ${registration.high.seq}`);
  };
}
if (options.dieAfterDocs !== undefined) {
  const limit = options.dieAfterDocs;
  let committed = 0;
  observers.index.afterDocument = () => {
    committed++;
    if (committed < limit) return;
    say(`committed ${committed}`);
    killSelf();
  };
}
if (options.dieAt !== undefined) {
  const point = options.dieAt;
  if (!(DIE_POINTS as readonly string[]).includes(point)) throw new Error(`index-sync: unknown dieAt ${point}`);
  const die = (): void => {
    say(`dying ${point}`);
    killSelf();
  };
  if (point === "afterStateRead") {
    observers.index.afterStateRead = die;
  } else if (point === "afterRegister") {
    // Wrap any hook installed by registered above: emit "registered …" before dying.
    const previous = observers.index.afterRegister;
    observers.index.afterRegister = (registration) => {
      previous(registration);
      die();
    };
  } else {
    observers.index.beforeFinish = die;
  }
}

const store = openStore({ observers, home, yieldCheck: false });
try {
  say(`result ${JSON.stringify(store.syncIndex())}`);
} catch (error) {
  if (error instanceof StoreError) {
    say(`error ${error.code}`);
    process.exitCode = 2;
  } else {
    throw error;
  }
} finally {
  store.close();
}
