// Run background indexing, query service status and provide best-effort nudges.
// The service lock enforces one instance; session-sync and compaction failures do not undo completed document indexing.
// What a round writes about itself (service.json, its log lines) is best effort: a round never ends the service by it.
// When the semantic stage is configured, each round ends with a vector half that embeds what the index holds and
// vectors.db lacks (core's syncVectors); it never holds the store across the endpoint's work, and its failure, the
// endpoint being down above all, never ends the service or delays the next round's indexing by more than its request.
// The half never replaces vectors another model or passage template made (only a person's command does), and after it
// fails no half starts for ten minutes.

import { existsSync, rmSync } from "node:fs";
import {
  type AgentsSetting,
  type CompactFile,
  type CompactResult,
  type EmbedOn,
  embedSettings,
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

/** Work-check interval in milliseconds: 2000. */
const DEFAULT_TICK_MS = 2_000;

/** Maximum idle interval between round starts without a nudge: 60000 milliseconds. */
const DEFAULT_IDLE_MS = 60_000;

/** Least time between compaction attempts on one database: 7 days. A busy attempt does not count. */
const COMPACT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Longest a round's vector half goes on starting plans: 30000 milliseconds, as syncVectors checks it between plans, so
 * a batch under way finishes. Work left then makes the next round start on the next tick, so a library embeds in
 * the background in pieces, and nothing waits on the half longer than a batch.
 */
const VECTOR_BUDGET_MS = 30_000;

/**
 * Least time from a vector half that ended failed to the next: 600000 milliseconds. An endpoint that hangs then costs
 * one batch deadline every ten minutes, not one each round; the document and session halves keep their own pace.
 */
const VECTOR_RETRY_MS = 600_000;

/** Maximum Node timer delay: 2^31-1 milliseconds. Reject larger values, which setTimeout treats as 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Run the background service until signal aborts. host supplies external access; options give the agent list the
 * rounds go by (agents, required: the service never reads AGENT_WHISKER_AGENTS itself) and select tickMs (default
 * 2000), idleMs (default 60000), vectorRetryMs (default 600000), signal and optional per-round store observers.
 * Observers are not persisted; omission disables observation. Return a Promise of already-running
 * if service.lock is held (no work/state/log writes), or stopped after the current round finishes,
 * locks release and timers clear. Rejections release locks: NotAStore before creating run/ or taking
 * the service lock; InvalidEvent for relative AGENT_WHISKER_HOME; RangeError for intervals outside
 * integer 1..2^31-1; other exceptions propagate. Before rejecting non-StoreErrors, try logging a
 * service-crashed stack trace because CLI prints only a summary; preserve the original if logging fails.
 * Before returning the Promise, synchronously verify the store, create run/, lock, write initial
 * state/log and run the first round. Thus state already contains its result and a second instance
 * sees already-running. Synchronous work blocks the event loop; signals are observed after the round.
 * An already-aborted signal still probes the lock, skips work, releases it and returns stopped.
 * Hold an exclusive service.lock transaction throughout; openStore's shared store lock lasts only
 * for each round, leaving maintenance unblocked between ticks. Create run/ (0700), service.lock
 * and service.json; rounds update document/session indexes, read harness session files and may compact the derived
 * indexes (compactHalf); with the semantic stage configured (AGENT_WHISKER_EMBED_URL and _MODEL in host.env) each round
 * then embeds what vectors.db lacks through the endpoint (vectorHalf), the one place the service sends text out and
 * waits on the network; log via host.err.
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
        // Logging may itself be the failure; preserve the original error.
      }
    }
    throw error;
  } finally {
    releaseServiceLock(lock);
  }
}

/**
 * This process's latest compaction attempt per database that was not absent or not-needed: when, and whether it was
 * busy. Kept in memory only, so each service start allows one more attempt; the thresholds block it unless the file
 * has refilled, which a session index with long growing sessions does within about a hundred rounds.
 */
type Attempts = Map<CompactFile, { atMs: number; busy: boolean }>;

/**
 * What one half of the rounds has logged about failing, in memory only, so a restart forgets it and the first failure
 * after a start is always written: line is the last failure line that half wrote (without its time), null after a
 * success; rounds counts the rounds that half failed since its last success; sinceMs is when the first of them failed;
 * runSinceMs is when the first round of the present run of identical failures (the same line) failed, the time the
 * log's one line for the run carries.
 */
type Failures = { line: string | null; rounds: number; sinceMs: number; runSinceMs: number };

/** This process's Failures of each half: the document half (a failed round), the session half and the vector half. */
type Halves = { round: Failures; sessions: Failures; vectors: Failures };

/** Validated timing settings for serve. */
type Timing = {
  observers?: RunServiceOptions["observers"];
  /** The agent list each round's store handle goes by. */
  agents: AgentsSetting;
  /** The version service.json records (RunServiceOptions.version). */
  version: string | undefined;
  tickMs: number;
  idleMs: number;
  /** Least time from a failed vector half to the next (RunServiceOptions.vectorRetryMs). */
  vectorRetryMs: number;
  signal: AbortSignal | undefined;
};

/**
 * After locking, write initial state/start log and loop on ticks until signal aborts; return stopped.
 * This daemon loop intentionally has no iteration cap; each iteration waits tickMs without spinning.
 * Abort clears its timer immediately, leaving no timers on stop. Run when nudge mtime changes,
 * not only increases, so clock rollback does not hide a nudge until idleMs. Sample before work so
 * nudges arriving during work trigger another round. The startup round consumes pre-start nudges.
 * Also run after idleMs since the previous round start, or if the clock moves before that start, and on the next tick
 * after a round whose vector half stopped with work left (vectorHalf). A round is runRound and then, when its document
 * half succeeded and no vector half failed within vectorRetryMs (or the clock went back past it), that vector half. An
 * abort ends a vector half under way at once (what it embedded stays), so the loop ends as soon as it does.
 * On win32 a file `run/stop` at a tick ends the loop like an abort, after removing the file.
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
  let vectorWorkLeft = false;
  /** Whether the last vector half failed less than vectorRetryMs ago (and not in the future: the clock went back). */
  const vectorsResting = (nowMs: number): boolean => {
    const last = state.lastVectors;
    return last?.state === "failed" && nowMs >= last.atMs && nowMs - last.atMs < timing.vectorRetryMs;
  };
  const round = async (): Promise<void> => {
    state = runRound(host, home, paths, state, timing, attempts, halves);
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
    if (!nudged && !idle && !vectorWorkLeft) continue;
    seenNudge = nudge;
    await round();
  }
  log(host, "service stopped");
  return "stopped";
}

