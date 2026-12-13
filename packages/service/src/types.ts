// Extend ServiceState additively so that older readers stay compatible.
import type {
  AgentsSetting,
  ExtractionResult,
  OpenStoreOptions,
  SyncIndexResult,
  SyncSessionsResult,
} from "@agent-whisker/core";

/**
 * code is core's StoreError category. sinceMs, from the second round of a run of identical failures on, is when the
 * run's first round failed.
 */
type ServiceRoundError = { code: string; message: string; atMs: number; sinceMs?: number };

/** On a throw, code is the StoreError code, or Error for anything else. */
export type ServiceSessionsReport =
  | ({ atMs: number } & SyncSessionsResult)
  | { atMs: number; error: { code: string; message: string; sinceMs?: number } };

/**
 * paused: the 30 s budget or a stop ended the half with work left. failed: the endpoint failed three times in a row, a
 * store step threw, or vectors.db holds vectors of another model or passage template, which is left to a person's
 * command; no half follows for ten minutes. Documents counted in failed are not tried again until their text or the
 * model changes. After a store step's error, embedded and failed are zero and pending is the last plan's.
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
 * `<home>/run/service.json`, published by temporary-file rename. pid is for display only: whether the service runs is
 * the lock's answer, since PIDs are reused. lastError covers the document half only and clears on success.
 * Optional fields are absent in a file an earlier service wrote; lastVectors is also forgotten at service start, since
 * the file is rewritten whole. Stop leaves the final state in place.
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
  lastEvidence?: ExtractionResult & { atMs: number };
};

/**
 * Defaults: tickMs 2000, idleMs 60000, vectorRetryMs 600000; each must be an integer in 1..2^31-1, otherwise
 * RangeError. signal finishes the current round and releases the lock. observers are never persisted.
 */
export type RunServiceOptions = {
  tickMs?: number;
  idleMs?: number;
  vectorRetryMs?: number;
  signal?: AbortSignal;
  observers?: OpenStoreOptions["observers"];
  /** A wrong list is logged once at start, and then no session is collected. */
  agents: AgentsSetting;
  /**
   * Kept in service.json for install and doctor, which restart a service of another version than theirs: an update in
   * place leaves the launcher as it was.
   */
  version?: string;
};

export type RunServiceOutcome = "stopped" | "already-running";

export type ServiceStatus = { initialised: boolean; running: boolean; state: ServiceState | null };

export type InstallOutcome = { status: "installed" | "already-installed"; plistPath: string };

export type UninstallOutcome = { status: "uninstalled" | "not-installed"; plistPath: string };

/**
 * kicked: launchctl accepted kickstart, not that the process is up. not-initialised: no store in a directory init would
 * create one in (any other NotAStore is thrown). Windows only: started (the process was started, not that it is up)
 * and no-launcher (`<homeDir>/.local/bin/agent-whisker.mjs` is missing).
 */
export type EnsureOutcome = {
  status: "running" | "kicked" | "not-installed" | "not-initialised" | "started" | "no-launcher";
};

/** requested: the service was still running when the wait ended, and stops after its round. */
export type StopOutcome = "not-running" | "stopped" | "requested";
