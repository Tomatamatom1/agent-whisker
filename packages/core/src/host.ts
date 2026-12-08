// Host, the single channel through which product entry points touch the outside environment; its real
// implementation systemHost; and data-directory resolution.
// Uses only Node built-ins; converters, reranking and optional I/O observers are injected by callers, so this
// file depends on no other package.
import { execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readdirSync, statSync } from "node:fs";
import { constants, homedir, hostname } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import type { Readable, Writable } from "node:stream";
import { invalidEvent } from "./errors.ts";
import type { BlobObserver, SessionObserver, StateOpenObserver } from "./observers.ts";

/**
 * The single channel to the outside environment (docs/architecture.md#package-boundaries). Fields:
 *
 * - platform: `darwin`, `linux` or `win32`. Any other process.platform value (freebsd and the like) maps to `linux`.
 * - env: environment variables, read-only. systemHost provides a frozen snapshot of process.env taken at creation.
 * - homeDir: the user's home directory, absolute.
 * - cwd: the process working directory, absolute.
 * - hostname: the host name.
 * - execPath: absolute path of the running Node.
 * - nodeVersion: version of the running Node without the `v`, e.g. "26.13.1".
 * - now(): local time in milliseconds.
 * - run(command, args, options): runs a command without a shell and waits synchronously, in env without this
 *   project's secrets (WITHHELD_ENV); see runCommand in systemHost.
 * - fetch(url, init): sends an HTTP request, see HostFetch. The process's only way out to the network; only
 *   reranking (and doctor's rerank check), extraction (library_extract and `agent-whisker extract`, to the
 *   AGENT_WHISKER_EXTRACT_URL endpoint, and doctor's extract check) and embedding (the semantic stage of library
 *   search and `agent-whisker index embed`, to the AGENT_WHISKER_EMBED_URL endpoint) use it.
 * - out(text), err(text): write to stdout and stderr verbatim, with no added newline.
 * - tty: the interactive terminal, optional and lazy (HostTty). `agent-whisker tui` drives it; other commands only ask
 *   whether stdin and stdout are terminals (isTTY) or stdout is one (isOutTTY).
 */
