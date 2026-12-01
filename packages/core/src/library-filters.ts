// Which documents a library call may see, and how a folder or a title is matched: the checks of the scopes, kinds
// and folder arguments that catalog, readSection, search and grep share; the folder rule, as an SQL condition and on a
// source already read, with a Windows store's drive and share forms; a source's overview folder; and the title
// normalisation, with the name the catalog registers it under in SQL. Nothing here opens a database or a file.
// The SQL condition and the check on a source already read are one rule (whole path components, case-sensitive but for
// the ASCII letters of a Windows store's drive and share folders), so a filter applied in SQL and the same filter
// rechecked after the read never disagree.
import type { CallContext } from "./context.ts";
import { invalidArgument } from "./errors.ts";
import { checkScope } from "./ids.ts";
import { DOC_KINDS, type DocKind } from "./reducers/library.ts";

/** Maximum scopes per call: 8, shared by catalog and readSection. */
const MAX_SCOPES = 8;

/**
 * scopes argument: array of 1 through 8 valid, distinct scopes. Returns a copy.
 * Throws InvalidArgument; checkScope in ids.ts validates each scope's format, with its InvalidEvent relabeled by asArgumentCheck
 * at the three entry points. Shared by catalog, readSection, and search.
 */
export function checkScopes(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidArgument("scopes must be an array of scopes");
  if (value.length < 1 || value.length > MAX_SCOPES)
    throw invalidArgument(`scopes must have 1 to ${MAX_SCOPES} entries`);
  const scopes = Array.from(value as unknown[], (scope) => checkScope(scope));
  if (new Set(scopes).size !== scopes.length) throw invalidArgument("a scope appears twice in scopes");
  return scopes;
}

/**
 * docKinds argument: undefined if omitted; otherwise an array of 1 through 4 distinct DOC_KINDS.
 * Returns a copy. Throws InvalidArgument.
 */
export function checkDocKinds(value: unknown): DocKind[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidArgument("docKinds must be an array of document kinds");
  if (value.length < 1 || value.length > DOC_KINDS.length) {
    throw invalidArgument(`docKinds must have 1 to ${DOC_KINDS.length} entries`);
  }
  const kinds = Array.from(value as unknown[], (kind) => {
    if (typeof kind !== "string" || !(DOC_KINDS as readonly string[]).includes(kind)) {
      throw invalidArgument(`a document kind must be one of ${DOC_KINDS.join(", ")}`);
    }
    return kind as DocKind;
  });
  if (new Set(kinds).size !== kinds.length) throw invalidArgument("a document kind appears twice in docKinds");
  return kinds;
}

/**
 * folder argument of catalog and search: undefined if omitted; otherwise the folder in the form sources are stored in,
 * without the leading `~/` or `~\` (or bare `~`) that the instructions' map puts before user-scope folders and without
 * trailing slashes or backslashes. A relative folder (a user-scope or project folder, whose sources are stored with
 * `/`) has each backslash turned into `/`, so `Notes\Sub` is `Notes/Sub`; an absolute one (`/…`, a drive `C:…` or a
 * share `\\server\share…`) keeps its separators. Matching (folderCondition, isUnderFolder) is by whole path components
 * and case-sensitive, but for a Windows store's drive and share folders, whose ASCII letters match in any case: a
 * folder that holds no document is valid and matches nothing. Throws InvalidArgument for a non-string or a value that
 * names no folder (empty, `~`, `~/`, `~\`, `/`, `\`). Pure.
 */
export function checkFolder(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const form = "folder must name a folder, as count_by folder prints it or as ~/<path> for one under home";
  if (typeof value !== "string") throw invalidArgument(form);
  const bare = value === "~" || value.startsWith("~/") || value.startsWith("~\\") ? value.slice(2) : value;
  let end = bare.length;
  while (end > 0 && (bare[end - 1] === "/" || bare[end - 1] === "\\")) end--;
  if (end === 0) throw invalidArgument(form);
  const folder = bare.slice(0, end);
  return /^(?:[\\/]|[A-Za-z]:)/u.test(folder) ? folder : folder.replaceAll("\\", "/");
}

