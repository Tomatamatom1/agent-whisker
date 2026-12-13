import fs from "node:fs";
import { dirname, join, posix, win32 } from "node:path";

// On Windows a path names one folder in any case and with either separator: VS Code's terminal reports
// `c:\Users\me\api` where Git Bash and Explorer report `C:\Users\me\api`. Elsewhere paths compare exactly as resolved.

const rulesOf = (platform) => (platform === "win32" ? win32 : posix);

export function dirKey(dir, platform = process.platform) {
  if (platform !== "win32") return dir;
  const normal = win32.normalize(dir);
  const root = win32.parse(normal).root;
  return (normal.length > root.length ? normal.replace(/\\+$/, "") : normal).toLowerCase();
}

/** Resolve links, falling back to the lexical path of a vanished directory. */
export function resolveDir(cwd, platform = process.platform, realpath = fs.realpathSync.native) {
  const rules = rulesOf(platform);
  if (typeof cwd !== "string" || !rules.isAbsolute(cwd)) return null;
  try {
    return realpath(cwd);
  } catch {
    return rules.resolve(cwd);
  }
}

export function dirInside(a, b, platform = process.platform) {
  const [inner, outer] = [dirKey(a, platform), dirKey(b, platform)];
  const sep = rulesOf(platform).sep;
  return inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/** The root and home lie above every project, so a task opened in either covers only that directory itself. */
export function openedIn(here, dir, home, platform = process.platform) {
  const key = dirKey(dir, platform);
  if (dirKey(here, platform) === key) return true;
  const wide = key === dirKey(rulesOf(platform).parse(dir).root, platform) || (home !== null && key === dirKey(home, platform));
  return !wide && dirInside(here, dir, platform);
}

/**
 * Near: the same directory, or one above or below it where neither is home or the root, which lie above every project
 * and so count only as themselves.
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

/** A .git file marks a linked worktree just as a .git directory marks a checkout. */
export function sameProject(a, b) {
  let inner = dirInside(a, b) ? a : b;
  const outer = dirKey(inner === a ? b : a);
  while (dirKey(inner) !== outer) {
    if (fs.existsSync(join(inner, ".git"))) return false;
    const parent = dirname(inner);
    if (parent === inner) return false;
    inner = parent;
  }
  return true;
}
