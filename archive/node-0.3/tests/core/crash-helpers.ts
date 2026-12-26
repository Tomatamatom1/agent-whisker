// Scan crash-point source, run and reap child processes, and verify persisted evidence for the crash matrix. Not used by production maintenance.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CRASH_ENV } from "../../packages/core/src/crashpoints.ts";
import { TIERS } from "../../packages/core/src/ids.ts";
import { requiredBlobs } from "../../packages/core/src/json.ts";
import { openStore } from "../../packages/core/src/store.ts";
import { assertJournalIntegrity, contentKey, journalPath, storeBlobFile } from "./evidence-helpers.ts";
import { fixtures } from "./store-helpers.ts";

// Source scanning

/** After keywords such as return or typeof, a slash starts a regex literal, not division. */
const REGEX_AFTER_WORDS: ReadonlySet<string> = new Set([
  "return",
  "typeof",
  "case",
  "of",
  "in",
  "void",
  "throw",
  "delete",
  "instanceof",
  "new",
  "else",
  "yield",
  "await",
]);

/** After these punctuation marks, a slash starts a regex. After a closing parenthesis, closing bracket, identifier, or number, it means division. */
const REGEX_AFTER_PUNCTUATION = "(,=:[!&|?{};+-*%<>~^";

/** Cap template interpolation nesting. Real source uses only a few levels; throw on excess rather than recursing indefinitely after a bad scan. */
const MAX_TEMPLATE_DEPTH = 16;

/**
 * Mask comments and literal content with spaces while preserving quotes, template delimiters, interpolation code, and line breaks.
 * The result stays aligned with the input in UTF-16 offsets and line numbers.
 *
 * Distinguish regex literals from division using the previous significant token, an approximation for Biome-formatted source.
 * A wrongly masked crashPoint call would fail the exact-coverage check instead of silently disappearing.
 * Throws only if template nesting exceeds MAX_TEMPLATE_DEPTH.
 */
export function maskSource(text: string): string {
  const out = text.split("");
  const n = text.length;
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " ";
  };
  const isWordChar = (c: string): boolean => /[A-Za-z0-9_$]/.test(c);

  /** Scan from i, just after the opening quote, to the end of the quoted string. Stop at a newline if the string is unterminated. */
  const quoted = (start: number, quote: string): number => {
    for (let j = start; j < n; ) {
      const c = text[j];
      if (c === "\\") j += 2;
      else if (c === quote) {
        blank(start, j);
        return j + 1;
      } else if (c === "\n") {
        blank(start, j);
        return j;
      } else j++;
    }
    blank(start, n);
    return n;
  };

  /** Scan from just after the opening slash through the regex and its flags. Slashes inside character classes do not end the regex. */
  const regex = (start: number): number => {
    let inClass = false;
    for (let j = start; j < n; ) {
      const c = text[j];
      if (c === "\\") j += 2;
      else if (c === "\n") return j;
      else if (c === "[") {
        inClass = true;
        j++;
      } else if (c === "]") {
        inClass = false;
        j++;
      } else if (c === "/" && !inClass) {
        blank(start, j);
        let end = j + 1;
        while (end < n && /[a-z]/.test(text[end] as string)) end++;
        return end;
      } else j++;
    }
    return n;
  };

  /** Scan from just after the opening backtick through the closing backtick. Mask literal text and scan interpolations as code. */
  const template = (start: number, depth: number): number => {
    let segment = start;
    for (let j = start; j < n; ) {
      const c = text[j];
      if (c === "\\") j += 2;
      else if (c === "`") {
        blank(segment, j);
        return j + 1;
      } else if (c === "$" && text[j + 1] === "{") {
        blank(segment, j);
        if (depth >= MAX_TEMPLATE_DEPTH) throw new Error("template literals nest deeper than the scanner allows");
        const close = code(j + 2, depth + 1, true);
        j = close + 1;
        segment = j;
      } else j++;
    }
    blank(segment, n);
    return n;
  };

  /** Scan code. When nested is true, return the closing brace's position for the current template interpolation. */
  const code = (start: number, depth: number, nested: boolean): number => {
    let braces = 0;
    let last = "";
    let word = "";
    for (let i = start; i < n; ) {
      const c = text[i] as string;
      const next = text[i + 1];
      if (c === "/" && next === "/") {
        let end = text.indexOf("\n", i);
        if (end < 0) end = n;
        blank(i, end);
        i = end;
      } else if (c === "/" && next === "*") {
        const close = text.indexOf("*/", i + 2);
        const end = close < 0 ? n : close + 2;
        blank(i, end);
        i = end;
      } else if (c === '"' || c === "'") {
        i = quoted(i + 1, c);
        last = "a";
        word = "";
      } else if (c === "`") {
        i = template(i + 1, depth);
        last = "a";
        word = "";
      } else if (c === "/" && (last === "" || REGEX_AFTER_PUNCTUATION.includes(last) || REGEX_AFTER_WORDS.has(word))) {
        i = regex(i + 1);
        last = "a";
        word = "";
      } else if (/\s/.test(c)) {
        i++;
      } else {
        if (c === "{") braces++;
        if (c === "}") {
          if (nested && braces === 0) return i;
          braces--;
        }
        word = isWordChar(c) ? (isWordChar(last) ? word : "") + c : "";
        last = c;
        i++;
      }
    }
    return n;
  };

  code(0, 0, false);
  return out.join("");
}

