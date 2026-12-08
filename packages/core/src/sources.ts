// Stored document locations as paths on this device, and the other way round. Two steps, so that no file is statted
// inside a state transaction or for a document an answer does not name: storeDocumentSources reads the state, then
// markSource checks the files. Nothing is statted or listed before core's exclusion check (exclude.ts) cleared it.

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CallContext } from "./context.ts";
import { isErrno, placeholders, readDeviceId } from "./db.ts";
import { asArgumentCheck, StoreError } from "./errors.ts";
import { checkNotExcluded, NODE_FS, type PathFs } from "./exclude.ts";
import { checkDocId, checkScope, checkTier, type Tier } from "./ids.ts";
import { checkScopes } from "./library-filters.ts";
import { ownedPaths } from "./project.ts";
import { readState } from "./state.ts";
import { checkQueryObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// Checking a location here
// ---------------------------------------------------------------------------

/** home is the real home directory, null when it cannot be resolved, so no location of this device is checkable. */
export type Here = { device: string; home: string | null; roots: readonly string[] };

/**
 * root, the directory the project was resolved at, may be no registered path of the project (a linked worktree, a
 * second clone), so it comes first.
 */
export function projectRoots(root: string | null, aliases: readonly string[]): string[] {
  return [...new Set(root === null ? aliases : [root, ...aliases])];
}

/**
 * null when the location cannot be checked here (another device's, or a project path without a root here). present
 * says a missing path is gone rather than unknown: its volume is mounted, or every project root is a directory. It
 * stats a path only after cleared accepts it.
 */
export function locationHere(
  location: { device: string; path: string; volume: string | null },
  here: Here,
  fs: PathFs = NODE_FS,
  cleared: (path: string) => boolean = () => true,
): { paths: string[]; present: () => boolean } | null {
  if (location.device === "" && here.roots.length > 0) {
    return {
      paths: here.roots.map((root) => join(root, ...location.path.split("/"))),
      present: () => here.roots.every((root) => cleared(root) && isDirectory(root, fs)),
    };
  }
  if (location.device !== "" && location.device === here.device && here.home !== null) {
    const home = here.home;
    return {
      paths: [fullPath(location.path, home)],
      present: () => {
        if (location.volume === null) return false;
        const root = fullPath(location.volume, home);
        return cleared(root) && cleared(dirname(root)) && volumePresent(root, fs);
      },
    };
  }
  return null;
}

export type PathStat = { mtimeMs: number } | "missing" | "other";

export function statPath(path: string, fs: PathFs = NODE_FS): PathStat {
  try {
    const stats = fs.statSync(path);
    return stats.isFile() ? { mtimeMs: stats.mtimeMs } : "other";
  } catch (error) {
    return isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR") ? "missing" : "other";
  }
}

function fullPath(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, ...path.slice(2).split("/")) : path;
}

/**
 * On POSIX the root must be / or have another st_dev than its parent, so a mount point left behind as an empty
 * directory of its parent's volume is not present.
 */
function volumePresent(root: string, fs: PathFs): boolean {
  try {
    const stats = fs.statSync(root, { bigint: true });
    if (process.platform === "win32") return true;
    const parent = dirname(root);
    return stats.isDirectory() && (parent === root || fs.statSync(parent, { bigint: true }).dev !== stats.dev);
  } catch {
    return false;
  }
}

function isDirectory(path: string, fs: PathFs): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Document sources
// ---------------------------------------------------------------------------

export type DocumentRef = { scope: string; docId: string; version: string };

export type DocumentSourcesQuery = { scopes: readonly string[]; maxTier: Tier; docs: readonly DocumentRef[] };

/** A version the view cannot see has ingestedMs null, source "", no locations and no roots. */
export type DocumentSource = DocumentRef & {
  ingestedMs: number | null;
  device: string;
  source: string;
  locations: { device: string; path: string; volume: string | null }[];
  /** [] outside a project and for a deregistered project. */
  roots: string[];
};

