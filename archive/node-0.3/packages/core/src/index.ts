// Public core entry point for documents, sessions, and the evidence journal; other packages must use this boundary.
// Expose no backup, restore, rewrite, salvage, feed exchange, signing or redaction.
export { atomicTempTarget, writeFileAtomic } from "./atomic-file.ts";
export { pruneBlobs } from "./blobs.ts";
export type { CatalogResult, LibraryOverview } from "./catalog.ts";
export {
  EXTRACT_ENV,
  EXTRACT_MAX_ITEM_BYTES,
  EXTRACT_MAX_MEDIA,
  EXTRACT_MAX_TOTAL_BYTES,
  extractConfigured,
  extractFromFiles,
  extractFromLibrary,
  probeExtract,
  validateExtractFields,
} from "./clairic.ts";
export type { CompactFile, CompactResult } from "./compact.ts";
export { POPPLER_NEEDED, pdftotextMaker } from "./convert.ts";
export { fsyncDir, isErrno, SQLITE_BUSY, sqliteErrcode } from "./db.ts";
export type { EmbedOn, EmbedProbe, EmbedSettings, QuerySemantic } from "./embed.ts";
export { DEFAULT_PASSAGE_TEMPLATE, EMBED_ENV, embedSettings, prepareSemantic, probeEmbed } from "./embed.ts";
export { StoreError } from "./errors.ts";
export {
  EVIDENCE_ENV,
  type ExtractionResult,
  type ExtractionSettings,
  evidenceSettings,
  syncEvidence,
} from "./evidence/model.ts";
export type {
  Anchor,
  Assessment,
  DocAnchor,
  EvidenceInput,
  EvidenceQuery,
  EvidenceReceipt,
  EvidenceRecord,
  EvidenceReport,
  Fact,
  Link,
  Relation,
  SessionAnchor,
} from "./evidence/types.ts";
export {
  kinds as EVIDENCE_KINDS,
  relations as EVIDENCE_RELATIONS,
  stances as EVIDENCE_STANCES,
} from "./evidence/types.ts";
export { checkNotExcluded, holdsExcludeMarker } from "./exclude.ts";
export { EXTRACTOR_PROGRAMS, IMAGE_EXTENSIONS, INGEST_EXTENSIONS } from "./extractors.ts";
export { isoTime, oneLine } from "./format.ts";
export type { GrepQuery, GrepResult } from "./grep.ts";
export { GREP_DEFAULT_LIMIT, GREP_MAX_CONTEXT } from "./grep.ts";
export type { Host, HostTty } from "./host.ts";
export { envValue, findProgram, resolveHome, systemHost } from "./host.ts";
export type { Tier } from "./ids.ts";
export { tierOfId } from "./ids.ts";
export type { IndexStatus, SyncIndexResult } from "./index-db.ts";
export { type IngestStatus, validOcrLang } from "./ingest-file.ts";
export type { ReadSectionResult } from "./library-read.ts";
export { nudgePath, nudgeStore, storeStamp } from "./nudge.ts";
export type { IndexSnapshot } from "./observers.ts";
export type { ResolvedProject } from "./project.ts";
export { reclassifyDocumentKinds } from "./reclassify.ts";
export { probeStore, rebuildDerived } from "./recovery.ts";
export { DOC_KINDS, type DocKind } from "./reducers/library.ts";
export type {
  HitLocation,
  LibraryHit,
  LibrarySearchResult,
  PendingLibrarySearch,
} from "./rerank.ts";
export {
  canEmbedLibraryQuery,
  finishLibrarySearch,
  passagePreview,
  probeRerank,
  RERANK_ENV,
  startLibrarySearch,
} from "./rerank.ts";
export type { HitContext, SearchQuery, SearchResult, SemanticReport } from "./search.ts";
export { SEARCH_MAX_QUERIES } from "./search.ts";
export {
  candidateDepth,
  RERANK_DEFAULT_POOL,
  resultLimit,
  SEARCH_CANDIDATES,
  SEARCH_MAX_LIMIT,
  scoringLimit,
} from "./search-budget.ts";
export type { EntryOrigin, Harness, SessionRoots } from "./session-files.ts";
export {
  AGENTS_ENV,
  type AgentsSetting,
  agentsSetting,
  followSessionFile,
  HARNESS_NAMES,
  HARNESSES,
  harnessHome,
  sessionRoots,
  sessionSource,
  unreadSessions,
} from "./session-files.ts";
export type {
  SessionGrepMatch,
  SessionGrepQuery,
  SessionGrepResult,
} from "./session-grep.ts";
export type {
  HarnessStatus,
  SessionHit,
  SessionItem,
  SessionReadResult,
  SessionSearchQuery,
  SessionSearchResult,
  SessionStatus,
  SessionSummary,
  SyncSessionsResult,
} from "./sessions.ts";
export { SESSION_READ_DEFAULT_BYTES } from "./sessions-read.ts";
export { SESSION_MAX_QUERIES } from "./sessions-search.ts";
export type {
  DocumentAt,
  DocumentRef,
  DocumentSource,
  SourceMark,
} from "./sources.ts";
export { markSource, onDiskPath, sourceMarks } from "./sources.ts";
export type { OpenStoreOptions, Store, StoreIdentity } from "./store.ts";
export { initCreatesStore, initStore, openStore } from "./store.ts";
export { CJK_WEAK_COVERAGE, cjkCoverage, keywordCoverage, queryRuns, queryWords } from "./tokenize.ts";
export { isPlainObject } from "./validation.ts";
export type { VectorSyncResult } from "./vector-sync.ts";
export { syncVectors } from "./vector-sync.ts";
export type { VectorFit, VectorStatus } from "./vectors.ts";
export { vectorFit } from "./vectors.ts";
