// Resolves projects from local directories, and registers and manages project paths and aliases; starts no git
// process.
// State queries decide ownership by the existing reducers, and projections are caught up before writing; file reads
// have size caps. Every change is a registry event: project.put, project.alias, project.unalias, project.remove or
// project.restore.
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

/** Maximum number of levels for searching upward for .git and listing upward path candidates. cwd itself is the first level. */
const MAX_PARENT_LEVELS = 64;

/** Size cap for git config files: 1 MiB = 1048576 bytes. Larger files are not read and count as having no remote. Exactly the cap can be read. */
const GIT_CONFIG_MAX_BYTES = 1024 * 1024;

/** Size cap for `.git` files (worktrees, submodules) and commondir files: 4096 bytes. Exactly the cap can be read. */
const GIT_POINTER_MAX_BYTES = 4096;

/** Parameters of store.resolveProject. Only these two fields are allowed. */
export type ResolveProjectQuery = {
  /** Working directory, an absolute path. May be a symlink and may not exist (the result is then null). */
  cwd: string;
  /** View in which to look up aliases: only declarations of a tier no higher than this are visible. */
  maxTier: Tier;
};

/** A project found by store.resolveProject. */
export type ResolvedProject = {
  /** Project id, `p_…`. */
  projectId: string;
  /** `project:<project id>`: this project's scope, to put in scopes when searching. */
  scope: string;
  /**
   * The real path of the directory of the candidate that found the project: the repository root when one was found
   * (for both git and path candidates); outside a repository, the directory level that declared the path alias.
   */
  root: string;
  /** Which kind of alias found it. */
  via: "git" | "path";
};

/** Input to store.addProject. Only these four fields are allowed. */
export type AddProjectInput = {
  /** Directory to register, an absolute path; must be an existing directory (after resolving its real path). */
  root: string;
  /** Project name, written into project.put only when a new project is created. Defaults to the last segment of root's real path. Must be a well-formed Unicode string. */
  name?: string;
  /** actor: `human`, `agent:<agent name>` or `system:<task name>`. Required (there is no default). */
  actor: string;
  /** entry: `[a-z][a-z0-9-]{0,30}`. Required. */
  entry: string;
};

/** An alias newly written by this addProject call. */
type AddedAlias = { type: "git" | "path"; value: string };

/** Result of store.addProject. */
export type AddProjectResult = {
  /** Project id: an existing project's, or a newly generated one. */
  projectId: string;
  /** Whether this call created a project (appended project.put). */
  created: boolean;
  /** Aliases newly written by this call, git before path; empty when none was written. A path alias's value is root's real path. */
  aliasesAdded: AddedAlias[];
};

/** Deactivates or restores a visible project registration. Document scopes are unchanged. */
export type SetProjectRemovedInput = {
  projectId: string;
  maxTier: Tier;
  removed: boolean;
  actor: string;
  entry: string;
};

/** The project's status and whether a new event was written. */
export type SetProjectRemovedResult = Pick<SetProjectRemovedInput, "projectId" | "removed"> & { changed: boolean };

/** Parameters of store.projectPaths. Only these two fields are allowed. */
export type ProjectPathsQuery = {
  /** Project id, `p_…`. */
  projectId: string;
  /** View in which the project must be visible; only path aliases of a tier no higher than this are listed. */
  maxTier: Tier;
};

/** One path of a project on this device. */
type ProjectPath = {
  /** The path alias's value: the real path the directory had when it was added. */
  path: string;
  /**
   * True when no directory has this real path now (renamed, moved, deleted, or replaced by a symlink), so
   * resolveProject no longer finds the project through it. Session search still uses it as a working-directory
   * prefix, so it still selects the sessions that ran there.
   */
  stale: boolean;
};

/** Result of store.projectPaths. */
export type ProjectPathsResult = {
  projectId: string;
  /** Name from the project's last project.put. */
  name: string;
  /** Whether the project is deregistered (project.remove): its paths are then kept but used by no lookup. */
  removed: boolean;
  /** The path aliases of this device the project owns, in the order they were added. */
  paths: ProjectPath[];
};