/** One occurrence of crashPoint in source, with a one-based line number. */
export type CrashPointUse =
  | { kind: "call"; file: string; line: number; name: string }
  | { kind: "definition"; file: string; line: number }
  | { kind: "import"; file: string; line: number }
  | { kind: "other"; file: string; line: number; text: string };

/**
 * Classify unmasked crashPoint occurrences. A direct call with one unescaped string literal supplies its name.
 * Recognize the function definition and named imports separately. Anything else, including dynamic arguments, aliasing,
 * exports, or passing it as a value, is other. Include the trimmed source line so unresolved uses can be inspected.
 */
export function crashPointUses(file: string, text: string): CrashPointUse[] {
  const masked = maskSource(text);
  const imports = [...masked.matchAll(/\bimport\s+(?:type\s+)?\{[^}]*\}\s*from\s*"[^"]*"/g)].map((m) => [
    m.index,
    m.index + m[0].length,
  ]);
  const lineOf = (offset: number): number => text.slice(0, offset).split("\n").length;
  const uses: CrashPointUse[] = [];
  for (const match of masked.matchAll(/\bcrashPoint\b/g)) {
    const at = match.index;
    const line = lineOf(at);
    if (imports.some(([from, to]) => at >= (from as number) && at < (to as number))) {
      uses.push({ kind: "import", file, line });
      continue;
    }
    if (/\bfunction\s+$/.test(masked.slice(Math.max(0, at - 20), at))) {
      uses.push({ kind: "definition", file, line });
      continue;
    }
    const call = /^crashPoint\s*\(\s*(["'])/.exec(masked.slice(at));
    if (call !== null) {
      const open = at + call[0].length - 1;
      const close = masked.indexOf(call[1] as string, open + 1);
      const name = text.slice(open + 1, close);
      if (close > open && /^\s*\)/.test(masked.slice(close + 1)) && !name.includes("\\") && !name.includes("\n")) {
        uses.push({ kind: "call", file, line, name });
        continue;
      }
    }
    uses.push({ kind: "other", file, line, text: (text.split("\n")[line - 1] ?? "").trim() });
  }
  return uses;
}

/** List sorted .ts paths under dir recursively, up to eight levels deep. */
export function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (at: string, depth: number): void => {
    assert.ok(depth < 8, `${at} is nested deeper than expected`);
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(path);
    }
  };
  walk(dir, 0);
  return out.sort();
}

// ---------------------------------------------------------------------------
// Child processes
// ---------------------------------------------------------------------------

/** A completed child: exit code (null after a signal), signal, and full stdout and stderr. */
export type ChildRun = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/** Live children to be reaped by killLiveChildren. */
const live = new Set<ChildProcess>();

/**
 * Run tests/fixtures/<script> under process.execPath with args. Set AGENT_WHISKER_CRASH_AT to crashAt, or remove any inherited setting if null.
 * Send SIGKILL on timeout (lifetimeMs defaults to 20 seconds); the returned code is then null and signal is SIGKILL.
 * Resolve only after close, when the child has exited and both streams are drained.
 */