export type Host = {
  /** Per-stage observers for storage I/O; when omitted nothing is observed and errors propagate along the original call path. */
  storeIO?: {
    blobs?: Partial<BlobObserver>;
    stateOpen?: Partial<StateOpenObserver>;
    sessions?: Partial<SessionObserver>;
    /** Receives each blob's hash just before search actually reads it; observe only, never modify files. Within one search each blob is read once. */
    onBlobRead?: (hash: string) => void;
  };
  /** Rerank deadline overrides in milliseconds: callMs per gateway request, totalMs for the whole rerank, which is the one
   * request of a rerank server; defaults 5000 and 6000 (6000 and 12000 with a second stage), 10000 for a rerank server,
   * and for a chat endpoint 8000 and 9000 (#none) or 30000 and 35000 (thinking).
   * Tests pair them with a fake gateway that never answers so they need not wait 6 seconds; the override applies to this Host only. */
  rerankTimeouts?: { callMs?: number; totalMs?: number };
  /** The rerank gateway key for a process whose env does not set AGENT_WHISKER_RERANK_KEY, given the URL the request is
   * about to go to: the key kept for that URL's address, null when none is kept for it (none at all, or one kept for
   * another address), so the request goes without one. Library search calls it only once it is about to send its first
   * request, and the doctor probe before its request; it may throw (the key cannot be read), which makes the search fall
   * back. The CLI reads its key store here, at most once per process. Omitted: the env's key is the only one. */
  rerankKey?: (url: string) => string | null;
  /** Embedding deadline overrides in milliseconds: queryMs for the request that embeds a search's queries, batchMs for
   * each request that embeds document text; defaults 4000 (EMBED_QUERY_TIMEOUT_MS) and 120000 (EMBED_BATCH_TIMEOUT_MS).
   * Tests pair them with a fake endpoint that never answers so they need not wait; the override applies to this Host only. */
  embedTimeouts?: { queryMs?: number; batchMs?: number };
  /** Receives each Herdr mod file operation after it completes, with its absolute path (rename also carries from). Omitted: not observed; errors propagate as is.
   * Tests use it to inspect target snapshots and prove that all three files exist when the target appears and that main.js is renamed last. */
  onFileOperation?: (operation: { op: "mkdir" | "write" | "rename" | "remove"; path: string; from?: string }) => void;
  platform: "darwin" | "linux" | "win32"; // any other process.platform value maps to "linux"
  env: Readonly<Record<string, string | undefined>>;
  uid?: number;
  homeDir: string; // user's home directory, absolute
  cwd: string; // process working directory, absolute
  hostname: string;
  execPath: string; // absolute path of the running Node
  nodeVersion: string; // e.g. "26.13.1"
  now(): number; // milliseconds
  /** Runs a command without a shell and waits for it. timeoutMs defaults to 20000; on expiry the command is killed and code is null. input goes to its stdin.
   *  stdout and stderr together are capped at maxOutputBytes, default 8 MiB; beyond that it is also killed with code null. A command that cannot start (not found) gives code 127. */
  run(
    command: string,
    args: readonly string[],
    options?: { input?: string; timeoutMs?: number; cwd?: string; maxOutputBytes?: number },
  ): { code: number | null; stdout: string; stderr: string };
  /** An independent read-only listing on POSIX, with the same child environment as run. */
  probe?(
    command: string,
    args: readonly string[],
    options: { cwd: string; timeoutMs: number },
  ): Promise<ReturnType<Host["run"]>>;
  /** Starts a program that outlives this process and returns at once: detached, no console window, no pipes, stdin closed,
   *  the environment of run. options.cwd: the child's working directory (default: this process's; on Windows a working
   *  directory cannot be removed while a process lives in it, so a long-lived child is given a folder of nobody's).
   *  options.log: a file that receives the child's stdout and stderr, opened for append and closed here after the start;
   *  when it cannot be opened the streams are ignored and the program starts anyway. Returns whether the process was
   *  started; nothing is waited for or read. */
  startDetached(command: string, args: readonly string[], options?: { cwd?: string; log?: string }): boolean;
  spawnMcpWorker?(options?: {
    agents?: { ok: false } | { ok: true; on: readonly string[]; off: readonly string[] };
  }): { stdin: Writable; stdout: Readable; close(): void } | null;
  fetch: HostFetch; // sends an HTTP request
  out(text: string): void; // standard output
  err(text: string): void; // standard error
  /** The interactive terminal; absent in a Host that has none (tests' fakeHost, an embedded call). See HostTty. */
  tty?: HostTty;
};

/**
 * Host.tty: the interactive terminal on the process's stdin and stdout, which `agent-whisker tui` drives; other commands
 * only call isTTY or isOutTTY (whether what they print reaches a terminal).
 *
 * Lazy by contract: creating it touches nothing, and only calling one of its methods reaches process.stdin,
 * process.stdout or process.on. `agent-whisker mcp` speaks JSON-RPC over the same stdin and stdout and never calls
 * these methods, so its streams are never put in raw mode, decoded or paused by this object. Every method is a plain
 * function (no getter), so copying a Host with `{ ...host }` (runCli does) calls none of them.
 *
 * - isTTY(): whether both stdin and stdout are terminals.
 * - isOutTTY(): whether stdout is a terminal, whatever stdin is (redirected from a file, a heredoc or /dev/null).
 *   Optional, so a HostTty made before it (a test's fake) still fits; a caller without it falls back on isTTY().
 * - size(): the terminal's columns and rows (80×24 when the terminal does not say).
 * - write(bytes): writes to stdout as is; a write the terminal refuses (EIO, EPIPE after a hang-up) is dropped.
 * - setRaw(on): raw mode on stdin (no echo, no line editing, Ctrl+C arrives as byte 3).
 * - onInput(fn): stdin decoded as UTF-8, a character split across chunks kept whole; resumes stdin, and the returned
 *   function removes the listener and pauses stdin again so the process can end.
 * - onResize(fn): stdout's resize event (Node emits it on SIGWINCH, and by polling on Windows).
 * - onSignal(signal, fn): a listener for SIGTERM, SIGHUP, SIGINT or SIGCONT; returns its removal. A signal the system
 *   does not have (SIGCONT on Windows) adds no listener and returns a no-op removal (onProcessSignal).
 * - onFatal(fn): fn runs on an uncaught exception or unhandled rejection, and on the process's exit event, so a
 *   terminal can be restored before the error is printed; after an uncaught error the listener is removed and the
 *   error thrown again on the next turn, so the process still ends as Node ends it (code 1, the error on stderr).
 * - suspend(): stops the process as Ctrl+Z does in a shell (SIGTSTP to itself); a SIGCONT listener sees the resume.
 *   Windows has no SIGTSTP: there process.kill throws, so a caller offers suspend only off Windows.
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
 * Host.fetch: sends a POST request and resolves once the response status line and headers arrive (Node's built-in
 * fetch is used for requests). Only the small part of the shape that is used is kept, so the fake implementation
 * (tests/helpers/fake-host.ts) stays short:
 * - url: the full address. init.headers: request headers; init.body: the request body (text); init.signal: lets the
 *   caller abort this request (deadlines are the caller's job, not handled here).
 * - Resolved object: status is the HTTP status code; body is the response body as a byte stream (null for none),
 *   which the caller reads only as far as it wants: a read that stops early cancels the rest.
 * - A redirect is not followed: a 3xx answer resolves with its own status, so the body is never sent on to the address
 *   it names (which may be another host, or plain http).
 * - Rejects on connection failure, an invalid address, or abort via signal; reading the body rejects on abort or
 *   disconnection. Node's fetch then throws TypeError with the reason in error.cause.code (ECONNREFUSED and the like).
 * Callers must not write request headers into logs or error messages: they contain the gateway key.
 */
