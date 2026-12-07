// The Antigravity session source's record reader: one SQLite database
// per conversation, <install>/conversations/<uuid>.db, whose steps table holds a protobuf payload per step, beside the
// install's conversation_summaries.db, which gives the title, working directory and parent. Only fields whose meaning
// was verified are mapped (the specification says how). Two constraints shape it: it never creates or changes a file
// beside the client's databases (a plain read-only open of a WAL database leaves a -wal and a -shm behind), and it
// never throws (what cannot be read this round is null; an unexpected layout is one unknown record; a step that cannot
// be read is bad, and one over MAX_STEP_BYTES huge, never read).
// Imports from session-files.ts are types only, since session-files.ts holds this reader in its table.

import { createHash, type Hash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mtimeUs, SQLITE_BUSY, sqliteErrcode, statOrNull } from "./db.ts";
import { decodeMessage, type ProtoMessage, textOf, valuesAt } from "./protobuf.ts";
import type {
  LineItem,
  RecordFacts,
  RecordFile,
  RecordReader,
  RecordVerdict,
  SessionLinks,
  SourceVersion,
} from "./session-reader.ts";

/** The install directories below the root: the client, its editor and its command line, each with its own index. */
const INSTALLS = ["antigravity", "antigravity-ide", "antigravity-cli"] as const;

/** The install's own index of its conversations, beside the conversations directory. */
const SUMMARIES = "conversation_summaries.db";

/** How long a database must be unchanged before an unfinished last step is taken as it is. */
const QUIET_MS = 5 * 60 * 1000;

/** Step statuses: finished, finished and reduced in place by the client, failed (with error_details). */
const FINISHED = 3;
const REDUCED = 5;
const FAILED = 7;

/** Step types: what the user typed, the assistant's turn, and a repeat of an earlier user input (not kept). */
const USER = 14;
const ASSISTANT = 15;
const REPEAT = 23;

/**
 * Step types with a name of their own: a message the client injected into the conversation (101) and two markers that
 * hold no content (98, 99). A tool step type that comes without a call (5.4) is the client's own notice (17, an error it
 * met) or its own file view (8), which no tool call made; any other type without one is a layout nobody has seen.
 */
const INJECTED = 101;
const MARKERS: ReadonlySet<number> = new Set([98, 99]);
const CALLLESS: ReadonlySet<number> = new Set([8, 17]);

/**
 * The kinds of injected message (114.3) that are kept, as the origin of the user entry each becomes: a background
 * command's notice that it finished or is still running, and another agent's message, which is the only task prompt of
 * a subagent. The kinds that are known and not kept: hooks' output, the client's reminder to work efficiently, and an
 * idle notice. A step without a kind (a reduced one, or a system notice) holds none either; any other kind is unknown.
 */
const INJECTED_KEPT: ReadonlyMap<string, "task-notification" | "agent-message"> = new Map([
  ["task_notification", "task-notification"],
  ["agent_message", "agent-message"],
]);
const INJECTED_IGNORED: ReadonlySet<string> = new Set([
  "hook_json_PreInvocation",
  "hook_json_SessionStart",
  "work_efficiently_reminder",
  "idle_no_message",
]);

/** The revision of this reader that began keeping injected messages. */
const INJECTED_SINCE = 5;

/** Tool step types: a step's call is in its header, 5.4 (5.4.1 id, 5.4.2 name, 5.4.3 arguments as JSON), if any. */
const TOOL_STEPS: ReadonlySet<number> = new Set([5, 7, 8, 9, 17, 21, 28, 33, 127, 132]);

/** Every step type the reader maps or knows to hold nothing; any other is unknown. */
const KNOWN_STEPS: ReadonlySet<number> = new Set([USER, ASSISTANT, REPEAT, INJECTED, ...MARKERS, ...TOOL_STEPS]);

/**
 * Where a tool step type keeps its output, each path's texts joined by newlines. Type 9 lists a directory, one message
 * per entry at 15.3, whose name is at
 * 15.3.1; type 33 is a web search. The types not listed have none verified.
 */
