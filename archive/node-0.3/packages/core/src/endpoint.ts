// What rerank.ts, clairic.ts and embed.ts share for outbound HTTP. A leaf module, so that none of those imports
// another for these.
import type { HostFetch } from "./host.ts";
import { isPlainObject } from "./validation.ts";

/** Compared trimmed and in lower case. */
export const ON_WORDS: ReadonlySet<string> = new Set(["on", "1", "true", "yes"]);

export const OFF_WORDS: ReadonlySet<string> = new Set(["off", "0", "false", "no"]);

export function isLoopback(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { hostname } = new URL(url);
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(hostname);
}

/** Credentials and query strings may contain secrets. Never echo an unparseable URL. */
export function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "(not a valid URL)";
  }
}

/**
 * Decodes as Response.text() does, or null once over maxBytes: leaving the loop there cancels the rest of the
 * stream.
 */
export async function answerText(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string | null> {
  if (body === null) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function errorCode(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const name = error instanceof Error ? error.name : undefined;
  const code = (value: unknown) => (isPlainObject(value) ? value.code : undefined);
  for (const candidate of [code(cause), code(error), name]) {
    if (typeof candidate === "string" && /^[A-Za-z0-9_]{1,40}$/.test(candidate)) return candidate;
  }
  return "unknown";
}

/**
 * retry marks a malformed chat answer worth one more request: blank content (a known slip of json mode) or a
 * finish_reason of insufficient_system_resource.
 */
export type Failure =
  | { ok: false; kind: "unreachable"; code: string }
  | { ok: false; kind: "status"; status: number }
  | { ok: false; kind: "malformed"; retry?: true }
  | { ok: false; kind: "timeout" | "large" | "stopped" };

/**
 * Never rejects. Races the abort because a fetch implementation may ignore its signal; Promise.race handles a later
 * rejection from the losing promise.
 */
export async function withDeadline<T extends { ok: true }>(
  send: (signal: AbortSignal) => Promise<T | Failure>,
  stop: AbortSignal | undefined,
  timeoutMs: number,
): Promise<T | Failure> {
  if (stop?.aborted) return { ok: false, kind: "stopped" };
  const controller = new AbortController();
  let cause: "timeout" | "stopped" | null = null;
  const abort = (why: "timeout" | "stopped"): void => {
    cause ??= why;
    controller.abort();
  };
  const timer = setTimeout(() => abort("timeout"), timeoutMs);
  const onStop = (): void => abort("stopped");
  stop?.addEventListener("abort", onStop, { once: true });
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  try {
    return await Promise.race([send(controller.signal), aborted]);
  } catch (error) {
    if (cause !== null) return { ok: false, kind: cause };
    return { ok: false, kind: "unreachable", code: errorCode(error) };
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", onStop);
    // A non-200 response still needs to release its body and connection.
    controller.abort();
  }
}

/** Fetch and response-read errors propagate to withDeadline. */
export async function postJson(
  fetchFn: HostFetch,
  request: { url: string; headers: Readonly<Record<string, string>>; maxBytes: number },
  body: object,
  signal: AbortSignal,
): Promise<{ ok: true; value: unknown } | Failure> {
  const response = await fetchFn(request.url, {
    method: "POST",
    headers: request.headers,
    body: JSON.stringify(body),
    signal,
  });
  if (response.status !== 200) return { ok: false, kind: "status", status: response.status };
  const text = await answerText(response.body, request.maxBytes);
  if (text === null) return { ok: false, kind: "large" };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, kind: "malformed" };
  }
}
