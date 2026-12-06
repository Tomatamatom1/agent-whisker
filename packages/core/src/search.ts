// Fuses full-text candidates, verifies visible versions against state, then reads text by pinned blob hash.
// The index proposes candidates; state authorizes their return. Model reranking is handled separately.
// widenHits later widens chosen passages to their page or neighbouring chunks from the same pinned blobs.

import { lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { blobPath, getBlob } from "./blobs.ts";
import { CHUNK_MAX_BYTES, type Chunk, chunkDocument, firstDocumentChunk, headingPath } from "./chunk.ts";
import type { CallContext } from "./context.ts";
import { placeholders } from "./db.ts";
import type { QuerySemantic } from "./embed.ts";
import { asArgumentCheck, InternalError, invalidArgument, StoreError } from "./errors.ts";
import { checkCharRange, decodeStrict, type Outline, parseOutline } from "./extract.ts";
import { hasPages } from "./extractors.ts";
import type { Host } from "./host.ts";
import { checkTier, type Tier, tiersUpTo } from "./ids.ts";
import { readIndex, storeSyncIndex } from "./index-db.ts";
import {
  checkDocKinds,
  checkFolder,
  checkScopes,
  folderCondition,
  isUnderFolder,
  normalizeTitle,
  onWindows,
} from "./library-filters.ts";
import { chunkWindow } from "./library-read.ts";
import type { IndexSnapshot } from "./observers.ts";
import { type PageSpan, pageBounds, pageBreaks, pagesOf } from "./pages.ts";
import { rrfScore } from "./ranking.ts";
import type { DocKind } from "./reducers/library.ts";
import { readCursor } from "./replay.ts";
import { readState } from "./state.ts";
import { buildMatch } from "./tokenize.ts";
import { checkLimit, checkQueryObject, isPlainObject } from "./validation.ts";
import { KERNEL_MAX_DIMS } from "./vector-kernel.ts";
import { eligibleKey, scanVectors, type VectorKey } from "./vectors.ts";

export { RRF_K } from "./ranking.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/**
 * Maximum subqueries of a library search. buildMatch enforces the 1024-byte UTF-8 limit per query. The CLI and the MCP
 * server state it before calling (a usage error, the schema's maxItems).
 */
export const SEARCH_MAX_QUERIES = 8;

/** Result limit range and passage-mode default. The maximum is the MCP schema's too. */
export const SEARCH_MAX_LIMIT = 50;
const SEARCH_DEFAULT_LIMIT = 8;

/**
 * Maximum chunks from the index per subquery, independent of the result limit.
 * This caps the fused candidate pool at 400, and at 450 with the semantic list, which is one list of this depth.
 */
export const SEARCH_PER_QUERY = 50;

/**
 * The same for a deep search (SearchQuery.deep): each subquery is read four times as far before fusing, so a passage
 * that ranks past 50 for each subquery and well for several can still reach the candidates. On the owner's library
 * this found the passage that answers among the 50 candidates for 98 of 110 questions instead of 93, at about 30 ms
 * more a search, and put two fewer among the first eight: hence only on request.
 */
const SEARCH_PER_QUERY_DEEP = 200;

/**
 * Passage search examines the leading candidate window for duplicate locations,
 * then backfills if slots remain. Reranking uses the same fixed candidate cap.
 */
export const SEARCH_CANDIDATES = 50;

/** Maximum alternate locations per passage. Extra copies remain deduplicated. */
const SEARCH_MAX_ALSO = 3;

/**
 * BM25 weights for body terms, body pairs, heading terms, and heading pairs.
 * Heading columns carry twice the weight. Evaluations import these values
 * so they can record the actual settings without duplicating them.
 */
export const BM25_WEIGHTS: readonly [number, number, number, number] = [1.0, 1.0, 2.0, 2.0];

/**
 * Search arguments: visibility, subqueries, result cap, kinds, folder, and optional
 * document grouping. Extra fields are InvalidArgument.
 */
export type SearchQuery = {
  /** One to eight distinct scopes visible to the caller, validated as in catalog. */
  scopes: readonly string[];
  /** Maximum visible tier: open, personal, or sensitive. */
  maxTier: Tier;
  /**
   * One to eight wording variants, searched independently and then fused.
   * Require well-formed Unicode and at most 1024 UTF-8 bytes each.
   * A blank or punctuation-only query may have no rank list.
   */
  queries: readonly string[];
  /** Result cap from 1 to 50, default 8 for passages and 20 for documents. */
  limit?: number;
  /** Optional distinct kinds (one to four): note, paper, web, or skill. */
  docKinds?: readonly DocKind[];
  /**
   * Optional folder, in the catalog's forms and under its matching rules (checkFolder in library-filters.ts): only
   * documents whose source lies under it, at any depth. A folder that holds nothing gives no hits.
   */
  folder?: string;
  /**
   * Fuse all query candidates; document mode retains each document's first chunk
   * and candidate chunk count. Passage mode is the default.
   */
  group?: "document";
  /** Passage evaluation only: reserve 0 to 50 slots per query for its exclusive hits. Default 0. */
  evalReservePerQuery?: number;
  /**
   * Read each subquery SEARCH_PER_QUERY_DEEP chunks deep instead of SEARCH_PER_QUERY before fusing: for a caller that
   * asks for more results than the default. Default false.
   */
  deep?: boolean;
  /**
   * Catch up the index first, as store.syncIndex does (default true). false skips that: the index is searched as it
   * stands, neither updated nor rebuilt, and stale says whether it was behind the verified state.
   */
  syncIndex?: boolean;
  /**
   * The query vector prepareSemantic made (embed.ts), or why it made none. Present, the search adds one rank list of
   * the chunks nearest that vector to the lexical lists it fuses, and says in SearchResult.semantic whether that
   * applied. Absent: lexical only, the result has no semantic field, and every byte of it is what it was without the stage.
   */
  semantic?: QuerySemantic;
};

/**
 * One chunk of extracted text. scope, docId, and ordinal identify it. The
 * version and display metadata come from the verified state snapshot,
 * because the index may be older.
 */
export type SearchHit = {
  /** Document ID, d<tier-letter>_…. */
  docId: string;
  /** Verified current version, as 64 lowercase hex characters. */
  version: string;
  /** Scope that owns the document. */
  scope: string;
  /** Document's own tier, no higher than the requesting view. */
  tier: Tier;
  /** Document kind: note, paper, web, or skill. */
  docKind: DocKind;
  /** Document title. */
  title: string;
  /** The document's label: where its file is (relative to home or a project root, absolute elsewhere), or its title. */
  source: string;
  /**
   * Zero-based chunk ordinal in the document version, as chunkDocument numbers the version's text and outline.
   * Pass it as readSection's chunk to read the chunk again or step to its neighbours.
   */
  ordinal: number;
  /**
   * Index in the version's outline of the section the chunk belongs to (pass it as readSection's section), or -1
   * before the first heading and for text without sections.
   */
  section: number;
  /**
   * Half-open UTF-8 byte range on character boundaries. Pass start and end
   * unchanged to readSection.
   */
  start: number;
  end: number;
  /**
   * Heading path from outermost to innermost. Empty before the first heading
   * or for text with no sections.
   */
  headings: string[];
  /** Text decoded from the chunk's exact byte range. */
  text: string;
  /** Sum of 1 / (60 + rank) across subqueries and the semantic list. Higher is better; at most 9/61. */
  score: number;
  /** Zero-based indexes of subqueries that contributed to fusion. Empty for a hit only the semantic list found. */
  matchedQueries: number[];
  /** Number of distinct candidate chunks in this document in document mode. */
  chunks?: number;
  /** Set only when the normalized full title matches a complete subquery. */
  titleMatch?: true;
  /** Set when the semantic list contributed to this hit's score. */
  semantic?: true;
  /**
   * Inclusive first and last physical PDF pages, starting at 1. Omitted for
   * non-PDF documents. Pass a page number to readSection to read the whole page.
   */
  pages?: PageSpan;
  /**
   * Other documents with byte-identical passage text, in retrieval order and
   * capped at SEARCH_MAX_ALSO. Omit repeated chunks within the same document
   * and omit the field when there are no copies.
   */
  also?: SearchAlso[];
};

/** Another document containing the same passage text. */
type SearchAlso = { docId: string; source: string };

/**
 * Search output. hits contains the leading matches after verification and
 * text deduplication. stale means the result is valid but may be incomplete
 * because the index is incompatible or behind the checked state.
 *
 * dropped counts unreadable candidates. In passage mode they occupy slots
 * without backfill; in document mode unreadable fused candidates still count
 * outside the result limit. Rejected state candidates and duplicate copies
 * are not drops.
 */
export type SearchResult = { hits: SearchHit[]; stale: boolean; dropped: number; semantic?: SemanticReport };

/**
 * What became of the semantic list, present only when the query carried SearchQuery.semantic: applied with the number
 * of chunks the scan ranked, or not applied with why (no vectors yet, another model, a skipped query vector, the index
 * behind, an unusable vectors.db). A search that did not apply it is the lexical search.
 */
export type SemanticReport = { applied: true; candidates: number } | { applied: false; reason: string };

// Keep the internal slot list off the public result and let it expire with that result.
const unreadableSlots = new WeakMap<SearchResult, readonly number[]>();

/**
 * Apply a validated limit to the same snapshot without locking or I/O.
 * Unreadable passages still occupy slots. For document results without a
 * slot list, truncate by document count.
 */
export function limitSearchResult(result: SearchResult, limit: number): SearchResult {
  const slots = unreadableSlots.get(result);
  const dropped = slots === undefined ? result.dropped : slots.filter((slot) => slot < limit).length;
  return {
    hits: result.hits.slice(0, slots === undefined ? limit : limit - dropped),
    stale: result.stale,
    dropped,
    ...(result.semantic === undefined ? {} : { semantic: result.semantic }),
  };
}

// ---------------------------------------------------------------------------
// store.search
// ---------------------------------------------------------------------------

/**
 * Search the store and return SearchResult. Validate query before any database
 * access. Catch up the index if possible, unless query.syncIndex is false, read
 * compatible candidate ranks in one index snapshot, fuse, then verify visible
 * versions and hashes in one state snapshot. Read text by those hashes outside
 * the state transaction; deduplicate identical text and backfill passage slots
 * without replacing drops.
 *
 * The result is valid at the state snapshot, not against changes committed
 * after it. stale means the index was unusable, was built from another journal
 * than the verified state, or its completed cursor was older than that state.
 *
 * Pass ctx from StoreHandle.run with no active journal or state transaction.
 * Throw InvalidArgument for bad input, Busy for lock timeouts opening the
 * index or reading state (not during sync), Corrupt for a damaged index,
 * StorageFailed for an index or a hit's blob that cannot be read, StoreTooNew
 * for an index.db or state.db that a newer agent-whisker wrote, or
 * InternalError for a missing state cursor. Other sync and observer errors
 * propagate. Catch-up may write the
 * projection and index, never the journal or blobs.
 */
export function storeSearch(ctx: CallContext, query: SearchQuery): SearchResult {
  // Translate shared validation errors from InvalidEvent to InvalidArgument.
  const q = asArgumentCheck(() => checkSearchQuery(query));

  if (q.syncIndex) catchUpIndex(ctx);
  ctx.observers?.search?.afterSync?.();

  const index = readIndex(ctx, (db) => ({
    lists: readCandidates(db, q, onWindows(ctx)),
    semantic: q.semantic === undefined || "skipped" in q.semantic ? null : readSemantic(db, ctx, q, q.semantic),
  }));
  ctx.observers?.search?.afterIndexRead?.();

  const semantic = index.found?.semantic;
  const fused = fuse(index.found?.lists ?? [], semantic?.applied ? semantic.candidates : []);

  const checked = checkAgainstState(ctx, q, fused);
  ctx.observers?.search?.afterStateRead?.();

  const kept =
    q.evalReservePerQuery > 0 && q.matches.length > 1
      ? reservePerQuery(checked.kept, q.matches.length, q.evalReservePerQuery)
      : checked.kept;
  const { hits, dropped, droppedSlots } = readHits(
    ctx.paths.blobs,
    [...kept, ...readTitleFallbacks(ctx, checked.titleFallbacks)],
    q.limit,
    q.group,
    ctx.observers?.host,
    q.titles,
  );

  const stale = index.staleAgainst(checked.cursor, checked.journalId);
  const report = semanticReport(q.semantic, semantic);
  const result: SearchResult = { hits, stale, dropped, ...(report === undefined ? {} : { semantic: report }) };
  if (q.group === undefined) unreadableSlots.set(result, droppedSlots);
  return result;
}

/**
 * The SearchResult.semantic of a search: none when the query carried no semantic field; the reason a skipped query
 * vector came with; applied with the number of ranked chunks; or why the scan did not apply. read is the scan's own
 * answer, null when it did not run because the index was not usable (readIndex gave no lists) or the query had no vector.
 */
function semanticReport(
  asked: QuerySemantic | undefined,
  read: SemanticRead | null | undefined,
): SemanticReport | undefined {
  if (asked === undefined) return undefined;
  if ("skipped" in asked) return { applied: false, reason: asked.skipped };
  if (read === null || read === undefined)
    return { applied: false, reason: "the index is not usable, so no vectors were scanned" };
  return read.applied ? { applied: true, candidates: read.candidates.length } : read;
}

// ---------------------------------------------------------------------------
// Query validation
// ---------------------------------------------------------------------------

const SEARCH_FIELDS: ReadonlySet<string> = new Set([
  "scopes",
  "maxTier",
  "queries",
  "limit",
  "docKinds",
  "folder",
  "group",
  "evalReservePerQuery",
  "deep",
  "syncIndex",
  "semantic",
]);

/** Validated options with defaults and one MATCH expression or null per original query. */
type CheckedSearch = {
  titles: string[];
  scopes: string[];
  maxTier: Tier;
  matches: (string | null)[];
  limit: number;
  docKinds: DocKind[] | undefined;
  folder: string | undefined;
  group: "document" | undefined;
  evalReservePerQuery: number;
  /** Chunks read from the index per subquery: SEARCH_PER_QUERY, or SEARCH_PER_QUERY_DEEP for a deep search. */
  perQuery: number;
  syncIndex: boolean;
  semantic: QuerySemantic | undefined;
};

/**
 * Validate SearchQuery and return a defaulted copy with compiled queries.
 * Throw InvalidArgument for bad types, unsupported keys or values, malformed
 * strings, or evalReservePerQuery combined with group. Pure; no database access.
 */
function checkSearchQuery(query: unknown): CheckedSearch {
  const fields = checkQueryObject(query, SEARCH_FIELDS, "search");
  const scopes = checkScopes(fields.scopes);
  const maxTier = checkTier(fields.maxTier);
  const queries = fields.queries;
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > SEARCH_MAX_QUERIES) {
    throw invalidArgument(`queries must be an array of 1 to ${SEARCH_MAX_QUERIES} strings`);
  }
  // Array.from exposes sparse holes as undefined so buildMatch rejects them.
  const matches = Array.from(queries as unknown[], (text) => buildMatch(text as string));
  if (fields.group !== undefined && fields.group !== "document") throw invalidArgument('group must be "document"');
  const group = fields.group;
  const limit = checkSearchLimit(fields.limit === undefined && group === "document" ? 20 : fields.limit);
  const docKinds = checkDocKinds(fields.docKinds);
  const reserve = fields.evalReservePerQuery;
  if (reserve !== undefined) {
    if (typeof reserve !== "number" || !Number.isInteger(reserve) || reserve < 0 || reserve > SEARCH_CANDIDATES) {
      throw invalidArgument(`evalReservePerQuery must be an integer from 0 to ${SEARCH_CANDIDATES}`);
    }
    if (group !== undefined) throw invalidArgument("evalReservePerQuery is only available for passage search");
  }
  if (fields.deep !== undefined && typeof fields.deep !== "boolean") throw invalidArgument("deep must be a boolean");
  // Default only when undefined, so that null is refused rather than read as false.
  const syncIndex = fields.syncIndex === undefined ? true : fields.syncIndex;
  if (typeof syncIndex !== "boolean") throw invalidArgument("syncIndex must be a boolean");
  const semantic = checkSemantic(fields.semantic);
  return {
    scopes,
    maxTier,
    matches,
    limit,
    docKinds,
    folder: checkFolder(fields.folder),
    group,
    evalReservePerQuery: reserve ?? 0,
    perQuery: fields.deep === true ? SEARCH_PER_QUERY_DEEP : SEARCH_PER_QUERY,
    syncIndex,
    semantic,
    titles: queries.map(normalizeTitle),
  };
}

/**
 * Validate SearchQuery.semantic: absent, { skipped: reason }, or { model, passage, vector } with a nonempty model name,
 * a nonempty passage template and a Float32Array of 1 to KERNEL_MAX_DIMS finite numbers. Returns the checked value;
 * throws InvalidArgument otherwise.
 */
function checkSemantic(value: unknown): QuerySemantic | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw invalidArgument("semantic must be an object");
  const keys = Object.keys(value).sort().join(",");
  if (keys === "skipped") {
    if (typeof value.skipped !== "string") throw invalidArgument("semantic.skipped must be a string");
    return { skipped: value.skipped };
  }
  const { model, passage, vector } = value;
  if (keys !== "model,passage,vector") throw invalidArgument("semantic is { model, passage, vector } or { skipped }");
  if (typeof model !== "string" || model === "") throw invalidArgument("semantic.model must be a nonempty string");
  if (typeof passage !== "string" || passage === "")
    throw invalidArgument("semantic.passage must be a nonempty string");
  if (!(vector instanceof Float32Array) || vector.length === 0 || vector.length > KERNEL_MAX_DIMS) {
    throw invalidArgument(`semantic.vector must be a Float32Array of 1 to ${KERNEL_MAX_DIMS} numbers`);
  }
  if (!vector.every(Number.isFinite)) throw invalidArgument("semantic.vector must hold only finite numbers");
  return { model, passage, vector };
}

