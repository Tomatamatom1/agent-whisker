// The session source reader interface (SessionSource.reader), declared apart from session-files.ts so that a reader
// need not import session-files.ts, which imports it.

export type SessionReader = LineReader | RecordReader | FramedReader;

/** JSON Lines files their program only appends to; a position is the line's byte offset. */
export type LineReader = {
  readonly kind: "lines";
  /** Prefix a session file's name must have besides the `.jsonl` extension; "" accepts every `.jsonl` file. */
  readonly fileNamePrefix: string;
  /**
   * The program replaces a finished `<name>.jsonl` by `<name>.jsonl.zst`: the same session, read decompressed, with
   * decompressed positions. When both exist the plain file is listed.
   */
  readonly compression?: "zstd";
  /** Unrecognized lines are unknown or bad and counted as skipped. Pure and non-throwing; part of what rev covers. */
  readonly line: (value: Record<string, unknown>) => LineVerdict;
  /** Links from the path alone (value omitted) or from one line, merged over those found so far. Pure. */
  readonly links: (rel: string, value?: Record<string, unknown>) => SessionLinks;
};

/**
 * Ordered records another program writes while it runs (such as one database per conversation); a position is a
 * record's own key. Never throws: what cannot be read this round is null, and the session keeps what is retained.
 */
export type RecordReader = {
  readonly kind: "records";
  /** Each directory is listed without descending. */
  readonly files: { readonly dirs: readonly string[]; readonly suffix: string };
  /** Covers everything the program writes for the session, so that every write changes it. */
  readonly stamp: (path: string) => SourceVersion | null;
  /**
   * null when it cannot be read this round (busy, or its program's index cannot be read). now is compared with the
   * file's last change to decide whether an unfinished tail is held back. Creates and changes no file.
   */
  readonly open: (path: string, rel: string, now: number) => RecordFile | null;
};

export type RecordFile = {
  readonly facts: RecordFacts;
  /** A fingerprint of the records before end, or null when the read failed (busy, or the file broke while read). */
  prefix(end: number): string | null;
  /**
   * Hand each record whose key is in [start, end) to each in key order; each returning true stops. Return the key after
   * the last record handed, holding back an unfinished tail, or null when the read failed: then what was handed is
   * discarded and the file is read again next round.
   */
  records(
    start: number,
    end: number,
    each: (key: number, verdict: RecordVerdict) => boolean | undefined,
  ): number | null;
  close(): void;
};

/**
 * JSON lines inside a container of the program's own: lines parse as a line row's, while files finds the sessions,
 * versions them and gives positions of its own.
 */
export type FramedReader = {
  readonly kind: "framed";
  readonly files: FramedFiles;
  readonly line: (value: Record<string, unknown>) => LineVerdict;
  readonly links: (rel: string, value?: Record<string, unknown>) => SessionLinks;
};

export type FramedFiles = {
  /**
   * One per session, rel slash-separated, looking at most at limit directory entries and following no symbolic link.
   * path is a regular file that stays put for the session's whole life (it need not be the file read). Read-only.
   */
  readonly list: (root: string, limit: number) => { path: string; rel: string }[];
  /** The version of the file read for the session at path; null when there is none. */
  readonly stamp: (path: string) => SourceVersion | null;
  /** The file read for the session at path, open at its version now; null when it is gone. Read-only. */
  readonly open: (path: string) => FramedFile | null;
  /** What under root list does not give, and why, as phrases with counts for doctor. Read-only. */
  readonly unread: (root: string, limit: number) => string[];
};

/** "bad" and "huge" are records counted without their bytes. */
export type FramedLine = Buffer | "bad" | "huge";

export type FramedFile = {
  /** Nothing after its size is read. */
  readonly version: SourceVersion;
  readonly mtimeMs: number;
  /** A fingerprint of the lines before position end; "" when the file ends before it. */
  prefix(end: number): string;
  /**
   * Hand each complete line whose position is in [start, end), in order, with its position (a safe integer that orders
   * the file's lines) and length; each returning true stops. Return the position after the last line handed, holding
   * back what is not complete.
   */
  lines(
    start: number,
    end: number,
    each: (line: FramedLine, position: number, bytes: number) => boolean | undefined,
  ): number;
  /** Whether the file open is still a regular file of version. */
  matches(version: SourceVersion): boolean;
  close(): void;
};

/** What a record source's own index says about a session; null where it says nothing. */
export type RecordFacts = {
  title: string | null;
  cwd: string | null;
  nativeId: string;
  subagent: boolean;
  links: SessionLinks;
};

/**
 * reduced: the program cut the record down in place, and only what is left can be kept. unknown is a type not read,
 * bad a known type with a field missing or wrongly encoded, huge over MAX_LINE_BYTES and not read.
 */
export type RecordVerdict =
  | { status: "ok"; items: LineItem[]; tsMs: number | null; reduced: boolean }
  | { status: "unknown" | "bad" | "huge" };

/**
 * A summary is the agent program's own condensation of the conversation before it. A tool item's text holds the tool
 * name and arguments. Text is untruncated. id ties a tool call to its result where the source gives one; error marks a
 * result the source reports failed (Codex: exit code or script status); neither is retained beyond what keptEntry
 * derives. since is the row revision that began making this kind of item, when later than 1. origin, on a user item,
 * says what wrote it when no person did. arrived, on a user item, means the program delivered it to a session at work
 * instead of the person starting a turn: it does not end the wait for a web lookup still running.
 */
export type LineItem = {
  kind: "user" | "assistant" | "tool" | "result" | "summary";
  text: string;
  id?: string;
  name?: string;
  error?: true;
  since?: number;
  origin?: "task-notification" | "agent-message" | "interrupt";
  arrived?: true;
};

/** generated: the agent program made the title. "" clears the earlier one of its kind. */
export type SourceTitle = { kind: "user" | "generated"; text: string };

/** Known but unindexed lines give no items. unknown and bad are skipped and counted separately. */
export type LineVerdict =
  | {
      status: "ok";
      items: LineItem[];
      tsMs: number | null;
      cwd: string | null;
      nativeId: string | null;
      subagent: boolean;
      title: SourceTitle | null;
    }
  | { status: "unknown" | "bad" };

/** A subagent's ids; a missing field is unknown. */
export type SessionLinks = { parentNativeId?: string; agentId?: string };

/** Compared by sync with the retained row's files.size and files.mtime_us. */
export type SourceVersion = { size: number; mtimeUs: number };
