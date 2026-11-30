// The loop: a terminal session around an App. Keys are decoded and handed to the app; a change asks for a frame,
// drawn at most once per FRAME_MS (holding j down draws only the last state); a resize or a resume draws everything
// again; the probe compares store stamps every 2 s (10 s when idle) and reads the page again only when they changed.
// Every way out restores the terminal before anything is printed, then the writes this session ran are printed to
// stderr as an audit, so they stay in the scrollback after the alternate screen is gone.
import { App, type AppOptions } from "./app.ts";
import { IDLE_AFTER_MS, POLL_ACTIVE_MS, POLL_IDLE_MS, probeStamp } from "./data/poll.ts";
import type { PageId } from "./model.ts";
import { ESC_WAIT_MS, KeyDecoder } from "./term/keys.ts";
import { encodeRow, type Frame, flush } from "./term/screen.ts";
import { AMBIGUOUS_PROBE, ambiguousFromReport, Terminal, type Timers, type TtyLike } from "./term/term.ts";
import type { Ambiguous } from "./term/width.ts";

/** At most one frame per 16 ms. */
const FRAME_MS = 16;
/** How long the ambiguous-width probe waits for the terminal's answer: 200 ms, then one column is assumed. */
const PROBE_MS = 200;

type TuiOptions = Omit<AppOptions, "cols" | "rows" | "ambiguous" | "timers" | "now"> & {
  tty: TtyLike;
  timers: Timers & { setInterval(fn: () => void, ms: number): unknown; clearInterval(handle: unknown): void };
  now: () => number;
  /** The data directory, whose stamp the probe takes. */
  home: string;
  /** Writes to stderr (the audit and a fatal error), after the terminal is restored. */
  err: (text: string) => void;
  /** Called with each frame drawn (tests check invariants on it). */
  onFrame?: (frame: Frame, bytes: string) => void;
  /** Called once the app exists (tests drive it). */
  onApp?: (app: App) => void;
  page: PageId;
};

