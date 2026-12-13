import { readFileSync, statSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { type AgentsSetting, type Host, isPlainObject } from "@agent-whisker/core";
import manifest from "../package.json" with { type: "json" };

type Transport = NonNullable<ReturnType<NonNullable<Host["spawnMcpWorker"]>>>;
type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout };

export class WorkerRpcError extends Error {
  readonly rpc: Record<string, unknown>;
  constructor(rpc: Record<string, unknown>) {
    super(String(rpc.message));
    this.rpc = rpc;
  }
}

export function createReloadPeer(
  transport: Transport,
  platform: Host["platform"],
  protocolVersion: string,
  clientVersion: string,
  timeoutMs: number,
) {
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  const pending = new Map<number, Pending>();
  let closed = false;
  let nextId = 0;
  let directory: string | undefined;
  let ready: Promise<Record<string, unknown>> | undefined;
  let previous = Promise.resolve();

  function close(): void {
    if (closed) return;
    closed = true;
    buffered = "";
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("MCP worker unavailable"));
    }
    pending.clear();
    try {
      transport.close();
    } catch {}
  }

  function send(message: Record<string, unknown>): void {
    if (closed) throw new Error("MCP worker unavailable");
    transport.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  function request(method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (closed) return reject(new Error("MCP worker unavailable"));
      const id = ++nextId;
      pending.set(id, { resolve, reject, timer: setTimeout(close, timeoutMs) });
      try {
        send({ id, method, params });
      } catch {
        close();
      }
    });
  }

  function onLine(raw: string): void {
    if (closed) return;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") return;
    try {
      const message: unknown = JSON.parse(line);
      if (!isPlainObject(message) || message.jsonrpc !== "2.0") {
        close();
        return;
      }
      if ("method" in message) {
        if (!("id" in message)) return;
        if (message.method === "roots/list") {
          const roots = directory ? [{ uri: pathToFileURL(directory, { windows: platform === "win32" }).href }] : [];
          send({ id: message.id, result: { roots } });
        } else if (message.method === "ping") send({ id: message.id, result: {} });
        else send({ id: message.id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      const id = message.id;
      const entry = typeof id === "number" ? pending.get(id) : undefined;
      if (typeof id !== "number" || !entry) return;
      const error = message.error;
      if ("result" in message && !("error" in message)) entry.resolve(message.result);
      else if (
        !("result" in message) &&
        isPlainObject(error) &&
        typeof error.code === "number" &&
        typeof error.message === "string"
      )
        entry.reject(new WorkerRpcError(error));
      else {
        close();
        return;
      }
      clearTimeout(entry.timer);
      pending.delete(id);
    } catch {
      close();
    }
  }

  // Split strictly on LF, never U+2028/U+2029 (which node:readline treats as line breaks inside JSON strings).
  transport.stdout.on("data", (chunk: Buffer | string) => {
    if (closed) return;
    buffered += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let newline = buffered.indexOf("\n");
    while (newline !== -1 && !closed) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      onLine(line);
      newline = buffered.indexOf("\n");
    }
  });
  transport.stdout.on("end", () => {
    if (!closed) {
      buffered += decoder.end();
      if (buffered !== "") onLine(buffered);
      close();
    }
  });
  transport.stdout.on("error", close);
  transport.stdout.on("close", close);
  transport.stdin.on("error", close);
  transport.stdin.on("close", close);

  function initialize(cwd: string) {
    if (!ready) {
      directory = cwd;
      ready = request("initialize", {
        protocolVersion,
        capabilities: cwd ? { roots: { listChanged: true } } : {},
        clientInfo: { name: "agent-whisker", version: clientVersion },
      })
        .then((result) => {
          if (!isPlainObject(result) || result.protocolVersion !== protocolVersion)
            throw new Error("Incompatible MCP worker");
          send({ method: "notifications/initialized" });
          return result;
        })
        .catch(() => {
          close();
          throw new Error("MCP worker initialization failed");
        });
    } else if (directory !== cwd) {
      directory = cwd;
      send({ method: "notifications/roots/list_changed" });
    }
    return ready;
  }

  return {
    close,
    get closed() {
      return closed;
    },
    async prepare(cwd: string, expected?: string) {
      const info = await initialize(cwd);
      if (
        expected !== undefined &&
        (!isPlainObject(info.serverInfo) ||
          info.serverInfo.name !== "agent-whisker" ||
          info.serverInfo.version !== expected)
      )
        throw new Error("The worker loaded a different package");
      if (!isPlainObject(info.capabilities) || !isPlainObject(info.capabilities.tools)) {
        if (expected === undefined) return undefined;
        throw new Error("The worker did not advertise tools");
      }
      const list = await request("tools/list", {});
      if (
        !isPlainObject(list) ||
        list.nextCursor !== undefined ||
        !Array.isArray(list.tools) ||
        !list.tools.length ||
        !list.tools.every(
          (tool) =>
            isPlainObject(tool) &&
            typeof tool.name === "string" &&
            isPlainObject(tool.inputSchema) &&
            isPlainObject(tool.annotations) &&
            tool.annotations.readOnlyHint === true,
        )
      )
        throw new Error("Incompatible worker tool list");
      return list.tools as readonly unknown[];
    },
    call(params: unknown, cwd: string) {
      const answer = previous.then(async () => {
        if (closed) throw new Error("MCP worker unavailable");
        await initialize(cwd);
        return request("tools/call", params);
      });
      previous = answer.then(
        () => {},
        () => {},
      );
      return answer;
    },
  };
}

type Peer = ReturnType<typeof createReloadPeer>;

function packageVersion() {
  const path = new URL("../package.json", import.meta.url);
  let stamp: string | undefined;
  let version: string | null = null;
  return () => {
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > 65536) return null;
      const id = `${stat.ino}:${stat.ctimeMs}:${stat.size}`;
      if (id !== stamp) {
        const data: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (
          !isPlainObject(data) ||
          data.name !== manifest.name ||
          typeof data.version !== "string" ||
          !/^\d+\.\d+\.\d+[-+.\w]*$/u.test(data.version)
        )
          return null;
        stamp = id;
        version = data.version;
      }
      return version;
    } catch {
      return null;
    }
  };
}

