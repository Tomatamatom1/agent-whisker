// Locates and reads the session files of the agent programs in SESSION_SOURCES, one row per agent: everything that
// differs between agents is a field of its row. Every scan of a source file goes through the row's reader;
// sessions.ts opens no source file itself. Reads bounded chunks because tool results can make files hundreds of
// megabytes, and never unpacks a compressed file to disk.
// Of tool results only failed ones and the row's web lookups become entries. Known token shapes are redacted in every
// text retained. Reasoning, system and developer messages, and images are omitted.

import { createHash, type Hash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  type Dirent,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  type Stats,
  statSync,
} from "node:fs";
import { isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { ANTIGRAVITY_READER } from "./antigravity.ts";
import { isErrno, mtimeUs } from "./db.ts";
import { DSH_FILES } from "./dsh.ts";
import { InternalError } from "./errors.ts";
import { clipBytes, lastBytes } from "./extract.ts";
import type {
  FramedFiles,
  FramedReader,
  LineItem,
  LineReader,
  LineVerdict,
  RecordFacts,
  RecordReader,
  SessionLinks,
  SessionReader,
  SourceTitle,
  SourceVersion,
} from "./session-reader.ts";
import { isPlainObject as isRecord } from "./validation.ts";
import { openZstd, ZstdError, type ZstdStream } from "./zstd-stream.ts";

export type SessionSource = {
  /** Stored in files.harness and sessions.harness and prefixed to every session id, so it is never renamed. */
  readonly id: string;
  /** Shown to models in the MCP instructions. */
  readonly name: string;
  /**
   * Raise it whenever the row's parsing, rendering, limits or ids change, and give each new kind of entry it as
   * ParsedEntry.since. Sync collects a retained file of a lower revision again where its source exists (never by a
   * parse with fewer entries of the kinds that revision knew) and leaves one of a higher revision, which a newer
   * agent-whisker wrote, alone.
   */
  readonly rev: number;
  /**
   * `<home directory>/<home…>`, or the directory its variable names, read by the program's own rules. The session
   * directory is `<that directory>/<leaf>`; a second variable, directory, names the session directory itself when set.
   */
  readonly root: SessionRoot;
  readonly reader: SessionReader;
  /** A file deeper than this below the root is a subagent from its path alone. null: the path never says. */
  readonly mainDepth: number | null;
  /**
   * How sync fills in the parent of a retained subagent an older writer left without one. `source` reads the first MiB
   * of the live source and remembers a miss against its identity, so an unchanged file is read once.
   */
  readonly backfill: "path" | "source" | "none";
  /** What session_read accepts as a subagent's name besides its session id ("" in agentId for the bare id). */
  readonly childAlias: { readonly nativeId: boolean; readonly agentId: readonly string[] };
  /** Retained and counted, but hidden from search and read (after HIDDEN_LEAD, case-sensitive). */
  readonly hiddenUserPrefixes: readonly string[];
  /**
   * Tells a user entry the program, not a person, wrote by its text when the parse does not give its origin. SQL tests
   * starts before calling of (shownOriginSql in sessions.ts). Read when an entry is shown, never stored, so retained
   * copies of every revision are told apart alike.
   */
  readonly userOrigins: {
    readonly starts: readonly string[];
    readonly of: (text: string) => EntryOrigin | null;
  } | null;
  /** since is the row revision that began keeping them, the since of every such entry. */
  readonly keptResults: { readonly since: number; readonly webLookups: readonly string[] };
};

type SessionRoot = { readonly home: readonly string[]; readonly leaf: string } & (
  | { readonly variable: null }
  | { readonly variable: string; readonly directory?: string; readonly reading: HomeReading }
);

/**
 * How a program reads its directory variable, as its own source does. null when the program takes the value as
 * unset; a relative result when the program resolves it against its own working directory.
 */
type HomeReading = (value: string, homeDir: string, path: PathRules, windows: boolean) => string | null;

type PathRules = typeof posix;

/** The order fixes the session keys and entry ids a sync writes, so a new row goes last. */
export const SESSION_SOURCES = [
  {
    id: "claude",
    name: "Claude Code",
    // rev 4 keeps what Claude Code delivers to a running session: a queued prompt, a task notification, another
    // agent's message (CLAUDE_DELIVERIES).
    rev: 4,
    root: { variable: "CLAUDE_CONFIG_DIR", reading: claudeReading, home: [".claude"], leaf: "projects" },
    reader: { kind: "lines", fileNamePrefix: "", line: claudeLine, links: claudeLinks },
    mainDepth: 2,
    backfill: "path",
    childAlias: { nativeId: false, agentId: ["", "agent-"] },
    // Local command markers Claude Code writes as user messages.
    hiddenUserPrefixes: [
      "<command-name>",
      "<command-message>",
      "<local-command-stdout>",
      "<local-command-stderr>",
      "<local-command-caveat>",
    ],
    userOrigins: {
      starts: ["<task-notification>", "Another Claude session sent a message:", "[Request interrupted by user"],
      of: claudeOrigin,
    },
    keptResults: { since: 2, webLookups: ["WebFetch", "WebSearch"] },
  },
  {
    id: "codex",
    name: "Codex",
    // rev 4 reads the rollouts Codex compressed to .jsonl.zst, and knows magpie_reasoning and tool_search_call items.
    rev: 4,
    root: { variable: "CODEX_HOME", reading: codexReading, home: [".codex"], leaf: "sessions" },
    reader: {
      kind: "lines",
      fileNamePrefix: "rollout-",
      compression: "zstd",
      line: codexLine,
      links: codexLinks,
    },
    mainDepth: null,
    backfill: "source",
    childAlias: { nativeId: true, agentId: [] },
    // The context Codex adds as a user message when its daemon recovers a thread, which no person typed.
    hiddenUserPrefixes: ["<codex_internal_context"],
    userOrigins: { starts: ["<subagent_notification>", "<turn_aborted>"], of: codexOrigin },
    // Codex's web search (web_search_call) keeps no output in the rollout file: it is a tool entry of its own.
    keptResults: { since: 2, webLookups: [] },
  },
  {
    id: "pi",
    name: "pi",
    rev: 3,
    root: {
      variable: "PI_CODING_AGENT_DIR",
      directory: "PI_CODING_AGENT_SESSION_DIR",
      reading: piReading,
      home: [".pi", "agent"],
      leaf: "sessions",
    },
    reader: { kind: "lines", fileNamePrefix: "", line: piLine, links: () => ({}) },
    mainDepth: null,
    backfill: "none",
    childAlias: { nativeId: false, agentId: [] },
    hiddenUserPrefixes: [],
    userOrigins: null,
    // pi's built-in tools (read, bash, edit, write, grep, find, ls) look nothing up on the web.
    keptResults: { since: 2, webLookups: [] },
  },
  {
    id: "antigravity",
    name: "Antigravity",
    // rev 4 reads a user step's attached images (19.9) as marks. rev 5 keeps the injected task notifications and agent
    // messages (type 101), marks a run_command that exits non-zero as failed, and renders a call's file or command
    // first, before the cut that keeps its first 2 KB.
    rev: 5,
    // No variable is known to move the client's directory; each install below it keeps its own conversations.
    root: { variable: null, home: [".gemini"], leaf: "" },
    reader: ANTIGRAVITY_READER,
    mainDepth: null,
    // Its facts, parent included, are read again at every sync, so nothing is left to fill in later.
    backfill: "none",
    childAlias: { nativeId: true, agentId: [] },
    hiddenUserPrefixes: [],
    userOrigins: null,
    // Its web lookups: search_web, as step type 33 and in the general tool step (132). Kept results came with rev 1.
    keptResults: { since: 1, webLookups: ["search_web"] },
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    // rev 3 writes the origin of an agent's message, a teammate's and a child's settled notice (dshLine).
    rev: 3,
    root: { variable: "DSH_HOME", reading: dshReading, home: [".dsh"], leaf: "sessions" },
    reader: { kind: "framed", files: DSH_FILES, line: dshLine, links: dshLinks },
    mainDepth: null,
    // The parent is in the header line, which a full parse reads first and a resume keeps; nothing is left to fill in.
    backfill: "none",
    childAlias: { nativeId: true, agentId: [] },
    // Injected context is told apart by its source kind (dshLine), so no text prefix is needed.
    hiddenUserPrefixes: [],
    // The parse gives the origin of every user entry no person typed by its source kind (dshLine) from rev 3. A copy
    // kept at rev 2 whose source is gone has none stored, so a child's settled notice is told by its fixed wording
    // (dshOrigin); an agent's or a teammate's message has no fixed wording and stays untold there.
    userOrigins: { starts: ["Background subagent "], of: dshOrigin },
    // dsh's web tools; failures carry isError. Kept results came with rev 1.
    keptResults: { since: 1, webLookups: ["web_search", "web_fetch"] },
  },
] as const satisfies readonly SessionSource[];

export type Harness = (typeof SESSION_SOURCES)[number]["id"];

export const HARNESSES: readonly Harness[] = Object.freeze(SESSION_SOURCES.map((source) => source.id));

export const HARNESS_NAMES: Readonly<Record<Harness, string>> = Object.freeze(
  Object.fromEntries(SESSION_SOURCES.map((source) => [source.id, source.name])) as Record<Harness, string>,
);

export const AGENTS_ENV = "AGENT_WHISKER_AGENTS";

/** text is the value as install writes it ("claude,pi", "all"), null when none was given. */
export type AgentsSetting =
  | {
      readonly ok: true;
      readonly on: readonly Harness[];
      readonly off: readonly Harness[];
      readonly text: string | null;
    }
  | { readonly ok: false; readonly why: string };

const SOURCE_LIST = `${HARNESSES.slice(0, -1).join(", ")} or ${HARNESSES.at(-1)}`;

/**
 * `all` beside ids, or a name that is no id, is wrong rather than guessed: either guess (nothing, or everything) could
 * collect what the person did not want.
 */
export function agentsSetting(value: string | undefined): AgentsSetting {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
  if (names.length === 0) return { ok: true, on: HARNESSES, off: [], text: null };
  if (names.includes("all")) {
    if (names.every((name) => name === "all")) return { ok: true, on: HARNESSES, off: [], text: "all" };
    return {
      ok: false,
      why: `${AGENTS_ENV} mixes all with program ids ('${value?.trim()}'): give all alone, or the ids of the programs to work with (${SOURCE_LIST})`,
    };
  }
  const unknown = names.filter((name) => !HARNESSES.some((id) => id === name));
  if (unknown.length > 0) {
    const listed = unknown.map((name) => `'${name}'`).join(", ");
    const which = unknown.length === 1 ? "which is no agent program" : "which are no agent programs";
    return { ok: false, why: `${AGENTS_ENV} names ${listed}, ${which} (${SOURCE_LIST})` };
  }
  const on = HARNESSES.filter((id) => names.includes(id));
  return { ok: true, on, off: HARNESSES.filter((id) => !on.includes(id)), text: on.join(",") };
}

/** What a store handle opened without an agents option works with. */
export const ALL_AGENTS: AgentsSetting = agentsSetting(undefined);

const BY_ID: ReadonlyMap<string, SessionSource> = new Map(SESSION_SOURCES.map((source) => [source.id, source]));

export function sessionSource(harness: Harness): SessionSource {
  const source = BY_ID.get(harness);
  if (source === undefined) throw new InternalError(`no session source ${JSON.stringify(harness)}`);
  return source;
}

/** shownEntry in sessions.ts skips the same characters in SQL. */
export const HIDDEN_LEAD: readonly string[] = ["\t", "\n", "\r", " "];

/** The JavaScript form of the SQL test in shownEntry (sessions.ts). */
export function hidesUserText(harness: Harness, text: string): boolean {
  const start = leadEnd(text);
  return sessionSource(harness).hiddenUserPrefixes.some((prefix) => text.startsWith(prefix, start));
}

function leadEnd(text: string): number {
  let start = 0;
  while (start < text.length && HIDDEN_LEAD.includes(text.charAt(start))) start++;
  return start;
}

function leadTrimmed(text: string): string {
  let end = text.length;
  while (end > 0 && HIDDEN_LEAD.includes(text.charAt(end - 1))) end--;
  return text.slice(Math.min(leadEnd(text), end), end);
}

/** The JavaScript form of shownOriginSql in sessions.ts, which calls it on the texts it tests. */
export function userOriginOf(harness: string, text: string): EntryOrigin | null {
  const rules = BY_ID.get(harness)?.userOrigins ?? null;
  if (rules === null) return null;
  const start = leadEnd(text);
  return rules.starts.some((prefix) => text.startsWith(prefix, start)) ? rules.of(text) : null;
}

/** Each is the whole entry. */
const CLAUDE_INTERRUPTS: ReadonlySet<string> = new Set([
  "[Request interrupted by user]",
  "[Request interrupted by user for tool use]",
]);

/** An interrupt marker counts only as the whole entry, so words quoting one stay the person's. */
function claudeOrigin(text: string): EntryOrigin | null {
  if (taskNotificationOf("claude", "user", text) !== null) return "task-notification";
  if (/^Another Claude session sent a message:\r?\n<agent-message[\s>]/u.test(text.slice(leadEnd(text))))
    return "agent-message";
  return CLAUDE_INTERRUPTS.has(leadTrimmed(text)) ? "interrupt" : null;
}

function codexOrigin(text: string): EntryOrigin | null {
  const head = text.slice(leadEnd(text));
  if (/^<subagent_notification>(?:\r?\n|\{)/u.test(head)) return "task-notification";
  return /^<turn_aborted>(?:\r?\n|$)/u.test(head) || leadTrimmed(text) === "<turn_aborted>" ? "interrupt" : null;
}

/**
 * For a copy kept without the origin its parse writes (rev 2 and a gone source). An agent's or a teammate's message
 * has no fixed wording, so only a child's settled notice is told.
 */
function dshOrigin(text: string): EntryOrigin | null {
  return /^Background subagent \S+ (?:finished|failed|stopped|cancelled|canceled)\b/u.test(text.slice(leadEnd(text)))
    ? "task-notification"
    : null;
}

export type TaskNotification = {
  /** For a subagent its agent id, which its own session's links record; for a background command an id naming no session. */
  taskId: string | null;
  summary: string | null;
  status: string | null;
  error: string | null;
  /** One the 32 KB retention cut left unclosed runs to the end. */
  result: string | null;
};

/**
 * An element runs to its own closing tag at the end of its line, so its text may hold markup: a summary repeats the
 * description a model wrote for its task, which may name a tag.
 */
const NOTIFICATION_HEAD =
  /^<task-notification>\n(?:<(task-id|tool-use-id|task-type|output-file|status|summary)>[^\n]*<\/\1>(?:\n|$))+/u;

/**
 * The user entry Claude Code writes when a subagent or a background command ends. A notification quoted after other
 * words or inside a code fence is none. The closing tag is not required, since the retention cut can remove it.
 * result runs to its last closing tag, and error must come before it: the result is the agent's own text and may
 * quote such tags.
 */
export function taskNotificationOf(harness: string, role: string, text: string): TaskNotification | null {
  if (harness !== "claude" || role !== "user") return null;
  const start = leadEnd(text);
  if (!text.startsWith("<task-notification>", start)) return null;
  const head = NOTIFICATION_HEAD.exec(text.slice(start))?.[0];
  if (head === undefined) return null;
  const lines = head.split("\n");
  const inHead = (name: string) =>
    lines
      .find((line) => line.startsWith(`<${name}>`))
      ?.slice(name.length + 2, -(name.length + 3))
      .trim() || null;
  const summary = inHead("summary");
  const status = inHead("status");
  if (summary === null && status === null) return null;
  // A leading newline lets every element after the head be found as one that starts a line.
  const body = `\n${text.slice(start + head.length)}`;
  const opened = body.indexOf("\n<result>");
  const before = opened < 0 ? body : body.slice(0, opened);
  const element = (within: string, name: string, close: number): string | null => {
    const open = within.indexOf(`\n<${name}>`);
    if (open < 0) return null;
    const from = open + name.length + 3;
    return within.slice(from, close < from ? within.length : close).trim() || null;
  };
  return {
    taskId: inHead("task-id"),
    summary,
    status,
    error: element(before, "error", before.indexOf("</error>")),
    result: element(body, "result", body.lastIndexOf("</result>")),
  };
}

export type SessionRoots = Readonly<Record<Harness, string>>;

/** Longer lines count as huge without being buffered. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;

const MESSAGE_INDEX_BYTES = 32 * 1024;

/**
 * Retain an agent program's own summary up to 64 KB: the latest state of the work stands at its end, and real summaries
 * run past the 32 KB of other dialogue.
 */
const SUMMARY_INDEX_BYTES = 64 * 1024;

/**
 * A kept failed result is its first 1.5 KB and its last 0.5 KB, joined by a line `…` when the output is longer: the
 * command and the first error open it, the final error and exit status close it.
 */
const FAILURE_HEAD_BYTES = 1536;
const FAILURE_TAIL_BYTES = 512;

/** A kept web-lookup result is its first 4 KB, where a search lists its sources and a fetch begins its page. */
const WEB_RESULT_BYTES = 4 * 1024;

/** A read that opens the source for tool results renders the call again from its line, whole. */
export const TOOL_CALL_BYTES = 2 * 1024;

export const TITLE_BYTES = 200;

/** So a misconfigured root cannot make sync unbounded. */
const MAX_DIR_ENTRIES = 200_000;
const MAX_DEPTH = 6;

const CHUNK_BYTES = 1024 * 1024;

/** A program that compresses a finished session file renames `<name>.jsonl` to `<name>.jsonl.zst`. */
const ZSTD_EXTENSION = ".zst";
const COMPRESSED_SUFFIX = `.jsonl${ZSTD_EXTENSION}`;

function compressedPath(path: string): boolean {
  return path.endsWith(COMPRESSED_SUFFIX);
}

/** A compressed file's size is its version and bounds nothing of the decompressed lines. */
function linePositionsEnd(path: string, size: number): number {
  return compressedPath(path) ? Number.POSITIVE_INFINITY : size;
}

type HarnessHome = { readonly path: string; readonly known: boolean };

/**
 * known is false when the program would resolve the value against its own working directory, which no other process
 * can know; nothing is to be written there. A known value is not normalised: a `..` stays for the file system to
 * resolve after a symbolic link, and on Windows a value rooted without a drive stays without one, as the installer
 * always passed them on.
 */
export function harnessHome(
  harness: Harness,
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: string = process.platform,
): HarnessHome {
  const { root } = sessionSource(harness);
  const unset = { path: pathOf(platform).join(homeDir, ...root.home), known: true };
  if (root.variable === null) return unset;
  return readHome(root.reading, env[root.variable], homeDir, platform) ?? unset;
}

/**
 * Collection reads a directory whether or not harnessHome knows it. Unlike harnessHome, each directory is resolved
 * against homeDir (a `..` taken lexically, a value rooted without a drive put on homeDir's drive), as collection has
 * always read these values.
 */
export function sessionRoots(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: string = process.platform,
): SessionRoots {
  const path = pathOf(platform);
  const under = (source: (typeof SESSION_SOURCES)[number]): string => {
    const root: SessionRoot = source.root;
    const direct =
      root.variable === null || root.directory === undefined
        ? null
        : readHome(root.reading, env[root.directory], homeDir, platform);
    if (direct !== null) return path.resolve(homeDir, direct.path);
    return path.join(path.resolve(homeDir, harnessHome(source.id, env, homeDir, platform).path), root.leaf);
  };
  return Object.fromEntries(SESSION_SOURCES.map((source) => [source.id, under(source)])) as SessionRoots;
}

function pathOf(platform: string): PathRules {
  return platform === "win32" ? win32 : posix;
}

/** An unknown (relative) value is read as collection has always read it: `~/` expanded, resolved against homeDir. */
function readHome(
  reading: HomeReading,
  value: string | undefined,
  homeDir: string,
  platform: string,
): HarnessHome | null {
  if (value === undefined || value === "") return null;
  const path = pathOf(platform);
  const read = reading(value, homeDir, path, platform === "win32");
  if (read === null) return null;
  if (path.isAbsolute(read)) return { path: read, known: true };
  return { path: path.resolve(homeDir, underTilde(value, homeDir, path, "/") ?? value), known: false };
}

function underTilde(value: string, homeDir: string, path: PathRules, separators: string): string | null {
  if (value === "~") return homeDir;
  if (value.length < 2 || value.charAt(0) !== "~" || !separators.includes(value.charAt(1))) return null;
  return path.join(homeDir, value.slice(2));
}

/** As agent-whisker has always read it: Claude Code's own rules beyond taking the value were not read. */
function claudeReading(value: string, homeDir: string, path: PathRules): string {
  return underTilde(value, homeDir, path, "/") ?? value;
}

/**
 * codex-rs/utils/home-dir expands nothing, so `~/x` is a relative value Codex resolves against its working directory.
 * Codex requires the directory to exist; that is not checked.
 */
function codexReading(value: string): string {
  return value;
}

/** Git Bash's, WSL's and Cygwin's spellings of a Windows drive, `/c/…`, `/mnt/c/…`, `/cygdrive/c/…`, as pi reads them. */
const DRIVE_FORM = /^\/(?:mnt\/|cygdrive\/)?([A-Za-z])(?:\/(.*))?$/u;

/**
 * As pi's config.js and utils/paths.js read it. On Windows a drive form is `C:\…` unless the value holds a backslash.
 * A URL pi could not turn into a path either is kept, which makes it relative.
 */
function piReading(value: string, homeDir: string, path: PathRules, windows: boolean): string {
  if (value.startsWith("file://")) {
    try {
      return fileURLToPath(value, { windows });
    } catch {
      return value;
    }
  }
  const tilde = underTilde(value, homeDir, path, windows ? "/\\" : "/");
  if (tilde !== null) return tilde;
  const drive = windows && !value.includes("\\") ? DRIVE_FORM.exec(value) : null;
  return drive === null ? value : `${drive[1]?.toUpperCase()}:\\${(drive[2] ?? "").replaceAll("/", "\\")}`;
}

/** As dsh-home-paths reads it: `~\` expands on every system. */
function dshReading(value: string, homeDir: string, path: PathRules): string | null {
  if (value.trim() === "") return null;
  return underTilde(value, homeDir, path, "/\\") ?? value;
}

/** rel is slash-separated, relative to the root. */
export type SessionFile = SourceVersion & { path: string; rel: string };

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    // An inaccessible root is treated as absent so sync can skip this harness.
    return false;
  }
}

