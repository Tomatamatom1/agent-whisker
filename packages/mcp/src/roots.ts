// Query client roots and convert local file URIs into directories for project resolution.
// Waits have a fixed deadline; remote hosts and paths for other platforms are not local directories.
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { Host } from "@agent-whisker/core";

/** Prefix for roots/list request IDs: `roots-<sequence>`. */
const ROOTS_ID_PREFIX = "roots-";

/**
 * How a wait ended: reply, client error, timeout, or input ending (including the server pausing
 * input after cutting off a client that does not read output).
 */
type RootsOutcome = "answered" | "error" | "timeout" | "input-ended";

/** Options for createRootsTracker. */
type RootsTrackerOptions = {
  /** Send a message to the client (server.ts send). */
  send(message: { jsonrpc: "2.0"; id: string; method: "roots/list" }): void;
  /**
   * Positive reply timeout in milliseconds (rootsTimeoutMs, default 2000). New requests do not reset an active wait's
   * deadline.
   */
  timeoutMs: number;
  /** host.platform selects Windows or POSIX file-URI conversion rules. */
  platform: Host["platform"];
  /** Write one log line (server.ts log via host.err). */
  log(line: string): void;
  /** Called synchronously once a request settles; the server starts queued calls here. */
  onSettled(outcome: RootsOutcome): void;
};

/** Tracker returned by createRootsTracker. */
type RootsTracker = {
  /**
   * Send a new roots/list request. If idle, start a timeoutMs wait and timer.
   * If already waiting, replace the request and ignore its eventual reply, but keep the original deadline:
   * otherwise repeated list_changed notifications without replies could starve queued calls forever.
   * pending() stays true until settled. No effect after stop().
   */
  request(): void;
  /**
   * Handle a client reply (id without method). Returns:
   * - "accepted": latest pending request, success or error; directory set and onSettled called.
   * - "stale": superseded or already settled request, including replies after timeout; discarded.
   * - "unknown": an ID never issued here; discarded.
   * The latter two leave state unchanged; the caller logs them.
   */
  onResponse(message: Readonly<Record<string, unknown>>): "accepted" | "stale" | "unknown";
  /** Whether a wait has started but not settled by reply, error, timeout or stop(). */
  pending(): boolean;
  /**
   * Directory from the first root of the most recently settled request. Returns null for no request,
   * no usable first root, client error or timeout; the caller falls back to host.cwd.
   */
  directory(): string | null;
  /**
   * Stop waiting at EOF or client cutoff: clear the timer, settle any pending wait as "input-ended"
   * with process-cwd fallback, and call onSettled. Future request() calls do nothing. Idempotent.
   */
  stop(): void;
};

/**
 * Create a RootsTracker. Only errors from options.send or onSettled propagate.
 * request() sends messages and starts a timer; expiry calls options.log and options.onSettled.
 * Set state and start the timer before sending, so the wait is consistent whatever send does.
 */
export function createRootsTracker(options: RootsTrackerOptions): RootsTracker {
  let sequence = 0;
  /** Latest request ID, or null before any request. */
  let latestId: string | null = null;
  let waiting = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let current: string | null = null;

  const clearTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  /** Settle the latest request on reply, error, timeout or EOF: set the directory, clear the timer and notify the server. */
  const settle = (outcome: RootsOutcome, directory: string | null): void => {
    clearTimer();
    waiting = false;
    current = directory;
    options.onSettled(outcome);
  };

  return {
    request() {
      if (stopped) return;
      sequence += 1;
      const id = `${ROOTS_ID_PREFIX}${sequence}`;
      latestId = id;
      // Start a timer only for a new wait; requests within it retain the same deadline.
      // Otherwise frequent list_changed notifications without replies would retain queued calls indefinitely.
      if (!waiting) {
        waiting = true;
        timer = setTimeout(() => {
          timer = undefined;
          // settle and stop clear the timer, so waiting should be true here; this is a defensive check.
          if (!waiting) return;
          options.log(
            `roots/list got no answer in ${options.timeoutMs} ms (the latest request is ${latestId}); using the working directory`,
          );
          settle("timeout", null);
        }, options.timeoutMs);
      }
      // Start the timer before sending so a send-handled output failure still releases queued calls at the deadline.
      options.send({ jsonrpc: "2.0", id, method: "roots/list" });
    },
    onResponse(message) {
      const id = message.id;
      if (typeof id !== "string" || !isOurId(id, sequence)) return "unknown";
      // Accept only the latest pending request. Discard superseded replies and all replies after settlement,
      // so late replies cannot switch projects after calls have already used the process working directory.
      if (id !== latestId || !waiting) return "stale";
      if (Object.hasOwn(message, "error")) {
        options.log(`roots/list ${id} was answered with an error; using the working directory`);
        settle("error", null);
        return "accepted";
      }
      settle("answered", firstRootPath(message.result, options.platform));
      return "accepted";
    },
    pending: () => waiting,
    directory: () => current,
    stop() {
      if (stopped) return;
      stopped = true;
      clearTimer();
      // No replies can arrive after EOF; settle immediately rather than waiting to reach the same cwd fallback.
      if (waiting) settle("input-ended", null);
    },
  };
}

/** Whether id was issued here: `roots-<n>`, with decimal n from 1 through sequence and no leading zeros. */
function isOurId(id: string, sequence: number): boolean {
  if (!id.startsWith(ROOTS_ID_PREFIX)) return false;
  const digits = id.slice(ROOTS_ID_PREFIX.length);
  if (!/^[1-9][0-9]{0,15}$/.test(digits)) return false;
  return Number(digits) <= sequence;
}

/**
 * Return the local path of the first root in `{ roots: [{ uri, name? }, …] }`.
 * Return null for an invalid shape, empty list, unusable first root, non-file URI or non-absolute path.
 * Only the first root counts, even if a later one has a usable file URI; null means process-cwd fallback.
 */
function firstRootPath(result: unknown, platform: Host["platform"]): string | null {
  if (result === null || typeof result !== "object") return null;
  const roots = (result as { roots?: unknown }).roots;
  if (!Array.isArray(roots) || roots.length === 0) return null;
  const first: unknown = roots[0];
  if (first === null || typeof first !== "object") return null;
  return fileUriToPath((first as { uri?: unknown }).uri, platform);
}

/**
 * Convert a file:// URI to a local absolute path, or return null.
 * Require the case-insensitive `file://` prefix: WHATWG URL would turn `file:relative/x` into
 * `file:///relative/x`, changing its meaning. fileURLToPath decodes UTF-8 escapes, but rejects encoded
 * separators (`%2F`, plus `%5C` on Windows). Accept only empty hosts or localhost on every platform;
 * URL normalizes localhost to empty. Check before fileURLToPath, since Windows would otherwise accept
 * remote UNC shares as project directories. Local drive URIs such as `file:///C:/x` remain valid.
 * Require a platform-absolute path without U+0000, as resolveProject expects. No filesystem access;
 * resolveProject handles nonexistent paths by returning no project.
 */
export function fileUriToPath(uri: unknown, platform: Host["platform"]): string | null {
  if (typeof uri !== "string" || !/^file:\/\//i.test(uri)) return null;
  const windows = platform === "win32";
  let path: string;
  try {
    const url = new URL(uri);
    if (url.hostname !== "") return null;
    path = fileURLToPath(url, { windows });
  } catch {
    return null;
  }
  if (path.includes("\u0000")) return null;
  return (windows ? win32 : posix).isAbsolute(path) ? path : null;
}
