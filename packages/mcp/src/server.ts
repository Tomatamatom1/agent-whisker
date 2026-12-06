// Implement MCP transport, method dispatch and the tool-call queue while waiting for roots.
// Bound queued input and the output backlog: replies have no size cap, so a large backlog alone is normal; above the
// threshold no new work starts until the client drains, and only a client that stops draining is cut off.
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
import { createReloadPeer, WorkerRpcError } from "./reload.ts";
import { createRootsTracker } from "./roots.ts";
import { TOOL_DEFINITIONS } from "./tools/definitions.ts";
import { EXTRACTION_TOOL_DEFINITION } from "./tools/extract.ts";
import { storeErrorResult } from "./tools/results.ts";
import { callTool, crossStoreUpgrade, UnknownToolError } from "./tools.ts";
import { PRAISE_ENV, whiskered, whiskersOf } from "./whisker.ts";

/** Supported protocol versions. Echo a supported client version; otherwise use the first entry. */
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

/** Fallback protocol version for missing or unknown client versions: 2025-11-25. */
const LATEST_PROTOCOL_VERSION = "2025-11-25";

/** Default roots/list reply timeout: 2000 milliseconds. */
const DEFAULT_ROOTS_TIMEOUT_MS = 2_000;

/**
 * Maximum queued tools/call requests: 64. Further calls get RPC_ERRORS.serverBusy immediately.
 * Roots waits and an occupied replacement worker queue calls. This fixed memory cap does not
 * limit calls already waiting for the gateway and cannot be lowered through options.
 */
const MAX_WAITING_CALLS = 64;

/**
 * Maximum queued tools/call bytes: 8 MiB (8388608), counted by framing.ts per line without `\n`.
 * The limit is inclusive; reject a new call with serverBusy if adding it would exceed the cap.
 * Wire bytes are client-computable and specified, unlike engine-dependent parsed-object memory;
 * the two differ only by a constant factor.
 */
const MAX_WAITING_BYTES = 8 * 1024 * 1024;

/**
 * Output backlog threshold: 16 MiB (16777216) of output.writableLength, the bytes written but not yet taken by the
 * client. Replies have no size cap and tool calls answer synchronously, so a client that reads can have more than this
 * in flight (one 17 MiB read, or several large replies to one input chunk); that alone never cuts it off. Above the
 * threshold the server starts no new work until the backlog drains back to it, and the stall check runs.
 */
const OUTPUT_BACKLOG_BYTES = 16 * 1024 * 1024;

/**
 * Default stall timeout: 30000 milliseconds. A client whose backlog stays over OUTPUT_BACKLOG_BYTES with no write
 * completing for this long is cut off. Progress is seen only when a write completes, that is once the OS has taken all
 * of its bytes, and Node hands a pipe everything buffered behind one write as a single batch; so a reader must take up
 * to the threshold plus one reply between two signs of progress. 30 seconds leaves a slow local reader ample time.
 */
const DEFAULT_OUTPUT_STALL_MS = 30_000;

/** JSON-RPC 2.0 and MCP error codes. */
const RPC_ERRORS = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  notInitialized: -32002,
  /**
   * Reject new calls when queuing would exceed MAX_WAITING_CALLS or MAX_WAITING_BYTES.
   * -32000 is in JSON-RPC's server-defined error range.
   */
  serverBusy: -32000,
});

/** serverBusy message for a full queue during a roots/list wait. */
const SERVER_BUSY_MESSAGE = "Server busy: too many tool calls are waiting for roots/list";

/**
 * Default deadline of one call forwarded to the hot-reload worker (workerTimeoutMs): longer than three serial
 * loopback chat-judge batches (3 * 35 seconds) plus query embedding, so the worker never cuts off a search the judge is
 * still answering, and than extraction's.
 */
export const DEFAULT_WORKER_TIMEOUT_MS = 120_000;

