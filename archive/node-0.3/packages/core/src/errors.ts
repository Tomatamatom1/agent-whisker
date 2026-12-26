// Codes tell callers what to do: invalid journal input is InvalidEvent; invalid read-only query arguments are
// InvalidArgument (wrap query validation in asArgumentCheck). Keep this distinction in new functions rather than
// reusing an unrelated code. InternalError is a core bug and is not exported.

/** An `as const` array rather than an enum: Node's type stripping does not support enums. */
export const ERROR_CODES = [
  "NotAStore", // Wrong application_id or data-directory layout
  "StoreTooNew", // user_version exceeds the supported version
  "AlreadyInitialized", // initStore target exists and is not an empty directory
  "Busy", // Timed out waiting for the write lock
  "MaintenanceInProgress", // Maintenance is active or queued; this handle is closed
  "BarrierTimeout", // Maintenance timed out waiting for the exclusive lock
  "Closed", // Handle is closed
  "InvalidEvent", // Invalid journal input (event fields, payloads, ingested files); also used by other foundation argument checks
  "InvalidArgument", // Invalid query/read arguments (search, catalog, readSection, resolveProject, three session calls): fix arguments and retry
  "MissingBlob", // A blob required by an event or read is missing
  "MissingSource", // Extraction: an input file or the source PDF is no longer on disk
  "CorruptBlob", // Blob contents do not match its hash
  "NoSuchDocument", // Referenced document does not exist
  "Corrupt", // A database is damaged: not a database, the wrong identity, or failed integrity checks; details identifies the file, and a derived file's message names agent-whisker index repair
  "StorageFailed", // A file of the store cannot be read or written (its permissions, a full disk, an I/O error): not damage; details { file, sqlite }, the message keeps the system's and names no command; nothing is rebuilt, deleted or retried because of it
  "UnsupportedFormat", // Ingestion: no extractor for the extension
  "NotUtf8", // Ingestion: file is not valid UTF-8
  "NotACharBoundary", // Source read: offset is not on a character boundary
  "NotAvailable", // Ingestion: required external converter is unavailable (install it and retry); also SQLite without the FTS5 features the index needs, and extraction that is off, not configured or refused by its endpoint
  "ConvertFailed", // Ingestion: converter timed out, exited nonzero, or exceeded the output limit (other files can still be ingested)
  "NoTextLayer", // Ingestion: PDF yields no text (a scan needs OCR first)
  "Excluded", // Ingestion: the path is a directory holding .agent-whisker-exclude or lies below one (other files can still be ingested)
  "NoSuchSession", // Session read: session is absent from the index or its file is gone (find its ID with sessions search first)
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Scalars only so JSON logs can preserve them as-is. Never put document or session text, payloads or key values in
 * details: that content is the user's private data, and details are shown and logged.
 */
export type ErrorDetails = Readonly<Record<string, string | number | boolean | null>>;

type StoreErrorOptions = {
  cause?: unknown;
  details?: ErrorDetails;
};

/**
 * Branch on `code`, not `message`: messages are for people and may change. The message must not include document or
 * session text, payloads, or key values.
 */
export class StoreError extends Error {
  readonly code: ErrorCode;
  readonly details: ErrorDetails | undefined;

  constructor(code: ErrorCode, message: string, options: StoreErrorOptions = {}) {
    // Pass cause only when supplied: `{ cause: undefined }` creates an own error.cause property with value undefined.
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    this.name = "StoreError";
    this.code = code;
    this.details = options.details;
  }
}

/** Returned rather than thrown, so each throw site names its code. */
export function invalidArgument(message: string, details?: ErrorDetails): StoreError {
  return new StoreError("InvalidArgument", message, details === undefined ? {} : { details });
}

export function invalidEvent(message: string, details?: ErrorDetails): StoreError {
  return new StoreError("InvalidEvent", message, details === undefined ? {} : { details });
}

/**
 * Relabels InvalidEvent as InvalidArgument. Read-only queries reuse the event-field validators in ids.ts, and
 * InvalidEvent would leave their callers (usually models calling MCP tools) unsure what to fix. check must be pure
 * validation: no database reads or writes.
 */
export function asArgumentCheck<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (!(error instanceof StoreError) || error.code !== "InvalidEvent") throw error;
    throw new StoreError("InvalidArgument", error.message, {
      cause: error,
      ...(error.details === undefined ? {} : { details: error.details }),
    });
  }
}

/**
 * A core bug. Deliberately not a StoreError subclass: callers branching on `instanceof StoreError` must not swallow a
 * bug as a recoverable error.
 */
export class InternalError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    this.name = "InternalError";
  }
}
