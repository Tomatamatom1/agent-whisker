// Bytes from a terminal in raw mode, decoded into key events. A pure decoder with an injected clock: an escape
// sequence split across reads is kept until it completes, a lone Esc is told from the start of a sequence by waiting
// ESC_WAIT_MS for more, and a bracketed paste (`\x1b[200~ … \x1b[201~`) arrives as one paste event whose text is never
// taken as keys.

/** One key: name is a printable character (`a`, `中`), or one of the named keys below; ctrl and alt as pressed. */
export type Key = { name: string; ctrl?: boolean; alt?: boolean; shift?: boolean; paste?: string };

/** How long a lone Esc waits for the rest of a sequence: 30 ms. */
export const ESC_WAIT_MS = 30;

const CSI_NAMES: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  H: "home",
  F: "end",
  Z: "backtab",
};
const TILDE_NAMES: Record<string, string> = {
  "1": "home",
  "2": "insert",
  "3": "delete",
  "4": "end",
  "5": "pageup",
  "6": "pagedown",
  "7": "home",
  "8": "end",
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: an escape sequence starts with ESC.
const CSI = /^\x1b[[O]([0-?]*)([ -/]*)([@-~])/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: as above, a sequence still arriving.
const CSI_PART = /^\x1b[[O][0-?]*[ -/]*$/u;

/** A terminal's answer to a cursor position report (`\x1b[<row>;<col>R`), which term.ts asks for itself. */
type CursorReport = { row: number; col: number };

/** The decoder: feed(chunk, now) gives the keys complete so far; flush(now) gives a lone Esc once its wait is over. */
export class KeyDecoder {
  private buffer = "";
  private since = 0;
  private pasting: string | null = null;
  /** Called with each cursor position report instead of a key. */
  onReport: ((report: CursorReport) => void) | null = null;

  feed(chunk: string, now: number): Key[] {
    if (this.buffer === "") this.since = now;
    this.buffer += chunk;
    return this.drain(now, false);
  }

  /**
   * The keys a waiting lone Esc (or an unfinished sequence) gives once ESC_WAIT_MS has passed; [] before that. force
   * gives them at once: the caller's own ESC_WAIT_MS timer fired (a timer may fire a millisecond before the clock says).
   */
  flush(now: number, force = false): Key[] {
    if (this.buffer === "" || (!force && now - this.since < ESC_WAIT_MS)) return [];
    return this.drain(now, true);
  }

  /** Whether a partial sequence waits for more bytes (the caller then calls flush after ESC_WAIT_MS). */
  get waiting(): boolean {
    return this.buffer !== "";
  }

  private drain(now: number, timedOut: boolean): Key[] {
    const keys: Key[] = [];
    for (;;) {
      if (this.pasting !== null) {
        const end = this.buffer.indexOf("\x1b[201~");
        if (end < 0) {
          this.pasting += this.buffer;
          this.buffer = "";
          break;
        }
        keys.push({ name: "paste", paste: this.pasting + this.buffer.slice(0, end) });
        this.pasting = null;
        this.buffer = this.buffer.slice(end + 6);
        continue;
      }
      if (this.buffer === "") break;
      const step = this.next(timedOut);
      if (step === null) break;
      this.buffer = this.buffer.slice(step.used);
      if (step.key) keys.push(step.key);
    }
    if (this.buffer !== "") this.since = now;
    return keys;
  }

  /** The first key of the buffer and how many characters it used; null when it needs more bytes. */
  private next(timedOut: boolean): { key: Key | null; used: number } | null {
    const s = this.buffer;
    const first = s.codePointAt(0) ?? 0;
    const char = String.fromCodePoint(first);
    if (first !== 0x1b) return { key: plain(char), used: char.length };
    if (s.length === 1) return timedOut ? { key: { name: "escape" }, used: 1 } : null;
    const second = s[1] ?? "";
    if (second === "[" && s[2] === "[") {
      // The Linux console's F1–F5 (`\x1b[[A` … `\x1b[[E`), which libuv's Windows console reader also sends when the
      // console has no VT input: one key, never an unknown sequence followed by the letter A–E as a key of its own.
      const letter = s[3];
      if (letter === undefined) return timedOut ? { key: { name: "unknown" }, used: 3 } : null;
      const index = "ABCDE".indexOf(letter);
      return { key: { name: index < 0 ? "unknown" : `f${index + 1}` }, used: 4 };
    }
    if (second === "[" || second === "O") {
      // CSI: parameters 0x30–0x3f, intermediates 0x20–0x2f, one final byte 0x40–0x7e.
      const match = CSI.exec(s);
      if (match === null) {
        if (CSI_PART.test(s) && !timedOut) return null;
        return { key: { name: "escape" }, used: 1 };
      }
      const [whole, params = "", , final = ""] = match;
      if (final === "~" && params === "200") {
        this.pasting = "";
        return { key: null, used: whole.length };
      }
      if (final === "R" && second === "[" && /^\d+;\d+$/u.test(params)) {
        const [row, col] = params.split(";").map(Number);
        this.onReport?.({ row: row ?? 0, col: col ?? 0 });
        return { key: null, used: whole.length };
      }
      const parts = params.split(";");
      const mod = Number(parts[1] ?? "1") - 1;
      const mods = mod > 0 ? { shift: (mod & 1) !== 0, alt: (mod & 2) !== 0, ctrl: (mod & 4) !== 0 } : {};
      const name = final === "~" ? TILDE_NAMES[parts[0] ?? ""] : CSI_NAMES[final];
      if (name === undefined) return { key: { name: "unknown" }, used: whole.length };
      return { key: clean({ name, ...mods }), used: whole.length };
    }
    // Alt plus a key: Esc then the key.
    const rest = String.fromCodePoint(s.codePointAt(1) ?? 0);
    if (rest === "\x1b") return { key: { name: "escape" }, used: 1 };
    const key = plain(rest);
    return { key: { ...key, alt: true }, used: 1 + rest.length };
  }
}

/** A key without its false modifier flags, so tests compare keys as written. */
function clean(key: Key): Key {
  const out: Key = { name: key.name };
  if (key.ctrl) out.ctrl = true;
  if (key.alt) out.alt = true;
  if (key.shift) out.shift = true;
  return out;
}

/** A key that is not part of an escape sequence: Enter, Tab, Backspace, Ctrl+letter, or a character. */
function plain(char: string): Key {
  const code = char.codePointAt(0) ?? 0;
  if (char === "\r" || char === "\n") return { name: "enter" };
  if (char === "\t") return { name: "tab" };
  if (code === 0x7f || code === 0x08) return { name: "backspace" };
  if (code === 0) return { name: "space", ctrl: true };
  if (code < 0x20) return { name: String.fromCharCode(code + 0x60), ctrl: true };
  if (char === " ") return { name: "space" };
  return { name: char };
}
