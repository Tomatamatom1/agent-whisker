// The index proposes candidates; state authorizes their return, and text is read by the blob hashes state pinned.

import { lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { blobPath, getBlob } from "./blobs.ts";
import { CHUNK_MAX_BYTES, type Chunk, chunkDocument, firstDocumentChunk, headingPath } from "./chunk.ts";
import type { CallContext } from "./context.ts";
import { placeholders } from "./db.ts";
import type { QuerySemantic } from "./embed.ts";
import { asArgumentCheck, InternalError, invalidArgument, StoreError } from "./errors.ts";
import {
  assessment,
  LOCAL_MIN,
  literalAbsence,
  type Resolution,
  resolve,
  unsupportedAlternatives,
  VECTOR_MIN,
} from "./evidence/graph.ts";
import { libraryAliases, libraryRecords } from "./evidence/library.ts";
import { conceptMatches, localSupport, parallelTerms, routeQuery, wantsDecision } from "./evidence/query.ts";
import { type Assessment, docAnchor } from "./evidence/types.ts";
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
  registerTitleKey,
  TITLE_KEY_SQL,
} from "./library-filters.ts";
import { chunkWindow } from "./library-read.ts";
import type { IndexSnapshot } from "./observers.ts";
import { type PageSpan, pageBounds, pageBreaks, pagesOf } from "./pages.ts";
import { rrfScore } from "./ranking.ts";
import type { DocKind } from "./reducers/library.ts";
import { readCursor } from "./replay.ts";
import { candidateDepth, resultLimit, SEARCH_CANDIDATES } from "./search-budget.ts";
import { readState } from "./state.ts";
import { checkQuery, keywordCoverage, libraryMatches, phrasesOnly } from "./tokenize.ts";
import { checkQueryObject, isPlainObject } from "./validation.ts";
import { KERNEL_MAX_DIMS } from "./vector-kernel.ts";
import { eligibleKey, keyOf, scanVectors, type VectorKey } from "./vectors.ts";

export { RRF_K } from "./ranking.ts";

/** The CLI and the MCP schema (maxItems) state this limit too. */
export const SEARCH_MAX_QUERIES = 8;

const SEARCH_MAX_ALSO = 3;
const TITLE_FALLBACK_LIMIT = 400;

/** Body terms, body pairs, heading terms, heading pairs. Evaluations import these to record the settings. */
export const BM25_WEIGHTS: readonly [number, number, number, number] = [1.0, 1.0, 2.0, 2.0];

export type SearchQuery = {
  scopes: readonly string[];
  maxTier: Tier;
  /** Searched independently and then fused. A blank or punctuation-only query has no rank list. */
  queries: readonly string[];
  intentQuestion?: string;
  /** Default 8 for passages and 20 for documents. */
  limit?: number;
  docKinds?: readonly DocKind[];
  /** Matched as the catalog matches folders (checkFolder), at any depth. */
  folder?: string;
  group?: "document";
  /** Passage evaluation only: reserve slots per query for its exclusive hits. */
  evalReservePerQuery?: number;
  deep?: boolean;
  /** false searches the index as it stands; stale then says whether it was behind the verified state. */
  syncIndex?: boolean;
  /** Absent: lexical only, and every byte of the result is what it was without the semantic stage. */
  semantic?: QuerySemantic;
};

/** The version and display metadata come from the verified state snapshot, because the index may be older. */
export type SearchHit = {
  docId: string;
  version: string;
  scope: string;
  tier: Tier;
  docKind: DocKind;
  title: string;
  /** Where the file is (relative to home or a project root, absolute elsewhere), or the title. */
  source: string;
  /** As chunkDocument numbers the version; readSection's chunk. */
  ordinal: number;
  /** Outline index for readSection, or -1 before the first heading and for text without sections. */
  section: number;
  /** Half-open UTF-8 byte range on character boundaries. */
  start: number;
  end: number;
  headings: string[];
  text: string;
  /** Sum of 1 / (60 + rank) across subqueries and the semantic list; at most 9/61. */
  score: number;
  /** Empty for a hit only the semantic list found. */
  matchedQueries: number[];
  /** Document mode: distinct candidate chunks in this document. */
  chunks?: number;
  /** The normalized full title matches a complete subquery. */
  titleMatch?: true;
  semantic?: true;
  /** Physical PDF pages, inclusive and starting at 1. */
  pages?: PageSpan;
  /** Other documents with byte-identical passage text, in retrieval order. */
  also?: SearchAlso[];
};

