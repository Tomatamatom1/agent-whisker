// A headless terminal for the terminal interface's tests: a HostTty whose output is parsed into a grid of cells, as a
// real terminal would draw it, for the subset of escape sequences the interface writes (CUP, EL, ED, SGR, the private
// modes ?1049 ?25 ?7 ?2004 ?2026, and the cursor position request 6n, which it answers). Every frame (the end of a
// synchronized update) is checked against the frame invariants; a broken one is recorded in `violations`.

import { type Ambiguous, clusters } from "../../packages/cli/src/tui/term/width.ts";
import type { HostTty } from "../../packages/core/src/host.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: the sequences parsed start with ESC.
const CSI = /^\x1b\[([?]?)([0-9;]*)([A-Za-z~])/u;
type Cell = { ch: string; wide: "no" | "head" | "tail"; fg: string | null; inverse: boolean };
const blank = (): Cell => ({ ch: " ", wide: "no", fg: null, inverse: false });

export class VirtualTerminal implements HostTty {
  cols: number;
  rows: number;
  /** How wide this terminal draws ambiguous characters (what the probe should measure). */
  readonly ambiguous: Ambiguous;
  grid: Cell[][];
  private main: Cell[][];
  altScreen = false;
  cursorVisible = true;
  autowrap = true;
  paste = false;
  rawMode = false;
  frames = 0;
  lastWrite = 0;
  written = "";
  suspended = 0;
  readonly violations: string[] = [];
  /** The highest share of coloured cells seen in a frame. */
  maxColour = 0;
  private row = 0;
  private col = 0;
  private fg: string | null = null;
  private inverse = false;
  private inputs: ((chunk: string) => void)[] = [];
  private resizes: (() => void)[] = [];
  private signals = new Map<string, (() => void)[]>();
  private fatals: ((error: unknown) => void)[] = [];
  /** Refuse writes (EIO) from now on: a terminal that hung up. */
  hungUp = false;

  constructor(cols: number, rows: number, ambiguous: Ambiguous = 1) {
    this.cols = cols;
    this.rows = rows;
    this.ambiguous = ambiguous;
    this.grid = this.empty();
    this.main = this.grid;
  }

  private empty(): Cell[][] {
    return Array.from({ length: this.rows }, () => Array.from({ length: this.cols }, blank));
  }

  // HostTty
  isTTY = () => true;
  size = () => ({ cols: this.cols, rows: this.rows });
  setRaw = (on: boolean) => {
    this.rawMode = on;
  };
  onInput = (fn: (chunk: string) => void) => this.add(this.inputs, fn);
  onResize = (fn: () => void) => this.add(this.resizes, fn);
  onSignal = (signal: string, fn: () => void) => {
    const list = this.signals.get(signal) ?? [];
    this.signals.set(signal, list);
    return this.add(list, fn);
  };
  onFatal = (fn: (error: unknown) => void) => this.add(this.fatals, fn);
  suspend = () => {
    this.suspended++;
  };
  write = (bytes: string) => {
    if (this.hungUp) throw Object.assign(new Error("EIO"), { code: "EIO" });
    this.written += bytes;
    this.lastWrite = Date.now();
    this.parse(bytes);
  };

  private add<T>(list: T[], fn: T): () => void {
    list.push(fn);
    return () => {
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    };
  }

  /** Types text (raw bytes, escape sequences included). */
  type(text: string): void {
    this.lastWrite = Date.now();
    for (const fn of [...this.inputs]) fn(text);
  }
  /** Changes the size and reports it as SIGWINCH would. */
  resize(cols: number, rows: number): void {
    this.lastWrite = Date.now();
    this.cols = cols;
    this.rows = rows;
    this.grid = this.empty();
    if (!this.altScreen) this.main = this.grid;
    for (const fn of [...this.resizes]) fn();
  }
  signal(name: string): void {
    for (const fn of [...(this.signals.get(name) ?? [])]) fn();
  }
  fatal(error: unknown): void {
    for (const fn of [...this.fatals]) fn(error);
  }
  get listening(): number {
    return (
      this.inputs.length +
      this.resizes.length +
      this.fatals.length +
      [...this.signals.values()].reduce((n, l) => n + l.length, 0)
    );
  }

  /** The screen as text, one line per row, trailing spaces removed. */
  screen(): string {
    return this.grid
      .map((row) =>
        row
          .filter((cell) => cell.wide !== "tail")
          .map((cell) => cell.ch)
          .join("")
          .trimEnd(),
      )
      .join("\n");
  }

  /** Waits until the screen matches pattern (max timeoutMs), then settles; for answers that arrive after a debounce. */
  async waitFor(pattern: RegExp, timeoutMs = 15_000): Promise<void> {
    const start = Date.now();
    while (!pattern.test(this.screen()) && Date.now() - start < timeoutMs)
      await new Promise((resolve) => setTimeout(resolve, 20));
    await this.settle();
  }

  /** Waits until nothing has been written for quietMs and no loading mark shows (max 5 s). */
  async settle(quietMs = 150): Promise<void> {
    const start = Date.now();
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const quiet = Date.now() - this.lastWrite >= quietMs;
      if (
        quiet &&
        !/[⟳~] /u.test(
          this.grid
            .at(-2)
            ?.map((c) => c.ch)
            .join("") ?? "",
        )
      )
        return;
      if (Date.now() - start > 5000) return;
    }
  }

  private parse(bytes: string): void {
    let i = 0;
    while (i < bytes.length) {
      const ch = bytes[i] ?? "";
      if (ch === "\x1b") {
        const m = CSI.exec(bytes.slice(i));
        if (m === null) {
          this.violations.push(`unknown escape at ${JSON.stringify(bytes.slice(i, i + 8))}`);
          i++;
          continue;
        }
        this.csi(m[1] ?? "", m[2] ?? "", m[3] ?? "");
        i += m[0].length;
        continue;
      }
      const next = bytes.indexOf("\x1b", i);
      const text = bytes.slice(i, next < 0 ? bytes.length : next);
      this.text(text);
      i += text.length;
    }
  }

  private csi(priv: string, params: string, final: string): void {
    const nums = params.split(";").map((p) => (p === "" ? 0 : Number(p)));
    if (priv === "?") {
      const on = final === "h";
      for (const mode of nums) {
        if (mode === 1049) {
          if (on && !this.altScreen) {
            this.main = this.grid;
            this.grid = this.empty();
          } else if (!on && this.altScreen) this.grid = this.main;
          this.altScreen = on;
        } else if (mode === 25) this.cursorVisible = on;
        else if (mode === 7) this.autowrap = on;
        else if (mode === 2004) this.paste = on;
        else if (mode === 2026 && !on) this.frameDone();
      }
      return;
    }
    if (final === "H") {
      this.row = Math.max(0, (nums[0] || 1) - 1);
      this.col = Math.max(0, (nums[1] || 1) - 1);
    } else if (final === "K") {
      const row = this.grid[this.row];
      if (row) for (let c = this.col; c < this.cols; c++) row[c] = blank();
    } else if (final === "J") {
      for (const row of this.grid) for (let c = 0; c < row.length; c++) row[c] = blank();
    } else if (final === "m") {
      for (const n of nums) {
        if (n === 0) {
          this.fg = null;
          this.inverse = false;
        } else if (n === 7) this.inverse = true;
        else if (n >= 30 && n <= 37) this.fg = String(n);
        else if (n === 39) this.fg = null;
        else if (![1, 2, 22].includes(n)) this.violations.push(`SGR ${n} outside the palette`);
      }
    } else if (final === "n" && nums[0] === 6) {
      // Answer the probe as this terminal draws the character just written.
      const answer = `\x1b[${this.row + 1};${this.col + 1}R`;
      queueMicrotask(() => this.type(answer));
    } else this.violations.push(`unexpected CSI ${priv}${params}${final}`);
  }

  private text(text: string): void {
    for (const cluster of clusters(text, this.ambiguous)) {
      const code = cluster.text.codePointAt(0) ?? 0;
      if (code < 0x20 || (code >= 0x7f && code < 0xa0)) {
        this.violations.push(`control character U+${code.toString(16)} drawn`);
        continue;
      }
      if (cluster.width === 0) continue;
      const row = this.grid[this.row];
      if (row === undefined) return;
      if (this.col + cluster.width > this.cols) {
        if (this.altScreen) this.violations.push(`row ${this.row + 1} overflows ${this.cols} columns`);
        this.col = this.cols;
        continue;
      }
      const cell: Cell = {
        ch: cluster.text,
        wide: cluster.width === 2 ? "head" : "no",
        fg: this.fg,
        inverse: this.inverse,
      };
      // Overwriting either half of an old wide character erases its other half, as terminals do.
      const end = this.col + cluster.width;
      if (row[this.col]?.wide === "tail" && this.col > 0) row[this.col - 1] = blank();
      if (row[end - 1]?.wide === "head" && end < this.cols) row[end] = blank();
      row[this.col] = cell;
      if (cluster.width === 2) row[this.col + 1] = { ...cell, ch: "", wide: "tail" };
      this.col += cluster.width;
    }
  }

  /** The invariants every frame keeps. */
  private frameDone(): void {
    this.frames++;
    if (!this.altScreen) return;
    let coloured = 0;
    this.grid.forEach((row, r) => {
      row.forEach((cell, c) => {
        if (cell.wide === "tail" && row[c - 1]?.wide !== "head")
          this.violations.push(`half a wide character at ${r + 1}:${c + 1}`);
        if (cell.wide === "head" && row[c + 1]?.wide !== "tail")
          this.violations.push(`wide character cut at ${r + 1}:${c + 1}`);
        if (cell.ch.includes("\x1b")) this.violations.push(`escape in a cell at ${r + 1}:${c + 1}`);
        if (cell.fg !== null) coloured++;
      });
      if (row.length !== this.cols) this.violations.push(`row ${r + 1} is ${row.length} cells`);
    });
    if (this.cursorVisible) this.violations.push("cursor visible during a frame");
    this.maxColour = Math.max(this.maxColour, coloured / (this.cols * this.rows));
  }
}
