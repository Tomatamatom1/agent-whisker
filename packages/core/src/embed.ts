// Everything that talks to the embedding endpoint; nothing here touches the store. Requests send only text an eligible
// tier allows, never a key: a local server needs none, and a keyed cloud endpoint is outside this stage. Reasons name
// an address only through displayUrl and never repeat a response body.
import { CHUNK_MAX_BYTES } from "./chunk.ts";
import { displayUrl, type Failure, isLoopback, OFF_WORDS, ON_WORDS, postJson, withDeadline } from "./endpoint.ts";
import type { Host } from "./host.ts";
import { phrasesOnly, quotedPhrase } from "./tokenize.ts";
import { isPlainObject } from "./validation.ts";
import { KERNEL_MAX_DIMS } from "./vector-kernel.ts";

export const EMBED_ENV = {
  /** Full request URL of an OpenAI-compatible embeddings endpoint, e.g. http://127.0.0.1:11434/v1/embeddings. */
  url: "AGENT_WHISKER_EMBED_URL",
  /** Also names the vectors, so another name embeds the library again. */
  model: "AGENT_WHISKER_EMBED_MODEL",
  /** Personal documents are embedded too, only when the URL is a loopback address. */
  local: "AGENT_WHISKER_EMBED_LOCAL",
  queryTemplate: "AGENT_WHISKER_EMBED_QUERY_TEMPLATE",
  /** The vectors remember it: another template embeds the library again. */
  passageTemplate: "AGENT_WHISKER_EMBED_PASSAGE_TEMPLATE",
} as const;

export const DEFAULT_QUERY_TEMPLATE = "{text}";

export const DEFAULT_PASSAGE_TEMPLATE = "{title}\n{text}";

const TEMPLATE_MAX_CHARS = 512;

const TEXT_SLOT = "{text}";
const TITLE_SLOT = "{title}";

/** A local server may still be loading the model. */
const EMBED_QUERY_TIMEOUT_MS = 4_000;

export const EMBED_BATCH_TIMEOUT_MS = 120_000;

export const EMBED_MAX_INPUTS = 64;

/**
 * The largest valid answer is EMBED_MAX_INPUTS vectors of KERNEL_MAX_DIMS numbers, and a number printed in full is at
 * most 24 bytes (-1.2345678901234567e-07,), so 6.3 MB; 8 MiB leaves room for the envelope and a server that echoes the
 * input.
 */
const ANSWER_MAX_BYTES = 8 * 1024 * 1024;

/** The question's limit in rerank.ts. */
const TEXT_MAX_BYTES = 4096;

const MODEL_MAX_CHARS = 256;

type Env = Host["env"];

/**
 * maxTier is the highest tier whose text may be sent: sensitive text never is. A template set alone, without URL and
 * model, is refused rather than not-configured.
 */
export type EmbedSettings =
  | { state: "not-configured" }
  | { state: "refused"; reason: string }
  | {
      state: "on";
      url: string;
      model: string;
      maxTier: "open" | "personal";
      queryTemplate: string;
      passageTemplate: string;
    };

export type EmbedOn = Extract<EmbedSettings, { state: "on" }>;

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

function hasControlCharacter(text: string): boolean {
  return [...text].some((c) => (c.codePointAt(0) ?? 0) < 32 || c === "\u007f");
}

/**
 * Worded to follow the variable's name. Every character but the two slots, braces included, is literal. Control
 * characters are refused only in embedSettings, not here: the default passage template holds a newline.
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
 * Split and joined rather than replaced, so no replace runs over text from a document or a query: {title}, {text} or
 * $& inside a chunk stay as they are.
 */
export function fillTemplate(template: string, parts: { title?: string; text: string }): string {
  return template
    .split(/(\{text\}|\{title\})/u)
    .map((piece) => (piece === TEXT_SLOT ? parts.text : piece === TITLE_SLOT ? (parts.title ?? "") : piece))
    .join("");
}

/**
 * Vectors are L2-normalized, in the texts' order. status is absent when the endpoint gave no usable answer
 * (unreachable, too slow, stopped, too large, malformed).
 */
type EmbedResult = { ok: true; vectors: Float32Array[]; dims: number } | { ok: false; reason: string; status?: number };

/** Never rejects for an endpoint's failure; throws only for a caller's mistake (no texts, too many). */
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
  const outcome = await withDeadline((signal) => embeddings(host, target, texts, signal), stop, deadlineMs);
  if (outcome.ok) return outcome;
  const reason = describeFailure(outcome, deadlineMs);
  return outcome.kind === "status" ? { ok: false, reason, status: outcome.status } : { ok: false, reason };
}

