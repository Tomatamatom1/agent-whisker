// Helpers for MCP server tests; not a test file. connect is a wire-format JSON-RPC 2.0 client,
// writing newline-delimited JSON and matching responses by ID. Records server roots/list requests
// so tests control response content and timing. All waits are bounded (default 5 s) with received-message diagnostics.
// startServer connects two in-memory PassThrough streams to createMcpServer; cleanup closes input
// and awaits done within a deadline regardless of test success. Its servers run with the whisker line off unless a
// test asks for it: whisker.test.ts tests the line, and the other tests compare answers without it.
// library builds synthetic documents across two projects, user scope, and sensitive tier.
// isProtocolMessage checks requests, notifications, and success/error responses.
// Homes/stores/projects live in auto-cleaned tempRoot directories, fakeHost.env is empty,
// and hand-written .git/config avoids running git. No processes or real user environment are used.
import assert from "node:assert/strict";
import { PassThrough, type Readable, type Writable } from "node:stream";
import type { TestContext } from "node:test";
import {
  type AgentsSetting,
  agentsSetting,
  initStore,
  openStore,
  type Store,
  type Tier,
} from "../../packages/core/src/index.ts";
import { createMcpServer } from "../../packages/mcp/src/index.ts";
import { dirAt, fileAt, makeRepo, tempRoot } from "../cli/cli-helpers.ts";
import { type FakeHost, type FakeHostOptions, fakeHost } from "../helpers/fake-host.ts";

/** JSON-RPC message sent by server or test; fields are unknown so tests assert their shapes. */
export type Message = Record<string, unknown>;

/** Default wait limit: 5 s; normal synchronous-service responses take milliseconds, so this only guards hangs. */
export const WAIT_MS = 5_000;

/** Exact tools/call text for an uninitialized store. */
export const NOT_A_STORE_TEXT = "NotAStore: agent-whisker is not initialised on this device; run: agent-whisker init";

/** Parsed tools/call result: isError, the sole content item's text, and parsed JSON (undefined on error). */
export type ToolOutcome = { isError: boolean; text: string; value: unknown };

/** Fake client; see connect. */
export type Client = {
  /** Every server message in arrival order. */
  readonly messages: Message[];
  /** Non-JSON output lines; should stay empty because stdout is protocol-only. */
  readonly badLines: string[];
  /** Writes raw bytes/text to server input to test split, joined, oversized, or non-JSON lines. */
  write(chunk: string | Uint8Array): void;
  /** Writes JSON.stringify(message) followed by a newline. */
  send(message: unknown): void;
  /** Sends a request with an automatic numeric ID, awaits its response, and returns it. */
  request(method: string, params?: unknown): Promise<Message>;
  /** Waits for the response with id (a message without method). */
  response(id: unknown, timeoutMs?: number): Promise<Message>;
  /** Sends a notification without an ID. */
  notify(method: string, params?: unknown): void;
  /** Returns the first matching message, including already received ones; asserts on timeout. */
  waitFor(match: (message: Message) => boolean, what: string, timeoutMs?: number): Promise<Message>;
  /** For ms milliseconds, asserts no matching message has arrived, including previously received messages. */
  expectNone(match: (message: Message) => boolean, what: string, ms: number): Promise<void>;
  /** Sends initialize with optional roots/version, then notifications/initialized; returns the initialize response. */
  initialize(options?: { roots?: boolean; protocolVersion?: string }): Promise<Message>;
  /** Returns the nth server roots/list request, whose ID is roots-<n>. */
  rootsRequest(n: number, timeoutMs?: number): Promise<Message>;
  /** Answers a server roots/list request with an array of root URIs. */
  answerRoots(id: unknown, uris: readonly string[]): void;
  /** Sends tools/call, awaits its response, and parses ToolOutcome. */
  call(name: string, args?: unknown): Promise<ToolOutcome>;
  /** Sends tools/call with the given ID without waiting. */
  sendCall(id: number | string, name: string, args?: unknown): void;
};

/**
 * Creates a client over toServer (server input) and fromServer (server output).
 * setEncoding decodes UTF-8 across split multibyte characters; splits at newlines and JSON-parses each line.
 * Valid JSON goes into messages, parse failures into badLines. Every message rechecks pending wait conditions.
 */
