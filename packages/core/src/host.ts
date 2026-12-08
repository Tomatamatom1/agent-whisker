// Host, the single channel through which product entry points touch the outside environment
// (docs/architecture.md#package-boundaries), and its real implementation systemHost.
import { execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readdirSync, statSync } from "node:fs";
import { constants, homedir, hostname } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { invalidEvent } from "./errors.ts";
import type { BlobObserver, SessionObserver, StateOpenObserver } from "./observers.ts";

/** fetch is the process's only way out to the network; only reranking, extraction and embedding use it. */
export type Host = {
  storeIO?: {
    blobs?: Partial<BlobObserver>;
    stateOpen?: Partial<StateOpenObserver>;
    sessions?: Partial<SessionObserver>;
    /** Observe only. Within one search each blob is read once. */
    onBlobRead?: (hash: string) => void;
  };
  /** Test overrides, in milliseconds, so a fake endpoint that never answers need not be waited out. */
  rerankTimeouts?: { callMs?: number; totalMs?: number };
  /** The key kept for the URL's address, used when env sets no AGENT_WHISKER_RERANK_KEY; null when none is kept for
   * that address. Called only just before the first request; a throw makes the search fall back. */
  rerankKey?: (url: string) => string | null;
  embedTimeouts?: { queryMs?: number; batchMs?: number };
  /** Receives each Herdr mod file operation after it completes. */
  onFileOperation?: (operation: { op: "mkdir" | "write" | "rename" | "remove"; path: string; from?: string }) => void;
  platform: "darwin" | "linux" | "win32"; // any other process.platform value maps to "linux"
  env: Readonly<Record<string, string | undefined>>;
  uid?: number;
  homeDir: string;
  cwd: string;
  hostname: string;
  execPath: string;
  nodeVersion: string; // e.g. "26.13.1"
  now(): number;
  /** Runs without a shell, with this project's secrets left out of the child's env. On the deadline (default 20 s) or
   *  output cap (default 8 MiB combined) the command is killed and code is null; a command that cannot start gives 127. */
  run(
    command: string,
    args: readonly string[],
    options?: { input?: string; timeoutMs?: number; cwd?: string; maxOutputBytes?: number },
  ): { code: number | null; stdout: string; stderr: string };
  probe?(
    command: string,
    args: readonly string[],
    options: { cwd: string; timeoutMs: number },
  ): Promise<ReturnType<Host["run"]>>;
  /** Starts a program that outlives this process and returns at once, with run's environment. On Windows a working
   *  directory cannot be removed while a process lives in it, so give a long-lived child a cwd of nobody's. When the
   *  log cannot be opened the program starts anyway. */
  startDetached(command: string, args: readonly string[], options?: { cwd?: string; log?: string }): boolean;
  spawnMcpWorker?(options?: {
    agents?: { ok: false } | { ok: true; on: readonly string[]; off: readonly string[] };
  }): { stdin: Writable; stdout: Readable; close(): void } | null;
  fetch: HostFetch;
  out(text: string): void;
  err(text: string): void;
  tty?: HostTty;
};

/**
 * Lazy by contract: only calling a method reaches process.stdin, process.stdout or process.on. `agent-whisker mcp`
 * speaks JSON-RPC over the same streams, which must never be put in raw mode, decoded or paused. Methods are plain
 * functions, not getters, so copying a Host with `{ ...host }` calls none of them.
 *
 * - isOutTTY is optional so an older fake still fits; callers fall back on isTTY.
 * - onFatal also runs on exit, so the terminal is restored before an error is printed; an uncaught error is rethrown
 *   on the next turn so the process still ends as Node ends it.
 * - suspend sends SIGTSTP, which Windows lacks (process.kill throws there), so callers offer it only off Windows.
 */
