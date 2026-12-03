// Core's two error types: StoreError (callers branch on code) and InternalError (a core bug).
//
// ERROR_CODES lists every code core throws, each with its meaning, the three converter codes and the exclusion code
// (NotAvailable, ConvertFailed, NoTextLayer, Excluded) among them.
//
// Usage in other modules:
// - Throw StoreError for specified errors; the ErrorCode string union catches misspelled codes.
// - Codes tell callers what to do: invalid journal input is InvalidEvent; invalid read-only query
//   arguments are InvalidArgument (wrap query validation in asArgumentCheck). Follow this distinction
//   in new functions rather than reusing an unrelated code. Build these two with invalidArgument and invalidEvent,
//   so that each throw site names its code.
// - Throw InternalError for violated core invariants, such as projecting after appending in the same
//   write transaction or passing an unknown crash point. Callers must not treat these bugs as expected errors.
// - The public index.ts exports StoreError, not InternalError.

/**
 * Every code core throws, each with its meaning: the storage, journal and ingestion codes, followed by three
 * converter codes, the ingest exclusion code and the session-read code.
 *
 * Uses an `as const` array rather than an enum: Node's type stripping does not support enums (AGENTS.md: "erasable syntax only").
 * Tests compare this array against a fixed table, item by item.
 */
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

/** One of the specified error codes. */
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Scalar error details for people and logs, such as `{ file: "journal.db" }` for `Corrupt`.
 * Scalars only so JSON logs can preserve them as-is. Never put document or session text, payloads or key values in
 * details: that content is the user's private data, and details are shown and logged.
 */
export type ErrorDetails = Readonly<Record<string, string | number | boolean | null>>;

/** Options for constructing a StoreError. */
type StoreErrorOptions = {
  /** Underlying error, such as one thrown by node:sqlite; stored as ES2022 `Error.cause`. */
  cause?: unknown;
  /** Additional details; see ErrorDetails. */
  details?: ErrorDetails;
};

/**
 * Error core throws to callers. Branch on `code`, not `message`: messages are for people and may change.
 *
 * Parameters:
 * - `code`: a specified error code.
 * - `message`: human-readable explanation. Do not include document or session text, payloads, or key values.
 * - `options.cause`, `options.details`: see StoreErrorOptions.
 *
 * No side effects.
 */
export class StoreError extends Error {
  /** Specified error code. */
  readonly code: ErrorCode;
  /** Additional details; undefined if omitted at construction. */
  readonly details: ErrorDetails | undefined;

  constructor(code: ErrorCode, message: string, options: StoreErrorOptions = {}) {
    // Pass cause only when supplied: `{ cause: undefined }` creates an own error.cause property with value undefined.
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    this.name = "StoreError";
    this.code = code;
    this.details = options.details;
  }
}

/**
 * A StoreError of code InvalidArgument (an invalid read-only query argument) with message, and details when given
 * (none otherwise); no cause. Returns the error for the caller to throw, so the code is named at the throw site.
 */
export function invalidArgument(message: string, details?: ErrorDetails): StoreError {
  return new StoreError("InvalidArgument", message, details === undefined ? {} : { details });
}

/**
 * A StoreError of code InvalidEvent (invalid journal input, or a foundation check that asArgumentCheck may relabel)
 * with message, and details when given (none otherwise); no cause. Returns the error for the caller to throw.
 */
export function invalidEvent(message: string, details?: ErrorDetails): StoreError {
  return new StoreError("InvalidEvent", message, details === undefined ? {} : { details });
}

/**
 * Run query argument validation, rethrowing InvalidEvent as InvalidArgument and other errors unchanged. Return check's result.
 *
 * Scope, tier, document ID, and path validators (checkScope, checkTier, etc. in ids.ts) validate event fields and throw InvalidEvent.
 * search, catalog, readSection, and resolveProject reuse them but write no events. InvalidEvent leaves callers (usually models
 * calling MCP tools) unsure what to fix; this wrapper reports InvalidArgument instead.
 * Preserve message and details, with the original error as cause. check must be pure validation: no database reads or writes of any kind.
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
 * A core bug: an invariant that only core itself can violate was broken.
 *
 * Deliberately not a StoreError subclass: callers branching on `if (e instanceof StoreError)` must not
 * swallow a bug as a recoverable application error.
 */
export class InternalError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    this.name = "InternalError";
  }
}
