// Whether a library document's file on this device moved on since its version entered the library, how a stored
// location is found here, which ingest's identity rules use as well, and the other way round, which documents a path
// here names (documentsAt) or holds at or under it (documentsUnder, grep's place, given as onDiskPath resolves it).
// Two steps, so that no file is statted inside a state transaction or for a document an answer does not name:
// storeDocumentSources reads what the state recorded, in one transaction; markSource checks the files afterwards.
// markSource stats or lists a path only after core's exclusion check (exclude.ts) cleared it, and that check looks
// for markers along a path before it resolves the path.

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

/**
 * How locations are found here: this store's device id, the real home directory (null when it cannot be resolved, so
 * no location of this device is checkable), and the roots a project path has here (projectRoots: for ingest, the
 * file's own root first, for grep's place the caller's, then this device's path aliases of the project).
 */
export type Here = { device: string; home: string | null; roots: readonly string[] };

/**
 * The roots a project path has here, in their order: root, the directory the project was resolved at (a checkout that
 * may be no registered path of the project: a linked worktree, a second clone), first when it is not null, then
 * aliases, this device's path aliases of the project; each once. Pure.
 */
export function projectRoots(root: string | null, aliases: readonly string[]): string[] {
  return [...new Set(root === null ? aliases : [root, ...aliases])];
}

/**
 * A stored location as paths here: null when it cannot be checked here (another device's, or a project path without a
 * root here). Otherwise its full paths (a project path under each root; a path of this device with `~` and `~/…`
 * under the real home directory) and present, which says whether a path that is missing is gone rather than unknown:
 * the location's volume root is mounted (volumePresent), or every project root is a directory. present stats a path
 * only after cleared accepted it (every path by default, as ingest's identity rules have it), and is false when
 * cleared refuses one. Pure; present stats through fs, node:fs unless a caller observes the calls.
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

/** What stat finds at a full path: a regular file and its modification time, missing, or anything else (other). */
export type PathStat = { mtimeMs: number } | "missing" | "other";

/**
 * stat of path, following symlinks: `{ mtimeMs }` for a regular file, missing for ENOENT or ENOTDIR, other for any other
 * kind of entry or error. Reads the file system only.
 */
export function statPath(path: string, fs: PathFs = NODE_FS): PathStat {
  try {
    const stats = fs.statSync(path);
    return stats.isFile() ? { mtimeMs: stats.mtimeMs } : "other";
  } catch (error) {
    return isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR") ? "missing" : "other";
  }
}

/** A stored path on this device as a path here: `~` and `~/…` under the real home directory, others as they are. */
function fullPath(path: string, home: string): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, ...path.slice(2).split("/")) : path;
}

/**
 * Whether a recorded volume root is mounted here: on Windows, stat succeeds; on POSIX, stat finds a directory that is
 * / or whose parent has another st_dev. A mount point left behind as an empty directory of its parent's volume is
 * therefore not present.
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

/** Whether stat finds a directory at path; false when it fails. */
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

/** A document version an answer names: its scope, id and version (64 lowercase hexadecimal characters). */
export type DocumentRef = { scope: string; docId: string; version: string };

/**
 * Arguments of store.documentSources: the view (its scopes, 1 through 8 as CatalogQuery.scopes, and its maximum tier)
 * and the document versions to look up. Only these three fields are allowed.
 */
export type DocumentSourcesQuery = { scopes: readonly string[]; maxTier: Tier; docs: readonly DocumentRef[] };

/**
 * What the state records about one document version for markSource, in the view of the query's scopes and maxTier. A
 * version the view cannot see (its scope not among the scopes, its document above the tier or removed, or no such
 * version) has ingestedMs null, source "", no locations and no roots.
 */
export type DocumentSource = DocumentRef & {
  /** Time of the doc.version event that first added this version (versions.at_ms), or null. */
  ingestedMs: number | null;
  /** This store's device id (meta.device_id). */
  device: string;
  /** The document's label (documents.source), the source library answers show for it. */
  source: string;
  /** The document's current locations (no doc.unlocate closed them), once each, in byte order of (device, path). */
  locations: { device: string; path: string; volume: string | null }[];
  /**
   * The roots the document's project paths have here: this device's path aliases that the project owns in the view
   * (ownedPaths), in claim order; [] outside a project and for a deregistered project.
   */
  roots: string[];
};

/**
 * What a document's file here says about the copy's age: modifiedMs, the latest modification time among its regular
 * files here, with ingestedMs, the time its version entered the library, only when the file was modified after it
 * (the copy is older than the file); or gone, every checkable location gone. The store records no modification time
 * at ingest, so modifiedMs is what the file says now.
 */
export type SourceMark = { modifiedMs: number; ingestedMs?: number } | { gone: true };

