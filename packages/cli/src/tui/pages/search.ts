import type { CallResult } from "../data/call.ts";
import type { Model, SearchHit, SearchMode, SearchOverlay, SessionItemJson, SessionJson } from "../model.ts";
import type { Row } from "../term/screen.ts";
import { type Hint, type Input, inputRow, line, listRows, wrapped } from "../ui/widgets.ts";

type Call = (argv: string[]) => Promise<CallResult>;
type DocumentHit = Extract<SearchHit, { kind: "library" }>;

export function newSearch(mode: SearchMode, input: Input = { text: "", cursor: 0 }, ranked = false): SearchOverlay {
  return {
    mode,
    input,
    ranked,
    hits: null,
    avoided: null,
    sel: 0,
    view: { top: 0 },
    error: null,
    openWhenReady: false,
    reader: null,
  };
}

export async function findHits(search: SearchOverlay, call: Call): Promise<void> {
  const term = search.input.text.trim();
  const query = term.startsWith("-") ? ["--", term] : [term];
  const docs: SearchHit[] = [];
  const sessions: SearchHit[] = [];
  const errors: string[] = [];
  if (search.mode !== "sessions") {
    const result = await call([
      "search",
      "--limit",
      "10",
      "--group",
      "document",
      ...(search.ranked ? [] : ["--no-rerank", "--no-semantic"]),
      ...query,
    ]);
    if (result.ok) {
      const json = result.json as {
        titles?: Omit<DocumentHit, "ordinal" | "text" | "kind">[];
        documents?: (Omit<DocumentHit, "text" | "kind"> & { excerpt: string })[];
        avoided?: SearchOverlay["avoided"];
      };
      for (const { excerpt, ...hit } of json.documents ?? []) docs.push({ ...hit, text: excerpt, kind: "library" });
      for (const hit of json.titles ?? [])
        docs.push({ ...hit, kind: "library", ordinal: 0, text: hit.source, titleOnly: true });
      search.avoided = json.avoided ?? null;
    } else errors.push(result.message);
  }
  if (search.mode !== "library") {
    const result = await call(["sessions", "search", "--limit", "10", "--no-subagents", ...query]);
    if (result.ok) {
      const json = result.json as { hits?: SessionJson[]; titled?: SessionJson[] };
      for (const hit of [...(json.hits ?? []), ...(json.titled ?? [])]) sessions.push({ ...hit, kind: "sessions" });
    } else errors.push(result.message);
  }
  search.error = [...new Set(errors)].join(" · ") || null;
  // The two rankings use different scores. Alternate without reordering either list.
  search.hits = [];
  for (let i = 0; i < Math.max(docs.length, sessions.length); i++) {
    const doc = docs[i],
      session = sessions[i];
    if (doc) search.hits.push(doc);
    if (session) search.hits.push(session);
  }
}

function pages(m: Model, hit: DocumentHit): string {
  if (!hit.pages) return "";
  const [first, last] = hit.pages;
  return m.t("searchPage", first === last ? first : `${first}–${last}`);
}

export async function readHit(m: Model, search: SearchOverlay, hit: SearchHit, call: Call): Promise<void> {
  const document = hit.kind === "library";
  const reader = {
    title: hit.title || (document ? hit.source : hit.session),
    location: document
      ? [hit.titleOnly ? m.t("searchTitleOnly") : m.t("searchChunk", hit.ordinal), pages(m, hit), hit.source]
          .filter(Boolean)
          .join(" · ")
      : `${hit.harness} · ${hit.session}`,
    top: 0,
    text: m.t("loading"),
  };
  search.reader = reader;
  const result = await call(
    document
      ? [
          "read",
          hit.docId,
          "--version",
          hit.version,
          ...(hit.titleOnly ? [] : ["--chunk", String(hit.ordinal), "--after", "1"]),
        ]
      : [
          "sessions",
          "read",
          hit.session,
          ...(hit.at === undefined ? ["--tail", "8"] : ["--at", String(hit.at), "--before", "0", "--after", "5"]),
        ],
  );
  if (!result.ok) reader.text = m.t("failed", result.message);
  else if (document) reader.text = (result.json as { text: string }).text;
  else
    reader.text = ((result.json as { items: SessionItemJson[] }).items ?? [])
      .map(
        (item) =>
          `[${item.at}] ${item.role}${item.origin ? ` (${item.origin})` : ""}${item.cut ? " …" : ""}\n${item.text}`,
      )
      .join("\n\n");
}