export function runFixture(
  script: string,
  args: readonly string[],
  crashAt: string | null,
  lifetimeMs = 20_000,
): Promise<ChildRun> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[CRASH_ENV];
  if (crashAt !== null) env[CRASH_ENV] = crashAt;
  const proc = spawn(process.execPath, [join(fixtures, script), ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env,
    timeout: lifetimeMs,
    killSignal: "SIGKILL",
  });
  live.add(proc);
  let stdout = "";
  let stderr = "";
  proc.stdout?.setEncoding("utf8");
  proc.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  proc.stderr?.setEncoding("utf8");
  proc.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  return new Promise((resolve) => {
    proc.once("error", (error) => {
      stderr += `\nspawn error: ${String(error)}`;
    });
    proc.once("close", (code, signal) => {
      live.delete(proc);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/** SIGKILL and await any remaining children before removing test directories. Return the number killed, normally zero. */
export async function killLiveChildren(): Promise<number> {
  const waiting = [...live].map(
    (proc) =>
      new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          live.delete(proc);
          resolve();
          return;
        }
        proc.once("close", () => resolve());
        proc.kill("SIGKILL");
      }),
  );
  await Promise.all(waiting);
  return waiting.length;
}

/** Return the number of live children. */
export function liveChildren(): number {
  return live.size;
}

// Crash invariants

/** Pre-crash evidence for a journal event: its seq, time, kind, subject and body content (contentKey). */
export type Committed = {
  readonly seq: number;
  readonly atMs: number;
  readonly kind: string;
  readonly subject: string;
  readonly content: string;
};

/** Read journal rows matching SQL where with params, sorted by seq, and return their committed evidence. */
export function eventsWhere(db: DatabaseSync, where = "1", params: readonly (string | number)[] = []): Committed[] {
  return db
    .prepare(
      `SELECT seq, at_ms, stream, kind, subject, actor, entry, payload, evidence
         FROM events WHERE ${where} ORDER BY seq`,
    )
    .all(...params)
    .map((row) => ({
      seq: Number(row.seq),
      atMs: Number(row.at_ms),
      kind: String(row.kind),
      subject: String(row.subject),
      content: contentKey(row),
    }));
}

/**
 * Open an independent read/write journal connection with a five-second busy timeout. Run fn, then close it.
 * SQLite checkpoints the WAL when the last connection closes.
 */
export function withJournal<T>(home: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(journalPath(home), { timeout: 5000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** Return all journal events in home, ordered by seq. */
export function journalEvents(home: string): Committed[] {
  return withJournal(home, (db) => eventsWhere(db));
}

/**
 * Assert each recorded event is still at its seq with the same time and body.
 * Events selected by skip are checked separately by the caller. Return all current events for further assertions.
 */
export function assertEventsKept(
  label: string,
  home: string,
  events: readonly Committed[],
  options: { skip?: (event: Committed) => boolean } = {},
): Committed[] {
  const now = journalEvents(home);
  const bySeq = new Map(now.map((event) => [event.seq, event]));
  for (const event of events) {
    if (options.skip?.(event) === true) continue;
    const row = bySeq.get(event.seq);
    assert.ok(row !== undefined, `${label}: committed event ${event.seq} is gone`);
    assert.deepEqual(row, event, `${label}: seq ${event.seq} holds another event`);
  }
  return now;
}

/** Check SQLite integrity and foreign keys with a test connection. This does not verify the full event history's semantics. */
export function assertJournalVerifies(label: string, home: string): void {
  withJournal(home, (db) => assertJournalIntegrity(db, label));
}

/** Return a file's SHA-256 as 64 lowercase hex characters. */
export function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Recompute required blob references from the payloads, not from requires. Each reference must resolve to a regular file with matching SHA-256.
 * Existence alone does not prove the file is complete. Return the reference count so callers can detect a vacuous check.
 */
export function assertRequiredBlobsPresent(label: string, home: string): number {
  const required = withJournal(home, (db) =>
    db
      .prepare("SELECT seq, payload FROM events ORDER BY seq")
      .all()
      .flatMap((row) => requiredBlobs(String(row.payload)).map((hash) => [Number(row.seq), hash] as const)),
  );
  for (const [seq, hash] of required) {
    const path = storeBlobFile(home, hash);
    assert.ok(existsSync(path) && statSync(path).isFile(), `${label}: seq ${seq} requires missing blob ${hash}`);
    assert.equal(fileSha256(path), hash, `${label}: blob ${hash} is not whole`);
  }
  return required.length;
}

/**
 * Reopen with quick_check, read projects and documents in three views, and catch up state on the first read.
 * Append test.after_crash in user/open and close. Verify SQLite integrity and the new journal row afterward.
 */
export function assertOpensReadsAppends(label: string, home: string): void {
  const store = openStore({ home, yieldCheck: false });
  let seq = 0;
  try {
    for (const maxTier of TIERS) {
      store.state.projects({ maxTier });
      store.state.documents({ scope: "user", maxTier });
    }
    seq = store.append({
      scope: "user",
      tier: "open",
      stream: "registry",
      kind: "test.after_crash",
      subject: "after-crash",
      actor: "human",
      entry: "test",
      payload: { label },
    }).seq;
  } finally {
    store.close();
  }
  assertJournalVerifies(`${label} (after one more append)`, home);
  assert.ok(
    journalEvents(home).some((event) => event.seq === seq),
    `${label}: the append after the crash is in the journal`,
  );
}
