// The lines that join a document to its sessions and a session to its documents: a library_read answer ends with the
// sessions that named the document's file (namedIn), a session_read answer with the library documents among the files
// its entries name (namedPaths, libraryDocuments, documentsLine). Both are looked up last on the call's handle, read
// the session index and the state as they stand, and never fail the read they end; the paths looked up and the
// documents listed are bounded.
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { type DocumentAt, type DocumentSource, type Store, StoreError } from "@agent-whisker/core";
import { INVALID_ARGUMENTS } from "./arguments.ts";
import { MCP_MAX_TIER } from "./context.ts";
import { reasonOf } from "./other-store.ts";
import type { ShownItem } from "./session-entries.ts";
import { isoSecond, joinNotes } from "./text.ts";

/**
 * The named_in line of a library_read answer: `{ line }` with `{ sessions, last, session_search }`, how many sessions
 * core's countSessions finds naming the document's source here, the latest such entry's time, and the session_search
 * arguments that list them; `{ note }` when the session index could not be read; null when there is nothing to say (no
 * path here to ask for, no usable session index, no session, or a source no query can hold). A project's document is
 * counted in the project's sessions only (projectCwd cwd: its paths here and their git worktrees), and its call carries
 * project: true. Reads the session index as it stands, as session_search does. Never throws.
 */
export function namedIn(
  store: Store,
  source: DocumentSource | undefined,
  cwd: string,
): { line: Record<string, unknown> } | { note: string } | null {
  const asked = sourceQuery(source);
  if (asked === null) return null;
  try {
    const counted = store.countSessions({ queries: [asked.path], ...(asked.project ? { projectCwd: cwd } : {}) });
    if (counted.syncedMs === null || counted.sessions === 0 || counted.lastMs === null) return null;
    return {
      line: {
        sessions: counted.sessions,
        last: isoSecond(counted.lastMs),
        session_search: {
          queries: [asked.path],
          role: "all",
          subagents: true,
          group: "session",
          ...(asked.project ? { project: true } : {}),
        },
      },
    };
  } catch (error) {
    // A source over a query's 1024 bytes is one session_search could not take either.
    if (error instanceof StoreError && error.code === INVALID_ARGUMENTS) return null;
    return { note: `Sessions were not checked for this file (${reasonOf(error)}).` };
  }
}

/**
 * The path a document's sessions are counted by: its source, when that is the path of one of its current locations
 * here (a project location, or this device's under the home directory without `~/` or outside it as it stands), with
 * project true for a project location: a project's document is read from inside the project, and another repository
 * holds the same relative paths; null for a source that is a title or another device's path, and for a bare file name
 * in the home directory, which no scope narrows. Pure.
 */
function sourceQuery(source: DocumentSource | undefined): { path: string; project: boolean } | null {
  if (source === undefined || source.ingestedMs === null || source.source === "") return null;
  const label = source.source;
  const here = source.locations.find((location) =>
    location.device === ""
      ? location.path === label
      : location.device === source.device && (location.path === label || location.path === `~/${label}`),
  );
  if (here === undefined) return null;
  if (here.device !== "" && !label.includes("/")) return null;
  return { path: label, project: here.device === "" };
}

/** Distinct file paths of a session_read answer looked up in the library, in the order they appear. */
const NAMED_PATHS = 64;

/**
 * Spans of an entry's text that may hold a path: a JSON string (group 1), a '…' or `…` span on one line (2, 3), or a
 * run without whitespace, quotes, brackets, `,`, `;`, `|` and `=` (4). Keep URLs whole, including `=`, so their
 * query parameter values cannot be mistaken for files.
 */
