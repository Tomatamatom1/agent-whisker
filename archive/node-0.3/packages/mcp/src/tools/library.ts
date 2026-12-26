// library_search keeps no store lock during embedding or reranking.
import { isAbsolute, join } from "node:path";
import {
  CJK_WEAK_COVERAGE,
  canEmbedLibraryQuery,
  cjkCoverage,
  type DocKind,
  type DocumentAt,
  type DocumentRef,
  GREP_DEFAULT_LIMIT,
  type GrepResult,
  type HitLocation,
  keywordCoverage,
  type LibraryHit,
  type LibrarySearchResult,
  markSource,
  onDiskPath,
  type PendingLibrarySearch,
  passagePreview,
  prepareSemantic,
  type QuerySemantic,
  type ResolvedProject,
  SEARCH_CANDIDATES,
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
import { callingSession, MCP_MAX_TIER, type ToolContext } from "./context.ts";
import type { ToolName } from "./definitions.ts";
import { namedIn } from "./document-sessions.ts";
import { evidenceFields, undecidedNote } from "./evidence.ts";
import { GREP_DEADLINE_MS, grepCutNote, stoppedNote } from "./grep.ts";
import { sessionLine } from "./other-store.ts";
import { runSessionGrep, runSessionTool } from "./sessions.ts";
import { counted, isoSecond, joinNotes, listed, noteField, quotedSource, shown } from "./text.ts";

/**
 * It names no command: it repeats on each answer, and registering a project changes the user's registrations, which
 * agents confirm first.
 */
const NO_PROJECT_HINT = "No registered project matches this directory; only the user scope is searched.";

const PDF_PAGE_USAGE =
  "library_read with doc and page returns that whole physical PDF page (pages gives the page numbers), subject to max_bytes; no need to open the source file.";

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
 * Fused scores are at most 8/61; four places separate the leading single-query ranks (1/61 and 1/62 give 0.0164 and
 * 0.0161) while deeper ranks can round to the same value. The order of results already carries the ranking, so further
 * digits only cost context.
 */
const SCORE_DECIMALS = 4;

function shortScore(score: number): number {
  const scale = 10 ** SCORE_DECIMALS;
  return Math.round(score * scale) / scale;
}

function searchUsage(
  queries: string[],
  hits: LibraryHit[],
  pending: PendingLibrarySearch,
  explicit: boolean,
): string[] {
  const originals = hits.map((hit) => {
    const source = hit.textTruncated
      ? pending.found.hits.find(
          (candidate) =>
            candidate.scope === hit.scope && candidate.docId === hit.docId && candidate.ordinal === hit.ordinal,
        )
      : hit;
    return { matches: hit.matchedQueries, text: [...hit.headings, source?.text ?? hit.text].join("\n\n") };
  });
  const weak: number[] = [];
  const details: string[] = [];
  for (const [i, query] of queries.entries()) {
    const texts = originals.filter((item) => item.matches.includes(i)).map((item) => item.text);
    if (
      cjkCoverage(query, "") !== null &&
      !texts.some((text) => (cjkCoverage(query, text) ?? 0) >= CJK_WEAK_COVERAGE)
    ) {
      weak.push(i);
      continue;
    }
    const gap = keywordCoverage(query, texts);
    if (!gap) continue;
    const examples = gap.missing
      .slice(0, 3)
      .map((word) => JSON.stringify(word.length <= 64 ? word : `${Array.from(word).slice(0, 60).join("")}…`));
    if (gap.total === 1) {
      details.push(`Query ${i} matched parts of ${examples[0]}. No returned passage contains that full phrase.`);
    } else {
      details.push(
        `For query ${i}, the best single passage covers ${gap.best} of ${gap.total} keywords, including headings.` +
          (examples.length ? ` Missing from the returned passages: ${examples.join(", ")}.` : ""),
      );
    }
  }
  if (weak.length) {
    const advice = explicit
      ? "add keyword queries in that language and put the original question in question, not queries."
      : "add keyword queries in that language in queries.";
    details.unshift(
      `queries [${weak.join(", ")}] matched few of their CJK words in these results; if the library is mostly in another language, ${advice}`,
    );
  }
  return details;
}

export type LaterSearch = { pending: PendingLibrarySearch; shape(found: LibrarySearchResult): unknown };

/**
 * library_search's semantic reasons are worded from status codes, never from a body or a credential. Sources are read
 * while the handle is open, for the candidates, and checked when the answer is shaped, for the documents it names.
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
    return {
      value: runSessionTool(
        store,
        name,
        args,
        context.cwd,
        context.host.now(),
        context.host.homeDir,
        off,
        callingSession(context.host.env),
      ),
    };
  }
  if (name === "session_grep") return { value: runSessionGrep(store, args, context.cwd) };
  const { cwd } = context;
  const project = store.resolveProject({ cwd, maxTier: MCP_MAX_TIER });
  const scopes = project === null ? ["user"] : [project.scope, "user"];
  const projectView = (): { id: string; name: string | null } | null => {
    if (project === null) return null;
    // addProject writes the name and aliases at the same tier; a registration that bypassed it gives null rather than
    // failing.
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
        ...(args.deep === undefined ? {} : { deep: args.deep as boolean }),
        ...(args.rerank_pool === undefined ? {} : { rerankPool: args.rerank_pool as number }),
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
    const focus = pending.found.evidence?.intent;
    const cross = focus === "decision" || focus === "evolution" || focus === "presence" ? [pending.query] : queries;
    const sessions = sessionLine(
      store,
      cross,
      callingSession(context.host.env),
      pending.maxExcerptBytes,
      args.scope === "project" && project ? cwd : undefined,
      args.folder === undefined && args.kind === undefined,
    );
    const shape = (found: LibrarySearchResult): unknown => {
      const passages = "documents" in found ? [] : [...found.hits, ...(found.more ?? [])];
      const proof = found.evidence;
      const usage =
        "documents" in found || (found.rerank.applied && found.confident === false)
          ? []
          : proof && proof.intent !== "lookup"
            ? proof.status === "absent"
              ? [`No grounded match for ${JSON.stringify(proof.topic)} in this view.`]
              : proof.status === "insufficient" && focus !== "decision" && focus !== "evolution"
                ? searchUsage(queries, found.hits, pending, args.queries !== undefined)
                : [undecidedNote(proof, found.hits.length)].filter((s) => s !== null)
            : searchUsage(queries, found.hits, pending, args.queries !== undefined);
      if (
        !("documents" in found) &&
        proof?.intent === "lookup" &&
        proof.status !== "partial" &&
        proof.missing?.length &&
        !usage.length
      )
        usage.push(`Missing terms include ${proof.missing.map((s) => JSON.stringify(s)).join(", ")}.`);
      const single = queries.length === 1;
      const empty =
        (found.confident !== false || proof?.status === "absent" || proof?.status === "incomplete") &&
        ("documents" in found ? found.documents : found.hits).length === 0;
      const coverageNote = emptyNote(found, empty, pending.limit, {
        project: project !== null && searchScopes.includes(project.scope),
        user: searchScopes.includes("user"),
        kind: args.kind as string | undefined,
        folder: args.folder as string | undefined,
        sessions: "first" in sessions,
        unsearched,
      });
      const unreadable =
        found.dropped === 0 || empty
          ? null
          : `${counted(found.dropped, "matching passage", "matching passages")} could not be read and ${found.dropped === 1 ? "was" : "were"} left out.`;
      const standIn =
        args.queries === undefined && queries[0] !== args.question
          ? longQuestionNote(found.rerank.applied)
          : !single && !questioned && found.rerank.applied
            ? questionFromQueries(Math.max(0, queries.indexOf(pending.query)))
            : null;
      const count = "documents" in found ? found.documents.length : passages.length;
      const partial = pending.found.moreCandidates && count < pending.limit && found.confident !== false;
      const extra = partial
        ? "More indexed passages matched than this search examined. " +
          (args.deep === true
            ? "Narrow by folder or use library_grep for literal matches."
            : "Retry library_search with deep: true to check more passages.")
        : null;
      const note = joinNotes(adjusted, standIn, coverageNote, extra, unreadable, found.stale ? STALE_INDEX_NOTE : null);
      const result = {
        project: view,
        ...(view === null ? { hint: NO_PROJECT_HINT } : {}),
        ...(usage.length === 0 ? {} : { usage }),
        ...(partial ? { complete: false } : {}),
        ...(found.stale ? { stale: true } : {}),
        rerank: found.rerank,
        ...(found.semantic === undefined ? {} : { semantic: found.semantic }),
        ...evidenceFields(found, pending.maxExcerptBytes),
        ...(found.confident === false ? { confident: false } : {}),
        ...noteField(note),
        ...(found.titles
          ? {
              titles: found.titles.map(({ docId, version, title, source }) => ({ doc: docId, version, title, source })),
            }
          : {}),
        ...("documents" in found
          ? {
              documents: found.documents.map((item) => ({
                doc: item.docId,
                version: item.version,
                scope: item.scope,
                score: shortScore(item.score),
                matched_queries: item.matchedQueries,
                ...semanticOnly(item),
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
                ...(item.relevance == null ? {} : { relevance: item.relevance }),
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
      if (args.max_excerpt_bytes !== undefined || pending.limit > 8 || !("hits" in result) || "documents" in found)
        return result;
      return compactPassages(result, found, queries);
    };
    return { later: { pending, shape } };
  }

  if (name === "library_read") {
    const paths = PATH_ARGUMENTS.filter((key) => args[key] !== undefined);
    const path = args.doc === undefined ? paths[0] : undefined;
    const others = path === undefined ? paths : paths.slice(1);
    const named = path === undefined ? null : documentAt(store, scopes, args[path] as string, context.host.homeDir);
    // A path names a document in the scope it was found in, not by its id across the visible scopes.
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
      // A hit's byte offsets, in no schema: read as whole chunks.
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
      // Quoted, so that a stored file name cannot read as a sentence of the answer's own.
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
    return { value: shapeLibraryGrep(found, note, listDocuments) };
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
  // Otherwise indistinguishable from a mistyped folder.
  const emptyFolder =
    args.folder !== undefined && listed.total === 0
      ? `Nothing matched under folder ${cut(String(args.folder), FOLDER_MAX_BYTES)}; count_by: "folder" without folder lists the folders that hold documents.`
      : null;
  if (countBy !== undefined) {
    // Core names the limit it was given; the caller may have called it max_results.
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

type DocumentIdentity = { version: string; title: string; source: string; scope: string } & Record<string, unknown>;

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
 * source_modified lets the caller judge the record's age; ingested beside it says the copy is older than the file.
 */
function markFields(mark: SourceMark | null): Record<string, unknown> {
  if (mark === null) return {};
  if ("gone" in mark) return { source_gone: true };
  return {
    ...(mark.ingestedMs === undefined ? {} : { ingested: isoSecond(mark.ingestedMs) }),
    source_modified: isoSecond(mark.modifiedMs),
  };
}

type Coverage = {
  project: boolean;
  user: boolean;
  kind: string | undefined;
  folder: string | undefined;
  sessions: boolean;
  unsearched: number;
};

/**
 * One sentence, since it enters a model's context whenever it appears: what was searched, what was not, that the answer
 * proves no absence, and only the ways to widen that can find more in this mode.
 */
function emptyNote(found: LibrarySearchResult, empty: boolean, limit: number, coverage: Coverage): string | null {
  const passages = !("documents" in found);
  if (found.evidence?.status === "partial" && found.evidence.intent === "lookup")
    return "Only vector similarity matched. Verify the original passages before drawing a conclusion.";
  if (found.evidence?.status === "supported" && found.evidence.chain.length && empty)
    return "Earlier versions hold the evidence. Read the versions and byte ranges in evidence.chain.";
  if (found.evidence?.status === "partial")
    return "Only part of the question has evidence. Check evidence.missing before drawing a conclusion.";
  if (!empty && found.confident !== false) return null;
  const where =
    coverage.project && coverage.user
      ? "the current project and the user library"
      : coverage.project
        ? "the current project"
        : "the user library";
  const filters = [
    ...(coverage.kind === undefined ? [] : [`kind ${coverage.kind}`]),
    ...(coverage.folder === undefined ? [] : [`folder ${cut(coverage.folder, FOLDER_MAX_BYTES)}`]),
  ];
  const unit = passages ? "passage" : "document";
  const searched = `${where}${filters.length === 0 ? "" : ` (${filters.join(", ")})`}`;
  const project = `${coverage.project ? "other " : ""}registered project`;
  const outside = coverage.unsearched ? ` ${counted(coverage.unsearched, project, `${project}s`)} outside scope.` : "";
  const sessions = coverage.sessions ? "" : " Sessions unchecked.";
  const unread = empty && found.dropped > 0;
  const status = unread
    ? `${counted(found.dropped, "unreadable match", "unreadable matches")}`
    : empty
      ? `No indexed ${unit} matched`
      : `No high-confidence ${unit}`;
  const unsent = found.rerank.applied ? (found.rerank.unsent ?? 0) : 0;
  const next = found.titles
    ? "Title matches only. Open a doc with library_read."
    : unread && passages && found.dropped >= limit
      ? "Raise limit to read past unreadable matches."
      : unsent > 0
        ? `Try rerank_pool: ${SEARCH_CANDIDATES} to rank ${counted(unsent, "more candidate", "more candidates")}.`
        : passages && found.rerank.applied
          ? "Try rerank: false to see keyword matches."
          : "Try alternate terms or translations.";
  return `${status} in ${searched}.${outside}${sessions} ${next}`;
}

/** Removed or replaced documents are never in an answer, even from a stale index. */
const STALE_INDEX_NOTE =
  "The document index could not be brought up to date for this search, so documents added or changed since its last update may be missing.";

/** core's MAX_QUERY_BYTES in tokenize.ts. */
const QUERY_MAX_BYTES = 1024;

/**
 * Cut back to the last whitespace only when it lies in the head's second half: CJK text without spaces is cut where the
 * bytes end. The judge still reads the whole question.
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

function queriesOf(args: Record<string, unknown>): string[] {
  return (args.queries as string[] | undefined) ?? [standInQuery(args.question as string)];
}

export function prepareLibrarySemantic(
  args: Record<string, unknown>,
  host: ToolContext["host"],
): Promise<QuerySemantic | undefined> {
  const queries = queriesOf(args);
  const terms = {
    queries,
    ...(typeof args.question === "string" ? { question: args.question } : {}),
    ...(typeof args.folder === "string" ? { folder: args.folder } : {}),
  };
  if (!canEmbedLibraryQuery(terms) || !queries.some((query) => query.trim())) return Promise.resolve(undefined);
  return prepareSemantic(host, terms);
}

/** Without a judge nothing read the rest of the question. */
function longQuestionNote(judged: boolean): string {
  const head =
    "queries was not given and question is longer than a query may be (1024 bytes), so its head was searched as the one query";
  return judged ? `${head}; the judge read all of question.` : `${head}.`;
}

function questionFromQueries(index: number): string {
  return `No question was given, so the judge ranked by queries[${index}].`;
}

function semanticOnly(hit: HitLocation | LibraryHit) {
  return hit.semantic && !hit.matchedQueries.length ? { semantic_only: true } : {};
}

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
    ...semanticOnly(item),
    ...("relevance" in item && item.relevance !== undefined ? { relevance: item.relevance } : {}),
  };
}

