// The semantic stage's endpoint: which settings switch it on, one embeddings request and its answer, the vector of a
// search's queries, and the probe doctor runs. Everything that talks to the endpoint is here and nothing here touches
// the store: vectors.ts keeps what comes back, vector-sync.ts decides what to ask for, search.ts fuses the result.
// Requests use Host.fetch and send only text an eligible tier allows (embedSettings), never a key: a local server needs
// none, and a keyed cloud endpoint is outside this stage. Reasons name an address only through displayUrl and never
// repeat a response body.
import { answerText, displayUrl, errorCode, isLoopback, OFF_WORDS, ON_WORDS } from "./endpoint.ts";
import type { Host } from "./host.ts";
import { isPlainObject } from "./validation.ts";
import { KERNEL_MAX_DIMS } from "./vector-kernel.ts";

/** Environment keys of the semantic stage. URL and model must both be set; nothing else switches it on. */
export const EMBED_ENV = {
  /** Full request URL of an OpenAI-compatible embeddings endpoint, e.g. http://127.0.0.1:11434/v1/embeddings. */
  url: "AGENT_WHISKER_EMBED_URL",
  /** Model name sent with each request; also names the vectors, so another name embeds the library again. */
  model: "AGENT_WHISKER_EMBED_MODEL",
  /** on, 1, true or yes: personal documents are embedded too, only when the URL is a loopback address. */
  local: "AGENT_WHISKER_EMBED_LOCAL",
  /** The text sent for a query, with {text} where the query goes. Unset or blank: the query as it is. */
  queryTemplate: "AGENT_WHISKER_EMBED_QUERY_TEMPLATE",
  /**
   * The text sent for a chunk, with {text} where the chunk goes and, optionally, {title} for its heading line. Unset or
   * blank: "{title}\n{text}". The vectors remember it: another template embeds the library again.
   */
  passageTemplate: "AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE",
} as const;

/** What is sent for a query when no template is set: the query itself. */
export const DEFAULT_QUERY_TEMPLATE = "{text}";

/** What is sent for a chunk when no template is set: its heading line, a newline, then its text (what the stage sent before templates). */
export const DEFAULT_PASSAGE_TEMPLATE = "{title}\n{text}";

/** The longest template the stage accepts, in characters. */
const TEMPLATE_MAX_CHARS = 512;

const TEXT_SLOT = "{text}";
const TITLE_SLOT = "{title}";

/** Deadline of the request that embeds a search's queries: a local server may still be loading the model. */
const EMBED_QUERY_TIMEOUT_MS = 4_000;

/** Deadline of each request that embeds document text while vectors are made. */
export const EMBED_BATCH_TIMEOUT_MS = 120_000;

/** Most texts one request carries. Sizes the answer bound below. */
export const EMBED_MAX_INPUTS = 64;

/** Most numbers in one vector the stage accepts: what the kernel's memory holds for a query (vector-kernel.ts). */
export const EMBED_MAX_DIMS = KERNEL_MAX_DIMS;

/**
 * Bytes of one answer's body read at most; a longer body is read no further and the request fails. The largest valid
 * answer is EMBED_MAX_INPUTS vectors of EMBED_MAX_DIMS numbers, and a number printed in full is at most 24 bytes
 * (-1.2345678901234567e-07,), so 6.3 MB; 8 MiB leaves room for the envelope and a server that echoes the input.
 */
const ANSWER_MAX_BYTES = 8 * 1024 * 1024;

/** The longest text of a search the stage embeds, in UTF-8 bytes: the question's limit (rerank.ts). */
const TEXT_MAX_BYTES = 4096;

/** The longest model name the stage accepts, in characters. */
const MODEL_MAX_CHARS = 256;

type Env = Host["env"];

/**
 * What the environment asks for. maxTier is the highest tier whose text may be sent: sensitive text never is.
 * not-configured: none of the URL, the model and the two templates is set. refused: something is set and wrong (one of
 * the URL and the model missing, which a template set alone is too; an address that is not http or https, a switch
 * that is neither on nor off, a template templateProblem refuses, personal text asked for at an address that is not
 * loopback), so nothing is sent, and reason says what to change.
 */
