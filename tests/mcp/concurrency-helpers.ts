// Helpers for MCP concurrency tests: isolated scenes, tracked children, and deadline-bounded protocol/service waits.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { initStore } from "../../packages/core/src/index.ts";
import { dirAt, makeRepo } from "../cli/cli-helpers.ts";
import { type Client, connect, sleep, type ToolOutcome, toolOutcome, within } from "./mcp-helpers.ts";

/** Real CLI entry point. */
export const MAIN = join(import.meta.dirname, "..", "..", "packages", "cli", "src", "main.ts");

/** Service child script. */
export const SERVICE_SCRIPT = join(import.meta.dirname, "..", "fixtures", "service-run.ts");

/**
 * Child SIGKILL deadline: 90 s, beyond the 60-second test limit. Normally tests stop children, or cleanup
 * kills them on timeout; this covers missed cleanup. The parent's timer may slip while synchronously
 * blocked, but its only synchronous work is short ingestion and final verification.
 */
export const CHILD_LIFETIME_MS = 90_000;

/** Cleanup wait after killing children: at most 10 s; SIGKILL is uncatchable and normally finishes in milliseconds. */
const REAP_MS = 10_000;

/** Milliseconds between waitUntil condition checks. */
const POLL_MS = 10;

/** Child tracked by a scene. */
export type Tracked = {
  readonly label: string;
  readonly proc: ChildProcess;
  /** Stdout lines without newlines; empty for MCP children whose output belongs to the protocol client. */
  readonly lines: string[];
  /** Resolves on exit with code or signal. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  alive(): boolean;
  /** Stderr received so far. */
  stderr(): string;
};

/** Result of scene(). */
export type Scene = {
  /** Real temporary root path, removed after the test. */
  readonly root: string;
  /** Fake home directory used as child HOME. */
  readonly homeDir: string;
  /** Initialized <homeDir>/.agent-whisker, used as child AGENT_WHISKER_HOME. */
  readonly home: string;
  /** Real path of the hand-built fake repository; MCP children's working directory. */
  readonly projectDir: string;
  /** Child environment containing only AGENT_WHISKER_HOME and HOME. */
  readonly env: NodeJS.ProcessEnv;
  /** Every child started in this scene. */
  readonly children: Tracked[];
  /** Spawns process.execPath with args and tracks it; callers write/close stdin when "pipe", otherwise stdin is ignored. */
  spawnTracked(label: string, args: readonly string[], options: { cwd?: string; stdin: "pipe" | "ignore" }): Tracked;
};

/**
 * Creates an isolated scene with cleanup. initStore uses device ID concurrency-test without CLI init,
 * avoiding Keychain. Project <root>/work/project has hand-written .git/config with no remote;
 * resolveProject finds it through its path alias.
 */