export type HostTty = {
  isTTY(): boolean;
  isOutTTY?(): boolean;
  size(): { cols: number; rows: number };
  write(bytes: string): void;
  setRaw(on: boolean): void;
  onInput(fn: (chunk: string) => void): () => void;
  onResize(fn: () => void): () => void;
  onSignal(signal: "SIGTERM" | "SIGHUP" | "SIGINT" | "SIGCONT", fn: () => void): () => void;
  onFatal(fn: (error: unknown) => void): () => void;
  suspend(): void;
};

/**
 * Resolves once the status line and headers arrive. A redirect is not followed, so the body is never sent on to the
 * address a 3xx names (another host, or plain http). Node's fetch rejects with TypeError and the reason in
 * error.cause.code. Never write request headers into logs or error messages: they carry the gateway key.
 */
export type HostFetch = (
  url: string,
  init: { method: "POST"; headers: Readonly<Record<string, string>>; body: string; signal: AbortSignal },
) => Promise<{ status: number; body: ReadableStream<Uint8Array> | null }>;

const AGENT_WHISKER_HOME_ENV = "AGENT_WHISKER_HOME";

const DEFAULT_HOME_NAME = ".agent-whisker";

/**
 * Secrets that Host.run leaves out of every child's environment: every program it starts is another's and none needs
 * them, while a model's shell in an agent program would show them to the model. host.env keeps them for this process.
 */
const WITHHELD_ENV = ["AGENT_WHISKER_RERANK_KEY", "AGENT_WHISKER_EXTRACT_KEY"] as const;

const RUN_DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Combined over stdout and stderr, not per stream: Node's spawnSync counts maxBuffer over all pipes (measured on Node
 * 26.13.1: after a full 8 MiB on stdout, one more byte on stderr reports ENOBUFS). Exactly the cap is allowed.
 */
export const RUN_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

/** The exit code shells use for "command not found". */
export const RUN_NOT_STARTED_CODE = 127;

/**
 * AGENT_WHISKER_HOME is returned as is, unnormalized, so the same value gives the same result in every entry point. A
 * relative one (`~/x` included: no shell expands `~` here) is refused, because the CLI, MCP and the background
 * service run in different working directories and would resolve it to different data directories.
 */
export function resolveHome(env: Readonly<Record<string, string | undefined>>, homeDir: string): string {
  if (typeof env !== "object" || env === null) throw invalidEvent("resolveHome needs an environment object");
  const custom = env[AGENT_WHISKER_HOME_ENV];
  if (custom !== undefined && custom !== "") {
    if (typeof custom !== "string" || custom.includes("\u0000") || !isAbsolute(custom)) {
      throw invalidEvent(`${AGENT_WHISKER_HOME_ENV} must be an absolute path`);
    }
    return custom;
  }
  if (typeof homeDir !== "string" || homeDir === "" || homeDir.includes("\u0000") || !isAbsolute(homeDir)) {
    throw invalidEvent("the home directory must be an absolute path");
  }
  return join(homeDir, DEFAULT_HOME_NAME);
}

/**
 * env, cwd and the rest are a snapshot taken now; env has a null prototype, so `env.constructor` is undefined.
 * On macOS pipe writes are asynchronous, so an exiting caller sets process.exitCode instead of calling
 * process.exit(), or unwritten output is lost.
 */
