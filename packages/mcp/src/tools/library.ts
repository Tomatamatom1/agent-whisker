// The library tools on an open handle (library_search, library_read, library_catalog and library_grep) and their
// answers, the shapes of passage results included. runTool runs every tool on the handle: the library tools here, the
// session tools by handing them to sessions.ts.
// Passage results state each document's identity once (docs) and widen the leading hits; core decides both rules.
// Library answers give each document's file time here and mark one whose file moved on (core's markSource), checking
// only the documents they name. library_search ends its reads on the handle before reranking: callTool closes the
// handle and only then waits for the gateway. It embeds its queries before the handle opens (prepareLibrarySemantic),
// so no lock is held across that request either.
import { isAbsolute, join } from "node:path";
import {
  CJK_WEAK_COVERAGE,
  cjkCoverage,
  type DocKind,
  type DocumentAt,
  type DocumentRef,
  GREP_DEFAULT_LIMIT,
  type GrepResult,
  type HitLocation,
  type LibraryHit,
  type LibrarySearchResult,
  markSource,
  onDiskPath,
  type PendingLibrarySearch,
  prepareSemantic,
  type QuerySemantic,
  type ResolvedProject,
  SEARCH_MAX_QUERIES,
  type SourceMark,
  type Store,
  StoreError,
  sourceMarks,
  startLibrarySearch,
} from "@agent-whisker/core";
import { cut, FOLDER_MAX_BYTES } from "../instructions.ts";
import {
  boundedCount,
  grepContext,
  ignoredNote,
  nativeGrep,
  offsetsNote,
  PATH_ARGUMENTS,
  raisedNote,
  takenLimit,
} from "./arguments.ts";
import { MCP_MAX_TIER, type ToolContext } from "./context.ts";
import type { ToolName } from "./definitions.ts";
import { namedIn } from "./document-sessions.ts";
import { GREP_DEADLINE_MS, grepCutNote, stoppedNote } from "./grep.ts";
import { sessionLine } from "./other-store.ts";
import { runSessionGrep, runSessionTool } from "./sessions.ts";
import { counted, isoSecond, joinNotes, listed, noteField, quotedSource, shown } from "./text.ts";

/**
 * Hint on every library_search and library_catalog answer outside a registered project. It names no command: it
 * repeats on each answer, and registering a project changes the user's registrations, which agents confirm first.
 */
const NO_PROJECT_HINT = "No registered project matches this directory; only the user scope is searched.";

/** Hint on a library_read with outline: true that returns PDF pages; page reads still obey max_bytes truncation. */
const PDF_PAGE_USAGE =
  "library_read with doc and page returns that whole physical PDF page (pages gives the page numbers), subject to max_bytes; no need to open the source file.";

/**
 * The document a library_read without doc opens by a file's path: the
 * one visible document core's documentsAt finds there. Throws NoSuchDocument when there is none and InvalidArgument
 * when there are several, each saying to pass doc. Reads state only.
 */
function documentAt(store: Store, scopes: readonly string[], path: string, homeDir: string): DocumentAt {
  const found = store.documentsAt({ scopes, maxTier: MCP_MAX_TIER, path, homeDir });
  const [only] = found;
  if (only !== undefined && found.length === 1) return only;
  if (found.length === 0)
    throw new StoreError(
      "NoSuchDocument",
      `no document readable from this directory has the source ${shown(path)} on this machine; pass doc as library_search or library_catalog returns it`,
    );
  const ids = found.map((doc) => doc.docId);
  throw new StoreError(
    "InvalidArgument",
    `${found.length} documents have the source ${shown(path)}: ${listed(ids, "and")}; pass one of them as doc`,
  );
}

/**
 * Decimal places kept in fused scores, applied to every MCP score (passage hits, more locations, document entries).
 * Fused scores are at most 8/61; four places separate the leading single-query ranks (1/61 and 1/62 give 0.0164 and
 * 0.0161) while deeper ranks can round to the same value (ranks 47 and 48 both give 0.0093). The order of results
 * already carries the ranking, so further digits only cost context.
 */
const SCORE_DECIMALS = 4;

/** Round a fused score to SCORE_DECIMALS places. */
function shortScore(score: number): number {
  const scale = 10 ** SCORE_DECIMALS;
  return Math.round(score * scale) / scale;
}

/**
 * CJK-only queries whose best returned hit holds under CJK_WEAK_COVERAGE of their character pairs (core's cjkCoverage),
 * by their indexes; a query no hit matched counts as weak. A truncated body cannot establish weak coverage, so a query
 * one of whose hits was cut is left out. Pure.
 */
function weakCjkQueries(
  queries: string[],
  hits: { text: string; matchedQueries: number[]; textTruncated?: boolean }[],
): number[] {
  return queries.flatMap((query, index) => {
    if (cjkCoverage(query, "") === null) return [];
    let best = 0;
    let truncated = false;
    for (const hit of hits) {
      if (!hit.matchedQueries.includes(index)) continue;
      if (hit.textTruncated) truncated = true;
      best = Math.max(best, cjkCoverage(query, hit.text) ?? 0);
    }
    return best < CJK_WEAK_COVERAGE && !truncated ? [index] : [];
  });
}