type SearchAlso = { docId: string; source: string };

/**
 * stale: valid but maybe incomplete, because the index is incompatible or behind the checked state.
 * dropped counts unreadable candidates. In passage mode they occupy slots without backfill; in document mode they
 * count even outside the limit. Rejected state candidates and duplicate copies are not drops.
 */
export type SearchResult = Assessment & {
  hits: SearchHit[];
  stale: boolean;
  dropped: number;
  semantic?: SemanticReport;
  moreCandidates?: true;
};

export type SemanticReport = { applied: true; candidates: number } | { applied: false; reason: string };

// Keep the internal slot list off the public result and let it expire with that result.
const localEvidence = new WeakSet<SearchResult>();
const ungrounded = new WeakSet<SearchHit>();
export function mayRerank(hit: SearchHit) {
  return !ungrounded.has(hit);
}
export function usesPrivateEvidence(result: SearchResult): boolean {
  return localEvidence.has(result);
}
const unreadableSlots = new WeakMap<SearchResult, { slots: readonly number[]; empty?: Assessment }>();

/** Re-limit the same snapshot without I/O; unreadable passages still occupy slots. */
export function limitSearchResult(result: SearchResult, limit: number): SearchResult {
  const unreadable = unreadableSlots.get(result);
  const slots = unreadable?.slots;
  const dropped = slots === undefined ? result.dropped : slots.filter((slot) => slot < limit).length;
  return {
    ...(result.confident === false && { confident: false }),
    ...(result.evidence && { evidence: result.evidence }),
    ...(limit === dropped && unreadable?.empty),
    hits: result.hits.slice(0, slots === undefined ? limit : limit - dropped),
    stale: result.stale,
    dropped,
    ...(result.moreCandidates && { moreCandidates: true }),
    ...(result.semantic === undefined ? {} : { semantic: result.semantic }),
  };
}

/**
 * The result is valid at the state snapshot, not against changes committed after it. Pass ctx from StoreHandle.run
 * with no active journal or state transaction. Busy from the sync is swallowed; Busy opening the index or reading
 * state is thrown. Catch-up may write the projection and index, never the journal or blobs.
 */