const OUTPUT_PATHS: ReadonlyMap<number, readonly (readonly number[])[]> = new Map([
  [132, [[140, 2, 1]]],
  [8, [[14, 4]]],
  [
    7,
    [
      [13, 3],
      [13, 4, 3],
    ],
  ],
  [21, [[28, 21, 1]]],
  [5, [[10, 1, 2, 1]]],
  [9, [[15, 3, 1]]],
  [33, [[42, 5]]],
]);

/** The most bytes of a step (payload and error_details) that are read, as the line readers' MAX_LINE_BYTES. */
const MAX_STEP_BYTES = 32 * 1024 * 1024;

/** A step's size in bytes, which SQLite takes from the record header without loading the values. */
const STEP_BYTES = "coalesce(octet_length(step_payload), 0) + coalesce(octet_length(error_details), 0)";

/**
 * The columns of a step this reader uses, in key order, with its size (bytes), and without the payload and
 * error_details of a step over MAX_STEP_BYTES, whose bytes are then never loaded.
 */
const STEPS_SQL = `SELECT idx, step_type, status, step_format, ${STEP_BYTES} AS bytes,
    CASE WHEN ${STEP_BYTES} > ${MAX_STEP_BYTES} THEN NULL ELSE step_payload END AS step_payload,
    CASE WHEN ${STEP_BYTES} > ${MAX_STEP_BYTES} THEN NULL ELSE error_details END AS error_details
  FROM steps WHERE idx >= ? AND idx < ? ORDER BY idx`;

const UNKNOWN: RecordVerdict = { status: "unknown" };
const BAD: RecordVerdict = { status: "bad" };
const HUGE: RecordVerdict = { status: "huge" };

/** The reader of the Antigravity row of SESSION_SOURCES. */
export const ANTIGRAVITY_READER: RecordReader = {
  kind: "records",
  files: { dirs: INSTALLS.map((install) => `${install}/conversations`), suffix: ".db" },
  stamp,
  open,
};

/**
 * The version of a database: the sizes of the file and its -wal together, and the later of their modification times,
 * since a write goes to the -wal and a checkpoint to the file. null when no regular file is at path.
 */
function stamp(path: string): SourceVersion | null {
  const file = statOrNull(path);
  if (file === null || !file.isFile()) return null;
  const wal = statOrNull(`${path}-wal`);
  const log = wal?.isFile() ? wal : null;
  return {
    size: file.size + (log?.size ?? 0),
    mtimeUs: Math.max(mtimeUs(file.mtimeMs), log === null ? 0 : mtimeUs(log.mtimeMs)),
  };
}

/**
 * A connection that reads the database at path without creating or changing a file beside it, or null (busy this
 * round): immutable when its -wal is absent or empty (nothing to read there, and no lock taken); read-only, with the
 * -shm read-only too, when the -wal holds data and a -shm exists; none when the -wal holds data without a -shm, which
 * cannot be read without creating one.
 */
function openQuietly(path: string): DatabaseSync | null {
  const wal = statOrNull(`${path}-wal`);
  const url = pathToFileURL(path);
  if (wal === null || wal.size === 0) url.searchParams.set("immutable", "1");
  else if (statOrNull(`${path}-shm`) !== null) {
    url.searchParams.set("mode", "ro");
    url.searchParams.set("readonly_shm", "1");
  } else return null;
  try {
    return new DatabaseSync(url, { readOnly: true });
  } catch {
    // The file went away or cannot be opened now: try again next round.
    return null;
  }
}

/** SQLite's primary code for a table another connection of the same process holds. */
const SQLITE_LOCKED = 6;