/**
 * Deferred search work: retrieved candidates and a result-shaping function with the project resolved while the handle
 * was open.
 */
export type LaterSearch = { pending: PendingLibrarySearch; shape(found: LibrarySearchResult): unknown };

/**
 * Run a tool on an open handle. Return { value } for serialization, or { later } for library_search
 * completion after closing the handle. library_search returns `{ project, hint?, usage?, stale?, rerank,
 * confident?, note?, docs, hits, more?, session_search }`; document grouping replaces docs/hits/more with documents;
 * session_search is what that tool finds for the same queries (sessionLine), looked up last before the handle closes.
 * usage, present only when it has a sentence, names CJK-only queries with weak character-pair coverage in passage
 * results (weakCjkQueries); what the tool definitions already say is never repeated there.
 * note (emptyNote) states the coverage of an answer with no hit or with confident: false, counting the registered
 * projects the search did not cover, read on the open handle; it counts the matched passages that could not be read
 * (core's dropped) on any answer; stale appears only when true, with STALE_INDEX_NOTE.
 * rerank: false asks core for no judge.
 * semantic, the query vector prepareLibrarySemantic made before the handle opened, goes to core as the search's
 * semantic list; the answer then carries `semantic: { applied: true, candidates }` or `{ applied: false, reason }` after
 * rerank, core's report as it is (its reasons are worded from status codes, never from a body or a credential), and
 * no field at all when the stage is not configured. A hit only that list found has an empty matched_queries, and its
 * text, where a limit cuts it, is cut from its start; no hit says which list found it.
 * A call without queries searches its question as the one query, and its note says so (QUERIES_FROM_QUESTION).
 * A call the judge ranked without a question has its note name the query the judge ranked by, queries[i]
 * (questionFromQueries): core's fallbackQuestion, the first with text, or a later one in natural phrasing (CJK, a
 * sentence) after a first that is a bare ASCII keyword bag.
 * docs maps each doc id in hits and more to `{ version, title, source, scope }` plus its source mark (markFields),
 * stated once per response; document entries and library_read answers (after version) carry the same mark. Sources are
 * read while the handle is open, for the candidates, and checked when the answer is shaped, for the documents it names.
 * Hits contain `{ doc, chunk, section?, headings?, start, end, pages?, score, matched_queries?, relevance?,
 * also?, context?, text? }` (shapePassage): at most 3 after reranking, otherwise the first limit in original
 * order without relevance. The first 3 hits with text are widened (context; see shapePassage), except where the
 * widened text would exceed a given max_excerpt_bytes. Reranked-only more entries are locators without text/also.
 * pages is PDF-only; also lists identical-source copies as `{ doc, source }`. rerank and confident follow core.
 * Document groups give identity, locators, chunks, also, relevance and excerpts up to 200 bytes.
 * library_read returns `{ doc, version, start, end, next?, bytes, chunks?, chunk_count?, chunks_omitted?, pages?,
 * pages_omitted?, sections_omitted?, note?, text, outline?, usage?, named_in? }`: named_in the sessions that named the
 * document's file and the call that lists them (namedIn, looked up last), next only when the read stopped before the
 * end of what was asked (core's readSection; pass it as from), chunks/chunk_count only for chunk reads, and chunks_omitted,
 * pages_omitted or sections_omitted `{ before, after }` only when max_bytes left out requested chunks, pages or
 * sections; PDF outlines include page-read guidance. note says which arguments were ignored, which document a path
 * named in place of doc (core's documentsAt; its source quoted, cut only beyond 1,024 bytes: quotedSource), which
 * whole chunks a hit's start and end were read as, and that core raised max_bytes, as library_catalog's note says what
 * count_by ignored or that a folder holds nothing. library_search and
 * library_catalog read max_results as limit and move a limit outside the schema's bounds to them (takenLimit), and
 * their note says so. scope: "project" outside a registered project searches the user scope, as the hint on such
 * answers says. library_grep runs core's grep in the same view (ignore_case left out: core's smart case; a path that
 * names a place in the file system as at, grepPlace, any other as path; lines before and after from grepContext;
 * deadlineMs GREP_DEADLINE_MS), reading the names of coding agents' own search tool
 * (nativeGrep, grepContext, takenLimit's head_limit), and returns shapeLibraryGrep's answer; its note names what was
 * ignored or moved (limit, per_document and the context counts are moved into their bounds; per_document and the
 * context arguments are ignored in a listing of documents, which output_mode files_with_matches or count asks for
 * without list), a search that stopped at its deadline (stoppedNote), a cut listing (grepCutNote), a path
 * under which no document lies (emptyPathNote), the documents whose text could not be read, and outside a registered
 * project NO_PROJECT_HINT. session_grep runs in runSessionGrep.
 */
