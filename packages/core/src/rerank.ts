// Reranks library search candidates for MCP and CLI. Synchronous search captures
// results while the store is open; asynchronous reranking uses only those results.
// Missing configuration, reranker failure, and timeouts fall back to original order.
// The leading passages are widened after the final order is known, so widening never changes ranking.
//
// Two request formats, chosen by the URL: a judge gateway scores the pool in one batch (or, with #parallel, one
// request per passage) with optional choice finals; a rerank server (a path ending in /rerank) gets one request for
// the pool. An optional second stage (AGENT_WHISKER_RERANK_CHOICE_{URL,MODEL}) runs the choice final on another
// gateway. Requests use Host.fetch and send only open-tier document passages (personal ones too when
// AGENT_WHISKER_RERANK_LOCAL is on and every address is loopback) and the question, never sessions. The key for the
// request header is the environment's, or when the environment sets none Host.rerankKey's, kept for the URL's address;
// a second stage at another address gets only Host.rerankKey's for its own. Never include a key in results, errors,
// or logs.

import { invalidArgument } from "./errors.ts";
import { densestWord } from "./excerpt.ts";
import { clipBytes } from "./extract.ts";
import type { Host, HostFetch } from "./host.ts";
import type { PageSpan } from "./pages.ts";
import {
  checkSearchLimit,
  type HitContext,
  limitSearchResult,
  SEARCH_CANDIDATES,
  type SearchHit,
  type SearchQuery,
  type SearchResult,
  widenHits,
} from "./search.ts";
import { isPlainObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Maximum number of passing passages compared in the choice question. */
const RERANK_FINALISTS = 8;

/** Maximum passages per choice slice when a local gateway rejects multi-question noul batches. */
const RERANK_CHOICE_SLICE = 10;

/** Per-request deadline. A timeout aborts the request and counts as a failure. */
const RERANK_CALL_TIMEOUT_MS = 5_000;

/** Shared gateway deadline. A timeout during the optional finals keeps the batch scores. */
const RERANK_TOTAL_TIMEOUT_MS = 6_000;

/**
 * Per-request and shared deadlines with a second stage configured: a local first stage (about a second for 20
 * passages, four at a time) and a single-threaded local choice model (about two seconds for eight) must fit.
 */
const RERANK_CASCADE_CALL_TIMEOUT_MS = 6_000;
const RERANK_CASCADE_TOTAL_TIMEOUT_MS = 12_000;

/** Most single-passage requests in flight at once with #parallel; a local llama-server runs four slots (-np 4). */
const RERANK_PARALLEL = 4;

/**
 * Default threshold of the judge gateway, whose scores run from 0 to 1: passage candidates scored below it are
 * discarded. AGENT_WHISKER_RERANK_THRESHOLD replaces it (thresholdOf).
 */
const RERANK_THRESHOLD = 0.5;

/**
 * Open candidates either format scores: the first this many in lexical order. Later ones are not sent and keep their
 * lexical slots after the reranked ones. Chosen from a local trial: one listwise pass over 20 passages took about a
 * second, over 50 about four.
 */
const RERANK_POOL = 20;

/** Deadline of the one rerank-server request, from sending to the parsed answer. A timeout falls back. */
const RERANK_POOL_TIMEOUT_MS = 10_000;

/**
 * Maximum number of full passages after reranking; later matches contain only locations. A widened search widens the
 * same number of leading passages in either mode, so with reranking every passage that carries text is widened.
 */
export const RERANK_FULL_HITS = 3;

/** Maximum number of weak locations in more when no score reaches the threshold. */
const RERANK_UNSURE_HITS = 3;

/** Fall back when more than one fifth of the batch's passage scores are missing or invalid. */
const RERANK_FAILED_FRACTION = 5;

/**
 * Bytes of one answer's body read at most; a longer body is read no further and the call fails. The largest valid
 * answer is a rerank server's for RERANK_POOL documents that echoes each one (some servers do unless asked not to):
 * a document is a 2,000-byte chunk, six 200-byte headings and a title, about 3.5 KB, and JSON escaping at most triples
 * text, so about 210 KB. 1 MiB leaves room five times over; a gateway returns only scores or choice probabilities.
 */
const ANSWER_MAX_BYTES = 1_048_576;

/** UTF-8 question limit. The original question is sent once per request. */
const QUESTION_MAX_BYTES = 4096;

/**
 * Environment keys for reranking. The URL and model must be configured explicitly. Exported for the CLI, which carries
 * these settings in the launcher, keeps the key and reports them, and must spell the names as core reads them.
 */
export const RERANK_ENV = {
  /** off, 0, false or no (OFF_WORDS) disable scoring but keep deduplication and source references. */
  enabled: "AGENT_WHISKER_RERANK",
  /** Request URL; a last path segment of rerank selects the rerank-server format (formatOf). */
  url: "AGENT_WHISKER_RERANK_URL",
  /** Scoring model. */
  model: "AGENT_WHISKER_RERANK_MODEL",
  /** API key, sent as a bearer token when not empty, for either format; when unset, Host.rerankKey gives it. */
  key: "AGENT_WHISKER_RERANK_KEY",
  /** Optional score threshold, a finite number; unset or blank: RERANK_THRESHOLD for a gateway, none for a rerank server. */
  threshold: "AGENT_WHISKER_RERANK_THRESHOLD",
  /** Optional second stage: the judge gateway that runs the choice final, set together with choiceModel (cascadeOf). */
  choiceUrl: "AGENT_WHISKER_RERANK_CHOICE_URL",
  /** The second stage's model. */
  choiceModel: "AGENT_WHISKER_RERANK_CHOICE_MODEL",
  /** on, 1, true or yes lets personal passages be scored when every rerank address is loopback (localOf). */
  local: "AGENT_WHISKER_RERANK_LOCAL",
} as const;

/** Fixed model prompt. The noul response is a number from 0 to 1. */
export const JUDGE_QUESTION = "The passage contains the information needed to answer the query";

/** Environment variable map from Host.env. */
type Env = Readonly<Record<string, string | undefined>>;

/** Request format: a judge gateway or a rerank server. Both receive a bounded pool. */
type Format = "gateway" | "rerank";

/**
 * Reranker request configuration. The key stays inside this module. choice and parallel come from the URL's fragment
 * (#choice: choice slices; #parallel: one single-question noul request per passage), which is never sent.
 */
type Gateway = { url: string; model: string; key: string; format: Format; choice: boolean; parallel: boolean };

/** The configured URL and model, or null when either is missing or blank. The key is read later (keyOf). */
function gatewayOf(env: Env): Omit<Gateway, "key"> | null {
  const url = env[RERANK_ENV.url];
  const model = env[RERANK_ENV.model];
  if (!url?.trim() || !model?.trim()) return null;
  const fragment = url.indexOf("#");
  const endpoint = fragment < 0 ? url : url.slice(0, fragment);
  const mode = fragment < 0 ? "" : url.slice(fragment).toLowerCase();
  return {
    url: endpoint,
    model,
    format: formatOf(endpoint),
    choice: mode === "#choice",
    parallel: mode === "#parallel",
  };
}

/** The words of AGENT_WHISKER_RERANK_LOCAL that switch it on, compared trimmed and in lower case. */
const ON_WORDS: ReadonlySet<string> = new Set(["on", "1", "true", "yes"]);

/** What the rerank configuration adds to the first stage: the second stage, if any, and the loopback tier switch. */
type Cascade = { choice: Omit<Gateway, "key"> | null; local: boolean };

/**
 * The second stage and the AGENT_WHISKER_RERANK_LOCAL switch, or the reason to send nothing: a choice URL or model
 * without the other (blank counts as unset), a choice URL of the rerank-server format, a switch value that is neither
 * an on word nor an off word (OFF_WORDS, or blank), or the switch on while any configured address (stage 1, and stage
 * 2 when set) is not loopback or not a URL. Reads env only. Pure.
 */
function cascadeOf(env: Env, stage1: Omit<Gateway, "key">): Cascade | { problem: string } {
  const url = env[RERANK_ENV.choiceUrl]?.trim() ?? "";
  const model = env[RERANK_ENV.choiceModel]?.trim() ?? "";
  if ((url === "") !== (model === "")) {
    return { problem: `${RERANK_ENV.choiceUrl} and ${RERANK_ENV.choiceModel} must be set together` };
  }
  let choice: Omit<Gateway, "key"> | null = null;
  if (url !== "") {
    const fragment = url.indexOf("#");
    const endpoint = fragment < 0 ? url : url.slice(0, fragment);
    if (formatOf(endpoint) === "rerank") {
      return {
        problem: `${RERANK_ENV.choiceUrl} must be a judge gateway, not a rerank server (a path ending in /rerank)`,
      };
    }
    choice = { url: endpoint, model, format: "gateway", choice: false, parallel: false };
  }
  const word = (env[RERANK_ENV.local] ?? "").trim().toLowerCase();
  const local = ON_WORDS.has(word);
  if (!local && word !== "" && !OFF_WORDS.has(word)) {
    return {
      problem: `${RERANK_ENV.local} is neither on (1, true, yes, on) nor off (0, false, no, off, or blank)`,
    };
  }
  if (local) {
    for (const address of [stage1.url, ...(choice === null ? [] : [choice.url])]) {
      if (!isLoopback(address)) {
        return {
          problem: `${RERANK_ENV.local} lets personal passages go only to loopback addresses, and ${displayUrl(address)} is not one`,
        };
      }
    }
  }
  return { choice, local };
}

/** Whether url parses and its host is localhost, in 127.0.0.0/8 or [::1]. Pure. */
function isLoopback(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const { hostname } = new URL(url);
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/u.test(hostname);
}

/**
 * The key for the second stage at choiceUrl: keyOf's when it has stage1Url's origin; otherwise only the key kept for
 * its own address (Host.rerankKey), never the environment's, which is the first stage's. null when rerankKey throws.
 */
function choiceKeyOf(host: Pick<Host, "env" | "rerankKey">, stage1Url: string, choiceUrl: string): string | null {
  if (URL.canParse(stage1Url) && URL.canParse(choiceUrl) && new URL(stage1Url).origin === new URL(choiceUrl).origin) {
    return keyOf(host, choiceUrl);
  }
  try {
    return host.rerankKey?.(choiceUrl) ?? "";
  } catch {
    return null;
  }
}

/** Per-request and shared deadlines: Host overrides, else the defaults, longer with a second stage. */
function deadlinesOf(timeouts: Host["rerankTimeouts"], cascade: boolean): { callMs: number; totalMs: number } {
  return {
    callMs: timeouts?.callMs ?? (cascade ? RERANK_CASCADE_CALL_TIMEOUT_MS : RERANK_CALL_TIMEOUT_MS),
    totalMs: timeouts?.totalMs ?? (cascade ? RERANK_CASCADE_TOTAL_TIMEOUT_MS : RERANK_TOTAL_TIMEOUT_MS),
  };
}

/** Fallback reason, and doctor's, when Host.rerankKey throws. */
const KEY_UNREADABLE = "the gateway key could not be read from the key store";

/**
 * The key to send to url: the environment's when AGENT_WHISKER_RERANK_KEY is set (an empty value included, which sends
 * none), otherwise host.rerankKey(url)'s, the key kept for url's address ("" for null or without rerankKey); null when
 * rerankKey throws. What it throws is not looked at, so nothing of it reaches a result.
 */
function keyOf(host: Pick<Host, "env" | "rerankKey">, url: string): string | null {
  const set = host.env[RERANK_ENV.key];
  if (set !== undefined) return set;
  try {
    return host.rerankKey?.(url) ?? "";
  } catch {
    return null;
  }
}

/**
 * "rerank" when the URL's last path segment, trailing slashes ignored, is exactly rerank; otherwise "gateway",
 * including an unparseable URL, whose request then fails as before. No setting is needed, and a wrong choice is never
 * silent: a server sent the other format's body answers a 4xx or an unreadable body, which falls back with its reason.
 */
function formatOf(url: string): Format {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return "gateway";
  }
  return path.replace(/\/+$/u, "").split("/").at(-1) === "rerank" ? "rerank" : "gateway";
}