/** Whether an SQLite error means another connection holds what this one needs (busy or locked). */
function isBusy(error: unknown): boolean {
  const code = sqliteErrcode(error);
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

/** Each summary database's facts by conversation id, kept while its version stays the same. */
const summaryCache = new Map<string, { version: SourceVersion; facts: ReadonlyMap<string, RecordFacts> }>();

/**
 * The facts of every conversation of an install from its summary database, in one short read transaction; empty
 * when it has none or another layout; null when it cannot be read this round or changed while it was read.
 */
function summaryFacts(install: string): ReadonlyMap<string, RecordFacts> | null {
  const path = join(install, SUMMARIES);
  const version = stamp(path);
  if (version === null) return new Map();
  const cached = summaryCache.get(path);
  if (cached !== undefined && cached.version.size === version.size && cached.version.mtimeUs === version.mtimeUs)
    return cached.facts;
  const db = openQuietly(path);
  if (db === null) return null;
  let rows: Record<string, unknown>[];
  try {
    db.exec("BEGIN");
    rows = db
      .prepare(
        "SELECT conversation_id, title, workspace_uris, parent_conversation_id, agent_name FROM conversation_summaries",
      )
      .all();
    db.exec("COMMIT");
  } catch (error) {
    if (isBusy(error)) return null;
    // Another layout of the summary database: no facts from it.
    rows = [];
  } finally {
    db.close();
  }
  const after = stamp(path);
  if (after === null || after.size !== version.size || after.mtimeUs !== version.mtimeUs) return null;
  const facts = new Map<string, RecordFacts>();
  for (const row of rows) {
    const id = text(row.conversation_id);
    if (id === null) continue;
    const parent = text(row.parent_conversation_id);
    const agent = text(row.agent_name);
    const links: SessionLinks = {
      ...(parent === null ? {} : { parentNativeId: parent }),
      ...(agent === null ? {} : { agentId: agent }),
    };
    facts.set(id, {
      title: text(row.title),
      cwd: firstWorkspace(row.workspace_uris),
      nativeId: id,
      subagent: parent !== null,
      links,
    });
  }
  summaryCache.set(path, { version, facts });
  return facts;
}

/** A nonempty string column's value, or null. */
function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** The working directory: the path of the first file URI of workspace_uris (a JSON array), or null. */
function firstWorkspace(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const uris: unknown = JSON.parse(value);
    const first = Array.isArray(uris) ? uris[0] : undefined;
    return typeof first === "string" && first.startsWith("file:") ? fileURLToPath(first) : null;
  } catch {
    // Not a JSON array of file URIs: no working directory.
    return null;
  }
}

/**
 * Open the conversation at path for one read (RecordReader.open): its facts come from the install's summary database
 * (or name the conversation only), its database is opened at the first prefix or records, in one read transaction.
 * null when the summary database cannot be read this round.
 */
