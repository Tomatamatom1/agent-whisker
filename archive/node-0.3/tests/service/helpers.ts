// Helpers for service tests: isolated temporary homes/stores, fake hosts, bounded waits, and public-core reads.
// setup registers cleanup that stops and awaits every service before deleting root, even after failures.
// until allows at most 500 polls of 20 ms; state reads service.json; ingest/indexed use public core APIs.
// Child processes are the test's responsibility: use startChild and kill/await in try/finally because
// its later-registered cleanup would otherwise run after setup deletes the directory.
// fakeHost.run never starts processes or calls real launchctl. Not a test file.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { agentsSetting, initStore, openStore, type Store } from "../../packages/core/src/index.ts";
import * as service from "../../packages/service/src/index.ts";
import type { RunServiceOptions } from "../../packages/service/src/types.ts";
import { type FakeHost, type FakeHostOptions, fakeHost } from "../helpers/fake-host.ts";

/** Running service from start(): done is runService's promise; stop signals it, awaits shutdown, and returns its result. */
export type RunningService = {
  controller: AbortController;
  done: Promise<service.RunServiceOutcome>;
  stop(): Promise<service.RunServiceOutcome>;
};

/**
 * Creates an isolated environment. initialised defaults true (initStore); false leaves home absent.
 * name defaults to "user"; special characters test plist escaping.
 * Returns real temporary root, fake homeDir, home (<homeDir>/.agent-whisker), host(), and start().
 * t.after aborts and awaits all services via allSettled so one rejection cannot block others, then removes root.
 */
export function setup(t: TestContext, options: { initialised?: boolean; name?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-whisker-service-")));
  const homeDir = join(root, options.name ?? "user");
  mkdirSync(homeDir);
  const home = join(homeDir, ".agent-whisker");
  const stops: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    try {
      await Promise.allSettled(stops.map((stop) => stop()));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  if (options.initialised !== false) {
    initStore({ home, deviceId: "service-test" });
  }
  return {
    root,
    homeDir,
    home,
    /** fakeHost for this environment; uses real Date.now by default so idle deadlines actually expire in tests. */
    host(extra: Partial<FakeHostOptions> = {}): FakeHost {
      return fakeHost({ homeDir, now: Date.now, ...extra });
    },
    /**
     * Starts and registers runService for cleanup; defaults tickMs=20, idleMs=60000 so work requires nudges, and the
     * agent list to every program, as the CLI gives it with none set. timing may also pass per-round store observers.
     * runService synchronously acquires the lock and finishes setup before returning its promise,
     * so service.json is readable as soon as start returns.
     */
    start(
      host: FakeHost,
      timing: Partial<Pick<RunServiceOptions, "tickMs" | "idleMs" | "vectorRetryMs" | "observers" | "agents">> = {},
    ): RunningService {
      const controller = new AbortController();
      const done = service.runService(host, {
        tickMs: 20,
        idleMs: 60_000,
        agents: agentsSetting(undefined),
        ...timing,
        signal: controller.signal,
      });
      // Observe rejection early to avoid unhandledRejection while tests wait elsewhere; done still exposes the error to assertions.
      done.catch(() => {});
      const stop = async () => {
        controller.abort();
        return await done;
      };
      stops.push(stop);
      return { controller, done, stop };
    },
  };
}

/** Waits for check() with at most 500 polls of 20 ms (10 s); on timeout asserts with the wait description. */
export async function until(check: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (check()) return;
    await pause(20);
  }
  assert.ok(check(), `timed out waiting for ${description}`);
}

/** Waits ms milliseconds for bounded, short test delays. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reads run/service.json; invalid JSON fails the test, guarding temporary-write-then-rename atomicity. */
export function state(home: string): service.ServiceState {
  return JSON.parse(readFileSync(join(home, "run", "service.json"), "utf8"));
}

/** Runs fn with a newly opened handle and closes it; yieldCheck=false leaves no yield timer. */
export function withStore<T>(home: string, fn: (store: Store) => T): T {
  const store = openStore({ home, check: false, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/**
 * Writes <name>.md beside the store directory home and ingests it at user/open with that directory as the home
 * directory, returning its document ID; uses public core APIs without touching the index.
 */
export function ingest(home: string, name: string): string {
  const path = join(home, "..", `${name}.md`);
  writeFileSync(path, `# ${name}\n\nService index fixture.\n`);
  const host = { homeDir: join(home, "..") };
  return withStore(
    home,
    (store) => store.ingestFile({ path, scope: "user", tier: "open", actor: "human", entry: "cli" }, host).docId,
  );
}

/** Read-only indexStatus().docs, or 0 without an index; never syncs, which would do the service's work for it. */
export function indexed(home: string): number {
  return withStore(home, (store) => {
    const status = store.indexStatus();
    return status.present ? status.docs : 0;
  });
}

/** Counts active Timeout resources to check that shutdown leaves no service timers. */
export function activeTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
}
