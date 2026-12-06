// Locates and reads the session files of the agent programs in SESSION_SOURCES, one row per agent, and says where each
// program keeps its files (harnessHome, which install and collection share): everything that differs between agents is
// a field of its row, and the rest of the workspace derives its agent lists from the table.
// Every listing, version check and scan of a source file (full parse, resume, tool results read back, link backfill)
// goes through the row's reader (the interface in session-reader.ts); sessions.ts owns retention and search and opens
// no source file itself.
// This module does not write files. A line reader skips unknown, invalid, and oversized lines, defers an unfinished
// final line, and reads bounded chunks because tool results can make files hundreds of megabytes. A file its program
// compressed (LineReader.compression) is read the same way through a stream of its decompressed bytes (zstd-stream.ts),
// never unpacked to a file.
//
// Emit user and assistant text, tool calls and the agent program's own summaries for indexing, and the titles a source
// gives a session; user text includes what the program delivered to a session at work (a prompt typed while the agent
// was busy, a notice that a task ended, another agent's message), each of an origin. Of tool results only failed ones
// and those of the row's web lookups become entries, as excerpts;
// every result, and the ids that tie results to their calls, is exposed separately for session reads. Known token
// shapes are redacted in every text retained: entries of each role and titles. Omit reasoning, system and developer
// messages, and images.
// packages/core/README.md says how to add an agent program.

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

/** One agent program whose session files are read: one row of SESSION_SOURCES. */
export type SessionSource = {
  /**
   * Stable id, lowercase letters and digits: stored in files.harness and sessions.harness and prefixed to every
   * session id (sessionIdOf), so it is never renamed.
   */
  readonly id: string;
  /** Name shown to models: the session map of the MCP instructions. CLI output shows the id. */
  readonly name: string;
  /**
   * Parser revision, from 1: stored as `s<rev>` in files.parser_rev with every file this row parses. Raise it whenever
   * the row's parsing, rendering, limits or ids change, and give each new kind of entry it as ParsedEntry.since. Sync
   * collects a retained file of a lower revision again where its source exists (never resuming it, never replacing it
   * by a parse with fewer entries of the kinds that revision knew) and leaves one of a higher revision, which a newer
   * agent-whisker wrote, alone.
   */
  readonly rev: number;
  /**
   * Where the program keeps its files (harnessHome): `<home directory>/<home…>`, or the directory its environment
   * variable names, read by reading, the program's own rules for the value. variable is null for a program that has no
   * variable moving its directory. The session directory (sessionRoots) is `<that directory>/<leaf>`; where the row
   * names a second variable, directory, that variable names the session directory itself when it is set, read by the
   * same rules.
   */
  readonly root: SessionRoot;
  /** How the row's session files are found, opened and read: every scan of one goes through it. */
  readonly reader: SessionReader;
  /**
   * Path components below the root of a main session's file: a deeper file is a subagent from its path alone, before
   * any line is read. null: the path never says.
   */
  readonly mainDepth: number | null;
  /**
   * How sync fills in the parent of a retained subagent that has none (left by an older writer). `path`: the reader's
   * links(rel) of the retained path, also for a gone source. `source`: links of the lines in the first MiB of the live
   * source, a miss remembered against the source's identity so an unchanged file is read once. `none`: never.
   */
  readonly backfill: "path" | "source" | "none";
  /**
   * What session_read accepts as a subagent's name besides its session id: its own native id (`nativeId`), and its
   * recorded agent id after each of `agentId`'s prefixes ("" for the bare id; empty for none).
   */
  readonly childAlias: { readonly nativeId: boolean; readonly agentId: readonly string[] };
  /**
   * User entries hidden from search and read though retained and counted: those whose text, after leading tabs,
   * newlines, carriage returns and spaces, starts with one of these (case-sensitive).
   */
  readonly hiddenUserPrefixes: readonly string[];
  /**
   * How a user entry the program, not a person, wrote into the user channel is told by its text when the parse does not
   * give its origin (userOriginOf): of gives the origin of a text, null for a person's words; starts lists how every
   * text that of gives an origin begins (after HIDDEN_LEAD characters, case-sensitive), which SQL tests before calling
   * of (shownOriginSql in sessions.ts). null: the row's parse gives every such origin itself, or the program writes
   * none. Read when an entry is shown, never stored, so retained copies of every revision are told apart alike.
   */
  readonly userOrigins: {
    readonly starts: readonly string[];
    readonly of: (text: string) => EntryOrigin | null;
  } | null;
  /**
   * Which tool results become entries (keptEntry): every one the reader marks as failed (a result item's error), and
   * those of calls to the tools named in webLookups, the source's own web fetches and searches. since is the row
   * revision that began keeping them, the since of every such entry.
   */
  readonly keptResults: { readonly since: number; readonly webLookups: readonly string[] };
};

/** A row's root (SessionSource.root): a program without a variable, or one whose variable its own rules read. */
type SessionRoot = { readonly home: readonly string[]; readonly leaf: string } & (
  | { readonly variable: null }
  | { readonly variable: string; readonly directory?: string; readonly reading: HomeReading }
);

/**
 * How a program reads a value of the variable that moves its directory, as its own source does: value is set and
 * nonempty, path is the platform's path module and windows whether that platform is Windows. Returns null when the
 * program takes the value as unset, else the value with the forms the program rewrites rewritten: an absolute path
 * when the program names a directory by it, a relative one when it resolves it against its own working directory.
 * Pure.
 */
type HomeReading = (value: string, homeDir: string, path: PathRules, windows: boolean) => string | null;

/** A platform's path module: node:path's posix or win32. */
type PathRules = typeof posix;

/**
 * The agents, in sync and status order: the order fixes the session keys and entry ids a sync writes, so a
 * new row goes last. The rules a row must keep (unique ids and names; ids of lowercase letters and digits) are
 * checked by tests/core/sessions.test.ts, not at run time.
 */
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

/** Stable id of a session source. */
export type Harness = (typeof SESSION_SOURCES)[number]["id"];

/** Every id, in table order: what syncSessions, the CLI's --harness and MCP's harness enum accept. */
export const HARNESSES: readonly Harness[] = Object.freeze(SESSION_SOURCES.map((source) => source.id));

/** Display name by id, as the MCP instructions show it. */
export const HARNESS_NAMES: Readonly<Record<Harness, string>> = Object.freeze(
  Object.fromEntries(SESSION_SOURCES.map((source) => [source.id, source.name])) as Record<Harness, string>,
);

/**
 * The variable that lists the agent programs agent-whisker works with: session-source ids
 * separated by commas, or `all`; not given (unset, blank), every program.
 */
export const AGENTS_ENV = "AGENT_WHISKER_AGENTS";

/**
 * A value of AGENTS_ENV as read (agentsSetting): the sources on and off, in table order, and text, the value as
 * install writes it ("claude,pi", "all"), null when none was given; or why it is wrong.
 */
export type AgentsSetting =
  | {
      readonly ok: true;
      readonly on: readonly Harness[];
      readonly off: readonly Harness[];
      readonly text: string | null;
    }
  | { readonly ok: false; readonly why: string };

/** The sources, as a sentence lists them: "claude, codex, pi, antigravity or dsh". */
const SOURCE_LIST = `${HARNESSES.slice(0, -1).join(", ")} or ${HARNESSES.at(-1)}`;

