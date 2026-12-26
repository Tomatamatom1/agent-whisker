// What a round writes about itself (service.json, its log lines) is best effort: a round never ends the service by it.
// The vector half never holds the store across the endpoint's work, and its failure, the endpoint being down above all,
// never ends the service or delays the next round's indexing by more than its request.

import { existsSync, rmSync } from "node:fs";
import {
  type AgentsSetting,
  type CompactFile,
  type CompactResult,
  type EmbedOn,
  embedSettings,
  evidenceSettings,
  type Host,
  isoTime,
  nudgeStore,
  oneLine,
  openStore,
  resolveHome,
  type Store,
  StoreError,
  type SyncIndexResult,
  sessionRoots,
  syncEvidence,
  syncVectors,
  vectorFit,
} from "@agent-whisker/core";
import {
  ensureRunDirectory,
  hasStore,
  nudgeMtime,
  readState,
  releaseServiceLock,
  requireStore,
  type ServicePaths,
  serviceLockHeld,
  servicePaths,
  tryServiceLock,
  writeState,
} from "./files.ts";
import type {
  RecordedVectors,
  RunServiceOptions,
  RunServiceOutcome,
  ServiceSessionsReport,
  ServiceState,
  ServiceStatus,
} from "./types.ts";

const DEFAULT_TICK_MS = 2_000;

const DEFAULT_IDLE_MS = 60_000;

/** A busy attempt does not count. */
const COMPACT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Checked between plans, so that a batch under way finishes. Work left starts the next round on the next tick, so a
 * library embeds in the background in pieces.
 */
const VECTOR_BUDGET_MS = 30_000;

/** An endpoint that hangs then costs one batch deadline every ten minutes, not one each round. */
const VECTOR_RETRY_MS = 600_000;

/** setTimeout treats larger values as 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The lock, initial state and first round happen synchronously before the Promise returns, so that a second instance
 * already sees already-running. A non-StoreError is logged with its stack first, since the CLI prints only a summary.
 * The store's shared lock lasts only for each round, leaving maintenance unblocked between ticks.
 */
