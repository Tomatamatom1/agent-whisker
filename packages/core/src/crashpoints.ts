// Crash points and process-exit injection for retained operations. The names and their order match the crash matrix
// in tests/fixtures/crash-points.json, which tests/core/crash.test.ts checks against this list.
// No production side effects unless AGENT_WHISKER_CRASH_AT is set.
import { InternalError } from "./errors.ts";

/** Crash-point names in the crash matrix's order. Each comment means "completed → not yet started". */
export const CRASH_POINTS = [
  // initStore
  "init.building", // Temporary directory and BUILDING created → write databases
  "init.filled", // All contents written and synced → remove BUILDING
  "init.renamed", // Renamed into place → sync parent directory
  // blobs.put
  "blob.tmp-written", // Temporary file written → sync it
  "blob.tmp-synced", // Temporary file synced → rename
  "blob.renamed", // Renamed into place → sync directory
  "blob.dir-synced", // Directory synced → return
  // append
  "append.inserted", // Journal and auxiliary rows inserted → commit
  "append.committed", // Committed → return
  // ingestFile
  "file.blobs-stored", // Blobs persisted → open write transaction
  "file.appended", // Event appended → commit
  "file.committed", // Committed → return
  // Projector
  "project.written", // State tables and cursor written → query and commit
  "project.committed", // state.db committed → end journal.db read transaction
  // removeDerived
  "derived.renamed", // derived/ renamed out of the way → create new derived/
  "derived.recreated", // New derived/ created → remove renamed directory
] as const;

/** Crash-point name. Used by crashPoint so misspelled names fail type checking. */
export type CrashPointName = (typeof CRASH_POINTS)[number];

/** Environment variable tests use to select a crash point. */
export const CRASH_ENV = "AGENT_WHISKER_CRASH_AT";

/** Crash-point exit code: 137, the shell exit status of a process killed by SIGKILL (128 + 9). */
export const CRASH_EXIT_CODE = 137;

const KNOWN: ReadonlySet<string> = new Set(CRASH_POINTS);

/**
 * Mark a crash point.
 *
 * - Unknown name: throw InternalError (a core bug, not caller misuse).
 *   Validate before reading the environment, so even a matching invalid name throws rather than exits.
 * - AGENT_WHISKER_CRASH_AT matches the name: `process.exit(137)` ends the process immediately.
 *   process.exit neither waits for async work nor commits open transactions. Committed SQLite transactions and synced
 *   files remain on disk; SQLite rolls back uncommitted work on next open. Tests rely on this to simulate a killed process.
 * - Otherwise return without doing anything.
 *
 * Read the environment on every call rather than caching at module load so tests can change it within one process.
 * No caller-held lock required; calls inside transactions are intentional (e.g. append.inserted runs after insertion, before commit).
 */
export function crashPoint(name: CrashPointName): void {
  if (!KNOWN.has(name)) throw new InternalError(`unknown crash point ${JSON.stringify(name)}`);
  if (process.env[CRASH_ENV] === name) process.exit(CRASH_EXIT_CODE);
}