export function scene(t: TestContext): Scene {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-whisker-concurrency-")));
  const children: Tracked[] = [];
  t.after(async () => {
    try {
      for (const child of children) if (child.alive()) child.proc.kill("SIGKILL");
      await within(
        Promise.all(children.map((child) => child.exited)),
        REAP_MS,
        `children to exit after SIGKILL: ${children.map((c) => c.label).join(", ")}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const homeDir = dirAt(root, "home");
  const home = join(homeDir, ".agent-whisker");
  initStore({ home, deviceId: "concurrency-test" });
  const projectDir = makeRepo(dirAt(root, "work", "project"));
  const env: NodeJS.ProcessEnv = { AGENT_WHISKER_HOME: home, HOME: homeDir };
  return {
    root,
    homeDir,
    home,
    projectDir,
    env,
    children,
    spawnTracked(label, args, options) {
      const proc = spawn(process.execPath, [...args], {
        cwd: options.cwd ?? root,
        env,
        stdio: [options.stdin, "pipe", "pipe"],
        timeout: CHILD_LIFETIME_MS,
        killSignal: "SIGKILL",
      });
      let done = false;
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        proc.once("exit", (code, signal) => {
          done = true;
          resolve({ code, signal });
        });
      });
      let errText = "";
      proc.stderr?.setEncoding("utf8");
      proc.stderr?.on("data", (chunk: string) => {
        errText += chunk;
      });
      // Writing after child exit can emit EPIPE. Handle it rather than crash the whole test process;
      // the call still times out and fails with received messages and child stderr.
      proc.stdin?.on("error", () => {});
      const tracked: Tracked = {
        label,
        proc,
        lines: [],
        exited,
        alive: () => !done,
        stderr: () => errText,
      };
      children.push(tracked);
      return tracked;
    },
  };
}

/** Collects child stdout as UTF-8 lines without newlines in tracked.lines. */
function collectLines(tracked: Tracked): void {
  let pending = "";
  tracked.proc.stdout?.setEncoding("utf8");
  tracked.proc.stdout?.on("data", (chunk: string) => {
    pending += chunk;
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    tracked.lines.push(...parts);
  });
}

/**
 * Waits for check() until deadlineMs, polling every POLL_MS with at most deadlineMs/POLL_MS + 1 attempts.
 * Also enforces wall time because delayed sleeps under load make iteration counts insufficient.
 * Timeout assertions include the wait purpose and describe() state. abort() fails early when another
 * operation, such as an MCP call, has already failed.
 */
export async function waitUntil(
  check: () => boolean,
  deadlineMs: number,
  what: string,
  options: { describe?: () => string; abort?: () => string | null } = {},
): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  const rounds = Math.ceil(deadlineMs / POLL_MS) + 1;
  for (let round = 0; round < rounds; round++) {
    if (check()) return;
    const aborted = options.abort?.() ?? null;
    if (aborted !== null) assert.fail(`stopped waiting for ${what}: ${aborted}`);
    if (Date.now() > deadline) break;
    await sleep(POLL_MS);
  }
  if (check()) return;
  assert.fail(
    `timed out after ${deadlineMs} ms waiting for ${what}${options.describe ? `; ${options.describe()}` : ""}`,
  );
}

// ---------------------------------------------------------------------------
// MCP processes
// ---------------------------------------------------------------------------

/** Record of one tools/call. */
export type CallRecord = {
  /** Zero-based MCP process index. */
  process: number;
  /** Request ID, unique within each process. */
  id: string;
  tool: "library_search" | "library_read" | "library_catalog";
  args: Record<string, unknown>;
  /** Test-process Date.now() at request send and response receipt. */
  sentMs: number;
  answeredMs: number;
  /** JSON-RPC error or invalid tools/call result shape detected by toolOutcome; null if valid. */
  protocolError: string | null;
  /** Parsed outcome, or null when protocolError is non-null. */
  outcome: ToolOutcome | null;
};

/** agent-whisker mcp child plus its stdin/stdout protocol client. */
export type McpProcess = Tracked & {
  readonly index: number;
  readonly client: Client;
  /** Completed worker and probe calls in response arrival order. */
  readonly calls: CallRecord[];
  /** Next c<n> ID, starting at 1; workers and probes share the counter to avoid in-flight collisions. */
  nextId(): string;
};

/** initialize deadline: 20 s from send, including child startup and Node type-stripped CLI/MCP loading, which can take seconds under load. */
export const INIT_DEADLINE_MS = 20_000;

/**
 * Starts MCP child index via node packages/cli/src/main.ts mcp in the scene's project/environment.
 * Completes initialize without roots capability (tools use process cwd), checks the negotiated version,
 * then sends notifications/initialized. Returns only after the handshake.
 */
export async function startMcp(s: Scene, index: number): Promise<McpProcess> {
  const tracked = s.spawnTracked(`mcp ${index}`, [MAIN, "mcp"], { cwd: s.projectDir, stdin: "pipe" });
  const { proc } = tracked;
  if (proc.stdin === null || proc.stdout === null) throw new Error("the mcp process has no pipes");
  const client = connect(proc.stdin, proc.stdout);
  let counter = 0;
  const mcp: McpProcess = Object.assign(tracked, {
    index,
    client,
    calls: [] as CallRecord[],
    nextId: () => `c${++counter}`,
  });
  client.send({
    jsonrpc: "2.0",
    id: "init",
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "concurrency-test", version: "0.0.1" },
    },
  });
  const answer = await client.response("init", INIT_DEADLINE_MS).catch((error: unknown) => {
    throw new assert.AssertionError({
      message: `mcp ${index} did not answer initialize: ${(error as Error).message}; stderr: ${tracked.stderr()}`,
    });
  });
  assert.equal(answer.error, undefined, `mcp ${index} initialize failed: ${JSON.stringify(answer.error)}`);
  assert.equal((answer.result as { protocolVersion?: unknown }).protocolVersion, "2025-11-25");
  client.notify("notifications/initialized");
  return mcp;
}

/**
 * Sends tools/call on mcp, awaits at most deadlineMs, records in mcp.calls, and returns the record.
 * Timeout throws AssertionError with received messages from mcp-helpers.response plus child stderr.
 * Protocol errors and invalid result shapes do not throw; they are recorded in protocolError.
 */
export async function callTool(
  mcp: McpProcess,
  tool: CallRecord["tool"],
  args: Record<string, unknown>,
  deadlineMs: number,
): Promise<CallRecord> {
  const id = mcp.nextId();
  const sentMs = Date.now();
  mcp.client.sendCall(id, tool, args);
  const answer = await mcp.client.response(id, deadlineMs).catch((error: unknown) => {
    throw new assert.AssertionError({
      message: `mcp ${mcp.index} did not answer ${tool} ${JSON.stringify(args)} (id ${id}) within ${deadlineMs} ms: ${
        (error as Error).message
      }; alive: ${mcp.alive()}; stderr: ${mcp.stderr()}`,
    });
  });
  const answeredMs = Date.now();
  let outcome: ToolOutcome | null = null;
  let protocolError: string | null = null;
  try {
    outcome = toolOutcome(answer);
  } catch (error) {
    protocolError = `${(error as Error).message}; answer: ${JSON.stringify(answer).slice(0, 2000)}`;
  }
  const record: CallRecord = { process: mcp.index, id, tool, args, sentMs, answeredMs, protocolError, outcome };
  mcp.calls.push(record);
  return record;
}

// ---------------------------------------------------------------------------
// Background service
// ---------------------------------------------------------------------------

/** syncIndex snapshot read during a service round and its service-process Date.now(), on the same machine/clock. */
export type ServiceRead = { seq: number; atMs: number };

/** Service child. */
export type ServiceProcess = Tracked & {
  /** Read lines received so far, in order. */
  reads(): ServiceRead[];
  /** Register lines so far, in order; each means sync registered before index writing. */
  registrations(): ServiceRead[];
  /** Completed service document transactions so far, counted from task lines. */
  tasks(): number;
};

/** Parses lines starting with prefix: <prefix> <seq> <atMs>. */
function snapshotLines(lines: readonly string[], prefix: string): ServiceRead[] {
  return lines
    .filter((line) => line.startsWith(`${prefix} `))
    .map((line) => {
      const [, seq, atMs] = line.split(" ");
      return { seq: Number(seq), atMs: Number(atMs) };
    });
}

/**
 * Starts tests/fixtures/service-run.ts <tickMs> <idleMs> <lifetimeMs> using real-Host runService.
 * Uses the scene environment and root cwd (ignored by the service).
 * Waits at most startDeadlineMs for "running", meaning the lock is held and setup has finished.
 */
export async function startService(
  s: Scene,
  timing: { tickMs: number; idleMs: number; lifetimeMs: number },
  startDeadlineMs: number,
): Promise<ServiceProcess> {
  const tracked = s.spawnTracked(
    "service",
    [SERVICE_SCRIPT, String(timing.tickMs), String(timing.idleMs), String(timing.lifetimeMs)],
    { stdin: "ignore" },
  );
  collectLines(tracked);
  const service: ServiceProcess = Object.assign(tracked, {
    reads: (): ServiceRead[] => snapshotLines(tracked.lines, "read"),
    registrations: (): ServiceRead[] => snapshotLines(tracked.lines, "register"),
    tasks: (): number => tracked.lines.filter((line) => line === "task").length,
  });
  await waitUntil(
    () => tracked.lines.includes("running") || !tracked.alive(),
    startDeadlineMs,
    "the service to start",
    { describe: () => `stdout: ${JSON.stringify(tracked.lines)}; stderr: ${tracked.stderr()}` },
  );
  assert.ok(
    tracked.alive(),
    `the service exited at start: stdout ${JSON.stringify(tracked.lines)}; ${tracked.stderr()}`,
  );
  return service;
}
