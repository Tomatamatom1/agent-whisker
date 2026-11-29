// Split the standard-input byte stream into protocol text lines.
// Bound line sizes, handle UTF-8 across chunks, and flush the final partial line at EOF.
/** Maximum line size: 1 MiB (1048576 bytes), excluding the trailing `\n`. The limit is inclusive. */
const MAX_LINE_BYTES = 1024 * 1024;

/**
 * A split line:
 * - `{ ok: true, text, bytes }`: complete text without the trailing `\n`; `\r` remains as JSON whitespace.
 *   bytes counts received bytes, including `\r` and a leading BOM, from 0 through MAX_LINE_BYTES.
 * - `{ ok: false, reason: "too-long" }`: content exceeded MAX_LINE_BYTES and was discarded.
 * - `{ ok: false, reason: "not-utf8" }`: content is not valid UTF-8.
 */
export type FramedLine = { ok: true; text: string; bytes: number } | { ok: false; reason: "too-long" | "not-utf8" };

/** Framer returned by createLineSplitter. */
type LineSplitter = {
  /** Accept a byte chunk; call onLine synchronously for each complete line, in order. */
  push(chunk: Uint8Array): void;
  /**
   * End input, delivering any partial line to onLine (too-long if oversized). Do not call push afterward.
   * Accepting a final message without `\n` is less surprising than silently dropping it when the client closes input.
   */
  end(): void;
};

/**
 * Create a framer. onLine runs synchronously; its errors propagate from push or end and stop processing
 * the rest of that chunk. The server's onLine catches all errors itself.
 */
export function createLineSplitter(onLine: (line: FramedLine) => void): LineSplitter {
  // Received parts of the current line. When discarding, parts is empty and we wait only for its `\n`.
  let parts: Uint8Array[] = [];
  let size = 0;
  let discarding = false;
  let ended = false;
  // fatal rejects invalid UTF-8 with TypeError instead of U+FFFD. Default ignoreBOM: false strips a leading BOM.
  const decoder = new TextDecoder("utf-8", { fatal: true });

  /** Deliver the line at `\n` or EOF, then reset state. */
  const finishLine = (): void => {
    if (discarding) {
      discarding = false;
      onLine({ ok: false, reason: "too-long" });
      return;
    }
    const bytes = parts.length === 1 ? (parts[0] as Uint8Array) : concat(parts, size);
    const length = size;
    parts = [];
    size = 0;
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      onLine({ ok: false, reason: "not-utf8" });
      return;
    }
    onLine({ ok: true, text, bytes: length });
  };

  return {
    push(chunk) {
      if (ended) return;
      let start = 0;
      // Each iteration reaches the next `\n` or chunk end: at most one more iteration than newlines.
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const stop = newline === -1 ? chunk.length : newline;
        if (!discarding && stop > start) {
          if (size + (stop - start) > MAX_LINE_BYTES) {
            // Discard oversized content through its `\n`; checking before concatenation prevents unbounded allocation.
            discarding = true;
            parts = [];
            size = 0;
          } else {
            parts.push(chunk.subarray(start, stop));
            size += stop - start;
          }
        }
        if (newline === -1) break;
        finishLine();
        start = newline + 1;
      }
    },
    end() {
      if (ended) return;
      ended = true;
      if (discarding || size > 0) finishLine();
    },
  };
}

/** Concatenate byte segments into one buffer of total length size. */
function concat(parts: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
