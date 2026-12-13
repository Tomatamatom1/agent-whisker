// Validate budgets and probe before embedding. Keep store handles closed across network requests.
import {
  canEmbedLibraryQuery,
  type DocKind,
  type DocumentRef,
  embedSettings,
  finishLibrarySearch,
  type HitContext,
  type HitLocation,
  type LibrarySearchResult,
  prepareSemantic,
  probeStore,
  type ResolvedProject,
  resultLimit,
  SEARCH_MAX_QUERIES,
  type SourceMark,
  type Store,
  scoringLimit,
  sourceMarks,
  startLibrarySearch,
} from "@agent-whisker/core";
import {
  type Command,
  displayBody,
  displayField,
  EXIT,
  integerOption,
  parseCommandArgs,
  UsageError,
  writeResult,
} from "../command.ts";
import { documentPath, markerChecker } from "../exclusion.ts";
import { currentView, VIEW_MAX_TIER, withStore } from "../store-access.ts";
import { docKindOption } from "./catalog.ts";

import { evidenceLines } from "./evidence.ts";

const OPTIONS = {
  limit: { type: "string" },
  deep: { type: "boolean" },
  "rerank-pool": { type: "string" },
  kind: { type: "string" },
  folder: { type: "string" },
  question: { type: "string" },
  group: { type: "string" },
  "max-excerpt-bytes": { type: "string" },
  "no-rerank": { type: "boolean" },
  "no-semantic": { type: "boolean" },
  widen: { type: "boolean" },
  "eval-reserve-per-query": { type: "string" },
} as const;

const AVOIDED_MAX = 100_000;

/** Text output leaves it out, so its bytes stay as they were; MCP's answers do not carry it. */
type Avoided = { removed: number; excluded: number };

type SearchProject = { projectId: string; name: string } | null;

export const searchCommand: Command = {
  name: "search",
  summary: "Search the documents of the current project and the user's notes",
  usage:
    "agent-whisker search <query>… [--limit <n>] [--deep] [--rerank-pool <n>] [--kind <kind>] [--folder <folder>] [--question <text>] [--no-rerank] [--no-semantic] [--group document] [--max-excerpt-bytes <n>] [--widen]",
  help: "Supply up to 8 queries of 1024 UTF-8 bytes each. Use “exact phrase” for adjacent tokens in order.",
  needsStore: true,
  checksIntegrity: false,
  async run(ctx) {
    const { values, positionals } = parseCommandArgs(ctx.args, OPTIONS, { min: 0, max: Number.POSITIVE_INFINITY });
    if (positionals.length === 0) throw new UsageError("search needs at least one query");
    if (positionals.length > SEARCH_MAX_QUERIES)
      throw new UsageError(`search takes at most ${SEARCH_MAX_QUERIES} queries, got ${positionals.length}`);
    const kind = docKindOption(values.kind);
    const limit = resultLimit(integerOption(values.limit, "limit"), values.group);
    const rerankPool = scoringLimit(integerOption(values["rerank-pool"], "rerank-pool"));
    const maxExcerptBytes = integerOption(values["max-excerpt-bytes"], "max-excerpt-bytes");
    const evalReservePerQuery = integerOption(values["eval-reserve-per-query"], "eval-reserve-per-query");
    const terms = {
      queries: positionals,
      ...(values.question === undefined ? {} : { question: values.question }),
      ...(values.folder === undefined ? {} : { folder: values.folder }),
      ...(values.group === undefined ? {} : { group: values.group as "document" }),
      ...(evalReservePerQuery === undefined ? {} : { evalReservePerQuery }),
    };
    const asked = values["no-semantic"] !== true;
    if (asked && embedSettings(ctx.host.env).state === "on") probeStore({ home: ctx.home });
    const semantic = asked && canEmbedLibraryQuery(terms) ? await prepareSemantic(ctx.host, terms) : undefined;
    const { pending, project, sources, hidden, resolved } = withStore(ctx, (store) => {
      const view = currentView(store, ctx.cwd);
      const docKinds: DocKind[] | undefined = kind === undefined ? undefined : [kind];
      const pending = startLibrarySearch(
        store,
        {
          scopes: view.scopes,
          maxTier: view.maxTier,
          ...terms,
          limit,
          ...(values.deep ? { deep: true } : {}),
          rerankPool,
          ...(docKinds === undefined ? {} : { docKinds }),
          ...(maxExcerptBytes === undefined ? {} : { maxExcerptBytes }),
          ...(values["no-rerank"] === true || evalReservePerQuery !== undefined ? { rerank: false } : {}),
          ...(values.widen === true ? { widen: true } : {}),
          ...(semantic === undefined ? {} : { semantic }),
        },
        ctx.host.env,
      );
      const sources = store.documentSources({
        scopes: view.scopes,
        maxTier: view.maxTier,
        docs: pending.found.hits.map(({ scope, docId, version }) => ({ scope, docId, version })),
      });
      const hidden = ctx.json
        ? store.catalog({
            scopes: view.scopes,
            maxTier: view.maxTier,
            removed: true,
            limit: AVOIDED_MAX,
            ...(docKinds === undefined ? {} : { docKinds }),
            ...(values.folder === undefined ? {} : { folder: values.folder }),
          }).documents
        : [];
      return { pending, project: projectOf(store, view.project), sources, hidden, resolved: view.project };
    });
    const result = await finishLibrarySearch(pending, ctx.host);
    const mark = sourceMarks(sources, ctx.host.homeDir);
    const marked = markerChecker();
    const avoided: Avoided = { removed: 0, excluded: 0 };
    for (const doc of hidden) {
      const path = documentPath(doc, ctx.host.homeDir, resolved);
      if (path !== null && marked(path)) avoided.excluded++;
      else avoided.removed++;
    }
    // stdout counts as a terminal also with stdin redirected.
    const tty = (ctx.host.tty?.isOutTTY?.() ?? ctx.host.tty?.isTTY()) === true;
    writeResult(ctx, { ...withMarks(result, mark), project, avoided }, searchText(result, project, ctx.cwd, mark, tty));
    return EXIT.ok;
  },
};

