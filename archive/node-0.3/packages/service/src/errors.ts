/**
 * - NotAvailable: the LaunchAgent requires macOS; the on-demand service runs on macOS and Windows.
 * - Foreign: the plist at the service's label is not one install could have written (a person's edit, a link, a
 *   folder); install and uninstall leave it, and the service launchd runs from it, alone.
 * - StopPending: on Windows, the service was still running when the wait ended; it stops after its round, and the stop
 *   file stays for it to remove.
 */
export type ServiceErrorCode =
  | "NotAvailable"
  | "NoWrapper"
  | "NotInitialised"
  | "Launchd"
  | "Foreign"
  | "NotStarted"
  | "StopPending";

/** message is one display-ready line: of launchctl's stderr, at most the first 200 characters of its first line. */
export class ServiceError extends Error {
  readonly code: ServiceErrorCode;

  constructor(code: ServiceErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ServiceError";
    this.code = code;
  }
}