/** Runs the interface until q, Ctrl+C or a signal; resolves to the exit code. */
export async function runTui(options: TuiOptions): Promise<number> {
  const { tty, timers, now } = options;
  const term = new Terminal(tty, timers, now);
  const decoder = new KeyDecoder();
  let finish: (code: number) => void = () => {};
  const done = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let ended = false;
  let failure: unknown = null;
  let app: App | null = null;
  let prev: Frame | null = null;
  let frameTimer: unknown = null;
  let escTimer: unknown = null;
  let pollTimer: unknown = null;
  let lastKey = now();
  let stamp = "";
  let reportWaiter: ((col: number) => void) | null = null;
  decoder.onReport = (report) => reportWaiter?.(report.col);

  const end = (code: number, error?: unknown) => {
    if (ended) return;
    ended = true;
    if (error !== undefined && error !== null) failure = error;
    if (frameTimer !== null) timers.clearTimeout(frameTimer);
    if (escTimer !== null) timers.clearTimeout(escTimer);
    if (pollTimer !== null) timers.clearInterval(pollTimer);
    app?.dispose();
    term.close();
    finish(code);
  };

  const draw = () => {
    frameTimer = null;
    if (ended || app === null || !term.active) return;
    try {
      const { cols } = app.model;
      const frame = app.view().map((row) => encodeRow(row, cols, app?.model.paint ?? { ambiguous: 1, colour: false }));
      const bytes = flush(frame, prev);
      prev = frame;
      term.write(bytes);
      options.onFrame?.(frame, bytes);
      if (app.model.quit) end(0);
    } catch (error) {
      end(1, error);
    }
  };
  const request = () => {
    if (frameTimer === null && !ended) frameTimer = timers.setTimeout(draw, FRAME_MS);
  };

  const keys = (list: ReturnType<KeyDecoder["feed"]>) => {
    for (const key of list) {
      if (ended || app === null) return;
      try {
        app.key(key);
      } catch (error) {
        end(1, error);
        return;
      }
    }
    request();
  };

  term.enter({
    input: (chunk) => {
      lastKey = now();
      keys(decoder.feed(chunk, now()));
      if (decoder.waiting) {
        if (escTimer !== null) timers.clearTimeout(escTimer);
        escTimer = timers.setTimeout(() => {
          escTimer = null;
          keys(decoder.flush(now(), true));
        }, ESC_WAIT_MS);
      }
    },
    resize: () => {
      if (app === null) return;
      const size = tty.size();
      app.resize(size.cols, size.rows);
      prev = null;
      request();
    },
    resume: () => {
      prev = null;
      if (app !== null) {
        const size = tty.size();
        app.resize(size.cols, size.rows);
      }
      request();
    },
    exit: (why, error) => {
      if (why === "SIGTERM") end(143);
      else if (why === "SIGHUP") end(129);
      else if (why === "SIGINT") end(130);
      else if (why === "fatal") end(1, error);
      else end(0);
    },
  });

  const ambiguous = await measureAmbiguous(options.env, tty, timers, (fn) => {
    reportWaiter = fn;
  });
  reportWaiter = null;
  if (ended) return report(options, await done, null, failure);
  const size = tty.size();
  app = new App({ ...options, cols: size.cols, rows: size.rows, ambiguous, timers, now });
  app.onChange = request;
  app.onSuspend = () => {
    prev = null;
    term.suspend();
  };
  options.onApp?.(app);
  request();
  // The probe's first stamp is taken once the first reads are done (taskstate's state file is known by then), so the
  // poller compares against what the screen shows.
  void app.start().then(
    () => {
      if (app !== null) stamp = JSON.stringify(probeStamp(options.home, app.model.taskstateState));
      request();
    },
    (error) => end(1, error),
  );
  let lastPoll = now();
  pollTimer = timers.setInterval(() => {
    if (ended || app === null || !term.active || stamp === "") return;
    const idle = now() - lastKey > IDLE_AFTER_MS;
    const paused = app.model.status?.kind === "paused";
    if ((idle || paused) && now() - lastPoll < POLL_IDLE_MS) return;
    lastPoll = now();
    // While a call runs the stamp is left as it was, so a change that lands meanwhile is still seen on the next tick.
    if (!app.idle) return;
    const next = JSON.stringify(probeStamp(options.home, app.model.taskstateState));
    if (next === stamp && !paused) return;
    stamp = next;
    void app.refresh();
  }, POLL_ACTIVE_MS);

  const code = await done;
  return report(options, code, app, failure);
}

/** After the terminal is restored: the audit of writes, and the error that ended the session, on stderr. */
function report(options: TuiOptions, code: number, app: App | null, failure: unknown): number {
  if (failure !== null) {
    const message = failure instanceof Error ? failure.message : String(failure);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the message goes to a terminal.
    options.err(`error: Internal: ${message.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "?")}\n`);
  }
  const audit = app?.model.audit ?? [];
  if (audit.length > 0) {
    const lines = [
      app?.model.t("auditTitle") ?? "",
      ...audit.map((entry) => `  ${entry.ok ? "ok    " : "failed"} $ ${entry.command}`),
    ];
    options.err(`${lines.join("\n")}\n`);
  }
  return code;
}

/**
 * The terminal's ambiguous width: AGENT_WHISKER_TUI_AMBIGUOUS (wide or narrow) when set; otherwise the probe, waiting
 * PROBE_MS for the cursor position report (one column when none comes).
 */
async function measureAmbiguous(
  env: Readonly<Record<string, string | undefined>>,
  tty: TtyLike,
  timers: Timers,
  wait: (fn: (col: number) => void) => void,
): Promise<Ambiguous> {
  const given = env.AGENT_WHISKER_TUI_AMBIGUOUS;
  if (given === "wide") return 2;
  if (given === "narrow") return 1;
  return new Promise<Ambiguous>((resolve) => {
    const timer = timers.setTimeout(() => resolve(1), PROBE_MS);
    wait((col) => {
      timers.clearTimeout(timer);
      resolve(ambiguousFromReport(col));
    });
    tty.write(AMBIGUOUS_PROBE);
  });
}
