// Argument checks and the folder and title rules every library read shares. The folder rule's SQL condition and its
// check on a source already read are one rule, so a filter applied in SQL and rechecked after the read never disagree.
import type { CallContext } from "./context.ts";
import { invalidArgument } from "./errors.ts";
import { checkScope } from "./ids.ts";
import { DOC_KINDS, type DocKind } from "./reducers/library.ts";

const MAX_SCOPES = 8;

export function checkScopes(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidArgument("scopes must be an array of scopes");
  if (value.length < 1 || value.length > MAX_SCOPES)
    throw invalidArgument(`scopes must have 1 to ${MAX_SCOPES} entries`);
  const scopes = Array.from(value as unknown[], (scope) => checkScope(scope));
  if (new Set(scopes).size !== scopes.length) throw invalidArgument("a scope appears twice in scopes");
  return scopes;
}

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
 * Returns the folder in the form sources are stored in, without the `~/` the instructions' map puts before user-scope
 * folders. A relative folder's backslashes become `/`, since such sources are stored with `/`; an absolute one keeps
 * its separators. A folder that holds no document is valid and matches nothing.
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

export function onWindows(ctx: CallContext): boolean {
  return (ctx.observers?.host?.platform ?? process.platform) === "win32";
}

export function folderPrefix(folder: string, windows: boolean): string {
  return windows && WINDOWS_ROOT.test(folder) ? `${folder.replace(/\\+$/u, "")}\\` : `${folder}/`;
}

/**
 * Windows names one folder `C:\Docs` and `c:\docs`. Letters outside ASCII still match exactly, as SQLite's NOCASE folds
 * only ASCII.
 */
export function foldsCase(folder: string, windows: boolean): boolean {
  return windows && WINDOWS_ROOT.test(folder);
}

/** SQLite's NOCASE in JavaScript. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/gu, (c) => c.toLowerCase());
}

/**
 * The trailing separator makes whole path components match, so `one` does not match `one-more/a.md`. An equality, not
 * LIKE, so `%` and `_` in a folder stay literal. column is written into the SQL as given.
 */
export function folderCondition(column: string, folder: string, windows = false): { sql: string; params: string[] } {
  const prefix = folderPrefix(folder, windows);
  const collate = foldsCase(folder, windows) ? " COLLATE NOCASE" : "";
  return { sql: `substr(${column}, 1, length(?)) = ?${collate}`, params: [prefix, prefix] };
}

/** folderCondition's rule for a source already read. */
export function isUnderFolder(source: string, folder: string, windows = false): boolean {
  const prefix = folderPrefix(folder, windows);
  return foldsCase(folder, windows)
    ? asciiLower(source.slice(0, prefix.length)) === asciiLower(prefix)
    : source.startsWith(prefix);
}

/**
 * The first two components without the file name. A Windows root counts as one component: `C:\Users\me\a.md` is
 * `C:\Users`, `\\nas\share\papers\a.md` is `\\nas\share\papers`, `C:\a.md` is `C:`.
 */
export function sourceFolder(source: string, windows: boolean): string {
  const root = windows ? WINDOWS_ROOT.exec(source)?.[0] : undefined;
  if (root === undefined) return source.split("/").slice(0, -1).slice(0, 2).join("/");
  return [root, ...source.slice(root.length).split("\\").slice(1, -1).slice(0, 1)].join("\\");
}

/** library_search and the catalog title filter both use this form, so the two agree. */
export function normalizeTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toUpperCase()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export const TITLE_KEY_SQL = "agent_whisker_title_key";
