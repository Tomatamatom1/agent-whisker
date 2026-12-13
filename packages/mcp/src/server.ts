// Replies have no size cap, so a large output backlog alone is normal: above the threshold no new work starts until
// the client drains, and only a client that stops draining is cut off.
import type { Readable, Writable } from "node:stream";
import {
  type AgentsSetting,
  extractConfigured,
  type Host,
  isPlainObject,
  resolveHome,
  StoreError,
} from "@agent-whisker/core";
import manifest from "../package.json" with { type: "json" };
import { createLineSplitter, type FramedLine } from "./framing.ts";
import { buildInstructions, clipUnits } from "./instructions.ts";
import { updateChannel, WorkerRpcError } from "./reload.ts";
import { createRootsTracker } from "./roots.ts";
import { TOOL_DEFINITIONS } from "./tools/definitions.ts";
import { EXTRACTION_TOOL_DEFINITION } from "./tools/extract.ts";
import { errorResult, storeErrorResult } from "./tools/results.ts";
import { callTool, crossStoreUpgrade, UnknownToolError } from "./tools.ts";
import { PRAISE_ENV, whiskered, whiskersOf } from "./whisker.ts";

/** A supported client version is echoed; otherwise the first entry is used. */
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const LATEST_PROTOCOL_VERSION = "2025-11-25";

const DEFAULT_ROOTS_TIMEOUT_MS = 2_000;

/** Does not limit calls already waiting for the reranker. */
const MAX_WAITING_CALLS = 64;

/**
 * Wire bytes, inclusive: they are client-computable and specified, unlike engine-dependent parsed-object memory, and
 * the two differ only by a constant factor.
 */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;

/**
 * Of output.writableLength. Tool calls answer synchronously, so a client that reads can have more than this in flight
 * (one 17 MiB read, or several large replies to one input chunk); that alone never cuts it off.
 */
const OUTPUT_BACKLOG_BYTES = 16 * 1024 * 1024;

/**
 * Progress is seen only when a write completes, once the OS has taken all of its bytes, and Node hands a pipe
 * everything buffered behind one write as a single batch; so a reader must take up to the threshold plus one reply
 * between two signs of progress. 30 seconds leaves a slow local reader ample time.
 */
const DEFAULT_OUTPUT_STALL_MS = 30_000;

const RPC_ERRORS = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  notInitialized: -32002,
  /** In JSON-RPC's server-defined error range. */
  serverBusy: -32000,
});

const SERVER_BUSY_MESSAGE = "Server busy: too many tool calls are waiting for roots/list";

/**
 * Longer than three serial loopback chat-judge batches (3 * 35 seconds) plus query embedding, so that the worker never
 * cuts off a search the judge is still answering, and longer than extraction's.
 */
export const DEFAULT_WORKER_TIMEOUT_MS = 120_000;

type McpServerOptions = {
  host: Host;
  input: Readable;
  /** Never end this caller-owned stream, which may be process.stdout. */
  output: Writable;
  rootsTimeoutMs?: number;
  /** The server never reads AGENT_WHISKER_AGENTS itself: the caller decides the list in force. */
  agents: AgentsSetting;
  outputStallMs?: number;
  /** A call still unanswered then closes the worker and answers as the store error would. */
  workerTimeoutMs?: number;
  installedVersion?: () => string | null;
};

type McpServer = {
  /**
   * Never rejects. On client cutoff it resolves at once and does not wait for reranker calls, whose requests and timers
   * may remain for the longest rerank or extraction deadline, their results discarded.
   */
  done: Promise<void>;
};

type WaitingCall = { list: boolean; id: RequestId; params: unknown; bytes: number; root: string | null | undefined };

/** MCP forbids null. */
type RequestId = string | number;

type ResponseId = RequestId | null;