function open(path: string, _rel: string, now: number): RecordFile | null {
  const all = summaryFacts(dirname(dirname(path)));
  if (all === null) return null;
  const id = basename(path, ".db");
  const facts = all.get(id) ?? { title: null, cwd: null, nativeId: id, subagent: false, links: {} };
  const version = stamp(path);
  // A database changed within QUIET_MS may still finish its last steps: those are held back until it is quiet.
  const quiet = version !== null && now - version.mtimeUs / 1000 >= QUIET_MS;
  let db: DatabaseSync | null = null;
  let steps: StatementSync | null = null;
  // "other": a database without the steps table this reader knows; it is one unknown record.
  let state: "closed" | "open" | "other" | "failed" = "closed";
  // The undigested fingerprint of the records before hashed; hashed is -1 while none is held.
  let hash: Hash | null = null;
  let hashed = -1;

  /** Open the database and its read transaction once; false when that failed. */
  const connect = (): boolean => {
    if (state === "closed") {
      db = openQuietly(path);
      if (db === null) state = "failed";
      else {
        try {
          db.exec("BEGIN");
          steps = db.prepare(STEPS_SQL);
          state = "open";
        } catch (error) {
          state = isBusy(error) ? "failed" : "other";
        }
      }
    }
    return state !== "failed";
  };

  /** The key at which a trailing run of unfinished steps starts while the database is not quiet, else no limit. */
  const holdFrom = (): number => {
    if (quiet || db === null || state !== "open") return Number.MAX_SAFE_INTEGER;
    const row = db
      .prepare("SELECT max(idx) AS last FROM steps WHERE status IN (?, ?, ?)")
      .get(FINISHED, REDUCED, FAILED);
    return typeof row?.last === "number" ? row.last + 1 : 0;
  };

  /** Scan [start, end): hand each step's verdict to each, advancing the running fingerprint when it covers start. */
  const scan = (start: number, end: number, each?: (key: number, verdict: RecordVerdict) => boolean | undefined) => {
    const running = hash !== null && hashed === start ? hash : null;
    let next = start;
    if (state === "other") {
      // The whole file is one unknown record at key 0.
      if (start === 0 && end > 0) {
        each?.(0, UNKNOWN);
        next = 1;
      }
    } else if (steps !== null) {
      for (const row of steps.iterate(start, Math.min(end, Number.MAX_SAFE_INTEGER))) {
        const key = Number(row.idx);
        const huge = Number(row.bytes) > MAX_STEP_BYTES;
        running?.update(fingerprintOf(row, huge));
        next = key + 1;
        if (each?.(key, huge ? HUGE : verdictOf(row)) === true) break;
      }
    }
    if (running !== null) hashed = next;
    return next;
  };

  return {
    facts,
    prefix(end) {
      if (!connect()) return null;
      try {
        if (end !== hashed) {
          hash = createHash("sha256");
          hashed = 0;
          scan(0, end);
          hashed = end;
        }
        return hash === null ? null : hash.copy().digest("hex");
      } catch {
        // The database broke or was locked while read: discard and try again next round.
        state = "failed";
        return null;
      }
    },
    records(start, end, each) {
      if (!connect()) return null;
      try {
        return scan(start, Math.min(end, holdFrom()), each);
      } catch {
        state = "failed";
        return null;
      }
    },
    close() {
      if (db === null) return;
      try {
        if (state === "open") db.exec("COMMIT");
      } catch {
        // Nothing was written; ending the read cannot lose anything.
      }
      db.close();
    },
  };
}

/**
 * The bytes that fingerprint a step: everything the reader reads of it, so that a reduced step changes it too. A huge
 * step, whose bytes are not read, gives its size in their place.
 */
function fingerprintOf(row: Record<string, unknown>, huge: boolean): Buffer {
  const fields = `${String(row.idx)}:${String(row.step_type)}:${String(row.status)}:${String(row.step_format)}`;
  if (huge) return Buffer.from(`${fields}:huge:${String(row.bytes)}\n`);
  const payload = row.step_payload instanceof Uint8Array ? row.step_payload : new Uint8Array();
  const error = row.error_details instanceof Uint8Array ? row.error_details : new Uint8Array();
  return Buffer.concat([Buffer.from(`${fields}:${payload.length}:${error.length}\n`), payload, error]);
}

/** Thrown by the field readers below for a value of the wrong encoding: verdictOf's step is bad; outputOf skips it. */
const MALFORMED = Symbol("malformed step");

/** The text of the first value at path, or null when absent; a value that is no valid text throws MALFORMED. */
function textAt(message: ProtoMessage, path: readonly number[]): string | null {
  const values = valuesAt(message, path);
  if (values === null) throw MALFORMED;
  const first = values[0];
  if (first === undefined) return null;
  const value = textOf(first);
  if (value === null) throw MALFORMED;
  return value;
}

/** The texts of every value at path, in order; a value that is no valid text throws MALFORMED. */
function textsAt(message: ProtoMessage, path: readonly number[]): string[] {
  const values = valuesAt(message, path);
  if (values === null) throw MALFORMED;
  return values.map((value) => {
    const found = textOf(value);
    if (found === null) throw MALFORMED;
    return found;
  });
}

/** The number at path, or null when absent; a value that is no varint throws MALFORMED. */
function numberAt(message: ProtoMessage, path: readonly number[]): number | null {
  const values = valuesAt(message, path);
  if (values === null) throw MALFORMED;
  const first = values[0];
  if (first === undefined) return null;
  if (first.wire !== 0) throw MALFORMED;
  return first.value;
}