export type HostFetch = (
  url: string,
  init: { method: "POST"; headers: Readonly<Record<string, string>>; body: string; signal: AbortSignal },
) => Promise<{ status: number; body: ReadableStream<Uint8Array> | null }>;

/** Environment variable name: when set and non-empty, it is the data directory. */
const AGENT_WHISKER_HOME_ENV = "AGENT_WHISKER_HOME";

/** When AGENT_WHISKER_HOME is not set, the data directory is this name under the home directory. */
const DEFAULT_HOME_NAME = ".agent-whisker";

/**
 * The variables of this project that hold a secret: the rerank key (RERANK_ENV.key in rerank.ts) and the extraction
 * key (EXTRACT_ENV.key in clairic.ts). Host.run leaves
 * them out of every child's environment, because every program it starts is another's (the login shell, the agent
 * programs, converters, security, launchctl) and none needs them, while a model's shell in an agent program would
 * show them to the model; host.env keeps them for this process.
 */
const WITHHELD_ENV = ["AGENT_WHISKER_RERANK_KEY", "AGENT_WHISKER_EXTRACT_KEY"] as const;

/** Default Host.run deadline: 20000 milliseconds. */
const RUN_DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Default cap on Host.run's stdout and stderr combined: 8 MiB = 8388608 bytes; a caller may give another
 * (options.maxOutputBytes; converters do). Exactly the cap is allowed; one more byte kills the command. The cap is
 * combined, not per stream: Node's spawnSync counts maxBuffer as the total over all pipes (measured on Node 26.13.1:
 * after stdout writes a full 8 MiB, one more byte on stderr reports ENOBUFS). A per-stream cap is impossible with
 * synchronous spawnSync, and the cap only needs to bound memory, so it is combined.
 */
export const RUN_OUTPUT_MAX_BYTES = 8 * 1024 * 1024;

/** Host.run's code when a command cannot start (not found, not executable, ...): 127, the exit code shells use for "command not found". */
export const RUN_NOT_STARTED_CODE = 127;