export type EmbedSettings =
  | { state: "not-configured" }
  | { state: "refused"; reason: string }
  | {
      state: "on";
      url: string;
      model: string;
      maxTier: "open" | "personal";
      /** The text sent for a query, with {text} where it goes (DEFAULT_QUERY_TEMPLATE when none is set). */
      queryTemplate: string;
      /** The text sent for a chunk, with {text} and optionally {title} (DEFAULT_PASSAGE_TEMPLATE when none is set). */
      passageTemplate: string;
    };

/** The stage's settings from env (EMBED_ENV). Pure; reads no file and sends nothing. */
export function embedSettings(env: Env): EmbedSettings {
  const url = (env[EMBED_ENV.url] ?? "").trim();
  const model = (env[EMBED_ENV.model] ?? "").trim();
  const queryTemplate = (env[EMBED_ENV.queryTemplate] ?? "").trim();
  const passageTemplate = (env[EMBED_ENV.passageTemplate] ?? "").trim();
  if (url === "" && model === "" && queryTemplate === "" && passageTemplate === "") return { state: "not-configured" };
  if (url === "")
    return { state: "refused", reason: `${EMBED_ENV.url} is not set; it and ${EMBED_ENV.model} go together` };
  if (model === "") {
    return { state: "refused", reason: `${EMBED_ENV.model} is not set; it and ${EMBED_ENV.url} go together` };
  }
  if (!URL.canParse(url) || !/^https?:$/u.test(new URL(url).protocol)) {
    return { state: "refused", reason: `${EMBED_ENV.url} is not an http or https address` };
  }
  if (model.length > MODEL_MAX_CHARS || hasControlCharacter(model)) {
    return {
      state: "refused",
      reason: `${EMBED_ENV.model} must be a name of at most ${MODEL_MAX_CHARS} characters with no control character`,
    };
  }
  const templates = [
    [EMBED_ENV.queryTemplate, queryTemplate, "query"],
    [EMBED_ENV.passageTemplate, passageTemplate, "passage"],
  ] as const;
  for (const [name, template, kind] of templates) {
    const problem = hasControlCharacter(template) ? "must not contain a control character" : null;
    const wrong = template === "" ? null : (problem ?? templateProblem(template, kind));
    if (wrong !== null) return { state: "refused", reason: `${name} ${wrong}` };
  }
  const word = (env[EMBED_ENV.local] ?? "").trim().toLowerCase();
  const local = ON_WORDS.has(word);
  if (!local && word !== "" && !OFF_WORDS.has(word)) {
    return {
      state: "refused",
      reason: `${EMBED_ENV.local} is neither on (1, true, yes, on) nor off (0, false, no, off, or blank)`,
    };
  }
  if (local && !isLoopback(url)) {
    return {
      state: "refused",
      reason: `${EMBED_ENV.local} lets personal documents go only to a loopback address, and ${displayUrl(url)} is not one`,
    };
  }
  return {
    state: "on",
    url,
    model,
    maxTier: local ? "personal" : "open",
    queryTemplate: queryTemplate === "" ? DEFAULT_QUERY_TEMPLATE : queryTemplate,
    passageTemplate: passageTemplate === "" ? DEFAULT_PASSAGE_TEMPLATE : passageTemplate,
  };
}

/** Whether text holds a control character (below U+0020, or DEL). */
function hasControlCharacter(text: string): boolean {
  return [...text].some((c) => (c.codePointAt(0) ?? 0) < 32 || c === "\u007f");
}

/**
 * Why template cannot be a query or passage template, worded to follow the variable's name; null when it can: at most
 * TEMPLATE_MAX_CHARS characters, {text} exactly once, {title} at most once and not in a query template (a query has no
 * heading). Every other character, braces included, is literal. A control character is refused only where a person
 * gives the template (embedSettings), not here: the default passage template holds a newline. Pure.
 */
