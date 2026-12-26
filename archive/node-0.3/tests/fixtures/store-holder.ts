// Child for barrier.test.ts: opens a store and keeps its handle idle.
// Usage: <home> <yield|no-yield> <lifetimeMs>.
// yield calls openStore({ home }) with the yield timer enabled so an idle handle can yield.
// no-yield sets yieldCheck: false, modeling a holder that never yields.
// lifetimeMs bounds this process; the parent also sets a SIGKILL deadline.
// Synchronous output preserves lines before a kill:
// - "opened": openStore succeeded and holds the shared lock.
// - "status <yielded|closed>": the timer closed the handle but the process is alive, distinguishing yield from exit.
// - "error <code>": openStore threw StoreError; exits 2.
import { writeSync } from "node:fs";
import { StoreError } from "../../packages/core/src/errors.ts";
import { asHandle, openStore } from "../../packages/core/src/store.ts";

const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

const [home = "", mode = "yield", lifetimeText = "20000"] = process.argv.slice(2);
const lifetime = Math.min(Number(lifetimeText) || 20_000, 60_000);

let store: ReturnType<typeof openStore>;
try {
  store = openStore({ home, yieldCheck: mode === "yield" });
} catch (error) {
  if (error instanceof StoreError) {
    say(`error ${error.code}`);
    process.exit(2);
  }
  throw error;
}
say("opened");

const handle = asHandle(store);
// Check status every 50 ms. Keep the timer referenced so the process lives until its deadline or the parent's kill.
const poll = setInterval(() => {
  if (handle.status !== "open") {
    say(`status ${handle.status}`);
    clearInterval(poll);
  }
}, 50);
setTimeout(() => process.exit(0), lifetime);