export function systemHost(): Host {
  const env: Record<string, string | undefined> = Object.assign(Object.create(null), process.env);
  Object.freeze(env);
  const childEnv: Record<string, string | undefined> = { ...env };
  for (const name of WITHHELD_ENV) delete childEnv[name];
  const platform = platformOf(process.platform);
  const host: Host = {
    platform,
    ...(process.getuid ? { uid: process.getuid() } : {}),
    env,
    homeDir: homedir(),
    cwd: process.cwd(),
    hostname: hostname(),
    execPath: process.execPath,
    nodeVersion: process.versions.node,
    now: () => Date.now(),
    run: (command, args, options) => runCommand(childEnv, command, args, options),
    ...(platform === "win32" ? {} : { probe: posixProbe(childEnv) }),
    startDetached: (command, args, options) => startDetached(childEnv, command, args, options),
    spawnMcpWorker({ agents } = {}) {
      const entry = process.argv[1];
      if (env.AGENT_WHISKER_MCP_WORKER === "1" || !entry || agents?.ok === false) return null;
      try {
        if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) return null;
        const child = spawn(host.execPath, [...process.execArgv, entry, "mcp"], {
          cwd: this?.cwd ?? host.cwd,
          env: {
            ...env,
            ...(agents ? { AGENT_WHISKER_AGENTS: agents.off.length ? agents.on.join(",") : "all" } : {}),
            AGENT_WHISKER_MCP_WORKER: "1",
            AGENT_WHISKER_PRAISE: "off",
          },
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        });
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          child.stdin.destroy();
          child.stdout.destroy();
          if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGKILL");
        };
        child.on("error", close);
        child.stdin.on("error", close);
        child.stdout.on("error", close);
        return { stdin: child.stdin, stdout: child.stdout, close };
      } catch {
        return null;
      }
    },
    fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers }, redirect: "manual" }),
    out: (text) => {
      process.stdout.write(text);
    },
    err: (text) => {
      process.stderr.write(text);
    },
    tty: systemTty(),
  };
  return Object.freeze(host);
}

function posixProbe(env: NodeJS.ProcessEnv): NonNullable<Host["probe"]> {
  return (command, args, { cwd, timeoutMs }) =>
    new Promise((resolve) => {
      const child = execFile(
        command,
        args,
        { cwd, env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: RUN_OUTPUT_MAX_BYTES },
        (error, stdout, stderr) => {
          const code = error ? error.code : 0;
          if (typeof code === "number") {
            resolve({ code, stdout, stderr });
          } else if (error?.signal || error?.killed || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            resolve({ code: null, stdout, stderr });
          } else {
            resolve({ code: RUN_NOT_STARTED_CODE, stdout: "", stderr: "" });
          }
        },
      );
      child.stdin?.end();
    });
}

/** process.stdout.write is synchronous on a terminal on every platform Node supports. */
function systemTty(): HostTty {
  const tty: HostTty = {
    isTTY: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
    isOutTTY: () => process.stdout.isTTY === true,
    size: () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 }),
    write(bytes) {
      try {
        process.stdout.write(bytes);
      } catch {
        // A terminal that hung up (EIO, EPIPE): nothing more can be shown on it.
      }
    },
    setRaw(on) {
      if (typeof process.stdin.setRawMode === "function") process.stdin.setRawMode(on);
    },
    onInput(fn) {
      const decoder = new TextDecoder("utf-8");
      const listener = (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        if (text !== "") fn(text);
      };
      process.stdin.on("data", listener);
      process.stdin.resume();
      return () => {
        process.stdin.off("data", listener);
        process.stdin.pause();
      };
    },
    onResize(fn) {
      process.stdout.on("resize", fn);
      return () => process.stdout.off("resize", fn);
    },
    onSignal: (signal, fn) => onProcessSignal(signal, fn),
    onFatal(fn) {
      const fatal = (error: unknown) => {
        remove();
        fn(error);
        setImmediate(() => {
          throw error;
        });
      };
      const exit = () => fn(null);
      const remove = () => {
        process.off("uncaughtException", fatal);
        process.off("unhandledRejection", fatal);
        process.off("exit", exit);
      };
      process.on("uncaughtException", fatal);
      process.on("unhandledRejection", fatal);
      process.on("exit", exit);
      return remove;
    },
    suspend: () => {
      process.kill(process.pid, "SIGTSTP");
    },
  };
  return Object.freeze(tty);
}

/**
 * A signal this system lacks (SIGCONT on Windows) gets no listener: Node would add a plain event listener for an
 * unknown name, and this keeps that from depending on Node's internals.
 */