/**
 * ingestedMs is present only when the file was modified after its version entered the library. The store records no
 * modification time at ingest, so modifiedMs is what the file says now.
 */
export type SourceMark = { modifiedMs: number; ingestedMs?: number } | { gone: true };

/** Only a version visible in the query's view is found: a reference not read in that view learns nothing. */
export function storeDocumentSources(ctx: CallContext, query: DocumentSourcesQuery): DocumentSource[] {
  const { scopes, maxTier, docs } = asArgumentCheck(() => checkSourcesQuery(query));
  const device = readDeviceId(ctx.journal);
  return readState(ctx, (db) => {
    const version = db.prepare(
      `SELECT v.at_ms, d.source FROM versions v
         JOIN documents d ON d.max_tier = v.max_tier AND d.scope = v.scope AND d.doc_id = v.doc_id
        WHERE v.max_tier = ? AND v.scope = ? AND v.doc_id = ? AND v.version = ? AND d.deleted = 0
          AND v.scope IN (${placeholders(scopes.length)})`,
    );
    const located = db.prepare(
      `SELECT DISTINCT device, path, volume FROM locations
        WHERE max_tier = ? AND scope = ? AND doc_id = ? AND until_seq IS NULL ORDER BY device, path`,
    );
    const roots = new Map<string, string[]>();
    const rootsOf = (scope: string): string[] => {
      let found = roots.get(scope);
      if (found === undefined) {
        found = rootsHere(db, scope, device, maxTier);
        roots.set(scope, found);
      }
      return found;
    };
    const distinct = new Map(docs.map((ref) => [refKey(ref), ref]));
    return [...distinct.values()].map((ref) => {
      const row = version.get(maxTier, ref.scope, ref.docId, ref.version, ...scopes);
      if (row === undefined) return { ...ref, ingestedMs: null, device, source: "", locations: [], roots: [] };
      // Should two open rows name one location, they are one location here.
      const seen = new Set<string>();
      const locations = located.all(maxTier, ref.scope, ref.docId).flatMap((l) => {
        const key = `${String(l.device)}\u0000${String(l.path)}`;
        if (seen.has(key)) return [];
        seen.add(key);
        return [
          { device: String(l.device), path: String(l.path), volume: l.volume === null ? null : String(l.volume) },
        ];
      });
      return {
        ...ref,
        ingestedMs: Number(row.at_ms),
        device,
        source: String(row.source),
        locations,
        roots: rootsOf(ref.scope),
      };
    });
  });
}

/**
 * [] for a deregistered project: its kept claims win only among deregistered projects, while an active project may own
 * the same directory now.
 */
function rootsHere(db: DatabaseSync, scope: string, device: string, maxTier: Tier): string[] {
  if (!scope.startsWith("project:")) return [];
  const removed = db.prepare("SELECT removed FROM projects WHERE max_tier = ? AND scope = ?").get(maxTier, scope);
  return removed?.removed === 1 ? [] : ownedPaths(db, scope.slice("project:".length), device, maxTier, false);
}

/**
 * The documents whose recorded file here is place or lies under it, as `${scope}\u0000${docId}`; deleted ones are not
 * left out. Both sides are compared in NFC, since ingest records a project path in NFC and a user path as the file
 * system spells it. place, home and root.dir must be as the file system resolves them (onDiskPath), to match what
 * ingest recorded. Touches no file.
 */
