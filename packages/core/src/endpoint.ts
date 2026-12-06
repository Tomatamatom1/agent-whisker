// What every outbound HTTP endpoint of core shares, whether it reranks (rerank.ts), extracts (clairic.ts) or embeds
// (embed.ts): which addresses are loopback, how an address is shown, how a bounded answer body is read and how a
// failed request is named. A leaf module, so that none of those imports another for these.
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
