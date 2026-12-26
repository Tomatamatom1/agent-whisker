import { realpathSync } from "node:fs";

export function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Resolution is best effort; the operation that follows decides how to report a missing or unreadable path.
    return path;
  }
}