export function documentsUnder(
  db: DatabaseSync,
  query: {
    scopes: readonly string[];
    maxTier: Tier;
    place: string;
    home: string;
    device: string;
    root: { scope: string; dir: string } | null;
  },
): Set<string> {
  const { scopes, maxTier, device, root } = query;
  const place = query.place.normalize("NFC");
  const rows = db
    .prepare(
      `SELECT DISTINCT scope, doc_id, device, path, volume FROM locations
        WHERE max_tier = ? AND device IN ('', ?) AND scope IN (${placeholders(scopes.length)})
          AND until_seq IS NULL`,
    )
    .all(maxTier, device, ...scopes);
  const heres = new Map(
    scopes.map((scope) => {
      const roots = projectRoots(root?.scope === scope ? root.dir : null, rootsHere(db, scope, device, maxTier));
      return [scope, { device, home: query.home, roots }];
    }),
  );
  const found = new Set<string>();
  for (const row of rows) {
    const scope = String(row.scope);
    const here = heres.get(scope);
    const location = {
      device: String(row.device),
      path: String(row.path),
      volume: row.volume === null ? null : String(row.volume),
    };
    const paths = here === undefined ? null : locationHere(location, here)?.paths;
    // relative() would take a path that is not absolute here against the process's working directory.
    if (paths?.some((path) => isAbsolute(path) && isAtOrUnder(place, path.normalize("NFC"))))
      found.add(`${scope}\u0000${String(row.doc_id)}`);
  }
  return found;
}

/**
 * path as core records a location: realpathSync.native of its longest existing ancestor, which follows symlinks and
 * gives the on-disk case of each name, with the rest as given.
 */
export function onDiskPath(path: string): string {
  const rest: string[] = [];
  for (let at = path; ; ) {
    try {
      return join(realpathSync.native(at), ...rest);
    } catch {
      // A missing or unreadable name: try its parent, keeping the name as given.
    }
    const parent = dirname(at);
    if (parent === at) return path;
    rest.unshift(basename(at));
    at = parent;
  }
}