export function runTool(
  store: Store,
  name: ToolName,
  args: Record<string, unknown>,
  context: ToolContext,
  semantic?: QuerySemantic,
): { value: unknown } | { later: LaterSearch } {
  if (name === "session_search" || name === "session_read") {
    const off = context.agents?.ok ? context.agents.off : [];
    return { value: runSessionTool(store, name, args, context.cwd, context.host.now(), context.host.homeDir, off) };
  }
  if (name === "session_grep") return { value: runSessionGrep(store, args, context.cwd) };
  const { cwd } = context;
  const project = store.resolveProject({ cwd, maxTier: MCP_MAX_TIER });
  const scopes = project === null ? ["user"] : [project.scope, "user"];
  const projectView = (): { id: string; name: string | null } | null => {
    if (project === null) return null;
    // Use the latest personal-view project.put name. Aliases resolved in that view have a matching event
    // because addProject writes both at the same tier. If registration bypassed it and is broken, use null rather than fail.
    const record = store.state.projects({ maxTier: MCP_MAX_TIER }).find((row) => row.projectId === project.projectId);
    return { id: project.projectId, name: record?.name ?? null };
  };

  if (name === "library_search") {
    const queries = queriesOf(args);
    const questioned = typeof args.question === "string" && args.question.trim() !== "";
    // Outside a registered project the narrowest view is the user scope, what an omitted scope searches there.
    const searchScopes =
      args.scope === "user" ? ["user"] : args.scope === "project" && project !== null ? [project.scope] : scopes;
    const asked = takenLimit(name, args);
    const adjusted = joinNotes(ignoredNote(name, asked.ignored, asked.because), asked.moved);
    const pending = startLibrarySearch(
      store,
      {
        scopes: searchScopes,
        maxTier: MCP_MAX_TIER,
        queries,
        ...(args.question === undefined ? {} : { question: args.question as string }),
        ...(args.group === undefined ? {} : { group: args.group as "document" }),
        ...(asked.limit === undefined ? {} : { limit: asked.limit }),
        ...(args.kind === undefined ? {} : { docKinds: [args.kind as DocKind] }),
        ...(args.folder === undefined ? {} : { folder: args.folder as string }),
        ...(args.max_excerpt_bytes === undefined ? {} : { maxExcerptBytes: args.max_excerpt_bytes as number }),
        ...(args.rerank === undefined ? {} : { rerank: args.rerank as boolean }),
        ...(semantic === undefined ? {} : { semantic }),
        widen: true,
      },
      context.host.env,
    );
    const marks = sourceMarks(
      store.documentSources({
        scopes: searchScopes,
        maxTier: MCP_MAX_TIER,
        docs: pending.found.hits.map(({ scope, docId, version }) => ({ scope, docId, version })),
      }),
      context.host.homeDir,
    );
    const view = projectView();
    const unsearched = store.state
      .projects({ maxTier: MCP_MAX_TIER })
      .filter((registered) => !searchScopes.includes(registered.scope)).length;
    // The call's last access to the store: a maintenance request the lookup meets yields the handle, and nothing of
    // this search reads it afterwards.
    const sessions = sessionLine(store, queries);
    const shape = (found: LibrarySearchResult): unknown => {
      const passages = "documents" in found ? [] : [...found.hits, ...(found.more ?? [])];
      // usage holds only what concerns this call: a sentence the tool definitions already give would come back the
      // same on most answers.
      const weak = "documents" in found || found.confident === false ? [] : weakCjkQueries(queries, found.hits);
      // Without queries the question already is the one query: the advice then only asks for the other language's words.
      const usage =
        weak.length === 0
          ? []
          : [
              args.queries === undefined
                ? `queries [${weak.join(", ")}] matched few of their CJK words in these results; if the library is mostly in another language, add keyword queries in that language in queries.`
                : `queries [${weak.join(", ")}] matched few of their CJK words in these results; if the library is mostly in another language, add keyword queries in that language and put the original question in question, not queries.`,
            ];
      const single = queries.length === 1;
      const empty = found.confident !== false && ("documents" in found ? found.documents : found.hits).length === 0;
      const coverageNote = emptyNote(found, empty, pending.limit, {
        project: project !== null && searchScopes.includes(project.scope),
        user: searchScopes.includes("user"),
        kind: args.kind as string | undefined,
        folder: args.folder as string | undefined,
        sessions: "first" in sessions,
        unsearched,
      });
      // An empty answer's sentence already counts the passages that could not be read.
      const unreadable =
        found.dropped === 0 || empty
          ? null
          : `${counted(found.dropped, "matching passage", "matching passages")} could not be read and ${found.dropped === 1 ? "was" : "were"} left out.`;
      const standIn =
        args.queries === undefined
          ? queries[0] === args.question
            ? QUERIES_FROM_QUESTION
            : longQuestionNote(found.rerank.applied)
          : !questioned && found.rerank.applied
            ? questionFromQueries(Math.max(0, queries.indexOf(pending.query)))
            : null;
      const note = joinNotes(adjusted, standIn, coverageNote, unreadable, found.stale ? STALE_INDEX_NOTE : null);
      return {
        project: view,
        ...(view === null ? { hint: NO_PROJECT_HINT } : {}),
        ...(usage.length === 0 ? {} : { usage }),
        // Only an index that could not be caught up is worth a word; the note says what that means.
        ...(found.stale ? { stale: true } : {}),
        rerank: found.rerank,
        ...(found.semantic === undefined ? {} : { semantic: found.semantic }),
        ...(found.confident === false ? { confident: false } : {}),
        ...noteField(note),
        ...("documents" in found
          ? {
              documents: found.documents.map((item) => ({
                doc: item.docId,
                version: item.version,
                scope: item.scope,
                score: shortScore(item.score),
                matched_queries: item.matchedQueries,
                title: item.title,
                source: item.source,
                chunks: item.chunks,
                also: item.also.map((copy) => ({ doc: copy.docId, source: copy.source })),
                headings: item.headings,
                chunk: item.ordinal,
                ...(item.section < 0 ? {} : { section: item.section }),
                start: item.start,
                end: item.end,
                ...(item.pages === undefined ? {} : { pages: item.pages }),
                relevance: item.relevance,
                excerpt: item.excerpt,
                ...(item.titleMatch ? { titleMatch: true } : {}),
                ...markFields(marks(item)),
              })),
            }
          : {
              docs: documentsOf(passages, marks),
              hits: found.hits.map((hit) => shapePassage(hit, single)),
              ...(found.more === undefined ? {} : { more: found.more.map((item) => shapeMore(item, single)) }),
            }),
        session_search: sessions,
      };
    };
    return { later: { pending, shape } };
  }

  if (name === "library_read") {
    // Without doc, the first path given names the document; the other paths, and all of them beside doc, are ignored.
    const paths = PATH_ARGUMENTS.filter((key) => args[key] !== undefined);
    const path = args.doc === undefined ? paths[0] : undefined;
    const others = path === undefined ? paths : paths.slice(1);
    const named = path === undefined ? null : documentAt(store, scopes, args[path] as string, context.host.homeDir);
    // A path names a document in the scope it was found in; read it there, not by its id across the visible scopes.
    const readScopes = named === null ? scopes : [named.scope];
    const part = store.readSection({
      scopes: readScopes,
      docId: named?.docId ?? (args.doc as string),
      maxTier: MCP_MAX_TIER,
      ...(args.version === undefined ? {} : { version: args.version as string }),
      ...(args.chunk === undefined ? {} : { chunk: args.chunk as number }),
      ...(args.page === undefined ? {} : { page: args.page as number }),
      ...(args.section === undefined ? {} : { section: args.section as number }),
      ...(args.from === undefined ? {} : { from: args.from as string }),
      // A hit's byte offsets, in no schema: read as whole chunks, last among the locators.
      ...(args.start === undefined ? {} : { start: args.start as number, wholeChunks: true }),
      ...(args.end === undefined ? {} : { end: args.end as number, wholeChunks: true }),
      ...(args.before === undefined ? {} : { before: args.before as number }),
      ...(args.after === undefined ? {} : { after: args.after as number }),
      ...(args.max_bytes === undefined ? {} : { maxBytes: args.max_bytes as number }),
      ...(args.outline === undefined ? {} : { outline: args.outline as boolean }),
    });
    const [source] = store.documentSources({
      scopes: readScopes,
      maxTier: MCP_MAX_TIER,
      docs: [{ scope: part.scope, docId: part.docId, version: part.version }],
    });
    // The call's last access to the store: a maintenance request the lookup meets yields the handle.
    const sessions = namedIn(store, source, cwd);
    const note = joinNotes(
      ignoredNote("library_read", [...(part.ignored ?? []), ...others]),
      // A stored file name, quoted (quotedSource), so that it cannot read as a sentence of the answer's own.
      named === null
        ? null
        : `${path} was taken as doc ${named.docId}, the document whose source is ${quotedSource(named.source)}.`,
      offsetsNote(args, part),
      raisedNote(args.max_bytes, part.raisedMaxBytes),
      part.outlineOmitted === undefined
        ? null
        : `max_bytes held only the first ${counted(part.outline?.sections.length ?? 0, "outline section", "outline sections")}; ${counted(part.outlineOmitted, "later one was", "later ones were")} left out (outline_omitted). Pass a larger max_bytes to list them.`,
      sessions !== null && "note" in sessions ? sessions.note : null,
    );
    const byPage = args.page !== undefined && !(part.ignored ?? []).includes("page");
    return {
      value: {
        doc: part.docId,
        version: part.version,
        ...markFields(source === undefined ? null : markSource(source, context.host.homeDir)),
        start: part.start,
        end: part.end,
        ...(part.next === undefined ? {} : { next: part.next }),
        bytes: part.bytes,
        ...(part.chunks === undefined
          ? {}
          : {
              chunks: [part.chunks.first, part.chunks.last],
              chunk_count: part.chunks.count,
              ...(part.chunks.omitted === undefined ? {} : { chunks_omitted: part.chunks.omitted }),
            }),
        ...(part.pages === undefined ? {} : { pages: part.pages }),
        ...(part.omitted === undefined ? {} : { [byPage ? "pages_omitted" : "sections_omitted"]: part.omitted }),
        ...noteField(note),
        text: part.text,
        ...(part.outline === undefined ? {} : { outline: part.outline }),
        ...(part.outlineOmitted === undefined ? {} : { outline_omitted: part.outlineOmitted }),
        ...(args.outline === true && part.pages !== undefined ? { usage: [PDF_PAGE_USAGE] } : {}),
        ...(sessions !== null && "line" in sessions ? { named_in: sessions.line } : {}),
      },
    };
  }

  if (name === "library_grep") {
    const asked = takenLimit(name, args);
    const native = nativeGrep(name, args);
    // A listing of documents has no lines to bound or widen: per_document and the context arguments are ignored
    // there, and said so.
    const listDocuments = native.listing;
    const unused = listDocuments
      ? ["per_document", "context", "-C", "-A", "-B"].filter((field) => args[field] !== undefined)
      : [];
    const perDocument = boundedCount(
      name,
      "per_document",
      (listDocuments ? undefined : args.per_document) as number | undefined,
    );
    const around = listDocuments ? null : grepContext(args);
    const place = grepPlace(args.path as string | undefined, context.host.homeDir, project);
    const found = store.grep({
      scopes,
      maxTier: MCP_MAX_TIER,
      pattern: args.pattern as string,
      ...(args.fixed === undefined ? {} : { fixed: args.fixed as boolean }),
      ...(native.ignoreCase === undefined ? {} : { ignoreCase: native.ignoreCase }),
      ...(args.word === undefined ? {} : { word: args.word as boolean }),
      ...(args.kind === undefined ? {} : { docKinds: [args.kind as DocKind] }),
      ...(args.path === undefined || place !== undefined ? {} : { path: args.path as string }),
      ...(place ?? {}),
      ...(listDocuments ? { list: "documents" as const } : {}),
      ...(asked.limit === undefined ? {} : { limit: asked.limit }),
      ...(perDocument.value === undefined ? {} : { perDocument: perDocument.value }),
      ...(around?.before === undefined ? {} : { before: around.before }),
      ...(around?.after === undefined ? {} : { after: around.after }),
      deadlineMs: GREP_DEADLINE_MS,
    });
    const note = joinNotes(
      ignoredNote(
        listDocuments ? "grep_documents" : name,
        [...unused, ...(around?.ignored ?? []), ...asked.ignored, ...native.ignored],
        asked.because,
      ),
      asked.moved,
      perDocument.moved,
      ...(around?.moved ?? []),
      found.stopped ? stoppedNote("documents", "path or kind") : null,
      grepCutNote(
        listDocuments ? found.documents.length : found.returned,
        listDocuments ? found.matched : found.lines,
        listDocuments ? "documents" : "lines",
        asked.limit ?? GREP_DEFAULT_LIMIT,
        perDocument.value === undefined ? null : `${perDocument.value} a document: raise per_document`,
        "path or kind",
      ),
      args.path !== undefined && found.searched === 0 && found.unreadable === 0
        ? emptyPathNote(args.path as string, args.kind as string | undefined)
        : null,
      found.unreadable === 0
        ? null
        : `${counted(found.unreadable, "document was", "documents were")} not searched: the text could not be read.`,
      project === null ? NO_PROJECT_HINT : null,
    );
    return { value: shapeLibraryGrep(found, note) };
  }

  const countBy = args.count_by as "kind" | "folder" | "both" | undefined;
  const asked = takenLimit(name, args);
  const listed = store.catalog({
    scopes,
    maxTier: MCP_MAX_TIER,
    ...(countBy === undefined ? {} : { countBy }),
    ...(args.kind === undefined ? {} : { docKinds: [args.kind as DocKind] }),
    ...(asked.limit === undefined ? {} : { limit: asked.limit }),
    ...(args.after === undefined ? {} : { after: args.after as string }),
    ...(args.title === undefined ? {} : { title: args.title as string }),
    ...(args.folder === undefined ? {} : { folder: args.folder as string }),
  });
  // A folder that holds nothing visible says so: its answer is otherwise indistinguishable from a mistyped folder.
  const emptyFolder =
    args.folder !== undefined && listed.total === 0
      ? `Nothing matched under folder ${cut(String(args.folder), FOLDER_MAX_BYTES)}; count_by: "folder" without folder lists the folders that hold documents.`
      : null;
  if (countBy !== undefined) {
    // Core names the limit it was given; the caller may have called it max_results. A moved limit goes unsaid.
    const ignored = [
      ...(listed.ignored ?? []).map((field) => (field === "limit" ? asked.from : field)),
      ...asked.ignored,
      ...(args.fields === undefined ? [] : ["fields"]),
    ];
    return {
      value: {
        operation: "catalog",
        project: projectView(),
        scope: scopes,
        unique_documents: listed.total,
        ...(countBy === "folder" ? {} : { by_kind: listed.byKind }),
        ...(countBy === "kind" ? {} : { by_folder: listed.byFolder }),
        complete: true,
        relevance: "not_evaluated",
        ...noteField(joinNotes(ignoredNote("count_by", ignored), emptyFolder)),
      },
    };
  }
  const selected = args.fields as string[] | undefined;
  return {
    value: {
      project: projectView(),
      scope: scopes,
      total: listed.total,
      complete: listed.next === undefined,
      ...(project === null ? { hint: NO_PROJECT_HINT } : {}),
      ...noteField(joinNotes(ignoredNote(name, asked.ignored, asked.because), asked.moved, emptyFolder)),
      documents: listed.documents.map((entry) =>
        Object.fromEntries(
          Object.entries({
            doc: entry.docId,
            title: entry.title,
            source: entry.source,
            kind: entry.docKind,
            bytes: entry.bytes,
          }).filter(([key]) => selected === undefined || key === "doc" || selected.includes(key)),
        ),
      ),
      ...(listed.next === undefined ? {} : { next: listed.next }),
    },
  };
}