/** Input to store.addProjectPath. Only these five fields are allowed. */
export type AddProjectPathInput = {
  /** Project id, `p_…`; the project must be visible in the maxTier view and not deregistered. */
  projectId: string;
  /** Absolute path of an existing directory; its real path is stored. */
  path: string;
  /** View in which the project and its paths are read. */
  maxTier: Tier;
  /** actor: `human`, `agent:<agent name>` or `system:<task name>`. */
  actor: string;
  /** entry: `[a-z][a-z0-9-]{0,30}`. */
  entry: string;
};

/** Result of store.addProjectPath. */
export type AddProjectPathResult = {
  projectId: string;
  /** The directory's real path. */
  path: string;
  /** Whether a project.alias was appended; false when the project already had the path. */
  changed: boolean;
  /**
   * The directory's normalized origin remote when it is a repository root and no project claims that remote, else
   * null. Until one does, the directory is found by its path only, and a later project add in another clone would
   * create a new project that claims the remote, which this directory then resolves to.
   */
  unclaimedRemote: string | null;
};

/**
 * Input to store.removeProjectPath: the fields of AddProjectPathInput, except that the project may be deregistered and
 * path is one that projectPaths lists for this device in the maxTier view, byte for byte, which need not exist.
 */
export type RemoveProjectPathInput = AddProjectPathInput;

/** Result of store.removeProjectPath. */
export type RemoveProjectPathResult = {
  projectId: string;
  /** The removed path. */
  path: string;
  /** How many paths the project still has on this device in the maxTier view; 0 means only a git alias can find it. */
  remaining: number;
};

/** A candidate: the alias to look up, plus the root and via to report when it matches. */
type Candidate = { alias: Alias; root: string; via: "git" | "path" };

// ---------------------------------------------------------------------------
// normalizeGitUrl
// ---------------------------------------------------------------------------

// The `scheme://` form. `s` lets `.` match newlines too: values read from config files contain no newlines, this only keeps a newline from splitting the input into anything other than "unrecognized".
const SCHEME_URL = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s;
// `[user@]host:path` (scp style). user contains no @ or /, host no @, / or :. A `:password` in user is discarded along with user.
const SCP_URL = /^(?:[^@/]+@)?([^@/:]+):(.*)$/s;
// Host name: letters, digits, `.`, `-`, `_`, `~` (ssh config host aliases may contain `_`). Any other character (space, `%`, `?`, ...) is unrecognized.
const HOST_NAME = /^[A-Za-z0-9._~-]+$/;
// An IPv6 address in brackets, e.g. `[::1]`.
const IPV6_HOST = /^\[[0-9A-Fa-f:.]+\]$/;
// Port: digits only (may be empty: nothing after `host:`).
const PORT = /^[0-9]*$/;

/**
 * Maximum length in characters (UTF-16 code units) of an address normalizeGitUrl accepts: 4096. Longer ones return
 * null at once. Why: `.git/config` may be up to 1 MiB, and a `url` in it can be one arbitrarily long line. The result
 * cannot exceed 1024 bytes anyway (the string rules), and a normal remote address, even with password and query
 * string, is nowhere near 4096; this cap bounds the cost of every step below.
 */
const GIT_URL_MAX_CHARS = 4096;

