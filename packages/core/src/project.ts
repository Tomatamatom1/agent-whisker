// Resolves projects from local directories and registers their paths and aliases. Reads `.git` files directly, with
// size caps, and starts no git process.
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { appendInTx, withStoreWriteTx } from "./append.ts";
import type { CallContext } from "./context.ts";
import { readDeviceId, statOrNull } from "./db.ts";
import { asArgumentCheck, invalidEvent, StoreError } from "./errors.ts";
import {
  checkActor,
  checkEntry,
  checkProjectId,
  checkTier,
  fitsStringRules,
  newProjectId,
  TIERS,
  type Tier,
} from "./ids.ts";
import type { Alias } from "./reducers/registry.ts";
import { resolveAliasQuery } from "./reducers/registry.ts";
import { readState, readStateInWriteTx } from "./state.ts";
import { checkQueryObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/** cwd itself is the first level. */
const MAX_PARENT_LEVELS = 64;

/** A larger config is not read and counts as having no remote. */
const GIT_CONFIG_MAX_BYTES = 1024 * 1024;

/** For `.git` files (worktrees, submodules) and commondir files. */
const GIT_POINTER_MAX_BYTES = 4096;

export type ResolveProjectQuery = {
  /** May be a symlink, and may not exist (the result is then null). */
  cwd: string;
  maxTier: Tier;
};

export type ResolvedProject = {
  projectId: string;
  scope: string;
  /** The repository root when there is one, for both candidate kinds; else the level that declared the path. */
  root: string;
  via: "git" | "path";
};

export type AddProjectInput = {
  root: string;
  /** Written only when a new project is created; defaults to the last segment of root's real path. */
  name?: string;
  actor: string;
  entry: string;
};

type AddedAlias = { type: "git" | "path"; value: string };

export type AddProjectResult = {
  projectId: string;
  created: boolean;
  /** Git before path. */
  aliasesAdded: AddedAlias[];
};

/** Document scopes are unchanged. */
export type SetProjectRemovedInput = {
  projectId: string;
  maxTier: Tier;
  removed: boolean;
  actor: string;
  entry: string;
};

export type SetProjectRemovedResult = Pick<SetProjectRemovedInput, "projectId" | "removed"> & { changed: boolean };

export type ProjectPathsQuery = {
  projectId: string;
  maxTier: Tier;
};

type ProjectPath = {
  /** The real path the directory had when it was added. */
  path: string;
  /**
   * No directory has this real path now, so resolveProject no longer finds the project through it. Session search
   * still uses it as a working-directory prefix.
   */
  stale: boolean;
};

export type ProjectPathsResult = {
  projectId: string;
  name: string;
  /** A deregistered project's paths are kept but used by no lookup. */
  removed: boolean;
  /** In the order they were added. */
  paths: ProjectPath[];
};

export type AddProjectPathInput = {
  projectId: string;
  path: string;
  maxTier: Tier;
  actor: string;
  entry: string;
};

export type AddProjectPathResult = {
  projectId: string;
  /** The directory's real path. */
  path: string;
  changed: boolean;
  /**
   * The directory's normalized origin remote when it is a repository root and no project claims that remote, else
   * null. Until one does, the directory is found by its path only, and a later project add in another clone would
   * create a new project that claims the remote, which this directory then resolves to.
   */
  unclaimedRemote: string | null;
};

/** path is one projectPaths lists, byte for byte, and need not exist; the project may be deregistered. */
export type RemoveProjectPathInput = AddProjectPathInput;

export type RemoveProjectPathResult = {
  projectId: string;
  path: string;
  /** This device's paths left in the view; 0 means only a git alias can find the project. */
  remaining: number;
};

type Candidate = { alias: Alias; root: string; via: "git" | "path" };

// ---------------------------------------------------------------------------
// normalizeGitUrl
// ---------------------------------------------------------------------------

// `s` only keeps a newline from splitting the input into anything other than "unrecognized".
const SCHEME_URL = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s;
// scp style `[user@]host:path`; a `:password` in user is discarded along with user.
const SCP_URL = /^(?:[^@/]+@)?([^@/:]+):(.*)$/s;
// `_` because ssh config host aliases may contain it.
const HOST_NAME = /^[A-Za-z0-9._~-]+$/;
const IPV6_HOST = /^\[[0-9A-Fa-f:.]+\]$/;
const PORT = /^[0-9]*$/;

/**
 * A `url` in a 1 MiB `.git/config` can be one arbitrarily long line; a real remote address is nowhere near this, and
 * the cap bounds the cost of every step below.
 */
const GIT_URL_MAX_CHARS = 4096;

/**
 * Turns spellings of one repository into the same `<host>/<path>`, the git alias's value: both
 * `git@github.com:Owner/Repo.git` and `https://user:token@GitHub.com/Owner/Repo/` give `github.com/Owner/Repo`.
 *
 * Secrets never reach the result: user, password, port, query string and fragment (which may carry access tokens) are
 * discarded before it is built.
 * A path containing `@` returns null: a password with an unencoded `/` ends the authority there, putting the rest of
 * the password and the real host into the path, separated by `@`. In the `scheme://` form the check covers the query
 * string and fragment too, since a password holding `/` and then `?` or `#` puts the `@` after them. The cost is that
 * a repository whose path really contains `@` can only be found by path alias.
 */
export function normalizeGitUrl(url: string): string | null {
  if (typeof url !== "string" || url === "" || url.length > GIT_URL_MAX_CHARS) return null;
  if (url.startsWith("/") || url.startsWith(".")) return null;
  let host: string | null;
  let path: string;
  const scheme = SCHEME_URL.exec(url);
  if (scheme !== null) {
    if ((scheme[1] ?? "").toLowerCase() === "file") return null;
    const rest = scheme[2] ?? "";
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    path = slash === -1 ? "" : rest.slice(slash);
    // Before the query string is discarded (see above).
    if (path.includes("@")) return null;
    const query = path.search(/[?#]/);
    if (query !== -1) path = path.slice(0, query);
    host = hostOf(authority.slice(authority.lastIndexOf("@") + 1));
  } else {
    const scp = SCP_URL.exec(url);
    if (scp === null) return null;
    const name = scp[1] ?? "";
    host = HOST_NAME.test(name) ? name.toLowerCase() : null;
    path = scp[2] ?? "";
  }
  if (host === null) return null;
  path = stripSlashes(path);
  if (path.endsWith(".git")) path = stripSlashes(path.slice(0, -".git".length));
  if (path === "") return null;
  if (path.includes("@")) return null;
  const normalised = `${host}/${path}`;
  return fitsStringRules(normalised) ? normalised : null;
}

/** Not a regex: `/\/+$/` is quadratic on a long run of slashes followed by another character. */
function stripSlashes(text: string): string {
  const SLASH = 0x2f;
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === SLASH) start++;
  while (end > start && text.charCodeAt(end - 1) === SLASH) end--;
  return text.slice(start, end);
}

function hostOf(hostPort: string): string | null {
  let host: string;
  let port: string;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return null;
    host = hostPort.slice(0, close + 1);
    const after = hostPort.slice(close + 1);
    if (after !== "" && !after.startsWith(":")) return null;
    port = after.slice(1);
    if (!IPV6_HOST.test(host)) return null;
  } else {
    const colon = hostPort.indexOf(":");
    host = colon === -1 ? hostPort : hostPort.slice(0, colon);
    port = colon === -1 ? "" : hostPort.slice(colon + 1);
    if (!HOST_NAME.test(host)) return null;
  }
  return PORT.test(port) ? host.toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// resolveProject
// ---------------------------------------------------------------------------

const RESOLVE_FIELDS: ReadonlySet<string> = new Set(["cwd", "maxTier"]);

/**
 * Inside a repository only the root's aliases are candidates, git first; outside one, a path candidate for each level
 * upward, nearest first. All file-system reads finish before the one state read, so files are never touched inside the
 * projector transaction. An unreadable `.git` file only counts as having no remote.
 */
export function storeResolveProject(ctx: CallContext, query: ResolveProjectQuery): ResolvedProject | null {
  const { cwd, maxTier } = asArgumentCheck(() => checkResolveQuery(query));
  const real = realDirectory(cwd);
  if (real === null) return null;
  const deviceId = readDeviceId(ctx.journal);
  const candidates = candidatesFor(real, deviceId);
  if (candidates.length === 0) return null;
  const match = readState(ctx, (db) => {
    for (const candidate of candidates) {
      const projectId = resolveAliasQuery(db, { ...candidate.alias, maxTier });
      if (projectId !== null) return { projectId, candidate };
    }
    return null;
  });
  if (match === null) return null;
  return {
    projectId: match.projectId,
    scope: `project:${match.projectId}`,
    root: match.candidate.root,
    via: match.candidate.via,
  };
}

/** cwd has no 1024-byte cap: a very deep working directory should still find the project above it. */
function checkResolveQuery(query: unknown): { cwd: string; maxTier: Tier } {
  const fields = checkQueryObject(query, RESOLVE_FIELDS, "resolveProject");
  return { cwd: checkAbsolutePath(fields.cwd, "cwd"), maxTier: checkTier(fields.maxTier) };
}

/** Values breaking the string rules are dropped: reducers accept no such alias, so the store cannot hold one. */
function candidatesFor(dir: string, deviceId: string): Candidate[] {
  const root = findRepoRoot(dir);
  if (root !== null) {
    return directoryAliases(root, deviceId).map((alias) => ({
      alias,
      root,
      via: alias.type === "git" ? "git" : "path",
    }));
  }
  return parentsOf(dir)
    .filter((level) => fitsStringRules(level))
    .map((level) => ({ alias: { type: "path", value: level, deviceId }, root: level, via: "path" }));
}

function findRepoRoot(dir: string): string | null {
  for (const level of parentsOf(dir)) {
    const stats = statOrNull(join(level, ".git"));
    if (stats !== null && (stats.isDirectory() || stats.isFile())) return level;
  }
  return null;
}

function parentsOf(dir: string): string[] {
  const levels: string[] = [];
  let current = dir;
  for (let i = 0; i < MAX_PARENT_LEVELS; i++) {
    levels.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return levels;
}

// ---------------------------------------------------------------------------
// Reading the remote
// ---------------------------------------------------------------------------

// Lenient: other config sections may hold values in other encodings, which should not make the whole config
// unreadable. A remote address containing U+FFFD simply matches no declaration.
const lenientDecoder = new TextDecoder("utf-8");

function readOriginUrl(root: string): string | null {
  const config = gitConfigPath(root);
  if (config === null) return null;
  const bytes = readCapped(config, GIT_CONFIG_MAX_BYTES);
  return bytes === null ? null : originUrlOf(lenientDecoder.decode(bytes));
}

/** Include directives are not processed. */
function gitConfigPath(root: string): string | null {
  const common = commonGitDir(root);
  return common === null ? null : join(common, "config");
}

/**
 * The directory holding config and the worktree list. A `.git` file (worktree, submodule) points at a gitdir, whose
 * commondir file, when present, points one step further. A commondir that exists but cannot be read gives null rather
 * than falling back to the gitdir: any unreadable step counts as having no remote.
 */
function commonGitDir(root: string): string | null {
  const dotGit = join(root, ".git");
  const stats = statOrNull(dotGit);
  if (stats === null) return null;
  if (stats.isDirectory()) return dotGit;
  if (!stats.isFile()) return null;
  const pointer = readPointer(dotGit);
  if (pointer === null || !pointer.startsWith("gitdir: ")) return null;
  const target = pointer.slice("gitdir: ".length).trim();
  if (target === "") return null;
  const gitDir = resolve(root, target);
  const commondirFile = join(gitDir, "commondir");
  const common = existsOrUnknown(commondirFile);
  if (common === null) return null;
  if (!common) return gitDir;
  const commonDir = readPointer(commondirFile);
  if (commonDir === null || commonDir === "") return null;
  return resolve(gitDir, commonDir);
}

/** Linked worktrees read per repository, in name order. */
const GIT_WORKTREES_MAX = 256;

/**
 * The main working tree and each linked one the common directory lists. `worktrees/<name>/gitdir` may be relative to
 * `worktrees/<name>`, as git may write it. A worktree whose directory is gone is listed while git keeps its entry.
 */
function workingTrees(root: string): string[] {
  const common = commonGitDir(root);
  if (common === null) return [];
  const trees = basename(common) === ".git" ? [dirname(common)] : [];
  let names: string[];
  try {
    names = readdirSync(join(common, "worktrees")).sort().slice(0, GIT_WORKTREES_MAX);
  } catch {
    return trees;
  }
  for (const name of names) {
    const entry = join(common, "worktrees", name);
    const pointer = readPointer(join(entry, "gitdir"));
    if (pointer !== null && pointer !== "") trees.push(dirname(resolve(entry, pointer)));
  }
  return trees;
}

function readPointer(path: string): string | null {
  const bytes = readCapped(path, GIT_POINTER_MAX_BYTES);
  if (bytes === null) return null;
  const text = lenientDecoder.decode(bytes).trim();
  return /[\r\n]/.test(text) ? null : text;
}

/**
 * The last `url` of `[remote "origin"]` across all occurrences of the section, as git takes the last value of a
 * single-valued variable. Section and variable names are case-insensitive, the subsection exact, as in git. Inline
 * comments, escapes and continuation lines in values are not processed.
 */
function originUrlOf(text: string): string | null {
  let inOrigin = false;
  let url: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      inOrigin = isOriginHeader(line);
      continue;
    }
    if (!inOrigin) continue;
    const pair = /^([A-Za-z][A-Za-z0-9-]*)\s*=(.*)$/.exec(line);
    if (pair !== null && (pair[1] ?? "").toLowerCase() === "url") url = unquote((pair[2] ?? "").trim());
  }
  return url;
}

function isOriginHeader(line: string): boolean {
  const header = /^\[\s*([A-Za-z0-9.-]+)\s+"((?:[^"\\]|\\.)*)"\s*\]/.exec(line);
  if (header === null) return false;
  const subsection = (header[2] ?? "").replace(/\\(.)/g, "$1");
  return (header[1] ?? "").toLowerCase() === "remote" && subsection === "origin";
}

