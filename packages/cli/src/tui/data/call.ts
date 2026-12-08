// The interface's only way to data: the CLI's own commands with --json, called in this process through runCli (each
// call opens the store and closes it before it returns, so an idle interface holds no lock and never blocks `index
// repair`), and taskstate's --json answers through Host.run. One call at a time (a single-flight queue): node:sqlite
// is synchronous, so keys pressed meanwhile wait in stdin and are handled in order afterwards. The interface never
// parses text meant for people: an answer that is not JSON, or JSON of a schema it does not know, is an error.
import type { Host } from "@agent-whisker/core";

/** A call's answer: the parsed JSON, or why it failed (the error's code and message, and the exit code). */
export type CallResult =
  | { ok: true; json: unknown; text: string }
  | { ok: false; code: string; message: string; exit: number };

/** The two kinds of calls; a test replaces either to record or fake them. */
export type Runner = {
  /** `agent-whisker <argv> --json [--cwd <cwd>]`, in this process. */
  cli(argv: readonly string[]): Promise<CallResult>;
  /** `taskstate <argv>`, the standalone script, through host.run with this Node; json: append --json and parse. */
  taskstate(argv: readonly string[], json: boolean): Promise<CallResult>;
};

/** How runCli is reached: passed in by the command, so this file does not import run.ts (which imports the command). */
type EmbeddedCli = (argv: readonly string[], host: Host) => Promise<number>;

/** taskstate's `taskstate: <message>` line on stderr, or Internal with the whole text. */
function taskstateError(stderr: string, exit: number): { ok: false; code: string; message: string; exit: number } {
  const match = /^taskstate: (.*)$/mu.exec(stderr);
  if (match === null) return { ok: false, code: "Internal", message: stderr.trim() || `exit ${exit}`, exit };
  return { ok: false, code: "Taskstate", message: match[1] ?? "", exit };
}

/**
 * The real Runner over host: cli calls run(argv) with a copy of host whose out and err are captured and whose tty is
 * removed (a nested command must never touch the terminal), and --cwd cwd so every call sees the interface's project.
 * taskstate runs `host.execPath <taskstatePath> …` in cwd with a 15-second deadline.
 */
export function hostRunner(host: Host, run: EmbeddedCli, taskstatePath: string, cwd: string): Runner {
  let queue: Promise<unknown> = Promise.resolve();
  const single = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };
  return {
    cli: (argv) =>
      single(async () => {
        const out: string[] = [];
        const err: string[] = [];
        const { tty: _tty, ...rest } = host;
        const inner: Host = { ...rest, out: (text) => void out.push(text), err: (text) => void err.push(text) };
        const sep = argv.indexOf("--");
        const full =
          sep === -1
            ? [...argv, "--json", "--cwd", cwd]
            : [...argv.slice(0, sep), "--json", "--cwd", cwd, ...argv.slice(sep)];
        const exit = await run(full, inner);
        // A failure answers `{ schema, error: { code, message } }`; a command may also fail and still answer its
        // result (doctor exits 1 when a check fails): that answer counts.
        const result = parsed(out.join(""));
        const error = result.ok ? (result.json as { error?: unknown } | null)?.error : undefined;
        if (typeof error === "object" && error !== null) {
          const { code, message } = error as { code?: unknown; message?: unknown };
          return { ok: false, code: String(code), message: String(message), exit };
        }
        return result;
      }),
    taskstate: (argv, json) =>
      single(async () => {
        const answer = host.run(host.execPath, [taskstatePath, ...argv, ...(json ? ["--json"] : [])], {
          cwd,
          timeoutMs: 15_000,
        });
        if (answer.code !== 0) return taskstateError(answer.stderr, answer.code ?? 1);
        if (!json) return { ok: true, json: null, text: answer.stdout };
        const result = parsed(answer.stdout);
        if (result.ok && (result.json as { schema?: unknown } | null)?.schema !== 1)
          return {
            ok: false,
            code: "Schema",
            message: "taskstate answered a schema this interface does not know",
            exit: 1,
          };
        return result;
      }),
  };
}

function parsed(text: string): CallResult {
  try {
    return { ok: true, json: JSON.parse(text), text };
  } catch {
    return { ok: false, code: "NotJson", message: "the command did not answer JSON", exit: 1 };
  }
}