export function connect(toServer: Writable, fromServer: Readable): Client {
  const messages: Message[] = [];
  const badLines: string[] = [];
  const waiters = new Set<() => void>();
  let pending = "";
  let nextId = 1;
  fromServer.setEncoding("utf8");
  fromServer.on("data", (chunk: string) => {
    pending += chunk;
    // An answer of many MiB arrives in many chunks; splitting only once a newline arrives keeps reading it linear.
    if (!chunk.includes("\n")) return;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) badLines.push(line);
        else messages.push(parsed as Message);
      } catch {
        badLines.push(line);
      }
    }
    for (const waiter of [...waiters]) waiter();
  });

  const write = (chunk: string | Uint8Array) => {
    toServer.write(chunk);
  };
  const send = (message: unknown) => write(`${JSON.stringify(message)}\n`);

  const waitFor = (match: (message: Message) => boolean, what: string, timeoutMs = WAIT_MS): Promise<Message> => {
    const found = messages.find(match);
    if (found !== undefined) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const check = () => {
        const hit = messages.find(match);
        if (hit === undefined) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(hit);
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(
          new assert.AssertionError({
            message: `timed out after ${timeoutMs} ms waiting for ${what}; received: ${preview(messages)}; bad lines: ${preview(badLines)}`,
          }),
        );
      }, timeoutMs);
      waiters.add(check);
    });
  };

  const response = (id: unknown, timeoutMs = WAIT_MS) =>
    waitFor(
      (message) => message.id === id && !("method" in message),
      `the response to ${JSON.stringify(id)}`,
      timeoutMs,
    );

  const client: Client = {
    messages,
    badLines,
    write,
    send,
    response,
    waitFor,
    request(method, params) {
      const id = nextId++;
      send(params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params });
      return response(id);
    },
    notify(method, params) {
      send(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
    },
    async expectNone(match, what, ms) {
      await sleep(ms);
      const hit = messages.find(match);
      assert.equal(hit, undefined, `${what}: ${JSON.stringify(hit)}`);
    },
    async initialize(options = {}) {
      const capabilities = options.roots === true ? { roots: { listChanged: true } } : {};
      const answer = await client.request("initialize", {
        protocolVersion: options.protocolVersion ?? "2025-11-25",
        capabilities,
        clientInfo: { name: "fake-client", version: "0.0.1" },
      });
      assert.equal(answer.error, undefined, `initialize failed: ${JSON.stringify(answer.error)}`);
      client.notify("notifications/initialized");
      return answer;
    },
    rootsRequest(n, timeoutMs = WAIT_MS) {
      return waitFor(
        (message) => message.method === "roots/list" && message.id === `roots-${n}`,
        `the server's roots/list request roots-${n}`,
        timeoutMs,
      );
    },
    answerRoots(id, uris) {
      send({ jsonrpc: "2.0", id, result: { roots: uris.map((uri, index) => ({ uri, name: `root ${index}` })) } });
    },
    async call(name, args) {
      const params = args === undefined ? { name } : { name, arguments: args };
      return toolOutcome(await client.request("tools/call", params));
    },
    sendCall(id, name, args) {
      send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: args === undefined ? { name } : { name, arguments: args },
      });
    },
  };
  return client;
}

/**
 * Parses tools/call into ToolOutcome, asserting result without error, exactly one text content item,
 * and no isError on success. Successful text must be compact JSON, unchanged by parse/stringify.
 * Errors require isError exactly true and text "<code>: <description>".
 */
export function toolOutcome(answer: Message): ToolOutcome {
  assert.equal(
    answer.error,
    undefined,
    `tools/call was answered with a protocol error: ${JSON.stringify(answer.error)}`,
  );
  const result = answer.result as { content?: unknown; isError?: unknown } | undefined;
  assert.ok(result !== undefined && typeof result === "object" && result !== null, "tools/call has a result");
  assert.ok(
    Array.isArray(result.content) && result.content.length === 1,
    `one content item: ${JSON.stringify(result)}`,
  );
  const item = result.content[0] as { type?: unknown; text?: unknown };
  assert.deepEqual(Object.keys(item), ["type", "text"]);
  assert.equal(item.type, "text");
  assert.equal(typeof item.text, "string");
  const text = item.text as string;
  if (Object.hasOwn(result, "isError")) {
    assert.equal(result.isError, true, "isError is present only as true");
    assert.match(text, /^[A-Za-z]+: [^\n]+$/, `an error text is "<code>: <message>": ${text}`);
    return { isError: true, text, value: undefined };
  }
  const value: unknown = JSON.parse(text);
  assert.equal(JSON.stringify(value), text, "the text is JSON without whitespace");
  return { isError: false, text, value };
}

/**
 * Starts createMcpServer on two memory streams; returns client, done, and streams.
 * t.after closes input and awaits done within WAIT_MS regardless of test success;
 * failure to settle means the server did not exit after input ended.
 * The server reads AGENT_WHISKER_PRAISE as off when host.env does not set it, unless options.whisker is true: the line
 * would change a connection's first answer with a hit, which many tests compare with a later one.
 * options.agents is the agent list the server is given, as the CLI gives the one in force; every program when left out.
 */