/**
 * Turns different spellings of one repository into the same string `<host>/<path>`, used as a git alias's value.
 *
 * Two forms are recognized:
 * - `scheme://[user[:password]@]host[:port]/path`: the authority runs up to the first `/` after `://`; user info is
 *   the part before its last `@` and is discarded; the port is discarded (it must be digits, or the address is
 *   unrecognized). Anything after `?` or `#` in the path (query string, fragment) is not part of the path and is
 *   discarded: it may carry access tokens. A `file` scheme (case-insensitive) returns null.
 * - `[user@]host:path` (scp style, without `://`): the host is what lies before `:` and after the last `@`; user is
 *   discarded.
 * The host is lowercased; the path loses leading `/`, trailing `/` and a trailing `.git` (case-sensitive), then any
 * trailing `/` that exposes; its case is kept.
 *
 * Returns null for local paths starting with `/` or `.`, `file://`, unrecognized forms (empty host or other
 * characters in it, non-numeric port, empty path), and results breaking the string rules (over 1024 bytes,
 * containing U+0000 or a lone surrogate).
 *
 * Passwords never reach the result: user, password, port, query string and fragment are all discarded before the
 * result is built, which holds only host and path.
 * Example: `git@github.com:Owner/Repo.git` and `https://user:token@GitHub.com/Owner/Repo/` both give
 * `github.com/Owner/Repo`.
 * One more check: a built path containing `@` returns null. When a password contains an unencoded `/`, the authority
 * ends at that `/`, and the rest of the password and the real host fall into the path, separated by an `@`; such an
 * address is invalid but can be written in a config file. The cost is that repositories whose path really contains
 * `@` get no git alias and can only be found by path alias.
 * For the `scheme://` form, this check covers everything after the authority, including query string and fragment:
 * when a password contains both an unencoded `/` and a `?` or `#`, the `@` lands after the `?` or `#`; checking for
 * `@` only after discarding query string and fragment would miss it, and the part of the password between `/` and
 * `?` would become the path.
 * Addresses longer than GIT_URL_MAX_CHARS return null; leading and trailing slashes are stripped by a linear scan
 * (the regex `/\/+$/` is quadratic on a long run of slashes followed by another character).
 * Pure function: does not throw and has no side effects.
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
    // An @ anywhere after the authority (query string and fragment included) may be the tail of an unencoded password, so reject this alias. Must be checked before the query string is discarded.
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
  // An @ in the path may be the tail of an unencoded password (see above), so reject this alias.
  if (path.includes("@")) return null;
  const normalised = `${host}/${path}`;
  return fitsStringRules(normalised) ? normalised : null;
}

/**
 * Strips every leading and trailing `/` from `text`, leaving inner ones. One linear scan from each end, without a
 * regex (`/\/+$/` retries to the end from every slash, which is quadratic on a long run of slashes followed by
 * another character).
 */
function stripSlashes(text: string): string {
  const SLASH = 0x2f;
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === SLASH) start++;
  while (end > start && text.charCodeAt(end - 1) === SLASH) end--;
  return text.slice(start, end);
}