/** Options for createMcpServer. */
type McpServerOptions = {
  /**
   * Sole external-environment interface: env, homeDir, cwd (read per call), platform, execPath,
   * nodeVersion, err, and now as the output stall clock. Search reranking also uses env for gateway
   * configuration, plus fetch and now.
   */
  host: Host;
  /** Input: one UTF-8 JSON message per line. Accept Buffer, Uint8Array or strings re-encoded as UTF-8 before framing. */
  input: Readable;
  /** Output: only newline-delimited JSON. Never end this caller-owned stream, which may be process.stdout. */
  output: Writable;
  /** Positive safe-integer roots/list timeout in milliseconds, default 2000. Tests use short deadlines. */
  rootsTimeoutMs?: number;
  /**
   * The agent programs the session tools and the instructions' map work with: the list in force, which the caller
   * decides (the CLI's from AGENT_WHISKER_AGENTS or the launcher's line). The server never reads the variable itself.
   */
  agents: AgentsSetting;
  /**
   * Positive safe-integer stall timeout in milliseconds, default DEFAULT_OUTPUT_STALL_MS: a client whose backlog stays
   * over OUTPUT_BACKLOG_BYTES with no write completing for this long, as host.now() measures it, is cut off. Tests
   * inject a short timeout and a controlled host.now().
   */
  outputStallMs?: number;
  /**
   * Positive safe-integer deadline in milliseconds for one tool call forwarded to the hot-reload worker (after the
   * store was upgraded under this server), default DEFAULT_WORKER_TIMEOUT_MS (120 seconds); a call still unanswered
   * then closes the worker and answers as the store error would. Tests inject a short one.
   */
  workerTimeoutMs?: number;
};

/** Result of createMcpServer. */
type McpServer = {
  /**
   * Resolves after EOF once every line read has been handled and all queued/in-flight replies written (not
   * necessarily taken by the client), or immediately on client cutoff, discarding held lines and queued calls
   * without replies. Never rejects. Both clear all server timers; cutoff does not wait for gateway calls, whose
   * requests/timers may remain for the longest rerank or extraction deadline, with results discarded. Both cases make
   * `agent-whisker mcp` return 0.
   */
  done: Promise<void>;
};

/** Queued tools/call: ID, arguments and wire-line bytes, counted toward MAX_WAITING_BYTES. */
type WaitingCall = { id: RequestId; params: unknown; bytes: number; root: string | null | undefined };

/** Request ID: string or number under JSON-RPC; MCP forbids null. */
type RequestId = string | number;

/** Reply ID: the request ID, or null for an unrecognizable request. */
type ResponseId = RequestId | null;