function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/**
 * null, never throwing, when unreadable, over the cap, or grown while read. stat, open with O_NONBLOCK, then fstat:
 * opening a FIFO would wait until someone writes to it, and the file may be replaced between stat and open.
 */
function readCapped(path: string, maxBytes: number): Uint8Array | null {
  let fd: number;
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return null;
    // One spare byte: filling it means the file grew after fstat, and what was read is not a complete snapshot.
    const buffer = new Uint8Array(stats.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, length);
      if (read <= 0) break;
      length += read;
    }
    return length === buffer.length ? null : buffer.subarray(0, length);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** null when it cannot be checked (no permission and the like). */
function existsOrUnknown(path: string): boolean | null {
  try {
    statSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : null;
  }
}

// ---------------------------------------------------------------------------
// addProject
// ---------------------------------------------------------------------------

const ADD_FIELDS: ReadonlySet<string> = new Set(["root", "name", "actor", "entry"]);
const REMOVE_FIELDS = new Set(["projectId", "maxTier", "removed", "actor", "entry"]);

/** Leaves alias order and documents unchanged. */
export function storeSetProjectRemoved(ctx: CallContext, input: SetProjectRemovedInput): SetProjectRemovedResult {
  const { projectId, maxTier, removed, actor, entry } = asArgumentCheck(() => {
    const fields = checkQueryObject(input, REMOVE_FIELDS, "setProjectRemoved");
    if (typeof fields.removed !== "boolean") throw new StoreError("InvalidArgument", "removed must be a boolean");
    return {
      projectId: checkProjectId(fields.projectId),
      maxTier: checkTier(fields.maxTier),
      removed: fields.removed,
      actor: checkActor(fields.actor),
      entry: checkEntry(fields.entry),
    };
  });
  return withStoreWriteTx(ctx, (tx) => {
    const { project, tier } = readStateInWriteTx(tx, ctx, (db) => ({
      project: projectRow(db, projectId, maxTier),
      tier: lowestVisibleTier(db, projectId),
    }));
    if (project === null || tier === null) throw new StoreError("InvalidArgument", `no visible project ${projectId}`);
    const changed = project.removed !== removed;
    if (changed) {
      appendInTx(tx, {
        scope: `project:${projectId}`,
        tier,
        stream: "registry",
        subject: projectId,
        actor,
        entry,
        kind: removed ? "project.remove" : "project.restore",
        payload: {},
      });
    }
    return { projectId, removed, changed };
  });
}

