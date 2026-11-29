// Fake Host for tests: fakeHost({ homeDir, commands, … }); never runs real commands or network requests.
import { isAbsolute } from "node:path";
import type { Host, HostFetch } from "../../packages/core/src/host.ts";

/** Recorded invocation; omitted options stay absent so deepEqual works with exactOptionalPropertyTypes. */
export type FakeCall = { command: string; args: readonly string[]; input?: string; cwd?: string; timeoutMs?: number };

/** Recorded request URL, copied headers, and body. */
export type FakeFetch = { url: string; headers: Record<string, string>; body: string };

/** Fixed command result or per-call function; omitted code defaults to 0, stdout/stderr to empty strings. */
export type FakeCommand =
  | { code?: number | null; stdout?: string; stderr?: string }
  | ((call: FakeCall) => { code?: number | null; stdout?: string; stderr?: string });

/** fakeHost options; only homeDir is required. */
export type FakeHostOptions = {
  /** Required absolute temporary-directory path. */
  homeDir: string;
  /** Defaults to homeDir. */
  cwd?: string;
  /** Defaults to {}; copied and frozen so later changes to the input cannot affect host.env. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to "darwin". */
  platform?: Host["platform"];
  /** Defaults to "fake-host". */
  hostname?: string;
  /** Defaults to nonexistent "/fake/bin/node", so accidental spawning fails instead of running real Node. */
  execPath?: string;
  /** Defaults to "26.13.1" (.node-version). */
  nodeVersion?: string;
  /** Defaults to returning the fixed FAKE_NOW_MS. */
  now?: () => number;
  /** Keys are [command, ...args].join(" "); defaults to an empty map, so all commands return 127. */
  commands?: Readonly<Record<string, FakeCommand>>;
  /**
   * Handles commands absent from the map. A returned entry uses normal field defaults; undefined means 127.
   * Mapped commands bypass this callback. Useful when full command lines are unknown until runtime,
   * such as Keychain account names generated during init. Omitted by default so unexpected commands are visible.
   */
  fallback?: (call: FakeCall) => { code?: number | null; stdout?: string; stderr?: string } | undefined;
  /** What startDetached answers, default true; it records the start and never runs a program. */
  startsDetached?: boolean;
  /** Answers requests after recording fetches; defaults to refusal, preventing any real network access. */
  fetch?: HostFetch;
};

/** Returned Host plus its call/output records; `started` holds each startDetached call. */
export type FakeHost = Host & {
  readonly calls: FakeCall[];
  readonly started: { command: string; args: readonly string[]; options?: { cwd?: string; log?: string } }[];
  readonly fetches: FakeFetch[];
  readonly stdout: string[];
  readonly stderr: string[];
};

/** Fixed default now(): milliseconds for 2026-01-01T00:00:00Z, independent of real time. */
export const FAKE_NOW_MS = Date.UTC(2026, 0, 1);

/**
 * Creates a fake Host. run records command, copied args, and supplied input/cwd/timeoutMs only.
 * Looks up own keys in commands via [command, ...args].join(" "), avoiding Object.prototype collisions.
 * Missing commands return code 127 with empty stdout/stderr; functions receive the recorded invocation.
 * Results are new objects: undefined code becomes 0 (null still means killed), undefined stdout/stderr become "".
 * Command callback errors propagate so tests can flag unexpected invocations.
 * fetch records URL, copied headers, and body, then calls options.fetch or refuses.
 * out/err append text unchanged to stdout/stderr.
 * Throws Error, not StoreError, if homeDir is not absolute: this is a test setup bug.
 */
export function fakeHost(options: FakeHostOptions): FakeHost {
  const { homeDir } = options;
  if (typeof homeDir !== "string" || !isAbsolute(homeDir)) throw new Error("fakeHost needs an absolute homeDir");
  const env: Record<string, string | undefined> = Object.assign(Object.create(null), options.env ?? {});
  Object.freeze(env);
  const commands = options.commands ?? {};
  const calls: FakeCall[] = [];
  const fetches: FakeFetch[] = [];
  const started: { command: string; args: readonly string[]; options?: { cwd?: string; log?: string } }[] = [];
  const answerFetch = options.fetch ?? refusedFetch;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const now = options.now ?? (() => FAKE_NOW_MS);
  return {
    platform: options.platform ?? "darwin",
    env,
    homeDir,
    cwd: options.cwd ?? homeDir,
    hostname: options.hostname ?? "fake-host",
    execPath: options.execPath ?? "/fake/bin/node",
    nodeVersion: options.nodeVersion ?? "26.13.1",
    now: () => now(),
    run(command, args, runOptions = {}) {
      const call: FakeCall = { command, args: [...args] };
      if (runOptions.input !== undefined) call.input = runOptions.input;
      if (runOptions.cwd !== undefined) call.cwd = runOptions.cwd;
      if (runOptions.timeoutMs !== undefined) call.timeoutMs = runOptions.timeoutMs;
      calls.push(call);
      const key = [command, ...args].join(" ");
      const entry = Object.hasOwn(commands, key) ? commands[key] : undefined;
      // Prefer mapped commands, then fallback; if neither answers, return 127 (command not found).
      const answer = entry === undefined ? options.fallback?.(call) : typeof entry === "function" ? entry(call) : entry;
      if (answer === undefined) return { code: 127, stdout: "", stderr: "" };
      return {
        code: answer.code === undefined ? 0 : answer.code,
        stdout: answer.stdout ?? "",
        stderr: answer.stderr ?? "",
      };
    },
    startDetached(command, args, startOptions) {
      started.push({
        command,
        args: [...args],
        ...(startOptions === undefined ? {} : { options: { ...startOptions } }),
      });
      return options.startsDetached ?? true;
    },
    fetch(url, init) {
      fetches.push({ url, headers: { ...init.headers }, body: init.body });
      return answerFetch(url, init);
    },
    out(text) {
      stdout.push(text);
    },
    err(text) {
      stderr.push(text);
    },
    calls,
    started,
    fetches,
    stdout,
    stderr,
  };
}

/** Mimics Node fetch against an unavailable gateway: TypeError("fetch failed") with cause.code ECONNREFUSED. */
export const refusedFetch: HostFetch = () =>
  Promise.reject(
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    }),
  );
