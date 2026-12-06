// What every outbound HTTP endpoint of core shares, whether it reranks (rerank.ts), extracts (clairic.ts) or embeds
// (embed.ts): which addresses are loopback, how an address is shown, how a bounded answer body is read, how a request
// is posted and held to a deadline, and how a failed request is named. A leaf module, so that none of those imports
// another for these.
import type { HostFetch } from "./host.ts";
import { isPlainObject } from "./validation.ts";

/** The words of an on-off setting that switch it on, compared trimmed and in lower case. */
export const ON_WORDS: ReadonlySet<string> = new Set(["on", "1", "true", "yes"]);

/** The words of an on-off setting that switch it off, compared trimmed and in lower case. */
export const OFF_WORDS: ReadonlySet<string> = new Set(["off", "0", "false", "no"]);

/** Whether url parses and its host is localhost, in 127.0.0.0/8 or [::1]. Pure. */
export function isLoopback(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { hostname } = new URL(url);
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(hostname);
}

/**
 * Keep only scheme, host, port, and path for display. Credentials and query
 * strings may contain secrets. Never echo an unparseable URL.
 */
export function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "(not a valid URL)";
  }
}

/**
 * A 200 answer's body as text, decoded as Response.text() decodes it (a leading BOM dropped, invalid UTF-8
 * replaced), or null once it is longer than maxBytes: leaving the loop there cancels the rest of the stream.
 * A stream error rejects, for the caller's deadline to report.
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

/**
 * Extract a network error code from cause.code, code, or the error name.
 * Allow only short alphanumeric or underscore codes; otherwise use unknown.
 */
export function errorCode(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const name = error instanceof Error ? error.name : undefined;
  const code = (value: unknown) => (isPlainObject(value) ? value.code : undefined);
  for (const candidate of [code(cause), code(error), name]) {
    if (typeof candidate === "string" && /^[A-Za-z0-9_]{1,40}$/.test(candidate)) return candidate;
  }
  return "unknown";
}

/**
 * A failed exchange: a network, status, timeout, response-format, response-size, or cancellation failure. retry marks
 * a malformed chat answer worth one more request: blank content (a known slip of json mode) or a finish_reason of
 * insufficient_system_resource.
 */
export type Failure =
  | { ok: false; kind: "unreachable"; code: string }
  | { ok: false; kind: "status"; status: number }
  | { ok: false; kind: "malformed"; retry?: true }
  | { ok: false; kind: "timeout" | "large" | "stopped" };

/**
 * Run one exchange with a deadline and an optional shared stop signal; return its outcome, or a Failure instead of
 * rejecting. Race the abort because a fetch implementation may ignore its signal. Promise.race handles a later
 * rejection from the losing promise. Clear the timer, detach the stop listener, and abort the request before returning.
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

/**
 * POST body as JSON to request.url with request.headers and read a bounded JSON reply: a status failure for any answer
 * but 200, large for a body over request.maxBytes, malformed for one that is not JSON. Fetch and response-read errors
 * propagate to withDeadline.
 */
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