export function templateProblem(template: string, kind: "query" | "passage"): string | null {
  if ([...template].length > TEMPLATE_MAX_CHARS) return `must be at most ${TEMPLATE_MAX_CHARS} characters`;
  const slots = template.split(TEXT_SLOT).length - 1;
  if (slots !== 1) return `must contain ${TEXT_SLOT} exactly once`;
  const titles = template.split(TITLE_SLOT).length - 1;
  if (kind === "query" && titles > 0) return `must not contain ${TITLE_SLOT}: a query has no heading`;
  if (titles > 1) return `must contain ${TITLE_SLOT} at most once`;
  return null;
}

/**
 * The text a template makes: template with {text} replaced by parts.text and {title} by parts.title (nothing when there
 * is none). The template is split at its placeholders and the pieces joined, so no replace runs over text that came from
 * a document or a query: {title}, {text} or $& inside a chunk stay as they are. Pure.
 */
export function fillTemplate(template: string, parts: { title?: string; text: string }): string {
  return template
    .split(/(\{text\}|\{title\})/u)
    .map((piece) => (piece === TEXT_SLOT ? parts.text : piece === TITLE_SLOT ? (parts.title ?? "") : piece))
    .join("");
}

/**
 * One request's outcome: the vectors, one per text in the text's order, each L2-normalized, all of length dims; or
 * why not. refused: the endpoint answered 400, 413 or 422, so it will not take this input (too long, say), as against
 * being down, slow, or wrong about its address or its answer. A failure never throws.
 */
type EmbedResult =
  | { ok: true; vectors: Float32Array[]; dims: number }
  | { ok: false; reason: string; refused: boolean };

/** Why an exchange did not give vectors, before it is worded. */
type Failure =
  | { kind: "unreachable"; code: string }
  | { kind: "timeout" }
  | { kind: "stopped" }
  | { kind: "status"; status: number }
  | { kind: "large" }
  | { kind: "malformed" };

/**
 * One request for texts.length vectors: POST { model, input: texts } to target.url, no key, and read the answer's
 * { data: [{ index, embedding }] } within deadlineMs and the optional stop signal. An answer is refused (malformed)
 * when its count differs from the request's, an index repeats or is missing, its vectors differ in length or hold
 * more than EMBED_MAX_DIMS numbers, a number is not finite, or a vector is all zeros. Texts are at most EMBED_MAX_INPUTS.
 * The deadline is raced with the request, so a fetch that ignores its signal still ends. Never rejects for an endpoint's
 * failure; throws only for a caller's mistake (no texts, too many).
 */
export async function embedTexts(
  host: Pick<Host, "fetch">,
  target: { url: string; model: string },
  texts: readonly string[],
  deadlineMs: number,
  stop?: AbortSignal,
): Promise<EmbedResult> {
  if (texts.length === 0 || texts.length > EMBED_MAX_INPUTS) {
    throw new RangeError(`an embeddings request carries 1 to ${EMBED_MAX_INPUTS} texts, not ${texts.length}`);
  }
  const outcome = await exchange(host, target, texts, deadlineMs, stop);
  if (!("kind" in outcome)) return outcome;
  return { ok: false, reason: describeFailure(outcome, deadlineMs), refused: refusal(outcome) };
}

/** Whether the endpoint refused the input itself: HTTP 400, 413 or 422. */
function refusal(outcome: Failure): boolean {
  return outcome.kind === "status" && (outcome.status === 400 || outcome.status === 413 || outcome.status === 422);
}

/**
 * Run the request with a deadline and a stop signal. Race the abort because a fetch implementation may ignore its
 * signal. Clear the timer, detach the stop listener, and abort the request before returning, so a non-200 response
 * releases its body.
 */