/**
 * A .jsonl.zst file's rel is that of the .jsonl file it replaced, so the session keeps its id. Does not follow
 * symlinks. Entries that disappear during listing are ignored.
 */
export function listSessionFiles(harness: Harness, root: string): SessionFile[] {
  const reader = sessionSource(harness).reader;
  if (reader.kind === "records") return listRecordFiles(reader, root);
  if (reader.kind === "framed") return listFramedFiles(reader.files, root);
  const prefix = reader.fileNamePrefix;
  const files: SessionFile[] = [];
  const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && visited < MAX_DIR_ENTRIES) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) continue;
      throw error;
    }
    const names = new Set(entries.map((entry) => entry.name));
    for (const entry of entries) {
      if (++visited > MAX_DIR_ENTRIES) break;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth + 1 < MAX_DEPTH) stack.push({ dir: path, depth: depth + 1 });
        continue;
      }
      const packed = reader.compression === "zstd" && entry.name.endsWith(COMPRESSED_SUFFIX);
      if (!entry.isFile() || !(packed || entry.name.endsWith(".jsonl")) || !entry.name.startsWith(prefix)) continue;
      // A name is one session: its plain file when both exist, which is the one the program is still writing, or whose
      // compression is not finished.
      if (packed && names.has(entry.name.slice(0, -ZSTD_EXTENSION.length))) continue;
      try {
        const stats = statSync(path);
        const rel = relative(root, path).split(sep).join("/");
        files.push({
          path,
          rel: packed ? rel.slice(0, -ZSTD_EXTENSION.length) : rel,
          size: stats.size,
          mtimeUs: mtimeUs(stats.mtimeMs),
        });
      } catch (error) {
        if (isErrno(error, "ENOENT")) continue;
        throw error;
      }
    }
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function listFramedFiles(files: FramedFiles, root: string): SessionFile[] {
  const found: SessionFile[] = [];
  for (const { path, rel } of files.list(root, MAX_DIR_ENTRIES)) {
    const version = files.stamp(path);
    if (version !== null) found.push({ path, rel, ...version });
  }
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function listRecordFiles(reader: RecordReader, root: string): SessionFile[] {
  const files: SessionFile[] = [];
  let visited = 0;
  for (const dir of reader.files.dirs) {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(root, dir), { withFileTypes: true });
    } catch (error) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) continue;
      throw error;
    }
    for (const entry of entries) {
      if (++visited > MAX_DIR_ENTRIES) break;
      if (!entry.isFile() || !entry.name.endsWith(reader.files.suffix)) continue;
      const path = join(root, dir, entry.name);
      const version = reader.stamp(path);
      if (version !== null) files.push({ path, rel: `${dir}/${entry.name}`, ...version });
    }
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** For doctor's sessions row: dsh's session directories in another format, plain lines, a SQLite store. */
export function unreadSessions(harness: Harness, root: string): string[] {
  const reader = sessionSource(harness).reader;
  return reader.kind === "framed" ? reader.files.unread(root, MAX_DIR_ENTRIES) : [];
}

