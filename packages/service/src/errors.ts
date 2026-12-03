// Service prerequisite and launchd errors. CLI preserves codes; core failures remain StoreErrors.

/**
 * ServiceError codes:
 * - NotAvailable: unsupported platform; the LaunchAgent requires macOS (darwin), and the on-demand service runs on
 *   macOS and Windows. CLI displays this code/message directly rather than treating an unsupported platform as a
 *   program bug.
 * - NoWrapper: the launcher (`<homeDir>/.local/bin/agent-whisker`, on Windows `agent-whisker.mjs` there) is missing or
 *   not a regular file; do not write a plist or start the service.
 * - NotInitialised: store is uninitialized; do not install a LaunchAgent.
 * - Launchd: id -u or launchctl failed (nonzero exit, timeout or spawn failure); message names command and exit code.
 * - Foreign: the plist at the service's label is not one install could have written (a person's edit or text, a link,
 *   a folder); install and uninstall leave it and the service launchd runs from it, and the message says what to do.
 * - NotStarted: on Windows, the operating system did not start the service process.
 * - StopPending: on Windows, the service was asked to stop and was still running when the wait ended; it stops after
 *   its round, and the stop file stays for it to remove.
 */
export type ServiceErrorCode =
  | "NotAvailable"
  | "NoWrapper"
  | "NotInitialised"
  | "Launchd"
  | "Foreign"
  | "NotStarted"
  | "StopPending";

/**
 * Service-detected failure. code identifies the category; message is one display-ready English line;
 * cause is the underlying error, if any. Include at most the first 200 characters of stderr's first
 * line, not full launchctl output, to identify the failure without flooding the display.
 */
export class ServiceError extends Error {
  readonly code: ServiceErrorCode;

  constructor(code: ServiceErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ServiceError";
    this.code = code;
  }
}
