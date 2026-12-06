// Export service runtime, status, nudge and installation APIs.
// Inject external commands through Host; public entry points do not depend on CLI implementation.
export type { ServiceErrorCode } from "./errors.ts";
export { ServiceError } from "./errors.ts";
export { type RecordedFailure, type RecordedSessions, type RecordedVectors, stateFields } from "./files.ts";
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
export type { EnsureOutcome, RunServiceOutcome, ServiceState, ServiceVectorsReport } from "./types.ts";