/** The latest time a Date holds, in milliseconds: a later step time is no time. */
const LATEST_MS = 8.64e15;

/**
 * A step's time from its header: 5.1.1 seconds since the epoch and 5.1.2 nanoseconds, in milliseconds; null without
 * it, and null for one no Date holds or with nanoseconds of a second or more, which is then absent as a missing time
 * is: a varint decodes to any number up to 2^64, and a time beyond the integers SQLite stores would fail the write of
 * the whole file.
 */
function timeOf(message: ProtoMessage): number | null {
  const seconds = numberAt(message, [5, 1, 1]);
  if (seconds === null) return null;
  const nanos = numberAt(message, [5, 1, 2]) ?? 0;
  const ms = seconds * 1000 + Math.floor(nanos / 1_000_000);
  return nanos < 1_000_000_000 && Number.isSafeInteger(ms) && ms <= LATEST_MS ? ms : null;
}

/**
 * The verdict on one step: huge (decided by the scan, before its bytes are read) for a step over MAX_STEP_BYTES;
 * unknown for a step format other than 0, a type not known (KNOWN_STEPS), a user step without its input (19) or an
 * assistant step without its turn (20), which is where a client that renumbered them would leave them, a tool step
 * whose header carries no call (5.4) unless it is the client's own notice (CALLLESS), or an injected message (101) of
 * a kind nobody has seen (INJECTED_KEPT, INJECTED_IGNORED); bad for a payload that is no message, a call without its
 * tool name, a header, user, assistant or error_details field with a wrong encoding, or anything else about the step
 * that cannot be read; else its items (none for a repeated user input, a marker, a notice and an injected message that
 * is not kept) and its time, reduced at status 5. An injected task notification or agent message is a user item of
 * that origin. A tool step gives its call, its arguments written with the file or command first (leadingPaths), and
 * its output: a failed step's (status 7) is marked as an error, with the error_details text (fields 2 and 3) where that
 * has any, and so is a run_command that reports a non-zero exit (exitCodeOf); any other output is the text at its
 * type's output paths (outputOf). Never throws.
 */
function verdictOf(row: Record<string, unknown>): RecordVerdict {
  try {
    return stepVerdict(row);
  } catch {
    // MALFORMED from a field reader, or anything else this one step's bytes cause: the step is bad, the file is read
    // on. A busy or broken database is not met here: it fails the scan that reads the row.
    return BAD;
  }
}