/** Fallback reason for an AGENT_WHISKER_RERANK_THRESHOLD that is not a finite number. */
const BAD_THRESHOLD = `the threshold in ${RERANK_ENV.threshold} is not a number`;

/**
 * The score threshold: AGENT_WHISKER_RERANK_THRESHOLD as a number when it is set and not blank, otherwise
 * RERANK_THRESHOLD for a gateway and null (none) for a rerank server, whose score scale core cannot know: it differs
 * between servers of one model. undefined when the variable holds anything but a finite number (Number's syntax,
 * surrounding space ignored); the caller then falls back with BAD_THRESHOLD and sends nothing.
 */
function thresholdOf(env: Env, format: Format): number | null | undefined {
  const raw = env[RERANK_ENV.threshold]?.trim();
  if (!raw) return format === "gateway" ? RERANK_THRESHOLD : null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** The values of AGENT_WHISKER_RERANK that switch reranking off, compared trimmed and in lower case. */
const OFF_WORDS: ReadonlySet<string> = new Set(["off", "0", "false", "no"]);

/**
 * Reranking is enabled unless the environment value, surrounding space trimmed and in lower case, is one of OFF_WORDS.
 * Unset, blank, on and every other value leave it on: only a word that clearly means off stops the requests, and
 * doctor's rerank row names any other value than on.
 */
function switchedOn(env: Env): boolean {
  return !OFF_WORDS.has((env[RERANK_ENV.enabled] ?? "").trim().toLowerCase());
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Shared library search arguments: core search options, a question, and a per-call reranking switch. */
export type LibrarySearchQuery = SearchQuery & {
  /**
   * UTF-8 byte cap per returned passage: a non-negative integer with no maximum, since it only bounds what one call
   * returns. A passage longer than the cap is cut around the query words that made the hit (excerptWithin), and its
   * text is empty when the cap cannot hold the first of them. Omission leaves the default excerpt size.
   */
  maxExcerptBytes?: number;
  /**
   * The user's original question in any language; fall back to queries[0] if absent or blank.
   * Use it only for scoring, not FTS: adding another language to keyword retrieval can lower relevance.
   * Require well-formed Unicode within QUESTION_MAX_BYTES UTF-8 bytes.
   */
  question?: string;
  /** false disables reranking for this call. true or omission defers to AGENT_WHISKER_RERANK. */
  rerank?: boolean;
  /**
   * true widens the first RERANK_FULL_HITS passages returned with text to their page or neighbouring chunks (see
   * widenHits in search.ts and LibraryHit.context), and marks later hits and locations whose matched range lies
   * wholly inside such a widened text. Ignored in document mode. With maxExcerptBytes, a widened text longer than
   * the cap is not used and that hit (with any hit merged into it) stays unwidened: cutting the wider text could cut
   * away the match itself. Default false.
   */
  widen?: boolean;
};

/**
 * Search snapshot to pass unchanged from startLibrarySearch to finishLibrarySearch. Callers read only found.hits, which
 * names every document the finished result can hold (for store.documentSources while the store is still open).
 */
export type PendingLibrarySearch = {
  /**
   * Core results: up to 50 candidates when reranking, or already capped at limit otherwise.
   * Document grouping covers all fused candidates.
   */
  readonly found: SearchResult;
  /** Fallback from the same snapshot at the requested limit. Unreadable passages still occupy slots. */
  readonly fallback: SearchResult;
  /** Requested result limit after defaults. */
  readonly limit: number;
  /** Question passed to the scoring model. */
  readonly query: string;
  /** The search's queries, whose words a document-mode excerpt opens at. */
  readonly queries: readonly string[];
  /** Whether both the environment and this call allow scoring. */
  readonly wanted: boolean;
  readonly maxExcerptBytes?: number;
  /** Return results by document without threshold filtering. */
  readonly group?: "document";
  /** Whether to widen the leading passages: requested and in passage mode. */
  readonly widen: boolean;
};

/** A core hit, with relevance when reranking ran. */
export type LibraryHit = SearchHit & {
  /** Only displayed text is shortened; original byte offsets are preserved. */
  textTruncated?: true;
  /**
   * The reranker's uncalibrated score, rounded to two decimals, for ranking and filtering: from 0 to 1 from a judge
   * gateway, any finite number from a rerank server. null means no score (ineligible tier, outside the pool, or
   * missing score). Omitted when reranking did not run.
   */
  relevance?: number | null;
  /**
   * Present in a widened search on a leading passage that was widened, and on any hit whose matched range lies
   * wholly inside an earlier hit's widened text. text, start and end keep the matched chunk so metrics on them are
   * unchanged; the context gives the wider text and its range, or points (`in`) to the hit whose text holds it.
   */
  context?: HitContext;
};

/**
 * Passage location without its text. Pass docId, version, start, and end to
 * readSection, or use pages for a page read.
 */
export type HitLocation = {
  docId: string;
  version: string;
  scope: string;
  title: string;
  source: string;
  /** Chunk ordinal and outline section, as in SearchHit. */
  ordinal: number;
  section: number;
  headings: string[];
  start: number;
  end: number;
  score: number;
  matchedQueries: number[];
  /** PDF-only physical page location, as in SearchHit.pages. */
  pages?: PageSpan;
  /** Model score, as in LibraryHit.relevance. */
  relevance: number | null;
  /** In a widened search: index in hits of the hit whose widened text holds this location's whole matched range. */
  context?: { in: number };
};

/**
 * Reranking outcome. On success, report candidates sent (at most RERANK_POOL), any failed passage scores, the
 * scored candidates the result does not return by why (underThreshold: rated under the threshold, passage mode only,
 * where the threshold drops candidates, and 0 when there is none; overLimit: the rest, which the limit left out; 0
 * included), elapsed milliseconds from the first request, and input tokens for successful calls. Unscored candidates
 * left out (not open, not sent, or failed) are not counted, so candidates - failed - underThreshold - overLimit scored
 * candidates are in the result. On fallback, reason explains why scoring was skipped or could not finish.
 */
type RerankReport =
  | {
      applied: true;
      candidates: number;
      failed?: number;
      underThreshold?: number;
      overLimit: number;
      ms: number;
      inputTokens: number;
    }
  | { applied: false; reason: string };

/**
 * Passage mode with reranking returns full text for leading hits and locations
 * for the rest in more, up to limit in total. When no score meets the threshold,
 * return no hits, keep only the best few locations in more, and mark confident: false. Fallback returns the original
 * leading hits with full text, no more, and no relevance.
 *
 * Document mode returns locations, counts, and excerpts with no threshold
 * filter or passage lists, and marks confident: false when no document's score,
 * a pinned exact-title one's included, meets the threshold. Relevance is null on fallback.
 * stale and dropped follow SearchResult.
 */
export type LibrarySearchResult =
  | {
      hits: LibraryHit[];
      more?: HitLocation[];
      confident?: false;
      rerank: RerankReport;
      stale: boolean;
      dropped: number;
    }
  | {
      /** First location and short excerpt per document, with at most limit documents. */
      documents: LibraryDocument[];
      confident?: false;
      rerank: RerankReport;
      stale: boolean;
      dropped: number;
    };

/**
 * Document result with a readable location, candidate chunk count, same-version
 * copies, and an excerpt of at most 200 UTF-8 bytes. Document mode is never
 * widened, so it has no context.
 */
type LibraryDocument = Omit<HitLocation, "context"> & {
  /** An exact full-title match ranks before model scores. */
  titleMatch?: true;
  chunks: number;
  also: NonNullable<SearchHit["also"]>;
  excerpt: string;
};

/**
 * Reranking diagnostic for doctor. Display URLs omit credentials and query strings. format is present, as "rerank",
 * when a rerank server answered; a gateway's result has none.
 */
type RerankProbe =
  | { state: "off" }
  | { state: "not-configured" }
  | {
      state: "ok";
      ms: number;
      url: string;
      model: string;
      format?: "rerank";
      /** The second stage, probed after the first, when one is configured. */
      choice?: { ms: number; url: string; model: string };
    }
  | { state: "failed"; reason: string; url: string; model: string };

// ---------------------------------------------------------------------------
// Search and reranking
// ---------------------------------------------------------------------------

/**
 * Validate query and capture results using the open store's search method.
 * Read the reranking switch from env. Forward core options to store.search;
 * only document is accepted if group is set. Request the full candidate window
 * when reranking, or just limit otherwise. The leading slots agree across
 * both paths, though the larger window can find additional copies.
 *
 * Return PendingLibrarySearch for finishLibrarySearch; the caller may now close
 * the handle. This call may catch up the index but does not access the network.
 * Widening reads the blobs pinned for the hit objects store.search returned, so a
 * store wrapper must pass those objects through: copies come back unwidened.
 * Throw InvalidArgument for invalid input, including question, rerank, limit, or
 * group; propagate store.search errors such as Busy and Corrupt.
 */
export function startLibrarySearch(
  store: { search(query: SearchQuery): SearchResult },
  query: LibrarySearchQuery,
  env: Env,
): PendingLibrarySearch {
  if (typeof query !== "object" || query === null || Array.isArray(query))
    throw invalidArgument("search needs a query object");
  const { question, rerank, maxExcerptBytes, widen, ...rest } = query;
  const asked = checkQuestion(question);
  if (rerank !== undefined && typeof rerank !== "boolean") throw invalidArgument("rerank must be a boolean");
  if (widen !== undefined && typeof widen !== "boolean") throw invalidArgument("widen must be a boolean");
  if (maxExcerptBytes !== undefined && (!Number.isSafeInteger(maxExcerptBytes) || maxExcerptBytes < 0)) {
    throw invalidArgument("maxExcerptBytes must be a non-negative integer");
  }
  const limit = checkSearchLimit(rest.limit === undefined && rest.group === "document" ? 20 : rest.limit);
  const wanted = rerank !== false && switchedOn(env);
  const found = store.search(wanted ? { ...rest, limit: SEARCH_CANDIDATES } : rest);
  // store.search has already checked that queries contains at least one string.
  return {
    found,
    fallback: limitSearchResult(found, limit),
    limit,
    query: asked ?? rest.queries[0] ?? "",
    queries: rest.queries,
    wanted,
    ...(maxExcerptBytes === undefined ? {} : { maxExcerptBytes }),
    ...(rest.group === undefined ? {} : { group: rest.group }),
    widen: widen === true && rest.group === undefined,
  };
}

/**
 * Rerank a pending search asynchronously using Host env, fetch, and now. Optional
 * Host timeouts override the per-request and overall deadlines. No database access;
 * a widened search reads the pinned text blobs of its leading passages (widenHits).
 *
 * Skip requests when disabled, unconfigured, the cascade settings are refused (cascadeOf), the threshold is not a
 * number, or there are no eligible candidates (open-tier, and personal-tier too when AGENT_WHISKER_RERANK_LOCAL is on);
 * only then is the key read (keyOf, and choiceKeyOf for a second stage), and a key that cannot be read falls back too
 * (a second stage's is skipped instead). Both formats receive the first RERANK_POOL eligible candidates. A gateway
 * scores them in one noul batch (or one request each with #parallel) and, in passage mode, compares up to
 * RERANK_FINALISTS passing passages in one optional choice question, on the second stage when one is configured. A
 * failed final leaves the first stage's scores intact. A rerank server receives one request and falls back on any
 * failure; a second stage then may name its winner.
 *
 * Reorder scored candidates only within their former slots so unscored private notes, and open candidates not sent,
 * stay in place. Filter scores under the threshold (thresholdOf; none for a rerank server unless set) and apply the
 * requested cap. If no score passes, passage mode returns only the best scored locations in more and flags low confidence.
 * Otherwise passage results include full text for leading hits and locations for the rest.
 * Document results bypass threshold filtering. When the pending search asked to widen,
 * the first RERANK_FULL_HITS passages with text get a context (widenHits) once their
 * order is final, and later hits and locations inside a widened text point to it;
 * order and membership do not change.
 *
 * Return LibrarySearchResult. Reranker failures produce a fallback, not a rejection.
 * Timers and in-flight request waits are released before returning.
 */
export async function finishLibrarySearch(
  pending: PendingLibrarySearch,
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts" | "rerankKey">,
): Promise<LibrarySearchResult> {
  const { found, fallback, limit, maxExcerptBytes } = pending;
  const unranked = (reason: string): LibrarySearchResult => ({
    ...(pending.group === "document"
      ? { documents: fallback.hits.map((hit) => documentOf(hit, null, pending.queries, maxExcerptBytes)) }
      : widened(
          pending,
          fallback.hits,
          fallback.hits.map((hit) => clipHit(hit, maxExcerptBytes, pending.queries)),
        )),
    rerank: { applied: false, reason },
    stale: found.stale,
    dropped: fallback.dropped,
  });
  if (!pending.wanted) return unranked("switched off");
  const gateway = gatewayOf(host.env);
  if (gateway === null) return unranked("not configured");
  const cascade = cascadeOf(host.env, gateway);
  if ("problem" in cascade) return unranked(cascade.problem);
  const threshold = thresholdOf(host.env, gateway.format);
  if (threshold === undefined) return unranked(BAD_THRESHOLD);
  if (found.hits.length === 0) return unranked("no candidates");
  // Sensitive passages never leave; personal ones only to loopback addresses the owner opted in to (cascadeOf).
  const eligible: number[] = [];
  found.hits.forEach((hit, position) => {
    if (hit.tier === "open" || (cascade.local && hit.tier === "personal")) eligible.push(position);
  });
  if (eligible.length === 0) return unranked(cascade.local ? "no open or personal candidates" : "no open candidates");
  const key = keyOf(host, gateway.url);
  if (key === null) return unranked(KEY_UNREADABLE);
  // A second stage whose key cannot be read is skipped, as a failed one is: the first stage's scores stand.
  const choiceKey = cascade.choice === null ? null : choiceKeyOf(host, gateway.url, cascade.choice.url);
  const finalGateway = cascade.choice === null || choiceKey === null ? null : { ...cascade.choice, key: choiceKey };
  const deadlines = deadlinesOf(host.rerankTimeouts, cascade.choice !== null);

  const sent = eligible.slice(0, RERANK_POOL);
  const passages = sent.map((position) => passageOf(found.hits[position]));
  const started = host.now();
  const judged =
    gateway.format === "rerank"
      ? await rankPool(
          host.fetch,
          { ...gateway, key },
          pending.query,
          passages,
          host.rerankTimeouts?.totalMs,
          pending.group === "document" || cascade.choice === null
            ? null
            : { gateway: finalGateway, threshold, callMs: deadlines.callMs },
        )
      : await judgeAll(
          host.fetch,
          { ...gateway, key },
          pending.query,
          passages,
          pending.group === "document" ? null : threshold,
          deadlines,
          cascade.choice === null ? undefined : finalGateway,
        );
  if ("reason" in judged) return unranked(judged.reason);
  const ms = host.now() - started;

  // Use null for candidates that were not sent or whose scoring failed.
  const scores: (number | null)[] = found.hits.map(() => null);
  sent.forEach((position, index) => {
    scores[position] = judged.scores[index] ?? null;
  });
  // Without a threshold every score passes: nothing is dropped and the answer is never unsure.
  const passes = (score: number): boolean => threshold === null || score >= threshold;
  const scoreAt = (position: number): number => scores[position] ?? Number.NEGATIVE_INFINITY;

  // Only an explicit choice breaks a score tie; otherwise preserve retrieval order.
  const scored = found.hits
    .map((_, position) => position)
    .filter(
      (position) => scores[position] !== null && !(pending.group === "document" && found.hits[position]?.titleMatch),
    );
  const winner = judged.winner === undefined ? undefined : sent[judged.winner];
  const byScore = [...scored].sort((a, b) => scoreAt(b) - scoreAt(a) || Number(b === winner) - Number(a === winner));
  const order = found.hits.map((_, position) => position);
  scored.forEach((slot, index) => {
    order[slot] = byScore[index] ?? slot;
  });

  // Pinned exact-title documents keep their slots, but their scores still count toward confidence.
  const confident = scores.some((score) => score !== null && passes(score));
  // Scored candidates the result leaves out, by why: under the threshold (passage mode only, where it drops
  // candidates; 0 without one), else the limit. Candidates not sent are unscored and not counted.
  const report = (returned: readonly number[]): RerankReport => {
    const kept = new Set(returned);
    const left = scores.flatMap((score, position) => (score === null || kept.has(position) ? [] : [score]));
    const under = pending.group === "document" ? null : left.filter((score) => !passes(score)).length;
    return {
      applied: true,
      candidates: sent.length,
      ...(judged.failed > 0 ? { failed: judged.failed } : {}),
      ...(under === null ? {} : { underThreshold: under }),
      overLimit: left.length - (under ?? 0),
      ms,
      inputTokens: judged.inputTokens,
    };
  };
  if (pending.group === "document") {
    const returned = order.slice(0, limit).filter((position) => found.hits[position] !== undefined);
    return {
      documents: returned.flatMap((position) => {
        const hit = found.hits[position];
        return hit === undefined ? [] : [documentOf(hit, scores[position] ?? null, pending.queries, maxExcerptBytes)];
      }),
      ...(confident ? {} : { confident: false as const }),
      rerank: report(returned),
      stale: found.stale,
      dropped: found.dropped,
    };
  }
  const slots = limit - fallback.dropped;
  const kept = confident
    ? order
        .filter((position) => {
          const score = scores[position] ?? null;
          return score === null ? fallback.hits.some((hit) => hit === found.hits[position]) : passes(score);
        })
        .slice(0, slots)
    : byScore.slice(0, Math.min(RERANK_UNSURE_HITS, slots));

  const hits: LibraryHit[] = [];
  const shown: SearchHit[] = [];
  const more: HitLocation[] = [];
  const returned: number[] = [];
  for (const position of kept) {
    const hit = found.hits[position];
    if (hit === undefined) continue;
    returned.push(position);
    const score = scores[position] ?? null;
    const relevance = score === null ? null : Math.round(score * 100) / 100;
    if (confident && hits.length < RERANK_FULL_HITS) {
      hits.push(clipHit({ ...hit, relevance }, maxExcerptBytes, pending.queries));
      shown.push(hit);
    } else more.push(locationOf(hit, relevance));
  }
  return {
    ...(confident ? widened(pending, shown, hits, more) : { hits, more, confident: false as const }),
    rerank: report(returned),
    stale: found.stale,
    dropped: fallback.dropped,
  };
}

/** Most UTF-8 bytes of a document-mode excerpt. */
const DOCUMENT_EXCERPT_BYTES = 200;

/**
 * Most UTF-8 bytes a text cut to a budget shows before the query word it opens at, and never more than a fifth of the
 * budget: bytes, not characters, so multibyte text before the word cannot take the room the word needs.
 */
const EXCERPT_LEAD_BYTES = 40;

/** UTF-8 bytes of the `…` that marks a cut start. */
const ELLIPSIS_BYTES = 3;

/** A document entry of hit, its kept chunk: locators, score, copies and excerpt (documentExcerpt). */
function documentOf(
  hit: SearchHit,
  score: number | null,
  queries: readonly string[],
  maxExcerptBytes = DOCUMENT_EXCERPT_BYTES,
): LibraryDocument {
  return {
    ...locationOf(hit, score === null ? null : Math.round(score * 100) / 100),
    ...(hit.titleMatch ? { titleMatch: true as const } : {}),
    chunks: hit.chunks ?? 1,
    also: hit.also ?? [],
    excerpt: documentExcerpt(hit.text, queries, Math.min(DOCUMENT_EXCERPT_BYTES, maxExcerptBytes)),
  };
}

/** A chunk's excerpt for a document entry: excerptWithin of its text with whitespace collapsed, or "". Pure. */
function documentExcerpt(text: string, queries: readonly string[], maxBytes: number): string {
  return excerptWithin(text.replace(/\s+/gu, " ").trim(), queries, maxBytes)?.trimEnd() ?? "";
}

/**
 * At most maxBytes UTF-8 bytes of text that hold the query word opening the stretch with the most distinct query words
 * (densestWord, over the code points the budget holds at the text's mean bytes per character): the whole text when it
 * fits; else from up to EXCERPT_LEAD_BYTES before that word (a fifth of the budget at most, whole characters), and
 * earlier while what follows still fits, so the end of a text is shown whole, to where the budget ends at a character
 * boundary, with `…` (counted in maxBytes) in front when it starts after the text's start. A text holding no query
 * word is cut from its start. null when the budget cannot hold that word, with its `…` when it does not open the text:
 * showing other text instead would pass it off as the match. Pure.
 */
function excerptWithin(text: string, queries: readonly string[], maxBytes: number): string | null {
  const total = Buffer.byteLength(text);
  if (total <= maxBytes) return text;
  const points = Array.from(text);
  const sizes = points.map((point) => Buffer.byteLength(point));
  const lead = Math.min(EXCERPT_LEAD_BYTES, Math.floor(maxBytes / 5));
  const word = densestWord(text, queries, Math.floor(((maxBytes - lead) * points.length) / total));
  if (word === null) return clipBytes(text, maxBytes);
  let wordBytes = 0;
  for (let i = word.at; i < word.at + word.length; i++) wordBytes += sizes[i] ?? 0;
  const room = maxBytes - wordBytes - (word.at === 0 ? 0 : ELLIPSIS_BYTES);
  if (room < 0) return null;
  let start = word.at;
  let before = 0;
  while (start > 0 && before + (sizes[start - 1] ?? 0) <= Math.min(lead, room)) {
    start--;
    before += sizes[start] ?? 0;
  }
  let tail = 0;
  for (let i = start; i < points.length; i++) tail += sizes[i] ?? 0;
  while (start > 0 && tail + (sizes[start - 1] ?? 0) <= maxBytes - ELLIPSIS_BYTES) {
    start--;
    tail += sizes[start] ?? 0;
  }
  if (start === 0) return clipBytes(text, maxBytes);
  return `…${clipBytes(points.slice(start).join(""), maxBytes - ELLIPSIS_BYTES)}`;
}

/**
 * Widen a passage result when the pending search asked to: the first RERANK_FULL_HITS hits get widenHits contexts,
 * and every later hit or more location of the same document whose matched range lies wholly inside one of those
 * widened texts gets `context: { in }` naming the hit that holds it (partial overlap is left alone). originals are the
 * storeSearch hit objects the shown hits were made from, in the same order. A context whose text is longer than
 * pending.maxExcerptBytes is dropped together with the contexts pointing to it. Hits keep their own text and ranges;
 * only the agent-facing shape leaves out text that another hit already returns. Returns new arrays; inputs unchanged.
 */
function widened(
  pending: PendingLibrarySearch,
  originals: readonly SearchHit[],
  hits: LibraryHit[],
  more?: HitLocation[],
): { hits: LibraryHit[]; more?: HitLocation[] } {
  if (!pending.widen) return { hits, ...(more === undefined ? {} : { more }) };
  const contexts = widenHits(originals.slice(0, RERANK_FULL_HITS));
  const cap = pending.maxExcerptBytes;
  const tooLong = (context: HitContext | undefined) =>
    cap !== undefined && context !== undefined && "text" in context && Buffer.byteLength(context.text) > cap;
  const kept = contexts.map((context) =>
    context === undefined || tooLong(context) || ("in" in context && tooLong(contexts[context.in]))
      ? undefined
      : context,
  );
  // Carriers: kept contexts with text, with their hit's document. A later entry inside one points to it.
  const carriers = kept.flatMap((context, index) => {
    const hit = hits[index];
    return context !== undefined && "text" in context && hit !== undefined
      ? [{ index, scope: hit.scope, docId: hit.docId, start: context.start, end: context.end }]
      : [];
  });
  const holder = (entry: { scope: string; docId: string; start: number; end: number }) =>
    carriers.find(
      (carrier) =>
        carrier.scope === entry.scope &&
        carrier.docId === entry.docId &&
        carrier.start <= entry.start &&
        entry.end <= carrier.end,
    )?.index;
  const widenedHits = hits.map((hit, index): LibraryHit => {
    const context = kept[index];
    if (context !== undefined) return { ...hit, context };
    const holding = index < RERANK_FULL_HITS ? undefined : holder(hit);
    return holding === undefined ? hit : { ...hit, context: { in: holding } };
  });
  const widenedMore = more?.map((item): HitLocation => {
    const holding = holder(item);
    return holding === undefined ? item : { ...item, context: { in: holding } };
  });
  return { hits: widenedHits, ...(widenedMore === undefined ? {} : { more: widenedMore }) };
}

/**
 * Cut only displayed text to bytes, around the query words that made the hit (excerptWithin, "" when bytes cannot hold
 * them), so the original byte range can still be read. Pure.
 */
function clipHit(hit: LibraryHit, bytes: number | undefined, queries: readonly string[]): LibraryHit {
  if (bytes === undefined) return hit;
  const text = excerptWithin(hit.text, queries, bytes) ?? "";
  return text === hit.text ? hit : { ...hit, text, textTruncated: true };
}

/**
 * Probe the configured scoring model for doctor using a fixed synthetic passage, then the second stage, when one is
 * configured, with one choice question over that passage; its ms, URL and model come back in choice, and its failure
 * as failed with its own URL and model and a reason that starts "the choice stage: ".
 * Skip network I/O when disabled or unconfigured, and when the cascade settings are refused, the threshold is not a
 * number or the key cannot be read (failed). Return RerankProbe without rejecting. A gateway gets one request under the per-request Host override
 * (the overall timeout does not apply); a rerank server gets the passage as its one document under the overall
 * override or RERANK_POOL_TIMEOUT_MS, and its ok result carries format: "rerank".
 */
export async function probeRerank(
  host: Pick<Host, "env" | "fetch" | "now" | "rerankTimeouts" | "rerankKey">,
): Promise<RerankProbe> {
  if (!switchedOn(host.env)) return { state: "off" };
  const gateway = gatewayOf(host.env);
  if (gateway === null) return { state: "not-configured" };
  const shown = { url: displayUrl(gateway.url), model: gateway.model };
  const cascade = cascadeOf(host.env, gateway);
  if ("problem" in cascade) return { state: "failed", reason: cascade.problem, ...shown };
  if (thresholdOf(host.env, gateway.format) === undefined) return { state: "failed", reason: BAD_THRESHOLD, ...shown };
  const key = keyOf(host, gateway.url);
  if (key === null) return { state: "failed", reason: KEY_UNREADABLE, ...shown };
  const { callMs } = deadlinesOf(host.rerankTimeouts, cascade.choice !== null);
  const started = host.now();
  let first: { ms: number; format?: "rerank" };
  if (gateway.format === "rerank") {
    const timeoutMs = host.rerankTimeouts?.totalMs ?? RERANK_POOL_TIMEOUT_MS;
    const ranked = await withDeadline(
      (signal) => exchangePool(host.fetch, { ...gateway, key }, PROBE_PASSAGE.query, [PROBE_PASSAGE], signal),
      new AbortController().signal,
      timeoutMs,
    );
    if (!ranked.ok) return { state: "failed", reason: describeFailure(ranked, timeoutMs, "rerank"), ...shown };
    first = { ms: host.now() - started, format: "rerank" };
  } else {
    const outcome = await withDeadline(
      (signal) =>
        gatewayAnswers(
          host.fetch,
          { ...gateway, key },
          PROBE_PASSAGE,
          { a: { type: "noul", instructions: JUDGE_QUESTION } },
          signal,
        ),
      new AbortController().signal,
      callMs,
    );
    if (!outcome.ok) return { state: "failed", reason: describeFailure(outcome, callMs), ...shown };
    if (probability(field(outcome.answers.a, "noul")) === null) {
      return { state: "failed", reason: describeFailure({ ok: false, kind: "malformed" }), ...shown };
    }
    first = { ms: host.now() - started };
  }
  const choice = cascade.choice;
  if (choice === null) return { state: "ok", ...first, ...shown };
  const second = { url: displayUrl(choice.url), model: choice.model };
  const failed = (reason: string): RerankProbe => ({
    state: "failed",
    reason: `the choice stage: ${reason}`,
    ...second,
  });
  const choiceKey = choiceKeyOf(host, gateway.url, choice.url);
  if (choiceKey === null) return failed(KEY_UNREADABLE);
  const begun = host.now();
  const final = await withDeadline(
    (signal) =>
      gatewayAnswers(
        host.fetch,
        { ...choice, key: choiceKey },
        {
          query: PROBE_PASSAGE.query,
          passages: {
            p0: { document: PROBE_PASSAGE.document, section: PROBE_PASSAGE.section, passage: PROBE_PASSAGE.passage },
          },
        },
        choiceQuestion(["p0"]),
        signal,
      ),
    new AbortController().signal,
    callMs,
  );
  if (!final.ok) return failed(describeFailure(final, callMs));
  if (parseChoice(final.answers.best, ["p0"]) === null)
    return failed(describeFailure({ ok: false, kind: "malformed" }));
  return { state: "ok", ...first, ...shown, choice: { ms: host.now() - begun, ...second } };
}

/** Synthetic probe text, independent of user documents. */
const PROBE_PASSAGE = {
  query: "What color is the sky?",
  document: "Weather",
  section: "Sky",
  passage: "On a clear day, the sky is blue.",
};

// ---------------------------------------------------------------------------
// Scoring: the judge gateway and the rerank server
// ---------------------------------------------------------------------------

/** Only these open-tier fields leave the process; the query is shared by the entire batch. */
type Passage = { document: string; section: string; passage: string };

/** A failed exchange: a network, status, timeout, response-format, response-size, or cancellation failure. */
type Failure =
  | { ok: false; kind: "unreachable"; code: string }
  | { ok: false; kind: "status"; status: number }
  | { ok: false; kind: "timeout" | "malformed" | "large" | "stopped" };

type ScoringResult = { scores: (number | null)[]; failed: number; inputTokens: number; winner?: number };

/** One rerank-server outcome: a score per passage, in passage order, or a failure. */
type PoolOutcome = { ok: true; scores: number[]; inputTokens: number } | Failure;

/** Fallback reason for a rerank server's 200 answer that parseRanking cannot read. */
const UNREADABLE_RANKING = "the rerank server's answer did not score every document";

function passageOf(hit: SearchHit | undefined): Passage {
  return { document: hit?.title ?? "", section: (hit?.headings ?? []).join(" > "), passage: hit?.text ?? "" };
}

function choiceQuestion(keys: readonly string[]) {
  return {
    best: {
      type: "choice",
      instructions:
        "Select the single passage in state.passages that most completely and authoritatively answers state.query, or 'none' if no passage answers it.",
      criteria: {
        ...Object.fromEntries(keys.map((key) => [key, `Passage ${key} answers state.query`])),
        none: "No passage in state.passages contains the information needed to answer state.query",
      },
    },
  };
}

/** One candidate of the pool: its key in state.passages (p<index>), its index in the pool, and its passage. */
type Candidate = { key: string; index: number; passage: Passage };

/** One gateway exchange over some candidates with the given questions, under the shared stop signal. */
type Ask = (
  items: readonly Candidate[],
  questions: object,
) => Promise<{ ok: true; answers: Record<string, unknown>; inputTokens: number } | Failure>;

/**
 * Score the pool, then compare the strongest passing passages under the same overall deadline. The pool is scored in
 * one noul batch, or with #parallel in one single-question noul request per passage (PROBE_PASSAGE's shape, at most
 * RERANK_PARALLEL in flight), or with #choice in choice slices (judgeByChoice). The final runs on finalGateway when a
 * second stage is configured (null: configured but its key cannot be read, so no final), else on the first stage.
 * A positive verdict blends scores above both the threshold and the next non-finalist. The winner receives the highest
 * score and wins exact ties (even at threshold 1). A dominant none discounts only passages the choice actually saw. A
 * failed final keeps the first stage's scores. When a gateway rejects a multi-question noul batch with HTTP
 * 400/413/500 (such as local llama-server overflowing unshared per-question prompts), fall back to single-question
 * choice slices before giving up.
 */
async function judgeAll(
  fetchFn: HostFetch,
  gateway: Gateway,
  query: string,
  passages: readonly Passage[],
  threshold: number | null,
  deadlines: { callMs: number; totalMs: number },
  finalGateway?: Gateway | null,
): Promise<ScoringResult | { reason: string }> {
  const stop = new AbortController();
  const { callMs, totalMs: totalTimeoutMs } = deadlines;
  const candidates: Candidate[] = passages.map((passage, index) => ({ key: `p${index}`, index, passage }));
  const askOn =
    (target: Gateway): Ask =>
    (items, questions) => {
      const state = { query, passages: Object.fromEntries(items.map(({ key, passage }) => [key, passage])) };
      return withDeadline((signal) => gatewayAnswers(fetchFn, target, state, questions, signal), stop.signal, callMs);
    };
  const ask = askOn(gateway);
  const askFinal = finalGateway === undefined ? ask : finalGateway === null ? null : askOn(finalGateway);
  const timedOut = () => `timed out after ${totalTimeoutMs} ms`;
  const timer = setTimeout(() => stop.abort(), totalTimeoutMs);
  try {
    if (gateway.choice && candidates.length > 0) {
      const tournament = await judgeByChoice(ask, candidates, threshold);
      if (!("scores" in tournament)) {
        return { reason: stop.signal.aborted ? timedOut() : describeFailure(tournament, callMs) };
      }
      // The tournament ran its own final on the first stage; a second stage still has the last word.
      if (finalGateway === undefined || askFinal === null || threshold === null) return tournament;
      return await runFinal(askFinal, candidates, tournament, threshold, true);
    }
    let scores: (number | null)[];
    let inputTokens = 0;
    if (gateway.parallel) {
      const outcomes = await mapLimited(candidates, RERANK_PARALLEL, ({ passage }) =>
        withDeadline(
          (signal) =>
            gatewayAnswers(
              fetchFn,
              gateway,
              { query, ...passage },
              { a: { type: "noul", instructions: JUDGE_QUESTION } },
              signal,
            ),
          stop.signal,
          callMs,
        ),
      );
      scores = outcomes.map((outcome) => (outcome.ok ? probability(field(outcome.answers.a, "noul")) : null));
      for (const outcome of outcomes) if (outcome.ok) inputTokens += outcome.inputTokens;
      const failure = outcomes.find((outcome) => !outcome.ok);
      if (scores.every((score) => score === null)) {
        if (stop.signal.aborted) return { reason: timedOut() };
        return { reason: describeFailure(failure ?? { ok: false, kind: "malformed" }, callMs) };
      }
    } else {
      const batch = await ask(
        candidates,
        Object.fromEntries(
          candidates.map(({ key }) => [
            key,
            {
              type: "noul",
              instructions: `Passage ${key} in state.passages contains the information needed to answer state.query`,
            },
          ]),
        ),
      );
      if (!batch.ok) {
        if (
          !stop.signal.aborted &&
          batch.kind === "status" &&
          (batch.status === 400 || batch.status === 413 || batch.status === 500) &&
          candidates.length > 1
        ) {
          const tournament = await judgeByChoice(ask, candidates, threshold);
          if ("scores" in tournament) {
            if (finalGateway === undefined || askFinal === null || threshold === null) return tournament;
            return await runFinal(askFinal, candidates, tournament, threshold, true);
          }
        }
        return { reason: stop.signal.aborted ? timedOut() : describeFailure(batch, callMs) };
      }
      scores = candidates.map(({ key }) => probability(field(batch.answers[key], "noul")));
      inputTokens = batch.inputTokens;
    }
    const failed = scores.filter((score) => score === null).length;
    if (failed === scores.length) return { reason: describeFailure({ ok: false, kind: "malformed" }) };
    if (failed * RERANK_FAILED_FRACTION > scores.length) {
      if (stop.signal.aborted) return { reason: timedOut() };
      return { reason: `more than a fifth of the judge calls failed (${failed} of ${scores.length})` };
    }
    const result: ScoringResult = { scores, failed, inputTokens };
    if (threshold === null || askFinal === null) return result;
    return await runFinal(askFinal, candidates, result, threshold, true);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The choice final over the strongest passing candidates (at most RERANK_FINALISTS, at least two, a null threshold
 * passing every score), asked through ask. blend (judge scores, from 0 to 1): a positive verdict blends each
 * finalist's score with its choice probability above both the threshold and the next non-finalist, a dominant none
 * (at least 0.8) discounts the finalists, and the winner gets the highest score. Without blend (a rerank server's
 * scores, on a scale of its own) the winner only gets the highest score, and none changes nothing. A failed or
 * unreadable final returns result unchanged; otherwise result is updated in place and returned.
 */
async function runFinal(
  ask: Ask,
  candidates: readonly Candidate[],
  result: ScoringResult,
  threshold: number | null,
  blend: boolean,
): Promise<ScoringResult> {
  const { scores } = result;
  const passing = candidates
    .flatMap((candidate) => {
      const score = scores[candidate.index];
      return score != null && (threshold === null || score >= threshold) ? [{ ...candidate, score }] : [];
    })
    .sort((left, right) => right.score - left.score);
  if (passing.length < 2) return result;
  const finalists = passing.slice(0, RERANK_FINALISTS);
  const keys = finalists.map(({ key }) => key);
  const final = await ask(finalists, choiceQuestion(keys));
  if (!final.ok) return result;
  const verdict = parseChoice(final.answers.best, keys);
  if (!verdict) return result;
  result.inputTokens += final.inputTokens;
  const { choice, probabilities } = verdict;
  if (blend && threshold !== null) {
    const none = probabilities.get("none") ?? 0;
    const floor = Math.max(0, threshold, passing[RERANK_FINALISTS]?.score ?? 0);
    for (const { index, key, score } of finalists) {
      scores[index] =
        choice === "none" && none >= 0.8
          ? score * (1 - none)
          : floor + ((1 - floor) * (score + (probabilities.get(key) ?? 0))) / 2;
    }
  }
  const winner = finalists.find(({ key }) => key === choice);
  if (winner !== undefined) {
    result.winner = winner.index;
    scores[winner.index] = Math.max(...scores.map((score) => score ?? Number.NEGATIVE_INFINITY));
  }
  return result;
}

/** fn over items with at most limit calls pending at once, results in item order. Rejections propagate. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const at = next++;
      results[at] = await fn(items[at] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Fallback tournament using single-question choice slices of at most RERANK_CHOICE_SLICE candidates. Each request has
 * one question, avoiding per-question prompt duplication in local systemone servers. Return the failure when any
 * slice fails or does not answer a valid choice.
 */
async function judgeByChoice(
  ask: Ask,
  candidates: Candidate[],
  threshold: number | null,
): Promise<ScoringResult | Failure> {
  const slices: (typeof candidates)[] = [];
  for (let start = 0; start < candidates.length; start += RERANK_CHOICE_SLICE) {
    slices.push(candidates.slice(start, start + RERANK_CHOICE_SLICE));
  }
  const semis = await Promise.all(slices.map((slice) => ask(slice, choiceQuestion(slice.map(({ key }) => key)))));
  const scores: (number | null)[] = candidates.map(() => 0);
  const advancing: { key: string; index: number; passage: Passage; score: number }[] = [];
  const floor = Math.min(0.95, Math.max(0.5, threshold ?? 0.5));
  let inputTokens = 0;
  let winner: number | undefined;
  for (const [sliceIndex, slice] of slices.entries()) {
    const semi = semis[sliceIndex];
    if (!semi) return { ok: false, kind: "malformed" };
    if (!semi.ok) return semi;
    const verdict = parseChoice(
      semi.answers.best,
      slice.map(({ key }) => key),
    );
    if (!verdict) return { ok: false, kind: "malformed" };
    inputTokens += semi.inputTokens;
    const none = verdict.probabilities.get("none") ?? 0;
    const rejected = threshold !== null && verdict.choice === "none" && none >= 0.8;
    for (const item of slice) {
      const prob = verdict.probabilities.get(item.key) ?? 0;
      if (rejected) {
        scores[item.index] = Math.min(threshold * 0.98, prob * (1 - none));
      } else if (threshold === null || item.key === verdict.choice || prob >= 0.1) {
        const score = floor + (1 - floor) * prob;
        scores[item.index] = score;
        advancing.push({ ...item, score });
        if (slices.length === 1 && item.key === verdict.choice) winner = item.index;
      } else {
        scores[item.index] = Math.min(threshold * 0.98, prob);
      }
    }
  }
  advancing.sort((left, right) => right.score - left.score);
  if (slices.length > 1 && threshold !== null && advancing.length >= 2) {
    const finalists = advancing.slice(0, RERANK_FINALISTS);
    const keys = finalists.map(({ key }) => key);
    const final = await ask(finalists, choiceQuestion(keys));
    if (final.ok) {
      const verdict = parseChoice(final.answers.best, keys);
      if (verdict) {
        inputTokens += final.inputTokens;
        const none = verdict.probabilities.get("none") ?? 0;
        for (const { index, key, score } of finalists) {
          scores[index] =
            verdict.choice === "none" && none >= 0.8
              ? Math.min(threshold * 0.98, score * (1 - none))
              : floor + ((1 - floor) * (score + (verdict.probabilities.get(key) ?? 0))) / 2;
          if (key === verdict.choice) winner = index;
        }
      }
    }
  }
  if (winner !== undefined) scores[winner] = Math.max(...scores.map((score) => score ?? 0));
  return { scores, failed: 0, inputTokens, ...(winner === undefined ? {} : { winner }) };
}

function probability(value: unknown): number | null {
  return typeof value === "number" && value >= 0 && value <= 1 ? value : null;
}

function parseChoice(best: unknown, keys: string[]): { choice: string; probabilities: Map<string, number> } | null {
  const choice = field(best, "choice");
  const values = field(best, "probabilities");
  const options = [...keys, "none"];
  if (
    typeof choice !== "string" ||
    !options.includes(choice) ||
    !isPlainObject(values) ||
    Object.keys(values).length !== options.length
  ) {
    return null;
  }
  const probabilities = new Map<string, number>();
  for (const key of options) {
    const value = probability(field(values, key));
    if (value === null) return null;
    probabilities.set(key, value);
  }
  return { choice, probabilities };
}

/**
 * Score the pool in one rerank-server request within timeoutMs (default RERANK_POOL_TIMEOUT_MS), returning a score
 * per passage in passage order and the server's token count, or the fallback reason: `timed out after <ms> ms`, or
 * the failure's description. All or nothing, so failed is always 0. Requires at least one passage. With final (a
 * second stage in passage mode), its gateway then runs the choice final over the passing scores (runFinal without
 * blending: the server's scale is its own) within final.callMs; a null gateway (its key cannot be read) or a failed
 * final keeps the server's scores.
 */
async function rankPool(
  fetchFn: HostFetch,
  gateway: Gateway,
  query: string,
  passages: readonly Passage[],
  timeoutMs = RERANK_POOL_TIMEOUT_MS,
  final: { gateway: Gateway | null; threshold: number | null; callMs: number } | null = null,
): Promise<ScoringResult | { reason: string }> {
  const outcome = await withDeadline(
    (signal) => exchangePool(fetchFn, gateway, query, passages, signal),
    new AbortController().signal,
    timeoutMs,
  );
  if (!outcome.ok) {
    return {
      reason:
        outcome.kind === "timeout" ? `timed out after ${timeoutMs} ms` : describeFailure(outcome, timeoutMs, "rerank"),
    };
  }
  const result: ScoringResult = { scores: outcome.scores, failed: 0, inputTokens: outcome.inputTokens };
  const target = final?.gateway;
  if (final === null || target === null || target === undefined) return result;
  const stop = new AbortController().signal;
  const ask: Ask = (items, questions) => {
    const state = { query, passages: Object.fromEntries(items.map(({ key, passage }) => [key, passage])) };
    return withDeadline((signal) => gatewayAnswers(fetchFn, target, state, questions, signal), stop, final.callMs);
  };
  const candidates = passages.map((passage, index) => ({ key: `p${index}`, index, passage }));
  return runFinal(ask, candidates, result, final.threshold, false);
}

/**
 * Run one exchange with a deadline and a shared stop signal; return its outcome, or a Failure instead of rejecting.
 * Race the abort because a fetch implementation may ignore its signal. Promise.race handles a later rejection from
 * the losing promise. Clear the timer, detach the stop listener, and abort the request before returning.
 */
async function withDeadline<T extends { ok: true }>(
  send: (signal: AbortSignal) => Promise<T | Failure>,
  stop: AbortSignal,
  timeoutMs: number,
): Promise<T | Failure> {
  if (stop.aborted) return { ok: false, kind: "stopped" };
  const controller = new AbortController();
  let cause: "timeout" | "stopped" | null = null;
  const abort = (why: "timeout" | "stopped"): void => {
    cause ??= why;
    controller.abort();
  };
  const timer = setTimeout(() => abort("timeout"), timeoutMs);
  const onStop = (): void => abort("stopped");
  stop.addEventListener("abort", onStop, { once: true });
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
    stop.removeEventListener("abort", onStop);
    // A non-200 response still needs to release its body and connection.
    controller.abort();
  }
}

/** Read a bounded JSON reply. Fetch and response-read errors propagate to withDeadline. */
async function postJson(
  fetchFn: HostFetch,
  gateway: Gateway,
  payload: object,
  signal: AbortSignal,
): Promise<{ ok: true; value: unknown } | Failure> {
  const response = await fetchFn(gateway.url, {
    method: "POST",
    headers: headersOf(gateway),
    body: JSON.stringify({ model: gateway.model, ...payload }),
    signal,
  });
  if (response.status !== 200) return { ok: false, kind: "status", status: response.status };
  const body = await answerText(response.body);
  if (body === null) return { ok: false, kind: "large" };
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false, kind: "malformed" };
  }
}

async function gatewayAnswers(
  fetchFn: HostFetch,
  gateway: Gateway,
  state: object,
  questions: object,
  signal: AbortSignal,
): Promise<{ ok: true; answers: Record<string, unknown>; inputTokens: number } | Failure> {
  const reply = await postJson(fetchFn, gateway, { state, questions }, signal);
  if (!reply.ok) return reply;
  const answers = field(reply.value, "answers");
  if (!isPlainObject(answers)) return { ok: false, kind: "malformed" };
  return { ok: true, answers, inputTokens: tokenCount(field(field(reply.value, "usage"), "input_tokens")) };
}

/**
 * POST the model, the question once, and one document per passage (rerankDocument), with a bearer key when set, and
 * nothing else: some servers refuse unknown fields, and without top_n every document is scored. Return a status
 * failure for a non-200 response, large for a body over ANSWER_MAX_BYTES, or malformed for an answer parseRanking
 * cannot read. Fetch and response-read errors propagate to withDeadline.
 */
async function exchangePool(
  fetchFn: HostFetch,
  gateway: Gateway,
  query: string,
  passages: readonly Passage[],
  signal: AbortSignal,
): Promise<PoolOutcome> {
  const reply = await postJson(fetchFn, gateway, { query, documents: passages.map(rerankDocument) }, signal);
  if (!reply.ok) return reply;
  const answer = parseRanking(reply.value, passages.length);
  return answer === null ? { ok: false, kind: "malformed" } : { ok: true, ...answer };
}

/**
 * A 200 answer's body as text, decoded as Response.text() decodes it (a leading BOM dropped, invalid UTF-8
 * replaced), or null once it is longer than ANSWER_MAX_BYTES: leaving the loop there cancels the rest of the stream.
 * A stream error rejects, for withDeadline to report.
 */
export async function answerText(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (body === null) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > ANSWER_MAX_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * The text a rerank server reads for one passage: title, section path and chunk, joined by newlines, the empty line
 * kept when there is no section. evals/content/tools/score_candidates.py --backend rerank sends the same string, so
 * scores saved with the eval tools are scores of what core sends.
 */
function rerankDocument(passage: Passage): string {
  return `${passage.document}\n${passage.section}\n${passage.passage}`;
}

/**
 * Read one finite relevance_score per document from results, in any order, each index an integer below count given
 * exactly once, and usage.total_tokens (0 when absent or not a positive number). Return null for any other shape.
 */
function parseRanking(parsed: unknown, count: number): { scores: number[]; inputTokens: number } | null {
  const results = field(parsed, "results");
  if (!Array.isArray(results) || results.length !== count) return null;
  const scores = Array.from({ length: count }, () => 0);
  const seen = new Set<number>();
  for (const item of results) {
    const index = field(item, "index");
    const score = field(item, "relevance_score");
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count || seen.has(index)) {
      return null;
    }
    if (typeof score !== "number" || !Number.isFinite(score)) return null;
    seen.add(index);
    scores[index] = score;
  }
  return { scores, inputTokens: tokenCount(field(field(parsed, "usage"), "total_tokens")) };
}

/** Request headers: a bearer key when one is set and not empty, and the JSON content type. */
function headersOf(gateway: Gateway): Record<string, string> {
  return {
    ...(gateway.key === "" ? {} : { authorization: `Bearer ${gateway.key}` }),
    "content-type": "application/json",
  };
}

/** A reported token count: a finite positive number, otherwise 0. */
function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Read key from a plain object, or return undefined. */
function field(value: unknown, key: string): unknown {
  if (!isPlainObject(value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

/**
 * Describe a scoring failure using only status and error codes. Raw errors may
 * contain URLs or headers. Keep the 401, 403, and 404 guidance distinct because
 * credentials, the endpoint, and the model may need different fixes; a redirect names the setting to change, not the
 * address it names, whose query string may hold a key. Only an unreadable or
 * too long answer is described by format; the other reasons are the gateway's, for either format.
 */
function describeFailure(outcome: Failure, callTimeoutMs = RERANK_CALL_TIMEOUT_MS, format: Format = "gateway"): string {
  switch (outcome.kind) {
    case "unreachable":
      return `the gateway is unreachable (${outcome.code})`;
    case "status":
      if (outcome.status === 401 || outcome.status === 403) {
        return `the gateway rejected the key (HTTP ${outcome.status})`;
      }
      if (outcome.status === 404) return "the gateway has no such model or path (HTTP 404)";
      if (outcome.status >= 300 && outcome.status < 400) {
        return `the gateway answered a redirect (HTTP ${outcome.status}), which is not followed; set ${RERANK_ENV.url} to the final address`;
      }
      return `the gateway answered HTTP ${outcome.status}`;
    case "timeout":
      return `the judge model did not answer within ${callTimeoutMs} ms`;
    case "malformed":
      return format === "rerank" ? UNREADABLE_RANKING : "the gateway's answer was not a judge score";
    case "large":
      return `${format === "rerank" ? "the rerank server's" : "the gateway's"} answer was longer than ${ANSWER_MAX_BYTES} bytes`;
    case "stopped":
      return "stopped";
  }
}

/**
 * Extract a network error code from cause.code, code, or the error name.
 * Allow only short alphanumeric or underscore codes; otherwise use unknown.
 */
function errorCode(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const name = error instanceof Error ? error.name : undefined;
  for (const candidate of [field(cause, "code"), field(error, "code"), name]) {
    if (typeof candidate === "string" && /^[A-Za-z0-9_]{1,40}$/.test(candidate)) return candidate;
  }
  return "unknown";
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

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Return the original question, or undefined if absent or blank.
 * Throw InvalidArgument for invalid input, as described in startLibrarySearch.
 */
function checkQuestion(question: unknown): string | undefined {
  if (question === undefined) return undefined;
  if (typeof question !== "string") throw invalidArgument("question must be a string");
  if (!question.isWellFormed()) throw invalidArgument("question must be well-formed Unicode");
  if (Buffer.byteLength(question) > QUESTION_MAX_BYTES) {
    throw invalidArgument(`question must be at most ${QUESTION_MAX_BYTES} bytes of UTF-8`);
  }
  return question.trim() === "" ? undefined : question;
}

function locationOf(hit: SearchHit, relevance: number | null): HitLocation {
  return {
    docId: hit.docId,
    version: hit.version,
    scope: hit.scope,
    title: hit.title,
    source: hit.source,
    ordinal: hit.ordinal,
    section: hit.section,
    headings: hit.headings,
    start: hit.start,
    end: hit.end,
    score: hit.score,
    matchedQueries: hit.matchedQueries,
    ...(hit.pages === undefined ? {} : { pages: hit.pages }),
    relevance,
  };
}