/** The host in `host[:port]` or `[IPv6][:port]`, lowercased; null when the host is empty or has other characters, or the port is not numeric. */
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
 * store.resolveProject(query) on a handle: finds the project for a working directory.
 *
 * 1. Check parameters (checkResolveQuery). Resolve cwd's real path (realpath, resolving symlinks); if it does not
 *    exist or is not a directory, return null.
 * 2. From the real path upward, check each level for `.git` (directory or file, following symlinks), at most 64
 *    levels; the directory containing the first one found is root.
 * 3. Candidates (candidatesFor): with a root, first git (only when an origin remote can be read and normalized),
 *    then path (root, this machine's device id); without one, a path candidate for each directory from cwd upward
 *    (at most 64 levels), nearest first.
 * 4. In a single state read (readState called once), look up each candidate in turn with resolveAliasQuery in the
 *    maxTier view; the first that finds a project is the result. One read means every candidate sees the same
 *    snapshot and the projector catches up only once. If none matches, return null.
 * This machine's device id is read from journal.db's meta (readDeviceId) before the state read.
 *
 * All file-system reads finish before the state read; files are never touched inside the projector transaction.
 *
 * Parameters: ctx comes from StoreHandle.run; query see ResolveProjectQuery.
 * Returns a ResolvedProject or null.
 * Throws InvalidArgument (invalid parameters); Corrupt (journal.db's meta has no device_id); Busy (timed out
 * waiting for state.db's write lock); rare realpath errors (EACCES and the like, see realDirectory) as is. No error
 * reading files inside `.git` is thrown; it only counts as having no remote.
 * Takes no journal.db write lock and writes no journal. Side effects: projection catch-up writes state.db.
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

/**
 * Checks resolveProject's parameters and returns a copy.
 * Not a plain object; other fields; cwd not a non-empty string, containing U+0000 or a lone surrogate, or not
 * absolute; maxTier not a tier: callers see InvalidArgument (the check functions shared with addProject raise
 * InvalidEvent, relabelled by storeResolveProject's asArgumentCheck).
 * cwd is not subject to the 1024-byte string cap: a very deep working directory should still find the project above
 * it (only candidate aliases are subject to that cap, see candidatesFor).
 */
function checkResolveQuery(query: unknown): { cwd: string; maxTier: Tier } {
  const fields = checkQueryObject(query, RESOLVE_FIELDS, "resolveProject");
  return { cwd: checkAbsolutePath(fields.cwd, "cwd"), maxTier: checkTier(fields.maxTier) };
}

/**
 * Step 3: the candidates for this directory (already a real path), in lookup order.
 * Candidates whose value breaks the string rules (e.g. a path over 1024 bytes) are dropped outright: reducers do not
 * accept such aliases, so the store cannot hold a declaration of one.
 */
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

/** Step 2: from dir upward (dir included), at most 64 levels, the first directory containing `.git` (directory or file); null when none. */
function findRepoRoot(dir: string): string | null {
  for (const level of parentsOf(dir)) {
    const stats = statOrNull(join(level, ".git"));
    if (stats !== null && (stats.isDirectory() || stats.isFile())) return level;
  }
  return null;
}

/** dir itself and its ancestors, nearest first, at most 64, up to the file-system root. */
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

// Config and pointer files are decoded as UTF-8 with invalid bytes replaced by U+FFFD rather than raising an error: other sections may hold values in other encodings, which should not make the whole config unreadable;
// a remote address containing U+FFFD is normalized as usual, and that alias simply matches no declaration.
const lenientDecoder = new TextDecoder("utf-8");

/**
 * root's origin remote address (not yet normalized); null when any step cannot be read.
 * Only root's own `.git` is consulted: resolveProject's root is already the level where `.git` was found, and
 * addProject registers exactly the root directory.
 */
function readOriginUrl(root: string): string | null {
  const config = gitConfigPath(root);
  if (config === null) return null;
  const bytes = readCapped(config, GIT_CONFIG_MAX_BYTES);
  return bytes === null ? null : originUrlOf(lenientDecoder.decode(bytes));
}

/** Where root's config file is: `config` in its common git directory (commonGitDir); include directives are not processed. */
function gitConfigPath(root: string): string | null {
  const common = commonGitDir(root);
  return common === null ? null : join(common, "config");
}

/**
 * root's common git directory, which holds its config and the list of its worktrees:
 * - `<root>/.git` is a directory: that directory.
 * - It is a file (worktree, submodule): its content, trimmed, is `gitdir: <path>` (a single line, with the trimmed
 *   path non-empty); not read beyond 4096 bytes. A relative path is relative to root. If that directory contains a
 *   commondir file, follow one more step: its content (trimmed, a single non-empty line, not read beyond 4096 bytes),
 *   when relative, is relative to that gitdir directory, and is the common directory; without a commondir file the
 *   gitdir directory is.
 * - Anything else (absent, another type of file, unreadable, too large, malformed): null. A commondir file that
 *   exists but cannot be read also gives null, without falling back to the gitdir directory: any unreadable step
 *   counts as having no remote.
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

/** Linked worktrees read per repository (workingTrees); a repository with more has the rest, in name order, left out. */
const GIT_WORKTREES_MAX = 256;

/**
 * The working trees of the git repository at root: the main one (the directory holding a common git directory named
 * `.git`) and each linked worktree its common directory lists, the directory of the `.git` file that
 * `worktrees/<name>/gitdir` names (relative to `worktrees/<name>`, as git may write it), at most GIT_WORKTREES_MAX in
 * name order. A worktree whose directory is gone is listed while git keeps its entry. [] when root has no readable
 * `.git`; a listing or pointer that cannot be read is skipped. Read-only; never throws.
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

/** Contents of a pointer file (a `.git` file, commondir): at most 4096 bytes, trimmed, a single line. null when unreadable, too large or more than one line. */
function readPointer(path: string): string | null {
  const bytes = readCapped(path, GIT_POINTER_MAX_BYTES);
  if (bytes === null) return null;
  const text = lenientDecoder.decode(bytes).trim();
  return /[\r\n]/.test(text) ? null : text;
}

/**
 * Finds the `[remote "origin"]` section in config text (section name case-insensitive; the subsection name must equal
 * `origin` exactly after unescaping `\"` and `\\` as git does) and takes the value of the last `url = …` in it, trimmed
 * and with a matching pair of quotes removed. If the section appears several times, the last occurrence across all of
 * them wins (git also takes the last value of a single-valued variable). The variable name `url` is case-insensitive
 * (git variable names are). Returns null when there is none.
 * Comment lines (starting with `#` or `;`) are skipped; inline comments, escapes and continuation lines in values are
 * not processed: only trimming and removing paired quotes is required.
 */
function originUrlOf(text: string): string | null {
  let inOrigin = false;
  let url: string | null = null;
  // The number of splits is bounded by the text length (at most 1 MiB), so the loop is bounded.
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

/** Whether this line (trimmed, starting with `[`) is the `[remote "origin"]` section header. Anything after the header is ignored. */
function isOriginHeader(line: string): boolean {
  const header = /^\[\s*([A-Za-z0-9.-]+)\s+"((?:[^"\\]|\\.)*)"\s*\]/.exec(line);
  if (header === null) return false;
  const subsection = (header[2] ?? "").replace(/\\(.)/g, "$1");
  return (header[1] ?? "").toLowerCase() === "remote" && subsection === "origin";
}

/** Removes a pair of `"` when both ends are `"` and there are at least two characters; otherwise returns the text as is. */
function unquote(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

/**
 * Reads all bytes of a regular file, up to maxBytes; returns null without throwing when it cannot be read (absent,
 * not a regular file, no permission, ...), exceeds the cap, or grew while being read.
 * stat first, then open (with O_NONBLOCK), then fstat again after opening: this avoids opening a FIFO (opening one
 * waits until someone writes to it) and guards against the file being replaced between stat and open. Each read
 * pass reads at least one byte, for at most size + 1 passes.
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

/** Whether path exists: true if so; false if absent (ENOENT, ENOTDIR); null if it cannot be checked (no permission and the like), which callers treat as unreadable. */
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

/**
 * Reads the current registration under the journal write lock and writes a deactivate or restore event at the
 * lowest tier at which the project is visible, without changing alias order or documents.
 * Appends nothing when the status is unchanged. Invalid parameters, or a project not in this view, raise
 * InvalidArgument; errors such as waiting for the write lock or a retired writer propagate as usual.
 */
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
 * store.addProject(input) on a handle: registers a project.
 *
 * Before the transaction: check the input (checkAddInput); resolve root's real path, which must be an existing
 * directory (registrableDirectory); read this machine's device id; compute the directory's aliases (directoryAliases):
 * git (only when root's own `.git` yields an origin remote that normalizes) and path (root's real path, with this
 * machine's device id).
 * Then, locking first and reading second, in one BEGIN IMMEDIATE transaction:
 * 1. Catch up the projection and look up the owner of each alias (ownersOf, before the first append). When an alias
 *    is claimed only by a deregistered project, raise InvalidEvent pointing at project restore and write nothing.
 * 2. If the aliases belong to two different projects: raise InvalidEvent, naming both projects in the message and
 *    details, and write nothing.
 * 3. If one already belongs to a project: use that project and append one project.alias for each alias not yet
 *    belonging to any project. No project.put is appended: an existing project is not renamed, even when name is
 *    given (this step only adds aliases).
 * 4. If neither does: generate a new project id, append project.put (name defaults to the last segment of root's
 *    real path), then one project.alias per alias.
 * Append order: project.put (if any), then git, then path. All events go to scope = project:<project id>,
 * tier = open, stream = registry, with subject the project id (the registry reducer requires it to equal the project
 * id in scope) and actor and entry from the input; payloads are { name } and { alias: { type, value, deviceId } },
 * with an empty deviceId for git aliases (other alias types write an empty string).
 *
 * Parameters: ctx comes from StoreHandle.run; input see AddProjectInput.
 * Returns { projectId, created, aliasesAdded }: aliasesAdded lists the aliases newly written by this call, git before
 * path, each { type, value }; empty when none was written.
 * Throws InvalidEvent (input breaks the rules; root does not exist, is not a directory or has a real path over 1024
 * bytes; the two aliases belong to two projects; name pushes the payload over 1 MiB), Corrupt (meta has no
 * device_id), Busy (waited over 5000 milliseconds for the write lock; retryable); rare realpath errors
 * as is.
 * On failure nothing is written (the transaction rolls back); the projection catch-up was committed to state.db
 * separately and is not affected by the rollback (state.ts's readStateInWriteTx).
 * Side effects: reads files inside root's `.git`; commits 0 to 3 events, advancing the clock.
 */
export function storeAddProject(ctx: CallContext, input: AddProjectInput): AddProjectResult {
  const { root: given, name, actor, entry } = checkAddInput(input);
  const root = registrableDirectory(given);
  const aliases = directoryAliases(root, readDeviceId(ctx.journal));

  return withStoreWriteTx(ctx, (tx) => {
    // Step 1. The query only reads ownership; the conflict is raised outside the query, so the projection catch-up commits as usual instead of rolling back with InvalidEvent.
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
    // Step 2.
    const distinct = [...new Set(owners.flatMap((owner) => (owner === null ? [] : [owner.projectId])))];
    if (distinct.length > 1) {
      throw new StoreError("InvalidEvent", `the aliases of ${root} belong to two projects: ${distinct.join(" and ")}`, {
        details: { root, first: distinct[0] ?? null, second: distinct[1] ?? null },
      });
    }
    // Steps 3 and 4.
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

/** Who owns an alias: the project whose claim wins, and whether that project is deregistered. */
type Owner = { projectId: string; removed: boolean };

/**
 * The owner of each alias, in the order of aliases: the active project whose claim wins, else the deregistered
 * project whose claim wins, else null. Read in the sensitive view, which sees claims of every tier, so a claim made
 * at any tier counts. A deregistered owner counts because project restore brings its aliases back, and a claim made
 * meanwhile by another project would win over them. addProject and addProjectPath share this rule.
 * db is state.db inside the projector transaction. Read-only.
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

/**
 * The aliases a directory (a real path) is known by, in lookup order: its git alias when the directory's own `.git`
 * yields an origin remote that normalizes, then its path alias with deviceId when the path fits the string rules
 * (reducers accept no longer alias). resolveProject looks these up for a repository root; addProject and
 * addProjectPath compute the same ones for the directory they register.
 */
function directoryAliases(dir: string, deviceId: string): Alias[] {
  const remote = readOriginUrl(dir);
  const git = remote === null ? null : normalizeGitUrl(remote);
  const aliases: Alias[] = [];
  if (git !== null) aliases.push({ type: "git", value: git, deviceId: "" });
  if (fitsStringRules(dir)) aliases.push({ type: "path", value: dir, deviceId });
  return aliases;
}

/** The real path of given, which must be an existing directory whose real path fits the string rules. Throws InvalidEvent, and realDirectory's rare errors as is. */
function registrableDirectory(given: string): string {
  const root = realDirectory(given);
  if (root === null) throw invalidEvent(`${given} is not an existing directory`);
  if (!fitsStringRules(root)) throw invalidEvent(`the real path of ${given} is longer than 1024 bytes`);
  return root;
}

/**
 * Checks addProject's input and returns a copy (name undefined when not given).
 * Throws InvalidEvent when it is not a plain object; has other fields; root is not a non-empty absolute path (U+0000
 * and lone surrogates are not allowed either); name is given but not a string or contains a lone surrogate; or actor
 * or entry is invalid (omitting them is not allowed either).
 */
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

/** A path parameter: a non-empty, well-formed Unicode string without U+0000, and absolute. Returns it unchanged. Throws InvalidEvent. */
function checkAbsolutePath(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "" || !value.isWellFormed() || value.includes("\u0000")) {
    throw invalidEvent(`${what} must be a non-empty path without U+0000`);
  }
  if (!isAbsolute(value)) throw invalidEvent(`${what} must be an absolute path`);
  return value;
}

/**
 * The real path of path (all symlinks resolved), which must be an existing directory; null when it does not exist or
 * is not a directory.
 * Uses realpathSync.native (the system's realpath(3)): macOS file systems are case-insensitive, and it returns the
 * on-disk case (measured: `/x/mixed/case` gives `/x/Mixed/Case`), so one directory yields the same path alias however
 * it is spelled. The JS realpathSync keeps the caller's case and cannot do this.
 * ENOENT, ENOTDIR, ELOOP (a symlink cycle) and ENAMETOOLONG count as "does not exist"; other errors (EACCES and the
 * like) propagate as is: they are not "does not exist", and silently returning null would suggest it was never
 * registered.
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
 * The directories whose sessions are the project's, for the project found from cwd: every path alias this machine's
 * registration of it still owns, then the working trees of the git repositories at those paths (workingTrees), where
 * agents edit the project outside its registered paths; null when cwd resolves to no registered project (session
 * search then keeps cwd itself). Another clone of the project is not among them. Reads the `.git` of each path after
 * the state read, never inside it; does not otherwise access old paths. Throws InvalidArgument for a cwd
 * resolveProject refuses, Corrupt when meta has no device_id, Busy.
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

// A project's paths are its path aliases on this device: one project.alias each, carrying this machine's device id,
// so the same project can live at different paths on different machines and a path from another machine never
// matches here. A project.unalias with the same alias retracts one; this device only retracts its own paths.

const PATHS_FIELDS: ReadonlySet<string> = new Set(["projectId", "maxTier"]);
const PATH_INPUT_FIELDS: ReadonlySet<string> = new Set(["projectId", "path", "maxTier", "actor", "entry"]);

/**
 * store.projectPaths(query) on a handle: the project's name, whether it is deregistered, and the path aliases of this
 * device it owns in the maxTier view, in the order they were added, each marked stale when no directory has that
 * real path now. A deregistered project is listed with the paths it would own once restored.
 * Throws InvalidArgument (invalid query; no project with this id in the view), Corrupt (meta has no device_id), Busy.
 * Writes no journal events; projection catch-up writes state.db. The stale checks run after the state read; a path
 * that cannot be checked counts as stale.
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
 * store.addProjectPath(input) on a handle: makes an existing directory one more path of a project on this device, so
 * that resolveProject finds the project from it (and, outside a repository, from below it).
 *
 * Before the transaction: check the input; take the directory's real path (registrableDirectory); inside a
 * repository it must be the repository root, because resolveProject looks up only the root's aliases there; compute
 * the directory's aliases (directoryAliases). Then, in one BEGIN IMMEDIATE transaction, read the caught-up state and
 * refuse with InvalidEvent, writing nothing:
 * - when the project is not visible in the maxTier view, or is deregistered (restore it first);
 * - when one of the directory's aliases has another owner (ownersOf, the rule addProject applies): its git alias,
 *   because that is looked up first and the directory would be found as the other project, now or once restored;
 *   its path, because a directory belongs to one project;
 * - when the path is inside another path of the project on this device, or contains one, whether or not that
 *   directory exists now (a missing one can come back): ingest files a document under its path relative to the
 *   nearest path, so files at the same relative path under the two would become one document.
 * Appends nothing when the project already owns the path. Otherwise appends one project.alias with payload
 * { alias: { type: "path", value: real path, deviceId: this device } } to scope project:<id>, stream registry,
 * subject the project id, at the lowest tier at which the project is visible (open for projects addProject made).
 * It never claims the git alias, which would make every clone of the repository on every device resolve to the
 * project; it reports an unclaimed one instead (project add in the directory claims it).
 *
 * Returns { projectId, path: the real path, changed, unclaimedRemote }. Throws InvalidEvent (the cases above, invalid
 * input), Corrupt (meta has no device_id), Busy, and rare realpath errors (EACCES and the like) as is.
 * Side effects: reads the repository's `.git` files; commits at most one event; projection catch-up writes state.db.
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
 * store.removeProjectPath(input) on a handle: retracts one path of a project on this device, so that resolveProject no
 * longer finds the project from it and session search no longer uses it as a working-directory prefix.
 *
 * path must equal, byte for byte, a path that projectPaths lists for this device in the maxTier view; the directory
 * need not exist, since stale paths are the usual target, and no file is touched. A deregistered project's kept paths
 * are listed and can be removed too. In one BEGIN IMMEDIATE transaction, read the caught-up state; refuse with
 * InvalidEvent, writing nothing, when the project is not visible in the view or the path is not listed. Otherwise
 * append one project.unalias with payload { alias: { type: "path", value: path, deviceId: this device } } to scope
 * project:<id>, stream registry, subject the project id, at the lowest tier at which the project is visible, which
 * every view that lists the path can see. Another device's path is never listed here, so it cannot be removed here.
 *
 * Returns { projectId, path, remaining: the number of this device's paths left in the view }. Throws InvalidEvent
 * (the cases above, invalid input), Corrupt (meta has no device_id), Busy.
 * Side effects: commits one event; projection catch-up writes state.db.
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

/**
 * Checks the input of addProjectPath or removeProjectPath (named by what) and returns a copy. Throws InvalidEvent when
 * it is not a plain object; has other fields; projectId is not a project id; path is not a non-empty absolute path
 * without U+0000; maxTier is not a tier; actor or entry is invalid or missing.
 */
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

/** The project's row in the maxTier view, or null when it has none there. db is state.db in the projector transaction. */
function projectRow(db: DatabaseSync, projectId: string, maxTier: Tier): { name: string; removed: boolean } | null {
  const row = db
    .prepare("SELECT name, removed FROM projects WHERE max_tier = ? AND scope = ?")
    .get(maxTier, `project:${projectId}`);
  return row === undefined ? null : { name: String(row.name), removed: row.removed === 1 };
}

/**
 * The lowest tier whose view has the project's row, or null when none has: an event written at that tier is visible
 * wherever the project is. Registry events about an existing project (deregistration, restore, paths) use it.
 */
function lowestVisibleTier(db: DatabaseSync, projectId: string): Tier | null {
  const rows = db.prepare("SELECT max_tier FROM projects WHERE scope = ?").all(`project:${projectId}`);
  return TIERS.find((tier) => rows.some((row) => row.max_tier === tier)) ?? null;
}

/**
 * The path aliases of deviceId in the maxTier view that resolve to projectId, in claim order (seq): a path another
 * project also claims is the winning claim's only. removed says whether the project is deregistered, so that its kept
 * aliases are found among the inactive claims. db is state.db in the projector transaction; read-only. Used inside
 * core only (source marks too), so that every reader applies the same ownership rule.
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

/** Whether path lies strictly below dir. Both are absolute; compared as paths of this platform, without the file system. */
function contains(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Whether path is the real path of an existing directory now, i.e. whether resolveProject can match it. Never throws. */
function isRealDirectory(path: string): boolean {
  try {
    return realDirectory(path) === path;
  } catch {
    return false;
  }
}