export function storeSearch(ctx: CallContext, query: SearchQuery): SearchResult {
  // Translate shared validation errors from InvalidEvent to InvalidArgument.
  const q = asArgumentCheck(() => checkSearchQuery(query));

  if (q.syncIndex) catchUpIndex(ctx);
  ctx.observers?.search?.afterSync?.();

  const asked = query.intentQuestion ? routeQuery([query.intentQuestion]) : undefined;
  const base = wantsDecision(asked) || asked?.intent === "presence" ? asked : routeQuery(query.queries);
  const route = base && libraryAliases(ctx, q, base);
  const ledger = route && libraryRecords(ctx, q, route);
  const resolved = route && resolve(ledger?.records ?? [], route);
  // A decision chain answers by itself. Otherwise passages naming the topic come first and the ordinary lists follow:
  // what the rules cannot recognize must stay findable.
  const chained = wantsDecision(route) && Boolean(resolved?.ranked.length);
  const concepts = route && route.intent !== "lookup" && !chained ? conceptMatches(route) : [];
  if (chained) {
    q.matches = [[]];
    q.titles = [];
  }
  const index = readIndex(ctx, (db) => ({
    ...readCandidates(db, q, onWindows(ctx), resolved, concepts),
    failed: hasFailed(db, q, onWindows(ctx)),
    semantic: q.semantic === undefined || "skipped" in q.semantic ? null : readSemantic(db, ctx, q, q.semantic),
  }));
  ctx.observers?.search?.afterIndexRead?.();

  const semantic = index.found?.semantic;
  const fused = fuse(index.found?.lists ?? [], semantic?.applied && !chained ? semantic.candidates : []);

  const checked = checkAgainstState(ctx, q, fused);
  ctx.observers?.search?.afterStateRead?.();

  const kept =
    q.evalReservePerQuery > 0 && q.matches.length > 1
      ? reservePerQuery(checked.kept, q.matches.length, q.evalReservePerQuery)
      : checked.kept;
  const { hits, dropped, droppedSlots } = readHits(
    ctx.paths.blobs,
    kept,
    checked.titleFallbacks,
    q.limit,
    q.group,
    ctx.observers?.host,
    q.titles,
  );

  const stale = index.staleAgainst(checked.cursor, checked.journalId);
  const report = semanticReport(q.semantic, semantic);
  const result: SearchResult = { hits, stale, dropped, ...(report === undefined ? {} : { semantic: report }) };
  const vector =
    semantic?.applied === true &&
    query.queries.every(
      (q) => /^(?:\p{Script=Han}{1,4}|[a-z]{2,})$/iu.test(q) && routeQuery([q])?.intent === "lookup",
    ) &&
    (!route || route.intent === "lookup") &&
    semantic.candidates.some(
      (c) =>
        (c.similarity ?? 0) >= VECTOR_MIN &&
        hits.some((h) => !h.matchedQueries.length && h.docId === c.docId && h.ordinal === c.ordinal),
    );
  if (resolved && ledger) {
    const changed = checked.cursor.seq !== ledger.head?.seq || checked.journalId !== ledger.head.journalId;
    if (changed && (resolved.chain.length || resolved.route.learned)) {
      // The chain may be out of date. Every hit was checked against the newer state.
      Object.assign(result, assessment(resolve([], base ?? resolved.route), [], false, true));
    } else {
      const mentions = hits.map((hit) => ({
        source: docAnchor(hit.docId, hit.version, hit.start, hit.end),
        text: [
          ...hit.headings,
          hit.text,
          ...(hit.titleMatch || q.titles.includes(normalizeTitle(hit.title)) ? [hit.title] : []),
        ].join("\n"),
      }));
      const direct = resolved.ranked.length > 0;
      const qualified = mentions.map((m, i) =>
        Boolean(hits[i]?.matchedQueries.length && localSupport(resolved.route, m.text) >= LOCAL_MIN),
      );
      const strong = qualified.includes(true);
      if (strong && !direct && !semantic?.applied)
        hits.forEach((hit, i) => {
          if (!qualified[i]) ungrounded.add(hit);
        });
      const split =
        !direct &&
        !strong &&
        parallelTerms(
          resolved.route,
          mentions.map((m) => m.text),
        );
      const supported =
        (direct && wantsDecision(resolved.route)) || (hits.length > 0 && (direct || strong || vector || split));
      if (split) resolved.missing.push("all terms in one passage");
      let coverage: { best: number; total: number } | undefined;
      if (supported && vector && !strong && !direct && !split) resolved.missing.push("lexical or concept support");
      if (!supported && resolved.route.intent === "lookup" && mentions.length) {
        const gap = keywordCoverage(
          resolved.route.topic,
          mentions.map((m) => m.text),
        );
        if (gap) coverage = { best: gap.best, total: gap.total };
        if (gap?.missing.length) resolved.missing = gap.missing.slice(0, 4);
      }
      Object.assign(
        result,
        assessment(
          resolved,
          mentions,
          supported,
          ledger.unreadable || stale || dropped > 0 || (!supported && index.found?.failed === true),
        ),
      );
      if (result.evidence && coverage) result.evidence.coverage = coverage;
      if (split || resolved.route.learned || resolved.chain.some((r) => r.tier !== "open")) localEvidence.add(result);
    }
  }
  if (!resolved && !hits.length)
    Object.assign(result, literalAbsence(query.queries, stale || dropped > 0 || index.found?.failed === true));
  if (!resolved && query.queries.length > 1) {
    const rejected = unsupportedAlternatives(
      query.queries,
      hits.filter((hit) => hit.matchedQueries.length).map((hit) => [...hit.headings, hit.text, hit.title].join("\n")),
      stale || dropped > 0 || index.found?.failed === true,
    );
    if (rejected?.evidence && vector) {
      rejected.evidence.status = "partial";
      rejected.evidence.missing = ["lexical or concept support"];
    }
    Object.assign(result, rejected);
  }
  if (index.found?.overflow) result.moreCandidates = true;
  if (q.group === undefined && droppedSlots.length)
    unreadableSlots.set(result, {
      slots: droppedSlots,
      ...(resolved && !result.evidence && { empty: assessment(resolved, [], false, true) }),
    });
  return result;
}