/** Identity of a document as passage results state it once per response, keyed by doc id, with its source mark. */
type DocumentIdentity = { version: string; title: string; source: string; scope: string } & Record<string, unknown>;

/** Map each document in items to its identity and source mark (markFields of marks), in first-appearance order. */
function documentsOf(
  items: readonly (HitLocation | LibraryHit)[],
  marks: (item: DocumentRef) => SourceMark | null,
): Record<string, DocumentIdentity> {
  const docs: Record<string, DocumentIdentity> = {};
  for (const item of items) {
    docs[item.docId] ??= {
      version: item.version,
      title: item.title,
      source: item.source,
      scope: item.scope,
      ...markFields(marks(item)),
    };
  }
  return docs;
}

/**
 * Answer fields of a source mark (ISO 8601 UTC to the second): `{ source_modified }`, the file's modification time
 * here, so the caller can judge the record's age; `{ ingested, source_modified }` when the file was modified after its
 * version entered the library, so the copy is older than the file; `{ source_gone: true }` for a file that is gone; and
 * none when no file of it can be checked here. Pure.
 */
function markFields(mark: SourceMark | null): Record<string, unknown> {
  if (mark === null) return {};
  if ("gone" in mark) return { source_gone: true };
  return {
    ...(mark.ingestedMs === undefined ? {} : { ingested: isoSecond(mark.ingestedMs) }),
    source_modified: isoSecond(mark.modifiedMs),
  };
}