export function sourceVersion(harness: Harness, path: string): SourceVersion | null {
  const reader = sessionSource(harness).reader;
  if (reader.kind === "framed") return reader.files.stamp(path);
  return reader.kind === "records" ? reader.stamp(path) : statVersion(path);
}

/** Under every reader a session is one regular file, so presence needs no row. */
export function sourcePresent(path: string): boolean {
  return statVersion(path) !== null;
}

function statVersion(path: string): SourceVersion | null {
  try {
    const info = statSync(path);
    return info.isFile() ? { size: info.size, mtimeUs: mtimeUs(info.mtimeMs) } : null;
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

/** From the path, not the native id: Claude subagents and parents, or duplicate source files, can share a native id. */
export function sessionIdOf(harness: Harness, rel: string): string {
  return `${harness}-${createHash("sha256").update(rel, "utf8").digest("hex").slice(0, 16)}`;
}

/** 0 at the end of the file. A compressed source is read forward. */
type ByteSource = (buffer: Buffer, position: number, length: number) => number;

const fileBytes =
  (fd: number): ByteSource =>
  (buffer, position, length) =>
    readSync(fd, buffer, 0, length, position);

/** A read behind the stream's position starts it again and decompresses up to there. */
function zstdBytes(fd: number, size: number): { source: ByteSource; close(): void } {
  let stream: ZstdStream | null = null;
  let at = 0;
  const skipped = Buffer.allocUnsafe(CHUNK_BYTES);
  return {
    source(buffer, position, length) {
      if (stream === null || position < at) {
        stream?.close();
        stream = openZstd(fd, size);
        at = 0;
      }
      for (let n = 1; at < position && n > 0; at += n)
        n = stream.read(skipped.subarray(0, Math.min(CHUNK_BYTES, position - at)));
      if (at < position) return 0;
      const read = stream.read(buffer.subarray(0, length));
      at += read;
      return read;
    },
    close: () => stream?.close(),
  };
}

/**
 * Never emits an unfinished final line. Returns the offset after the last emitted newline. prefix's hash advances
 * through exactly that offset, not any unfinished bytes, so a later read can verify the parsed prefix.
 */
function forEachLine(
  source: ByteSource,
  start: number,
  end: number,
  onLine: (line: Buffer | null, offset: number, bytes: number) => boolean | undefined,
  prefix?: { hash: Hash },
): number {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  // done covers bytes through lineStart; tail includes the unfinished fragment after it. Copy at most once per chunk.
  let done = prefix?.hash;
  let tail = done?.copy();
  let position = start;
  let lineStart = start;
  let pieces: Buffer[] = [];
  let pending = 0;
  let huge = false;
  while (position < end) {
    const read = source(buffer, position, Math.min(CHUNK_BYTES, end - position));
    if (read <= 0) break;
    let from = 0;
    while (from < read) {
      const newline = buffer.indexOf(10, from);
      const stop = newline === -1 || newline >= read ? read : newline;
      const length = stop - from;
      if (!huge && pending + length > MAX_LINE_BYTES) {
        huge = true;
        pieces = [];
      }
      if (!huge && length > 0) pieces.push(Buffer.from(buffer.subarray(from, stop)));
      pending += length;
      if (stop === read) break;
      const stopped = onLine(
        huge ? null : pieces.length === 1 ? (pieces[0] as Buffer) : Buffer.concat(pieces),
        lineStart,
        pending,
      );
      lineStart += pending + 1;
      if (stopped === true) {
        if (prefix !== undefined && tail !== undefined) {
          prefix.hash = tail.update(buffer.subarray(0, lineStart - position));
        }
        return lineStart;
      }
      pieces = [];
      pending = 0;
      huge = false;
      from = stop + 1;
    }
    if (done !== undefined && tail !== undefined) {
      const cut = lineStart - position;
      if (cut > 0) {
        done = tail.update(buffer.subarray(0, cut));
        tail = done.copy().update(buffer.subarray(cut, read));
      } else tail.update(buffer.subarray(0, read));
    }
    position += read;
  }
  if (prefix !== undefined && done !== undefined) prefix.hash = done;
  return lineStart;
}

/** Undigested, so the caller can keep hashing; null when the file is shorter. */
function hashHead(source: ByteSource, bytes: number): Hash | null {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = 0;
  while (position < bytes) {
    const read = source(buffer, position, Math.min(CHUNK_BYTES, bytes - position));
    if (read <= 0) return null;
    hash.update(buffer.subarray(0, read));
    position += read;
  }
  return hash;
}

/** Accepts a predecoded string so large lines need not be decoded twice. */
function parseObject(line: Buffer | string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof line === "string" ? line : line.toString("utf8"));
    return isRecord(value) ? value : null;
  } catch {
    // The caller counts an unparseable line as bad.
    return null;
  }
}

/**
 * The one interface every scan of a session file uses. A position is a line file's byte offset, or a record file's
 * record key.
 */
type Reading = {
  readonly version: SourceVersion;
  /** The time of an entry before any record gave one. */
  readonly mtimeMs: number;
  readonly facts: Omit<RecordFacts, "nativeId"> & { nativeId: string | null };
  /**
   * What a sync stores to resume at end; "", which no stored one equals, when the file ends before end. A line file's
   * hash is kept running, so asking at the start of a scan and again where it stopped reads those bytes once.
   */
  prefix(end: number): string;
  /** An unfinished last record (a line without its newline) is held back. Never reads past the version open. */
  records(start: number, end: number, each: EachRecord): number;
  links(): SessionLinks;
  matches(version: SourceVersion): boolean;
  /** A line file is read only up to the size it had when opened, so it is always settled unless a read failed. */
  settled(): boolean;
  close(): void;
};