/** read is null when the scan did not run: the index was not usable or the query had no vector. */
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

const SEARCH_FIELDS: ReadonlySet<string> = new Set([
  "scopes",
  "maxTier",
  "queries",
  "intentQuestion",
  "limit",
  "docKinds",
  "folder",
  "group",
  "evalReservePerQuery",
  "deep",
  "syncIndex",
  "semantic",
]);

type CheckedSearch = {
  titles: string[];
  scopes: string[];
  maxTier: Tier;
  matches: ReturnType<typeof libraryMatches>[];
  limit: number;
  docKinds: DocKind[] | undefined;
  folder: string | undefined;
  group: "document" | undefined;
  evalReservePerQuery: number;
  perQuery: number;
  syncIndex: boolean;
  semantic: QuerySemantic | undefined;
};

export function checkSearchFields(fields: Record<string, unknown>) {
  const queries = fields.queries;
  if (!Array.isArray(queries) || queries.length < 1 || queries.length > SEARCH_MAX_QUERIES) {
    throw invalidArgument(`queries must be an array of 1 to ${SEARCH_MAX_QUERIES} strings`);
  }
  if (fields.group !== undefined && fields.group !== "document") throw invalidArgument('group must be "document"');
  const group: "document" | undefined = fields.group;
  const limit = resultLimit(fields.limit, group);
  const docKinds = checkDocKinds(fields.docKinds);
  const reserve = fields.evalReservePerQuery;
  if (reserve !== undefined) {
    if (typeof reserve !== "number" || !Number.isInteger(reserve) || reserve < 0 || reserve > SEARCH_CANDIDATES) {
      throw invalidArgument(`evalReservePerQuery must be an integer from 0 to ${SEARCH_CANDIDATES}`);
    }
    if (group !== undefined) throw invalidArgument("evalReservePerQuery is only available for passage search");
  }
  const perQuery = candidateDepth(fields.deep);
  return {
    queries,
    group,
    limit,
    docKinds,
    folder: checkFolder(fields.folder),
    evalReservePerQuery: reserve ?? 0,
    perQuery,
  };
}

function checkSearchQuery(query: unknown): CheckedSearch {
  const fields = checkQueryObject(query, SEARCH_FIELDS, "search");
  const scopes = checkScopes(fields.scopes);
  const maxTier = checkTier(fields.maxTier);
  const { queries, ...options } = checkSearchFields(fields);
  if (fields.intentQuestion !== undefined) checkQuery(fields.intentQuestion);
  const matches = Array.from(queries, libraryMatches);
  const syncIndex = fields.syncIndex === undefined ? true : fields.syncIndex;
  if (typeof syncIndex !== "boolean") throw invalidArgument("syncIndex must be a boolean");
  const semantic = checkSemantic(fields.semantic);
  return {
    scopes,
    maxTier,
    matches,
    ...options,
    syncIndex,
    semantic: semantic && phrasesOnly(queries) ? undefined : semantic,
    titles: queries.map(normalizeTitle),
  };
}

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
 * Busy is ignored because staleness is judged later from the actual cursors. Other failures propagate so that
 * corruption cannot look like an ordinary empty result.
 */
function catchUpIndex(ctx: CallContext): void {
  try {
    storeSyncIndex(ctx);
  } catch (error) {
    if (error instanceof StoreError && error.code === "Busy") return;
    throw error;
  }
}

