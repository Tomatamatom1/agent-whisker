import fs from "node:fs";
import { posix, win32 } from "node:path";

// How taskstate compares the directories of a session and of the entries it wrote. On Windows a path names one folder
// in any case and with either separator: VS Code's terminal reports `c:\Users\me\api` where Git Bash and Explorer report
// `C:\Users\me\api`. On every other platform a path is compared exactly as resolved, case and all. Each function takes
// the platform (process.platform by default), so tests run the Windows rules on every platform.

const rulesOf = (platform) => (platform === "win32" ? win32 : posix);

/**
 * A directory's comparison key: on win32 the path normalized (`/` to `\`, no trailing separator but at its root) and
 * lowercased; elsewhere the path as given. Two directories are the same when their keys are equal.
 */
export function dirKey(dir, platform = process.platform) {
  if (platform !== "win32") return dir;
  const normal = win32.normalize(dir);
  const root = win32.parse(normal).root;
  return (normal.length > root.length ? normal.replace(/\\+$/, "") : normal).toLowerCase();
}

/**
 * The session's directory from a working directory (a hook input's cwd, the process's, a task entry's), resolved
 * through links with the platform's own spelling (realpathSync.native: on Windows the case on disk), so it compares
 * as the cwd an entry recorded; a directory that no longer exists, resolved lexically. null for a value that is not an
 * absolute path. realpath is fs.realpathSync.native by default (a test passes its own).
 */
export function resolveDir(cwd, platform = process.platform, realpath = fs.realpathSync.native) {
  const rules = rulesOf(platform);
  if (typeof cwd !== "string" || !rules.isAbsolute(cwd)) return null;
  try {
    return realpath(cwd);
  } catch {
    return rules.resolve(cwd);
  }
}

/** Whether directory a lies inside directory b (both absolute), component by component, under dirKey's rule. */
export function dirInside(a, b, platform = process.platform) {
  const [inner, outer] = [dirKey(a, platform), dirKey(b, platform)];
  const sep = rulesOf(platform).sep;
  return inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/**
 * Whether directory here is the directory dir a task was opened in, or inside it; the root and home (null when
 * unknown) lie above every project, so as dir each counts only as itself. All three are absolute and resolved alike.
 */
export function openedIn(here, dir, home, platform = process.platform) {
  const key = dirKey(dir, platform);
  if (dirKey(here, platform) === key) return true;
  const wide = key === dirKey(rulesOf(platform).parse(dir).root, platform) || (home !== null && key === dirKey(home, platform));
  return !wide && dirInside(here, dir, platform);
}

/**
 * Whether an entry's directory is near the session's directory dir: the same, or one above or below it where neither
 * of the two is home (null when unknown) or the root, which lie above every project and so count only as themselves.
 * Returns the test for one entry's directory.
 */
export function nearDir(dir, home, platform = process.platform) {
  const key = dirKey(dir, platform);
  const wide = new Set([dirKey(rulesOf(platform).parse(dir).root, platform)]);
  if (home !== null) wide.add(dirKey(home, platform));
  return (d) => {
    const other = dirKey(d, platform);
    if (other === key) return true;
    return !wide.has(other) && !wide.has(key) && (dirInside(dir, d, platform) || dirInside(d, dir, platform));
  };
}