/** reduced is true for a record its program shrank in place. */
type EachRecord = (position: number, bytes: number, verdict: ScanVerdict, reduced: boolean) => boolean | undefined;

type ScanVerdict = LineVerdict | { status: "huge" };

const HUGE: ScanVerdict = { status: "huge" };

const NO_FACTS: Reading["facts"] = { title: null, cwd: null, nativeId: null, subagent: false, links: {} };

/** null when the file is gone or, for a record file, cannot be read this round. */
function openReading(source: SessionSource, path: string, rel: string, now: number): Reading | null {
  const reader = source.reader;
  if (reader.kind === "framed") return openFramed(reader, path, rel);
  return reader.kind === "records" ? openRecords(reader, path, rel, now) : openLines(reader, path, rel);
}

/** null for a blank line, which is no record. */
function lineVerdict(
  reader: LineReader | FramedReader,
  rel: string,
  line: Buffer,
  links: { found: SessionLinks },
): ScanVerdict | null {
  const text = line.toString("utf8");
  if (text.trim() === "") return null;
  const value = parseObject(text);
  if (value === null) return BAD;
  links.found = { ...links.found, ...reader.links(rel, value) };
  return reader.line(value);
}

function openFramed(reader: FramedReader, path: string, rel: string): Reading | null {
  const file = reader.files.open(path);
  if (file === null) return null;
  const links = { found: reader.links(rel) };
  return {
    version: file.version,
    mtimeMs: file.mtimeMs,
    facts: NO_FACTS,
    prefix: (end) => file.prefix(end),
    records(start, end, each) {
      return file.lines(start, end, (line, position, bytes) => {
        if (line === "huge" || (line !== "bad" && bytes > MAX_LINE_BYTES)) return each(position, bytes, HUGE, false);
        if (line === "bad") return each(position, bytes, BAD, false);
        const verdict = lineVerdict(reader, rel, line, links);
        return verdict === null ? undefined : each(position, bytes, verdict, false);
      });
    },
    links: () => links.found,
    matches: (version) => file.matches(version),
    settled: () => file.matches(file.version),
    close: () => file.close(),
  };
}

/** The version is the stamp taken before opening. A failed read makes matches and settled false. */
function openRecords(reader: RecordReader, path: string, rel: string, now: number): Reading | null {
  const version = reader.stamp(path);
  if (version === null) return null;
  const file = reader.open(path, rel, now);
  if (file === null) return null;
  let failed = false;
  const matches = (wanted: SourceVersion): boolean => {
    const current = reader.stamp(path);
    return !failed && current !== null && current.size === wanted.size && current.mtimeUs === wanted.mtimeUs;
  };
  return {
    version,
    mtimeMs: version.mtimeUs / 1000,
    facts: file.facts,
    prefix(end) {
      const fingerprint = file.prefix(end);
      if (fingerprint === null) failed = true;
      return fingerprint ?? "";
    },
    records(start, end, each) {
      const next = file.records(start, end, (key, verdict) =>
        verdict.status === "ok"
          ? each(key, 0, { ...verdict, cwd: null, nativeId: null, subagent: false, title: null }, verdict.reduced)
          : each(key, 0, verdict, false),
      );
      if (next === null) failed = true;
      return next ?? start;
    },
    links: () => file.facts.links,
    matches,
    settled: () => matches(version),
    close: () => file.close(),
  };
}

/**
 * A compressed file is read to the end of the stream; one that is damaged or cut short makes matches and settled
 * false, as a record file whose read failed does.
 */
function openLines(reader: LineReader, path: string, rel: string): Reading | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
  let stats: Stats;
  try {
    stats = fstatSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  const size = stats.size;
  const links = { found: reader.links(rel) };
  const packed = compressedPath(path) ? zstdBytes(fd, size) : null;
  const source = packed?.source ?? fileBytes(fd);
  const limit = linePositionsEnd(path, size);
  let failed = false;
  // The undigested hash of the bytes before hashed; hashed is -1 while no hash is held.
  let hash: Hash | null = null;
  let hashed = -1;
  return {
    version: { size, mtimeUs: mtimeUs(stats.mtimeMs) },
    mtimeMs: stats.mtimeMs,
    facts: NO_FACTS,
    prefix(end) {
      if (end !== hashed) {
        try {
          hash = hashHead(source, end);
        } catch (error) {
          if (!(error instanceof ZstdError)) throw error;
          failed = true;
          hash = null;
        }
        hashed = hash === null ? -1 : end;
      }
      return hash === null ? "" : hash.copy().digest("hex");
    },
    records(start, end, each) {
      const running = hash !== null && hashed === start ? { hash } : undefined;
      let next: number;
      try {
        next = forEachLine(
          source,
          start,
          Math.min(end, limit),
          (line, offset, bytes) => {
            if (line === null) return each(offset, bytes, HUGE, false);
            const verdict = lineVerdict(reader, rel, line, links);
            return verdict === null ? undefined : each(offset, bytes, verdict, false);
          },
          running,
        );
      } catch (error) {
        if (!(error instanceof ZstdError)) throw error;
        failed = true;
        return start;
      }
      if (running !== undefined) {
        hash = running.hash;
        hashed = next;
      }
      return next;
    },
    links: () => links.found,
    matches(version) {
      const now = fstatSync(fd);
      return !failed && now.isFile() && now.size === version.size && mtimeUs(now.mtimeMs) === version.mtimeUs;
    },
    settled: () => !failed,
    close: () => {
      try {
        packed?.close();
      } finally {
        closeSync(fd);
      }
    },
  };
}

/** The latest title of each kind a parsed prefix holds, without the cleared ones. */
export type SourceTitles = { user?: string; generated?: string };

const UNKNOWN: LineVerdict = { status: "unknown" };
const BAD: LineVerdict = { status: "bad" };

/**
 * Results without text are kept: a read matches one (an image, or a command that printed nothing) to its call, which
 * then stops waiting for one.
 */
function ok(
  value: Record<string, unknown>,
  items: LineItem[],
  facts: { cwd?: unknown; nativeId?: unknown; subagent?: boolean; ts?: unknown; title?: SourceTitle } = {},
): LineVerdict {
  return {
    status: "ok",
    items: items.filter((item) => item.kind === "result" || item.text.trim() !== ""),
    tsMs: timeOf(facts.ts ?? value.timestamp),
    cwd: nonEmpty(facts.cwd),
    nativeId: nonEmpty(facts.nativeId),
    subagent: facts.subagent === true,
    title: facts.title === undefined ? null : { kind: facts.title.kind, text: storedTitle(facts.title.text) },
  };
}

/** Redacted before the cut, so a cut never leaves part of a token. */
function storedTitle(text: string): string {
  return clipBytes(redactTokens(text).replace(/\s+/gu, " ").trim(), TITLE_BYTES);
}

function titled(value: Record<string, unknown>, kind: SourceTitle["kind"], text: unknown, facts = {}): LineVerdict {
  return typeof text === "string" ? ok(value, [], { ...facts, title: { kind, text } }) : BAD;
}

/** since 2: the revision with which the three rows that have summaries began keeping them. */
function summaryOf(content: unknown): LineItem | null {
  const text = typeof content === "string" ? content : Array.isArray(content) ? resultText(content) : null;
  return text === null ? null : { kind: "summary", text, since: 2 };
}

// Recognized but unindexed Claude Code types; other non-message types are unknown.
// api-request-route has a field named credential; it is never read, so nothing a future version puts there is kept.
const CLAUDE_IGNORED: ReadonlySet<string> = new Set([
  "agent-color",
  "agent-name",
  "agent-setting",
  "api-request",
  "api-request-blob",
  "api-request-route",
  "api-request-shape",
  "artifact-autoreact-ledger",
  "artifact-comment-monitor",
  "atis-latch",
  "attachment",
  "bridge-session",
  "cost-state",
  "data-flow-records",
  "file-history-delta",
  "file-history-snapshot",
  "fork-context-ref",
  "frame-link",
  "history-suppression",
  "last-prompt",
  "mode",
  "permission-mode",
  "pr-link",
  "queue-operation",
  "relocated",
  "session-owner",
  "summary",
  "system",
  "tools-used",
  "worktree-state",
]);

/**
 * A kind that is not here is not kept: auto-continuation, which only tells the agent that its usage limit reset, or
 * one a later version adds.
 */
const CLAUDE_DELIVERIES: ReadonlyMap<string, LineItem["origin"] | null> = new Map([
  ["human", null],
  ["peer", "agent-message"],
  ["coordinator", "agent-message"],
  ["task-notification", "task-notification"],
]);

/** A queued command that names no origin is told by its commandMode. */
const CLAUDE_QUEUED_MODES: ReadonlyMap<string, string> = new Map([
  ["prompt", "human"],
  ["task-notification", "task-notification"],
]);

function deliveryKind(origin: unknown): string | undefined {
  const kind = isRecord(origin) ? origin.kind : origin;
  return typeof kind === "string" ? kind : undefined;
}

/** null (bad, as any known line without its field) for content of a kept kind that holds no text. */
function delivered(content: unknown, kind: string | undefined): LineItem[] | null {
  if (kind === undefined || !CLAUDE_DELIVERIES.has(kind)) return [];
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
            .map((block) => String(block.text))
            .join("\n")
        : null;
  if (text === null) return null;
  const origin = CLAUDE_DELIVERIES.get(kind) ?? null;
  return [{ kind: "user", text, arrived: true, since: 4, ...(origin === null ? {} : { origin }) }];
}

/**
 * A queued_command attachment is a prompt typed while the agent was busy, a task notification, or a message from
 * another session or a coordinator. Every other attachment and isMeta line is dropped.
 */
