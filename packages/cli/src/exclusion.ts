// Where a library document's file lies on this device, and whether an exclusion marker (.agent-whisker-exclude) is
// over it, from the source label catalog lists: a user-scope label is relative to the home directory (absolute outside
// it), a project's relative to the project's root. Used by `exclude add --hide-ingested` (which documents lie under a
// directory), `search --json`'s avoided counts and `catalog --removed`'s excluded marks. Reads only directory entries
// (core's holdsExcludeMarker); never opens a document's file.
import { realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { holdsExcludeMarker, type ResolvedProject } from "@agent-whisker/core";

/**
 * The absolute path a document's source label stands for: under homeDir for the user scope, under the project's root
 * for the current project's scope, the label itself when absolute; null for another project's document (its root is
 * not known here). Pure.
 */
export function documentPath(
  doc: { scope: string; source: string },
  homeDir: string,
  project: ResolvedProject | null,
): string | null {
  const label = doc.source.startsWith("~/") ? doc.source.slice(2) : doc.source;
  if (isAbsolute(label)) return label;
  if (doc.scope === "user") return join(homeDir, label);
  if (project !== null && doc.scope === project.scope) return join(project.root, label);
  return null;
}

/** Whether path lies at or below dir, both compared as real paths (the longest existing part resolved). */
export function isUnder(path: string, dir: string): boolean {
  const real = (at: string): string => {
    try {
      return realpathSync.native(at);
    } catch {
      const parent = resolve(at, "..");
      return parent === at ? at : join(real(parent), basename(at));
    }
  };
  const inside = relative(real(dir), real(path));
  return inside === "" || !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

/**
 * A check of whether an absolute path lies at or below a directory holding the marker, with each directory looked up
 * once per checker (a marker found on the way up answers for every path below it). A lookup that fails counts as no
 * marker here: the answer only sorts hidden documents for display, and ingest's own check stays strict.
 */
export function markerChecker(): (path: string) => boolean {
  const known = new Map<string, boolean>();
  const marked = (dir: string): boolean => {
    const cached = known.get(dir);
    if (cached !== undefined) return cached;
    const parent = resolve(dir, "..");
    let answer = parent !== dir && marked(parent);
    if (!answer) {
      try {
        answer = holdsExcludeMarker(dir);
      } catch {
        answer = false;
      }
    }
    known.set(dir, answer);
    return answer;
  };
  return (path) => marked(resolve(path, ".."));
}

/**
 * The folder filter catalog takes for the documents of one scope that lie under the absolute directory dir: the
 * user scope's labels relative to homeDir (absolute outside it), a project's relative to its root, both compared as
 * real paths; null when no label of that scope can lie under dir (dir outside the project). An empty string means
 * every document of the scope (dir is the home directory or the project root); catalog's folder needs a non-empty
 * value, so callers then pass none. Reads only the two paths' real paths.
 */
export function folderFor(dir: string, scope: "user" | ResolvedProject, homeDir: string): string | null {
  // Compared as real paths: a working directory reached through a symlink (/tmp on macOS) names the same place.
  const real = (path: string) => {
    try {
      return realpathSync.native(path);
    } catch {
      return path;
    }
  };
  const base = real(scope === "user" ? homeDir : scope.root);
  dir = real(dir);
  const inside = relative(base, dir);
  if (inside === "") return "";
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return scope === "user" ? dir : null;
  return inside.split(sep).join("/");
}