/**
 * Start an MCP server and return immediately; subsequent work is driven by input.
 * Resolve home from host.env/homeDir. If AGENT_WHISKER_HOME is relative, still start and return
 * that error as isError on each tool call so the client can see the cause. Log Node executable,
 * version and home to host.err so client logs reveal values doctor cannot infer. Read cwd per call only.
 * initialize builds the instructions once, with the owner's library description from host.env (buildInstructions).
 * The first library_search or session_search answer of the connection that found something gets the whisker line as
 * its last field, chosen from PRAISE_ENV in host.env as read at start (whisker.ts); no later answer gets it.
 * Throws TypeError for missing host/input/output or a rootsTimeoutMs, outputStallMs or workerTimeoutMs that is not a
 * positive safe integer. Adds input data/end/error/close listeners (starting flow) and an output error listener that logs
 * once and stops writes, preventing unhandled errors. Writes replies and roots requests as Buffers.
 * Pauses input while the output backlog is over OUTPUT_BACKLOG_BYTES and resumes it once drained. On client
 * cutoff, pause input and log; never destroy caller-owned streams such as process.stdin.
 * Tool side effects are documented by callTool.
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

  /** Log one line to host.err; logging failure must not interrupt the server. */
  const log = (line: string): void => {
    try {
      host.err(`agent-whisker mcp: ${line.replace(/[\r\n]+/g, " ")}\n`);
    } catch {
      // Logging has no fallback; ignore failures here.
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

  /** Input has ended (finish) or been cut off (cutOffClient); ignore subsequent chunks. */
  let finished = false;
  /**
   * Client cutoff: stop writes and ignore even remaining lines in the current chunk or EOF tail.
   * Separate from finished, since normal EOF must flush its tail and answer queued calls.
   */
  let cutOff = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  // ---- Output ----

  let outputBroken = false;
  /** Log the first output failure and drop every later message. */
  const breakOutput = (reason: string): void => {
    if (!outputBroken) log(`the output stream failed (${reason}); answers are dropped from now on`);
    outputBroken = true;
  };
  output.on("error", (error: Error) => breakOutput(error.message));

  /** More than OUTPUT_BACKLOG_BYTES were waiting at the last write: input is paused and no new work starts. */
  let backlogged = false;
  /** host.now() at the start of the backlog or at the last completed write, whichever is later. */
  let lastDrainAt = 0;
  /** Pending stall check, armed only while a backlog lasts. */
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  /** Lines read during a backlog, handled in arrival order once it ends; at most the rest of one input chunk. */
  const held: FramedLine[] = [];

  /**
   * Send one JSON line plus `\n`, unless output failed or the client was cut off. Log serialization failures
   * without partial writes. Never drop or delay a message because of the backlog: the work behind it has already
   * run, and a client that reads must get every answer. Instead start a backlog once more than OUTPUT_BACKLOG_BYTES
   * wait, which stops new work; callers that start work in a loop (drainQueue, endBacklog) check it after each step.
   */
  const send = (message: Record<string, unknown>): void => {
    if (outputBroken || cutOff) return;
    // Write Buffers: streams with decodeStrings: false (net.Socket, including piped stdout) count strings in code units,
    // not bytes. Buffers keep writableLength in bytes on every stream, matching the threshold.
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
    // Check the byte count, not write() returning false: crossing a stream's small highWaterMark is normal.
    if (!backlogged && output.writableLength > OUTPUT_BACKLOG_BYTES) startBacklog();
  };

  /**
   * Write callback. A completed write is drain progress even while more is waiting, so it restarts the stall clock.
   * End the backlog once no more than OUTPUT_BACKLOG_BYTES wait, or when the write failed: nothing drains after a
   * failure, so held work runs into dropped answers and done can still settle.
   */
  const afterWrite = (error?: Error | null): void => {
    if (cutOff) return;
    if (error) breakOutput(error.message);
    lastDrainAt = host.now();
    if (backlogged && (outputBroken || output.writableLength <= OUTPUT_BACKLOG_BYTES)) endBacklog();
  };

  /**
   * Start a backlog: pause input, so that the rest of the current chunk is held and further lines stay in the
   * caller's stream (for stdin, in the OS pipe), keep queued calls queued, and arm the stall check.
   * This is what bounds memory while a client does not read: no line is handled and no call starts, so output grows
   * only by the reply that crossed the threshold and by replies of searches already waiting for the gateway (their
   * results stay capped by library_search.limit); the server itself holds at most one input chunk of lines, one partial
   * line of at most MAX_LINE_BYTES in the framer, and the roots queue (MAX_WAITING_BYTES).
   * Pausing input also delays reading a roots/list answer; if a backlog outlasts the roots timeout, waiting calls
   * fall back to the working directory as on any timeout. That needs an unusual mix: roots requests are triggered by
   * notifications, which a backlog holds too, and calls queued for roots write nothing until roots settle.
   */
  const startBacklog = (): void => {
    backlogged = true;
    lastDrainAt = host.now();
    input.pause();
    armStallCheck(outputStallMs);
  };

  /**
   * End a backlog: clear the stall check, then resume work in arrival order, calls queued for roots before held
   * lines, until a backlog starts again. Resume input only once no line is held, so new lines cannot overtake held
   * ones, and not after EOF. Settles done when EOF has come and nothing is left.
   */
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
   * Stall check: cut the client off once host.now() shows outputStallMs since the backlog started or a write last
   * completed; otherwise check again when that time would come. A clock that reads earlier than lastDrainAt (it went
   * backwards) or is not a number restarts the wait, rather than postponing the cutoff until it catches up.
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

  /** An initialize reply has been sent. */
  let initialized = false;
  /** The client advertised roots support in initialize. */
  let clientHasRoots = false;
  /** notifications/initialized received; MCP forbids requests other than ping before this, including roots/list. */
  let initializedNotified = false;
  /** Tool calls in arrival order, at most MAX_WAITING_CALLS. */
  const queue: WaitingCall[] = [];
  /** Total queued wire bytes, at most MAX_WAITING_BYTES; add on enqueue, subtract on dequeue, reset on clear. */
  let queuedBytes = 0;
  /** Calls awaiting async work after releasing the database; these do not block other calls. */
  let inFlight = 0;
  let worker: ReturnType<typeof createReloadPeer> | undefined;
  let upgradeError: ReturnType<typeof storeErrorResult> | undefined;
  const workerBusy = () => worker !== undefined && !worker.closed && inFlight > 0;
  /**
   * The whisker line this connection still owes (whiskersOf), null once an answer carried it or when PRAISE_ENV turns
   * it off. Kept here, not in callTool, so the tool functions stay stateless.
   */
  let whiskers = whiskersOf(host.env[PRAISE_ENV]);
  /** A tools/call has started on this connection; the built-in lines say when a search was the first. */
  let called = false;

  /** result with the whisker line added (whiskered) when it is still due and this answer found something. */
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

  /**
   * Start queued calls in arrival order until empty, roots is pending again or a reply starts a backlog; async
   * replies may reorder. Called on roots settlement, at EOF and when a backlog ends. Tools do not request roots.
   */
  const drainQueue = (): void => {
    while (queue.length > 0 && !roots.pending() && !workerBusy() && !backlogged && !cutOff) {
      const next = queue.shift() as WaitingCall;
      queuedBytes -= next.bytes;
      runToolCall(next.id, next.params, next.root);
    }
  };

  /** Reply to a failed tools/call: -32602 for unknown tools; otherwise -32603 plus a log line. */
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

  const forward = async (peer: NonNullable<typeof worker>, params: unknown, cwd: string, first: boolean) => {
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
      peer.close();
      return upgradeError;
    }
  };

  /**
   * Execute and reply to tools/call, resolving cwd at execution from roots or host.cwd.
   * Most tools reply synchronously. For library_search Promises, the database is already closed: count
   * in-flight work without blocking other calls, then reply and decrement. Settle done when EOF is idle.
   * The answer passes through withWhisker; a call is the first when no other started before it, in arrival order.
   */
  const runToolCall = (id: RequestId, params: unknown, root?: string | null): void => {
    const first = !called;
    called = true;
    let outcome: unknown;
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
        if (!upgradeError && !cutOff) {
          upgradeError = fallback;
          try {
            const child = host.spawnMcpWorker({ agents });
            if (child)
              worker = createReloadPeer(
                child,
                host.platform,
                LATEST_PROTOCOL_VERSION,
                manifest.version,
                workerTimeoutMs,
              );
          } catch {
            return fallback;
          }
        }
        return worker && !worker.closed ? forward(worker, params, cwd, first) : fallback;
      };
      if (worker && !worker.closed) outcome = forward(worker, params, cwd, first);
      else {
        try {
          const local = callTool(
            params,
            { home, cwd, host, agents },
            (name, value) => withWhisker(name, value, first),
            host.spawnMcpWorker !== undefined,
          );
          outcome = local instanceof Promise ? local.catch(onUpgrade) : local;
        } catch (error) {
          outcome = onUpgrade(error);
        }
      }
    } catch (error) {
      answerFailure(id, error);
      return;
    }
    if (!(outcome instanceof Promise)) {
      sendResult(id, outcome);
      return;
    }
    inFlight++;
    const afterwards = (): void => {
      inFlight--;
      drainQueue();
      settleIfIdle();
    };
    outcome
      .then(
        (result) => sendResult(id, result),
        (error: unknown) => answerFailure(id, error),
      )
      .then(afterwards, afterwards);
  };

  /**
   * Resolve done only after EOF with no held lines, queued calls or gateway work remaining. Output may still be
   * backlogged, but no new work can start, so the stall check has nothing left to protect and is cleared.
   */
  const settleIfIdle = (): void => {
    if (finished && inFlight === 0 && queue.length === 0 && held.length === 0) {
      clearStallCheck();
      worker?.close();
      resolveDone();
    }
  };

  /**
   * Cut off a client that has stopped draining its output, once, from the stall check; waiting is its unread byte
   * count and idle the milliseconds without progress, both for the log. Stop all writes and input processing. Clear
   * held lines and queued calls before roots.stop(), since onSettled would otherwise execute them. Do not wait for
   * gateway calls; their eventual replies are discarded. Stop the roots timer and keep input paused: removing data
   * listeners alone would still drain and drop bytes. Keep error listeners to prevent later stream errors from
   * crashing the process. Resolve done with exit code 0, but never end or destroy caller-owned streams; their pipes
   * determine actual exit. A subprocess check on macOS/Node 26.13.1 showed unread stdout keeps the process alive
   * until the client closes the pipe; EPIPE is handled and exit is 0. Paused stdin still observes closure and does
   * not retain the process once full.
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
    worker?.close();
    resolveDone();
  };

  // ---- Method dispatch ----

  /** Handle a request (id and method). bytes excludes `\n` and is used only when queuing tools/call. */
  const handleRequest = (id: RequestId, method: string, params: unknown, bytes: number): void => {
    if (!initialized && method !== "initialize" && method !== "ping") {
      sendError(id, RPC_ERRORS.notInitialized, "Server not initialized: send initialize first");
      return;
    }
    switch (method) {
      case "initialize": {
        // Reject a second initialize with -32600, preserving negotiated capabilities (especially roots),
        // so project selection cannot change halfway through a session.
        if (initialized) {
          sendError(id, RPC_ERRORS.invalidRequest, "Invalid Request: initialize was already received");
          return;
        }
        const asked = isPlainObject(params) ? params.protocolVersion : undefined;
        const capabilities = isPlainObject(params) ? params.capabilities : undefined;
        // MCP ClientCapabilities.roots is an object ({ listChanged? }); count roots support only for objects.
        clientHasRoots = isPlainObject(capabilities) && isPlainObject(capabilities.roots);
        initialized = true;
        // Compute instructions once per process: briefly open without lock waits, falling back to guidance on failure.
        sendResult(id, {
          protocolVersion:
            typeof asked === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "agent-whisker", version: manifest.version },
          instructions: buildInstructions(home, host, agents),
        });
        return;
      }
      case "ping":
        sendResult(id, {});
        return;
      case "tools/list":
        sendResult(id, {
          tools: extractConfigured(host.env) ? [...TOOL_DEFINITIONS, EXTRACTION_TOOL_DEFINITION] : TOOL_DEFINITIONS,
        });
        return;
      case "tools/call":
        // While waiting for the worker, keep the root resolved for this request, not one from a later notification.
        if (!roots.pending() && !workerBusy()) {
          runToolCall(id, params);
          return;
        }
        // If adding this call would exceed either queue cap, reply -32000 immediately without disturbing queued work.
        // Do not validate here: busy clients can resend unchanged later, and validation would duplicate the rules of tools/arguments.ts.
        if (queue.length + 1 > MAX_WAITING_CALLS || queuedBytes + bytes > MAX_WAITING_BYTES) {
          sendError(
            id,
            RPC_ERRORS.serverBusy,
            roots.pending() ? SERVER_BUSY_MESSAGE : "Server busy: too many tool calls are waiting for the worker",
          );
          return;
        }
        queue.push({ id, params, bytes, root: roots.pending() ? undefined : (roots.directory() ?? null) });
        queuedBytes += bytes;
        return;
      default:
        sendError(id, RPC_ERRORS.methodNotFound, `Method not found: ${clip(method)}`);
    }
  };

  /** Handle a notification (method without id). Never reply. */
  const handleNotification = (method: string): void => {
    switch (method) {
      case "notifications/initialized":
        // Trigger only once after initialize. Never request roots from clients that did not advertise support.
        if (!initialized || initializedNotified) return;
        initializedNotified = true;
        if (clientHasRoots) roots.request();
        return;
      case "notifications/roots/list_changed":
        // Ignore changes before initialized; the initial request will fetch the latest roots then.
        if (initializedNotified && clientHasRoots) roots.request();
        return;
      default:
      // Ignore other notifications, such as notifications/cancelled.
    }
  };

  /** Handle a client reply (id without method). Only roots/list is expected; log and discard all others without replying. */
  const handleResponse = (message: Record<string, unknown>): void => {
    const verdict = roots.onResponse(message);
    if (verdict === "stale") log(`dropped a late answer to ${clip(String(message.id))}`);
    else if (verdict === "unknown")
      log(`dropped an answer to an unknown request id ${clip(JSON.stringify(message.id))}`);
  };

  /** Parse, classify and dispatch one line. Catch unexpected errors, reply -32603 to requests and log once. */
  const handleLine = (line: FramedLine): void => {
    if (!line.ok) {
      if (line.reason === "too-long")
        sendError(null, RPC_ERRORS.invalidRequest, "Invalid Request: the line is longer than 1 MiB");
      else sendError(null, RPC_ERRORS.parseError, "Parse error: the line is not valid UTF-8");
      return;
    }
    // Ignore whitespace-only lines, including residual `\r` from CRLF; replying -32700 would only add noise.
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
      // Require jsonrpc: "2.0"; otherwise reply -32600 with a valid request ID or null.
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

  /** Handle one line, just read or held through a backlog. */
  const dispatchLine = (line: FramedLine): void => {
    try {
      handleLine(line);
    } catch (error) {
      // handleLine catches dispatch errors; only failures replying to malformed lines reach here. Log and continue reading.
      log(`internal error: ${describe(error)}`);
    }
  };

  const splitter = createLineSplitter((line) => {
    // After cutoff, ignore remaining lines in the current chunk even though the framer still splits it.
    if (cutOff) return;
    // During a backlog hold the rest of the chunk; behind held lines hold new ones too, keeping arrival order.
    if (backlogged || held.length > 0) {
      held.push(line);
      return;
    }
    dispatchLine(line);
  });

  /**
   * Finish once on end/close/error: flush the final partial line, stop waiting for roots and drain
   * queued calls with cwd fallback. done waits for gateway replies, an empty queue and no held lines;
   * during a backlog the flushed line and queued calls wait for endBacklog, which settles done.
   * Do nothing after cutoff.
   */
  const finish = (): void => {
    if (finished) return;
    finished = true;
    try {
      splitter.end();
    } catch (error) {
      log(`internal error: ${describe(error)}`);
    }
    roots.stop();
    // roots.stop() settles pending roots and onSettled drains queued work. Drain again defensively
    // to avoid leaving queued work with neither pending roots nor running calls.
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

/** JSON-RPC request ID: string or finite number. */
function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** One-line error description for logging. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Cut client text beyond 100 UTF-16 units in messages/logs (clipUnits); never echo arbitrarily long method names. */
function clip(text: string): string {
  return clipUnits(text, 100);
}