/**
 * Reuses the project that already owns one of the directory's aliases, else creates one. An existing project is not
 * renamed even when name is given. Refuses, writing nothing, when the aliases belong to two projects or one is held
 * only by a deregistered project.
 */
export function storeAddProject(ctx: CallContext, input: AddProjectInput): AddProjectResult {
  const { root: given, name, actor, entry } = checkAddInput(input);
  const root = registrableDirectory(given);
  const aliases = directoryAliases(root, readDeviceId(ctx.journal));

  return withStoreWriteTx(ctx, (tx) => {
    // The conflict is raised outside the query, so the projection catch-up commits instead of rolling back with it.
    const { owners, blocked, removed } = readStateInWriteTx(tx, ctx, (db) => {
      const owners = ownersOf(db, aliases);
      const alias = aliases[owners.findIndex((owner) => owner?.removed === true)];
      // The deregistered owner is named only when the personal view, which the CLI reads, can see it.
      const removed = alias === undefined ? null : resolveAliasQuery(db, { ...alias, maxTier: "personal" }, true);
      return { owners, blocked: alias !== undefined, removed };
    });
    if (blocked) {
      if (removed === null) throw invalidEvent("an alias is unavailable in this view");
      throw invalidEvent(`an alias belongs to a removed project; run: agent-whisker project restore ${removed}`);
    }
    const distinct = [...new Set(owners.flatMap((owner) => (owner === null ? [] : [owner.projectId])))];
    if (distinct.length > 1) {
      throw new StoreError("InvalidEvent", `the aliases of ${root} belong to two projects: ${distinct.join(" and ")}`, {
        details: { root, first: distinct[0] ?? null, second: distinct[1] ?? null },
      });
    }
    const existing = distinct[0];
    const projectId = existing ?? newProjectId();
    const event = {
      scope: `project:${projectId}`,
      tier: "open",
      stream: "registry",
      subject: projectId,
      actor,
      entry,
    } as const;
    if (existing === undefined) {
      appendInTx(tx, { ...event, kind: "project.put", payload: { name: name ?? basename(root) } });
    }
    const aliasesAdded: AddedAlias[] = [];
    aliases.forEach((alias, i) => {
      if (owners[i] !== null) return;
      appendInTx(tx, { ...event, kind: "project.alias", payload: { alias } });
      aliasesAdded.push({ type: alias.type as AddedAlias["type"], value: alias.value });
    });
    return { projectId, created: existing === undefined, aliasesAdded };
  });
}