/**
 * Reads a value of AGENTS_ENV: names separated by commas, spaces around them and case ignored. Nothing given (undefined,
 * blank, only commas) is every program with text null; `all` alone is every program; a list of ids is those programs.
 * `all` beside ids, or a name that is no id, is wrong: the caller must not guess, since either guess (nothing, or
 * everything) could collect what the person did not want. Pure.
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

/** Every program, as nothing given reads: what a store handle opened without an agents option works with. */
export const ALL_AGENTS: AgentsSetting = agentsSetting(undefined);

const BY_ID: ReadonlyMap<string, SessionSource> = new Map(SESSION_SOURCES.map((source) => [source.id, source]));

/** The row of an id. Throws InternalError for an id no row has, which the Harness type rules out. Pure. */
export function sessionSource(harness: Harness): SessionSource {
  const source = BY_ID.get(harness);
  if (source === undefined) throw new InternalError(`no session source ${JSON.stringify(harness)}`);
  return source;
}

/**
 * The characters skipped at the start of a user entry's text before it is compared with hiddenUserPrefixes: tab,
 * newline, carriage return and space. shownEntry in sessions.ts skips the same ones in SQL.
 */
export const HIDDEN_LEAD: readonly string[] = ["\t", "\n", "\r", " "];

/**
 * Whether harness's source hides a user entry with this text: after the leading HIDDEN_LEAD characters, it starts
 * with one of the source's hiddenUserPrefixes (case-sensitive). The JavaScript form of the test search and read apply
 * in SQL (shownEntry in sessions.ts, built from the same prefixes and characters). Pure.
 */
export function hidesUserText(harness: Harness, text: string): boolean {
  const start = leadEnd(text);
  return sessionSource(harness).hiddenUserPrefixes.some((prefix) => text.startsWith(prefix, start));
}

/** The index of text's first character that is not one of the HIDDEN_LEAD characters. Pure. */
function leadEnd(text: string): number {
  let start = 0;
  while (start < text.length && HIDDEN_LEAD.includes(text.charAt(start))) start++;
  return start;
}

/** text without the HIDDEN_LEAD characters at its start and its end. Pure. */
function leadTrimmed(text: string): string {
  let end = text.length;
  while (end > 0 && HIDDEN_LEAD.includes(text.charAt(end - 1))) end--;
  return text.slice(Math.min(leadEnd(text), end), end);
}

/**
 * The origin of a user entry of harness with this text that no person typed, as its row tells it from the text
 * (SessionSource.userOrigins), or null: a person's words, a row that tells none, or an id no row has. The JavaScript
 * form of shownOriginSql in sessions.ts, which calls it on the texts it tests. Pure.
 */
export function userOriginOf(harness: string, text: string): EntryOrigin | null {
  const rules = BY_ID.get(harness)?.userOrigins ?? null;
  if (rules === null) return null;
  const start = leadEnd(text);
  return rules.starts.some((prefix) => text.startsWith(prefix, start)) ? rules.of(text) : null;
}

/** The markers Claude Code writes as a user entry when the person stops a request, each the whole entry. */
const CLAUDE_INTERRUPTS: ReadonlySet<string> = new Set([
  "[Request interrupted by user]",
  "[Request interrupted by user for tool use]",
]);

/**
 * A Claude Code user entry's origin from its text: task-notification for a task notification (taskNotificationOf),
 * agent-message for a message another session sent (`Another Claude session sent a message:`, then the agent-message
 * tag on the next line), interrupt for an interrupt marker that is the whole entry (CLAUDE_INTERRUPTS, HIDDEN_LEAD
 * characters around it aside), so words quoting one stay the person's; else null. Pure.
 */
function claudeOrigin(text: string): EntryOrigin | null {
  if (taskNotificationOf("claude", "user", text) !== null) return "task-notification";
  if (/^Another Claude session sent a message:\r?\n<agent-message[\s>]/u.test(text.slice(leadEnd(text))))
    return "agent-message";
  return CLAUDE_INTERRUPTS.has(leadTrimmed(text)) ? "interrupt" : null;
}

/**
 * A Codex user entry's origin from its text: task-notification for a subagent notification (the subagent_notification
 * tag followed by a line break or its JSON object), interrupt for a turn_aborted marker (the tag alone, or followed by
 * a line break); else null. Pure.
 */
