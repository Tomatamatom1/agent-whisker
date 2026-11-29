// Best-effort path resolution shared by the CLI; a missing or unreadable path is returned unchanged so the actual
// operation reports the error.
import { realpathSync } from "node:fs";

/**
 * Returns the real path of `path`, or the original string when resolution fails. Never throws a resolution error;
 * reads the file system only and needs no lock or transaction.
 */
export function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Resolution is best effort; the operation that follows decides how to report a missing or unreadable path.
    return path;
  }
}