function claudeLine(value: Record<string, unknown>): LineVerdict {
  const type = value.type;
  if (typeof type !== "string") return BAD;
  const facts = { cwd: value.cwd, nativeId: value.sessionId, subagent: value.isSidechain === true };
  if (type === "user" || type === "assistant") {
    const message = value.message;
    if (!isRecord(message)) return BAD;
    if (type === "user" && value.isCompactSummary === true) {
      const summary = summaryOf(message.content);
      return summary === null ? BAD : ok(value, [summary], facts);
    }
    if (type === "user" && value.isMeta === true) {
      // An injected line is kept only as a delivery that names an origin of another's words; the rest stays out:
      // system reminders, skill text, local command notes, usage notices. A human origin never names one.
      const kind = deliveryKind(value.origin);
      const items = delivered(message.content, kind === "human" ? undefined : kind);
      return items === null ? BAD : ok(value, items, facts);
    }
    const items = blocksOf(message.content, type, CLAUDE_BLOCKS);
    return items === null ? BAD : ok(value, items, facts);
  }
  if (type === "attachment" && isRecord(value.attachment) && value.attachment.type === "queued_command") {
    const { prompt, origin, commandMode, isMeta } = value.attachment;
    const kind = deliveryKind(origin) ?? (isMeta === true ? undefined : CLAUDE_QUEUED_MODES.get(String(commandMode)));
    const items = delivered(prompt, kind);
    return items === null ? BAD : ok(value, items, facts);
  }
  if (type === "custom-title") return titled(value, "user", value.customTitle, facts);
  if (type === "ai-title") return titled(value, "generated", value.aiTitle, facts);
  if (CLAUDE_IGNORED.has(type)) return ok(value, [], facts);
  return UNKNOWN;
}

const CLAUDE_BLOCKS: BlockKinds = {
  text: "text",
  toolCall: "tool_use",
  toolName: "name",
  toolArgs: "input",
  toolId: "id",
  toolResult: { type: "tool_result", id: "tool_use_id", error: "is_error" },
};

// Known Codex line types and response item types that are not indexed.
const CODEX_IGNORED: ReadonlySet<string> = new Set([
  "event_msg",
  "token_usage_record",
  "world_state",
  "realtime_item",
  "inter_agent_communication_metadata",
]);
const CODEX_IGNORED_ITEMS: ReadonlySet<string> = new Set([
  "reasoning",
  "magpie_reasoning",
  "additional_tools",
  "agent_message",
  "configuration_update",
  "tool_search_call",
]);

/**
 * Codex records no failure mark: a command's output opens with a header of lines up to `Output:` (codex-rs
 * tools/context.rs), one of them `Process exited with code N`, and a script's (code mode) first text block starts
 * `Script failed` or `Script completed`.
 */
function codexFailed(output: unknown): boolean {
  if (typeof output === "string") {
    let start = 0;
    for (let line = 0; line < 8 && start <= output.length; line++) {
      const end = output.indexOf("\n", start);
      const text = output.slice(start, end < 0 ? output.length : end);
      if (text === "Output:") return false;
      const exit = /^Process exited with code (-?\d+)$/u.exec(text);
      if (exit !== null) return Number(exit[1]) !== 0;
      if (end < 0) return false;
      start = end + 1;
    }
    return false;
  }
  const first = Array.isArray(output)
    ? output.find((block) => isRecord(block) && typeof block.text === "string")
    : null;
  return isRecord(first) && String(first.text).startsWith("Script failed");
}

/** Codex injects these as user messages; their shared words would match every session. */
const CODEX_INJECTED_PREFIXES = ["<environment_context>", "# AGENTS.md instructions"];

/**
 * web_search_call's results are not in the file, so it is a tool call of its own. A compacted line's
 * replacement_history copies earlier items and is never kept.
 */
function codexLine(value: Record<string, unknown>): LineVerdict {
  const type = value.type;
  const payload = value.payload;
  if (typeof type !== "string") return BAD;
  if (type === "session_meta" || type === "turn_context") {
    if (!isRecord(payload)) return BAD;
    const parent = payload.parent_thread_id;
    return ok(value, [], {
      cwd: payload.cwd,
      nativeId: type === "session_meta" ? (payload.id ?? payload.session_id) : undefined,
      subagent: typeof parent === "string" && parent !== "",
    });
  }
  if (type === "compacted") {
    const message = isRecord(payload) ? payload.message : undefined;
    return ok(value, typeof message === "string" ? [{ kind: "summary", text: message, since: 2 }] : []);
  }
  if (CODEX_IGNORED.has(type)) return ok(value, []);
  if (type !== "response_item") return UNKNOWN;
  if (!isRecord(payload) || typeof payload.type !== "string") return BAD;
  const kind = payload.type;
  if (kind === "message") {
    const role = payload.role;
    if (!Array.isArray(payload.content)) return BAD;
    const text = payload.content
      .filter(isRecord)
      .filter((block) => block.type === "input_text" || block.type === "output_text")
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .join("\n");
    if (role === "user") {
      const head = text.trimStart();
      if (CODEX_INJECTED_PREFIXES.some((prefix) => head.startsWith(prefix))) return ok(value, []);
      return ok(value, [{ kind: "user", text }]);
    }
    if (role === "assistant") return ok(value, [{ kind: "assistant", text }]);
    if (role === "developer" || role === "system") return ok(value, []);
    return UNKNOWN;
  }
  if (kind === "function_call" || kind === "custom_tool_call") {
    const name = payload.name;
    if (typeof name !== "string") return BAD;
    return ok(value, [toolCall(name, kind === "function_call" ? payload.arguments : payload.input, payload.call_id)]);
  }
  if (kind === "local_shell_call") {
    const action = payload.action;
    const command = isRecord(action) ? action.command : undefined;
    return ok(value, [toolCall("shell", Array.isArray(command) ? command.join(" ") : command, payload.call_id)]);
  }
  if (kind === "web_search_call") return ok(value, [{ ...toolCall("web_search", payload.action), since: 2 }]);
  if (kind.endsWith("_output"))
    return ok(value, [result(payload.output, payload.call_id, codexFailed(payload.output))]);
  if (CODEX_IGNORED_ITEMS.has(kind)) return ok(value, []);
  return UNKNOWN;
}

// Known pi line types and message roles that are not indexed. pi builds compactionSummary and branchSummary messages
// for the model from the compaction and branch_summary lines and never writes them as messages (session-manager.ts,
// appendMessage), so the roles are known but hold nothing of their own.
const PI_IGNORED: ReadonlySet<string> = new Set([
  "thinking_level_change",
  "model_change",
  "usage",
  "custom",
  "label",
  "custom_message",
  "context_edit",
]);
const PI_IGNORED_ROLES: ReadonlySet<string> = new Set(["system", "custom", "branchSummary", "compactionSummary"]);

/**
 * pi's docs/session-format.md. An empty session_info name clears the title, as pi does. Branches are read in file
 * order without following parentId.
 */
function piLine(value: Record<string, unknown>): LineVerdict {
  const type = value.type;
  if (typeof type !== "string") return BAD;
  if (type === "session") return ok(value, [], { cwd: value.cwd, nativeId: value.id });
  if (type === "compaction" || type === "branch_summary") {
    return typeof value.summary === "string" ? ok(value, [{ kind: "summary", text: value.summary, since: 2 }]) : BAD;
  }
  // The name is optional (SessionInfoEntry): a line without one says nothing about the title.
  if (type === "session_info") return value.name === undefined ? ok(value, []) : titled(value, "user", value.name);
  if (PI_IGNORED.has(type)) return ok(value, []);
  if (type !== "message") return UNKNOWN;
  const message = value.message;
  if (!isRecord(message) || typeof message.role !== "string") return BAD;
  const facts = { ts: value.timestamp ?? message.timestamp };
  const role = message.role;
  if (role === "user" || role === "assistant") {
    const items = blocksOf(message.content, role, PI_BLOCKS);
    return items === null ? BAD : ok(value, items, facts);
  }
  if (role === "toolResult") {
    return ok(value, [result(message.content, message.toolCallId, message.isError === true)], facts);
  }
  if (role === "bashExecution") {
    return ok(value, [toolCall("bash", message.command), result(message.output, undefined, false)], facts);
  }
  if (PI_IGNORED_ROLES.has(role)) return ok(value, [], facts);
  return UNKNOWN;
}

// dsh event types that are known and give no entry (dsh's docs/persistence-catalog.md). tool/call repeats a call the
// assistant message holds; assistant/attempt is an attempt that committed nothing.
const DSH_IGNORED: ReadonlySet<string> = new Set([
  "action-cards/decision",
  "agent-preset/selected",
  "agent/inbox/spliced",
  "approval/asked",
  "approval/decided",
  "approval/policy",
  "assistant/attempt",
  "command/done",
  "command/run",
  "compaction/end",
  "compaction/prune",
  "compaction/start",
  "deliverables/presented",
  "developer/message",
  "feedback/message-delete",
  "feedback/message-put",
  "feedback/record",
  "goal/change",
  "hook/invoked",
  "hook/result",
  "image/offload",
  "job/registered",
  "job/settled",
  "llm/retry",
  "llm/retry-started",
  "model/selection",
  "permission/preset",
  "plan/mode",
  "request/context",
  "request/header",
  "sandbox/mode",
  "schedule/change",
  "session-log-deepseek/delivery-accepted",
  "session/end-seed",
  "session/title-llm-request",
  "step/end",
  "step/start",
  "subagent/catalog",
  "subagent/descriptor",
  "subagent/model-selection-policy",
  "system/message",
  "team/member",
  "team/message/delivered",
  "team/message/queued",
  "team/mode",
  "team/task",
  "todo/write",
  "tool-workflow/agent-end",
  "tool-workflow/agent-start",
  "tool-workflow/run-end",
  "tool-workflow/run-start",
  "tool/call",
  "tool/ptc-dispatch-start",
  "turn/end",
  "turn/start",
  "web/deepseek-search-llm-request",
  "working-directory/change",
  "workspace-root/change",
  "workspace/changes",
]);

/**
 * The source kinds of a dsh user/message that carry a person's or an agent's words ("user" also covers the Web and
 * the SDK). Every other kind is context dsh injected.
 */
const DSH_SAID: ReadonlySet<string> = new Set([
  "user",
  "user-question-reply",
  "agent-message",
  "team-message",
  "subagent-settled",
]);

/** A child's settled notice reports what it did as a Claude Code task notification does. */
const DSH_ORIGINS: ReadonlyMap<string, NonNullable<LineItem["origin"]>> = new Map([
  ["agent-message", "agent-message"],
  ["team-message", "agent-message"],
  ["subagent-settled", "task-notification"],
]);

const DSH_BLOCKS: BlockKinds = {
  text: "text",
  toolCall: "tool-call",
  toolName: "name",
  toolArgs: "arguments",
  toolId: "id",
  toolResult: null,
};