/**
 * A relative AGENT_WHISKER_HOME still starts the server, and each tool call returns that error, so that the client can
 * see the cause. Node's executable, version and home go to host.err, so that client logs reveal values doctor cannot
 * infer. Caller-owned streams such as process.stdin are never destroyed.
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  const { host, input, output, agents } = options;
  if (host === null || typeof host !== "object") throw new TypeError("createMcpServer needs a host");
  if (input === null || typeof input !== "object" || typeof input.on !== "function") {
    throw new TypeError("createMcpServer needs an input stream");
  }
  if (output === null || typeof output !== "object" || typeof output.write !== "function") {
    throw new TypeError("createMcpServer needs an output stream");
  }
  const rootsTimeoutMs = options.rootsTimeoutMs ?? DEFAULT_ROOTS_TIMEOUT_MS;
  if (typeof rootsTimeoutMs !== "number" || !Number.isSafeInteger(rootsTimeoutMs) || rootsTimeoutMs <= 0) {
    throw new TypeError("rootsTimeoutMs must be a positive integer of milliseconds");
  }
  const outputStallMs = options.outputStallMs ?? DEFAULT_OUTPUT_STALL_MS;
  if (typeof outputStallMs !== "number" || !Number.isSafeInteger(outputStallMs) || outputStallMs <= 0) {
    throw new TypeError("outputStallMs must be a positive integer of milliseconds");
  }
  const workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  if (!Number.isSafeInteger(workerTimeoutMs) || workerTimeoutMs <= 0)
    throw new TypeError("workerTimeoutMs must be a positive integer of milliseconds");

  /** A logging failure must not interrupt the server. */
  const log = (line: string): void => {
    try {
      host.err(`agent-whisker mcp: ${line.replace(/[\r\n]+/g, " ")}\n`);
    } catch {
      // Logging has no fallback.
    }
  };

  let home: string | StoreError;
  try {
    home = resolveHome(host.env, host.homeDir);
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    home = error;
  }
  log(
    `node ${host.execPath} (v${host.nodeVersion}); data directory ${
      home instanceof StoreError ? `unavailable (${home.code}: ${home.message})` : home
    }`,
  );

  // ---- Shutdown state ----

  let finished = false;
  /** Separate from finished, since normal EOF must flush its tail and answer queued calls. */
  let cutOff = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  // ---- Output ----

  let outputBroken = false;
  const breakOutput = (reason: string): void => {
    if (!outputBroken) log(`the output stream failed (${reason}); answers are dropped from now on`);
    outputBroken = true;
  };
  output.on("error", (error: Error) => breakOutput(error.message));

  let backlogged = false;
  let lastDrainAt = 0;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  /** At most the rest of one input chunk. */
  const held: FramedLine[] = [];

  /**
   * Never drops or delays a message because of the backlog: the work behind it has already run, and a client that reads
   * must get every answer. Callers that start work in a loop check backlogged after each step.
   */
  const send = (message: Record<string, unknown>): void => {
    if (outputBroken || cutOff) return;
    // Buffers: streams with decodeStrings: false (net.Socket, including piped stdout) count strings in code units, not
    // bytes.
    let line: Buffer;
    try {
      const json = JSON.stringify(message).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
      line = Buffer.from(`${json}\n`, "utf8");
    } catch (error) {
      log(`could not serialise a message: ${describe(error)}`);
      return;
    }
    try {
      output.write(line, afterWrite);
    } catch (error) {
      breakOutput(describe(error));
      return;
    }
    // The byte count, not write() returning false: crossing a stream's small highWaterMark is normal.
    if (!backlogged && output.writableLength > OUTPUT_BACKLOG_BYTES) startBacklog();
  };

  /**
   * A completed write is drain progress even while more is waiting. A failed write also ends the backlog: nothing drains
   * after a failure, so held work runs into dropped answers and done can still settle.
   */
  const afterWrite = (error?: Error | null): void => {
    if (cutOff) return;
    if (error) breakOutput(error.message);
    lastDrainAt = host.now();
    if (backlogged && (outputBroken || output.writableLength <= OUTPUT_BACKLOG_BYTES)) endBacklog();
  };

  /**
   * This is what bounds memory while a client does not read: no line is handled and no call starts, so output grows only
   * by the reply that crossed the threshold and by replies of searches already waiting for the reranker. Pausing input
   * also delays a roots/list answer; a backlog that outlasts the roots timeout falls back to the working directory, which
   * needs an unusual mix, since roots requests are triggered by notifications, which a backlog holds too.
   */
  const startBacklog = (): void => {
    backlogged = true;
    lastDrainAt = host.now();
    input.pause();
    armStallCheck(outputStallMs);
  };

  /** Input resumes only once no line is held, so that new lines cannot overtake held ones. */
  const endBacklog = (): void => {
    backlogged = false;
    clearStallCheck();
    drainQueue();
    while (held.length > 0 && !backlogged && !cutOff) dispatchLine(held.shift() as FramedLine);
    if (backlogged || cutOff) return;
    if (!finished) input.resume();
    settleIfIdle();
  };

  const armStallCheck = (ms: number): void => {
    stallTimer = setTimeout(checkStall, ms);
  };

  const clearStallCheck = (): void => {
    if (stallTimer !== undefined) clearTimeout(stallTimer);
    stallTimer = undefined;
  };

  /**
   * A clock that reads earlier than lastDrainAt (it went backwards) or is not a number restarts the wait, rather than
   * postponing the cutoff until it catches up.
   */
  const checkStall = (): void => {
    stallTimer = undefined;
    if (!backlogged || cutOff) return;
    const now = host.now();
    const idle = now - lastDrainAt;
    if (!(idle >= 0)) {
      lastDrainAt = now;
      armStallCheck(outputStallMs);
      return;
    }
    if (idle >= outputStallMs) {
      cutOffClient(output.writableLength, idle);
      return;
    }
    armStallCheck(outputStallMs - idle);
  };
  const sendResult = (id: RequestId, result: unknown): void => send({ jsonrpc: "2.0", id, result });
  const sendError = (id: ResponseId, code: number, message: string): void =>
    send({ jsonrpc: "2.0", id, error: { code, message } });

  // ---- Session state ----

  let initialized = false;
  let clientHasRoots = false;
  /** MCP forbids requests other than ping before this, roots/list included. */
  let initializedNotified = false;
  const queue: WaitingCall[] = [];
  let queuedBytes = 0;
  let inFlight = 0;
  const updates = updateChannel(
    host,
    agents,
    LATEST_PROTOCOL_VERSION,
    workerTimeoutMs,
    extractConfigured(host.env) ? [...TOOL_DEFINITIONS, EXTRACTION_TOOL_DEFINITION] : TOOL_DEFINITIONS,
    () => {
      if (initializedNotified && !cutOff) send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    },
    options.installedVersion,
  );
  let upgradeError: ReturnType<typeof storeErrorResult> | undefined;
  const workerBusy = () => updates.busy || (updates.peer !== undefined && inFlight > 0);
  /** Kept here, not in callTool, so that the tool functions stay stateless. */
  let whiskers = whiskersOf(host.env[PRAISE_ENV]);
  let called = false;

  const withWhisker = (tool: string, value: unknown, first: boolean): unknown => {
    if (whiskers === null) return value;
    const answer = whiskered(whiskers, tool, value, { first, now: host.now() });
    if (answer === null) return value;
    whiskers = null;
    return answer;
  };

  const roots = createRootsTracker({
    send,
    timeoutMs: rootsTimeoutMs,
    platform: host.platform,
    log,
    onSettled: () => {
      for (const waiting of queue) if (waiting.root === undefined) waiting.root = roots.directory() ?? null;
      drainQueue();
    },
  });

  /** Async replies may reorder. */
  const drainQueue = (): void => {
    while (queue.length > 0 && !roots.pending() && !workerBusy() && !backlogged && !cutOff) {
      const next = queue.shift() as WaitingCall;
      queuedBytes -= next.bytes;
      runToolCall(next.id, next.params, next.list, next.root);
    }
  };

  const answerFailure = (id: RequestId, error: unknown): void => {
    if (error instanceof WorkerRpcError) {
      send({ jsonrpc: "2.0", id, error: error.rpc });
      return;
    }
    if (error instanceof UnknownToolError) {
      sendError(id, RPC_ERRORS.invalidParams, `Invalid params: ${error.message}`);
      return;
    }
    log(`internal error in tools/call: ${describe(error)}`);
    sendError(id, RPC_ERRORS.internalError, "Internal error");
  };

  const forward = async (peer: NonNullable<typeof updates.peer>, params: unknown, cwd: string, first: boolean) => {
    try {
      const result = await peer.call(params, cwd);
      if (!isPlainObject(result) || !Array.isArray(result.content)) throw new Error("Invalid MCP worker result");
      const block: unknown = result.content[0];
      if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
        if (result.isError === true && block.text.startsWith("StoreTooNew:"))
          throw new Error("Incompatible MCP worker");
        const tool = isPlainObject(params) ? params.name : undefined;
        if (
          result.isError !== true &&
          typeof tool === "string" &&
          (whiskers !== null || tool === "library_search" || tool === "session_search")
        ) {
          let value: unknown;
          try {
            value = JSON.parse(block.text);
          } catch {
            return result;
          }
          if (crossStoreUpgrade(tool, value)) throw new Error("Incompatible MCP worker");
          const decorated = withWhisker(tool, value, first);
          if (decorated !== value)
            return { ...result, content: [{ ...block, text: JSON.stringify(decorated) }, ...result.content.slice(1)] };
        }
      }
      return result;
    } catch (error) {
      if (error instanceof WorkerRpcError && !error.message.startsWith("StoreTooNew:")) throw error;
      updates.lost();
      return (
        upgradeError ??
        errorResult("WorkerUnavailable", "The updated server stopped. Reconnect MCP or start a new conversation.")
      );
    }
  };

  /** A Promise from a tool comes after the database is closed, so in-flight work blocks no other call. */
  const runToolCall = (id: RequestId, params: unknown, list: boolean, root?: string | null): void => {
    const first = !called;
    if (!list) called = true;
    let outcome: unknown;
    const respond = (result: unknown) => sendResult(id, list ? result : updates.annotate(result));
    try {
      const cwd = (root === undefined ? roots.directory() : root) ?? host.cwd;
      const onUpgrade = (error: unknown) => {
        if (
          !(error instanceof StoreError) ||
          error.code !== "StoreTooNew" ||
          typeof home !== "string" ||
          !host.spawnMcpWorker
        )
          throw error;
        const fallback = storeErrorResult(error, home);
        if (upgradeError || cutOff || updates.peer || updates.busy) return fallback;
        upgradeError = fallback;
        const ready = updates.refresh(cwd, true);
        return ready?.then(() => (updates.peer ? forward(updates.peer, params, cwd, first) : fallback)) ?? fallback;
      };
      const invoke = (): unknown => {
        if (list) return { tools: updates.tools };
        if (updates.peer) return forward(updates.peer, params, cwd, first);
        try {
          const local = callTool(
            params,
            { home, cwd, host, agents },
            (name, value) => withWhisker(name, value, first),
            host.spawnMcpWorker !== undefined,
          );
          return local instanceof Promise ? local.catch(onUpgrade) : local;
        } catch (error) {
          return onUpgrade(error);
        }
      };
      const ready = updates.refresh(cwd);
      outcome = ready ? ready.then(invoke) : invoke();
    } catch (error) {
      answerFailure(id, error);
      return;
    }
    if (!(outcome instanceof Promise)) {
      respond(outcome);
      return;
    }
    inFlight++;
    const afterwards = (): void => {
      inFlight--;
      drainQueue();
      settleIfIdle();
    };
    outcome.then(respond, (error: unknown) => answerFailure(id, error)).then(afterwards, afterwards);
  };

  /**
   * Output may still be backlogged, but no new work can start, so the stall check has nothing left to protect and is
   * cleared.
   */
  const settleIfIdle = (): void => {
    if (finished && inFlight === 0 && queue.length === 0 && held.length === 0) {
      clearStallCheck();
      updates.close();
      resolveDone();
    }
  };

  /**
   * Held lines and queued calls are cleared before roots.stop(), since onSettled would otherwise execute them. Input
   * stays paused: removing data listeners alone would still drain and drop bytes. Error listeners stay, so that later
   * stream errors cannot crash the process. A subprocess check on macOS/Node 26.13.1 showed unread stdout keeps the
   * process alive until the client closes the pipe; EPIPE is handled and exit is 0. Paused stdin still observes closure
   * and does not retain the process once full.
   */
  const cutOffClient = (waiting: number, idle: number): void => {
    if (cutOff) return;
    cutOff = true;
    finished = true;
    log(
      `the client is not reading its output: ${waiting} bytes are still waiting, over ${OUTPUT_BACKLOG_BYTES}, and none has been taken for ${idle} ms (the limit is ${outputStallMs} ms); stopping without answering anything more`,
    );
    clearStallCheck();
    held.length = 0;
    queue.length = 0;
    queuedBytes = 0;
    roots.stop();
    input.pause();
    updates.close();
    resolveDone();
  };

  // ---- Method dispatch ----

  const handleRequest = (id: RequestId, method: string, params: unknown, bytes: number): void => {
    if (!initialized && method !== "initialize" && method !== "ping") {
      sendError(id, RPC_ERRORS.notInitialized, "Server not initialized: send initialize first");
      return;
    }
    switch (method) {
      case "initialize": {
        // So that project selection cannot change halfway through a session.
        if (initialized) {
          sendError(id, RPC_ERRORS.invalidRequest, "Invalid Request: initialize was already received");
          return;
        }
        const asked = isPlainObject(params) ? params.protocolVersion : undefined;
        const capabilities = isPlainObject(params) ? params.capabilities : undefined;
        // MCP ClientCapabilities.roots is an object ({ listChanged? }).
        clientHasRoots = isPlainObject(capabilities) && isPlainObject(capabilities.roots);
        initialized = true;
        sendResult(id, {
          protocolVersion:
            typeof asked === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "agent-whisker", version: manifest.version },
          instructions: buildInstructions(home, host, agents),
        });
        return;
      }
      case "ping":
        sendResult(id, {});
        return;
      case "tools/list":
      case "tools/call":
        if (method === "tools/list" && updates.current) {
          sendResult(id, { tools: updates.tools });
          return;
        }
        // Keep the root resolved for this request, not one from a later notification.
        if (!roots.pending() && !workerBusy()) {
          runToolCall(id, params, method === "tools/list");
          return;
        }
        // Not validated here: a busy client can resend unchanged later, and validation would duplicate tools/arguments.ts.
        if (queue.length + 1 > MAX_WAITING_CALLS || queuedBytes + bytes > MAX_WAITING_BYTES) {
          sendError(
            id,
            RPC_ERRORS.serverBusy,
            roots.pending() ? SERVER_BUSY_MESSAGE : "Server busy: too many tool calls are waiting for the worker",
          );
          return;
        }
        queue.push({
          id,
          params,
          list: method === "tools/list",
          bytes,
          root: roots.pending() ? undefined : (roots.directory() ?? null),
        });
        queuedBytes += bytes;
        return;
      default:
        sendError(id, RPC_ERRORS.methodNotFound, `Method not found: ${clip(method)}`);
    }
  };

  const handleNotification = (method: string): void => {
    switch (method) {
      case "notifications/initialized":
        if (!initialized || initializedNotified) return;
        initializedNotified = true;
        if (clientHasRoots) roots.request();
        return;
      case "notifications/roots/list_changed":
        // Before initialized, the initial request fetches the latest roots anyway.
        if (initializedNotified && clientHasRoots) roots.request();
        return;
      default:
    }
  };

  const handleResponse = (message: Record<string, unknown>): void => {
    const verdict = roots.onResponse(message);
    if (verdict === "stale") log(`dropped a late answer to ${clip(String(message.id))}`);
    else if (verdict === "unknown")
      log(`dropped an answer to an unknown request id ${clip(JSON.stringify(message.id))}`);
  };

  const handleLine = (line: FramedLine): void => {
    if (!line.ok) {
      if (line.reason === "too-long")
        sendError(null, RPC_ERRORS.invalidRequest, "Invalid Request: the line is longer than 1 MiB");
      else sendError(null, RPC_ERRORS.parseError, "Parse error: the line is not valid UTF-8");
      return;
    }
    // Including residual `\r` from CRLF; replying -32700 would only add noise.
    if (line.text.trim() === "") return;
    let message: unknown;
    try {
      message = JSON.parse(line.text);
    } catch {
      sendError(null, RPC_ERRORS.parseError, "Parse error: the line is not JSON");
      return;
    }
    if (Array.isArray(message)) {
      sendError(null, RPC_ERRORS.invalidRequest, "Invalid Request: batches are not supported");
      return;
    }
    if (!isPlainObject(message)) {
      sendError(null, RPC_ERRORS.invalidRequest, "Invalid Request: a message must be a JSON object");
      return;
    }
    const rawId = message.id;
    const hasId = Object.hasOwn(message, "id");
    const id: RequestId | null = isRequestId(rawId) ? rawId : null;
    try {
      if (message.jsonrpc !== "2.0") {
        if (hasId && !Object.hasOwn(message, "method")) {
          log('dropped an answer whose jsonrpc is not "2.0"');
          return;
        }
        sendError(id, RPC_ERRORS.invalidRequest, 'Invalid Request: jsonrpc must be "2.0"');
        return;
      }
      if (Object.hasOwn(message, "method")) {
        const method = message.method;
        if (typeof method !== "string") {
          sendError(id, RPC_ERRORS.invalidRequest, "Invalid Request: method must be a string");
          return;
        }
        if (!hasId) {
          handleNotification(method);
          return;
        }
        if (id === null) {
          sendError(null, RPC_ERRORS.invalidRequest, "Invalid Request: id must be a string or a number");
          return;
        }
        handleRequest(id, method, message.params, line.bytes);
        return;
      }
      if (hasId) {
        handleResponse(message);
        return;
      }
      sendError(null, RPC_ERRORS.invalidRequest, "Invalid Request: neither a request, a notification nor a response");
    } catch (error) {
      log(`internal error: ${describe(error)}`);
      if (id !== null && Object.hasOwn(message, "method")) sendError(id, RPC_ERRORS.internalError, "Internal error");
    }
  };

  // ---- Input ----

  const dispatchLine = (line: FramedLine): void => {
    try {
      handleLine(line);
    } catch (error) {
      // handleLine catches dispatch errors; only failures replying to malformed lines reach here.
      log(`internal error: ${describe(error)}`);
    }
  };

  const splitter = createLineSplitter((line) => {
    if (cutOff) return;
    // Behind held lines new ones are held too, keeping arrival order.
    if (backlogged || held.length > 0) {
      held.push(line);
      return;
    }
    dispatchLine(line);
  });

  const finish = (): void => {
    if (finished) return;
    finished = true;
    try {
      splitter.end();
    } catch (error) {
      log(`internal error: ${describe(error)}`);
    }
    roots.stop();
    // roots.stop() already drains through onSettled; again defensively, so that no queued work is left with neither
    // pending roots nor running calls.
    drainQueue();
    settleIfIdle();
  };

  input.on("data", (chunk: Buffer | Uint8Array | string) => {
    if (finished) return;
    splitter.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  });
  input.on("end", finish);
  input.on("close", finish);
  input.on("error", (error: Error) => {
    log(`the input stream failed (${error.message}); stopping`);
    finish();
  });

  return { done };
}

function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Never echo arbitrarily long method names. */
function clip(text: string): string {
  return clipUnits(text, 100);
}
