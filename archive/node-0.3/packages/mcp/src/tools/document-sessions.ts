// The lines that join a document to its sessions and a session to its documents never fail the read they end.
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { type DocumentAt, type DocumentSource, type Store, StoreError } from "@agent-whisker/core";
import { INVALID_ARGUMENTS } from "./arguments.ts";
import { MCP_MAX_TIER } from "./context.ts";
import { reasonOf } from "./other-store.ts";
import type { ShownItem } from "./session-entries.ts";
import { isoSecond, joinNotes } from "./text.ts";

/** A project's document is counted in the project's sessions only: another repository holds the same relative paths. */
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
 * null for a source that is a title or another device's path, and for a bare file name in the home directory, which no
 * scope narrows.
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

const NAMED_PATHS = 64;

/** URLs are kept whole, `=` included, so that their query parameter values cannot be mistaken for files. */
const NAMED_SPANS =
  /"((?:[^"\\\n]|\\.){1,4096})"|'([^'\n]{1,1024})'|`([^`\n]{1,1024})`|((?:[a-z][a-z\d+.-]*:\/\/|\/\/)[^\s"'`()<>[\]{},;|]+|[^\s"'`()<>[\]{},;|=]+)/giu;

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

/** A JSON string holding whitespace is also read again as text, once: a command's arguments sit inside one. */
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

/** A path absent from found was not looked up. */
export type LibraryDocuments = { found: ReadonlyMap<string, readonly DocumentAt[]> } | { note: string };

/**
 * When the session's own directory belongs to the project through a checkout here (a worktree), a path under that
 * checkout that names nothing is looked up again as the project-relative path.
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

/** As many as library_search lists by default with group: "document". */
export const NAMED_DOCUMENTS = 20;

/** A tool output without at counts for its call's entry. */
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