/**
 * What a library_search covered: the current project and the user scope, the kind and folder filters given, and
 * whether its line on the sessions checked them.
 */
type Coverage = {
  project: boolean;
  user: boolean;
  kind: string | undefined;
  folder: string | undefined;
  sessions: boolean;
  /** Registered projects in the view whose scope this search did not cover. */
  unsearched: number;
};

/**
 * The note on a library_search answer with no hit (passage mode) or document, or with confident: false, else null:
 * one sentence naming what was searched
 * (the scopes and the kind and folder filters), what was not (how many registered projects, the sessions when the
 * answer's line could not check them, and anything else outside the library), that the answer proves no absence, and
 * the ways to widen that can find more in this mode (rerank: false only where the judge ran and dropped candidates,
 * group: "document" only from passage mode, session_search only when the line did not check the sessions). An empty
 * answer with passages that matched and could not be read (core's dropped) counts them instead of saying no passage
 * holds the words, and, in passage mode when they took all limit places, names a larger limit first; when the judge
 * left candidates unread (core's unsent), it names the limit that has the judge read them. It enters a
 * model's context whenever it appears, so it stays one sentence. Pure.
 */
function emptyNote(found: LibrarySearchResult, empty: boolean, limit: number, coverage: Coverage): string | null {
  const passages = !("documents" in found);
  if (!empty && found.confident !== false) return null;
  const where =
    coverage.project && coverage.user
      ? "the current project and the user library"
      : coverage.project
        ? "the current project"
        : "the user library";
  const filters = [
    ...(coverage.kind === undefined ? [] : [`kind ${coverage.kind}`]),
    // The caller's folder can be of any length; it is quoted cut, as the instructions' map cuts one.
    ...(coverage.folder === undefined ? [] : [`folder ${cut(coverage.folder, FOLDER_MAX_BYTES)}`]),
  ];
  const unit = passages ? "passage" : "document";
  const searched = `${where}${filters.length === 0 ? "" : ` (${filters.join(", ")})`}`;
  const project = `${coverage.project ? "other " : ""}registered project`;
  const unsearched = [
    ...(coverage.unsearched === 0 ? [] : [counted(coverage.unsearched, project, `${project}s`)]),
    ...(coverage.sessions
      ? ["anything outside the library and the sessions"]
      : ["the sessions", "anything else outside the library"]),
  ];
  const unread = empty && found.dropped > 0;
  const ways = [
    // Unreadable passages keep their places; only a larger limit gives the next ones a place.
    ...(unread && passages && found.dropped >= limit ? ["a larger limit"] : []),
    // The judge read the pool only: a limit past it has the judge read the candidates it did not (core's unsent).
    ...(found.rerank.applied && (found.rerank.unsent ?? 0) > 0
      ? [
          `limit up to 50 (the judge has not read ${counted(found.rerank.unsent ?? 0, "more candidate", "more candidates")})`,
        ]
      : []),
    "other words and languages (whole words match, without stemming)",
    ...(passages && found.rerank.applied ? ["rerank: false"] : []),
    ...(passages ? ['group: "document"'] : []),
    ...(coverage.sessions ? [] : ["session_search"]),
  ];
  const notSearched = `${listed(unsearched, "and")} ${unsearched.length === 1 ? "is" : "are"} not searched`;
  const widen = `widen with ${listed(ways, "or")}.`;
  if (unread)
    return `${counted(found.dropped, "matching passage", "matching passages")} of ${searched} could not be read, and no other ${unit} could be shown; ${notSearched}: ${widen}`;
  return `${empty ? `No ${unit} of ${searched} holds any of these words` : `The judge rated no ${unit} of ${searched} a strong match`}; ${notSearched}, and ${empty ? "a miss" : "the rating"} does not prove absence: ${widen}`;
}

