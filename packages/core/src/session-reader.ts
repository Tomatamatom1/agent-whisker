// The interface of a session source's reader (SessionSource.reader in session-files.ts), in its three kinds (line,
// record and framed), and the values a reader hands back: a line's verdict and items, a record file's facts, links
// and source versions. antigravity.ts and dsh.ts implement readers, and session-files.ts lists them in SESSION_SOURCES
// and runs them; the interface is declared here so that a reader need not import session-files.ts, which imports it.
// Types only, importing nothing.

/**
 * How a row's session files are read: JSON Lines, ordered records in a file
 * another program writes, or JSON lines inside a container of the program's own.
 */
export type SessionReader = LineReader | RecordReader | FramedReader;

/**
 * A source whose session files are JSON Lines that their program only appends to: one record per line, a position is
 * the line's byte offset. session-files.ts streams the lines (forEachLine), parses each as a JSON object and
 * fingerprints the bytes before a position (SHA-256); the row gives only what differs between programs.
 */
export type LineReader = {
  readonly kind: "lines";
  /** Prefix a session file's name must have besides the `.jsonl` extension; "" accepts every `.jsonl` file. */
  readonly fileNamePrefix: string;
  /**
   * `zstd`: the program also compresses a session file it has finished with, replacing `<name>.jsonl` by `<name>.jsonl.zst`
   * whole, so a `.jsonl.zst` file is the same session as the `.jsonl` one of its name, read through a decompressing stream
   * and never written out. Its positions are those of the decompressed lines. A listing holds one of the two for a name:
   * the plain file when both exist.
   */
  readonly compression?: "zstd";
  /**
   * Interprets one line already parsed as a JSON object: recognized lines give items and facts, anything else is
   * unknown or bad and is counted as skipped. Pure and non-throwing; part of what rev covers.
   */
  readonly line: (value: Record<string, unknown>) => LineVerdict;
  /**
   * Links from the path relative to the root alone (value omitted) or from one line. Each line's links are merged over
   * those found so far. Pure; returns only the fields it finds.
   */
  readonly links: (rel: string, value?: Record<string, unknown>) => SessionLinks;
};

/**
 * A source whose session files hold ordered records that another program writes while it runs, such as one database
 * per conversation: a position is a record's own key. Its functions never
 * throw: what cannot be read this round is null, and the session keeps what is retained.
 */
export type RecordReader = {
  readonly kind: "records";
  /** The directories below the root that hold session files, each listed without descending, and the name's ending. */
  readonly files: { readonly dirs: readonly string[]; readonly suffix: string };
  /**
   * The version of the session file at path, from everything the program writes for the session, so that every write
   * changes it; null when no regular file can be read there.
   */
  readonly stamp: (path: string) => SourceVersion | null;
  /**
   * The session file at path (rel relative to the root) open for one read, or null when it cannot be read this round
   * (busy, or its program's index cannot be read). now is the time it compares with the file's last change to decide
   * whether an unfinished tail is held back. Creates and changes no file.
   */
  readonly open: (path: string, rel: string, now: number) => RecordFile | null;
};

/** A record source's session file open for one read (RecordReader.open). */
export type RecordFile = {
  /** What the program's own index says about the session; nativeId is always known. */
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
  /** End the read. */
  close(): void;
};

/**
 * A source whose program writes JSON lines into a container of its own: a record is a line, read with the row's line
 * parser and links as a line row's, while files finds the
 * sessions, versions them and hands their lines with positions of its own.
 */
export type FramedReader = {
  readonly kind: "framed";
  readonly files: FramedFiles;
  /** The line parser, as LineReader.line. */
  readonly line: (value: Record<string, unknown>) => LineVerdict;
  /** Links from the path or one line, as LineReader.links. */
  readonly links: (rel: string, value?: Record<string, unknown>) => SessionLinks;
};

/** How a framed source's session files are found, versioned and opened (FramedReader). */
export type FramedFiles = {
  /**
   * One { path, rel } per session under root, rel relative to it and slash-separated, looking at most at limit
   * directory entries and following no symbolic link. path is a regular file that stays at its place for the
   * session's whole life (it need not be the file read). Read-only.
   */
  readonly list: (root: string, limit: number) => { path: string; rel: string }[];
  /** The version of the file read for the session at path; null when there is none. */
  readonly stamp: (path: string) => SourceVersion | null;
  /** The file read for the session at path, open at its version now; null when it is gone. Read-only. */
  readonly open: (path: string) => FramedFile | null;
  /**
   * What is under root that list does not give, and why, as phrases with counts for doctor (unreadSessions), looking
   * at most at limit directory entries. Read-only.
   */
  readonly unread: (root: string, limit: number) => string[];
};

/** A line a framed file hands: its bytes, or a record counted without them (bad, huge). */
export type FramedLine = Buffer | "bad" | "huge";

/** A framed source's session file open for one read (FramedFiles.open). */
export type FramedFile = {
  /** The version open: nothing after its size is read. */
  readonly version: SourceVersion;
  /** Its modification time in milliseconds. */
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
 * A record reader's verdict on one record: its items, as a line's (LineItem), its time, and whether the program reduced
 * it in place (kept what is left of it, lost the rest); or unknown (a type not read), bad (a known type with a field
 * missing or of the wrong encoding) or huge (over session-files.ts's MAX_LINE_BYTES, as a line, and not read).
 */
export type RecordVerdict =
  | { status: "ok"; items: LineItem[]; tsMs: number | null; reduced: boolean }
  | { status: "unknown" | "bad" | "huge" };

/**
 * A decoded user or assistant message, tool call, tool result, or summary (the agent program's own condensation of
 * the conversation before it). Tool calls contain the tool name and arguments, and name the tool alone. Text is
 * untruncated; indexing and reads apply their own limits. id, on a tool call or result, is the id the source gives
 * both to tie them, absent where it gives none; error is true on a result the source marks as failed (Codex: by its
 * exit code or script status, session-files.ts's codexFailed). Neither is retained: retention keeps only what
 * keptEntry derives from them, and a read with results uses them. since is the row revision that began making this
 * kind of item, when later than 1 (ParsedEntry.since). origin, on a user item only, says what wrote it when no person
 * did (session-files.ts's EntryOrigin): a notice that a subagent ended, another agent's message, or an interrupt marker.
 * arrived, on a user item only, says the program delivered it to a session at work (a prompt typed while the agent was
 * busy, a notice, another agent's message) instead of the person starting a turn: it does not end the wait for the
 * result of a web lookup still running, as a user item that starts a turn does (session-files.ts's keptEntry).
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

/**
 * A title a line gives its session: the user's own (user) or one the agent program generated (generated), as kept
 * (session-files.ts's storedTitle); "" clears the earlier one of its kind.
 */
export type SourceTitle = { kind: "user" | "generated"; text: string };

/**
 * A recognized line carries items and any available timestamp, working directory,
 * native session ID, subagent flag, or title. Known but unindexed lines return no items.
 * Unknown types and malformed known types are skipped and counted separately.
 */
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

/** Parent and agent ids of a subagent; a missing field is unknown. */
export type SessionLinks = { parentNativeId?: string; agentId?: string };

/**
 * A session file's version as sync compares it with the retained row (files.size, files.mtime_us): its size and its
 * modification time in microseconds.
 */
export type SourceVersion = { size: number; mtimeUs: number };