/**
 * Return limit or its default. Throw InvalidArgument unless supplied values
 * are integers in range. Reranking shares validation before fetching a
 * larger candidate window.
 */
export function checkSearchLimit(value: unknown): number {
  return checkLimit(value === undefined ? SEARCH_DEFAULT_LIMIT : value, SEARCH_MAX_LIMIT);
}

// ---------------------------------------------------------------------------
// Index catch-up
// ---------------------------------------------------------------------------

/**
 * Try normal index sync. Ignore Busy and check the actual index and state
 * cursors later. Propagate other failures so corruption cannot look like
 * an ordinary empty result.
 */
function catchUpIndex(ctx: CallContext): void {
  try {
    storeSyncIndex(ctx);
  } catch (error) {
    if (error instanceof StoreError && error.code === "Busy") return;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Index candidates
// ---------------------------------------------------------------------------

/** A chunk's indexed location, plus its document version and blob hashes. */
type Candidate = {
  chunkId: number;
  scope: string;
  docId: string;
  ordinal: number;
  start: number;
  end: number;
  section: number;
  version: string;
  textHash: string;
  outlineHash: string;
};

/**
 * The rank lists of a usable index, run by readIndex inside its read snapshot (which checks the index first and
 * leaves the lists out when it is not usable): one list per query in query order, empty for a query without tokens,
 * so that list positions stay query indexes. Bind the MATCH expression, scopes, tiers, optional kinds and folder, and
 * per-query limit; only placeholder counts enter SQL text.
 *
 * Use all/get on read paths: they do not return last_insert_rowid, which may
 * exceed Number's safe range after FTS5 writes. Chunk IDs and offsets are safe.
 * db is index.db inside readIndex's snapshot; windows is onWindows of the call. SQLite errors propagate (readIndex
 * maps them through indexError).
 */
function readCandidates(db: DatabaseSync, q: CheckedSearch, windows: boolean): Candidate[][] {
  const { sql, filters } = candidateSql(q, windows);
  const statement = db.prepare(sql);
  const lists: Candidate[][] = [];
  for (const match of q.matches) lists.push(match === null ? [] : statement.all(match, ...filters).map(candidateOf));
  return lists;
}

/**
 * The per-query candidate statement and its parameters after the MATCH expression, in order: scopes, tiers, kinds,
 * folder, and the per-query limit. Filter eligible scopes, tiers, kinds and folder before applying LIMIT, so an
 * ineligible earlier match cannot suppress a valid later one. The folder is matched against docs.source, the label
 * the index was built with (folderCondition). Sort by score then chunk ID. BM25 weights body and heading terms and
 * pairs; lower is better. Pure.
 */
function candidateSql(q: CheckedSearch, windows: boolean): { sql: string; filters: (string | number)[] } {
  const { sql: eligible, params } = eligibleDocuments("c.scope", q, windows);
  const sql = `SELECT c.chunk_id, c.scope, c.doc_id, c.ordinal, c.start_byte, c.end_byte, c.section,
       d.version, d.text_hash, d.outline_hash,
       bm25(chunk_fts, ${BM25_WEIGHTS.join(", ")}) AS score
  FROM chunk_fts
  JOIN chunks c ON c.chunk_id = chunk_fts.rowid
  JOIN docs d ON d.scope = c.scope AND d.doc_id = c.doc_id
 WHERE chunk_fts MATCH ?
   AND ${eligible}
 ORDER BY score, c.chunk_id
 LIMIT ?`;
  return { sql, filters: [...params, q.perQuery] };
}

/**
 * The condition on a docs row d (and scopeColumn, the scope column of d or of a chunk joined to it) that makes it
 * eligible for q: its scopes, tiers up to the maximum, optional kinds and folder, with their parameters in order. The
 * lexical lists and the semantic scan both take their documents by it, so they cannot disagree on who may be found.
 * The folder is matched against docs.source, the label the index was built with (folderCondition). Pure.
 */
function eligibleDocuments(
  scopeColumn: "c.scope" | "d.scope",
  q: CheckedSearch,
  windows: boolean,
): { sql: string; params: (string | number)[] } {
  const tiers = tiersUpTo(q.maxTier);
  const kindFilter = q.docKinds === undefined ? "" : `\n      AND d.doc_kind IN (${placeholders(q.docKinds.length)})`;
  const folder = q.folder === undefined ? null : folderCondition("d.source", q.folder, windows);
  return {
    sql: `${scopeColumn} IN (${placeholders(q.scopes.length)})
   AND d.tier IN (${placeholders(tiers.length)})${kindFilter}${folder === null ? "" : `\n      AND ${folder.sql}`}`,
    params: [...q.scopes, ...tiers, ...(q.docKinds ?? []), ...(folder?.params ?? [])],
  };
}

function candidateOf(row: Record<string, unknown>): Candidate {
  return {
    chunkId: Number(row.chunk_id),
    scope: String(row.scope),
    docId: String(row.doc_id),
    ordinal: Number(row.ordinal),
    start: Number(row.start_byte),
    end: Number(row.end_byte),
    section: Number(row.section),
    version: String(row.version),
    textHash: String(row.text_hash),
    outlineHash: String(row.outline_hash),
  };
}

/** The semantic scan's answer, inside the index snapshot: the chunks nearest the query vector as candidates, or why not. */
type SemanticRead = { applied: true; candidates: Candidate[] } | { applied: false; reason: string };

/**
 * The semantic rank list, run by readIndex's snapshot beside the lexical ones: score the vectors of the documents the
 * search may see (the same eligibility as the lexical lists, indexed documents only) against the query vector, keep
 * the best q.perQuery chunks, and map each to its Candidate through chunks and docs in this same snapshot, so that the
 * verification that follows treats them as it treats a lexical candidate. A chunk the index no longer holds is left
 * out. Not applied, with the reason, when the vectors cannot be used (scanVectors); writes nothing and never creates
 * vectors.db.
 */
function readSemantic(
  db: DatabaseSync,
  ctx: CallContext,
  q: CheckedSearch,
  semantic: { model: string; passage: string; vector: Float32Array },
): SemanticRead {
  const { sql, params } = eligibleDocuments("d.scope", q, onWindows(ctx));
  const eligible = new Map<string, VectorKey>();
  for (const row of db
    .prepare(
      `SELECT d.scope, d.doc_id, d.text_hash, d.outline_hash, d.title, d.source, d.chunks FROM docs d
        WHERE d.status = 'indexed' AND ${sql}`,
    )
    .all(...params)) {
    eligible.set(eligibleKey(String(row.scope), String(row.doc_id)), {
      textHash: String(row.text_hash),
      outlineHash: String(row.outline_hash),
      title: String(row.title),
      source: String(row.source),
      chunks: Number(row.chunks),
    });
  }
  const scanned = scanVectors(ctx, { ...semantic, limit: q.perQuery, eligible });
  if (!scanned.applied) return scanned;
  const chunk = db.prepare(
    `SELECT c.chunk_id, c.scope, c.doc_id, c.ordinal, c.start_byte, c.end_byte, c.section,
            d.version, d.text_hash, d.outline_hash
       FROM chunks c JOIN docs d ON d.scope = c.scope AND d.doc_id = c.doc_id
      WHERE c.scope = ? AND c.doc_id = ? AND c.ordinal = ?`,
  );
  const candidates = scanned.chunks.flatMap(({ scope, docId, ordinal }) => {
    const row = chunk.get(scope, docId, ordinal);
    return row === undefined ? [] : [candidateOf(row)];
  });
  return { applied: true, candidates };
}

// ---------------------------------------------------------------------------
// Reciprocal rank fusion
// ---------------------------------------------------------------------------

/** An index candidate and its fused score. */
type Fused = { candidate: Candidate; score: number; matchedQueries: number[]; titleMatch?: true; semantic?: true };

/**
 * Fuse each chunk's 1 / (60 + rank) contributions, using one-based ranks.
 * Repeated subqueries contribute separately. The semantic list, when there is one, contributes as a lexical list does,
 * but is no subquery: it adds nothing to matchedQueries, and marks the chunks it ranked. Return a new array of at
 * most 450 candidates, highest score first, with ties by scope, doc ID, and ordinal.
 *
 * Sort the ranks before adding: floating-point addition is order-dependent,
 * and equal rank multisets must produce exactly equal scores. Pure.
 */
function fuse(lists: readonly Candidate[][], semantic: readonly Candidate[] = []): Fused[] {
  const ranks = new Map<number, { candidate: Candidate; ranks: number[]; matchedQueries: number[]; semantic?: true }>();
  for (const [queryIndex, list] of lists.entries()) {
    list.forEach((candidate, i) => {
      const entry = ranks.get(candidate.chunkId);
      if (entry === undefined) {
        ranks.set(candidate.chunkId, { candidate, ranks: [i + 1], matchedQueries: [queryIndex] });
      } else {
        entry.ranks.push(i + 1);
        entry.matchedQueries.push(queryIndex);
      }
    });
  }
  semantic.forEach((candidate, i) => {
    const entry = ranks.get(candidate.chunkId);
    if (entry === undefined) {
      ranks.set(candidate.chunkId, { candidate, ranks: [i + 1], matchedQueries: [], semantic: true });
    } else {
      entry.ranks.push(i + 1);
      entry.semantic = true;
    }
  });
  const fused: Fused[] = [];
  for (const { candidate, ranks: r, matchedQueries, semantic: found } of ranks.values()) {
    const score = rrfScore(r);
    fused.push({ candidate, score, matchedQueries, ...(found ? { semantic: true as const } : {}) });
  }
  return fused.sort(compareFused);
}

/**
 * Sort by descending score, then ascending scope, doc ID, and ordinal.
 * The IDs are ASCII, so JS string order matches SQLite byte order.
 */
function compareFused(a: Fused, b: Fused): number {
  if (a.score !== b.score) return b.score - a.score;
  const x = a.candidate;
  const y = b.candidate;
  if (x.scope !== y.scope) return x.scope < y.scope ? -1 : 1;
  if (x.docId !== y.docId) return x.docId < y.docId ? -1 : 1;
  return x.ordinal - y.ordinal;
}

// ---------------------------------------------------------------------------
// Candidate verification
// ---------------------------------------------------------------------------

/**
 * Document in the requesting state view with its current text and outline
 * hashes and extractor.
 */
type StateDoc = {
  tier: Tier;
  docKind: DocKind;
  title: string;
  source: string;
  deleted: boolean;
  currentVersion: string | null;
  textHash: string | null;
  outlineHash: string | null;
  extractor: string | null;
};

/** Verified candidate with fused score and pinned display metadata and hashes. */
type Kept = Fused & { doc: StateDoc & { textHash: string; outlineHash: string } };

type TitleFallback = Omit<Kept, "candidate"> & {
  candidate: Omit<Candidate, "ordinal" | "start" | "end" | "section">;
};

/** Verified candidates, the state cursor and its journal, and title matches awaiting their first chunk. */
type Checked = { cursor: IndexSnapshot; journalId: string; kept: Kept[]; titleFallbacks: TitleFallback[] };

/**
 * Use one caught-up state transaction for the cursor and all candidates.
 * Keep verified candidates in fused order for deduplication and backfill.
 * Cache lookups by document. Require a visible, nondeleted current version,
 * matching version and both hashes, and any requested kind and folder. Checking
 * hashes also rejects an older blob pair that reused the same version ID.
 *
 * Recheck allowed scopes, kinds and folder as well as SQL filtering: a kind or a
 * label (source) can change without a new version, and a behind index still
 * filtered by the old ones. The tier view already enforces tier visibility.
 * Rejected candidates do not count as dropped. Document mode's title lookup
 * applies scopes, kinds and folder in its SQL, before its row limit. Pin
 * title-match versions and hashes and read their blobs after commit.
 * Catching up writes state.db. Throw Busy on lock timeout or InternalError
 * if the projection left no cursor.
 */
function checkAgainstState(ctx: CallContext, q: CheckedSearch, fused: readonly Fused[]): Checked {
  return readState(ctx, (state) => {
    const head = readCursor(state);
    if (head === null) throw new InternalError("the projector left no cursor in state.db");
    const cursor: IndexSnapshot = { seq: head.seq };
    const journalId = head.journalId;
    const lookup = documentLookup(state, q.maxTier);
    const allowedScopes = new Set(q.scopes);
    const allowedKinds = q.docKinds === undefined ? null : new Set<string>(q.docKinds);
    const docs = new Map<string, StateDoc | null>();
    const kept: Kept[] = [];
    const titleFallbacks: TitleFallback[] = [];
    for (const item of fused) {
      const { candidate } = item;
      if (!allowedScopes.has(candidate.scope)) continue;
      const key = `${candidate.scope}\u0000${candidate.docId}`;
      let doc = docs.get(key);
      if (doc === undefined) {
        doc = lookup(candidate.scope, candidate.docId);
        docs.set(key, doc);
      }
      if (doc === null || doc.deleted) continue;
      if (doc.currentVersion !== candidate.version) continue;
      if (doc.textHash !== candidate.textHash || doc.outlineHash !== candidate.outlineHash) continue;
      if (allowedKinds !== null && !allowedKinds.has(doc.docKind)) continue;
      if (q.folder !== undefined && !isUnderFolder(doc.source, q.folder, onWindows(ctx))) continue;
      kept.push({
        ...item,
        doc: { ...doc, textHash: doc.textHash, outlineHash: doc.outlineHash },
        ...(q.group === "document" && q.titles.includes(normalizeTitle(doc.title))
          ? { titleMatch: true as const }
          : {}),
      });
    }
    if (q.group === "document" && q.titles.some(Boolean)) {
      // Prefer ordered title matches within the candidate cap. Only non-ASCII
      // queries need the extra compatibility and case checks.
      const patterns = q.titles.filter(Boolean).map((title) => `%${title.split(" ").join("%")}%`);
      const likeSql = patterns.map(() => "lower(title) LIKE ?").join(" OR ");
      const includeNonAscii = q.titles.some((title) => /[^ -~]/u.test(title));
      const folder = q.folder === undefined ? null : folderCondition("source", q.folder, onWindows(ctx));
      const rows = state
        .prepare(
          `SELECT scope, doc_id, title FROM documents WHERE max_tier = ? AND deleted = 0
         AND scope IN (${placeholders(q.scopes.length)})
         ${q.docKinds === undefined ? "" : `AND doc_kind IN (${placeholders(q.docKinds.length)})`}
         ${folder === null ? "" : `AND ${folder.sql}`}
         AND (${likeSql}${includeNonAscii ? " OR title GLOB '*[^ -~]*'" : ""})
         ORDER BY (${likeSql}) DESC, scope, doc_id LIMIT ?`,
        )
        .all(
          q.maxTier,
          ...q.scopes,
          ...(q.docKinds ?? []),
          ...(folder?.params ?? []),
          ...patterns,
          ...patterns,
          SEARCH_MAX_QUERIES * SEARCH_PER_QUERY,
        );
      for (const row of rows) {
        if (!q.titles.includes(normalizeTitle(String(row.title)))) continue;
        const scope = String(row.scope);
        const docId = String(row.doc_id);
        const existing = kept.filter((item) => item.candidate.scope === scope && item.candidate.docId === docId);
        if (existing.length > 0) {
          for (const item of existing) item.titleMatch = true;
          continue;
        }
        const doc = lookup(scope, docId);
        if (!doc?.currentVersion || !doc.textHash || !doc.outlineHash) continue;
        // Even without an FTS candidate, use the current version's first chunk and
        // read it later using hashes from this snapshot.
        const textHash = doc.textHash;
        const outlineHash = doc.outlineHash;
        titleFallbacks.push({
          candidate: { chunkId: -1, scope, docId, version: doc.currentVersion, textHash, outlineHash },
          doc: { ...doc, textHash, outlineHash },
          score: 0,
          matchedQueries: q.titles.flatMap((title, i) => (title === normalizeTitle(doc.title) ? [i] : [])),
          titleMatch: true,
        });
      }
    }
    return { cursor, journalId, kept, titleFallbacks };
  });
}

function reservePerQuery(kept: readonly Kept[], queryCount: number, slots: number): Kept[] {
  if (kept.length <= SEARCH_CANDIDATES) return [...kept];
  const exclusive = Array.from({ length: queryCount }, () => [] as Kept[]);
  for (const item of kept) {
    const [query] = item.matchedQueries;
    if (query !== undefined && item.matchedQueries.length === 1) exclusive[query]?.push(item);
  }
  const pool = new Set<Kept>();
  for (let rank = 0; rank < slots && pool.size < SEARCH_CANDIDATES; rank++) {
    for (const list of exclusive) {
      const item = list[rank];
      if (item !== undefined) pool.add(item);
      if (pool.size === SEARCH_CANDIDATES) break;
    }
  }
  for (const item of kept) {
    if (pool.size === SEARCH_CANDIDATES) break;
    pool.add(item);
  }
  return [...kept.filter((item) => pool.has(item)), ...kept.filter((item) => !pool.has(item))];
}

/**
 * Read the first nonblank chunk of a title match by pinned hash after commit.
 * Skip unreadable documents and documents without such a chunk.
 */
function readTitleFallbacks(ctx: CallContext, fallbacks: readonly TitleFallback[]): Kept[] {
  const { blobs } = ctx.paths;
  const host = ctx.observers?.host;
  return fallbacks.flatMap((fallback) => {
    const { textHash, outlineHash } = fallback.candidate;
    const first = attempt(() =>
      firstDocumentChunk(
        readBlob(blobs, textHash, host),
        parseOutline(decodeStrict(readBlob(blobs, outlineHash, host))),
      ),
    );
    return first ? [{ ...fallback, candidate: { ...fallback.candidate, ...first } }] : [];
  });
}

/**
 * Read one document in the requested view by scope and ID in the projection
 * transaction. Return null if absent, or null version fields if the version
 * is absent. LEFT JOIN preserves the document row so verification can reject
 * a missing version explicitly.
 */
function documentLookup(state: DatabaseSync, maxTier: Tier): (scope: string, docId: string) => StateDoc | null {
  const statement = state.prepare(
    `SELECT d.tier, d.doc_kind, d.title, d.source, d.deleted, d.current_version, v.text_hash, v.outline_hash, v.extractor
       FROM documents d
       LEFT JOIN versions v ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id
                           AND v.version = d.current_version
      WHERE d.max_tier = ? AND d.scope = ? AND d.doc_id = ?`,
  );
  return (scope, docId) => {
    const row = statement.get(maxTier, scope, docId);
    if (row === undefined) return null;
    return {
      tier: row.tier as Tier,
      docKind: row.doc_kind as DocKind,
      title: String(row.title),
      source: String(row.source),
      deleted: Number(row.deleted) !== 0,
      currentVersion: row.current_version === null ? null : String(row.current_version),
      textHash: row.text_hash === null ? null : String(row.text_hash),
      outlineHash: row.outline_hash === null ? null : String(row.outline_hash),
      extractor: row.extractor === null ? null : String(row.extractor),
    };
  };
}

// ---------------------------------------------------------------------------
// Text, deduplication, and excerpts
// ---------------------------------------------------------------------------

/**
 * Read each verified chunk and its outline using the hashes pinned in state.
 * Do not look up the version again: that could mix snapshots. Decode the
 * exact UTF-8 byte interval, compute headings and page ranges, and copy
 * the heading path for each result.
 *
 * Cache blob reads, outline parses, and heading paths within this search,
 * including failures. The process-wide cache can reuse verified blob content
 * and derived data while its file stamp matches.
 *
 * Count expected blob, decoding, outline, or range errors as dropped chunks.
 * Propagate unexpected I/O and internal failures rather than hiding them as
 * missing hits. Valid UTF-8 decoded without dropping the BOM allows string
 * equality to stand in for byte equality. Collapse duplicate text, recording
 * distinct alternate documents in also. Read failures cannot count as copies.
 *
 * Passage hits and drops occupy slots; copies do not. Scan the leading
 * candidate window for alternate locations and continue beyond it if slots
 * remain. Document mode reads the entire fused set, counting drops outside
 * the cap too. Demote references and skip verified heading-only chunks.
 * Read-only blob I/O; no database access.
 */
function readHits(
  blobs: string,
  kept: readonly Kept[],
  limit: number,
  group?: "document",
  host?: Pick<Host, "storeIO">,
  titles: readonly string[] = [],
): { hits: SearchHit[]; dropped: number; droppedSlots: number[] } {
  const texts = new Map<string, CachedBlob | null>();
  const outlines = new Map<string, Outline | null>();
  const headings = new Map<string, string[] | null>();
  const pdfTitleMatches = new Map<string, boolean>();
  const titleQueries = new Set(titles.filter(Boolean));
  /**
   * Text maps to the retained chunk and document IDs already counted as copies,
   * including its own document.
   */
  const seen = new Map<string, { hit: SearchHit; docs: Set<string> }>();
  const hits: SearchHit[] = [];
  const droppedSlots: number[] = [];
  let dropped = 0;
  const outlineOf = (doc: Kept["doc"]) =>
    remember(outlines, doc.outlineHash, () => cachedOutline(cachedBlob(blobs, doc.outlineHash, host)));
  const pathOf = ({ candidate, doc }: Kept) => {
    const outline = outlineOf(doc);
    return outline === null
      ? null
      : remember(headings, `${doc.outlineHash} ${candidate.section}`, () => headingPath(outline, candidate.section));
  };
  function* candidates() {
    const references: Kept[] = [];
    for (const item of kept) {
      if (pathOf(item)?.some(isReferenceHeading)) references.push(item);
      else yield item;
    }
    yield* references;
  }
  let checked = 0;
  for (const item of candidates()) {
    const { candidate, score, doc, matchedQueries } = item;
    const full = group === undefined && hits.length + dropped >= limit;
    if (full && checked >= SEARCH_CANDIDATES) break;
    const blob = remember(texts, doc.textHash, () => cachedBlob(blobs, doc.textHash, host));
    const text = blob?.bytes ?? null;
    const path = pathOf(item);
    const body = text === null ? null : attempt(() => sliceText(text, candidate.start, candidate.end));
    const title = path?.at(-1);
    if (body !== null && title !== undefined && isOnlyHeading(body, title)) continue;
    checked++;
    if (text === null || path === null || body === null) {
      if (!full) {
        droppedSlots.push(hits.length + dropped);
        dropped++;
      }
      continue;
    }
    const docKey = `${candidate.scope}\u0000${candidate.docId}`;
    const first = seen.get(body);
    if (first !== undefined) {
      if (first.docs.has(docKey)) continue;
      first.docs.add(docKey);
      if (group === undefined) {
        const also = first.hit.also ?? [];
        if (also.length < SEARCH_MAX_ALSO) first.hit.also = [...also, { docId: candidate.docId, source: doc.source }];
        continue;
      }
      // Share passage text, but keep each document's location. Whole-document
      // copies are merged later by version, not merely by shared text.
    }
    if (full) continue;
    const hit: SearchHit = {
      docId: candidate.docId,
      version: candidate.version,
      scope: candidate.scope,
      tier: doc.tier,
      docKind: doc.docKind,
      title: doc.title,
      source: doc.source,
      ordinal: candidate.ordinal,
      section: candidate.section,
      start: candidate.start,
      end: candidate.end,
      headings: [...path],
      text: first?.hit.text ?? body,
      score,
      matchedQueries,
      ...(item.titleMatch && normalizeTitle(doc.title) !== "" ? { titleMatch: true as const } : {}),
      ...(item.semantic ? { semantic: true as const } : {}),
    };
    if (blob !== null && hasPages(doc.extractor)) {
      const feeds = cachedBreaks(blob);
      hit.pages = pagesOf(text, feeds, candidate.start, candidate.end);
      if (group === "document") {
        let titleMatch = pdfTitleMatches.get(doc.textHash);
        if (titleMatch === undefined) {
          titleMatch = matchesPdfFirstPageTitle(text, feeds[0] ?? text.byteLength, titleQueries);
          pdfTitleMatches.set(doc.textHash, titleMatch);
        }
        if (titleMatch) hit.titleMatch = true;
      }
    }
    if (first === undefined) seen.set(body, { hit, docs: new Set([docKey]) });
    if (group === undefined) {
      hitSources.set(hit, {
        blobs,
        textHash: doc.textHash,
        outlineHash: doc.outlineHash,
        paged: hasPages(doc.extractor),
        ...(host === undefined ? {} : { host }),
      });
    }
    hits.push(hit);
  }
  if (group === undefined) return { hits, dropped, droppedSlots };
  const documents = new Map<string, SearchHit>();
  for (const hit of hits) {
    const key = `${hit.scope}\u0000${hit.docId}`;
    const first = documents.get(key);
    if (first === undefined) documents.set(key, { ...hit, chunks: 1 });
    else {
      first.chunks = (first.chunks ?? 0) + 1;
      first.matchedQueries = [...new Set([...first.matchedQueries, ...hit.matchedQueries])].sort((a, b) => a - b);
      if (hit.semantic) first.semantic = true;
    }
  }
  const versions = new Map<string, SearchHit>();
  for (const hit of [...documents.values()].sort((a, b) => Number(!!b.titleMatch) - Number(!!a.titleMatch))) {
    // Version hashes the source, text, outline, and extractor. Equal versions
    // identify byte-identical whole-document copies.
    const first = versions.get(hit.version);
    if (first === undefined) versions.set(hit.version, hit);
    else {
      const also = first.also ?? [];
      if (also.length < SEARCH_MAX_ALSO) first.also = [...also, { docId: hit.docId, source: hit.source }];
    }
  }
  return { hits: [...versions.values()].slice(0, limit), dropped, droppedSlots };
}

/**
 * Check only the first 20 nonblank lines to avoid mistaking body or abstract
 * text for a title. Join at most four lines to support wrapped titles.
 */
const PDF_TITLE_MAX_LINES = 20;
const PDF_TITLE_MAX_WRAP = 4;

/**
 * Check the first PDF page only for existing candidates. Supplemental
 * retrieval uses stored titles and needs no new index format.
 */
function matchesPdfFirstPageTitle(text: Uint8Array, pageEnd: number, queries: ReadonlySet<string>): boolean {
  if (queries.size === 0) return false;
  const lines = decodeStrict(text.subarray(0, pageEnd))
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, PDF_TITLE_MAX_LINES);
  for (let start = 0; start < lines.length; start++) {
    for (let length = 1; length <= PDF_TITLE_MAX_WRAP && start + length <= lines.length; length++) {
      const title = normalizeTitle(lines.slice(start, start + length).join(" "));
      if (title !== "" && queries.has(title)) return true;
    }
  }
  return false;
}

/** Demote only explicit bibliography headings, not incidental mentions in text. */
function isReferenceHeading(title: string): boolean {
  return /^(?:(?:[\d.]+|[A-Z])\.?\s+)?(?:references|bibliography|works cited|literature cited|参考文献)$/iu.test(
    title.trim().replace(/[:：]$/u, ""),
  );
}

/**
 * Skip only when the outline and full chunk confirm that it contains just
 * the heading. Keep short body text.
 */
function isOnlyHeading(body: string, title: string): boolean {
  const line = body.trim();
  return !/[\r\n]/u.test(line) && line.replace(/^#{1,6}\s+/u, "").replace(/\s+#+$/u, "") === title.trim();
}

/** Bound the blob cache by estimated bytes and by item count to limit overhead for small files. */
const BLOB_CACHE_BYTES = 64 * 1024 * 1024;
const BLOB_CACHE_ENTRIES = 128;

/**
 * Cached verified bytes keyed by store directory and hash, with the file stamp
 * from before the read. Lazily cache outline and page breaks and charge their
 * estimated bytes toward cost.
 */
type CachedBlob = { key: string; stamp: string; bytes: Uint8Array; outline?: Outline; breaks?: number[]; cost: number };

// Use Map insertion order for LRU: reinsert on hit and evict from the oldest end.
const blobCache = new Map<string, CachedBlob>();
let blobCacheBytes = 0;

/**
 * Read or reuse a verified, content-addressed blob. Check file identity, size,
 * mtime, and ctime before reuse. If missing, replaced, or changed, read again
 * through readBlob so normal errors and observers still apply. Include the blob
 * directory in the key to isolate stores. Do not cache failures. Propagate
 * read errors and evict old cache entries as needed.
 */
function cachedBlob(blobs: string, hash: string, host?: Pick<Host, "storeIO">): CachedBlob {
  const key = `${blobs}\u0000${hash}`;
  const stamp = fileStamp(blobs, hash);
  const known = blobCache.get(key);
  if (known !== undefined) {
    blobCache.delete(key);
    if (stamp !== null && known.stamp === stamp) {
      blobCache.set(key, known);
      return known;
    }
    blobCacheBytes -= known.cost;
  }
  const bytes = readBlob(blobs, hash, host);
  const entry: CachedBlob = { key, stamp: stamp ?? "", bytes, cost: bytes.byteLength };
  if (stamp !== null && entry.cost <= BLOB_CACHE_BYTES && fileStamp(blobs, hash) === stamp) {
    blobCache.set(key, entry);
    blobCacheBytes += entry.cost;
    evictBlobs();
  }
  return entry;
}

/**
 * Return the cached outline, or strictly decode and parse it on first use.
 * Account for its bytes. Throw NotUtf8 or InvalidEvent without caching the failure.
 */
function cachedOutline(entry: CachedBlob): Outline {
  if (entry.outline === undefined) {
    entry.outline = parseOutline(decodeStrict(entry.bytes));
    charge(entry, entry.bytes.byteLength);
  }
  return entry.outline;
}

/** Compute and cache the PDF's page-break offsets on first use. */
function cachedBreaks(entry: CachedBlob): number[] {
  if (entry.breaks === undefined) {
    entry.breaks = pageBreaks(entry.bytes);
    charge(entry, entry.breaks.length * 8);
  }
  return entry.breaks;
}

/** Charge extra bytes to this entry. If still cached, update the total and evict as needed. */
function charge(entry: CachedBlob, extra: number): void {
  entry.cost += extra;
  if (blobCache.get(entry.key) !== entry) return;
  blobCacheBytes += extra;
  evictBlobs();
}

/** Evict least-recently used entries until both byte and item limits are met. */
function evictBlobs(): void {
  for (const [key, entry] of blobCache) {
    if (blobCacheBytes <= BLOB_CACHE_BYTES && blobCache.size <= BLOB_CACHE_ENTRIES) return;
    blobCache.delete(key);
    blobCacheBytes -= entry.cost;
  }
}

/**
 * Read the blob's file identity and times. Return null on lstat failure or
 * a nonregular file so readBlob can report the usual error.
 */
function fileStamp(blobs: string, hash: string): string | null {
  try {
    const stats = lstatSync(blobPath(blobs, hash), { bigint: true, throwIfNoEntry: false });
    return stats?.isFile() ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}` : null;
  } catch {
    return null;
  }
}

/** Notify onBlobRead, then read and hash-check the blob. */
function readBlob(blobs: string, hash: string, host?: Pick<Host, "storeIO">): Uint8Array {
  host?.storeIO?.onBlobRead?.(hash);
  return getBlob(blobs, hash);
}

/**
 * Strictly decode the half-open byte range. Throw NotACharBoundary for an
 * invalid range or split character, or NotUtf8 for invalid bytes.
 */
function sliceText(text: Uint8Array, start: number, end: number): string {
  checkCharRange(text, start, end);
  return decodeStrict(text.subarray(start, end));
}

/**
 * Compute once per key and cache null for expected read errors so this search
 * does not retry. Propagate unexpected errors.
 */
function remember<T>(cache: Map<string, T | null>, key: string, compute: () => T): T | null {
  const known = cache.get(key);
  if (known !== undefined) return known;
  const value = attempt(compute);
  cache.set(key, value);
  return value;
}

/**
 * Run fn; turn expected StoreErrors (the content cannot be used) into null and propagate other errors, StorageFailed
 * among them: a blob the file system will not give is the store's failure, not a missing hit.
 */
function attempt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (error) {
    if (error instanceof StoreError && error.code !== "StorageFailed") return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Widening leading passages
// ---------------------------------------------------------------------------

/**
 * Largest range, in UTF-8 bytes, a single hit is widened to: three maximal chunks. Widening to the physical pages a
 * hit spans is used only when those pages fit, and widening to neighbouring chunks keeps only the neighbours that fit
 * (chunkWindow), so a widened hit never exceeds it in any document, whatever blank stretches lie between chunks. A
 * page is preferred because tables and formulas fit in it, but it must not cost more than the neighbour fallback.
 * Tied to the chunk size rather than to one library's page sizes so it carries to other libraries and follows a
 * change of CHUNK_MAX_BYTES. Joining overlapping widened hits of one document can exceed it, but never exceeds the
 * sum of the ranges joined.
 */
export const WIDEN_MAX_BYTES = 3 * CHUNK_MAX_BYTES;

/**
 * The text returned for a widened passage, or a pointer to the passage that carries it.
 *
 * A carrier says how it was widened (by: "page" to the physical PDF pages its chunk spans, "chunks" to its chunk
 * plus the neighbouring chunks that fit), the half-open byte range its text covers (character boundaries, always
 * containing the hit's own range, and joined with the ranges of later hits that point to it), the first and last
 * ordinals of the chunks overlapping that range, its physical pages for PDFs, and the decoded text.
 *
 * A pointer carries `in`: the index, in the list of hits, of the carrier whose text contains this entry's whole
 * matched range. by is present when this hit was widened itself and its range joined the carrier's; it is absent for
 * a later hit or location that was not widened but lies inside an earlier carrier's text.
 */
export type HitContext =
  | { by: "page" | "chunks"; start: number; end: number; chunks: [number, number]; pages?: PageSpan; text: string }
  | { by?: "page" | "chunks"; in: number };

/** Blobs a passage hit was read from, so widenHits can read the same pinned version after the search returned. */
type HitSource = { blobs: string; textHash: string; outlineHash: string; paged: boolean; host?: Pick<Host, "storeIO"> };

// Keyed by the hit object storeSearch returned. A caller that copies hits loses the entry, and widenHits returns the
// copy unwidened (startLibrarySearch documents this; a test pins it).
const hitSources = new WeakMap<SearchHit, HitSource>();

/**
 * Widen passage hits returned by storeSearch, in the order given (the caller passes the leading hits it will show).
 *
 * Each hit is widened to the physical pages its chunk spans when the document is a PDF conversion and that range is
 * at most WIDEN_MAX_BYTES, otherwise to its chunk plus one chunk on each side, leaving out a neighbour whose span
 * would exceed WIDEN_MAX_BYTES (chunkWindow). Chunk boundaries come from chunkDocument over the hit version's own
 * text and outline, the rule the indexer uses, and the hit's chunk is found by ordinal and range. Widened ranges of
 * the same document that overlap or share an endpoint are joined: the earliest hit of the group carries the text,
 * the others point to it. A carrier whose final range equals its own matched range gets no context.
 *
 * Returns one entry per hit: a HitContext, or undefined for a hit that was not returned by storeSearch in passage
 * mode, whose blobs cannot be read or parsed, whose chunk is not in the recomputed chunk list, or whose range did not
 * grow. Never changes or reorders the hits. Reads blobs by the hashes pinned during the search, through the process
 * blob cache; it needs no store handle or lock, because blobs are content-addressed and never removed. Widening is
 * an addition to hits whose text was already read, so a blob that cannot be used (missing, corrupt, not UTF-8, an
 * outline that does not fit) or a system error from the file access (EACCES, EIO) leaves that hit unwidened instead
 * of failing the search; any other error propagates, such as a bug in this path or a failed assertion in a
 * Host.storeIO observer.
 */
export function widenHits(hits: readonly SearchHit[]): (HitContext | undefined)[] {
  const loaded = new Map<string, WidenSource | null>();
  const ranges = hits.map((hit) => {
    const source = hitSources.get(hit);
    if (source === undefined) return null;
    const key = `${source.textHash} ${source.outlineHash}`;
    let doc = loaded.get(key);
    if (doc === undefined) {
      doc = besideTheSearch(() => widenSource(source));
      loaded.set(key, doc);
    }
    if (doc === null) return null;
    const range = widenRange(doc, hit);
    return range === null ? null : { ...range, doc, key: `${hit.scope}\u0000${hit.docId}\u0000${key}` };
  });

  // Join overlapping or touching ranges per document. Groups stay pairwise apart, so one pass suffices: a new range
  // absorbs every group it touches, and their union cannot touch a group that none of them touched.
  type Group = { key: string; start: number; end: number; members: number[] };
  let groups: Group[] = [];
  ranges.forEach((range, index) => {
    if (range === null) return;
    const touched = groups.filter((g) => g.key === range.key && g.start <= range.end && range.start <= g.end);
    groups = groups.filter((g) => !touched.includes(g));
    groups.push({
      key: range.key,
      start: Math.min(range.start, ...touched.map((g) => g.start)),
      end: Math.max(range.end, ...touched.map((g) => g.end)),
      members: [...touched.flatMap((g) => g.members), index].sort((a, b) => a - b),
    });
  });

  const contexts: (HitContext | undefined)[] = hits.map(() => undefined);
  for (const group of groups) {
    const [carrier, ...followers] = group.members;
    const range = carrier === undefined ? null : ranges[carrier];
    const hit = carrier === undefined ? undefined : hits[carrier];
    if (carrier === undefined || range === null || range === undefined || hit === undefined) continue;
    // A range that did not grow would only repeat the hit's own locators.
    if (group.start === hit.start && group.end === hit.end) continue;
    const { bytes, chunks, breaks } = range.doc;
    const text = besideTheSearch(() => decodeStrict(bytes.subarray(group.start, group.end)));
    if (text === null) continue;
    const ordinals = chunks.filter((chunk) => chunk.end > group.start && chunk.start < group.end);
    contexts[carrier] = {
      by: range.by,
      start: group.start,
      end: group.end,
      chunks: [ordinals[0]?.ordinal ?? hit.ordinal, ordinals.at(-1)?.ordinal ?? hit.ordinal],
      ...(breaks === null ? {} : { pages: pagesOf(bytes, breaks, group.start, group.end) }),
      text,
    };
    for (const follower of followers) {
      const by = ranges[follower]?.by;
      if (by !== undefined) contexts[follower] = { by, in: carrier };
    }
  }
  return contexts;
}

/**
 * StoreError codes that mean a hit's pinned blobs cannot be used for widening: the blob is missing or does not match
 * its hash, the stored text is not UTF-8, the stored outline does not parse or does not fit the text, or the file
 * system refused the blob (StorageFailed, such as EACCES from open or EIO from read).
 */
const UNUSABLE_BLOB_CODES: ReadonlySet<string> = new Set([
  "MissingBlob",
  "CorruptBlob",
  "NotUtf8",
  "InvalidEvent",
  "StorageFailed",
]);

/**
 * Run work that only adds to results already read; return null when it fails because the store's data cannot be used
 * (a StoreError with an UNUSABLE_BLOB_CODES code) or because the operating system refused a file access an observer
 * made (a system error, which carries a numeric errno and the name of the failed syscall).
 * Everything else propagates: Node's own argument and assertion errors (ERR_INVALID_ARG_TYPE, ERR_OUT_OF_RANGE,
 * ERR_ASSERTION) also carry a string code but no syscall, and they mean a bug in this path or in an observer.
 */
function besideTheSearch<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (error) {
    if (error instanceof StoreError && UNUSABLE_BLOB_CODES.has(error.code)) return null;
    if (isSystemError(error)) return null;
    throw error;
  }
}

/** Whether error is a system error from libuv (file access): it has a numeric errno and a syscall name. */
function isSystemError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { errno, syscall } = error as NodeJS.ErrnoException;
  return typeof errno === "number" && typeof syscall === "string";
}

/** A hit version's text, recomputed chunk list, and page breaks (null for documents without pages). */
type WidenSource = { bytes: Uint8Array; chunks: Chunk[]; breaks: number[] | null };

/**
 * Read a hit's pinned text and outline through the blob cache and chunk them. Throws the StoreErrors of the blob
 * read, strict decoding, outline parsing and chunkDocument's outline check, system errors of the read, and whatever
 * Host.storeIO.onBlobRead throws.
 */
function widenSource(source: HitSource): WidenSource {
  const text = cachedBlob(source.blobs, source.textHash, source.host);
  const outline = cachedOutline(cachedBlob(source.blobs, source.outlineHash, source.host));
  return {
    bytes: text.bytes,
    chunks: chunkDocument(text.bytes, outline),
    breaks: source.paged ? cachedBreaks(text) : null,
  };
}

/**
 * The widened range of one hit, before joining: its pages when they fit WIDEN_MAX_BYTES, else its chunk and the
 * neighbours chunkWindow keeps within WIDEN_MAX_BYTES. The page range is joined with the hit's own range, because a
 * chunk may begin with the previous page's form feed. Page boundaries come only from pages.ts. Returns null when the
 * page range does not fit and the chunk is not in chunks. Pure.
 */
function widenRange(
  doc: WidenSource,
  hit: Pick<SearchHit, "ordinal" | "start" | "end">,
): { by: "page" | "chunks"; start: number; end: number } | null {
  const { bytes, chunks, breaks } = doc;
  if (breaks !== null) {
    const [firstPage, lastPage] = pagesOf(bytes, breaks, hit.start, hit.end);
    const first = pageBounds(bytes, breaks, firstPage);
    const last = pageBounds(bytes, breaks, lastPage);
    if (first !== null && last !== null) {
      const start = Math.min(first.start, hit.start);
      const end = Math.max(last.end, hit.end);
      if (end - start <= WIDEN_MAX_BYTES) return { by: "page", start, end };
    }
  }
  const same = (chunk: Chunk | undefined) => chunk?.start === hit.start && chunk.end === hit.end;
  const at = same(chunks[hit.ordinal]) ? hit.ordinal : chunks.findIndex(same);
  if (at < 0) return null;
  const window = chunkWindow(chunks, at, 1, 1, WIDEN_MAX_BYTES);
  const before = chunks[window.first];
  const after = chunks[window.last];
  if (before === undefined || after === undefined) return null;
  return { by: "chunks", start: before.start, end: after.end };
}