export async function runService(host: Host, options: RunServiceOptions): Promise<RunServiceOutcome> {
  const tickMs = checkInterval("tickMs", options.tickMs ?? DEFAULT_TICK_MS);
  const idleMs = checkInterval("idleMs", options.idleMs ?? DEFAULT_IDLE_MS);
  const vectorRetryMs = checkInterval("vectorRetryMs", options.vectorRetryMs ?? VECTOR_RETRY_MS);
  const signal = options.signal;
  const home = resolveHome(host.env, host.homeDir);
  requireStore(home);
  const paths = servicePaths(home);
  ensureRunDirectory(paths);
  const lock = tryServiceLock(paths);
  if (lock === null) return "already-running";
  try {
    // A stop request is for the service that was running when it was written, never for this one.
    if (host.platform === "win32") rmSync(paths.stop, { force: true });
    const { agents } = options;
    // A wrong agent list is said once, at start; the rounds then index documents and collect no session.
    if (!agents.ok)
      log(host, `service: ${agents.why}; sessions are not collected until it is fixed and the service restarted`);
    const timing = {
      tickMs,
      idleMs,
      vectorRetryMs,
      signal,
      observers: options.observers,
      agents,
      version: options.version,
    };
    return await serve(host, home, paths, timing);
  } catch (error) {
    if (!(error instanceof StoreError)) {
      try {
        log(host, `service crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      } catch {
        // Logging may itself be the failure.
      }
    }
    throw error;
  } finally {
    releaseServiceLock(lock);
  }
}

/**
 * In memory only, so each service start allows one more attempt; the thresholds block it unless the file has refilled,
 * which a session index with long growing sessions does within about a hundred rounds.
 */
type Attempts = Map<CompactFile, { atMs: number; busy: boolean }>;

/**
 * In memory only, so the first failure after a start is always written. sinceMs: the first failure since the last
 * success; runSinceMs: the first of the present run of identical lines.
 */
type Failures = { line: string | null; rounds: number; sinceMs: number; runSinceMs: number };

type Halves = { round: Failures; sessions: Failures; vectors: Failures };

type Timing = {
  observers?: RunServiceOptions["observers"];
  agents: AgentsSetting;
  version: string | undefined;
  tickMs: number;
  idleMs: number;
  vectorRetryMs: number;
  signal: AbortSignal | undefined;
};

/**
 * A round runs when the nudge mtime changes, not only increases, so that clock rollback does not hide a nudge until
 * idleMs. The mtime is sampled before work, so that a nudge arriving during work triggers another round.
 */
async function serve(host: Host, home: string, paths: ServicePaths, timing: Timing): Promise<"stopped"> {
  const { tickMs, idleMs, signal } = timing;
  let state: ServiceState = {
    pid: process.pid,
    startedMs: host.now(),
    lastRunMs: null,
    lastResult: null,
    lastError: null,
    ...(timing.version === undefined ? {} : { version: timing.version }),
  };
  writeState(paths, state);
  log(host, `service started: pid ${process.pid}, home ${home}`);
  const attempts: Attempts = new Map();
  const halves: Halves = {
    round: { line: null, rounds: 0, sinceMs: 0, runSinceMs: 0 },
    sessions: { line: null, rounds: 0, sinceMs: 0, runSinceMs: 0 },
    vectors: { line: null, rounds: 0, sinceMs: 0, runSinceMs: 0 },
  };
  const evidenceCursor = {};
  let vectorWorkLeft = false;
  const vectorsResting = (nowMs: number): boolean => {
    const last = state.lastVectors;
    return last?.state === "failed" && nowMs >= last.atMs && nowMs - last.atMs < timing.vectorRetryMs;
  };
  const round = async (): Promise<void> => {
    state = runRound(host, home, paths, state, timing, attempts, halves);
    const settings = evidenceSettings(host.env);
    const previous = state.lastEvidence;
    const retry =
      previous?.state !== "failed" || host.now() < previous.atMs || host.now() - previous.atMs >= timing.vectorRetryMs;
    if (settings.state === "on" && settings.background && !state.lastError && retry && !signal?.aborted) {
      try {
        const result = await syncEvidence(host, (step) => stepInStore(home, timing, step), {
          limit: 2,
          signal,
          cursor: evidenceCursor,
        });
        state = { ...state, lastEvidence: { ...result, atMs: host.now() } };
      } catch {
        state = {
          ...state,
          lastEvidence: {
            state: "failed",
            scanned: 0,
            proposed: 0,
            reason: "evidence store step failed",
            atMs: host.now(),
          },
        };
      }
      publish(paths, state);
    }
    ({ state, vectorWorkLeft } =
      state.lastError === null && !vectorsResting(host.now())
        ? await vectorHalf(host, home, paths, state, timing, halves.vectors)
        : { state, vectorWorkLeft: false });
  };
  let seenNudge = nudgeMtime(paths);
  if (!signal?.aborted) await round();
  while (!signal?.aborted) {
    await pause(tickMs, signal);
    if (signal?.aborted) break;
    // Windows has no signal that lets the round finish: a stop is a file, taken when the round in progress is done.
    if (host.platform === "win32" && existsSync(paths.stop)) {
      rmSync(paths.stop, { force: true });
      break;
    }
    const nudge = nudgeMtime(paths);
    const now = host.now();
    const lastRun = state.lastRunMs ?? state.startedMs;
    const nudged = nudge !== null && nudge !== seenNudge;
    const idle = now - lastRun >= idleMs || now < lastRun;
    if (!nudged && !idle && !vectorWorkLeft && (state.lastError || state.lastEvidence?.state !== "paused")) continue;
    seenNudge = nudge;
    await round();
  }
  log(host, "service stopped");
  return "stopped";
}

/**
 * Compaction comes last, so that it never interrupts this process's index rebuild or session scan, and inside the
 * round, so that the shared lock keeps maintenance from moving the files it rewrites. State is written before logs, so
 * that it is correct even if logging fails. Writing either is best effort: when run/ cannot be written the new state
 * is kept in memory and written once it can, since an exit here is restarted by launchd into the same failure.
 */
function runRound(
  host: Host,
  home: string,
  paths: ServicePaths,
  previous: ServiceState,
  timing: Pick<Timing, "observers" | "agents">,
  attempts: Attempts,
  halves: Halves,
): ServiceState {
  const startedMs = host.now();
  let result: SyncIndexResult;
  const lines: (string | null)[] = [];
  let sessions: ServiceSessionsReport | undefined;
  try {
    const { observers, agents } = timing;
    const store = openStore({ observers, home, check: false, yieldCheck: false, agents });
    try {
      result = store.syncIndex();
      if (agents.ok) {
        sessions = syncSessionsHalf(host, store);
        if ("error" in sessions) {
          const { atMs, error } = sessions;
          lines.push(failedAgain(halves.sessions, `service sessions sync failed: ${describe(error)}`, atMs));
          sessions = { atMs, error: { ...error, ...since(halves.sessions, atMs) } };
        } else {
          lines.push(succeededAgain(halves.sessions, "service sessions sync"));
        }
      }
      const synced: CompactFile[] =
        sessions !== undefined && !("error" in sessions) ? ["index.db", "sessions.db"] : ["index.db"];
      lines.push(...compactHalf(store, synced, attempts, host.now()));
    } finally {
      store.close();
    }
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    const atMs = host.now();
    const failedLine = failedAgain(halves.round, `service round failed: ${describe(error)}`, atMs);
    const failed: ServiceState = {
      ...previous,
      ...ended(host, startedMs, sessions),
      lastError: { code: error.code, message: error.message, atMs, ...since(halves.round, atMs) },
    };
    publish(paths, failed);
    lines.unshift(failedLine);
    for (const line of lines) if (line !== null) logQuietly(host, line);
    return failed;
  }
  const succeeded: ServiceState = {
    ...previous,
    ...ended(host, startedMs, sessions),
    lastResult: result,
    lastError: null,
  };
  publish(paths, succeeded);
  lines.unshift(succeededAgain(halves.round, "service round"));
  for (const line of lines) if (line !== null) logQuietly(host, line);
  return succeeded;
}

/**
 * The store opens for each step and closes before the endpoint is asked again, so that no shared lock is held while it
 * works. Vectors of another model or passage template were made by a person's command with other settings, and only
 * such a command replaces them; vectors of other revisions of the code are replaced, since an upgrade is no
 * disagreement. A request that does not answer holds the next round up to its deadline (120 s).
 */
function stepInStore<T>(
  home: string,
  { agents, observers }: Pick<Timing, "agents" | "observers">,
  step: (store: Store) => T,
) {
  const store = openStore({ observers, home, check: false, yieldCheck: false, agents });
  try {
    return step(store);
  } finally {
    store.close();
  }
}

async function vectorHalf(
  host: Host,
  home: string,
  paths: ServicePaths,
  previous: ServiceState,
  timing: Pick<Timing, "observers" | "agents" | "signal">,
  failures: Failures,
): Promise<{ state: ServiceState; vectorWorkLeft: boolean }> {
  const settings = embedSettings(host.env);
  if (settings.state !== "on") return { state: previous, vectorWorkLeft: false };
  const { signal } = timing;
  const withStore = <T>(step: (store: Store) => T) => stepInStore(home, timing, step);
  let pending = { documents: 0, chunks: 0 };
  let report: Omit<RecordedVectors, "atMs">;
  try {
    const others = withStore((store) => othersVectors(store, settings));
    const result =
      others === null
        ? await syncVectors(host, settings, withStore, {
            budgetMs: VECTOR_BUDGET_MS,
            ...(signal === undefined ? {} : { signal }),
            onProgress: (left) => {
              pending = left;
            },
          })
        : {
            state: "failed" as const,
            model: settings.model,
            embedded: { documents: 0, chunks: 0 },
            failed: 0,
            ...others,
          };
    report = {
      state: result.state,
      model: result.model,
      embedded: result.embedded,
      failed: result.failed,
      pending: result.pending,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    };
  } catch (error) {
    report = {
      state: "failed",
      model: settings.model,
      embedded: { documents: 0, chunks: 0 },
      failed: 0,
      pending,
      reason: describe(failureOf(error)),
    };
  }
  const atMs = host.now();
  const line =
    report.state === "failed"
      ? failedAgain(failures, `service vector sync failed: ${oneLine(report.reason ?? "")}`, atMs)
      : succeededAgain(failures, "service vector sync");
  const state: ServiceState = { ...previous, lastVectors: { atMs, ...report } };
  publish(paths, state);
  if (line !== null) logQuietly(host, line);
  return { state, vectorWorkLeft: report.state === "paused" };
}

/** null when the half may go on. */
function othersVectors(
  store: Store,
  settings: EmbedOn,
): { reason: string; pending: { documents: number; chunks: number } } | null {
  const held = store.vectorStatus();
  if (!held.present || held.documents + held.failed === 0) return null;
  const { model, passageTemplate: passage, maxTier } = settings;
  const fit = vectorFit(held, { model, passage });
  if (fit !== "other-model" && fit !== "other-passage") return null;
  const made =
    fit === "other-model"
      ? `the vectors are of the model ${held.model}, not ${model}`
      : "the vectors were made with another passage template";
  return {
    reason: `${made}; the service does not replace them: agent-whisker index embed does, with these settings`,
    pending: store.vectorPending({ model, passage, maxTier }),
  };
}

/**
 * Only for a round's own record: the service's first state still throws, since a service that cannot record itself at
 * all has not started.
 */
function publish(paths: ServicePaths, state: ServiceState): void {
  try {
    writeState(paths, state);
  } catch {
    // Intentionally ignored: see above.
  }
}

function logQuietly(host: Host, text: string): void {
  try {
    log(host, text);
  } catch {
    // A log that refuses the line (a full disk, a closed sink) loses the line only.
  }
}

/** null when line is the one that half wrote last: it is counted and not written. */
function failedAgain(failures: Failures, line: string, atMs: number): string | null {
  if (failures.rounds === 0) failures.sinceMs = atMs;
  failures.rounds++;
  if (failures.line === line) return null;
  failures.line = line;
  failures.runSinceMs = atMs;
  return line;
}

/** Nothing for a run's first round, so that a single failure's record is what it always was. */
function since(failures: Failures, atMs: number): { sinceMs?: number } {
  return failures.runSinceMs < atMs ? { sinceMs: failures.runSinceMs } : {};
}

function succeededAgain(failures: Failures, what: string): string | null {
  if (failures.rounds === 0) return null;
  const { rounds, sinceMs } = failures;
  failures.line = null;
  failures.rounds = 0;
  return `${what} succeeded after ${rounds} failed round${rounds === 1 ? "" : "s"} since ${isoTime(sinceMs)}`;
}

function ended(
  host: Host,
  startedMs: number,
  sessions: ServiceSessionsReport | undefined,
): Pick<ServiceState, "lastRunMs" | "lastRoundMs" | "lastSessions"> {
  const timed = { lastRunMs: startedMs, lastRoundMs: Math.max(0, host.now() - startedMs) };
  return sessions === undefined ? timed : { ...timed, lastSessions: sessions };
}

/**
 * Catches even non-StoreErrors: other programs own the source files, and their read failures must not stop this
 * service.
 */
function syncSessionsHalf(host: Host, store: Store): ServiceSessionsReport {
  try {
    const result = store.syncSessions(sessionRoots(host.env, host.homeDir));
    return { atMs: host.now(), ...result };
  } catch (error) {
    return { atMs: host.now(), error: failureOf(error) };
  }
}

/**
 * too-large and low-disk wait a full interval like the rest: neither changes within minutes, and retrying each round
 * would repeat the line. Only busy retries next round.
 */
export function compactHalf(store: Store, synced: readonly CompactFile[], attempts: Attempts, nowMs: number): string[] {
  const lines: string[] = [];
  for (const file of synced) {
    const last = attempts.get(file);
    if (last !== undefined && !last.busy && nowMs >= last.atMs && nowMs - last.atMs < COMPACT_INTERVAL_MS) continue;
    let result: CompactResult;
    try {
      result = store.compactDerived(file);
    } catch (error) {
      if (error instanceof StoreError && error.code === "MaintenanceInProgress") break;
      attempts.set(file, { atMs: nowMs, busy: false });
      lines.push(`service compaction of ${file} failed: ${describe(failureOf(error))}`);
      continue;
    }
    if (result.status === "absent" || result.status === "not-needed") continue;
    attempts.set(file, { atMs: nowMs, busy: result.status === "busy" });
    if (result.status === "compacted") {
      lines.push(
        `service compacted ${file}: ${mib(result.bytes)} to ${mib(result.afterBytes)} in ${result.durationMs} ms (${mib(result.freeBytes)} free before)`,
      );
    } else if (result.status === "too-large") {
      lines.push(
        `service compaction of ${file} skipped: ${mib(result.bytes - result.freeBytes)} of live data is too large`,
      );
    } else if (result.status === "low-disk") {
      lines.push(
        `service compaction of ${file} skipped: ${result.directory} has ${mib(result.availableBytes)} free, needs ${mib(result.neededBytes)}`,
      );
    }
  }
  return lines;
}

function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function failureOf(error: unknown): { code: string; message: string } {
  const code = error instanceof StoreError ? error.code : "Error";
  return { code, message: error instanceof Error ? error.message : String(error) };
}

function describe({ code, message }: { code: string; message: string }): string {
  return `${code}: ${oneLine(message)}`;
}

/** Maintenance or corruption means unavailable, not uninitialised: status is still reported. */
export function serviceStatus(host: Host): ServiceStatus {
  const home = resolveHome(host.env, host.homeDir);
  if (!hasStore(home)) return { initialised: false, running: false, state: null };
  const paths = servicePaths(home);
  return { initialised: true, running: serviceLockHeld(paths), state: readState(paths) };
}

export function serviceRunning(home: string): boolean {
  return serviceLockHeld(servicePaths(home));
}

/** Checks layout only, not databases, so that a maintenance lock does not delay a nudge. */
export function nudgeService(host: Host): boolean {
  return nudgeStore({ home: resolveHome(host.env, host.homeDir), nowMs: host.now() });
}

function checkInterval(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new RangeError(`${name} must be an integer from 1 to ${MAX_TIMER_MS} milliseconds`);
  }
  return value;
}

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * The log does not rotate, so a line is written only for start and stop, a changed failure, the first success after
 * failures, crashes and compaction outcomes. launchd adds no timestamps.
 */
function log(host: Host, text: string): void {
  host.err(`${new Date(host.now()).toISOString()} agent-whisker ${text}\n`);
}