/**
 * store.documentSources: for each distinct document version in query.docs, in first-appearance order, what the state
 * records of it in the query's view (DocumentSource): only a version of a document in query.scopes, at or below
 * query.maxTier and not removed, is found, so a reference a caller did not take from a read in that view learns
 * nothing. One state read through the projector (readState), which may catch up state.db; reads journal.db's meta for
 * the device id before it. Touches no other file. Throws InvalidArgument for a malformed query (an unknown or missing
 * field, bad scopes, a bad tier, scope, document id or version), Busy on a state lock timeout, and Corrupt when
 * journal.db has no meta.device_id.
 */
export function storeDocumentSources(ctx: CallContext, query: DocumentSourcesQuery): DocumentSource[] {
  const { scopes, maxTier, docs } = asArgumentCheck(() => checkSourcesQuery(query));
  const device = readDeviceId(ctx.journal);
  return readState(ctx, (db) => {
    // The view in the statement: the scopes, the tier, and a document that is not removed.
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
      // Two open rows of one location (two devices' ingests before a sync) are one location here.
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
 * The roots a scope's project paths have here (Here.roots): for a project scope, this device's path aliases that the
 * project owns in the maxTier view (ownedPaths), in claim order; [] for any other scope and for a deregistered
 * project. A path two projects claim is the winning claim's only, as everywhere else in core, so another project's
 * file there is never taken for this project's. A deregistered project's kept claims win only among deregistered
 * projects, while an active project may own the same directory now. db is state.db inside a state transaction;
 * read-only.
 */
function rootsHere(db: DatabaseSync, scope: string, device: string, maxTier: Tier): string[] {
  if (!scope.startsWith("project:")) return [];
  const removed = db.prepare("SELECT removed FROM projects WHERE max_tier = ? AND scope = ?").get(maxTier, scope);
  return removed?.removed === 1 ? [] : ownedPaths(db, scope.slice("project:".length), device, maxTier, false);
}

/**
 * The documents of scopes in the maxTier view whose file here is place or lies under it: those with a current
 * location (no doc.unlocate closed it) one of whose full paths here (locationHere, against home, this device's id
 * device and each project's roots) is place or a path below it, compared as paths of this platform with both sides in
 * NFC, since ingest records a project path in NFC and a user path as the file system spells it. A project's roots are
 * projectRoots of rootsHere's, with root.dir first for the scope root.scope when root is given (the directory the
 * caller's project was resolved at), as ingest counts the root it resolved the project at. A full path that is not
 * absolute on this platform (a drive or share path in a store opened on POSIX) is no place here and is skipped. place,
 * home and root.dir are absolute and, to match what ingest recorded, as the file system resolves them. Deleted
 * documents are not left out here. Returns the documents as `${scope}\u0000${docId}`. Touches no file: a location is
 * a recorded path, not a stat. db is state.db inside a state transaction; read-only; one scan of the current
 * locations of scopes on this device and of project paths.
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
 * The absolute path as the file system resolves it, the way core records a document's location: realpathSync.native
 * of path, or of its longest existing ancestor with the rest of path after it as given, which follows symbolic links
 * and gives the case the file system has for each name it holds; path unchanged when not even its root resolves.
 * Callers give grep's place (at, homeDir) in this form. Never throws; reads the file system only and needs no lock or
 * transaction.
 */
export function onDiskPath(path: string): string {
  const rest: string[] = [];
  // Each step moves to the parent, so the loop ends at the root at the latest.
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

/** Whether path is dir or lies below it, both absolute, compared as paths of this platform without the file system. */
function isAtOrUnder(dir: string, path: string): boolean {
  const inside = relative(dir, path);
  return inside === "" || !(inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside));
}

/**
 * What source's file here says about the copy's age (SourceMark): null when no file of it can be checked here. homeDir
 * is the user's
 * home directory, resolved with realpathSync.native only when a location of this device needs it.
 * Steps: the checkable locations (locationHere); core's exclusion check of every full path, a missing one through its
 * nearest existing ancestor, and null when any is excluded or cannot be cleared, before anything is statted; a stat of
 * each path (statPath), and for a missing project path the file under another normalisation form of its name
 * (otherSpelling); then the latest modification time of a regular file, with ingestedMs when it is newer, or gone when
 * every location is gone. The
 * availability probes that tell gone from unknown are cleared the same way before they are statted.
 * fs is node:fs unless a caller observes the calls. Never throws for what it finds on disk. Reads the file system
 * only; takes no lock.
 */
export function markSource(source: DocumentSource, homeDir: string, fs: PathFs = NODE_FS): SourceMark | null {
  if (source.ingestedMs === null) return null;
  // Only a location of this device is placed under the home directory; project locations do not resolve it.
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

/**
 * A lookup of the marks of sources by document version: markSource against homeDir, run on a version's first lookup
 * and kept, so each document's files are statted at most once and only for the versions looked up; null for a version
 * not among sources. Stats files when called.
 */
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

/** Arguments of store.documentsAt. Only these four fields are allowed. */
export type DocumentsAtQuery = {
  /** Visible scopes, 1 through 8, as CatalogQuery.scopes. */
  scopes: readonly string[];
  /** The view: only documents at or below this tier. */
  maxTier: Tier;
  /**
   * A file's path as a caller holds it: a document's source as answers show it (relative to the home directory, or
   * to a project's directory), the same with a leading `~/` (or `~\`), or an absolute path; with a Windows homeDir in
   * any case and with either separator (locationAt). A non-empty string without U+0000, at most 4096 characters.
   */
  path: string;
  /** The home directory `~/` and absolute paths are taken against: absolute here, or in Windows' drive or share form. */
  homeDir: string;
};

/** A document found by its path: its scope, id and source label (documents.source). */
export type DocumentAt = { scope: string; docId: string; source: string };

/**
 * store.documentsAt: the documents in query.scopes, visible and not deleted, with a current location here at
 * query.path, in scope order and then by id; [] when there is none. A user-scope location here is this device's,
 * stored as `~/…` under the home directory and absolute outside it (locationAt, which also gives a Windows home's
 * rules); a project location is relative to the project's directory (device ""), which an absolute path is taken
 * against through the project's paths here (ownedPaths). Each scope costs at most a few lookups in the
 * current-location index, never a scan of the catalog. One state read through the projector (readState), after
 * journal.db's meta for the device id. Throws InvalidArgument for a malformed query, Busy on a state lock timeout, and
 * Corrupt when journal.db has no meta.device_id. Touches no source file.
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

/** A path in Windows' drive (`C:\`, `C:/`) or share (`\\server\share`) form. */
const WINDOWS_FORM = /^(?:[A-Za-z]:[\\/]|\\\\)/u;

/** Whether path begins with the home directory's `~/` or, as typed on Windows, `~\`. */
const isTilde = (path: string): boolean => path.startsWith("~/") || path.startsWith("~\\");

/**
 * Where storeDocumentsAt looks for path (a DocumentsAtQuery's path and homeDir): label, the user-scope location as
 * stored, `~/…` with `/` between components for a path under the home directory (`~/…`, `~\…`, an absolute path under
 * it, or a relative path, a source as shown), the path as given outside it; absolute, the label as a full path; and
 * rules, the path rules of the home directory's form. A home in drive or share form is Windows' (win32): a path names
 * the same file in any case and with either separator, so `c:\users\me\Notes\a.md`, `~\Notes\a.md` and
 * `Notes\a.md` under `C:\Users\me` are all `~/Notes/a.md`, while `C:\Users\me2\a.md` is outside it. Any other home is
 * POSIX's: case-sensitive, and a backslash is part of a name. Pure.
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

/** Checks a DocumentsAtQuery and returns a copy. Throws InvalidEvent (asArgumentCheck relabels it). Pure. */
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

/** A document version's key: its scope, id and version. Pure. */
function refKey(ref: DocumentRef): string {
  return `${ref.scope}\u0000${ref.docId}\u0000${ref.version}`;
}

/**
 * What statPath finds for a missing project path under another spelling of its last part. Ingest stores a project path
 * in NFC (ingest-file.ts, locateFile), so on a file system that tells normalisation forms apart a file named in another
 * form is not at the stored path. One listing of the path's directory, after the exclusion check cleared it, looks for
 * the entry whose NFC form is the stored name: missing when there is none; the entry's statPath, once the exclusion
 * check cleared it too, when there is exactly one; other (no mark) when the directory cannot be cleared, when several
 * entries have that form, or when listing fails for another reason than a missing directory (EACCES, ...).
 * A missing directory (ENOENT, ENOTDIR) is looked up the same way in the directory above it, and so on up while those
 * are missing too, so a document whose folder was deleted is gone: the path is missing only when that lookup gives
 * missing, and other when the directory exists under another spelling (not followed downwards) or the walk reaches the
 * file-system root. An entry spelled as stored is not another spelling, so a regular file in a directory's place
 * leaves the directory missing, as ENOTDIR does in statPath. Each directory is cleared before it is listed, and each
 * level is listed once, so the walk is bounded by the depth of path.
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

/**
 * Whether core's exclusion check (checkNotExcluded) clears path: true when neither path's directory nor any ancestor
 * holds the marker. A path that does not exist (ENOENT, ENOTDIR) is cleared through its nearest existing ancestor
 * directory; Excluded, or any other error, is false. The loop ends at the file-system root.
 */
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

/**
 * Checks a DocumentSourcesQuery and returns a copy. Throws InvalidArgument (checkScopes) or InvalidEvent
 * (asArgumentCheck relabels it). Pure.
 */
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
