// restore is idempotent, so every exit path may call it. Resizes are debounced on the trailing edge, so dragging a
// split pane redraws as it goes without a flood of frames.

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

/** Autowrap off: a full last column never scrolls. */
export const ENTER = "\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[2J\x1b[H";
export const LEAVE = "\x1b[?2004l\x1b[?7h\x1b[0m\x1b[?25h\x1b[?1049l";

const RESIZE_QUIET_MS = 40;
const RESIZE_MAX_MS = 120;

/** Injected so tests control time. */
export type Timers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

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

  get active(): boolean {
    return !this.restored;
  }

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

  /** A write after restore is dropped, so nothing lands on the main screen. */
  write(bytes: string): void {
    if (!this.restored && bytes !== "") this.tty.write(bytes);
  }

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

  close(): void {
    this.restore();
    if (this.resizeTimer !== null) this.timers.clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    for (const off of this.offs.splice(0)) off();
  }

  /** Windows has no SIGTSTP: the terminal is entered again at once and the session goes on. */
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

/** A terminal that draws `◆` in one column answers column 2, a wide one column 3. */
export const AMBIGUOUS_PROBE = "\x1b[1;1H◆\x1b[6n";

export function ambiguousFromReport(col: number): 1 | 2 {
  return col >= 3 ? 2 : 1;
}