/**
 * Run one round: openStore with check/yieldCheck false, syncIndex, syncSessionsHalf, compactHalf, then close.
 * Compaction comes last, so it never interrupts this process's index rebuild or session scan, and inside the round,
 * so the shared lock keeps maintenance from moving the files it rewrites. On success update lastResult and clear
 * lastError, then log the lines below (state is written first, as everywhere here). On StoreError, retain the
 * previous lastResult, record { code, message, atMs } and retry on a later tick without exiting. Other errors
 * propagate, rejecting runService. In either outcome, lastRunMs is the start time, lastRoundMs the time from it to the
 * end of the work (0 when the clock went back), and lastSessions the session half's report when the round reached it,
 * the previous one otherwise; write state before logs so state is correct even if logging fails.
 * Writing the state and the lines is best effort (publish, logQuietly): when run/ cannot be written (its permissions,
 * a full disk) the new state is still returned and kept in memory, so the next round builds on it and writes it once
 * it can, and a line the log refuses is skipped. Why: an exit here is restarted by launchd into the same failure.
 * The lines, in order: the document half's (`service round failed: <code>: <message>`, or after failures `service
 * round succeeded after …`), the session half's (`service sessions sync failed: …` or `… succeeded after …`), then
 * compactHalf's. A half's failure line is written only when it differs from the last one that half wrote (halves,
 * updated in place, through failedAgain and succeededAgain), and its error record (lastError, lastSessions.error)
 * then carries sinceMs, the first round of that run of identical failures, from the run's second round on (since).
 * Skip costly per-round quick_check (syncIndex reports index Corrupt); no yield timer for a synchronous handle. Return
 * new state.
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
 * The vector half of a round: when the semantic stage is configured (embedSettings on; not configured and refused
 * cost nothing and leave the state as it was, with no lastVectors), embed what the index holds and vectors.db lacks
 * through core's syncVectors for at most VECTOR_BUDGET_MS, then record the result in lastVectors, written as soon as the
 * half ends. The store opens for each step (plan, apply) and closes before the endpoint is asked again, so no shared
 * lock is held while it works; timing.signal ends the half under way, keeping what was embedded (paused). Return the
 * new state and whether the next round should start on the next tick: only when the half ended paused with work left.
 * First the half asks whether the stored vectors fit its settings (vectorFit): vectors of another model or passage
 * template, in a file that holds any row, were made by a person's command with other settings, and only such a command
 * replaces them, so the half embeds and deletes nothing and records failed, saying so and naming `agent-whisker index
 * embed`, with what its settings would embed as pending. Vectors of other revisions of the code it replaces: an upgrade
 * is no disagreement. The service never retries what failed or was shortened.
 * Nothing here ends the service: an endpoint that is down ends the half failed with core's reason, and a store step that
 * throws (maintenance, a damaged or newer vectors.db), whatever it throws, is recorded as failed with its code and
 * message, no counts (what the half wrote before it is not counted) and the last plan's pending. A failure is logged
 * once while its reason stays the same (failedAgain), and serve starts the next half no sooner than vectorRetryMs later;
 * the first half after failures says it succeeded (succeededAgain). Paused and done write no line. A request that does
 * not answer holds the next round up to its deadline (Host.embedTimeouts.batchMs, 120 s), as the round's own work holds
 * it.
 */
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
  const { observers, agents, signal } = timing;
  const withStore = <T>(step: (store: Store) => T): T => {
    const store = openStore({ observers, home, check: false, yieldCheck: false, agents });
    try {
      return step(store);
    } finally {
      store.close();
    }
  };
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