function readerText(m: Model, text: string): Row[] {
  return wrapped(text, m.cols, m.paint.ambiguous, undefined, 1);
}

export function searchRows(m: Model, search: SearchOverlay, height: number): Row[] {
  const { t, cols, paint, glyphs } = m;
  const a = paint.ambiguous;
  const reader = search.reader;
  if (reader) {
    const body = readerText(m, reader.text);
    const room = Math.max(1, height - 2);
    reader.top = Math.min(reader.top, Math.max(0, body.length - room));
    return [
      line(` ${reader.title}`, { bold: true }),
      line(` ${reader.location}`, { dim: true }),
      ...body.slice(reader.top, reader.top + room),
    ];
  }
  const label =
    search.mode === "all" ? t("searchAll") : search.mode === "sessions" ? t("searchSessions") : t("searchLibrary");
  const info = [search.ranked ? t("searchRanked") : t("searchLocal")];
  if (search.mode === "library" && m.store?.project) info.push(`${m.store.project} + ${m.t("viewUser")}`);
  const avoided = search.avoided;
  const rows: Row[] = [
    [
      { text: ` ${label}`, style: { bold: true } },
      { text: ` · ${info.join(" · ")}`, style: { dim: true } },
    ],
    inputRow(` ${glyphs.prompt} `, search.input, cols, a),
  ];
  if (search.error) rows.push(line(` ${t("failed", search.error)}`, { fg: "red" }));
  if (avoided && (avoided.excluded || avoided.removed))
    rows.push(line(` ${t("searchAvoided", avoided.removed, avoided.excluded)}`, { dim: true }));
  if (!search.input.text.trim()) return [...rows, line(` ${t("searchTip")}`, { dim: true })];
  if (search.hits === null) return [...rows, line(` ${t("loading")}`, { dim: true })];
  if (search.hits.length === 0) return search.error ? rows : [...rows, line(` ${t("searchNone")}`, { dim: true })];
  const items = search.hits.map((hit) => {
    const doc = hit.kind === "library";
    const label = doc
      ? [
          hit.tier === "open" ? glyphs.open : glyphs.personal,
          hit.titleOnly ? t("searchTitleOnly") : t("searchLibrary"),
          pages(m, hit),
        ]
          .filter(Boolean)
          .join(" ")
      : hit.harness;
    const text = (doc ? hit.text : (hit.excerpt ?? hit.recent ?? "")).replace(/\s+/gu, " ").trim();
    const rows: Row[] = [
      [
        { text: ` ${label}  `, style: { dim: true } },
        { text: hit.title || (doc ? hit.source : hit.session), style: { bold: true } },
      ],
    ];
    if (text) rows.push(line(`   ${text}`, { dim: true }));
    return { selectable: true, rows };
  });
  return [...rows, ...listRows(items, search.sel, height - rows.length, cols, search.view, glyphs, paint, t)];
}

export function searchHints(m: Model, search: SearchOverlay): Hint[] {
  const t = m.t;
  if (search.reader)
    return [
      { key: "↑↓", label: t("kScroll"), prio: 8 },
      { key: "Esc", label: t("searchResults"), prio: 9 },
    ];
  const hints: Hint[] = [];
  if (search.hits?.length)
    hints.push({ key: "↵", label: t("kRead"), prio: 10 }, { key: "↑↓", label: t("kMove"), prio: 6 });
  hints.push({ key: "Tab", label: t("searchFilter"), prio: 9 });
  if (search.mode !== "sessions" && (m.models.decide || m.models.embed) && search.input.text.trim() && !search.ranked)
    hints.push({ key: "^R", label: t("searchRank"), prio: 7 });
  hints.push({ key: "Esc", label: t("kBack"), prio: 8 });
  return hints;
}
