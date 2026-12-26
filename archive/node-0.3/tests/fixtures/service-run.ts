// Background child for MCP concurrency tests: runs @agent-whisker/service's runService with core's real systemHost.
import { writeSync } from "node:fs";
import { systemHost } from "../../packages/core/src/host.ts";
import { agentsSetting } from "../../packages/core/src/index.ts";
import { runService } from "../../packages/service/src/index.ts";
import { createObservers } from "../core/observer-helpers.ts";

const observers = createObservers();

/** Writes one line synchronously to stdout. */
const say = (line: string): void => {
  writeSync(1, `${line}\n`);
};

/** Parses a positive integer or throws (exit 1); invalid hard-coded test arguments indicate a test bug. */
function positiveInteger(text: string | undefined, name: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`service-run.ts: ${name} must be a positive integer`);
  return value;
}

const [tickText, idleText, lifetimeText] = process.argv.slice(2);
const tickMs = positiveInteger(tickText, "tickMs");
const idleMs = positiveInteger(idleText, "idleMs");
const lifetimeMs = positiveInteger(lifetimeText, "lifetimeMs");

observers.index.afterStateRead = (snapshot) => {
  say(`read ${snapshot.seq} ${Date.now()}`);
};
observers.index.afterRegister = (registration) => {
  say(`register ${registration.high.seq} ${Date.now()}`);
};
observers.index.afterDocument = () => {
  say("task");
};

const controller = new AbortController();
const stop = (): void => {
  controller.abort();
};
// Register listeners before runService's synchronous setup; Node queues signals until the loop starts, as in the CLI.
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
let overdue = false;
const fuse = setTimeout(() => {
  overdue = true;
  controller.abort();
}, lifetimeMs);
fuse.unref();

// Every program, as the CLI gives the list when none is set: the tests that start this child index documents only.
const done = runService(systemHost(), {
  observers,
  tickMs,
  idleMs,
  signal: controller.signal,
  agents: agentsSetting(undefined),
});
say("running");
try {
  const outcome = await done;
  say(`outcome ${outcome}`);
  process.exitCode = outcome === "stopped" && !overdue ? 0 : 5;
} finally {
  clearTimeout(fuse);
  process.off("SIGTERM", stop);
  process.off("SIGINT", stop);
}
