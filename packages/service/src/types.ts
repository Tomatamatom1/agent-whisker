// Public service contracts: service.json plus runtime/LaunchAgent function arguments and results.
//
// Types only: no filesystem access, timers, locks, commands or other runtime side effects.
// Computation belongs to runtime.ts/launch-agent.ts; ServiceError belongs to errors.ts.
//
// Re-exported by index.ts; CLI service/nudge use status to select a message or serialize as JSON.
// Tests compare these shapes exactly. Extend ServiceState additively so older readers remain compatible.
import type { AgentsSetting, OpenStoreOptions, SyncIndexResult, SyncSessionsResult } from "@agent-whisker/core";

/**
 * StoreError encountered during a round: code is core's category (e.g. Busy or Corrupt), message
 * is the unchanged human-readable description, and atMs is host.now() in Unix milliseconds. sinceMs, from the second
 * round of a run of identical failures (the same code and message) on, is when the run's first round failed; absent
 * for a single failure and in a file an earlier service wrote.
 */
type ServiceRoundError = { code: string; message: string; atMs: number; sinceMs?: number };

/**
 * What the session half of a round did, atMs being host.now() when it ended: syncSessions' result with its own field
 * names (files, parsed, removed, unchanged, the missing sources, and off when the agent list leaves some out), or,
 * when it threw, the error: code is the StoreError code or Error for anything else, message unchanged, sinceMs as
 * lastError's (the first round of a run of identical session failures, from its second round on).
 */
export type ServiceSessionsReport =
  | ({ atMs: number } & SyncSessionsResult)
  | { atMs: number; error: { code: string; message: string; sinceMs?: number } };

/**
 * What the vector half of a round did (the semantic stage, core's syncVectors), atMs being host.now() when it ended:
 * core's VectorSyncResult without its duration. The vector half writes it as lastVectors and stateFields reads it
 * back, field by field, as this type. state is done (nothing pending), paused (the 30 s budget or a stop
 * ended it with work left, so the next round starts on the next tick) or failed (the endpoint failed three times in a
 * row, a store step threw, or vectors.db holds vectors of another model or passage template, which the service leaves
 * to a person's command: reason says which; no half follows for ten minutes). model is the model the half embedded for; embedded and failed are
 * what this half alone embedded and recorded as failed (documents the endpoint would not take, which are not tried
 * again until their text or the model changes); pending is what was left when it ended. After a store step's error,
 * embedded and failed are zero (what the half wrote before it is not counted) and pending is the last plan's.
 */
export type RecordedVectors = {
  atMs: number;
  state: "done" | "paused" | "failed";
  model: string;
  embedded: { documents: number; chunks: number };
  failed: number;
  pending: { documents: number; chunks: number };
  reason?: string;
};

/**
 * Contents of `<home>/run/service.json`, published atomically by temporary-file rename.
 * pid is the lock-holder's process.pid for display only; running state uses the lock, since PIDs
 * are reused. startedMs is host.now() after locking and before work, in Unix milliseconds; each
 * process rewrites all state. lastRunMs is the latest round start, success or failure, initially null.
 * lastResult is the latest successful syncIndex result, retained on failure and initially null.
 * lastError is the latest failed round's error (the document half: opening the store or syncIndex), cleared on
 * success; a failing session half never sets it. version is the version of the code the process runs, as runService
 * was given it; absent when it was not given, and in a file an earlier service wrote. lastRoundMs is how long the
 * latest round took, in milliseconds, success or failure. lastSessions is the latest session half's report, kept
 * through rounds that did not reach it (a failed document half, or none yet). Those two are absent until this process's
 * first round, with a wrong agent list (lastSessions), and in a file an earlier service wrote. lastVectors is the latest
 * vector half's report, written when that half ends, after the round's own fields: absent until a half ran, so also
 * when the semantic stage is not configured or is refused, and in a file an earlier service wrote; a service start
 * forgets it, since the file is rewritten whole. Stop leaves the final state unchanged; status separately checks the
 * lock to determine whether the service is still running.
 */
export type ServiceState = {
  pid: number;
  startedMs: number;
  lastRunMs: number | null;
  lastResult: SyncIndexResult | null;
  lastError: ServiceRoundError | null;
  version?: string;
  lastRoundMs?: number;
  lastSessions?: ServiceSessionsReport;
  lastVectors?: RecordedVectors;
};

/**
 * runService options: agents, the one required, is the agent list in force; tickMs checks for work (default 2000);
 * idleMs triggers a round since the previous start even without nudges (default 60000); vectorRetryMs is the least time
 * from a vector half that failed to the next one (default 600000). All three are integer milliseconds in 1..2^31-1,
 * otherwise runService rejects with RangeError. signal finishes the current round,
 * releases the lock and resolves stopped; without it the service runs until killed. observers are passed
 * explicitly to each round's store handle, omitted to disable observation, and never persisted or protocol-changing.
 */
export type RunServiceOptions = {
  tickMs?: number;
  idleMs?: number;
  vectorRetryMs?: number;
  signal?: AbortSignal;
  observers?: OpenStoreOptions["observers"];
  /**
   * The agent list the rounds go by: the one in force, which the caller decides (the CLI's from AGENT_WHISKER_AGENTS or
   * the launcher's line). Wrong, the service logs it once at start and collects no session.
   */
  agents: AgentsSetting;
  /**
   * The version of the code this process runs, kept in service.json for install and doctor, which restart a service of
   * another version than theirs (an update in place leaves the launcher as it was): the CLI passes its own.
   */
  version?: string;
};

/**
 * runService outcome: stopped after signal and lock release, or already-running with no work/writes because another
 * holder owns the lock.
 */
export type RunServiceOutcome = "stopped" | "already-running";

/**
 * serviceStatus result: initialised means openStore did not report NotAStore; when false, return
 * running: false/state: null without further inspection. running probes the exclusive service.lock
 * transaction without waiting. state is service.json, null if missing/unreadable, retained after shutdown.
 */
export type ServiceStatus = { initialised: boolean; running: boolean; state: ServiceState | null };

/**
 * installService result with absolute plistPath under `<homeDir>/Library/LaunchAgents/`.
 * installed means plist writing and/or bootstrap succeeded; already-installed means byte-current
 * content and a loaded service, with nothing changed.
 */
export type InstallOutcome = { status: "installed" | "already-installed"; plistPath: string };

/**
 * uninstallService result with the same plistPath: uninstalled means bootout and/or plist deletion
 * occurred; not-installed means neither a loaded service nor a plist existed, so nothing changed.
 */
export type UninstallOutcome = { status: "uninstalled" | "not-installed"; plistPath: string };

/**
 * ensureService result for Herdr startup: running means no commands were needed; kicked means
 * launchctl accepted kickstart for an existing plist, not that the process is already up.
 * not-installed means stopped with no plist and no commands; not-initialised means no store, in a data directory init
 * would create one in (any other NotAStore is thrown), without further inspection or creation. On Windows only: started means the service process was started (not that it
 * is up yet) and no-launcher that `<homeDir>/.local/bin/agent-whisker.mjs` does not exist, so nothing was started.
 */
export type EnsureOutcome = {
  status: "running" | "kicked" | "not-installed" | "not-initialised" | "started" | "no-launcher";
};

/**
 * stopService result (Windows): not-running means no service held the lock and no stop file was written; stopped, that
 * the service held the lock when the request was written and had released it within the wait; requested, that it was
 * still running when the wait ended and stops after its round.
 */
export type StopOutcome = "not-running" | "stopped" | "requested";