function isAtOrUnder(dir: string, path: string): boolean {
  const inside = relative(dir, path);
  return inside === "" || !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

/**
 * null when no file of source can be checked here, or when any path is excluded or cannot be cleared: every path is
 * cleared before anything is statted. A missing project path is also looked for under another normalisation form.
 */
export function markSource(source: DocumentSource, homeDir: string, fs: PathFs = NODE_FS): SourceMark | null {
  if (source.ingestedMs === null) return null;
  let home: string | null = null;
  if (source.locations.some((location) => location.device !== "" && location.device === source.device)) {
    try {
      home = fs.realpathSync.native(homeDir);
    } catch {
      home = null;
    }
  }
  const here: Here = { device: source.device, home, roots: source.roots };
  const found = source.locations.flatMap((location) => {
    const paths = locationHere(location, here, fs, (path) => clearOfExclusion(path, fs));
    return paths === null ? [] : [{ ...paths, project: location.device === "" }];
  });
  if (found.length === 0) return null;
  if (!found.every(({ paths }) => paths.every((path) => clearOfExclusion(path, fs)))) return null;
  let modifiedMs: number | null = null;
  let gone = true;
  for (const { paths, present, project } of found) {
    const stats = paths.map((path) => {
      const stat = statPath(path, fs);
      return stat === "missing" && project ? otherSpelling(path, fs) : stat;
    });
    const files = stats.flatMap((stat) => (typeof stat === "object" ? [stat.mtimeMs] : []));
    if (files.length > 0) {
      modifiedMs = Math.max(modifiedMs ?? Number.NEGATIVE_INFINITY, ...files);
      gone = false;
    } else if (!stats.every((stat) => stat === "missing") || !present()) gone = false;
  }
  if (modifiedMs !== null)
    return modifiedMs > source.ingestedMs ? { modifiedMs, ingestedMs: source.ingestedMs } : { modifiedMs };
  return gone ? { gone: true } : null;
}

/** Lazy and memoized, so each document's files are statted at most once and only for the versions looked up. */
export function sourceMarks(
  sources: readonly DocumentSource[],
  homeDir: string,
): (ref: DocumentRef) => SourceMark | null {
  const byKey = new Map(sources.map((source) => [refKey(source), source]));
  const known = new Map<string, SourceMark | null>();
  return (ref) => {
    const key = refKey(ref);
    if (!known.has(key)) {
      const source = byKey.get(key);
      known.set(key, source === undefined ? null : markSource(source, homeDir));
    }
    return known.get(key) ?? null;
  };
}

export type DocumentsAtQuery = {
  scopes: readonly string[];
  maxTier: Tier;
  /**
   * A source as answers show it (relative to the home directory or a project's directory), the same with `~/` or `~\`,
   * or an absolute path.
   */
  path: string;
  /** Absolute here, or in Windows' drive or share form. */
  homeDir: string;
};

export type DocumentAt = { scope: string; docId: string; source: string };

/**
 * A project location is relative to the project's directory (device ""), so an absolute path is taken against each of
 * the project's paths here. Each scope costs a few index lookups, never a scan of the catalog. Touches no source file.
 */
export function storeDocumentsAt(ctx: CallContext, query: DocumentsAtQuery): DocumentAt[] {
  const { scopes, maxTier, path, homeDir } = asArgumentCheck(() => checkDocumentsAtQuery(query));
  const device = readDeviceId(ctx.journal);
  const { label: underHome, absolute, rules } = locationAt(path, homeDir);
  return readState(ctx, (db) => {
    const at = db.prepare(
      `SELECT DISTINCT l.doc_id, d.source FROM locations l
         JOIN documents d ON d.max_tier = l.max_tier AND d.scope = l.scope AND d.doc_id = l.doc_id
        WHERE l.max_tier = ? AND l.device = ? AND l.scope = ? AND l.path = ? AND l.until_seq IS NULL AND d.deleted = 0
        ORDER BY l.doc_id`,
    );
    const found = new Map<string, DocumentAt>();
    for (const scope of scopes) {
      const candidates = scope.startsWith("project:")
        ? [
            ...(rules.isAbsolute(path) || isTilde(path) ? [] : [underHome.slice(2)]),
            ...ownedPaths(db, scope.slice("project:".length), device, maxTier, false).flatMap((root) => {
              const inside = rules.relative(root, absolute);
              return inside === "" || inside === ".." || inside.startsWith(`..${rules.sep}`) || rules.isAbsolute(inside)
                ? []
                : [inside.split(rules.sep).join("/")];
            }),
          ].map((candidate) => ["", candidate] as const)
        : [[device, underHome] as const];
      for (const [owner, candidate] of candidates) {
        for (const row of at.all(maxTier, owner, scope, candidate)) {
          const docId = String(row.doc_id);
          found.set(`${scope}\u0000${docId}`, { scope, docId, source: String(row.source) });
        }
      }
    }
    return [...found.values()];
  });
}

const WINDOWS_FORM = /^(?:[A-Za-z]:[\\/]|\\\\)/u;

const isTilde = (path: string): boolean => path.startsWith("~/") || path.startsWith("~\\");

/**
 * label is the user-scope location as stored: `~/…` under the home directory, the path as given outside it. A home in
 * drive or share form takes Windows' rules, any case and either separator, so `c:\users\me\Notes\a.md`, `~\Notes\a.md`
 * and `Notes\a.md` under `C:\Users\me` are all `~/Notes/a.md`, while `C:\Users\me2\a.md` is outside it. Any other home
 * is POSIX's: case-sensitive, and a backslash is part of a name.
 */
export function locationAt(path: string, homeDir: string): { label: string; absolute: string; rules: typeof posix } {
  const windows = WINDOWS_FORM.test(homeDir);
  const rules = windows ? win32 : posix;
  const home = windows ? win32.normalize(homeDir).replace(/[\\/]+$/u, "") : homeDir.replace(/\/+$/u, "");
  const slashes = (rest: string) => (windows ? rest.replaceAll("\\", "/") : rest);
  let label: string;
  if (isTilde(path)) label = `~/${slashes(path.slice(2))}`;
  else if (rules.isAbsolute(path)) {
    const full = windows ? win32.normalize(path) : path;
    const head = full.slice(0, home.length + 1);
    const prefix = `${home}${rules.sep}`;
    const under = windows ? head.toLowerCase() === prefix.toLowerCase() : head === prefix;
    label = under ? `~/${full.slice(prefix.length).split(rules.sep).join("/")}` : full;
  } else label = `~/${slashes(path)}`;
  const absolute = label.startsWith("~/") ? rules.join(`${home}${rules.sep}`, label.slice(2)) : label;
  return { label, absolute, rules };
}

const DOCUMENTS_AT_FIELDS: ReadonlySet<string> = new Set(["scopes", "maxTier", "path", "homeDir"]);

function checkDocumentsAtQuery(query: unknown): DocumentsAtQuery {
  const fields = checkQueryObject(query, DOCUMENTS_AT_FIELDS, "documentsAt");
  const { path, homeDir } = fields;
  if (typeof path !== "string" || path === "" || path.length > 4096 || path.includes("\0"))
    throw new StoreError(
      "InvalidEvent",
      "a document's path must be non-empty, without U+0000, at most 4096 characters",
    );
  if (typeof homeDir !== "string" || !(isAbsolute(homeDir) || WINDOWS_FORM.test(homeDir)))
    throw new StoreError("InvalidEvent", "homeDir must be an absolute directory");
  return { scopes: checkScopes(fields.scopes), maxTier: checkTier(fields.maxTier), path, homeDir };
}

function refKey(ref: DocumentRef): string {
  return `${ref.scope}\u0000${ref.docId}\u0000${ref.version}`;
}

/**
 * Ingest stores a project path in NFC, so on a file system that tells normalisation forms apart a file named in another
 * form is not at the stored path. Several entries with the same NFC form give other (no mark). A missing directory is
 * looked up the same way one level up, so a document whose folder was deleted is gone; a directory found under another
 * spelling is not followed downwards and gives other.
 */
function otherSpelling(path: string, fs: PathFs): PathStat {
  const dir = dirname(path);
  const name = basename(path).normalize("NFC");
  if (!clearOfExclusion(dir, fs)) return "other";
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    const absent = isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR");
    return absent && dirname(dir) !== dir && otherSpelling(dir, fs) === "missing" ? "missing" : "other";
  }
  const spelled = entries.filter((entry) => entry !== basename(path) && entry.normalize("NFC") === name);
  if (spelled.length === 0) return "missing";
  const entry = spelled.length === 1 && spelled[0] !== undefined ? join(dir, spelled[0]) : null;
  return entry !== null && clearOfExclusion(entry, fs) ? statPath(entry, fs) : "other";
}