type Owner = { projectId: string; removed: boolean };

/**
 * Read in the sensitive view, so a claim at any tier counts. A deregistered owner counts too: project restore brings
 * its aliases back, and a claim made meanwhile by another project would win over them.
 */
function ownersOf(db: DatabaseSync, aliases: readonly Alias[]): (Owner | null)[] {
  return aliases.map((alias) => {
    const query = { ...alias, maxTier: "sensitive" as Tier };
    const active = resolveAliasQuery(db, query);
    if (active !== null) return { projectId: active, removed: false };
    const removed = resolveAliasQuery(db, query, true);
    return removed === null ? null : { projectId: removed, removed: true };
  });
}

/** In lookup order. Only dir's own `.git` is read. */
function directoryAliases(dir: string, deviceId: string): Alias[] {
  const remote = readOriginUrl(dir);
  const git = remote === null ? null : normalizeGitUrl(remote);
  const aliases: Alias[] = [];
  if (git !== null) aliases.push({ type: "git", value: git, deviceId: "" });
  if (fitsStringRules(dir)) aliases.push({ type: "path", value: dir, deviceId });
  return aliases;
}

function registrableDirectory(given: string): string {
  const root = realDirectory(given);
  if (root === null) throw invalidEvent(`${given} is not an existing directory`);
  if (!fitsStringRules(root)) throw invalidEvent(`the real path of ${given} is longer than 1024 bytes`);
  return root;
}

