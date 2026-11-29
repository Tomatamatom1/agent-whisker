// Writes made-up dsh (DeepSeek Harness) session directories at test time, laid out as dsh lays out a session root:
// <root>/<project>/<session>/session.v4.jsonl.zstd, a header frame and then one checksummed Zstandard frame per append
// batch. Every text is invented; no binary
// fixture is kept in the repository. Not a test file.
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { constants, zstdCompressSync } from "node:zlib";

/** One event line: the envelope dsh writes, with any extra envelope field (surfaceOp, ignorable). */
export type Event = { type: string; seq: number; time: number; data: unknown; [field: string]: unknown };

/** A session header's fields beside type and version. */
export type Header = {
  id: string;
  createdAt: number;
  cwd?: string;
  parentSession?: string;
  isSeeded?: boolean;
  origin?: "subagent";
  delegationDepth?: number;
};

/** The header line of generation 4. */
export function headerLine(header: Header): Record<string, unknown> {
  return {
    type: "session",
    version: 4,
    id: header.id,
    createdAt: header.createdAt,
    ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
    ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
    isSeeded: header.isSeeded ?? false,
    ...(header.origin === undefined ? {} : { origin: header.origin }),
    delegationDepth: header.delegationDepth ?? 0,
  };
}

/** One checksummed Zstandard frame of text, as dsh compresses one append batch. */
export function frame(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
}

/** The JSON lines of one batch, each ending with a newline. */
export function batchText(lines: readonly unknown[]): string {
  return lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join("");
}

/**
 * The project directory dsh names for a working directory (its projectKey, without the 251-character cut): each run of
 * `/`, `\` and `:` is one `-`, a character outside `[A-Za-z0-9._-]` (and `~`) is `~` and its four hexadecimal digits,
 * leading `-` are dropped, and the rest sits between `--` and `--`. `_no-cwd` without a working directory.
 */
export function projectDir(cwd: string | undefined): string {
  if (cwd === undefined) return "_no-cwd";
  const key = cwd
    .replace(/[^A-Za-z0-9._\-/\\:]/gu, (c) => `~${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)
    .replace(/[/\\:]+/gu, "-")
    .replace(/^-+/u, "");
  return `--${key === "" ? "root" : key}--`;
}

/** The directory of a made-up session under root, its id being letters, digits and `-` only. */
export function sessionDir(root: string, header: Header): string {
  return join(root, projectDir(header.cwd), header.id);
}

/**
 * Writes a session's generation file under root: the header frame, then one frame per batch. Returns its path.
 * generation names the file (4 unless given); a raw file (compression none) holds the same lines without frames.
 */
export function writeSession(
  root: string,
  header: Header,
  batches: readonly (readonly unknown[])[],
  options: { generation?: number; raw?: true } = {},
): string {
  const generation = options.generation ?? 4;
  const name = `session${generation === 0 ? "" : `.v${generation}`}.jsonl${options.raw ? "" : ".zstd"}`;
  const path = join(sessionDir(root, header), name);
  mkdirSync(dirname(path), { recursive: true });
  const head = batchText([headerLine(header)]);
  writeFileSync(
    path,
    options.raw
      ? head + batches.map(batchText).join("")
      : Buffer.concat([frame(head), ...batches.map((batch) => frame(batchText(batch)))]),
  );
  return path;
}

/** Appends one batch as one more frame, as dsh's writer does. */
export function appendBatch(path: string, batch: readonly unknown[]): void {
  appendFileSync(path, frame(batchText(batch)));
}

/** Builds the events of one made-up session with consecutive seq numbers and times one second apart from t0. */
export function events(t0: number): {
  next: (type: string, data: unknown, extra?: Record<string, unknown>) => Event;
  user: (text: string, kind?: string) => Event;
  assistant: (text: string, calls?: readonly { id: string; name: string; args: string }[]) => Event;
  result: (callId: string, text: string, isError?: boolean, extra?: Record<string, unknown>) => Event;
} {
  let seq = 0;
  const next = (type: string, data: unknown, extra: Record<string, unknown> = {}): Event => {
    const at = seq;
    seq += 1;
    return { type, seq: at, time: t0 + at * 1000, data, ...extra };
  };
  return {
    next,
    user: (text, kind = "user") =>
      next(
        "user/message",
        { id: `m${seq}`, role: "user", content: [{ type: "text", text }], source: { kind } },
        { surfaceOp: "append" },
      ),
    assistant: (text, calls = []) =>
      next(
        "assistant/message",
        {
          turn: 1,
          step: seq,
          message: {
            id: `m${seq}`,
            role: "assistant",
            content: [
              { type: "reasoning", text: "made-up reasoning, never kept" },
              { type: "text", text },
              ...calls.map((call) => ({ type: "tool-call", id: call.id, name: call.name, arguments: call.args })),
            ],
            source: { kind: "model", provider: "made-up", model: "made-up-1" },
          },
          stream: [{ type: "text-chunks", time0: t0, index: 0, dt: [1], texts: [text] }],
        },
        { surfaceOp: "append" },
      ),
    result: (callId, text, isError = false, extra = {}) =>
      next(
        "tool/result",
        {
          turn: 1,
          step: seq,
          message: {
            id: `m${seq}`,
            role: "tool",
            content: [{ type: "text", text }],
            source: { kind: "tool", callId },
            toolCallId: callId,
            ...(isError ? { isError: true } : {}),
          },
        },
        { surfaceOp: "append", ...extra },
      ),
  };
}