/** Epoch milliseconds a Date can hold; otherwise the entry takes the time before it. */
function dshTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : undefined;
}

/** Session file generation 4. An event with a surfaceOp other than append replaces what came before and gives nothing. */
function dshLine(value: Record<string, unknown>): LineVerdict {
  const type = value.type;
  if (typeof type !== "string") return BAD;
  if (type === "session") {
    if (value.version !== 4 || typeof value.id !== "string") return BAD;
    const cwd = typeof value.cwd === "string" && isAbsolute(value.cwd) ? value.cwd : undefined;
    return ok(value, [], {
      cwd,
      nativeId: value.id,
      subagent: value.origin === "subagent",
      ts: dshTime(value.createdAt),
    });
  }
  const facts = { ts: dshTime(value.time) };
  if (value.surfaceOp !== undefined && value.surfaceOp !== "append") return ok(value, [], facts);
  if (DSH_IGNORED.has(type)) return ok(value, [], facts);
  const data = value.data;
  if (!isRecord(data)) return DSH_MAPPED.has(type) ? BAD : UNKNOWN;
  if (type === "user/message") {
    const kind = isRecord(data.source) ? data.source.kind : undefined;
    if (typeof kind !== "string") return BAD;
    if (!DSH_SAID.has(kind)) return ok(value, [], facts);
    const items = blocksOf(data.content, "user", DSH_BLOCKS);
    if (items === null) return BAD;
    const origin = DSH_ORIGINS.get(kind);
    return ok(value, origin === undefined ? items : items.map((item) => ({ ...item, origin })), facts);
  }
  if (type === "assistant/message") {
    const items = isRecord(data.message) ? blocksOf(data.message.content, "assistant", DSH_BLOCKS) : null;
    return items === null ? BAD : ok(value, items, facts);
  }
  if (type === "tool/result") {
    const message = data.message;
    if (!isRecord(message)) return BAD;
    return ok(value, [result(message.content, message.toolCallId, message.isError === true)], facts);
  }
  if (type === "tool/ptc-dispatch") {
    if (typeof data.name !== "string") return BAD;
    return ok(
      value,
      [
        toolCall(data.name, data.arguments, data.subCallId),
        result(data.content, data.subCallId, data.isError === true),
      ],
      facts,
    );
  }
  if (type === "compaction/summary") {
    const text = Array.isArray(data.summary) ? resultText(data.summary) : null;
    return text === null ? BAD : ok(value, [{ kind: "summary", text }], facts);
  }
  if (type === "session/title") {
    const kind = isRecord(data.source) ? data.source.kind : undefined;
    return titled(value, kind === "user" ? "user" : "generated", data.title, facts);
  }
  return UNKNOWN;
}

/** A line of one of these without its data is bad, not unknown. */
const DSH_MAPPED: ReadonlySet<string> = new Set([
  "user/message",
  "assistant/message",
  "tool/result",
  "tool/ptc-dispatch",
  "compaction/summary",
  "session/title",
]);

/** An ordinary fork links nothing. */
function dshLinks(_rel: string, value?: Record<string, unknown>): SessionLinks {
  if (value?.type !== "session" || value.origin !== "subagent") return {};
  const parent = nonEmpty(value.parentSession);
  return parent ? { parentNativeId: parent } : {};
}

/** Tool results are separate toolResult messages. */
const PI_BLOCKS: BlockKinds = {
  text: "text",
  toolCall: "toolCall",
  toolName: "name",
  toolArgs: "arguments",
  toolId: "id",
  toolResult: null,
};

type BlockKinds = {
  text: string;
  toolCall: string;
  toolName: string;
  toolArgs: string;
  toolId: string;
  toolResult: { type: string; id: string; error: string } | null;
};

function blocksOf(content: unknown, role: "user" | "assistant", kinds: BlockKinds): LineItem[] | null {
  if (typeof content === "string") return [{ kind: role, text: content }];
  if (!Array.isArray(content)) return null;
  const items: LineItem[] = [];
  let text: string[] = [];
  const flush = (): void => {
    if (text.length > 0) items.push({ kind: role, text: text.join("\n") });
    text = [];
  };
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === kinds.text && typeof block.text === "string") {
      text.push(block.text);
    } else if (block.type === kinds.toolCall && typeof block[kinds.toolName] === "string") {
      flush();
      items.push(toolCall(String(block[kinds.toolName]), block[kinds.toolArgs], block[kinds.toolId]));
    } else if (kinds.toolResult !== null && block.type === kinds.toolResult.type) {
      flush();
      items.push(result(block.content, block[kinds.toolResult.id], block[kinds.toolResult.error] === true));
    }
  }
  flush();
  return items;
}

/** The caller truncates the text. */
function toolCall(name: string, args: unknown, id?: unknown): LineItem {
  const rendered =
    typeof args === "string" ? args.replace(/\s+/g, " ").trim() : args === undefined ? "" : safeJson(args);
  const call = nonEmpty(id);
  return {
    kind: "tool",
    text: rendered === "" ? name : `${name} ${rendered}`,
    name,
    ...(call === null ? {} : { id: call }),
  };
}

function result(content: unknown, id: unknown, error: boolean): LineItem {
  const call = nonEmpty(id);
  return {
    kind: "result",
    text: resultText(content),
    ...(call === null ? {} : { id: call }),
    ...(error ? { error: true as const } : {}),
  };
}

function resultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .filter(isRecord)
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .filter((text) => text !== "")
      .join("\n");
  }
  if (isRecord(value) && "content" in value) return resultText(value.content);
  return value === undefined || value === null ? "" : safeJson(value);
}

/**
 * Where a token may start: where no letter, digit or underscore comes before it (as `\b` before a word), or right after
 * a JSON string escape (`\n`, `\t`, `\u0001`, …), which ends in one. A call's arguments are JSON-encoded before they are
 * redacted, and Codex gives them encoded, so a token that starts a line of a file written or a command run follows `\n`.
 */
const TOKEN_START = /(?:(?<![A-Za-z0-9_])|(?<=\\[bfnrt]|\\u[0-9A-Fa-f]{4}))/.source;

function tokenShape(body: RegExp, flags = "g"): RegExp {
  return new RegExp(TOKEN_START + body.source, flags);
}

/**
 * `sk-` and `Bearer` bodies need a digit, so kebab-case words and prose stay. A plain hex hash or UUID matches none.
 * No entropy guess, so a shape without a fixed prefix (an AWS secret key, a password, a JWT) is not one. The digit
 * lookahead of `sk-` is bounded, else a long run of `sk-` takes quadratic time.
 */