function checkAddInput(input: unknown): { root: string; name: string | undefined; actor: string; entry: string } {
  const fields = checkQueryObject(input, ADD_FIELDS, "addProject");
  const root = checkAbsolutePath(fields.root, "root");
  const name = fields.name;
  if (name !== undefined && (typeof name !== "string" || !name.isWellFormed())) {
    throw invalidEvent("name must be a well-formed string");
  }
  return { root, name, actor: checkActor(fields.actor), entry: checkEntry(fields.entry) };
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

function checkAbsolutePath(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "" || !value.isWellFormed() || value.includes("\u0000")) {
    throw invalidEvent(`${what} must be a non-empty path without U+0000`);
  }
  if (!isAbsolute(value)) throw invalidEvent(`${what} must be an absolute path`);
  return value;
}

/**
 * realpathSync.native returns the on-disk case on case-insensitive macOS file systems (measured: `/x/mixed/case` gives
 * `/x/Mixed/Case`), so one directory yields one path alias however it is spelled; the JS realpathSync keeps the
 * caller's case. EACCES and the like propagate: returning null would suggest the directory was never registered.
 */
function realDirectory(path: string): string | null {
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "ENAMETOOLONG") return null;
    throw error;
  }
  return statOrNull(real)?.isDirectory() === true ? real : null;
}