/**
 * The note on a library_search whose document index could not be caught up for it (core's stale: the index could not
 * be used or brought up to the library's state, as when another process holds its lock), so documents added or
 * changed since it was last brought up to date are not in the answer, while removed or replaced ones never are.
 */
const STALE_INDEX_NOTE =
  "The document index could not be brought up to date for this search, so documents added or changed since its last update may be missing.";

/** UTF-8 bytes of one search query, as core's tokenizer allows it (MAX_QUERY_BYTES in core's tokenize.ts). */
const QUERY_MAX_BYTES = 1024;

/**
 * The query a question stands in as when a call gives no queries: the question itself when it fits QUERY_MAX_BYTES,
 * else its head cut to that many UTF-8 bytes at a character boundary, and back to the last whitespace when the cut fell
 * inside a word and that whitespace lies in the head's second half (CJK text without spaces is cut where the bytes
 * end), trimmed. The judge still reads the whole question (up to core's 4096 bytes). Pure; exported for tests.
 */
export function standInQuery(question: string): string {
  if (Buffer.byteLength(question) <= QUERY_MAX_BYTES) return question;
  let head = "";
  let bytes = 0;
  for (const character of question) {
    bytes += Buffer.byteLength(character);
    if (bytes > QUERY_MAX_BYTES) break;
    head += character;
  }
  const next = question.charAt(head.length);
  if (next !== "" && !/\s/u.test(next)) {
    const space = head.search(/\s\S*$/u);
    if (space > head.length / 2) return head.slice(0, space).trim();
  }
  return head.trim();
}