export function onProcessSignal(
  signal: string,
  fn: () => void,
  known: Readonly<Record<string, number | undefined>> = constants.signals,
  target: Pick<NodeJS.EventEmitter, "on" | "off"> = process,
): () => void {
  if (known[signal] === undefined) return () => {};
  target.on(signal, fn);
  return () => {
    target.off(signal, fn);
  };
}

function platformOf(platform: NodeJS.Platform): Host["platform"] {
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

/** Everything the Windows program rules read, so every platform can test them with made-up values. */
type ProgramSearch = {
  platform: Host["platform"];
  env: Readonly<Record<string, string | undefined>>;
  listDir?: (dir: string) => readonly string[] | null;
};

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * name is given in capitals. A copied environment is case-sensitive, Windows' names are not, and Git Bash capitalises
 * some of them (`PROGRAMFILES`, `SYSTEMROOT`), so a plain `env.ProgramFiles` misses a variable that is there.
 */
export function envValue(env: ProgramSearch["env"], name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function realListDir(dir: string): string[] | null {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
}

/** Looks a program up the way cmd.exe does, on win32 only (elsewhere spawn does it), but never in the working directory. */
export function findProgram(name: string, search: ProgramSearch): string | null {
  if (search.platform !== "win32") return null;
  if (/[\\/:]/.test(name)) return name;
  const listDir = search.listDir ?? realListDir;
  const extensions = (envValue(search.env, "PATHEXT") || DEFAULT_PATHEXT).split(";").filter((ext) => ext !== "");
  const lower = name.toLowerCase();
  const candidates = [
    ...(extensions.some((ext) => lower.endsWith(ext.toLowerCase())) ? [lower] : []),
    ...extensions.map((ext) => lower + ext.toLowerCase()),
  ];
  for (const dir of (envValue(search.env, "PATH") ?? "").split(";")) {
    const folder = dir.replace(/^"(.*)"$/, "$1");
    if (folder === "") continue;
    const names = listDir(folder);
    if (names === null) continue;
    for (const candidate of candidates) {
      const found = names.find((entry) => entry.toLowerCase() === candidate);
      if (found !== undefined) return win32.join(folder, found);
    }
  }
  return null;
}

type WindowsInvocation = { file: string; args: string[]; verbatim: boolean };

/**
 * Node cannot start a `.cmd` or `.bat` without a shell, so those run through cmd.exe with every part quoted. cmd.exe
 * expands `%VAR%` even inside quotes and a `"` inside an argument ends the quoting, so a part holding `"`, `%` or a
 * control character is refused; the reason names its position, never its value.
 */
export function windowsInvocation(
  command: string,
  args: readonly string[],
  search: ProgramSearch,
): WindowsInvocation | { refused: string } | null {
  const program = findProgram(command, search);
  if (program === null) return null;
  if (!/\.(cmd|bat)$/i.test(program)) return { file: program, args: [...args], verbatim: false };
  const unsafe = (part: string) => [...part].some((ch) => ch === '"' || ch === "%" || ch < " " || ch === "\u007f");
  const position = [program, ...args].findIndex(unsafe);
  if (position >= 0)
    return {
      refused: `${position === 0 ? "the program path" : `argument ${position}`} holds a quote, a percent sign or a control character, which cmd.exe would expand or misread`,
    };
  const quoted = [program, ...args].map((part) => `"${part.replace(/(\\+)$/, "$1$1")}"`).join(" ");
  return { file: "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${quoted}"`], verbatim: true };
}

/**
 * Empty input is still written, so stdin ends at once and the child never waits for input. Output is capped because
 * entry points run other people's commands (pi, magpie, herdr), and memory must not grow when one keeps writing.
 * Only wrongly typed parameters throw; the child's failures show in code.
 */
function runCommand(
  env: Readonly<Record<string, string | undefined>>,
  command: string,
  args: readonly string[],
  options: { input?: string; timeoutMs?: number; cwd?: string; maxOutputBytes?: number } = {},
): { code: number | null; stdout: string; stderr: string } {
  if (typeof command !== "string" || command === "" || command.includes("\u0000")) {
    throw invalidEvent("run needs a non-empty command without U+0000");
  }
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string" && !arg.includes("\u0000"))) {
    throw invalidEvent("run needs its arguments as an array of strings without U+0000");
  }
  if (typeof options !== "object" || options === null) throw invalidEvent("run options must be an object");
  const timeoutMs = options.timeoutMs ?? RUN_DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw invalidEvent("timeoutMs must be a positive integer of milliseconds");
  }
  const maxOutputBytes = options.maxOutputBytes ?? RUN_OUTPUT_MAX_BYTES;
  if (typeof maxOutputBytes !== "number" || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw invalidEvent("maxOutputBytes must be a positive integer of bytes");
  }
  const input = options.input ?? "";
  if (typeof input !== "string") throw invalidEvent("run input must be a string");
  const cwd = options.cwd;
  if (cwd !== undefined && (typeof cwd !== "string" || cwd === "" || cwd.includes("\u0000"))) {
    throw invalidEvent("run cwd must be a non-empty path without U+0000");
  }

  let file = command;
  let argv = [...args];
  let verbatim = false;
  if (process.platform === "win32") {
    const plan = windowsInvocation(command, args, { platform: "win32", env });
    if (plan === null) return { code: RUN_NOT_STARTED_CODE, stdout: "", stderr: "" };
    if ("refused" in plan) return { code: RUN_NOT_STARTED_CODE, stdout: "", stderr: plan.refused };
    ({ file, args: argv, verbatim } = plan);
  }
  const result = spawnSync(file, argv, {
    shell: false,
    windowsVerbatimArguments: verbatim,
    env: { ...env },
    input,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: maxOutputBytes,
    windowsHide: true,
    ...(cwd === undefined ? {} : { cwd }),
  });
  const stdout = decode(result.stdout, maxOutputBytes);
  const stderr = decode(result.stderr, maxOutputBytes);
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code;
    // Measured with Node's spawnSync: on ETIMEDOUT and ENOBUFS the child had started and was killed with killSignal;
    // any other error (ENOENT, EACCES, ENOTDIR, ...) comes before it starts.
    if (code === "ETIMEDOUT" || code === "ENOBUFS") return { code: null, stdout, stderr };
    return { code: RUN_NOT_STARTED_CODE, stdout: "", stderr: "" };
  }
  return { code: result.status, stdout, stderr };
}

function startDetached(
  env: Readonly<Record<string, string | undefined>>,
  command: string,
  args: readonly string[],
  options: { cwd?: string; log?: string } = {},
): boolean {
  if (typeof command !== "string" || command === "" || command.includes("\u0000")) return false;
  if (!args.every((arg) => typeof arg === "string" && !arg.includes("\u0000"))) return false;
  const { cwd, log } = options;
  if (cwd !== undefined && (typeof cwd !== "string" || cwd === "" || cwd.includes("\u0000"))) return false;
  let fd: number | null = null;
  if (log !== undefined) {
    try {
      fd = openSync(log, "a", 0o600);
    } catch {
      fd = null;
    }
  }
  try {
    const child = spawn(command, [...args], {
      shell: false,
      detached: true,
      windowsHide: true,
      stdio: fd === null ? "ignore" : ["ignore", fd, fd],
      env: { ...env },
      ...(cwd === undefined ? {} : { cwd }),
    });
    // A start that fails reports itself on the event after spawn returns; with no listener it would throw.
    child.once("error", () => {});
    child.unref();
    return child.pid !== undefined;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Truncates itself because spawnSync compares with maxBuffer only after each 64 KiB read and keeps that last read
 * (measured on Node 26.13.1: 9 MiB written under the 8 MiB cap kept 8454144 bytes).
 */
function decode(output: Buffer | string | null | undefined, cap: number): string {
  if (output === null || output === undefined) return "";
  if (typeof output === "string") return output;
  return output.subarray(0, cap).toString("utf8");
}