/**
 * The directories whose sessions are the project's: its paths on this device plus their git working trees, where agents
 * edit the project outside its registered paths. Another clone is not among them. null when cwd finds no project.
 */
export function registeredProjectPaths(ctx: CallContext, cwd: string): string[] | null {
  const maxTier = "personal";
  const project = storeResolveProject(ctx, { cwd, maxTier });
  if (project === null) return null;
  const deviceId = readDeviceId(ctx.journal);
  const owned = readState(ctx, (db) => ownedPaths(db, project.projectId, deviceId, maxTier, false));
  return [...new Set([...owned, ...owned.flatMap(workingTrees)])];
}

// ---------------------------------------------------------------------------
// Project paths
// ---------------------------------------------------------------------------

// A project's paths are its path aliases carrying this device's id, so the same project can live at different paths
// on different machines and a path from another machine never matches here.

const PATHS_FIELDS: ReadonlySet<string> = new Set(["projectId", "maxTier"]);
const PATH_INPUT_FIELDS: ReadonlySet<string> = new Set(["projectId", "path", "maxTier", "actor", "entry"]);

/**
 * A deregistered project is listed with the paths it would own once restored. A path that cannot be checked counts as
 * stale.
 */
export function storeProjectPaths(ctx: CallContext, query: ProjectPathsQuery): ProjectPathsResult {
  const { projectId, maxTier } = asArgumentCheck(() => {
    const fields = checkQueryObject(query, PATHS_FIELDS, "projectPaths");
    return { projectId: checkProjectId(fields.projectId), maxTier: checkTier(fields.maxTier) };
  });
  const deviceId = readDeviceId(ctx.journal);
  const found = readState(ctx, (db) => {
    const project = projectRow(db, projectId, maxTier);
    if (project === null) return null;
    return { ...project, paths: ownedPaths(db, projectId, deviceId, maxTier, project.removed) };
  });
  if (found === null) throw new StoreError("InvalidArgument", `no visible project ${projectId}`);
  return {
    projectId,
    name: found.name,
    removed: found.removed,
    paths: found.paths.map((path) => ({ path, stale: !isRealDirectory(path) })),
  };
}