/**
 * The queries a library_search runs: those given, else its question as the one query. checkArguments let queries stand
 * in for question, or a question with text for queries (standsIn). A question longer than a query may be (up to 4096
 * bytes against 1024) stands in cut (standInQuery); the judge reads it whole.
 */
function queriesOf(args: Record<string, unknown>): string[] {
  return (args.queries as string[] | undefined) ?? [standInQuery(args.question as string)];
}

/** UTF-8 bytes of a library_search question, as core's checkQuestion allows it (QUESTION_MAX_BYTES in core's rerank.ts). */
const QUESTION_MAX_BYTES = 4096;

/**
 * Whether a library_search's question and queries are ones its embedding may be asked for: question absent, or a
 * well-formed string of at most QUESTION_MAX_BYTES (core's checkQuestion refuses a search with a longer one); queries
 * absent with a question that has text to stand in, or an array of 1 to SEARCH_MAX_QUERIES well-formed strings of at
 * most QUERY_MAX_BYTES, at least one of them with text (core searches with those and leaves a blank one out). Pure.
 */
function embeddable(args: Record<string, unknown>): boolean {
  const { question, queries } = args;
  if (
    question !== undefined &&
    (typeof question !== "string" || !question.isWellFormed() || Buffer.byteLength(question) > QUESTION_MAX_BYTES)
  )
    return false;
  if (queries === undefined) return typeof question === "string" && question.trim() !== "";
  return (
    Array.isArray(queries) &&
    queries.length > 0 &&
    queries.length <= SEARCH_MAX_QUERIES &&
    queries.every(
      (query) => typeof query === "string" && query.isWellFormed() && Buffer.byteLength(query) <= QUERY_MAX_BYTES,
    ) &&
    queries.some((query) => query.trim() !== "")
  );
}

/**
 * The semantic stage's part of a library_search, to run before the store opens: core's prepareSemantic over the
 * queries the search runs and its question, one request to the embedding endpoint, never rejecting. undefined when the
 * stage is not configured, which leaves the search lexical with no semantic field, and when the call's question or
 * queries are not embeddable, so that a search core will refuse, or one without a query with text, sends nothing to the
 * endpoint; otherwise the query vector, or why there is none. Reads nothing of the store.
 */
export function prepareLibrarySemantic(
  args: Record<string, unknown>,
  host: ToolContext["host"],
): Promise<QuerySemantic | undefined> {
  if (!embeddable(args)) return Promise.resolve(undefined);
  const queries = queriesOf(args);
  // A question that stands in is cut to a query's length, and a head of whitespace alone is no query. Core's
  // prepareSemantic leaves blank queries out of what it embeds, so one query with text is enough.
  if (!queries.some((query) => query.trim() !== "")) return Promise.resolve(undefined);
  return prepareSemantic(host, {
    queries,
    ...(typeof args.question === "string" ? { question: args.question } : {}),
  });
}

/** The sentence on a library_search that gave no queries: its question was searched as the one query (standsIn). */
const QUERIES_FROM_QUESTION = "queries was not given, so question was searched as the one query.";

/**
 * The sentence on a library_search that gave no queries and a question longer than a query may be: its head was
 * searched as the one query (standInQuery), and, only when the judge ran (judged), the judge read the whole question.
 * Without a judge (rerank: false, none configured, or one that failed or was skipped) nothing read the rest of it.
 */
function longQuestionNote(judged: boolean): string {
  const head =
    "queries was not given and question is longer than a query may be (1024 bytes), so its head was searched as the one query";
  return judged ? `${head}; the judge read all of question.` : `${head}.`;
}

/**
 * The sentence on a library_search the judge ranked without a question (absent or blank): core gave it the query at
 * index instead (fallbackQuestion: the first with text, or a later one in natural phrasing after an ASCII keyword
 * bag; standsIn). Left out when the judge did not run, since nothing then read the question.
 */