type Candidate = {
  similarity?: number;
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
 * One list per query, empty for a query without tokens, so that list positions stay query indexes. Only placeholder
 * counts enter SQL text. Use all/get here: run() returns last_insert_rowid, which may exceed Number's safe range after
 * FTS5 writes. Chunk IDs and offsets are safe.
 */
function readCandidates(
  db: DatabaseSync,
  q: CheckedSearch,
  windows: boolean,
  resolved: Resolution | undefined,
  concepts: readonly string[],
) {
  const { sql, filters } = candidateSql(q, windows);
  const statement = db.prepare(sql);
  const extra = new Set<number>();
  const lists = q.matches.map((matches, query) => {
    const ranked = new Map<number, Candidate>();
    if (resolved?.ranked.length) {
      const entry =
        db.prepare(`SELECT c.chunk_id,c.scope,c.doc_id,c.ordinal,c.start_byte,c.end_byte,c.section,d.version,d.text_hash,d.outline_hash
       FROM chunks c JOIN docs d USING(scope,doc_id)
       WHERE c.scope=? AND c.doc_id=? AND d.version=? AND c.start_byte<=? AND c.end_byte>? ORDER BY c.ordinal LIMIT 1`);
      for (const { source, scope } of resolved.ranked) {
        if (!("doc" in source)) continue;
        const row = entry.get(scope, source.doc, source.version, source.start, source.start);
        if (row) ranked.set(Number(row.chunk_id), candidateOf(row));
        if (ranked.size === q.perQuery) break;
      }
    }
    if (query === 0 && concepts.length) {
      const groups = concepts.map((match) => statement.all(match, ...filters));
      for (let i = 0; i <= q.perQuery; i++)
        for (const group of groups) {
          const row = group[i];
          if (!row || ranked.has(Number(row.chunk_id))) continue;
          if (ranked.size === q.perQuery) {
            extra.add(Number(row.chunk_id));
            return [...ranked.values()];
          }
          ranked.set(Number(row.chunk_id), candidateOf(row));
        }
    }
    for (const match of matches) {
      for (const row of statement.all(match, ...filters)) {
        const id = Number(row.chunk_id);
        if (ranked.has(id)) continue;
        if (ranked.size === q.perQuery) {
          extra.add(id);
          return [...ranked.values()];
        }
        ranked.set(id, candidateOf(row));
      }
    }
    return [...ranked.values()];
  });
  if (extra.size && lists.length > 1) {
    for (const list of lists) for (const hit of list) extra.delete(hit.chunkId);
  }
  return { lists, overflow: extra.size > 0 };
}

/** Filter before LIMIT, so an ineligible earlier match cannot suppress a valid later one. bm25: lower is better. */
function candidateSql(q: CheckedSearch, windows: boolean): { sql: string; filters: (string | number)[] } {
  const { sql: eligible, params } = eligibleDocuments("c.scope", q, windows);
  const sql = `SELECT c.chunk_id, c.scope, c.doc_id, c.ordinal, c.start_byte, c.end_byte, c.section,
       d.version, d.text_hash, d.outline_hash,
       (CASE WHEN c.noise THEN 0.02 ELSE 1 END) * bm25(chunk_fts, ${BM25_WEIGHTS.join(", ")}) AS score
  FROM chunk_fts
  JOIN chunks c ON c.chunk_id = chunk_fts.rowid
  JOIN docs d ON d.scope = c.scope AND d.doc_id = c.doc_id
 WHERE chunk_fts MATCH ?
   AND ${eligible}
 ORDER BY score, c.chunk_id
 LIMIT ?`;
  return { sql, filters: [...params, q.perQuery + 1] };
}

/**
 * The lexical lists and the semantic scan both take their documents by this, so they cannot disagree on who may be
 * found. The folder is matched against docs.source, the label the index was built with.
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

function hasFailed(db: DatabaseSync, q: CheckedSearch, windows: boolean) {
  const { sql, params } = eligibleDocuments("d.scope", q, windows);
  return (
    db.prepare(`SELECT 1 FROM docs d WHERE (status='failed' OR history_failed>0) AND ${sql} LIMIT 1`).get(...params) !==
    undefined
  );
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

type SemanticRead = { applied: true; candidates: Candidate[] } | { applied: false; reason: string };

/**
 * Maps the nearest chunks to Candidates in the same index snapshot, so that verification treats them as lexical
 * candidates. A chunk the index no longer holds is left out. Writes nothing and never creates vectors.db.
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
    eligible.set(eligibleKey(String(row.scope), String(row.doc_id)), keyOf(row));
  }
  const scanned = scanVectors(ctx, { ...semantic, limit: q.perQuery, eligible });
  if (!scanned.applied) return scanned;
  const chunk = db.prepare(
    `SELECT c.chunk_id, c.scope, c.doc_id, c.ordinal, c.start_byte, c.end_byte, c.section,
            d.version, d.text_hash, d.outline_hash
       FROM chunks c JOIN docs d ON d.scope = c.scope AND d.doc_id = c.doc_id
      WHERE c.scope = ? AND c.doc_id = ? AND c.ordinal = ?`,
  );
  const candidates = scanned.chunks.flatMap(({ scope, docId, ordinal, score }) => {
    const row = chunk.get(scope, docId, ordinal);
    return row === undefined ? [] : [{ ...candidateOf(row), similarity: score * scanned.inverseQueryNorm }];
  });
  return { applied: true, candidates };
}

type Fused = { candidate: Candidate; score: number; matchedQueries: number[]; titleMatch?: true; semantic?: true };

/** Repeated subqueries contribute separately. The semantic list contributes as a lexical list does but is no subquery. */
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

/** The IDs are ASCII, so JS string order matches SQLite byte order. */
function compareFused(a: Fused, b: Fused): number {
  if (a.score !== b.score) return b.score - a.score;
  const x = a.candidate;
  const y = b.candidate;
  if (x.scope !== y.scope) return x.scope < y.scope ? -1 : 1;
  if (x.docId !== y.docId) return x.docId < y.docId ? -1 : 1;
  return x.ordinal - y.ordinal;
}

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

type Kept = Fused & { doc: StateDoc & { textHash: string; outlineHash: string } };

type TitleFallback = Omit<Kept, "candidate"> & {
  candidate: Omit<Candidate, "ordinal" | "start" | "end" | "section">;
};

/** titleFallbacks are title matches still awaiting their first chunk, read after commit. */
type Checked = { cursor: IndexSnapshot; journalId: string; kept: Kept[]; titleFallbacks: TitleFallback[] };

/**
 * Checking both hashes also rejects an older blob pair that reused the same version ID. Scopes, kinds and folder are
 * rechecked after the SQL filter: a kind or a label (source) can change without a new version, and a behind index
 * still filtered by the old ones. Catching up writes state.db.
 */
function checkAgainstState(ctx: CallContext, q: CheckedSearch, fused: readonly Fused[]): Checked {
  const titles = q.group === "document" ? [...new Set(q.titles.filter(Boolean))] : [];
  if (titles.length) registerTitleKey(ctx.state);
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
        ...(titles.length && titles.includes(normalizeTitle(doc.title)) ? { titleMatch: true as const } : {}),
      });
    }
    if (titles.length) {
      const present = new Set(kept.map(({ candidate: c }) => `${c.scope}\u0000${c.docId}`));
      const folder = q.folder === undefined ? null : folderCondition("source", q.folder, onWindows(ctx));
      const rows = state
        .prepare(
          `SELECT scope, doc_id FROM documents WHERE max_tier = ? AND deleted = 0
         AND scope IN (${placeholders(q.scopes.length)})
         ${q.docKinds === undefined ? "" : `AND doc_kind IN (${placeholders(q.docKinds.length)})`}
         ${folder === null ? "" : `AND ${folder.sql}`}
         AND ${TITLE_KEY_SQL}(title) IN (${placeholders(titles.length)})
         ORDER BY scope, doc_id LIMIT ?`,
        )
        .all(q.maxTier, ...q.scopes, ...(q.docKinds ?? []), ...(folder?.params ?? []), ...titles, TITLE_FALLBACK_LIMIT);
      for (const row of rows) {
        const scope = String(row.scope);
        const docId = String(row.doc_id);
        if (present.has(`${scope}\u0000${docId}`)) continue;
        const doc = lookup(scope, docId);
        if (!doc?.currentVersion || !doc.textHash || !doc.outlineHash) continue;
        const titleKey = normalizeTitle(doc.title);
        const textHash = doc.textHash;
        const outlineHash = doc.outlineHash;
        titleFallbacks.push({
          candidate: { chunkId: -1, scope, docId, version: doc.currentVersion, textHash, outlineHash },
          doc: { ...doc, textHash, outlineHash },
          score: 0,
          matchedQueries: q.titles.flatMap((title, i) => (title === titleKey ? [i] : [])),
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

/** LEFT JOIN keeps the document row so verification can reject a missing version explicitly. */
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

/**
 * Read by the hashes pinned in state, never by looking the version up again: that could mix snapshots. Valid UTF-8
 * decoded without dropping the BOM lets string equality stand in for byte equality when collapsing duplicates.
 * Passage hits and drops occupy slots; copies do not. Document mode reads the entire fused set.
 */
function readHits(
  blobs: string,
  kept: readonly Kept[],
  fallbacks: readonly TitleFallback[],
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
  const seen = new Map<string, { hit: SearchHit; docs: Set<string> }>();
  const hits: SearchHit[] = [];
  const droppedSlots: number[] = [];
  let dropped = 0;
  const textOf = (doc: Kept["doc"]) => remember(texts, doc.textHash, () => cachedBlob(blobs, doc.textHash, host));
  const outlineOf = (doc: Kept["doc"]) =>
    remember(outlines, doc.outlineHash, () => cachedOutline(cachedBlob(blobs, doc.outlineHash, host)));
  const pathOf = ({ candidate, doc }: Kept) => {
    const outline = outlineOf(doc);
    return outline === null
      ? null
      : remember(headings, `${doc.outlineHash} ${candidate.section}`, () => headingPath(outline, candidate.section));
  };
  function* withTitles() {
    yield* kept;
    for (const fallback of fallbacks) {
      const text = textOf(fallback.doc);
      const outline = outlineOf(fallback.doc);
      if (!text || !outline) continue;
      const first = attempt(() => firstDocumentChunk(text.bytes, outline));
      if (first) yield { ...fallback, candidate: { ...fallback.candidate, ...first } };
    }
  }
  function* candidates() {
    const references: Kept[] = [];
    for (const item of withTitles()) {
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
    const blob = textOf(doc);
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
      ...(item.titleMatch ? { titleMatch: true as const } : {}),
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
    // Version hashes the source, text, outline, and extractor, so equal versions are whole-document copies.
    const first = versions.get(hit.version);
    if (first === undefined) versions.set(hit.version, hit);
    else {
      const also = first.also ?? [];
      if (also.length < SEARCH_MAX_ALSO) first.also = [...also, { docId: hit.docId, source: hit.source }];
    }
  }
  return { hits: [...versions.values()].slice(0, limit), dropped, droppedSlots };
}

/** A deeper look would mistake body or abstract text for a title; wrapped titles span up to four lines. */
const PDF_TITLE_MAX_LINES = 20;
const PDF_TITLE_MAX_WRAP = 4;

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

function isOnlyHeading(body: string, title: string): boolean {
  const line = body.trim();
  return !/[\r\n]/u.test(line) && line.replace(/^#{1,6}\s+/u, "").replace(/\s+#+$/u, "") === title.trim();
}

/** The entry count bounds overhead for many small files. */
const BLOB_CACHE_BYTES = 64 * 1024 * 1024;
const BLOB_CACHE_ENTRIES = 128;

/** stamp is taken before the read. Keyed by store directory too, to isolate stores. */
type CachedBlob = { key: string; stamp: string; bytes: Uint8Array; outline?: Outline; breaks?: number[]; cost: number };

// Use Map insertion order for LRU: reinsert on hit and evict from the oldest end.
const blobCache = new Map<string, CachedBlob>();
let blobCacheBytes = 0;

/** A changed or missing file is read again through readBlob, so normal errors and observers still apply. */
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

function cachedOutline(entry: CachedBlob): Outline {
  if (entry.outline === undefined) {
    entry.outline = parseOutline(decodeStrict(entry.bytes));
    charge(entry, entry.bytes.byteLength);
  }
  return entry.outline;
}

function cachedBreaks(entry: CachedBlob): number[] {
  if (entry.breaks === undefined) {
    entry.breaks = pageBreaks(entry.bytes);
    charge(entry, entry.breaks.length * 8);
  }
  return entry.breaks;
}

function charge(entry: CachedBlob, extra: number): void {
  entry.cost += extra;
  if (blobCache.get(entry.key) !== entry) return;
  blobCacheBytes += extra;
  evictBlobs();
}

function evictBlobs(): void {
  for (const [key, entry] of blobCache) {
    if (blobCacheBytes <= BLOB_CACHE_BYTES && blobCache.size <= BLOB_CACHE_ENTRIES) return;
    blobCache.delete(key);
    blobCacheBytes -= entry.cost;
  }
}

/** null on lstat failure or a nonregular file, so readBlob reports the usual error. */
function fileStamp(blobs: string, hash: string): string | null {
  try {
    const stats = lstatSync(blobPath(blobs, hash), { bigint: true, throwIfNoEntry: false });
    return stats?.isFile() ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}` : null;
  } catch {
    return null;
  }
}

function readBlob(blobs: string, hash: string, host?: Pick<Host, "storeIO">): Uint8Array {
  host?.storeIO?.onBlobRead?.(hash);
  return getBlob(blobs, hash);
}

function sliceText(text: Uint8Array, start: number, end: number): string {
  checkCharRange(text, start, end);
  return decodeStrict(text.subarray(start, end));
}

/** Caches null for expected read errors, so this search does not retry them. */
function remember<T>(cache: Map<string, T | null>, key: string, compute: () => T): T | null {
  const known = cache.get(key);
  if (known !== undefined) return known;
  const value = attempt(compute);
  cache.set(key, value);
  return value;
}

/** StorageFailed propagates: a blob the file system will not give is the store's failure, not a missing hit. */
function attempt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (error) {
    if (error instanceof StoreError && error.code !== "StorageFailed") return null;
    throw error;
  }
}

/**
 * A page is preferred because tables and formulas fit in it, but it must not cost more than the neighbour-chunk
 * fallback. Tied to the chunk size rather than to one library's page sizes so it carries to other libraries. Joining
 * overlapping widened hits of one document can exceed it, but never the sum of the ranges joined.
 */
export const WIDEN_MAX_BYTES = 3 * CHUNK_MAX_BYTES;

/**
 * A carrier's range always contains the hit's own range, joined with those of later hits that point to it.
 * A pointer's `in` is the index of the carrier whose text contains this hit's whole range; by is absent when this
 * hit was not widened itself but lies inside an earlier carrier's text.
 */
export type HitContext =
  | { by: "page" | "chunks"; start: number; end: number; chunks: [number, number]; pages?: PageSpan; text: string }
  | { by?: "page" | "chunks"; in: number };

type HitSource = { blobs: string; textHash: string; outlineHash: string; paged: boolean; host?: Pick<Host, "storeIO"> };

// Keyed by the hit object storeSearch returned: a copied hit comes back unwidened.
const hitSources = new WeakMap<SearchHit, HitSource>();

/**
 * Undefined for a hit not returned by storeSearch in passage mode, or one that could not be widened. Needs no store
 * handle or lock: blobs are content-addressed and never removed. Widening only adds to hits already read, so an
 * unusable blob or a file-system error leaves that hit unwidened instead of failing the search.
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

const UNUSABLE_BLOB_CODES: ReadonlySet<string> = new Set([
  "MissingBlob",
  "CorruptBlob",
  "NotUtf8",
  "InvalidEvent",
  "StorageFailed",
]);

/**
 * Node's own argument and assertion errors (ERR_INVALID_ARG_TYPE, ERR_ASSERTION) also carry a string code but no
 * syscall: they mean a bug in this path or in an observer, and propagate.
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

/** A libuv system error has a numeric errno and a syscall name. */
function isSystemError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { errno, syscall } = error as NodeJS.ErrnoException;
  return typeof errno === "number" && typeof syscall === "string";
}

type WidenSource = { bytes: Uint8Array; chunks: Chunk[]; breaks: number[] | null };

/** Chunks with chunkDocument, the rule the indexer uses, so ordinals match the hit's. */
function widenSource(source: HitSource): WidenSource {
  const text = cachedBlob(source.blobs, source.textHash, source.host);
  const outline = cachedOutline(cachedBlob(source.blobs, source.outlineHash, source.host));
  return {
    bytes: text.bytes,
    chunks: chunkDocument(text.bytes, outline),
    breaks: source.paged ? cachedBreaks(text) : null,
  };
}

/** The page range is joined with the hit's own range, because a chunk may begin with the previous page's form feed. */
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