/**
 * Inside a repository the directory must be its root, because resolveProject looks up only the root's aliases there.
 * Refuses an alias owned by another project: its git alias is looked up first, so the directory would be found as
 * that project, now or once restored. Refuses a path inside or containing another path of the project, existing or
 * not (a missing one can come back): ingest files a document under its path relative to the nearest path, so the
 * same relative path under both would become one document.
 * Never claims the git alias, which would make every clone on every device resolve to the project; it reports an
 * unclaimed one instead.
 */
export function storeAddProjectPath(ctx: CallContext, input: AddProjectPathInput): AddProjectPathResult {
  const { projectId, path: given, maxTier, actor, entry } = checkPathInput(input, "addProjectPath");
  const path = registrableDirectory(given);
  const repoRoot = findRepoRoot(path);
  if (repoRoot !== null && repoRoot !== path) {
    throw invalidEvent(
      `${path} is inside the repository at ${repoRoot}, and a directory in a repository is found through the repository root; add ${repoRoot} instead`,
    );
  }
  const deviceId = readDeviceId(ctx.journal);
  const aliases = directoryAliases(path, deviceId);

  return withStoreWriteTx(ctx, (tx) => {
    const found = readStateInWriteTx(tx, ctx, (db) => ({
      project: projectRow(db, projectId, maxTier),
      tier: lowestVisibleTier(db, projectId),
      owners: ownersOf(db, aliases),
      paths: ownedPaths(db, projectId, deviceId, maxTier, false),
    }));
    if (found.project === null || found.tier === null) throw invalidEvent(`no visible project ${projectId}`);
    if (found.project.removed) {
      throw invalidEvent(`project ${projectId} is deregistered; run: agent-whisker project restore ${projectId}`);
    }
    let unclaimedRemote: string | null = null;
    for (const [i, alias] of aliases.entries()) {
      const owner = found.owners[i] ?? null;
      if (owner === null) {
        if (alias.type === "git") unclaimedRemote = alias.value;
        continue;
      }
      if (owner.projectId === projectId) continue;
      const which = `${owner.removed ? "deregistered project" : "project"} ${owner.projectId}`;
      throw invalidEvent(
        alias.type === "git"
          ? `${path} is a checkout of ${alias.value}, which belongs to ${which}, so the directory is found as that project${owner.removed ? " once it is restored" : ""}`
          : `${path} already belongs to ${which}, and a directory belongs to one project`,
      );
    }
    if (found.paths.includes(path)) return { projectId, path, changed: false, unclaimedRemote };
    for (const other of found.paths) {
      const relation = contains(other, path) ? "is inside" : contains(path, other) ? "contains" : null;
      if (relation === null) continue;
      throw invalidEvent(
        `${path} ${relation} ${other}, another path of project ${projectId} (whether or not it exists now); files at the same relative path under both would become one document`,
      );
    }
    appendInTx(tx, {
      scope: `project:${projectId}`,
      tier: found.tier,
      stream: "registry",
      subject: projectId,
      actor,
      entry,
      kind: "project.alias",
      payload: { alias: { type: "path", value: path, deviceId } },
    });
    return { projectId, path, changed: true, unclaimedRemote };
  });
}