async function exchange(
  host: Pick<Host, "fetch">,
  target: { url: string; model: string },
  texts: readonly string[],
  deadlineMs: number,
  stop: AbortSignal | undefined,
): Promise<{ ok: true; vectors: Float32Array[]; dims: number } | Failure> {
  if (stop?.aborted) return { kind: "stopped" };
  const controller = new AbortController();
  let cause: "timeout" | "stopped" | null = null;
  const abort = (why: "timeout" | "stopped"): void => {
    cause ??= why;
    controller.abort();
  };
  const timer = setTimeout(() => abort("timeout"), deadlineMs);
  const onStop = (): void => abort("stopped");
  stop?.addEventListener("abort", onStop, { once: true });
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  try {
    return await Promise.race([send(host, target, texts, controller.signal), aborted]);
  } catch (error) {
    if (cause !== null) return { kind: cause };
    return { kind: "unreachable", code: errorCode(error) };
  } finally {
    clearTimeout(timer);
    stop?.removeEventListener("abort", onStop);
    controller.abort();
  }
}

async function send(
  host: Pick<Host, "fetch">,
  target: { url: string; model: string },
  texts: readonly string[],
  signal: AbortSignal,
): Promise<{ ok: true; vectors: Float32Array[]; dims: number } | Failure> {
  const response = await host.fetch(target.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: target.model, input: texts }),
    signal,
  });
  if (response.status !== 200) return { kind: "status", status: response.status };
  const body = await answerText(response.body, ANSWER_MAX_BYTES);
  if (body === null) return { kind: "large" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { kind: "malformed" };
  }
  return vectorsOf(parsed, texts.length) ?? { kind: "malformed" };
}

/**
 * The normalized vectors of an answer in request order, or null when it is not exactly one finite, nonzero vector per
 * text of one length of at most EMBED_MAX_DIMS, each named once by its index. Pure.
 */
function vectorsOf(answer: unknown, count: number): { ok: true; vectors: Float32Array[]; dims: number } | null {
  if (!isPlainObject(answer) || !Array.isArray(answer.data) || answer.data.length !== count) return null;
  const vectors: (Float32Array | undefined)[] = Array.from({ length: count }, () => undefined);
  let dims = 0;
  for (const item of answer.data as unknown[]) {
    if (!isPlainObject(item) || !Array.isArray(item.embedding)) return null;
    const { index, embedding } = item;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) return null;
    if (vectors[index] !== undefined) return null;
    if (embedding.length === 0 || embedding.length > EMBED_MAX_DIMS) return null;
    if (dims === 0) dims = embedding.length;
    if (embedding.length !== dims) return null;
    const vector = new Float32Array(dims);
    let norm = 0;
    for (let j = 0; j < dims; j++) {
      const value: unknown = embedding[j];
      if (typeof value !== "number" || !Number.isFinite(value)) return null;
      vector[j] = value;
      norm += value * value;
    }
    norm = Math.sqrt(norm);
    if (!(norm > 0) || !Number.isFinite(norm)) return null;
    for (let j = 0; j < dims; j++) vector[j] = (vector[j] ?? 0) / norm;
    vectors[index] = vector;
  }
  const found = vectors.filter((vector): vector is Float32Array => vector !== undefined);
  return found.length === count ? { ok: true, vectors: found, dims } : null;
}

/**
 * Describe a failure using only status and error codes. Raw errors may contain URLs or headers. The 401, 403 and 404
 * guidance stays distinct because the key, the address and the model are different fixes.
 */
function describeFailure(outcome: Failure, deadlineMs: number): string {
  switch (outcome.kind) {
    case "unreachable":
      return `the embedding endpoint is unreachable (${outcome.code})`;
    case "timeout":
      return `the embedding endpoint did not answer within ${deadlineMs} ms`;
    case "stopped":
      return "stopped";
    case "large":
      return `the embedding endpoint's answer was longer than ${ANSWER_MAX_BYTES} bytes`;
    case "malformed":
      return "the embedding endpoint's answer was not one usable vector for each text";
    case "status":
      if (outcome.status === 401 || outcome.status === 403) {
        return `the embedding endpoint wants a key (HTTP ${outcome.status}), which the semantic stage does not send`;
      }
      if (outcome.status === 404) return "the embedding endpoint has no such model or path (HTTP 404)";
      if (outcome.status >= 300 && outcome.status < 400) {
        return `the embedding endpoint answered a redirect (HTTP ${outcome.status}), which is not followed; set ${EMBED_ENV.url} to the final address`;
      }
      return `the embedding endpoint answered HTTP ${outcome.status}`;
  }
}