const NAMED_SPANS =
  /"((?:[^"\\\n]|\\.){1,4096})"|'([^'\n]{1,1024})'|`([^`\n]{1,1024})`|((?:[a-z][a-z\d+.-]*:\/\/|\/\/)[^\s"'`()<>[\]{},;|]+|[^\s"'`()<>[\]{},;|=]+)/giu;

/** A last part with an extension, which a path named as a file has. */
const NAMED_EXTENSION = /\.([\p{L}\p{N}]{1,8})$/u;
const BARE_EXTENSIONS = new Set(
  (
    "md markdown mdx txt pdf docx doc rtf odt html htm xml json jsonl yaml yml toml ini cfg conf csv tsv rst " +
    "tex bib org adoc epub sql sh bash zsh ps1 py ts tsx js jsx mjs cjs rs go java kt swift c cc cpp h hpp " +
    "cs rb php lua r css scss less vue svelte astro proto graphql"
  ).split(" "),
);
const MEMBER_CHAIN = /^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:\.[\p{ID_Start}_$][\p{ID_Continue}$]*){2,}$/u;
const VERSION_OR_MEASURE = /^v?\d*(?:\.\d+)+(?:[a-z]+|[-+.][a-z\d.-]+)?$/iu;

/**
 * The file paths text names, in order, as absolute paths here: a span of NAMED_SPANS whose last part has an
 * extension (a known document or source extension for bare names), excluding URLs, numbers and bare member chains;
 * trailing punctuation and a `:line` or `:line:column` are dropped;
 * `~/…` under homeDir, an absolute path normalised, a relative one against cwd when cwd is absolute. A JSON string is
 * taken whole when it holds no whitespace or is absolute or `~/…`, and when it holds whitespace it is read again as
 * text, once: a command's arguments sit inside one. Paths over 4096 characters are dropped. Pure.
 */
export function namedPaths(text: string, cwd: string, homeDir: string): string[] {
  const found: string[] = [];
  const take = (raw: string) => {
    let end = raw.length;
    while (end > 0 && ".,:;!?".includes(raw[end - 1] ?? "")) end--;
    if (end === 0 || end > 4160) return;
    const span = raw
      .slice(0, end)
      .replace(/:\d+(?::\d+)?$/u, "")
      .replaceAll("\\", "/");
    if (/[\0?#]/u.test(span) || raw.startsWith("//") || span.includes("://") || /^www\.[^/]+\//iu.test(span)) return;
    if (/^[a-z][a-z\d+.-]*:/iu.test(span) && !(/^[a-z]:\//iu.test(span) && isAbsolute(span))) return;
    const filename = span.slice(span.lastIndexOf("/") + 1);
    const extension = NAMED_EXTENSION.exec(filename)?.[1]?.toLowerCase();
    if (extension === undefined) return;
    if (
      filename === span &&
      (filename.startsWith(".") || !BARE_EXTENSIONS.has(extension) || MEMBER_CHAIN.test(filename))
    )
      return;
    if (!BARE_EXTENSIONS.has(extension) && VERSION_OR_MEASURE.test(filename)) return;
    const path = span.startsWith("~/")
      ? join(homeDir, span.slice(2))
      : isAbsolute(span)
        ? normalize(span)
        : isAbsolute(cwd)
          ? join(cwd, span)
          : null;
    if (path !== null && path.length <= 4096) found.push(path);
  };
  const scan = (within: string, again: boolean) => {
    for (const match of within.matchAll(NAMED_SPANS)) {
      if (match[1] === undefined) {
        take(match[2] ?? match[3] ?? match[4] ?? "");
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(`"${match[1]}"`);
      } catch {
        continue;
      }
      if (typeof value !== "string") continue;
      const spaced = /\s/u.test(value);
      if (!spaced || value.startsWith("/") || value.startsWith("~/")) take(value);
      if (spaced && again) scan(value, false);
    }
  };
  scan(text, true);
  return found;
}

/**
 * What the library holds of the files a session_read answer's items name: the documents found at each path looked up
 * (none for a path that names none; a path absent was not looked up), or the sentence saying the library was not read.
 */
export type LibraryDocuments = { found: ReadonlyMap<string, readonly DocumentAt[]> } | { note: string };

/**
 * LibraryDocuments of the files a session_read answer's items name: the documents core's documentsAt finds at each of
 * the first NAMED_PATHS distinct paths (paths, by item), in the view library_read reads from cwd (the registered project
 * there and the user scope); `{ note }` when the library could not be read. When the session's own directory belongs
 * to that project through a checkout here (a worktree, resolved as resolveProject resolves it), a path under that
 * checkout that names nothing is looked up again as the project-relative path. A session directory that cannot be
 * resolved (gone, or unreadable) gives no checkout. Reads state only after the read it shapes; never throws.
 */
export function libraryDocuments(
  store: Store,
  paths: readonly (readonly string[])[],
  sessionCwd: string,
  cwd: string,
  homeDir: string,
): LibraryDocuments {
  const asked = [...new Set(paths.flat())].slice(0, NAMED_PATHS);
  const found = new Map<string, readonly DocumentAt[]>();
  if (asked.length === 0) return { found };
  try {
    const project = store.resolveProject({ cwd, maxTier: MCP_MAX_TIER });
    const scopes = project === null ? ["user"] : [project.scope, "user"];
    let checkout: string | null = null;
    if (project !== null && isAbsolute(sessionCwd)) {
      try {
        const own = store.resolveProject({ cwd: sessionCwd, maxTier: MCP_MAX_TIER });
        if (own?.projectId === project.projectId) checkout = own.root;
      } catch (error) {
        if (error instanceof StoreError) throw error;
      }
    }
    for (const path of asked) {
      let documents = store.documentsAt({ scopes, maxTier: MCP_MAX_TIER, path, homeDir });
      const inside = checkout === null ? "" : relative(checkout, path);
      if (
        documents.length === 0 &&
        project !== null &&
        inside !== "" &&
        !inside.startsWith("..") &&
        !isAbsolute(inside)
      )
        documents = store.documentsAt({
          scopes: [project.scope],
          maxTier: MCP_MAX_TIER,
          path: inside.split(sep).join("/"),
          homeDir,
        });
      found.set(path, documents);
    }
    return { found };
  } catch (error) {
    return { note: `The library was not checked for the files these entries name (${reasonOf(error)}).` };
  }
}

/**
 * Library documents a session_read answer lists: as many as library_search lists by default with group: "document".
 * The paths looked up are bounded (NAMED_PATHS), but not the documents at each: documentsAt gives every document whose
 * current location is that path.
 */
export const NAMED_DOCUMENTS = 20;

/**
 * The library_read line of a session_read answer holding items: `line`, one `{ doc, source, at }` per document found at
 * a path the items name (pathsOf), the first listed (NAMED_DOCUMENTS, or fewer to keep max_bytes) in the order of their
 * first mention, at listing the entries that named it (a tool output without at counts for its call's), and no line
 * when listed is 0; `note`, the sentence saying how many of the items' distinct paths were looked up when not all were
 * and the one saying how many documents they name when more than are listed, or the one saying the library was not
 * checked when the items name any file. Pure.
 */
export function documentsLine(
  items: readonly ShownItem[],
  pathsOf: ReadonlyMap<ShownItem, readonly string[]>,
  documents: LibraryDocuments,
  listed: number,
): { line?: Record<string, unknown>[]; note?: string } {
  const named = new Set(items.flatMap((item) => pathsOf.get(item) ?? []));
  if (named.size === 0) return {};
  if ("note" in documents) return { note: documents.note };
  const entries = new Map<string, { doc: string; source: string; at: number[] }>();
  let entry: number | undefined;
  for (const item of items) {
    entry = item.at ?? entry;
    if (entry === undefined) continue;
    for (const path of pathsOf.get(item) ?? [])
      for (const document of documents.found.get(path) ?? []) {
        const key = `${document.scope}\u0000${document.docId}`;
        const known = entries.get(key) ?? { doc: document.docId, source: document.source, at: [] };
        if (!known.at.includes(entry)) known.at.push(entry);
        entries.set(key, known);
      }
  }
  const looked = [...named].filter((path) => documents.found.has(path)).length;
  const note = joinNotes(
    looked === named.size
      ? null
      : `Only ${looked} of the ${named.size} files these entries name were looked up in the library.`,
    entries.size <= listed
      ? null
      : `Only ${listed} of the ${entries.size} library documents these entries name are listed.`,
  );
  return {
    ...(entries.size === 0 || listed === 0 ? {} : { line: [...entries.values()].slice(0, listed) }),
    ...(note === undefined ? {} : { note }),
  };
}