/**
 * Where the data directory is: env.AGENT_WHISKER_HOME when non-empty, otherwise join(homeDir, ".agent-whisker").
 *
 * Parameters:
 * - env: environment variables (usually host.env). Only AGENT_WHISKER_HOME is read; an empty string and undefined
 *   both count as unset.
 * - homeDir: the user's home directory (usually host.homeDir); must be absolute.
 * Returns the data directory path. AGENT_WHISKER_HOME is returned as is, with no normalization (no symlink resolution,
 * no trailing `/` removal), so the same value gives the same result in every entry point.
 * Throws InvalidEvent when env is not an object; when AGENT_WHISKER_HOME is non-empty but not absolute (`~/x` is
 * relative too: no shell expands `~` here) or contains U+0000; or when homeDir is not a non-empty absolute path or
 * contains U+0000. Relative paths are rejected because what they are relative to depends on the process working
 * directory, which differs between the CLI, MCP and the background service, so they would resolve to different
 * data directories.
 * No side effects: does not touch the file system or create directories.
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
 * The real Host. Uses only Node built-in modules (child_process, os, path) and the global fetch, with redirects not
 * followed (HostFetch).
 *
 * platform, env, homeDir, cwd, hostname, execPath and nodeVersion are taken at call time and never change:
 * - env is a copy of process.env with a null prototype (reads such as `env.constructor` give undefined and never
 *   reach Object.prototype), and frozen: writing to it throws TypeError in strict mode. Later changes the process
 *   makes to process.env do not affect the snapshot.
 * - cwd is process.cwd() at that moment: entry points create the Host at startup, so a later process.chdir does
 *   not affect it.
 * The returned object is frozen too.
 *
 * For run's behaviour see runCommand. The child's environment is the env snapshot (not process.env at the time of
 * run) without the variables of WITHHELD_ENV, so it is the environment the Host reports less this project's secrets.
 * out and err use process.stdout.write and process.stderr.write: on macOS, pipe writes are asynchronous, so a
 * caller that is exiting should set process.exitCode and let the process end naturally rather than call
 * process.exit(), or unwritten output is lost.
 *
 * Does not throw (except that an error from os.homedir(), which on rare systems cannot determine the home
 * directory, propagates as is). No side effects.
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

/** Overlap independent diagnostic listings without passing the project's secrets to them. */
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

/**
 * The real HostTty over process.stdin and process.stdout. Creating it reads nothing; see HostTty for each method.
 * Writes go through process.stdout.write, which is synchronous on a terminal on every platform Node supports.
 */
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
 * Listens for signal on target (default: process), unless this system has no such signal (Windows has no SIGCONT, and
 * os.constants.signals lists only what it has): nothing can send it there, so a no-op unsubscribe is returned and no
 * listener is left behind. Node itself only adds a plain event listener for a name it does not know; this keeps that
 * from depending on Node's internals.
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

/** Maps process.platform to Host's three platforms: darwin and win32 as is, anything else (linux, freebsd, aix, ...) as linux. */
function platformOf(platform: NodeJS.Platform): Host["platform"] {
  return platform === "darwin" || platform === "win32" ? platform : "linux";
}

/**
 * What the Windows rules for starting a program read: the platform, the environment (PATH and PATHEXT, found whatever
 * the case of their names) and a directory listing (names, or null when the folder cannot be read; default: the real
 * one). Nothing here touches the machine, so every platform can test the rules with made-up values.
 */
type ProgramSearch = {
  platform: Host["platform"];
  env: Readonly<Record<string, string | undefined>>;
  listDir?: (dir: string) => readonly string[] | null;
};

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/**
 * The value of an environment variable whatever the case of its name; name is given in capitals. A copied environment
 * (systemHost's `host.env`) is case-sensitive, Windows' names are not, and Git Bash capitalises some of them
 * (`PROGRAMFILES`, `SYSTEMROOT`), so a plain `env.ProgramFiles` misses a variable that is there.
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

/**
 * Looks a program up the way cmd.exe does, on win32 only (elsewhere spawn does it and this returns null): a name
 * without a path separator is searched in each folder of PATH in order (not the working directory), and in each
 * folder as the name itself when it already ends in a PATHEXT extension, then with each PATHEXT extension in order
 * (`.COM;.EXE;.BAT;.CMD` when PATHEXT is unset); names compare without regard to case. A name with a separator is
 * returned as given. Returns the path of the first match, or null when there is none.
 */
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

/** What to spawn for a Windows command: the file and arguments, passed with windowsVerbatimArguments when `verbatim`. */
type WindowsInvocation = { file: string; args: string[]; verbatim: boolean };