/** A path that does not exist is cleared through its nearest existing ancestor; any other error is not cleared. */
function clearOfExclusion(path: string, fs: PathFs): boolean {
  for (let at = path; ; at = dirname(at)) {
    try {
      checkNotExcluded(at, fs);
      return true;
    } catch (error) {
      const missing = isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR");
      if (!missing || dirname(at) === at) return false;
    }
  }
}

const SOURCES_FIELDS: ReadonlySet<string> = new Set(["scopes", "maxTier", "docs"]);
const REF_FIELDS: ReadonlySet<string> = new Set(["scope", "docId", "version"]);
const VERSION = /^[0-9a-f]{64}$/;

function checkSourcesQuery(query: unknown): { scopes: string[]; maxTier: Tier; docs: DocumentRef[] } {
  const fields = checkQueryObject(query, SOURCES_FIELDS, "documentSources");
  if (!Array.isArray(fields.docs)) throw new StoreError("InvalidEvent", "documentSources needs docs, an array");
  return {
    scopes: checkScopes(fields.scopes),
    maxTier: checkTier(fields.maxTier),
    docs: fields.docs.map((ref: unknown) => {
      const doc = checkQueryObject(ref, REF_FIELDS, "documentSources docs entry");
      if (typeof doc.version !== "string" || !VERSION.test(doc.version))
        throw new StoreError("InvalidEvent", "version must be 64 lowercase hexadecimal characters");
      return { scope: checkScope(doc.scope), docId: checkDocId(doc.docId), version: doc.version };
    }),
  };
}