function questionFromQueries(index: number): string {
  return `No question was given, so the judge ranked by queries[${index}].`;
}

/**
 * A passage locator without document identity: `{ doc, chunk, section?, headings?, start, end, pages?, score,
 * matched_queries?, relevance? }`. section and headings are left out together when the chunk has no section;
 * matched_queries is left out when the search had a single query, because it could only restate that query's index.
 * Pure.
 */
function shapeLocator(item: HitLocation | LibraryHit, single: boolean): Record<string, unknown> {
  return {
    doc: item.docId,
    chunk: item.ordinal,
    ...(item.section < 0 ? {} : { section: item.section, headings: item.headings }),
    start: item.start,
    end: item.end,
    ...(item.pages === undefined ? {} : { pages: item.pages }),
    score: shortScore(item.score),
    ...(single ? {} : { matched_queries: item.matchedQueries }),
    ...("relevance" in item && item.relevance !== undefined ? { relevance: item.relevance } : {}),
  };
}

/** A more location: its locator, plus `context: { in }` when its matched range is inside hits[in].text. Pure. */
function shapeMore(item: HitLocation, single: boolean): Record<string, unknown> {
  return { ...shapeLocator(item, single), ...(item.context === undefined ? {} : { context: pointerOf(item.context) }) };
}

/** `{ by?, in }`: by only when the entry was widened itself and joined the text of hits[in]. Pure. */
function pointerOf(context: { by?: "page" | "chunks"; in: number }): Record<string, unknown> {
  return { ...(context.by === undefined ? {} : { by: context.by }), in: context.in };
}

/**
 * A passage hit: its locator, also copies, and its text. A widened hit that carries text gets
 * `context: { by, start, end, chunks, pages? }` and the widened text in text. A hit whose matched range is inside
 * an earlier hit's widened text (merged into it, or simply covered by it) gets `context: { by?, in }` and no text,
 * because hits[in].text already holds it. start/end/chunk/pages always describe the matched chunk. Pure.
 */
function shapePassage(hit: LibraryHit, single: boolean): Record<string, unknown> {
  const context = hit.context;
  const also =
    hit.also === undefined ? {} : { also: hit.also.map((copy) => ({ doc: copy.docId, source: copy.source })) };
  if (context !== undefined && "in" in context) {
    return { ...shapeLocator(hit, single), ...also, context: pointerOf(context) };
  }
  return {
    ...shapeLocator(hit, single),
    ...also,
    ...(context === undefined
      ? {}
      : {
          context: {
            by: context.by,
            start: context.start,
            end: context.end,
            chunks: context.chunks,
            ...(context.pages === undefined ? {} : { pages: context.pages }),
          },
        }),
    text: context === undefined ? hit.text : context.text,
    ...(hit.textTruncated ? { text_truncated: true } : {}),
  };
}

/**
 * The sentence on a library_grep whose path holds no visible document (nothing searched, nothing unreadable): path
 * as the caller gave it, quoted and cut (shown), and kind when given, since it narrows what lies there too. Pure.
 */
function emptyPathNote(path: string, kind: string | undefined): string {
  const what = kind === undefined ? "document" : `document of kind ${kind}`;
  return `No ${what} is at or under ${shown(path)}; without path the whole view is searched.`;
}

/**
 * Where library_grep's path selects, when it names a place in the file system: an absolute path, or one that begins
 * with `~/` (under homeDir), as library_read takes a file's path, given to core as at with homeDir, both as the file
 * system resolves them (onDiskPath), and the directory project was resolved at as root. undefined for no path and for
 * any other path, a source or folder as answers show it, which core takes as path. Reads the file system only.
 */
function grepPlace(
  path: string | undefined,
  homeDir: string,
  project: ResolvedProject | null,
): { at: string; homeDir: string; root?: string } | undefined {
  if (path === undefined || !(isAbsolute(path) || path.startsWith("~/"))) return undefined;
  return {
    at: onDiskPath(path.startsWith("~/") ? join(homeDir, path.slice(2)) : path),
    homeDir: onDiskPath(homeDir),
    ...(project === null ? {} : { root: project.root }),
  };
}

/**
 * library_grep's answer: `{ searched, matched, lines, returned, note?, documents }`, core's counts and the documents
 * listed, each as `{ doc, source, kind, lines, matches }` with its matches as `{ page or line, start, end, text,
 * before?, after? }`: page in a document with pages, line elsewhere; start and end the byte range library_read takes.
 * Pure.
 */
function shapeLibraryGrep(found: GrepResult, note: string | undefined): unknown {
  return {
    searched: found.searched,
    matched: found.matched,
    lines: found.lines,
    returned: found.returned,
    ...noteField(note),
    documents: found.documents.map((doc) => ({
      doc: doc.docId,
      source: doc.source,
      kind: doc.docKind,
      lines: doc.lines,
      matches: doc.matches.map((match) => ({
        ...(match.page === undefined ? { line: match.line } : { page: match.page }),
        start: match.start,
        end: match.end,
        text: match.text,
        ...(match.before === undefined ? {} : { before: match.before }),
        ...(match.after === undefined ? {} : { after: match.after }),
      })),
    })),
  };
}