function shapeMore(item: HitLocation, single: boolean): Record<string, unknown> {
  return { ...shapeLocator(item, single), ...(item.context === undefined ? {} : { context: pointerOf(item.context) }) };
}

function pointerOf(context: { by?: "page" | "chunks"; in: number }): Record<string, unknown> {
  return { ...(context.by === undefined ? {} : { by: context.by }), in: context.in };
}

/**
 * A hit whose matched range is inside an earlier hit's widened text gets `context: { by?, in }` and no text, because
 * hits[in].text already holds it. start/end/chunk/pages always describe the matched chunk.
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

/** Antigravity sends replies of 10,000 bytes to a file. Locators take priority over this soft target. */
function compactPassages(
  answer: { hits: Record<string, unknown>[]; more?: Record<string, unknown>[] },
  found: Extract<LibrarySearchResult, { hits: unknown }>,
  queries: string[],
) {
  const budget = 10_000;
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  if (bytes(answer) < budget) return answer;
  const single = queries.length === 1;
  const chunks = found.hits.map(({ context: _, ...hit }) => shapePassage(hit, single));
  const chosen = new Set<number>();
  const included = (hit: HitLocation | LibraryHit, i: number) =>
    chosen.has(hit.context && "in" in hit.context ? hit.context.in : i);
  const render = () => ({
    ...answer,
    hits: found.hits.map((hit, i) => (included(hit, i) ? answer.hits[i] : chunks[i])),
    ...(found.more
      ? { more: found.more.map((hit, i) => (included(hit, -1) ? answer.more?.[i] : shapeLocator(hit, single))) }
      : {}),
  });
  const originals = chunks.slice();
  for (let i = chunks.length - 1; i >= 0; i--) {
    if (i < 3 && bytes(render()) < budget) break;
    const hit = found.hits[i];
    if (hit) chunks[i] = shapePassage(passagePreview(hit, queries), single);
  }
  // Restore a window and every pointer to it together. Prefer windows shared by several hits.
  const groups = found.hits.flatMap((hit, index) => {
    if (!hit.context || "in" in hit.context) return [];
    const shared = found.hits.filter((h) => h.context && "in" in h.context && h.context.in === index).length;
    chosen.add(index);
    const cost = bytes(render());
    chosen.delete(index);
    return [{ index, shared, cost }];
  });
  for (const { index } of groups.sort((a, b) => b.shared - a.shared || a.cost - b.cost)) {
    chosen.add(index);
    if (bytes(render()) >= budget) chosen.delete(index);
  }
  for (const [i, original] of originals.entries()) {
    const preview = chunks[i];
    if (!preview?.text_truncated) continue;
    chunks[i] = original;
    if (bytes(render()) >= budget) chunks[i] = preview;
  }
  return render();
}

function emptyPathNote(path: string, kind: string | undefined): string {
  const what = kind === undefined ? "document" : `document of kind ${kind}`;
  return `No ${what} is at or under ${shown(path)}; without path the whole view is searched.`;
}

/** undefined for a source or folder as answers show it, which core takes as path. */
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

function shapeLibraryGrep(found: GrepResult, note: string | undefined, listDocuments: boolean): unknown {
  return {
    searched: found.searched,
    matched: found.matched,
    lines: found.lines,
    returned: found.returned,
    ...noteField(note),
    documents: found.documents.map((doc) => ({
      doc: doc.docId,
      ...(listDocuments && { title: doc.title }),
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