/**
 * Why the vector half must leave vectors.db as it is, with what its settings would embed: the file holds rows made for
 * another model or passage template than settings' (vectorFit), which only a person's command replaces. null when the
 * half may go on: no vectors yet, none in the file, vectors that fit, or vectors of other revisions of the code. Reads
 * only; throws what vectorStatus and vectorPending throw.
 */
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
 * writeState(paths, state), best effort: any error (run/ not writable, a full disk) is swallowed, the caller keeping
 * state in memory for the next round to write. Only for a round's own record (runRound): the service's first state
 * at start still throws, since a service that cannot record itself at all has not started.
 */
function publish(paths: ServicePaths, state: ServiceState): void {
  try {
    writeState(paths, state);
  } catch {
    // Intentionally ignored: see above.
  }
}

/** log(host, text), best effort: a log that refuses the line (a full disk, a closed sink) loses the line only. */
function logQuietly(host: Host, text: string): void {
  try {
    log(host, text);
  } catch {
    // Intentionally ignored: see above.
  }
}

/**
 * Count one more failed round of a half in failures (the first since a success also sets sinceMs to atMs) and return
 * line to write, or null when line is the one that half wrote last (the same code and message): it is then counted
 * and not written. line becomes the half's last line; a line that differs starts a new run (runSinceMs = atMs).
 */
function failedAgain(failures: Failures, line: string, atMs: number): string | null {
  if (failures.rounds === 0) failures.sinceMs = atMs;
  failures.rounds++;
  if (failures.line === line) return null;
  failures.line = line;
  failures.runSinceMs = atMs;
  return line;
}

/**
 * The sinceMs an error record of a half carries after failedAgain: the first round of its present run of identical
 * failures when that is earlier than atMs, the round that just failed; nothing for the run's first round, so a single
 * failure's record is what it always was.
 */
function since(failures: Failures, atMs: number): { sinceMs?: number } {
  return failures.runSinceMs < atMs ? { sinceMs: failures.runSinceMs } : {};
}

/**
 * A success of a half: after failures, reset failures and return `<what> succeeded after <n> failed round(s) since
 * <ISO time of the first>`; with none, null (a success writes nothing).
 */
function succeededAgain(failures: Failures, what: string): string | null {
  if (failures.rounds === 0) return null;
  const { rounds, sinceMs } = failures;
  failures.line = null;
  failures.rounds = 0;
  return `${what} succeeded after ${rounds} failed round${rounds === 1 ? "" : "s"} since ${isoTime(sinceMs)}`;
}

/**
 * The fields every round sets: lastRunMs (startedMs), lastRoundMs (host.now() - startedMs, at least 0) and, when the
 * round reached the session half, lastSessions; without it the previous lastSessions stands.
 */
function ended(
  host: Host,
  startedMs: number,
  sessions: ServiceSessionsReport | undefined,
): Pick<ServiceState, "lastRunMs" | "lastRoundMs" | "lastSessions"> {
  const timed = { lastRunMs: startedMs, lastRoundMs: Math.max(0, host.now() - startedMs) };
  return sessions === undefined ? timed : { ...timed, lastSessions: sessions };
}

