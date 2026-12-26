export type { ServiceErrorCode } from "./errors.ts";
export { ServiceError } from "./errors.ts";
export { type RecordedFailure, type RecordedSessions, stateFields } from "./files.ts";
export {
  ensureService,
  foreignPlist,
  installService,
  launchAgentState,
  restartService,
  uninstallService,
} from "./launch-agent.ts";
export { startService, stopService } from "./on-demand.ts";
export { nudgeService, runService, serviceRunning, serviceStatus } from "./runtime.ts";
export type { EnsureOutcome, RecordedVectors, RunServiceOutcome, ServiceState } from "./types.ts";
