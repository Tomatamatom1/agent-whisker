import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { Host } from "@agent-whisker/core";

const ROOTS_ID_PREFIX = "roots-";

/** input-ended includes the server pausing input after cutting off a client that does not read output. */
type RootsOutcome = "answered" | "error" | "timeout" | "input-ended";

type RootsTrackerOptions = {
  send(message: { jsonrpc: "2.0"; id: string; method: "roots/list" }): void;
  /** New requests do not reset an active wait's deadline. */
  timeoutMs: number;
  platform: Host["platform"];
  log(line: string): void;
  /** The server starts queued calls here. */
  onSettled(outcome: RootsOutcome): void;
};

type RootsTracker = {
  /**
   * A request while waiting replaces the earlier one but keeps its deadline: otherwise repeated list_changed
   * notifications without replies could starve queued calls forever.
   */
  request(): void;
  onResponse(message: Readonly<Record<string, unknown>>): "accepted" | "stale" | "unknown";
  pending(): boolean;
  /** null: the caller falls back to host.cwd. */
  directory(): string | null;
  stop(): void;
};

export function createRootsTracker(options: RootsTrackerOptions): RootsTracker {
  let sequence = 0;
  let latestId: string | null = null;
  let waiting = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let current: string | null = null;

  const clearTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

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
      if (!waiting) {
        waiting = true;
        timer = setTimeout(() => {
          timer = undefined;
          if (!waiting) return;
          options.log(
            `roots/list got no answer in ${options.timeoutMs} ms (the latest request is ${latestId}); using the working directory`,
          );
          settle("timeout", null);
        }, options.timeoutMs);
      }
      // The timer starts before sending, so that an output failure send handles still releases queued calls.
      options.send({ jsonrpc: "2.0", id, method: "roots/list" });
    },
    onResponse(message) {
      const id = message.id;
      if (typeof id !== "string" || !isOurId(id, sequence)) return "unknown";
      // A late reply must not switch projects after calls have already used the process working directory.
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
      if (waiting) settle("input-ended", null);
    },
  };
}

function isOurId(id: string, sequence: number): boolean {
  if (!id.startsWith(ROOTS_ID_PREFIX)) return false;
  const digits = id.slice(ROOTS_ID_PREFIX.length);
  if (!/^[1-9][0-9]{0,15}$/.test(digits)) return false;
  return Number(digits) <= sequence;
}

/** Only the first root counts, even if a later one has a usable file URI. */
function firstRootPath(result: unknown, platform: Host["platform"]): string | null {
  if (result === null || typeof result !== "object") return null;
  const roots = (result as { roots?: unknown }).roots;
  if (!Array.isArray(roots) || roots.length === 0) return null;
  const first: unknown = roots[0];
  if (first === null || typeof first !== "object") return null;
  return fileUriToPath((first as { uri?: unknown }).uri, platform);
}

/**
 * The `file://` prefix is required: WHATWG URL would turn `file:relative/x` into `file:///relative/x`. The host is
 * checked before fileURLToPath (URL normalizes localhost to empty), since Windows would otherwise accept remote UNC
 * shares as project directories.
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