/** verdictOf without its guard: throws MALFORMED for a field of the wrong encoding. */
function stepVerdict(row: Record<string, unknown>): RecordVerdict {
  const type = Number(row.step_type);
  if (row.step_format !== 0) return UNKNOWN;
  if (!KNOWN_STEPS.has(type)) return UNKNOWN;
  if (!(row.step_payload instanceof Uint8Array)) return BAD;
  const message = decodeMessage(row.step_payload);
  if (message === null) return BAD;
  const tsMs = timeOf(message);
  const reduced = row.status === REDUCED;
  const ok = (items: LineItem[]): RecordVerdict => ({
    status: "ok",
    items: items.filter((item) => item.kind === "result" || item.text.trim() !== ""),
    tsMs,
    reduced,
  });
  if (type === REPEAT || MARKERS.has(type)) return ok([]);
  if (type === INJECTED) {
    const kind = textAt(message, [114, 3]);
    const origin = kind === null ? undefined : INJECTED_KEPT.get(kind);
    if (origin !== undefined) {
      const text = textAt(message, [114, 1]) ?? "";
      return ok([{ kind: "user", text, origin, arrived: true, since: INJECTED_SINCE }]);
    }
    return kind === null || INJECTED_IGNORED.has(kind) ? ok([]) : UNKNOWN;
  }
  if (type === USER) {
    // An input without its text (an attachment alone) is a user step; one without field 19 is a layout nobody has seen.
    if (!message.has(19)) return UNKNOWN;
    const typed = textAt(message, [19, 3, 1]) ?? textAt(message, [19, 2]) ?? "";
    const marks = imageMarks(message);
    return ok([{ kind: "user", text: marks === "" ? typed : typed.trim() === "" ? marks : `${typed}\n${marks}` }]);
  }
  if (type === ASSISTANT) {
    // A turn of reasoning or calls alone has field 20 without a reply at 20.1, and is no unknown step.
    if (!message.has(20)) return UNKNOWN;
    return ok([{ kind: "assistant", text: textAt(message, [20, 1]) ?? "" }]);
  }
  const call = valuesAt(message, [5, 4]);
  if (call === null) throw MALFORMED;
  if (call.length === 0) return CALLLESS.has(type) ? ok([]) : UNKNOWN;
  const name = textAt(message, [5, 4, 2]);
  if (name === null) return BAD;
  const id = textAt(message, [5, 4, 1]);
  const args = leadingPaths((textAt(message, [5, 4, 3]) ?? "").replace(/\s+/g, " ").trim());
  // The status marks a failure, whether or not the client wrote error_details for it, and so does a command's own
  // report of a non-zero exit, which the client leaves at status 3.
  const failure = row.status === FAILED ? failureOf(row.error_details) : "";
  const output = failure.trim() === "" ? outputOf(message, type) : failure;
  const failed = row.status === FAILED || (name === "run_command" && (exitCodeOf(output) ?? 0) !== 0);
  const tie = id === null ? {} : { id };
  // Rendered as every source's calls are: the tool name, then its arguments on one line.
  return ok([
    { kind: "tool", text: args === "" ? name : `${name} ${args}`, name, ...tie },
    { kind: "result", text: output, ...tie, ...(failed ? { error: true as const } : {}) },
  ]);
}

/** A media type of an image, as an attachment's 19.9.1 names it. */
const IMAGE_TYPE = /^image\/[a-z0-9.+-]+$/iu;

/**
 * The marks of the images a user step attached, space-separated, in order; empty when it has none. Each attachment is
 * one value of the repeated message 19.9 of the step's input, whose fields were verified on real clipboard and file
 * uploads: 19.9.1 the media type (`image/jpeg`), 19.9.2 the image's own bytes, inline and often over a megabyte,
 * 19.9.4 the source (`clipboard` or `file`) and 19.9.5 the path or file URI the client saved it to
 * (<brain>/<id>/.user_uploaded/uploaded_media_….jpg). An attachment with a saved file name is `[image: name]`, once per
 * name, unless its media type names no image; one without, of an image media type, is `[image]`, and when every mark
 * is one of those they are counted (`[image xN]`). Nothing else of the input is read, so a path the user typed is no
 * attachment. decodeMessage slices 19.9.2 without copying it, whatever its size; an attachment that is no message, or
 * fields that are no text, are skipped. Never throws.
 */
function imageMarks(message: ProtoMessage): string {
  const attachments = valuesAt(message, [19, 9]);
  if (attachments === null) return "";
  const marks: (string | null)[] = [];
  for (const attachment of attachments) {
    if (attachment.wire !== 2) continue;
    const fields = decodeMessage(attachment.value);
    if (fields === null) continue;
    const first = (field: number): string | null => {
      const value = fields.get(field)?.[0];
      return value === undefined ? null : textOf(value);
    };
    const type = first(1);
    const image = type !== null && IMAGE_TYPE.test(type);
    if (type !== null && !image) continue;
    const saved = first(5);
    const name = saved === null ? "" : uploadName(saved);
    if (name !== "") {
      const mark = `[image: ${name}]`;
      if (!marks.includes(mark)) marks.push(mark);
    } else if (image) marks.push(null);
  }
  if (marks.every((mark) => mark === null)) {
    return marks.length === 0 ? "" : marks.length === 1 ? "[image]" : `[image x${marks.length}]`;
  }
  return marks.map((mark) => mark ?? "[image]").join(" ");
}