function markFields(mark: SourceMark | null): Record<string, unknown> {
  if (mark === null) return {};
  if ("gone" in mark) return { sourceGone: true };
  return {
    ...(mark.ingestedMs === undefined ? {} : { ingested: isoSecond(mark.ingestedMs) }),
    sourceModified: isoSecond(mark.modifiedMs),
  };
}

function isoSecond(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

function withMarks(result: LibrarySearchResult, mark: (item: DocumentRef) => SourceMark | null): LibrarySearchResult {
  if ("documents" in result)
    return { ...result, documents: result.documents.map((doc) => ({ ...doc, ...markFields(mark(doc)) })) };
  return {
    ...result,
    hits: result.hits.map((hit) => ({ ...hit, ...markFields(mark(hit)) })),
    ...(result.more === undefined ? {} : { more: result.more.map((item) => ({ ...item, ...markFields(mark(item)) })) }),
  };
}

function projectOf(store: Store, project: ResolvedProject | null): SearchProject {
  if (project === null) return null;
  const row = store.state.projects({ maxTier: VIEW_MAX_TIER }).find((p) => p.projectId === project.projectId);
  return { projectId: project.projectId, name: row?.name ?? "" };
}

function searchText(
  result: LibrarySearchResult,
  project: SearchProject,
  cwd: string,
  mark: (item: DocumentRef) => SourceMark | null,
  tty: boolean,
): string[] {
  const items: {
    location: Omit<HitLocation, "relevance" | "context">;
    text?: string;
    chunks?: number;
    titleMatch?: true;
    context?: HitContext;
  }[] =
    "documents" in result
      ? result.documents.map((doc) => ({
          location: doc,
          text: doc.excerpt,
          chunks: doc.chunks,
          ...(doc.titleMatch ? { titleMatch: true as const } : {}),
        }))
      : [
          ...result.hits.map((hit) => ({
            location: hit,
            text: hit.text,
            ...(hit.context === undefined ? {} : { context: hit.context }),
          })),
          ...(result.more ?? []).map((item) => ({
            location: item,
            ...(item.context === undefined ? {} : { context: item.context }),
          })),
        ];
  const lines: string[] = result.titles
    ? [
        "Title matches only",
        ...result.titles.flatMap((doc) => [
          displayField(doc.title),
          `    agent-whisker read ${doc.docId} --version ${doc.version}`,
        ]),
      ]
    : items.length === 0
      ? ["no results"]
      : [];
  for (const [index, item] of items.entries()) {
    if (index > 0) lines.push("");
    lines.push(...locationLines(item.location, index + 1, mark(item.location)));
    if (item.titleMatch) lines.push("    title match");
    if (item.chunks !== undefined) lines.push(`    candidate chunks: ${item.chunks}`);
    const context = item.context;
    if (context !== undefined && "in" in context) {
      const how = context.by === undefined ? "" : `widened to ${widening(context.by)}; `;
      lines.push(`    ${how}its text is shown under [${context.in + 1}]`);
      continue;
    }
    if (context !== undefined) {
      const pages = context.pages === undefined ? "" : `, PDF pages ${pageText(context.pages)}`;
      lines.push(
        `    widened to ${widening(context.by)}: the text below is bytes ${context.start}-${context.end}, chunks ${context.chunks[0]}-${context.chunks[1]}${pages}`,
      );
    }
    const text = context === undefined ? item.text : context.text;
    if (text) lines.push(displayBody(text.endsWith("\n") ? text.slice(0, -1) : text, tty));
  }
  if (project === null)
    lines.push(
      `note: no project for ${displayField(cwd)}; searched only the user scope (register one with: agent-whisker project add)`,
    );
  lines.push(...evidenceLines(result));
  if (result.confident === false && !result.evidence)
    lines.push("note: no scored candidate reached the relevance threshold");
  if (!result.rerank.applied && result.rerank.reason !== "switched off")
    lines.push(`note: rerank not applied: ${result.rerank.reason}`);
  if (result.semantic?.applied === false)
    lines.push(`note: semantic search not applied: ${displayField(result.semantic.reason)}`);
  if (result.dropped > 0) {
    const one = result.dropped === 1;
    lines.push(
      `note: ${result.dropped} matching ${one ? "chunk" : "chunks"} could not be read and ${one ? "was" : "were"} left out`,
    );
  }
  if (result.stale)
    lines.push(
      "note: the index has not caught up with the store, so results may be incomplete (run: agent-whisker index)",
    );
  return lines;
}

function pageText(pages: readonly [number, number]): string {
  return pages[0] === pages[1] ? String(pages[0]) : `${pages[0]}-${pages[1]}`;
}

function widening(by: "page" | "chunks"): string {
  return by === "page" ? "its page" : "its neighbouring chunks";
}

function locationLines(
  item: Omit<HitLocation, "relevance" | "context">,
  rank: number,
  mark: SourceMark | null,
): string[] {
  const headings = item.headings.length === 0 ? "(no heading)" : item.headings.map(displayField).join(" > ");
  const read = `    agent-whisker read ${item.docId} --version ${item.version}`;
  const moved =
    mark === null ? "" : "gone" in mark ? " (file gone)" : mark.ingestedMs === undefined ? "" : " (file modified)";
  return [
    `[${rank}] ${displayField(item.source)}${moved}`,
    `    ${headings}`,
    `    scope: ${displayField(item.scope)}; score: ${item.score.toFixed(4)}; queries: ${item.matchedQueries.length === 0 ? "none (found by meaning)" : item.matchedQueries.join(", ")}`,
    `    chunk: ${item.ordinal}; section: ${item.section < 0 ? "none" : item.section}`,
    ...(item.pages === undefined ? [] : [`    PDF pages: ${pageText(item.pages)}`, `${read} --page ${item.pages[0]}`]),
    `${read} --chunk ${item.ordinal} --before 1 --after 1`,
    `${read} --start ${item.start} --end ${item.end}`,
  ];
}
