// The names and their order must match the crash matrix in tests/fixtures/crash-points.json. No production side
// effects unless AGENT_WHISKER_CRASH_AT is set.
import { InternalError } from "./errors.ts";

/** Each comment means "completed → not yet started". */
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

export type CrashPointName = (typeof CRASH_POINTS)[number];

export const CRASH_ENV = "AGENT_WHISKER_CRASH_AT";

/** The shell exit status of a process killed by SIGKILL (128 + 9). */
export const CRASH_EXIT_CODE = 137;

const KNOWN: ReadonlySet<string> = new Set(CRASH_POINTS);

/**
 * process.exit neither waits for async work nor commits open transactions, so it stands in for a killed process. The
 * name is validated before the environment is read, so a matching invalid name throws rather than exits. The
 * environment is read on every call so tests can change it within one process.
 */
export function crashPoint(name: CrashPointName): void {
  if (!KNOWN.has(name)) throw new InternalError(`unknown crash point ${JSON.stringify(name)}`);
  if (process.env[CRASH_ENV] === name) process.exit(CRASH_EXIT_CODE);
}