async function embeddings(
  host: Pick<Host, "fetch">,
  target: { url: string; model: string },
  texts: readonly string[],
  signal: AbortSignal,
): Promise<{ ok: true; vectors: Float32Array[]; dims: number } | Failure> {
  const reply = await postJson(
    host.fetch,
    { url: target.url, headers: { "Content-Type": "application/json" }, maxBytes: ANSWER_MAX_BYTES },
    { model: target.model, input: texts },
    signal,
  );
  if (!reply.ok) return reply;
  return vectorsOf(reply.value, texts.length) ?? { ok: false, kind: "malformed" };
}

function vectorsOf(answer: unknown, count: number): { ok: true; vectors: Float32Array[]; dims: number } | null {
  if (!isPlainObject(answer) || !Array.isArray(answer.data) || answer.data.length !== count) return null;
  const vectors: (Float32Array | undefined)[] = Array.from({ length: count }, () => undefined);
  let dims = 0;
  for (const item of answer.data as unknown[]) {
    if (!isPlainObject(item) || !Array.isArray(item.embedding)) return null;
    const { index, embedding } = item;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count) return null;
    if (vectors[index] !== undefined) return null;
    if (embedding.length === 0 || embedding.length > KERNEL_MAX_DIMS) return null;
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
 * Only status and error codes: raw errors may contain URLs or headers. 401/403 and 404 stay distinct because the key,
 * the address and the model are different fixes.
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

/** passage is the template in force, which the scan compares with vectors.db's. */
export type QuerySemantic = { model: string; passage: string; vector: Float32Array } | { skipped: string };

/**
 * The normalized mean of the vectors of the search's queries and question, in one request. undefined when the stage is
 * not configured or switched off: the search is then exactly the lexical one. Never rejects.
 */
export async function prepareSemantic(
  host: Pick<Host, "env" | "fetch" | "embedTimeouts">,
  query: { queries: readonly string[]; question?: string; semantic?: boolean },
): Promise<QuerySemantic | undefined> {
  if (query.semantic === false || phrasesOnly(query.queries)) return undefined;
  const settings = embedSettings(host.env);
  if (settings.state === "not-configured") return undefined;
  if (settings.state === "refused") return { skipped: settings.reason };
  const texts = [
    ...new Set(
      [...query.queries, query.question]
        .filter((text): text is string => typeof text === "string" && text.trim() !== "")
        .filter(
          (text) =>
            text.isWellFormed() && Buffer.byteLength(text) <= TEXT_MAX_BYTES && quotedPhrase(text) === undefined,
        )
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
 * doctor's probe: a short text, then one as long as a chunk may be. chunkRefused means the endpoint will embed long
 * chunks only from their first part. The long text's other failures (too slow for the query deadline, say) are not
 * reported: the short text showed the endpoint works, and a sync waits longer.
 */
export type EmbedProbe =
  | { state: "ok"; ms: number; url: string; model: string; dims: number; chunkRefused?: string }
  | { state: "failed"; reason: string; url: string; model: string };

/** Chinese, the script that takes the most tokens for its bytes. */
const CHUNK_SIZED_TEXT = (() => {
  const sentence = "检索服务把每篇文档切成块，再把每块文字送去生成向量，以便按意思找到相近的段落。";
  const chars = [...sentence.repeat(Math.ceil(CHUNK_MAX_BYTES / Buffer.byteLength(sentence)))];
  // Every character of the sentence takes three bytes in UTF-8.
  return chars.slice(0, Math.floor(CHUNK_MAX_BYTES / 3)).join("");
})();

export async function probeEmbed(
  host: Pick<Host, "fetch" | "now" | "embedTimeouts">,
  settings: EmbedOn,
): Promise<EmbedProbe> {
  const shown = { url: displayUrl(settings.url), model: settings.model };
  const deadlineMs = host.embedTimeouts?.queryMs ?? EMBED_QUERY_TIMEOUT_MS;
  const started = host.now();
  const answer = await embedTexts(host, settings, ["agent-whisker"], deadlineMs);
  if (!answer.ok) return { state: "failed", reason: answer.reason, ...shown };
  const ms = host.now() - started;
  const long = fillTemplate(settings.passageTemplate, { title: "agent-whisker", text: CHUNK_SIZED_TEXT });
  const chunk = await embedTexts(host, settings, [long], deadlineMs);
  const refused = !chunk.ok && chunk.status !== undefined ? { chunkRefused: chunk.reason } : {};
  return { state: "ok", ms, dims: answer.dims, ...shown, ...refused };
}