const TOKEN_SHAPES: readonly { name: string; pattern: RegExp; keep?: true }[] = [
  { name: "sk", pattern: tokenShape(/sk-(?=[A-Za-z0-9_-]{0,256}[0-9])[A-Za-z0-9_-]{20,}/) },
  { name: "github", pattern: tokenShape(/(?:gh[porsu]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/) },
  { name: "npm", pattern: tokenShape(/npm_[A-Za-z0-9]{36}\b/) },
  { name: "stripe", pattern: tokenShape(/[rs]k_live_[A-Za-z0-9]{24,}/) },
  { name: "slack", pattern: tokenShape(/xox[a-np-z]-[A-Za-z0-9-]{10,}/) },
  { name: "aws", pattern: tokenShape(/AKIA[0-9A-Z]{16}\b/) },
  { name: "google", pattern: tokenShape(/AIza[0-9A-Za-z_-]{35}/) },
  { name: "pem", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g },
  {
    name: "bearer",
    pattern: tokenShape(/(Bearer\s+)(?=[A-Za-z0-9._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{20,}/, "gi"),
    keep: true,
  },
];

/** Applied to every retained text (each entry, whatever its role, and each title) and every text a session read takes from a source file. */
export function redactTokens(text: string, counts?: Map<string, number>): string {
  let redacted = text;
  for (const { name, pattern, keep } of TOKEN_SHAPES) {
    redacted = redacted.replace(pattern, (_match, lead: unknown) => {
      if (counts !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
      return keep && typeof lead === "string" ? `${lead}[redacted]` : "[redacted]";
    });
  }
  return redacted;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    // If arguments cannot be rendered, index the tool name alone.
    return "";
  }
}

/**
 * What an entry is when it is not what the conversation said (null for that). dsh's parse and Claude Code's
 * deliveries (from rev 4) store user origins; the other Claude Code and Codex user entries are read from the text when
 * shown (userOriginOf), never stored.
 */
export type EntryOrigin = "summary" | "result" | "result-error" | "task-notification" | "agent-message" | "interrupt";

/**
 * since is the row revision that introduced its kind of entry. It is held in memory only, never stored, and decides
 * only whether a full parse may replace a retained copy of a lower revision.
 */
export type ParsedEntry = {
  role: "user" | "assistant" | "tool";
  origin: EntryOrigin | null;
  tsMs: number;
  lineStart: number;
  lineBytes: number;
  part: number;
  text: string;
  cut: boolean;
  since: number;
};

/** Has at least one retained entry. */
type ParsedSession = {
  id: string;
  nativeId: string;
  cwd: string;
  firstMs: number;
  lastMs: number;
  title: string;
  subagent: boolean;
  parentNativeId?: string;
  agentId?: string;
  entries: ParsedEntry[];
};

/** The path wins over the line. */
function claudeLinks(rel: string, value?: Record<string, unknown>): SessionLinks {
  const path = /(?:^|\/)([^/]+)\/subagents\/agent-([^/]+)\.jsonl$/u.exec(rel);
  const parent = path?.[1] ?? (value?.isSidechain === true ? nonEmpty(value.sessionId) : null);
  const agent = path?.[2] ?? nonEmpty(value?.agentId);
  return { ...(parent ? { parentNativeId: parent } : {}), ...(agent ? { agentId: agent } : {}) };
}

function codexLinks(_rel: string, value?: Record<string, unknown>): SessionLinks {
  if (value?.type !== "session_meta" || !isRecord(value.payload)) return {};
  const parent = nonEmpty(value.payload.parent_thread_id);
  return parent ? { parentNativeId: parent } : {};
}

export type SkippedLines = { unknown: number; bad: number; huge: number };

/**
 * If any entry used mtime, or a web lookup still waits for its result at the end of the prefix (pending), reparse
 * rather than resume: mtime can change and alter those timestamps, and a resumed parse would not know the call its
 * result belongs to. reduced lists the positions of records the program reduced in place, where a sync keeps what is
 * retained.
 */
export type ParsedFile = {
  path: string;
  harness: Harness;
  size: number;
  mtimeUs: number;
  parsed: number;
  skipped: SkippedLines;
  sha256: string;
  lastTs: number | null;
  usedMtime: boolean;
  pending: boolean;
  titles: SourceTitles;
  reduced: number[];
  session: ParsedSession | null;
};

/**
 * waiting holds the web-lookup calls whose results have not come yet; a user entry clears it, after which no result of
 * an earlier call comes.
 */
type RunningState = {
  lastTs: number | null;
  cwd: string | null;
  nativeId: string | null;
  subagent: boolean;
  titles: SourceTitles;
  waiting: Set<string>;
};

export type ResumePoint = {
  parsed: number;
  size: number;
  sha256: string;
  lastTs: number;
  cwd: string | null;
  nativeId: string | null;
  subagent: boolean;
  titles: SourceTitles;
};

/** Counts and entries cover only the suffix; entry offsets are absolute. */
export type ParsedTail = {
  path: string;
  harness: Harness;
  size: number;
  mtimeUs: number;
  parsed: number;
  skipped: SkippedLines;
  sha256: string;
  lastTs: number | null;
  usedMtime: boolean;
  pending: boolean;
  titles: SourceTitles;
  cwd: string | null;
  nativeId: string | null;
  subagent: boolean;
  links: SessionLinks;
  entries: ParsedEntry[];
};

/**
 * null for a missing file, a record file that cannot be read this round or changed while it was read, and a
 * compressed file that is damaged or cut short (a program still writing it).
 */
export function parseSessionFile(
  harness: Harness,
  path: string,
  rel: string,
  id: string,
  now: number,
): ParsedFile | null {
  const source = sessionSource(harness);
  const reading = openReading(source, path, rel, now);
  if (reading === null) return null;
  try {
    const facts = reading.facts;
    const state: RunningState = {
      lastTs: null,
      cwd: facts.cwd,
      nativeId: facts.nativeId,
      subagent: facts.subagent || (source.mainDepth !== null && rel.split("/").length > source.mainDepth),
      titles: titlesOf(facts),
      waiting: new Set(),
    };
    // Fingerprint from the start, so that the fingerprint at the position the scan returns needs no second read.
    reading.prefix(0);
    const read = scanEntries(source, reading, 0, state);
    if (!reading.settled()) return null;
    const entries = read.entries;
    const first = entries[0];
    const last = entries[entries.length - 1];
    const session: ParsedSession | null =
      first === undefined || last === undefined
        ? null
        : {
            id,
            nativeId: state.nativeId ?? "",
            cwd: state.cwd ?? "",
            firstMs: first.tsMs,
            lastMs: entries.reduce((latest, entry) => Math.max(latest, entry.tsMs), last.tsMs),
            title: titleOf(harness, entries, state.titles),
            subagent: state.subagent,
            ...reading.links(),
            entries,
          };
    return {
      path,
      harness,
      ...reading.version,
      parsed: read.parsed,
      skipped: read.skipped,
      sha256: reading.prefix(read.parsed),
      lastTs: state.lastTs,
      usedMtime: read.usedMtime,
      pending: state.waiting.size > 0,
      titles: state.titles,
      reduced: read.reduced,
      session,
    };
  } finally {
    reading.close();
  }
}

/**
 * "changed" tells the caller to reparse. A database can get smaller without losing a record, so a record file needs
 * no growth.
 */
export function resumeSessionFile(
  harness: Harness,
  path: string,
  rel: string,
  from: ResumePoint,
  now: number,
): ParsedTail | "changed" | null {
  const source = sessionSource(harness);
  const reading = openReading(source, path, rel, now);
  if (reading === null) return null;
  try {
    // A compressed file is replaced whole, never appended to: its size says nothing of how far the retained copy reaches.
    if (
      source.reader.kind === "lines" &&
      (compressedPath(path) || reading.version.size <= from.size || from.parsed > from.size)
    )
      return "changed";
    const fingerprint = reading.prefix(from.parsed);
    if (!reading.settled()) return null;
    if (fingerprint !== from.sha256) return "changed";
    const facts = reading.facts;
    const state: RunningState = {
      lastTs: from.lastTs,
      cwd: facts.cwd ?? from.cwd,
      nativeId: facts.nativeId ?? from.nativeId,
      subagent: from.subagent || facts.subagent,
      // A record source's titles are its index's alone, as a full parse takes them: one the index no longer gives is
      // not carried on from the checkpoint.
      titles: source.reader.kind === "records" ? titlesOf(facts) : { ...from.titles },
      // A checkpoint is saved only where no web lookup waits for its result (ParsedFile.pending).
      waiting: new Set(),
    };
    const read = scanEntries(source, reading, from.parsed, state);
    if (!reading.settled()) return null;
    return {
      path,
      harness,
      ...reading.version,
      parsed: read.parsed,
      skipped: read.skipped,
      sha256: reading.prefix(read.parsed),
      lastTs: state.lastTs,
      usedMtime: read.usedMtime,
      pending: state.waiting.size > 0,
      titles: state.titles,
      cwd: state.cwd,
      nativeId: state.nativeId,
      subagent: state.subagent,
      links: reading.links(),
      entries: read.entries,
    };
  } finally {
    reading.close();
  }
}

/** For a wait on a session file. entries() resumes from the previous count when the reader can resume. */
type FollowedFile = { path: string; version(): SourceVersion | null; entries(): number | null };

/** now gives the time a record reader compares with the file's last change to hold back an unfinished tail. */
export function followSessionFile(
  harness: Harness,
  root: string,
  session: string,
  now: () => number,
): FollowedFile | null {
  const file = listSessionFiles(harness, root).find((listed) => sessionIdOf(harness, listed.rel) === session);
  if (file === undefined) return null;
  const { path, rel } = file;
  // An unchanged line or framed file holds nothing new; a record file can have a tail held back before.
  const unchanging = sessionSource(harness).reader.kind !== "records";
  let count = 0;
  let counted: SourceVersion | null = null;
  let point: ResumePoint | null = null;
  // A parse that took a time from the file's mtime, or ends while a web lookup waits for its result, is parsed again
  // rather than resumed, as sync does (ParsedFile).
  const resumable = (read: { usedMtime: boolean; pending: boolean }): boolean => !read.usedMtime && !read.pending;
  return {
    path,
    version: () => sourceVersion(harness, path),
    entries() {
      const version = sourceVersion(harness, path);
      if (version === null) return null;
      if (unchanging && counted !== null && version.size === counted.size && version.mtimeUs === counted.mtimeUs)
        return count;
      if (point !== null) {
        const tail = resumeSessionFile(harness, path, rel, point, now());
        if (tail === null) return null;
        if (tail !== "changed") {
          count += tail.entries.length;
          counted = { size: tail.size, mtimeUs: tail.mtimeUs };
          point = resumable(tail)
            ? {
                parsed: tail.parsed,
                size: tail.size,
                sha256: tail.sha256,
                lastTs: tail.lastTs ?? point.lastTs,
                cwd: tail.cwd,
                nativeId: tail.nativeId,
                subagent: tail.subagent,
                titles: tail.titles,
              }
            : null;
          return count;
        }
      }
      const parsed = parseSessionFile(harness, path, rel, session, now());
      if (parsed === null) return null;
      count = parsed.session?.entries.length ?? 0;
      counted = { size: parsed.size, mtimeUs: parsed.mtimeUs };
      point =
        parsed.lastTs !== null && resumable(parsed)
          ? {
              parsed: parsed.parsed,
              size: parsed.size,
              sha256: parsed.sha256,
              lastTs: parsed.lastTs,
              cwd: parsed.session?.cwd || null,
              nativeId: parsed.session?.nativeId || null,
              subagent: parsed.session?.subagent ?? false,
              titles: parsed.titles,
            }
          : null;
      return count;
    },
  };
}

/** Mutates state. */
function scanEntries(
  source: SessionSource,
  reading: Reading,
  start: number,
  state: RunningState,
): { parsed: number; skipped: SkippedLines; usedMtime: boolean; entries: ParsedEntry[]; reduced: number[] } {
  const skipped: SkippedLines = { unknown: 0, bad: 0, huge: 0 };
  const entries: ParsedEntry[] = [];
  const reduced: number[] = [];
  // An object, because TypeScript does not track callback assignments to local variables.
  const flags = { usedMtime: false };
  const parsed = reading.records(start, Number.POSITIVE_INFINITY, (offset, bytes, verdict, shrunk) => {
    if (verdict.status !== "ok") {
      skipped[verdict.status]++;
      return;
    }
    if (shrunk) reduced.push(offset);
    if (verdict.tsMs !== null) state.lastTs = verdict.tsMs;
    state.cwd ??= verdict.cwd;
    state.nativeId ??= verdict.nativeId;
    if (verdict.subagent) state.subagent = true;
    if (verdict.title !== null) {
      if (verdict.title.text === "") delete state.titles[verdict.title.kind];
      else state.titles[verdict.title.kind] = verdict.title.text;
    }
    let part = 0;
    for (const item of verdict.items) {
      const entry = keptEntry(source, item, state.waiting);
      if (entry === null) continue;
      if (state.lastTs === null) flags.usedMtime = true;
      entries.push({
        ...entry,
        tsMs: state.lastTs ?? Math.floor(reading.mtimeMs),
        lineStart: offset,
        lineBytes: bytes,
        part: part++,
      });
    }
  });
  return { parsed, skipped, usedMtime: flags.usedMtime, entries, reduced };
}

function namedTitleOf(title: string | null): string | null {
  const shown = title === null ? "" : storedTitle(title);
  return shown === "" ? null : shown;
}

/** A record source's own index names a title it generated. */
function titlesOf(facts: Reading["facts"]): SourceTitles {
  const named = namedTitleOf(facts.title);
  return named === null ? {} : { generated: named };
}

/**
 * For a record file whose version a sync already holds: more says whether a tail held back before (unfinished) may
 * since have been left unchanged long enough to take. null for a line source, whose unchanged file has nothing new.
 */
export function recheckSessionFile(
  harness: Harness,
  path: string,
  rel: string,
  parsed: number,
  now: number,
): { facts: RecordFacts; more: boolean } | null {
  const reader = sessionSource(harness).reader;
  if (reader.kind !== "records") return null;
  const file = reader.open(path, rel, now);
  if (file === null) return null;
  try {
    let more = false;
    const next = file.records(parsed, Number.POSITIVE_INFINITY, () => {
      more = true;
      return true;
    });
    if (next === null) return null;
    return { facts: { ...file.facts, title: namedTitleOf(file.facts.title) }, more };
  } finally {
    file.close();
  }
}

/**
 * "busy" when a record file of that version is there but its program holds it, so a later read may succeed. What was
 * handed belongs to no retained version unless the answer is "read".
 */
export function readSessionRecords(
  harness: Harness,
  path: string,
  rel: string,
  version: SourceVersion,
  start: number,
  end: number,
  now: number,
  each: (position: number, verdict: ScanVerdict, reduced: boolean) => boolean | undefined,
): "read" | "changed" | "busy" {
  const source = sessionSource(harness);
  const unread = (): "changed" | "busy" => {
    const stamp = source.reader.kind === "records" ? source.reader.stamp(path) : null;
    return stamp !== null && stamp.size === version.size && stamp.mtimeUs === version.mtimeUs ? "busy" : "changed";
  };
  let reading: Reading | null;
  try {
    reading = openReading(source, path, rel, now);
  } catch (error) {
    if (isErrno(error, "ENOTDIR")) return "changed";
    throw error;
  }
  if (reading === null) return unread();
  try {
    if (!reading.matches(version)) return "changed";
    reading.records(start, end, (position, _bytes, verdict, reduced) => each(position, verdict, reduced));
    return reading.matches(version) ? "read" : unread();
  } finally {
    reading.close();
  }
}

/** A read compares it with a retained entry's text to tell which item of a source record that entry is. */
export function keptTextOf(source: SessionSource, item: LineItem): string | null {
  return keptEntry(source, item, new Set(item.id === undefined ? [] : [item.id]))?.text ?? null;
}

/** For link backfill. null when the file is not the one identity names, before or after reading. */
export function sourceLinks(harness: Harness, path: string, rel: string, identity: string): SessionLinks | null {
  const reader = sessionSource(harness).reader;
  // A record source's links are facts, read again at every sync; its row backfills nothing. A compressed file's links
  // come from its full parse: it is replaced whole, never read for the first MiB alone.
  if (reader.kind !== "lines" || compressedPath(path)) return null;
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    if (!stats.isFile() || identity !== identityOf(stats)) return null;
    let links: SessionLinks = {};
    // Math.min on the bigint size would throw; Number() of a size past 2^53 rounds, but never below the cap.
    forEachLine(fileBytes(fd), 0, Math.min(Number(stats.size), 1024 * 1024), (line) => {
      if (line === null) return;
      const value = parseObject(line);
      if (value !== null) links = { ...links, ...reader.links(rel, value) };
      return links.parentNativeId !== undefined;
    });
    return identity === identityOf(fstatSync(fd, { bigint: true })) ? links : null;
  } finally {
    closeSync(fd);
  }
}

/** Tells apart replacements that keep size or modification time. */
export function sourceIdentity(path: string): string | null {
  try {
    const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stats?.isFile() ? identityOf(stats) : null;
  } catch (error) {
    if (isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

function identityOf(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

/**
 * A user entry the program delivered mid-turn (arrived) does not clear waiting: it starts no turn. Text is redacted
 * before it is cut, so a cut never leaves part of a token.
 */
function keptEntry(
  source: SessionSource,
  item: LineItem,
  waiting: Set<string>,
): Pick<ParsedEntry, "role" | "origin" | "text" | "cut" | "since"> | null {
  if (item.kind === "result") {
    const web = item.id !== undefined && waiting.delete(item.id);
    if (item.text.trim() === "" || !(item.error || web)) return null;
    const whole = redactTokens(item.text);
    const since = source.keptResults.since;
    if (!item.error) {
      const text = clipBytes(whole, WEB_RESULT_BYTES);
      return { role: "tool", origin: "result", text, cut: text.length < whole.length, since };
    }
    if (Buffer.byteLength(whole) <= FAILURE_HEAD_BYTES + FAILURE_TAIL_BYTES)
      return { role: "tool", origin: "result-error", text: whole, cut: false, since };
    const text = `${clipBytes(whole, FAILURE_HEAD_BYTES)}\n…\n${lastBytes(whole, FAILURE_TAIL_BYTES)}`;
    return { role: "tool", origin: "result-error", text, cut: true, since };
  }
  if (item.kind === "user" && item.arrived !== true) waiting.clear();
  if (item.kind === "tool" && item.id !== undefined && source.keptResults.webLookups.includes(item.name ?? ""))
    waiting.add(item.id);
  const whole = redactTokens(item.text);
  const limit =
    item.kind === "tool" ? TOOL_CALL_BYTES : item.kind === "summary" ? SUMMARY_INDEX_BYTES : MESSAGE_INDEX_BYTES;
  const text = clipBytes(whole, limit);
  return {
    role: item.kind === "summary" ? "assistant" : item.kind,
    origin: item.kind === "summary" ? "summary" : item.kind === "user" ? (item.origin ?? null) : null,
    text,
    cut: text.length < whole.length,
    since: item.since ?? 1,
  };
}

/**
 * Entries of another origin come last, so a subagent whose only user entries are another agent's messages is titled
 * by the first. To resume, supply retained and new entries together, with the titles carried on from the checkpoint.
 */
export function titleOf(
  harness: Harness,
  entries: readonly (Pick<ParsedEntry, "role" | "text"> & { origin?: EntryOrigin | null })[],
  titles: SourceTitles = {},
): string {
  const given = titles.user ?? titles.generated;
  if (given !== undefined) return given;
  const said = entries.filter((entry) => entry.role === "user" && !hidesUserText(harness, entry.text));
  const typed = said.filter((entry) => (entry.origin ?? userOriginOf(harness, entry.text)) === null);
  const plain = (list: typeof said) => list.find((entry) => !entry.text.trimStart().startsWith("<")) ?? list[0];
  const chosen = plain(typed) ?? plain(said);
  return chosen === undefined ? "" : clipBytes(chosen.text.replace(/\s+/g, " ").trim(), TITLE_BYTES);
}

/** Claude Code wraps pasted text in `<pasted_content id="…">` and its end. */
export const PASTED_TAG = /<\/?pasted_content(?:\s[^>]*)?>/gu;

/**
 * Stored titles keep the tags, so the sessions already retained show the same title without being parsed again.
 * A title within three bytes of TITLE_BYTES counts as cut (clipBytes backs off to a character boundary) and gets `…`;
 * the stored title does not say whether it was cut, so a first user entry of exactly that length is marked too.
 */
export function shownTitle(title: string): string {
  let shown = title.replace(PASTED_TAG, " ");
  const cut = Buffer.byteLength(title, "utf8") > TITLE_BYTES - 4;
  const open = shown.lastIndexOf("<");
  const piece = shown.slice(open);
  if (
    cut &&
    open >= 0 &&
    piece.length > 1 &&
    !piece.includes(">") &&
    (/^<\/?pasted_content\s/u.test(piece) ||
      "<pasted_content".startsWith(piece) ||
      "</pasted_content".startsWith(piece))
  )
    shown = shown.slice(0, open);
  shown = shown.replace(/\s+/gu, " ").trim();
  return cut && shown !== "" ? `${shown}…` : shown;
}

/** Smaller pastes show unmarked, so a short pasted error reads as it did. */
const LARGE_PASTE_BYTES = 1024;

/** The closing tag may be gone: the retention cut can remove it. */
const PASTED_BLOCK = /<pasted_content(?:\s[^>]*)?>([\s\S]*?)(?:<\/pasted_content(?:\s[^>]*)?>|$)/gu;

/** An old transcript puts `Human:` before them. */
const LEADING_REMINDERS = /^\s*(?:(?:Human:\s*)?<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/u;

/** For previews only (outline, recent, search excerpt), never the text kept or read whole. Never throws. */
export function shownUserText(harness: string, role: string, origin: string | null, text: string): string {
  if (role !== "user") return text;
  if (origin === "task-notification" && harness === "codex") return codexNotice(text);
  if (origin === "agent-message" && harness === "claude") return agentReport(text);
  const rest = text.replace(LEADING_REMINDERS, "");
  return pastesShown(rest.trim() === "" ? text : rest);
}

export function leadingReminders(text: string): string {
  return LEADING_REMINDERS.exec(text)?.[0] ?? "";
}

export function pastesShown(text: string): string {
  return text
    .replace(PASTED_BLOCK, (_whole, inner: string) => {
      const bytes = Buffer.byteLength(inner);
      return bytes < LARGE_PASTE_BYTES ? ` ${inner} ` : ` [pasted ${Math.round(bytes / 1024)} KB] ${inner} `;
    })
    .replace(PASTED_TAG, " ");
}

const CLAUDE_AGENT_ENVELOPE =
  /^(?:Another Claude session sent a message:|The coordinator sent a message while you were working:)\s*\n/u;

function agentReport(text: string): string {
  const opened = /<agent-message(?:\s[^>]*)?>/u.exec(text);
  const body = opened === null ? text.replace(CLAUDE_AGENT_ENVELOPE, "") : text.slice(opened.index + opened[0].length);
  const report = body
    .replace(/<\/agent-message>\s*$/u, "")
    .replace(/^\s*\[Subagent hand-back\][^\n]*\n/u, "")
    .trim();
  return report === "" ? text : report;
}

/**
 * status is a string, or an object of one key (completed, failed, errored and the like) whose value is the subagent's
 * text. The object can be torn by the retention cut.
 */
function codexNotice(text: string): string {
  const body = text
    .replace(/^\s*<subagent_notification>/u, "")
    .replace(/<\/subagent_notification>\s*$/u, "")
    .trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return body === "" ? text : body;
  }
  const status = isRecord(value) ? value.status : undefined;
  if (typeof status === "string") return `Subagent ${status}`;
  if (isRecord(status)) {
    const [key, said] = Object.entries(status)[0] ?? [];
    if (key !== undefined)
      return typeof said === "string" && said.trim() !== "" ? `Subagent ${key} · ${said.trim()}` : `Subagent ${key}`;
  }
  return body;
}

/** pi writes milliseconds as a number. */
function timeOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? Math.floor(value) : null;
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}