/** A Windows source or folder begins with a drive (`C:`) or a share (`\\server\share`), each one component. */
const WINDOWS_ROOT = /^(?:[A-Za-z]:|\\\\[^\\]+\\[^\\]+)(?=\\|$)/u;

/** Whether the store of this call is on Windows: its observers' host says so in a test, else this process does. */
export function onWindows(ctx: CallContext): boolean {
  return (ctx.observers?.host?.platform ?? process.platform) === "win32";
}

/**
 * The folder with its separator: `<folder>/`, or on a Windows store `<folder>\` for a folder in drive or share form
 * (trailing backslashes dropped first). Pure.
 */
export function folderPrefix(folder: string, windows: boolean): string {
  return windows && WINDOWS_ROOT.test(folder) ? `${folder.replace(/\\+$/u, "")}\\` : `${folder}/`;
}

/**
 * Whether the folder rule compares folder's prefix with ASCII letters in any case: on a Windows store, for a folder in
 * drive or share form, as Windows names one folder `C:\Docs` and `c:\docs`. Letters outside ASCII still match exactly,
 * as SQLite's NOCASE folds only ASCII (the session directory filter in sessions.ts takes the same rule). Pure.
 */
export function foldsCase(folder: string, windows: boolean): boolean {
  return windows && WINDOWS_ROOT.test(folder);
}

/** ASCII letters in lower case, the others as they are: SQLite's NOCASE in JavaScript. Pure. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/gu, (c) => c.toLowerCase());
}

/**
 * The folder rule of catalog and search as an SQL condition: the source in column (an identifier such as d.source,
 * written into the SQL as given) starts with `<folder>/`, so whole path components match and `one` does not match
 * `one-more/a.md`. folder is a checkFolder value; on a Windows store (windows) a drive or share folder ends with a
 * backslash instead (folderPrefix) and its ASCII letters match in any case (COLLATE NOCASE: an equality, so `%` and
 * `_` in a folder stay literal). Returns the condition and its two bound parameters, in order.
 * SQLite's substr and length both count characters, so the prefix is compared whole. Pure.
 */
export function folderCondition(column: string, folder: string, windows = false): { sql: string; params: string[] } {
  const prefix = folderPrefix(folder, windows);
  const collate = foldsCase(folder, windows) ? " COLLATE NOCASE" : "";
  return { sql: `substr(${column}, 1, length(?)) = ?${collate}`, params: [prefix, prefix] };
}

/** folderCondition's rule for a source already read: whether source lies under folder (a checkFolder value). Pure. */
export function isUnderFolder(source: string, folder: string, windows = false): boolean {
  const prefix = folderPrefix(folder, windows);
  return foldsCase(folder, windows)
    ? asciiLower(source.slice(0, prefix.length)) === asciiLower(prefix)
    : source.startsWith(prefix);
}

/**
 * A source's overview folder: the first two components of its path without the file name. On a Windows store a source
 * in drive or share form is split at backslashes with its root as the first component (`C:\Users\me\a.md` is
 * `C:\Users`, `\\nas\share\papers\a.md` is `\\nas\share\papers`, `C:\a.md` is `C:`); any other source at `/`. Pure.
 */
export function sourceFolder(source: string, windows: boolean): string {
  const root = windows ? WINDOWS_ROOT.exec(source)?.[0] : undefined;
  if (root === undefined) return source.split("/").slice(0, -1).slice(0, 2).join("/");
  return [root, ...source.slice(root.length).split("\\").slice(1, -1).slice(0, 1)].join("\\");
}

/**
 * Normalize a title or a title query for compatibility characters, case, and separators: NFKC, case folding, and every
 * run of characters that are not letters or digits becomes one space, trimmed. library_search compares whole titles in
 * this form (titleMatch) and the catalog title filter substrings of it, so the two agree. Pure; no errors or locks.
 */
export function normalizeTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toUpperCase()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** SQL name of normalizeTitle, registered on state.db by storeCatalog before a title-filtered query. */
export const TITLE_KEY_SQL = "agent_whisker_title_key";