function codexOrigin(text: string): EntryOrigin | null {
  const head = text.slice(leadEnd(text));
  if (/^<subagent_notification>(?:\r?\n|\{)/u.test(head)) return "task-notification";
  return /^<turn_aborted>(?:\r?\n|$)/u.test(head) || leadTrimmed(text) === "<turn_aborted>" ? "interrupt" : null;
}

/**
 * A dsh user entry's origin from its text, for a copy kept without the origin its parse writes (rev 2 and a gone
 * source): task-notification for a child's settled notice (`Background subagent <name> finished`, failed, stopped,
 * cancelled or canceled); else null, since an agent's or a teammate's message has no fixed wording. Pure.
 */
function dshOrigin(text: string): EntryOrigin | null {
  return /^Background subagent \S+ (?:finished|failed|stopped|cancelled|canceled)\b/u.test(text.slice(leadEnd(text)))
    ? "task-notification"
    : null;
}

/** What a Claude Code task notification reports (taskNotificationOf); each part is null when it has none. */
export type TaskNotification = {
  /**
   * The task-id element of the head: for a subagent its agent id, which its own session's links record (agentId),
   * for a background command an id of the command that names no session.
   */
  taskId: string | null;
  summary: string | null;
  status: string | null;
  error: string | null;
  /** The result element's text; one the 32 KB retention cut (MESSAGE_INDEX_BYTES) left unclosed runs to the end. */
  result: string | null;
};

/**
 * The head Claude Code writes at the start of every task notification: the opening tag on its own line, then one
 * element per line, from the task id to the summary. An element runs to its own closing tag at the end of its line,
 * so its text may hold markup: a summary repeats the description a model wrote for its task, which may name a tag.
 */
const NOTIFICATION_HEAD =
  /^<task-notification>\n(?:<(task-id|tool-use-id|task-type|output-file|status|summary)>[^\n]*<\/\1>(?:\n|$))+/u;

/**
 * The parts of a task notification: the user entry Claude Code writes into a session when a subagent or a background
 * command ends. null for any other entry: another harness or role, a
 * text that does not start (after the HIDDEN_LEAD characters hidesUserText skips) with NOTIFICATION_HEAD, so a
 * notification quoted after other words or inside a code fence is none, or a head with neither summary nor status.
 * The closing tag is not required, since the retention cut can remove it. taskId, summary and status are the first
 * such elements of the head, in any order. After it, result is the first result element that starts a line, up to its
 * last closing tag, and error the first error element that starts a line before the result: the result is the
 * agent's own text and may quote such tags. Empty parts are null. Pure.
 */
export function taskNotificationOf(harness: string, role: string, text: string): TaskNotification | null {
  if (harness !== "claude" || role !== "user") return null;
  const start = leadEnd(text);
  if (!text.startsWith("<task-notification>", start)) return null;
  const head = NOTIFICATION_HEAD.exec(text.slice(start))?.[0];
  if (head === undefined) return null;
  // Each line of the head after the opening tag is one whole element, so a line that opens one ends with its close.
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
  /** The text of the element name that starts a line in within, up to close (to the end without one after it). */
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

/** Absolute session directories by id, one per row. */
export type SessionRoots = Readonly<Record<Harness, string>>;

/** Maximum bytes per line. Count longer lines as huge without buffering them. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;

/** Index only the first 32 KB of each user or assistant message. */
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

/**
 * Retain a tool call, rendered on one line as tool name and arguments, up to 2 KB. A read that opens the source for
 * tool results renders it again from its line, whole.
 */
export const TOOL_CALL_BYTES = 2 * 1024;

/** Maximum UTF-8 bytes in the title taken from user text. */
export const TITLE_BYTES = 200;

/** Bound directory traversal so a misconfigured root cannot make sync unbounded. */
const MAX_DIR_ENTRIES = 200_000;
const MAX_DEPTH = 6;

/** File read chunk size in bytes. */
const CHUNK_BYTES = 1024 * 1024;

/**
 * What a program that compresses its session files (LineReader.compression) adds to the name of a finished one:
 * `<name>.jsonl` becomes `<name>.jsonl.zst`.
 */
const ZSTD_EXTENSION = ".zst";
const COMPRESSED_SUFFIX = `.jsonl${ZSTD_EXTENSION}`;

/** Whether path names a compressed session file (LineReader.compression). */
function compressedPath(path: string): boolean {
  return path.endsWith(COMPRESSED_SUFFIX);
}

/**
 * Where the positions of a line file's lines end: the size of a plain file, and no position for a compressed one, whose
 * size is its version and bounds nothing of the decompressed lines.
 */
function linePositionsEnd(path: string, size: number): number {
  return compressedPath(path) ? Number.POSITIVE_INFINITY : size;
}

// ---------------------------------------------------------------------------
// Directories
// ---------------------------------------------------------------------------

/** A program's directory as harnessHome gives it. */
type HarnessHome = { readonly path: string; readonly known: boolean };

/**
 * The directory where harness's program keeps its files: the one its row's variable names in env, read by the row's
 * reading (the program's own rules), or `<homeDir>/<home…>` when the variable is unset or empty, or a value the
 * program takes as unset. known is false when the program would resolve the value against its own working directory,
 * which no other process can know; path is then what session collection has always used for such a value (a leading
 * `~` or `~/` expanded, the rest resolved against homeDir), and nothing is to be written there. A known value is
 * returned as the program's reading gives it (its own expansions only), not normalised: a `..` stays for the file
 * system to resolve after a symbolic link, and on Windows a value rooted without a drive stays without one, as the
 * installer always passed them on. platform's path rules, which default to this process's, decide what is absolute;
 * homeDir must be absolute under them. Throws InternalError for an id no row has (sessionSource). Pure; checks no
 * directory.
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
 * Every row's session directory, keyed by id in table order: harnessHome's path and the row's leaf, or the directory
 * the row's directory variable names, read the same way, when that is set. Collection reads a directory whether or
 * not harnessHome knows it. The normalisation is sessionRoots' own, as collection has always read these values: each
 * directory is resolved against homeDir by platform's path rules (a `..` taken lexically, a value rooted without a
 * drive put on homeDir's drive), which harnessHome does not do. platform defaults to this process's. Pure; does not
 * check whether any root exists.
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

/** The path module of platform: win32's rules for `win32`, POSIX's for every other. */
function pathOf(platform: string): PathRules {
  return platform === "win32" ? win32 : posix;
}

/**
 * A variable's value read by reading under homeDir (harnessHome): null when it is unset, empty or what the reading
 * takes as unset; known when the reading gives an absolute path, which is returned as it is (sessionRoots normalises
 * it for collection); otherwise the value as collection has always read it, resolved against homeDir. Pure.
 */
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

/**
 * value when it is `~` (homeDir) or `~` and one of separators followed by a path under homeDir; null for any other
 * value. Pure.
 */
function underTilde(value: string, homeDir: string, path: PathRules, separators: string): string | null {
  if (value === "~") return homeDir;
  if (value.length < 2 || value.charAt(0) !== "~" || !separators.includes(value.charAt(1))) return null;
  return path.join(homeDir, value.slice(2));
}

/**
 * Claude Code's CLAUDE_CONFIG_DIR, as agent-whisker has always read it (Claude Code's own rules beyond taking the
 * value were not read): `~` and `~/` expand, the rest is kept. Pure.
 */
function claudeReading(value: string, homeDir: string, path: PathRules): string {
  return underTilde(value, homeDir, path, "/") ?? value;
}

/**
 * Codex's CODEX_HOME (codex-rs/utils/home-dir): the value as given, with nothing expanded, so `~/x` is a relative
 * value Codex resolves against its working directory. Codex requires the directory to exist; that is not checked.
 * Pure.
 */
function codexReading(value: string): string {
  return value;
}

/** Git Bash's, WSL's and Cygwin's spellings of a Windows drive, `/c/…`, `/mnt/c/…`, `/cygdrive/c/…`, as pi reads them. */
const DRIVE_FORM = /^\/(?:mnt\/|cygdrive\/)?([A-Za-z])(?:\/(.*))?$/u;

/**
 * pi's PI_CODING_AGENT_DIR and PI_CODING_AGENT_SESSION_DIR (its config.js and utils/paths.js): a `file://` URL is its
 * path on every system; `~` and `~/` expand, and on Windows `~\` too; on Windows a drive form (DRIVE_FORM) is `C:\…`
 * unless the value holds a backslash. A URL pi could not turn into a path either is kept, which makes it relative. Pure.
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

/**
 * dsh's DSH_HOME (dsh-home-paths): a value that is blank after trimming is unset; `~`, `~/` and `~\` expand on every
 * system, the rest is kept. Pure.
 */
function dshReading(value: string, homeDir: string, path: PathRules): string | null {
  if (value.trim() === "") return null;
  return underTilde(value, homeDir, path, "/\\") ?? value;
}

/** A listed session file: absolute path, slash-separated path relative to its root, and its version. */
export type SessionFile = SourceVersion & { path: string; rel: string };

/** Return whether the path is an accessible directory. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    // An inaccessible root is treated as absent so sync can skip this harness.
    return false;
  }
}

/**
 * List the session files under a harness root by path, as its row's reader finds them: for a line reader, regular
 * .jsonl files whose names start with its fileNamePrefix, at most six levels deep, and for a row whose program compresses
 * them (compression) the .jsonl.zst files too, whose rel is that of the .jsonl file they replaced (without `.zst`),
 * so that the session keeps its id, and which are left out where the .jsonl file is there too; for a record reader, the regular
 * files of its directories whose names have its suffix, with the version its stamp gives. Do not follow symlinks.
 * Inspect at most 200,000 entries. Return an empty list for an absent root. Ignore entries that disappear during
 * listing (ENOENT or ENOTDIR); propagate other filesystem errors. Read-only.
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

/** A framed reader's session files (listSessionFiles) with the versions its stamp gives, sorted by path. */
function listFramedFiles(files: FramedFiles, root: string): SessionFile[] {
  const found: SessionFile[] = [];
  for (const { path, rel } of files.list(root, MAX_DIR_ENTRIES)) {
    const version = files.stamp(path);
    if (version !== null) found.push({ path, rel, ...version });
  }
  return found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A record reader's session files (listSessionFiles), sorted by path. */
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

/**
 * What harness's reader finds under root and does not read, as phrases with counts (a framed reader's unread: dsh's
 * session directories in another format, plain lines, a SQLite store); empty for a row whose reader reads every file it
 * lists. For doctor's sessions row. Read-only; looks at most at 200,000 directory entries.
 */
export function unreadSessions(harness: Harness, root: string): string[] {
  const reader = sessionSource(harness).reader;
  return reader.kind === "framed" ? reader.files.unread(root, MAX_DIR_ENTRIES) : [];
}

/**
 * The version of harness's session file at path as its row's reader states it (for a line reader, the file's size and
 * modification time; for a record reader, its stamp), or null when no regular file is there (ENOENT, ENOTDIR).
 * Propagates other filesystem errors of a line file. Read-only.
 */
export function sourceVersion(harness: Harness, path: string): SourceVersion | null {
  const reader = sessionSource(harness).reader;
  if (reader.kind === "framed") return reader.files.stamp(path);
  return reader.kind === "records" ? reader.stamp(path) : statVersion(path);
}

/**
 * Whether a session file is at path: under every reader a session is one regular file, so presence needs no row.
 * Propagates filesystem errors other than ENOENT and ENOTDIR. Read-only.
 */
export function sourcePresent(path: string): boolean {
  return statVersion(path) !== null;
}

/** The size and modification time of the regular file at path, or null when none is there (ENOENT, ENOTDIR). */
function statVersion(path: string): SourceVersion | null {
  try {
    const info = statSync(path);
    return info.isFile() ? { size: info.size, mtimeUs: mtimeUs(info.mtimeMs) } : null;
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

/**
 * Derive a stable ID from the harness and first 16 hex digits of SHA-256 of the
 * relative path. Rebuilding the index does not change it. Native IDs can be
 * shared by Claude subagents and parents or by duplicate source files.
 */
export function sessionIdOf(harness: Harness, rel: string): string {
  return `${harness}-${createHash("sha256").update(rel, "utf8").digest("hex").slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Streaming lines
// ---------------------------------------------------------------------------

/**
 * Where a line file's bytes come from: read up to length bytes at position into buffer and return how many, 0 at the
 * end of the file. A file on disk (fileBytes) takes any position; a compressed one (zstdBytes) is read forward.
 */
type ByteSource = (buffer: Buffer, position: number, length: number) => number;

/** The bytes of the open file fd, read by position. */
const fileBytes =
  (fd: number): ByteSource =>
  (buffer, position, length) =>
    readSync(fd, buffer, 0, length, position);

/**
 * The decompressed bytes of the open Zstandard file fd, whose first size bytes are the version read, and the reader
 * that stops its stream. The stream starts with the first read and goes forward only (a read at the position after the
 * last one it gave, as a scan reads); a read at another position starts it again and decompresses up to there. Reading
 * throws ZstdError for a file that is damaged or cut short.
 */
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
 * Read [start, end) from source and call onLine for every newline-terminated line
 * with its bytes (null if oversized), offset, and length excluding the newline.
 * Do not buffer oversized lines or emit an unfinished final line. Stop if
 * onLine returns true or the file shrinks. Return the end offset after the last
 * emitted newline, or start if none.
 *
 * If prefix is supplied, advance its hash through exactly the returned offset,
 * not any unfinished bytes, so a later read can verify the parsed prefix.
 * Read-only; work is bounded by end - start.
 */
function forEachLine(
  source: ByteSource,
  start: number,
  end: number,
  onLine: (line: Buffer | null, offset: number, bytes: number) => boolean | undefined,
  prefix?: { hash: Hash },
): number {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  // done covers bytes through lineStart; tail includes the unfinished fragment
  // after that offset. Copy at most once per chunk.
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

/**
 * Return the undigested SHA-256 Hash of the first bytes bytes of source, or null if
 * the file is shorter. Read-only; work is bounded by the requested length.
 */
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

/**
 * Parse a line as a JSON object, or return null for invalid JSON or non-objects.
 * Decode bytes as UTF-8 with replacement. Accept predecoded strings so large
 * lines need not be decoded twice.
 */
function parseObject(line: Buffer | string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(typeof line === "string" ? line : line.toString("utf8"));
    return isRecord(value) ? value : null;
  } catch {
    // Treat an unparseable line as absent; the caller counts it as bad.
    return null;
  }
}

// ---------------------------------------------------------------------------
// Reading a session file
// ---------------------------------------------------------------------------

/**
 * A session file open through its row's reader: the one interface every scan uses (full parse, resume, tool results
 * read back). A position is where a record starts, as an entry records it (ParsedEntry.lineStart): for a line file,
 * the line's byte offset; for a record file, the record's key. Read-only; close it when done.
 */
type Reading = {
  /** The version open, as a sync records it. */
  readonly version: SourceVersion;
  /** The modification time of the version open in milliseconds: the time of an entry before any record gave one. */
  readonly mtimeMs: number;
  /** What the program's own index says (RecordFile.facts); a line file has no index: all null, false and empty. */
  readonly facts: Omit<RecordFacts, "nativeId"> & { nativeId: string | null };
  /**
   * A fingerprint of the records before end, which a sync stores to resume there; "", which no stored one equals, when
   * the file ends before end. A line file's is the SHA-256 of its bytes before end, kept running so that asking at the
   * start of a scan and again at the position it returns reads those bytes once.
   */
  prefix(end: number): string;
  /**
   * Hand the records in [start, end), in order, to each with their positions, their lengths in bytes (a line's, without
   * its newline) and the reader's verdicts; each returning true stops. Return the position after the last record
   * handed: an unfinished last record (a line without its newline) is held back. Never reads past the version open.
   */
  records(start: number, end: number, each: EachRecord): number;
  /** The links found so far: those of the path (LineReader.links(rel)) merged with those of every record handed. */
  links(): SessionLinks;
  /** Whether the file open is still a regular file of that version, and no read of it failed. */
  matches(version: SourceVersion): boolean;
  /**
   * Whether what was read is the version open, whole: a record file's stamp did not change while it was read and no
   * read failed; a line file is read only up to the size it had when opened, so always.
   */
  settled(): boolean;
  close(): void;
};

/**
 * Receives one record of a scan (Reading.records), with reduced true for a record its program shrank in place;
 * returning true stops the scan.
 */
type EachRecord = (position: number, bytes: number, verdict: ScanVerdict, reduced: boolean) => boolean | undefined;

/** A reader's verdict on one record: a line's (LineVerdict), or huge for a line over MAX_LINE_BYTES, which is not read. */
type ScanVerdict = LineVerdict | { status: "huge" };

const HUGE: ScanVerdict = { status: "huge" };

/** The facts of a line file, which has no index of its own. */
const NO_FACTS: Reading["facts"] = { title: null, cwd: null, nativeId: null, subagent: false, links: {} };

/**
 * Open source's session file at path (rel relative to its root) through the row's reader, or return null when it is
 * gone (ENOENT) or, for a record file, cannot be read this round. now is passed to a record reader (RecordReader.open).
 * Propagates other filesystem errors of a line file. Read-only.
 */
function openReading(source: SessionSource, path: string, rel: string, now: number): Reading | null {
  const reader = source.reader;
  if (reader.kind === "framed") return openFramed(reader, path, rel);
  return reader.kind === "records" ? openRecords(reader, path, rel, now) : openLines(reader, path, rel);
}

/**
 * The verdict on one complete line of a line or framed file, through the row's line parser, with its links merged into
 * links.found; null for a blank line, which is no record. A line that is not a JSON object is bad. Pure apart from links.
 */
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

/**
 * A framed file open as a Reading at the version it has when opened; null when it is gone. A line over MAX_LINE_BYTES is
 * huge and not parsed. Propagates filesystem errors.
 */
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

/**
 * A record file open as a Reading at the version its stamp gives before it is opened; null when there is none or the
 * reader cannot open it this round. A failed read makes matches and settled false.
 */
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
 * A line file open as a Reading, at the version fstat gives at open; null when it is gone (ENOENT). A blank line is
 * no record; a line that is not a JSON object is bad. A compressed file (compressedPath) is read as its decompressed
 * lines are, by their positions and to the end of the stream, and one that is damaged or cut short (ZstdError) makes
 * matches and settled false, as a record file whose read failed does. Propagates other filesystem errors.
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

// ---------------------------------------------------------------------------
// Decoding one line
// ---------------------------------------------------------------------------

/** The latest title of each kind a parsed prefix holds (SourceTitle), without the cleared ones. */
export type SourceTitles = { user?: string; generated?: string };

const UNKNOWN: LineVerdict = { status: "unknown" };
const BAD: LineVerdict = { status: "bad" };

/**
 * A recognized line. Items without text are dropped, except results: a read matches a result without text (an image,
 * or a command that printed nothing) to its call, which then stops waiting for one, and does not show it.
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

/**
 * A title a source gives, as it is kept: token shapes redacted (redactTokens) before whitespace is collapsed and the
 * text cut to TITLE_BYTES, so a cut never leaves part of a token. Pure.
 */
function storedTitle(text: string): string {
  return clipBytes(redactTokens(text).replace(/\s+/gu, " ").trim(), TITLE_BYTES);
}

/** A title line's verdict: its text when the field is a string, else bad (a known type without its field). Pure. */
function titled(value: Record<string, unknown>, kind: SourceTitle["kind"], text: unknown, facts = {}): LineVerdict {
  return typeof text === "string" ? ok(value, [], { ...facts, title: { kind, text } }) : BAD;
}

/**
 * A summary item from a string or joined text blocks, or null for other content; since 2, the revision with which the
 * three rows that have summaries began keeping them. Pure.
 */
function summaryOf(content: unknown): LineItem | null {
  const text = typeof content === "string" ? content : Array.isArray(content) ? resultText(content) : null;
  return text === null ? null : { kind: "summary", text, since: 2 };
}

// Recognized but unindexed Claude Code types. Other non-message types are unknown. api-request-route, data-flow-records,
// agent-setting and worktree-state are bookkeeping of the program's own: which route and kind of credential a request
// took, the trail of what data a response listed, which --agent a session runs as, and the git worktree it entered.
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
 * The deliveries Claude Code makes into a session at work that are kept, by the kind of origin they name: the origin of
 * the user entry each becomes (null for the person's own words). A kind that is not here is not kept: auto-continuation,
 * which only tells the agent that its usage limit reset, or one a later version adds.
 */
const CLAUDE_DELIVERIES: ReadonlyMap<string, LineItem["origin"] | null> = new Map([
  ["human", null],
  ["peer", "agent-message"],
  ["coordinator", "agent-message"],
  ["task-notification", "task-notification"],
]);

/** The kind of origin a queued command (attachment/queued_command) is when it names none: its commandMode says. */
const CLAUDE_QUEUED_MODES: ReadonlyMap<string, string> = new Map([
  ["prompt", "human"],
  ["task-notification", "task-notification"],
]);

/** The kind of origin a delivery names: the `kind` of its origin field, or the field itself when it is a string. Pure. */
function deliveryKind(origin: unknown): string | undefined {
  const kind = isRecord(origin) ? origin.kind : origin;
  return typeof kind === "string" ? kind : undefined;
}

/**
 * The user item of a delivery of this content and origin kind (CLAUDE_DELIVERIES): its text is a string, or the text
 * blocks of a list joined by newlines. No item for a kind that is no one's words, and null (bad, as any known line
 * without its field) for content of a kept kind that holds no text field. The item arrived mid-turn (LineItem.arrived)
 * and began with revision 4 of the row (LineItem.since). Pure.
 */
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
 * Interpret Claude Code user and assistant messages. For user content, emit text
 * and separate tool results, ignoring images and harness-injected meta messages; a
 * compact-summary message (isCompactSummary) is the program's summary. For assistants,
 * join adjacent text and keep tool_use calls; drop reasoning. What the program delivers to a session at work
 * (CLAUDE_DELIVERIES) is a user entry of its origin: a queued_command attachment (the person's prompt typed while the
 * agent was busy, a task notification, a message from another session or from a coordinator) and an isMeta user line
 * that names an origin of another's words; every other attachment and isMeta line is dropped. A custom-title line is
 * the user's title, an ai-title line the generated one. Extract timestamp, cwd,
 * sessionId, and isSidechain as available. CLAUDE_IGNORED lists other recognized types.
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

/**
 * Claude Code content blocks: text, tool_use with id, name and input, and tool_result
 * with tool_use_id, is_error and a string or an array of text blocks.
 */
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
 * Whether a Codex tool output failed. Codex records no mark: a command's output opens with a header of lines up to
 * `Output:` (codex-rs tools/context.rs), one of them `Process exited with code N`, and a script's (code mode) first text
 * block starts `Script failed` or `Script completed`. So a failure is a header exit code other than 0, or a first text
 * block starting `Script failed`. Pure.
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

/**
 * Exclude the environment and AGENTS.md text that Codex injects as user
 * messages so their shared words do not match every session.
 */
const CODEX_INJECTED_PREFIXES = ["<environment_context>", "# AGENTS.md instructions"];

/**
 * Interpret Codex JSONL. session_meta provides the native session ID and cwd;
 * parent_thread_id marks a child. turn_context may provide cwd.
 * In response_item, emit user input_text unless injected, and assistant
 * output_text. Ignore system and developer messages. Convert function_call,
 * custom_tool_call, and local_shell_call to tool calls, and web_search_call to the
 * call `web_search <action>` (its results are not in the file); _output items are results.
 * Calls and results carry their call_id; a result's failure is read from its text (codexFailed).
 * A compacted line's message is the program's summary when it is a nonempty string; its
 * replacement_history copies earlier items and is never kept.
 * See CODEX_IGNORED and CODEX_IGNORED_ITEMS for other recognized forms.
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
 * Interpret pi JSONL (pi's docs/session-format.md). The session header provides native ID and cwd. Emit user
 * text, assistant text and toolCall blocks (with their id), and toolResult messages
 * (with toolCallId and isError). Ignore images and reasoning. A bashExecution message
 * emits a bash call and output, without ids. The summary of a compaction or branch_summary
 * line is the program's summary; a session_info line's name is the user's title, an empty
 * one clearing it as pi does. Read branches in file order without following parentId separately.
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

// dsh event types that are known and give no entry (dsh's docs/persistence-catalog.md): turn and step boundaries,
// requests, policies, approvals, plans, teams, subagent records and the rest. tool/call repeats a call the assistant
// message holds; assistant/attempt is an attempt that committed nothing.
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
 * The source kinds of a dsh user/message that carry a person's or an agent's words: typed (also through the Web and the
 * SDK), the person's answer to a question tool, another agent's message (a child's task included), a teammate's
 * message, and dsh's notice that a child ended with the child's closing text. Every other kind is context dsh injected.
 */
const DSH_SAID: ReadonlySet<string> = new Set([
  "user",
  "user-question-reply",
  "agent-message",
  "team-message",
  "subagent-settled",
]);

/**
 * The origin of a user entry of a DSH_SAID kind that no person typed: an agent's or a teammate's message, and a child's
 * settled notice, which reports what it did as a Claude Code task notification does.
 */
const DSH_ORIGINS: ReadonlyMap<string, NonNullable<LineItem["origin"]>> = new Map([
  ["agent-message", "agent-message"],
  ["team-message", "agent-message"],
  ["subagent-settled", "task-notification"],
]);

/** dsh content blocks: text, and tool-call with id, name and its arguments as the model wrote them. */
const DSH_BLOCKS: BlockKinds = {
  text: "text",
  toolCall: "tool-call",
  toolName: "name",
  toolArgs: "arguments",
  toolId: "id",
  toolResult: null,
};

/** A dsh event's time: epoch milliseconds a Date holds, else none (the entry takes the time before it). Pure. */
function dshTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : undefined;
}

/**
 * Interpret one line of a dsh session file, generation 4. The
 * header gives native id, cwd and the subagent flag. A user/message whose source kind is in DSH_SAID is a user entry;
 * assistant/message gives its text and tool calls (reasoning and the stream are not read); tool/result and a PTC
 * sub-call (tool/ptc-dispatch) give results with their failure mark; compaction/summary is the program's summary;
 * session/title the title, a user's rename as the user's. An event with a surfaceOp other than append replaces what came
 * before and gives nothing. DSH_IGNORED lists the other known types; any other is unknown.
 */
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

/** The dsh event types dshLine reads: a line of one without its data is bad, not unknown. */
const DSH_MAPPED: ReadonlySet<string> = new Set([
  "user/message",
  "assistant/message",
  "tool/result",
  "tool/ptc-dispatch",
  "compaction/summary",
  "session/title",
]);

/** dsh links: the parent named by a subagent's header (origin subagent); an ordinary fork links nothing. Pure. */
function dshLinks(_rel: string, value?: Record<string, unknown>): SessionLinks {
  if (value?.type !== "session" || value.origin !== "subagent") return {};
  const parent = nonEmpty(value.parentSession);
  return parent ? { parentNativeId: parent } : {};
}

/**
 * pi content blocks: text and toolCall with id, name and arguments.
 * Tool results are separate toolResult messages.
 */
const PI_BLOCKS: BlockKinds = {
  text: "text",
  toolCall: "toolCall",
  toolName: "name",
  toolArgs: "arguments",
  toolId: "id",
  toolResult: null,
};

/**
 * Harness block names and field mappings for text, tool calls with the field holding their id, and optional tool
 * results with the fields holding the id of their call and their error mark.
 */
type BlockKinds = {
  text: string;
  toolCall: string;
  toolName: string;
  toolArgs: string;
  toolId: string;
  toolResult: { type: string; id: string; error: string } | null;
};

/**
 * Emit message items in block order. Join adjacent text blocks with newlines;
 * tool calls and results emit separate items. Ignore other blocks. A string
 * emits one message. Return null for content that is neither a string nor an array.
 */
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

/**
 * Render a tool call as one line. Collapse whitespace in string arguments;
 * JSON-encode other arguments without formatting. The caller truncates output.
 * id is the call's id when it is a nonempty string.
 */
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

/** A tool result from its content (resultText), the id of its call when a nonempty string, and its error mark. */
function result(content: unknown, id: unknown, error: boolean): LineItem {
  const call = nonEmpty(id);
  return {
    kind: "result",
    text: resultText(content),
    ...(call === null ? {} : { id: call }),
    ...(error ? { error: true as const } : {}),
  };
}

/** Render a tool result from a string, joined text blocks, a content field, or JSON. */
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

/** The pattern body with flags, matching only where body starts at TOKEN_START. */
function tokenShape(body: RegExp, flags = "g"): RegExp {
  return new RegExp(TOKEN_START + body.source, flags);
}

/**
 * Known token shapes, by name: OpenAI-style `sk-` keys; GitHub `ghp_`, `gho_`, `ghu_`, `ghs_` and `ghr_` tokens and
 * `github_pat_` tokens; npm `npm_` tokens; Stripe `sk_live_` and `rk_live_` keys; Slack `xox?-` tokens (not `xoxo-`);
 * AWS `AKIA` key ids; Google `AIza` keys; PEM private-key blocks (to their END line, or to the end of the text when it
 * has none); and the token after `Bearer`. Each needs its prefix at TOKEN_START and a body of the length and characters
 * those tokens have; `sk-` and `Bearer` bodies also need a digit, so kebab-case words and prose stay. A plain hex hash
 * or UUID matches none. No entropy guess, so a shape without a fixed prefix (an AWS secret key, a password, a JWT) is
 * not one. The digit lookahead of `sk-` is bounded, else a long run of `sk-` takes quadratic time.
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

/**
 * text with every match of TOKEN_SHAPES replaced by `[redacted]` (after `Bearer`, only the token). counts, when given,
 * gains the number of matches of each shape that matched, by name. Retention applies it to every text it keeps (each
 * entry, whatever its role, and each title a source gives), and a session read to every text it takes from a source
 * file. Pure apart from counts.
 */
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

/** Serialize as JSON; return an empty string if serialization fails. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    // If arguments cannot be rendered, index the tool name alone.
    return "";
  }
}

// ---------------------------------------------------------------------------
// File parsing
// ---------------------------------------------------------------------------

/**
 * What an entry is when it is not what the conversation said (entries.origin; null for that): summary, the agent
 * program's own condensation of the conversation before it (role assistant); result and result-error, a kept excerpt
 * of a web lookup's or a failed tool result (role tool); and on a user entry no person typed: task-notification, a
 * program's notice that a subagent or background task ended; agent-message, a message another agent sent; interrupt,
 * the program's marker that the person stopped a request. dsh's parse stores the user origins (dshLine), and Claude
 * Code's, from revision 4, those of what the program delivers to a session at work (claudeLine); the other Claude Code
 * user entries and Codex's are read from the text when shown (userOriginOf), never stored.
 */
export type EntryOrigin = "summary" | "result" | "result-error" | "task-notification" | "agent-message" | "interrupt";

/**
 * Retained entry with role, origin, timestamp in milliseconds, source line range, its position among the entries of
 * its line, and truncated text with a cut flag. since is the revision of its source row (SessionSource.rev) that
 * introduced its kind of entry: 1 for user and assistant messages and tool calls; 2 for summaries, kept results and
 * Codex web searches. It is held in memory only, never stored, and decides only whether a full parse may replace a
 * retained copy of a lower revision.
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

/** Session parsed from one file, with at least one retained entry. */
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

/**
 * Claude Code links: the parent session and agent id of a `<parent>/subagents/agent-<agent>.jsonl` path, else the
 * sessionId of an isSidechain line and its agentId. The path wins over the line. Pure.
 */
function claudeLinks(rel: string, value?: Record<string, unknown>): SessionLinks {
  const path = /(?:^|\/)([^/]+)\/subagents\/agent-([^/]+)\.jsonl$/u.exec(rel);
  const parent = path?.[1] ?? (value?.isSidechain === true ? nonEmpty(value.sessionId) : null);
  const agent = path?.[2] ?? nonEmpty(value?.agentId);
  return { ...(parent ? { parentNativeId: parent } : {}), ...(agent ? { agentId: agent } : {}) };
}

/** Codex links: the parent_thread_id of a session_meta line; the path says nothing. Pure. */
function codexLinks(_rel: string, value?: Record<string, unknown>): SessionLinks {
  if (value?.type !== "session_meta" || !isRecord(value.payload)) return {};
  const parent = nonEmpty(value.payload.parent_thread_id);
  return parent ? { parentNativeId: parent } : {};
}

/** Counts of skipped lines by unknown, bad, or oversized reason. */
export type SkippedLines = { unknown: number; bad: number; huge: number };

/**
 * File parse result: size, mtime, parsed offset, skip counts, and a session or
 * null. sha256 covers the parsed prefix and lastTs is the latest line time
 * there, or null. titles are the source's titles in that prefix, for its checkpoint.
 * If any entry used mtime instead, or a web lookup still waits for its result at the
 * end of the prefix (pending), reparse rather than resume: mtime can change and alter
 * those timestamps, and a resumed parse would not know the call its result belongs to.
 * reduced lists, ascending, the positions of records the program reduced in place (RecordVerdict), where a sync keeps
 * what is retained; empty for a line source.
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
 * Running parse state: latest record time, first cwd and native ID, subagent flag, the source's latest title of each
 * kind, and the ids of the web-lookup calls whose results have not come yet (cleared by a user entry, after which no
 * result of an earlier call comes).
 */
type RunningState = {
  lastTs: number | null;
  cwd: string | null;
  nativeId: string | null;
  subagent: boolean;
  titles: SourceTitles;
  waiting: Set<string>;
};

/**
 * Resume checkpoint from the prior parse: parsed offset, size, prefix hash, last
 * timestamp, retained cwd and native ID (null if absent), subagent status, and the
 * source's titles in the parsed prefix.
 */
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

/**
 * Resume result with new size, mtime, offset, and digest. Counts and entries cover
 * only the suffix; entry offsets are absolute. Keep the first cwd and native ID (a record source's index gives them
 * first), merge new links with path-derived links, and carry the titles on from the checkpoint (a record source's are
 * its index's alone, as in a full parse).
 */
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
 * Parse one session file read-only, through its row's reader. Use sessionIdOf for id and pass rel relative
 * to the harness root, and now for a record reader (RecordReader.open). Read only the version open (a line file
 * through the size from fstat) and emit complete records. Clip dialogue, summary and call entries to their respective
 * limits; a tool result becomes an entry only as keptEntry says. Timestamp entries from the record, previous record,
 * or mtime. Keep the first cwd and native ID; a record source's index gives them first.
 *
 * Title by titleOf, from the source's titles (a record source's index gives a generated one) and the entries.
 * Detect subagents from metadata or from a path deeper than the row's mainDepth; links come from the reader's links.
 * Return null for a missing file, for a record file that cannot be read this round or changed while it was read, and
 * for a compressed file that is damaged or cut short (a program still writing it); propagate other filesystem errors.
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
 * Resume a session file at the saved position under the same rules as full parsing, through its row's reader: require
 * a matching fingerprint of what lies before it and, for a line file, which only grows, growth; return changed if
 * verification fails so the caller reparses. Hashing the prefix still avoids parsing its records again and rebuilding
 * their entries. A database can get smaller without losing a record, so a record file needs no growth. A compressed file
 * is replaced whole, never appended to, so it is always changed. Read-only.
 * Return null for a missing file and for a record file that cannot be read this round or changed while it was read;
 * propagate other filesystem errors.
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

/**
 * A session file followed read-only for a wait on it. path is the
 * file. version() is its version now as the row's reader states it (sourceVersion: for a record source its database
 * together with its -wal), null once no file is there. entries() is the number of entries its reader makes of the file
 * now, as parseSessionFile counts them: resumed from the previous count when the reader can resume (a line file that
 * only grew; a record file whose earlier records are unchanged), parsed again in full otherwise, and for a line file
 * whose version has not changed since the previous count, that count again without a read. It is null when no file is
 * there or a record file cannot be read this round (busy, or changed while it was read). Both propagate filesystem
 * errors other than a missing file. Neither opens a store or writes a file.
 */
type FollowedFile = { path: string; version(): SourceVersion | null; entries(): number | null };

/**
 * The session file under root whose session id (sessionIdOf) is session, listed as listSessionFiles lists the row's
 * files, followed as FollowedFile says; null when no file there has that id. now gives the time a record reader
 * compares with the file's last change to hold back an unfinished tail. Propagates listSessionFiles' errors.
 */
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

/**
 * Turn the records of reading from start to the end of the version open into entries, mutating state, and count the
 * records skipped by reason. A record's items become entries in order (keptEntry, by source's keptResults), numbered
 * from 0 within the record. Return the position after the last record read (an unfinished one is held back) as
 * parsed, and the positions of reduced records. Read-only.
 */
function scanEntries(
  source: SessionSource,
  reading: Reading,
  start: number,
  state: RunningState,
): { parsed: number; skipped: SkippedLines; usedMtime: boolean; entries: ParsedEntry[]; reduced: number[] } {
  const skipped: SkippedLines = { unknown: 0, bad: 0, huge: 0 };
  const entries: ParsedEntry[] = [];
  const reduced: number[] = [];
  // Store mutable callback flags in an object because TypeScript does not track
  // callback assignments to local variables.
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

/** A title a source's own index gave, as kept (storedTitle); null for none or one of whitespace only. Pure. */
function namedTitleOf(title: string | null): string | null {
  const shown = title === null ? "" : storedTitle(title);
  return shown === "" ? null : shown;
}

/**
 * The titles a reading's facts give: a record source's own index names a title it generated (namedTitleOf); a line
 * file's facts name none. Pure.
 */
function titlesOf(facts: Reading["facts"]): SourceTitles {
  const named = namedTitleOf(facts.title);
  return named === null ? {} : { generated: named };
}

/**
 * For a record source's session file whose version a sync already holds: what its index says now (title as
 * namedTitleOf gives it), and whether a record from parsed on can be taken now (an unfinished tail held back before,
 * which may since have been left unchanged long enough). null for a line source, whose unchanged file has nothing
 * new, and for a file that cannot be read this round. Read-only.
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
 * For a read that takes text from the source: hand the records in [start, end) of the version of harness's session
 * file at path that a sync retained to each, in order, with their positions, the reader's verdicts and whether the
 * program reduced the record in place (RecordVerdict); each returning true stops. Return "read" when that version was
 * read; "changed" when it is not the one at path, before or after reading (gone, replaced or changed); "busy" when a
 * record file of that version is there but cannot be read now (its program holds it, RecordReader.open), so a later
 * read may succeed. What was handed belongs to no retained version unless the answer is "read". Read-only; propagates
 * filesystem errors other than a missing path (ENOENT, ENOTDIR).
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
  /** The answer for a record file that could not be read whole: busy while its version is still the one kept. */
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

/**
 * The text item would be retained as (keptEntry), redacted: a message's or summary's first MESSAGE_INDEX_BYTES or
 * SUMMARY_INDEX_BYTES, a call's 2 KB, a result's excerpt as a failure's when it failed and as a web lookup's
 * otherwise; null for a result without text or, not failed, without an id. A read compares it with a retained entry's
 * text to tell which item of a source record that entry is. Pure.
 */
export function keptTextOf(source: SessionSource, item: LineItem): string | null {
  return keptEntry(source, item, new Set(item.id === undefined ? [] : [item.id]))?.text ?? null;
}

/**
 * For link backfill: the links of the complete lines in the first MiB of harness's session file at path (its line
 * reader's links, merged in order), stopping at the first that gives a parent. Do not replace dialogue. Return null
 * when the file is gone or is not the one identity names (sourceIdentity), before or after reading, and for a
 * compressed file, whose links come from its full parse. Read-only;
 * propagates other filesystem errors.
 */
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

/**
 * The identity of the regular file at path (device, inode, size, modification and change times), which tells apart
 * replacements that keep size or modification time; null when no regular file is there (ENOENT, ENOTDIR). Propagates
 * other read errors. Read-only.
 */
export function sourceIdentity(path: string): string | null {
  try {
    const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stats?.isFile() ? identityOf(stats) : null;
  } catch (error) {
    if (isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

/** A file's identity from its stats (sourceIdentity). */
function identityOf(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

/**
 * The entry one item of a line becomes, or null for none, updating waiting, the ids of the web-lookup calls whose
 * results have not come yet. Every text is redacted (redactTokens):
 * - user and assistant text up to MESSAGE_INDEX_BYTES, a summary as an assistant entry of origin summary up to
 *   SUMMARY_INDEX_BYTES, a tool call up to TOOL_CALL_BYTES; a user entry that starts a turn clears waiting (one the
 *   program delivered to a session at work, LineItem.arrived, does not), a call to one of the row's webLookups with an
 *   id joins it;
 * - a result with text: a failed one (error) as origin result-error, its first FAILURE_HEAD_BYTES and last
 *   FAILURE_TAIL_BYTES; the result of a waiting call as origin result, its first WEB_RESULT_BYTES; both role tool and
 *   the row's keptResults.since; any other result, none.
 * Text is redacted before it is cut, so a cut never leaves part of a token. cut says the text was shortened.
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
 * The title of a session of harness under the full parse rules: the user's title the source gives (titles.user),
 * else the one the agent program generated (titles.generated), else the first user entry a person typed (no origin,
 * stored or read from its text by userOriginOf) that does not start with `<`, else the first such entry, else the first
 * user entry of another origin that does not start with `<`, else the first of them, so that a subagent whose only
 * user entries are another agent's messages is titled by the first; an entry the source hides (hidesUserText) is never
 * taken, so a session with no other user entry and no title of the source has the empty title. To resume, supply
 * retained and new entries together, with the titles carried on from the checkpoint. Pure.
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

/** The opening and closing tags Claude Code wraps around pasted text, `<pasted_content id="…">` and its end. */
export const PASTED_TAG = /<\/?pasted_content(?:\s[^>]*)?>/gu;

/**
 * A stored title as answers show it: the PASTED_TAG tags dropped and the words inside kept, also the start of such a
 * tag left at the end by the TITLE_BYTES cut, whitespace collapsed again, and `…` after a title as long as that cut
 * leaves one (TITLE_BYTES, or up to three bytes fewer where clipBytes backed off to a character boundary), so a cut title
 * does not read as whole. A shorter title was never cut: it keeps an ending such as `</` and gets no mark. A first user
 * entry of exactly that length is marked too; the stored title does not say whether it was cut. Stored titles keep the
 * tags, so the sessions already retained show the same title without being parsed again. Pure.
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

/** A paste of at least this many UTF-8 bytes is marked with its size in a preview (shownUserText). */
const LARGE_PASTE_BYTES = 1024;

/**
 * One pasted block: the PASTED_TAG opening tag, its text, and its closing tag, which may carry attributes, or the end
 * of the text when the retention cut removed it.
 */
const PASTED_BLOCK = /<pasted_content(?:\s[^>]*)?>([\s\S]*?)(?:<\/pasted_content(?:\s[^>]*)?>|$)/gu;

/** The system-reminder blocks a harness puts before a request, one or more, with an old transcript's `Human:` before. */
const LEADING_REMINDERS = /^\s*(?:(?:Human:\s*)?<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/u;

/**
 * The text a preview shows of a user entry of harness (session_read's outline, a listing's recent, a search excerpt),
 * origin being the entry's as shown (null for a person's words), never the text kept or read whole:
 * - a Codex subagent notification: `Subagent <status> · <its text>` from the JSON object inside the tag (codexNotice);
 * - a message another Claude Code session sent: the report, without the envelope's first line, its agent-message tags
 *   and a `[Subagent hand-back]` line before the report;
 * - otherwise the text without the system-reminder blocks it starts with, when anything follows them, and each pasted
 *   block's tags dropped, its words kept, after `[pasted <n> KB] ` for a paste of LARGE_PASTE_BYTES or more (n rounded
 *   to whole KiB), so a short pasted error reads as it did.
 * Any other role's text is returned as it is. Pure; never throws.
 */
export function shownUserText(harness: string, role: string, origin: string | null, text: string): string {
  if (role !== "user") return text;
  if (origin === "task-notification" && harness === "codex") return codexNotice(text);
  if (origin === "agent-message" && harness === "claude") return agentReport(text);
  const rest = text.replace(LEADING_REMINDERS, "");
  return pastesShown(rest.trim() === "" ? text : rest);
}

/**
 * The system-reminder blocks text starts with (LEADING_REMINDERS), which a preview of a person's request leaves out
 * (shownUserText); "" when it starts with none. Pure.
 */
export function leadingReminders(text: string): string {
  return LEADING_REMINDERS.exec(text)?.[0] ?? "";
}

/**
 * text with each pasted block's tags dropped and its words kept, after `[pasted <n> KB] ` for a paste of
 * LARGE_PASTE_BYTES or more, and any other pasted_content tag dropped: how a preview shows pastes (shownUserText).
 * Pure.
 */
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

/**
 * The report of a message another Claude Code session sent: the text after the agent-message opening tag, without a
 * first line `[Subagent hand-back] … follows:` and the closing tag; when there is no opening tag, the text without a
 * leading Claude envelope line when present, or the text itself. Pure.
 */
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
 * A Codex subagent notification as `Subagent <status> · <text>`: the JSON object inside the tag, its status an object
 * of one key (completed, failed, errored and the like) whose value is the subagent's text, or a string; the text
 * inside the tags, without them, when the object cannot be read (torn by the retention cut, or another shape). Pure;
 * never throws.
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

/** Parse an ISO 8601 timestamp or pi's millisecond number; return null if invalid. */
function timeOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? Math.floor(value) : null;
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Return a nonempty string, or null. */
function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}