/**
 * Touches no file: stale paths are the usual target. Another device's path is never listed here, so it cannot be
 * removed here.
 */
export function storeRemoveProjectPath(ctx: CallContext, input: RemoveProjectPathInput): RemoveProjectPathResult {
  const { projectId, path, maxTier, actor, entry } = checkPathInput(input, "removeProjectPath");
  const deviceId = readDeviceId(ctx.journal);
  return withStoreWriteTx(ctx, (tx) => {
    const found = readStateInWriteTx(tx, ctx, (db) => {
      const project = projectRow(db, projectId, maxTier);
      return {
        project,
        tier: lowestVisibleTier(db, projectId),
        paths: project === null ? [] : ownedPaths(db, projectId, deviceId, maxTier, project.removed),
      };
    });
    if (found.project === null || found.tier === null) throw invalidEvent(`no visible project ${projectId}`);
    if (!found.paths.includes(path)) {
      throw invalidEvent(
        `${path} is not a path of project ${projectId} on this device; give one exactly as agent-whisker project path list ${projectId} shows it`,
      );
    }
    appendInTx(tx, {
      scope: `project:${projectId}`,
      tier: found.tier,
      stream: "registry",
      subject: projectId,
      actor,
      entry,
      kind: "project.unalias",
      payload: { alias: { type: "path", value: path, deviceId } },
    });
    return { projectId, path, remaining: found.paths.length - 1 };
  });
}

function checkPathInput(input: unknown, what: string): AddProjectPathInput {
  const fields = checkQueryObject(input, PATH_INPUT_FIELDS, what);
  return {
    projectId: checkProjectId(fields.projectId),
    path: checkAbsolutePath(fields.path, "path"),
    maxTier: checkTier(fields.maxTier),
    actor: checkActor(fields.actor),
    entry: checkEntry(fields.entry),
  };
}

function projectRow(db: DatabaseSync, projectId: string, maxTier: Tier): { name: string; removed: boolean } | null {
  const row = db
    .prepare("SELECT name, removed FROM projects WHERE max_tier = ? AND scope = ?")
    .get(maxTier, `project:${projectId}`);
  return row === undefined ? null : { name: String(row.name), removed: row.removed === 1 };
}

/** An event written at this tier is visible wherever the project is. */
function lowestVisibleTier(db: DatabaseSync, projectId: string): Tier | null {
  const rows = db.prepare("SELECT max_tier FROM projects WHERE scope = ?").all(`project:${projectId}`);
  return TIERS.find((tier) => rows.some((row) => row.max_tier === tier)) ?? null;
}

/**
 * A path another project also claims belongs to the winning claim only. removed finds a deregistered project's kept
 * aliases among the inactive claims. Exported within core so every reader applies the same ownership rule.
 */
export function ownedPaths(
  db: DatabaseSync,
  projectId: string,
  deviceId: string,
  maxTier: Tier,
  removed: boolean,
): string[] {
  return db
    .prepare(
      `SELECT value FROM project_aliases WHERE max_tier = ? AND scope = ? AND type = 'path' AND device_id = ?
        ORDER BY seq`,
    )
    .all(maxTier, `project:${projectId}`, deviceId)
    .map((row) => String(row.value))
    .filter((value) => resolveAliasQuery(db, { type: "path", value, deviceId, maxTier }, removed) === projectId);
}

/** Strictly below; compared as paths, without the file system. */
function contains(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether resolveProject can match path now. */
function isRealDirectory(path: string): boolean {
  try {
    return realDirectory(path) === path;
  } catch {
    return false;
  }
}