export function startServer(
  t: TestContext,
  host: FakeHost,
  options: {
    rootsTimeoutMs?: number;
    whisker?: boolean;
    agents?: AgentsSetting;
    installedVersion?: () => string | null;
  } = {},
): Client & { done: Promise<void>; input: PassThrough; output: PassThrough; end(): Promise<void> } {
  const input = new PassThrough();
  const output = new PassThrough();
  // The host itself is the prototype, so getters a test defines on it (a throwing cwd) are read only when used.
  const quiet = options.whisker !== true && !Object.hasOwn(host.env, "AGENT_WHISKER_PRAISE");
  const env = Object.freeze({ ...host.env, AGENT_WHISKER_PRAISE: "off" });
  const server = createMcpServer({
    host: quiet ? (Object.create(host, { env: { value: env } }) as FakeHost) : host,
    input,
    output,
    agents: options.agents ?? agentsSetting(undefined),
    ...(options.rootsTimeoutMs === undefined ? {} : { rootsTimeoutMs: options.rootsTimeoutMs }),
    ...(options.installedVersion && { installedVersion: options.installedVersion }),
  });
  const client = connect(input, output);
  let ended = false;
  const end = async () => {
    if (!ended) {
      ended = true;
      input.end();
    }
    await within(server.done, WAIT_MS, "done after the input ended");
  };
  t.after(end);
  return Object.assign(client, { done: server.done, input, output, end });
}

/** Awaits promise for at most ms milliseconds, asserting on timeout and always clearing the timer. */
export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new assert.AssertionError({ message: `timed out after ${ms} ms: ${what}` })), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits ms milliseconds asynchronously. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Counts active Timeout resources to check that the server leaves no timers. */
export function activeTimers(): number {
  return process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
}

/**
 * Asserts active timers do not exceed the before baseline. This count is process-wide: Node may have
 * an internal timer at baseline that expires before cleanup, so equality would falsely fail a clean server.
 * Under 18 CPU-bound companion processes this occurred in three of five runs.
 * Counts cannot distinguish an old timer disappearing from a new leak; if baseline is zero, both checks agree.
 * Tradeoff: a polluted baseline can hide one coincident leaked timer, but other runs still detect it.
 */
export function assertNoTimerLeft(before: number, what: string): void {
  const now = activeTimers();
  assert.ok(now <= before, `${what}: ${now} timers are active, ${before} were before the test`);
}

/**
 * Checks a strict JSON-RPC 2.0 output message with jsonrpc="2.0":
 * request: string/number id and string method; notification: no id and string method;
 * response: string/number/null id, no method, exactly one of result/error.
 * error requires integer code, string message, and optional data.
 * Rejects extra fields; params is allowed only with method. Stdout must contain protocol messages only.
 */
export function isProtocolMessage(message: Message): boolean {
  if (message.jsonrpc !== "2.0") return false;
  const keys = Object.keys(message);
  const idOk = (id: unknown, allowNull: boolean) =>
    typeof id === "string" || (typeof id === "number" && Number.isFinite(id)) || (allowNull && id === null);
  if (typeof message.method === "string") {
    if (keys.some((key) => !["jsonrpc", "id", "method", "params"].includes(key))) return false;
    return !("id" in message) || idOk(message.id, false);
  }
  if (keys.some((key) => !["jsonrpc", "id", "result", "error"].includes(key))) return false;
  if (!("id" in message) || !idOk(message.id, true)) return false;
  if ("result" in message === "error" in message) return false;
  if ("error" in message) {
    const error = message.error as { code?: unknown; message?: unknown } | null;
    if (error === null || typeof error !== "object") return false;
    if (!Number.isInteger(error.code) || typeof error.message !== "string") return false;
    if (Object.keys(error).some((key) => !["code", "message", "data"].includes(key))) return false;
  }
  return true;
}

/** Asserts all client output lines are valid JSON-RPC messages with no unparseable lines. */
export function assertAllProtocol(client: Client): void {
  assert.deepEqual(client.badLines, [], "every output line is JSON");
  for (const message of client.messages) {
    assert.ok(isProtocolMessage(message), `not a JSON-RPC message: ${JSON.stringify(message)}`);
  }
}

