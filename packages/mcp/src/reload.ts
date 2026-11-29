import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { type Host, isPlainObject } from "@agent-whisker/core";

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
  const lines = createInterface({ input: transport.stdout, crlfDelay: Infinity });
  const pending = new Map<number, Pending>();
  let closed = false;
  let nextId = 0;
  let directory: string | undefined;
  let ready: Promise<void> | undefined;
  let previous = Promise.resolve();

  function close(): void {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("MCP worker unavailable"));
    }
    pending.clear();
    lines.close();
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

  lines.on("line", (line) => {
    if (closed) return;
    try {
      const message: unknown = JSON.parse(line);
      if (!isPlainObject(message) || message.jsonrpc !== "2.0") return close();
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
      else return close();
      clearTimeout(entry.timer);
      pending.delete(id);
    } catch {
      close();
    }
  });
  lines.on("close", close);
  lines.on("error", close);
  transport.stdout.on("error", close);
  transport.stdout.on("close", close);
  transport.stdin.on("error", close);
  transport.stdin.on("close", close);

  return {
    close,
    get closed() {
      return closed;
    },
    call(params: unknown, cwd: string) {
      const answer = previous.then(async () => {
        if (closed) throw new Error("MCP worker unavailable");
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
            })
            .catch(() => {
              close();
              throw new Error("MCP worker initialization failed");
            });
        } else if (directory !== cwd) {
          directory = cwd;
          send({ method: "notifications/roots/list_changed" });
        }
        await ready;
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
