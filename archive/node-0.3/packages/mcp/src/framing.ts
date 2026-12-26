/** Excluding the trailing `\n`; inclusive. */
const MAX_LINE_BYTES = 1024 * 1024;

/** `\r` remains in text as JSON whitespace; bytes counts it and a leading BOM. */
export type FramedLine = { ok: true; text: string; bytes: number } | { ok: false; reason: "too-long" | "not-utf8" };

type LineSplitter = {
  push(chunk: Uint8Array): void;
  /** Delivers a final line without `\n`: less surprising than dropping it when the client closes input. */
  end(): void;
};

/** An error from onLine propagates from push or end and stops processing the rest of that chunk. */
export function createLineSplitter(onLine: (line: FramedLine) => void): LineSplitter {
  let parts: Uint8Array[] = [];
  let size = 0;
  let discarding = false;
  let ended = false;
  // fatal rejects invalid UTF-8 instead of decoding U+FFFD; ignoreBOM's default strips a leading BOM.
  const decoder = new TextDecoder("utf-8", { fatal: true });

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
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const stop = newline === -1 ? chunk.length : newline;
        if (!discarding && stop > start) {
          if (size + (stop - start) > MAX_LINE_BYTES) {
            // Checking before concatenation keeps allocation bounded.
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

function concat(parts: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