/** The file name at the end of an upload's path or file URI, its percent escapes decoded where they are valid. */
function uploadName(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  try {
    return path.startsWith("file:") ? decodeURIComponent(name) : name;
  } catch {
    return name;
  }
}

/**
 * The texts at the output paths of a tool step of type, joined by newlines, leaving out a path whose values are not
 * all valid text. The call comes from the header every tool step shares, while the output paths are knowledge per type
 * about a closed client whose layout has changed before, so an output path that is not text loses that path's text
 * only, and the call and the other paths stay.
 */
function outputOf(message: ProtoMessage, type: number): string {
  const texts = (OUTPUT_PATHS.get(type) ?? []).flatMap((path) => {
    try {
      return textsAt(message, path);
    } catch (error) {
      if (error === MALFORMED) return [];
      throw error;
    }
  });
  return texts.join("\n");
}

/**
 * The exit code a command's output states on a line of its own, `Command exited with code 2.` (the final period as the
 * client writes it, or without), the first such line, which the client writes before the command's own output; null
 * when there is none. Pure.
 */
function exitCodeOf(output: string): number | null {
  const found = /^Command exited with code (-?\d+)\.?$/mu.exec(output);
  return found === null ? null : Number(found[1]);
}

/**
 * The arguments of a call (JSON on one line) as the call is rendered: the members that say what the call works on (the
 * file, the command or the directory) first, in LEADING_ARGUMENTS' order, then the others as they were. The client writes
 * the members of a call in alphabetical order, so a write's content came before its path, and the cut that keeps a call's
 * first 2 KB lost the path. Members are moved as text, never parsed and written again; arguments that are not a JSON
 * object, or already begin so, are returned as they are. Pure.
 */
function leadingPaths(args: string): string {
  if (!args.startsWith("{") || !args.endsWith("}")) return args;
  try {
    JSON.parse(args);
  } catch {
    return args;
  }
  const members = topLevelMembers(args);
  const rank = ({ key }: { key: string }): number => LEADING_ARGUMENTS.indexOf(key);
  const wanted = members.filter((member) => rank(member) >= 0).sort((a, b) => rank(a) - rank(b));
  if (wanted.every((member, at) => members[at] === member)) return args;
  const rest = members.filter((member) => !wanted.includes(member));
  return `{${[...wanted, ...rest].map(({ text }) => text).join(",")}}`;
}

/** The members of a call's arguments that say what it works on, in the order they are written first. */
const LEADING_ARGUMENTS = ["Path", "TargetFile", "AbsolutePath", "CommandLine", "DirectoryPath", "SearchPath"];

/**
 * The members of the JSON object text, each with its key and its own text, trimmed. The object is known to be valid, so
 * a quote opens a string whose end is the next quote no backslash escapes, and a comma at the object's own depth ends a
 * member. Pure.
 */
function topLevelMembers(object: string): { key: string; text: string }[] {
  const members: { key: string; text: string }[] = [];
  let depth = 0;
  let quoted = false;
  let from = 1;
  const take = (to: number): void => {
    const text = object.slice(from, to).trim();
    const key = /^"(?:[^"\\]|\\.)*"/u.exec(text)?.[0];
    if (key !== undefined) members.push({ key: JSON.parse(key) as string, text });
  };
  for (let at = 0; at < object.length; at++) {
    const char = object.charAt(at);
    if (quoted) {
      if (char === "\\") at++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
    else if (char === "," && depth === 1) {
      take(at);
      from = at + 1;
    }
  }
  take(object.length - 1);
  return members;
}

/** A failed step's text from its error_details (fields 2, then 3, joined by a newline); empty when it has none. */
function failureOf(details: unknown): string {
  if (!(details instanceof Uint8Array) || details.length === 0) return "";
  const message = decodeMessage(details);
  if (message === null) throw MALFORMED;
  return [textAt(message, [2]), textAt(message, [3])].filter((part) => part !== null).join("\n");
}