const RECONNECT = "Reconnect agent-whisker in your MCP client or start a new conversation.";
const STALE = `The installed agent-whisker update could not be loaded. This answer uses an older version. ${RECONNECT}`;

export function updateChannel(
  host: Host,
  agents: AgentsSetting,
  protocol: string,
  timeout: number,
  initialTools: readonly unknown[],
  changed: () => void,
  installedVersion = packageVersion(),
) {
  const enabled = host.spawnMcpWorker !== undefined && host.env.AGENT_WHISKER_MCP_WORKER !== "1";
  const read = () => (enabled ? installedVersion() : manifest.version);
  let attempted: string | null = manifest.version;
  let retryAfter = Infinity;
  const unchanged = (version: string | null) =>
    version === attempted && (retryAfter === Infinity || host.now() < retryAfter);
  function failed() {
    notice = STALE;
    if (attempted !== null && attempted !== manifest.version) retryAfter = host.now() + 60_000;
  }
  let active: Peer | undefined;
  let preparing: Peer | undefined;
  let tools = initialTools;
  let notice = "";
  let stopped = false;

  function publish(next: readonly unknown[]) {
    if (JSON.stringify(tools) === JSON.stringify(next)) return;
    tools = next;
    notice = `Agent-whisker tools changed. If the list still looks old, reconnect MCP or start a new conversation.`;
    changed();
  }

  function lost() {
    active?.close();
    active = undefined;
    publish(initialTools);
    failed();
  }

  function refresh(cwd: string, force = false): Promise<void> | undefined {
    if (active?.closed) lost();
    if (!enabled || stopped || preparing) return;
    const version = read();
    if (!force && unchanged(version)) return;
    attempted = version;
    retryAfter = Infinity;
    if (!force && version === null) {
      notice = STALE;
      return;
    }
    try {
      const child = host.spawnMcpWorker?.({ agents });
      if (!child) {
        if (!force) failed();
        return;
      }
      const candidate = createReloadPeer(child, host.platform, protocol, manifest.version, timeout);
      preparing = candidate;
      return candidate
        .prepare(cwd, force ? undefined : (version ?? undefined))
        .then(
          (list) => {
            if (stopped || candidate.closed) {
              candidate.close();
              if (!force && !stopped) failed();
              return;
            }
            active?.close();
            active = candidate;
            notice = "";
            if (list) publish(list);
          },
          () => {
            candidate.close();
            if (!force) failed();
          },
        )
        .finally(() => {
          preparing = undefined;
        });
    } catch {
      if (!force) failed();
    }
  }

  function annotate(result: unknown) {
    if (!notice || !isPlainObject(result) || !Array.isArray(result.content)) return result;
    const block: unknown = result.content[0];
    if (!isPlainObject(block) || typeof block.text !== "string") return result;
    let text: string;
    if (result.isError === true) text = `${block.text} ${notice}`;
    else {
      try {
        const value: unknown = JSON.parse(block.text);
        if (!isPlainObject(value)) return result;
        text = JSON.stringify({ ...value, note: [value.note, notice].filter(Boolean).join(" ") });
      } catch {
        return result;
      }
    }
    notice = "";
    return { ...result, content: [{ ...block, text }, ...result.content.slice(1)] };
  }

  return {
    get peer() {
      return active;
    },
    get busy() {
      return !!preparing;
    },
    get tools() {
      return tools;
    },
    get current() {
      return !preparing && !active?.closed && unchanged(read());
    },
    refresh,
    annotate,
    lost,
    close() {
      stopped = true;
      preparing?.close();
      active?.close();
    },
  };
}