/**
 * What a search carries into the store: the query vector, the model that made it and the passage template the stored
 * vectors must have been made with (the one in force, which the scan compares with vectors.db's), or why there is none.
 */
export type QuerySemantic = { model: string; passage: string; vector: Float32Array } | { skipped: string };

/**
 * Embed the search's texts (its queries, and its question when it has one: blank, repeated, malformed and over-long
 * ones left out, each through the query template) in one request and return the normalized mean of their vectors, as one
 * list's query, with the model and the passage template in force. The limit on a text's length is checked on the text
 * itself, before the template. undefined when
 * the stage is not configured or the call switched it off (query.semantic false): the search then has no semantic
 * field and is exactly the lexical one. A configured stage that cannot answer is { skipped: reason }, which the
 * search reports. The request has Host.embedTimeouts.queryMs or EMBED_QUERY_TIMEOUT_MS. Never rejects.
 */
export async function prepareSemantic(
  host: Pick<Host, "env" | "fetch" | "embedTimeouts">,
  query: { queries: readonly string[]; question?: string; semantic?: boolean },
): Promise<QuerySemantic | undefined> {
  if (query.semantic === false) return undefined;
  const settings = embedSettings(host.env);
  if (settings.state === "not-configured") return undefined;
  if (settings.state === "refused") return { skipped: settings.reason };
  const texts = [
    ...new Set(
      [...query.queries, query.question]
        .filter((text): text is string => typeof text === "string" && text.trim() !== "")
        .filter((text) => text.isWellFormed() && Buffer.byteLength(text) <= TEXT_MAX_BYTES)
        .map((text) => text.trim()),
    ),
  ];
  if (texts.length === 0) return { skipped: "there is no query text to embed" };
  const sent = texts.map((text) => fillTemplate(settings.queryTemplate, { text }));
  const answer = await embedTexts(host, settings, sent, host.embedTimeouts?.queryMs ?? EMBED_QUERY_TIMEOUT_MS);
  if (!answer.ok) return { skipped: answer.reason };
  const mean = new Float32Array(answer.dims);
  for (const vector of answer.vectors)
    for (let j = 0; j < answer.dims; j++) mean[j] = (mean[j] ?? 0) + (vector[j] ?? 0);
  const norm = Math.sqrt(mean.reduce((sum, value) => sum + value * value, 0));
  if (!(norm > 0)) return { skipped: "the vectors of the query texts cancel out" };
  for (let j = 0; j < answer.dims; j++) mean[j] = (mean[j] ?? 0) / norm;
  return { model: settings.model, passage: settings.passageTemplate, vector: mean };
}

/**
 * doctor's probe of the stage: one short text embedded under the query deadline. not-configured and refused as
 * embedSettings says; ok with the time, the display address, the model and the vector's length; failed with the
 * reason, address and model. Never rejects.
 */
export type EmbedProbe =
  | { state: "not-configured" }
  | { state: "refused"; reason: string }
  | { state: "ok"; ms: number; url: string; model: string; dims: number }
  | { state: "failed"; reason: string; url: string; model: string };

export async function probeEmbed(host: Pick<Host, "env" | "fetch" | "now" | "embedTimeouts">): Promise<EmbedProbe> {
  const settings = embedSettings(host.env);
  if (settings.state !== "on") return settings;
  const shown = { url: displayUrl(settings.url), model: settings.model };
  const started = host.now();
  const answer = await embedTexts(
    host,
    settings,
    ["agent-whisker"],
    host.embedTimeouts?.queryMs ?? EMBED_QUERY_TIMEOUT_MS,
  );
  if (!answer.ok) return { state: "failed", reason: answer.reason, ...shown };
  return { state: "ok", ms: host.now() - started, dims: answer.dims, ...shown };
}