/**
 * The rule for starting a program on win32 (Node cannot start a `.cmd` or `.bat` without a shell). The program is
 * found by findProgram (null: not found). A `.cmd` or `.bat` runs as `cmd.exe /d /v:off /s /c ""<program>" "<arg>" ..."`,
 * built verbatim with every part in double quotes and the backslashes before a closing quote doubled, because
 * cmd.exe expands `%VAR%` even inside quotes and a `"` inside an argument ends the quoting. So a program path or an
 * argument holding `"`, `%`, a control character or a line break is refused: `{ refused }` is a reason that names the
 * argument's position (1 is the first argument, 0 the program) and never its value. Anything else found, `.exe`
 * included, is started directly with the arguments as given. No shell is used and a refused call is not retried.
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
 * Implementation of systemHost().run: spawnSync with `shell: false`, waiting synchronously for the child to exit.
 *
 * Parameters:
 * - env: the child's environment (systemHost's snapshot without WITHHELD_ENV).
 * - command: the program, a non-empty string without U+0000. Without a path separator it is looked up on env.PATH
 *   (by spawnSync itself, not a shell; on win32 by findProgram through windowsInvocation, which runs a .cmd or .bat
 *   through cmd.exe).
 * - args: arguments, each a string without U+0000, passed to the child verbatim: `$HOME`, `;`, spaces and quotes
 *   are not interpreted.
 * - options.input: text (UTF-8) written to the child's stdin. When omitted an empty string is written, so stdin
 *   ends at once and the child never waits for input.
 * - options.timeoutMs: deadline in milliseconds, a positive safe integer, default 20000. On expiry the child is
 *   killed with SIGKILL.
 * - options.cwd: the child's working directory; defaults to this process's current working directory.
 * - options.maxOutputBytes: the cap on stdout and stderr combined, a positive safe integer, default 8 MiB
 *   (RUN_OUTPUT_MAX_BYTES).
 *
 * Returns { code, stdout, stderr }:
 * - code: the child's exit code; null when killed by the deadline or output cap or ended by another signal; 127
 *   when it could not start (command not found, not executable, cwd missing, ...: spawnSync reports ENOENT, EACCES
 *   and the like, and the child never ran).
 * - stdout, stderr: output decoded as UTF-8 (invalid bytes become U+FFFD). At most the cap combined; beyond that the
 *   child is killed with SIGKILL, code is null, and what arrived before the cap is kept. Both are empty strings
 *   when the child could not start, except on Windows when windowsInvocation refuses the arguments: stderr then
 *   says why. Memory holds the output up to the cap plus one 64 KiB read, then its decoding.
 * Output is capped because entry points run other people's commands such as pi, magpie and herdr, and memory must
 * not grow with them when they misbehave and keep writing.
 *
 * Throws InvalidEvent for wrongly typed parameters (command not a non-empty string, args not a string array,
 * deadline or cap not a positive integer, input or cwd not a string, or anything containing U+0000); no process is
 * started then. Nothing else throws: the child's failures show in code.
 * Side effects: starts a child process, which has exited by the time this returns (a killed one has been reaped
 * too), so no live process is left behind.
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
    // ETIMEDOUT: the deadline passed; ENOBUFS: combined output exceeded maxBuffer. In both cases the child had started and was killed with killSignal (as measured with Node's spawnSync).
    if (code === "ETIMEDOUT" || code === "ENOBUFS") return { code: null, stdout, stderr };
    // Any other error (ENOENT, EACCES, ENOTDIR, ...) happens before the child starts running: it could not start.
    return { code: RUN_NOT_STARTED_CODE, stdout: "", stderr: "" };
  }
  return { code: result.status, stdout, stderr };
}

/**
 * Implementation of systemHost().startDetached: spawn with `detached`, `windowsHide`, stdin closed and stdout and stderr
 * on the log file (opened for append; ignored when there is none or it cannot be opened), then unref, so the child shows
 * no console window and keeps neither this process nor a pipe alive. The program is started as given (an absolute path
 * to an executable; no PATH lookup, no shell). false when the child could not be started.
 */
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
 * Truncates one output stream from spawnSync (a Buffer, possibly null when the child could not start) to cap bytes and
 * decodes it. Invalid UTF-8 becomes U+FFFD: the output is only text for people to read and entry points to parse.
 * It truncates itself because spawnSync reads in 64 KiB chunks and compares with maxBuffer only after each chunk;
 * when over, it kills the child but keeps output exceeding maxBuffer by that last chunk (measured on Node 26.13.1:
 * writing 9 MiB with the 8 MiB cap kept 8454144 bytes), while the contract is "at most the cap". Truncation in the middle of a character
 * turns that last character into U+FFFD.
 */
function decode(output: Buffer | string | null | undefined, cap: number): string {
  if (output === null || output === undefined) return "";
  if (typeof output === "string") return output;
  return output.subarray(0, cap).toString("utf8");
}
