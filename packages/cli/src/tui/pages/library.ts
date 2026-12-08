import type { DocJson, Model } from "../model.ts";
import type { Row, Span } from "../term/screen.ts";
import { displayWidth, fit } from "../term/width.ts";
import { fitRow, type Item, line, listRows, wrapped } from "../ui/widgets.ts";
import { noteRow, tierGlyph, titleRow } from "./common.ts";

export function facetDocs(model: Model): DocJson[] {
  const page = model.library;
  const docs = page.docs ?? [];
  if (page.facet === 1) return docs.filter((doc) => doc.tier === "personal");
  if (page.facet === 2) return docs.filter((doc) => doc.tier === "open");
  if (page.facet === 3) return page.hidden ?? [];
  return docs;
}

function flowRows(model: Model, width: number): Row[] {
  const t = model.t;
  const g = model.glyphs;
  const docs = model.library.docs ?? [];
  const hidden = model.library.hidden?.length ?? 0;
  const local = docs.filter((doc) => doc.tier === "personal").length;
  const cloud = docs.filter((doc) => doc.tier === "open").length;
  const a = model.paint.ambiguous;
  const source: Span[] = [{ text: ` ${t("flowSources")} `, style: { bold: true } }];
  const gate: Span[] = [
    { text: `[${t("flowGate")}: ` },
    { text: t("flowVisible", docs.length) },
    { text: " | ", style: { dim: true } },
    { text: `${g.hidden}${g.void} ${t("flowHidden", hidden)}`, style: { dim: true } },
    { text: "]" },
  ];
  const boundary: Span[] = [
    { text: `[${t("flowBoundary")}: ` },
    { text: `${g.personal} ${t("flowLocal", local)}` },
    { text: " | ", style: { dim: true } },
    { text: `${g.open} ${t("flowCloud", cloud)}` },
    { text: "]" },
  ];
  const arrow: Span = { text: ` ${g.arrow} `, style: { dim: true } };
  const one: Row = [...source, arrow, ...gate, arrow, ...boundary];
  const rows: Row[] =
    displayWidth(one.map((span) => span.text).join(""), a) <= width
      ? [one]
      : [source, [{ text: " " }, arrow, ...gate], [{ text: " " }, arrow, ...boundary]];
  rows.push(...wrapped(t("flowNote"), width, a, { dim: true }, 1).slice(0, 2));
  return rows.map((row) => fitRow(row, width, a));
}

function facetRow(model: Model, width: number): Row {
  const t = model.t;
  const g = model.glyphs;
  const docs = model.library.docs ?? [];
  const counts = [
    docs.length,
    docs.filter((doc) => doc.tier === "personal").length,
    docs.filter((doc) => doc.tier === "open").length,
    model.library.hidden?.length ?? 0,
  ];
  const long = [
    t("facetAll"),
    `${g.personal} ${t("facetPersonal")}`,
    `${g.open} ${t("facetOpen")}`,
    `${g.hidden}${g.void} ${t("facetHidden")}`,
  ];
  const short = [t("facetAll").split(" ")[0] ?? "", g.personal, g.open, `${g.hidden}${g.void}`];
  const label = (texts: string[]) => texts.map((text, index) => `${text} ${counts[index]}`);
  const room = (texts: string[]) => texts.reduce((sum, text) => sum + displayWidth(text, model.paint.ambiguous) + 3, 1);
  const labels = room(label(long)) <= width ? label(long) : label(short);
  const spans: Span[] = [{ text: " " }];
  labels.forEach((label, index) => {
    spans.push({
      text: ` ${label} `,
      style: index === model.library.facet ? { inverse: true, bold: true } : { dim: true },
    });
    spans.push({ text: " " });
  });
  return fitRow(spans, width, model.paint.ambiguous);
}

function libraryItems(model: Model, width: number): Item[] {
  const a = model.paint.ambiguous;
  const g = model.glyphs;
  return facetDocs(model).map((doc) => {
    const hidden = model.library.facet === 3;
    const glyph = hidden ? (doc.excluded ? g.void : g.hidden) : tierGlyph(model, doc.tier);
    const tag = hidden ? (doc.excluded ? model.t("libExcludedTag") : model.t("libHiddenTag")) : doc.docKind;
    const tagWidth = Math.min(18, displayWidth(tag, a) + 1);
    const room = Math.max(6, width - 4 - tagWidth);
    return {
      key: `${doc.scope} ${doc.docId}`,
      selectable: true,
      rows: [
        [
          { text: `${glyph} `, ...(hidden ? { style: { dim: true } } : {}) },
          { text: fit(doc.title || doc.source, room, a), ...(hidden ? { style: { dim: true } } : {}) },
          { text: fit(` ${tag}`, tagWidth, a), style: { dim: true } },
        ],
        ...(width >= 72 ? [[{ text: `   ${fit(doc.source, width - 4, a)}`, style: { dim: true } }] as Row] : []),
      ],
    };
  });
}

export function libraryListRows(model: Model, width: number, height: number): Row[] {
  const page = model.library;
  if (page.error !== null) return [noteRow(page.error)];
  if (page.docs === null) return [noteRow(model.t("loading"))];
  const head = [...flowRows(model, width), facetRow(model, width)];
  const items = libraryItems(model, width);
  if (items.length === 0) return [...head, noteRow(model.t("libNone"))];
  return [
    ...head,
    ...listRows(items, page.sel, height - head.length, width, page.view, model.glyphs, model.paint, (k, n) =>
      model.t(k, n),
    ),
  ];
}

export function libraryDetailRows(model: Model, width: number, focused: boolean): Row[] {
  const doc = facetDocs(model)[model.library.sel];
  if (doc === undefined) return [];
  const a = model.paint.ambiguous;
  const t = model.t;
  const rows: Row[] = [fitRow(titleRow(doc.title || doc.source, focused), width, a)];
  rows.push(
    ...wrapped(
      `${tierGlyph(model, doc.tier)} ${doc.tier === "open" ? t("tierOpen") : t("tierPersonal")}`,
      width,
      a,
      undefined,
      1,
    ),
  );
  rows.push(...wrapped(t("docDetail", doc.docKind, doc.bytes, doc.source), width, a, { dim: true }, 1));
  rows.push(line(` ${doc.docId} · ${doc.scope}`, { dim: true }));
  if (model.library.facet === 3)
    rows.push(
      line(
        ` ${doc.excluded ? `${model.glyphs.void} ${t("libExcludedTag")}` : `${model.glyphs.hidden} ${t("libHiddenTag")}`}`,
        { fg: "yellow" },
      ),
    );
  return rows;
}