/** Preview for failure diagnostics, capped at 2000 characters. */
function preview(items: readonly unknown[]): string {
  const text = JSON.stringify(items);
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

// ---------------------------------------------------------------------------
// Test library
// ---------------------------------------------------------------------------

/** Project from library(): real directory, ID, scope, and document-ID map keyed by Name. */
export type LibraryProject<Name extends string> = {
  dir: string;
  projectId: string;
  scope: string;
  docs: Record<Name, string>;
};

/** Result of library(). */
export type Library = {
  root: string;
  homeDir: string;
  home: string;
  alpha: LibraryProject<"guide" | "notes" | "secret">;
  beta: LibraryProject<"guide">;
  /** User-scope global document, open tier, containing umbrella and lantern. */
  user: { global: string };
  /** Directory outside all projects. */
  elsewhere: string;
  /** fakeHost targeting this store with working directory cwd. */
  host(cwd: string, extra?: Partial<FakeHostOptions>): FakeHost;
};

/**
 * Creates an isolated library under an auto-cleaned system temporary directory.
 * Store <root>/home/.agent-whisker uses initStore device ID mcp-test; fakeHost home is <root>/home with empty env.
 * alpha at <root>/work/alpha has hand-written .git/config, no remote, and:
 * guide (open/note, two sections, aardvark/lantern), notes (personal/paper, aardvark/lantern),
 * secret (sensitive/note, cassowary/lantern, invisible to personal).
 * beta at <root>/work/beta has guide (open/note, bluebird/lantern).
 * User scope has global (open/note, umbrella/lantern), at notes/global.md in the home directory.
 * <root>/work/elsewhere belongs to no project. Only lantern occurs everywhere;
 * aardvark/bluebird/cassowary/umbrella identify which project's documents a search returned.
 */
export function library(t: TestContext): Library {
  const root = tempRoot(t);
  const homeDir = dirAt(root, "home");
  const home = `${homeDir}/.agent-whisker`;
  initStore({ home, deviceId: "mcp-test" });
  const alphaDir = makeRepo(dirAt(root, "work", "alpha"));
  const betaDir = makeRepo(dirAt(root, "work", "beta"));
  const elsewhere = dirAt(root, "work", "elsewhere");
  return withStore(home, (store) => {
    const register = (dir: string, name: string) => {
      const projectId = store.addProject({ root: dir, name, actor: "human", entry: "test" }).projectId;
      return { dir, projectId, scope: `project:${projectId}` };
    };
    const alphaProject = register(alphaDir, "alpha");
    const betaProject = register(betaDir, "beta");
    const put = (
      scope: string,
      dir: string,
      source: string,
      content: string,
      tier: Tier,
      docKind: "note" | "paper",
    ): string => {
      const path = fileAt(`${dir}/${source}`, content);
      return store.ingestFile({ path, scope, tier, docKind, actor: "human", entry: "test" }, { homeDir }).docId;
    };
    const alphaGuide = put(
      alphaProject.scope,
      alphaDir,
      "docs/guide.md",
      "# Alpha guide\n\n## Setup\n\nThe aardvark lantern setup for alpha.\n\n## Usage\n\nMore aardvark usage text here.\n",
      "open",
      "note",
    );
    const alphaNotes = put(
      alphaProject.scope,
      alphaDir,
      "docs/notes.md",
      "# Alpha notes\n\nAardvark notes beside a lantern.\n",
      "personal",
      "paper",
    );
    const alphaSecret = put(
      alphaProject.scope,
      alphaDir,
      "docs/secret.md",
      "# Alpha secret\n\nThe cassowary lantern is sensitive.\n",
      "sensitive",
      "note",
    );
    const betaGuide = put(
      betaProject.scope,
      betaDir,
      "docs/guide.md",
      "# Beta guide\n\nThe bluebird lantern lives in beta.\n",
      "open",
      "note",
    );
    const alpha = { ...alphaProject, docs: { guide: alphaGuide, notes: alphaNotes, secret: alphaSecret } };
    const beta = { ...betaProject, docs: { guide: betaGuide } };
    const user = {
      global: put(
        "user",
        homeDir,
        "notes/global.md",
        "# Global notes\n\nThe umbrella lantern is global.\n",
        "open",
        "note",
      ),
    };
    return {
      root,
      homeDir,
      home,
      alpha,
      beta,
      user,
      elsewhere,
      // The client's roots are file URIs of these real directories, which a Windows path needs win32 rules to read.
      host: (cwd: string, extra: Partial<FakeHostOptions> = {}) =>
        fakeHost({ homeDir, cwd, ...(process.platform === "win32" ? { platform: "win32" } : {}), ...extra }),
    };
  });
}

/** Runs fn with a freshly opened handle, then closes it; yieldCheck=false leaves no yield timer. */
export function withStore<T>(home: string, fn: (store: Store) => T): T {
  const store = openStore({ home, check: false, yieldCheck: false });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}