/**
 * Sync sessions after document indexing via store.syncSessions(sessionRoots(...)); return the report service.json
 * keeps as lastSessions: the result, or the error, each with host.now() as atMs. Any error (Corrupt, Busy or
 * source-filesystem errors) is reported, and runRound logs it; lastResult and lastError describe document work, so a
 * session failure does not fail the round. Suppress even non-StoreErrors because other programs own the source files;
 * their read failures must not stop this service. Logs nothing itself.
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
 * Compact each database in synced (those this round synced without error; a failed one is left to its own log line)
 * whose last attempt in this process is older than COMPACT_INTERVAL_MS, was busy, or lies in the future (the clock
 * went back). Return the log lines: one for compacted, too-large, low-disk or failed, none for absent, not-needed or
 * busy (busy retries next round). too-large and low-disk wait a full interval like the rest: neither changes within
 * minutes, and retrying each round would repeat the line. A failure of any kind is a line, never an exception;
 * MaintenanceInProgress (the handle yielded) ends compaction for this round without a line or an attempt.
 * store is the round's open handle, of which only compactDerived is called; attempts is updated in place; nowMs is
 * the host clock. Exported for tests, which drive it with a stub store.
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

/** Bytes as MiB with one decimal, for log lines. */
function mib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** An error's code (the StoreError code, or Error for anything else) and its message, unchanged. */
function failureOf(error: unknown): { code: string; message: string } {
  const code = error instanceof StoreError ? error.code : "Error";
  return { code, message: error instanceof Error ? error.message : String(error) };
}

/** A failure (failureOf's, or a StoreError) as `<code>: <message>`, the message on one line. */
function describe({ code, message }: { code: string; message: string }): string {
  return `${code}: ${oneLine(message)}`;
}

/**
 * Return initialization, running-lock probe and service.json state. Uninitialized stores return
 * { initialised: false, running: false, state: null } without inspecting run/ or creating anything.
 * Do not create run/ or lock files or wait for locks. Throws resolveHome InvalidEvent and unexpected
 * filesystem/SQLite errors. Maintenance/corruption means unavailable, not uninitialized; still report status.
 */
export function serviceStatus(host: Host): ServiceStatus {
  const home = resolveHome(host.env, host.homeDir);
  if (!hasStore(home)) return { initialised: false, running: false, state: null };
  const paths = servicePaths(home);
  return { initialised: true, running: serviceLockHeld(paths), state: readState(paths) };
}

export function serviceRunning(home: string): boolean {
  return serviceLockHeld(servicePaths(home));
}

/**
 * Nudge via nudgeStore({ home: resolveHome(...), nowMs: host.now() }); the next tick sees the
 * changed mtime and runs. Return true if nudged, false without changes if home is not a store.
 * A stopped service consumes existing nudges in its startup round. Check pre-lock layout only,
 * not databases: missing truth files do not prevent nudging, maintenance locks do not delay it,
 * and it neither creates derived/ nor cleans temporary files. No database or service.lock access.
 * Throws InvalidEvent for relative AGENT_WHISKER_HOME or a negative/nonfinite clock value; filesystem
 * errors propagate (such as ENOTDIR for a file at run/). CLI nudge catches all errors and exits 0.
 */
export function nudgeService(host: Host): boolean {
  return nudgeStore({ home: resolveHome(host.env, host.homeDir), nowMs: host.now() });
}

/** Validate an integer interval in 1..2^31-1 milliseconds; throw RangeError for caller mistakes. */
function checkInterval(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new RangeError(`${name} must be an integer from 1 to ${MAX_TIMER_MS} milliseconds`);
  }
  return value;
}

/**
 * Wait for ms or signal, whichever comes first, cleaning the timer/listener in either case.
 * Return immediately if already aborted. Never rejects.
 */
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
 * Write `<ISO time> agent-whisker <text>` to host.err (service.log under LaunchAgent).
 * Logs do not rotate, so log only start/stop, a half's failure (the vector half's included) when it differs from the one
 * that half last wrote, the first success after failures, crashes and compaction outcomes (at most one line per
 * database per compaction interval). Use host.now() because launchd adds no timestamps.
 */
function log(host: Host, text: string): void {
  host.err(`${new Date(host.now()).toISOString()} agent-whisker ${text}\n`);
}
