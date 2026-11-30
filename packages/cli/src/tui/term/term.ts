// The terminal's lifetime: entering the alternate screen in raw mode, measuring how wide it draws East Asian
// Ambiguous characters, and restoring it on every way out (a normal exit, Ctrl+C, SIGTERM, SIGHUP, an uncaught error,
// a hang-up). restore is idempotent, so every exit path may call it. Ctrl+Z restores first, stops the process, and on
// SIGCONT enters again and asks for a full redraw. Resizes are debounced on the trailing edge (40 ms after the last
// event, at most 120 ms after the first), so dragging a split pane redraws as it goes without a flood of frames.
// The terminal is reached only through the HostTty interface given to it (core's Host.tty), never process directly.

/** What term.ts needs from the terminal: the HostTty methods (structurally the same type as core's). */
export type TtyLike = {
  isTTY(): boolean;
  size(): { cols: number; rows: number };
  write(bytes: string): void;
  setRaw(on: boolean): void;
  onInput(fn: (chunk: string) => void): () => void;
  onResize(fn: () => void): () => void;
  onSignal(signal: "SIGTERM" | "SIGHUP" | "SIGINT" | "SIGCONT", fn: () => void): () => void;
  onFatal(fn: (error: unknown) => void): () => void;
  suspend(): void;
};

/** Alternate screen, cursor hidden, autowrap off (a full last column never scrolls), bracketed paste on, cleared. */
export const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[2J\x1b[H";
/** The reverse of ENTER, in reverse order: paste off, autowrap on, style reset, cursor shown, main screen. */
export const LEAVE = "\x1b[?2004l\x1b[?7h\x1b[0m\x1b[?25h\x1b[?1049l";

/** The trailing-edge resize debounce: 40 ms quiet, at most 120 ms from the first event. */
const RESIZE_QUIET_MS = 40;
const RESIZE_MAX_MS = 120;

/** Timers term.ts uses, injected so tests control time. */
export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/** A terminal session: enter() once, then restore() on any exit; events go to the handlers given. */
export class Terminal {
  private restored = true;
  private offs: (() => void)[] = [];
  private resizeTimer: unknown = null;
  private resizeFirst = 0;

  private readonly tty: TtyLike;
  private readonly timers: Timers;
  private readonly now: () => number;

  constructor(tty: TtyLike, timers: Timers, now: () => number) {
    this.tty = tty;
    this.timers = timers;
    this.now = now;
  }

  /** Whether the terminal is entered and not yet restored. */
  get active(): boolean {
    return !this.restored;
  }

  /**
   * Enters the alternate screen in raw mode and subscribes the handlers. onExit receives why the session must end
   * (a signal or a fatal error); the caller restores and ends its loop.
   */
  enter(handlers: {
    input: (chunk: string) => void;
    resize: () => void;
    resume: () => void;
    exit: (why: "SIGTERM" | "SIGHUP" | "SIGINT" | "fatal" | "exit", error?: unknown) => void;
  }): void {
    this.tty.setRaw(true);
    this.tty.write(ENTER);
    this.restored = false;
    this.resumed = handlers.resume;
    this.offs.push(
      this.tty.onInput(handlers.input),
      this.tty.onResize(() => this.debounceResize(handlers.resize)),
      this.tty.onSignal("SIGTERM", () => handlers.exit("SIGTERM")),
      this.tty.onSignal("SIGHUP", () => handlers.exit("SIGHUP")),
      this.tty.onSignal("SIGINT", () => handlers.exit("SIGINT")),
      this.tty.onSignal("SIGCONT", () => {
        if (!this.restored) return;
        this.tty.setRaw(true);
        this.tty.write(ENTER);
        this.restored = false;
        handlers.resume();
      }),
      this.tty.onFatal((error) => handlers.exit(error === null ? "exit" : "fatal", error)),
    );
  }

  /** Writes bytes while entered; a write after restore is dropped, so nothing lands on the main screen. */
  write(bytes: string): void {
    if (!this.restored && bytes !== "") this.tty.write(bytes);
  }

  /** Leaves raw mode and the alternate screen. Idempotent; errors from a hung-up terminal are swallowed. */
  restore(): void {
    if (this.restored) return;
    this.restored = true;
    try {
      this.tty.write(LEAVE);
    } catch {
      // EIO or EPIPE: the terminal is gone.
    }
    try {
      this.tty.setRaw(false);
    } catch {
      // As above.
    }
  }

  /** restore, and unsubscribe everything, cancelling a pending resize: the end of the session. */
  close(): void {
    this.restore();
    if (this.resizeTimer !== null) this.timers.clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    for (const off of this.offs.splice(0)) off();
  }

  /**
   * Ctrl+Z: restore the terminal, then stop; SIGCONT enters again (see enter). Where a process cannot stop itself
   * (Windows has no SIGTSTP), the terminal is entered again at once and the session goes on.
   */
  suspend(): void {
    this.restore();
    try {
      this.tty.suspend();
    } catch {
      this.tty.setRaw(true);
      this.tty.write(ENTER);
      this.restored = false;
      this.resumed?.();
    }
  }

  private resumed: (() => void) | null = null;

  private debounceResize(fire: () => void): void {
    const now = this.now();
    if (this.resizeTimer === null) this.resizeFirst = now;
    else this.timers.clearTimeout(this.resizeTimer);
    const wait = Math.max(0, Math.min(RESIZE_QUIET_MS, this.resizeFirst + RESIZE_MAX_MS - now));
    this.resizeTimer = this.timers.setTimeout(() => {
      this.resizeTimer = null;
      fire();
    }, wait);
  }
}

/**
 * The probe that measures the ambiguous width: draw `◆` at the top-left of the (cleared) alternate screen, then ask
 * for the cursor position; a terminal that draws it in one column answers column 2, a wide one column 3.
 */
export const AMBIGUOUS_PROBE = "\x1b[1;1H◆\x1b[6n";

/** The ambiguous width a cursor position report gives after AMBIGUOUS_PROBE. */
export function ambiguousFromReport(col: number): 1 | 2 {
  return col >= 3 ? 2 : 1;
}
