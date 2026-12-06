// The Agents page (what `install --dry-run` would do for each agent program, previewed only) and the Models & doctor
// page (the three model paths, Decide, Extract and Embed, as the environment configures them, the format tools, and
// doctor's checks once D runs it). On first use both start with a checklist derived from the real state.
import type { CheckJson, Model } from "../model.ts";
import type { Row, Style } from "../term/screen.ts";
import { fitRow, type Item, line, listRows, wrapped } from "../ui/widgets.ts";
import { noteRow, titleRow } from "./common.ts";

function statusMark(model: Model, status: string): { text: string; style: Style } {
  const g = model.glyphs;
  if (status === "ok") return { text: g.met, style: { fg: "green" } };
  if (status === "fail") return { text: g.notMet, style: { fg: "red" } };
  return { text: g.review, style: { fg: "yellow" } };
}

/** The get-started checklist: data directory, documents, agent programs; [] once all three are done. */
function startRows(model: Model, width: number): Row[] {
  const store = model.store;
  if (store === null) return [];
  const installed =
    model.agents.steps?.filter((step) => step.id.startsWith("mcp-")).some((step) => step.status === "ok") ?? null;
  const items: [boolean, string][] = [
    [store.initialised, model.t("startInit")],
    [store.documents > 0, model.t("startLibrary")],
    [installed === true, model.t("startInstall")],
  ];
  if (items.every(([done]) => done)) return [];
  const g = model.glyphs;
  const rows: Row[] = [line(` ${model.t("startTitle")}`, { bold: true })];
  for (const [done, text] of items)
    rows.push(
      fitRow(
        [
          { text: `  ${done ? g.ok : g.none} `, style: done ? { fg: "green" } : { dim: true } },
          { text, ...(done ? { style: { dim: true } } : {}) },
        ],
        width,
        model.paint.ambiguous,
      ),
    );
  rows.push([]);
  return rows;
}

function checkItems(model: Model, checks: readonly CheckJson[], width: number): Item[] {
  const a = model.paint.ambiguous;
  return checks.map((check) => {
    const mark = statusMark(model, check.status);
    const detail = wrapped(check.detail, width - 1, a, { dim: true }, 4).slice(0, 3);
    return {
      key: check.id,
      selectable: true,
      rows: [
        [
          { text: `${mark.text} `, style: mark.style },
          { text: check.id, style: { bold: true } },
          { text: ` ${check.status}`, style: { dim: true } },
        ],
        ...detail,
      ],
    };
  });
}

export function agentsRows(model: Model, width: number, height: number): Row[] {
  const page = model.agents;
  const head: Row[] = [
    ...startRows(model, width),
    fitRow(titleRow(model.t("agentsTitle"), false), width, model.paint.ambiguous),
  ];
  if (page.error !== null)
    return [...head, ...wrapped(model.t("agentsNone", page.error), width, model.paint.ambiguous, { dim: true }, 1)];
  if (page.steps === null) return [...head, noteRow(model.t("loading"))];
  const items = checkItems(model, page.steps, width);
  return [
    ...head,
    ...listRows(items, page.sel, height - head.length, width, page.view, model.glyphs, model.paint, (k, n) =>
      model.t(k, n),
    ),
  ];
}

export function doctorRows(model: Model, width: number, height: number): Row[] {
  const page = model.doctor;
  const a = model.paint.ambiguous;
  const t = model.t;
  const head: Row[] = [...startRows(model, width), fitRow(titleRow(t("doctorTitle"), false), width, a)];
  const path = (name: string, value: string | null): Row =>
    fitRow(
      [
        {
          text: `  ${value === null ? model.glyphs.none : model.glyphs.met} `,
          style: value === null ? { dim: true } : { fg: "green" },
        },
        { text: `${name}: ` },
        { text: value === null ? t("notConfigured") : t("configured", value), style: { dim: true } },
      ],
      width,
      a,
    );
  head.push(
    path(t("decide"), model.models.decide),
    path(t("extract"), model.models.extract),
    path(t("embed"), model.models.embed),
  );
  const convert = page.checks?.find((check) => check.id === "convert");
  head.push(
    fitRow(
      [
        { text: `  ${t("tools")}: ` },
        { text: convert ? convert.detail : "pdftotext · qpdf · pandoc", style: { dim: true } },
      ],
      width,
      a,
    ),
  );
  if (page.error !== null) head.push(noteRow(t("failed", page.error)));
  if (page.checks === null) return [...head, [], noteRow(page.running ? t("running", "doctor") : t("doctorHint"))];
  const count = (status: string) => page.checks?.filter((check) => check.status === status).length ?? 0;
  head.push(line(` ${t("doctorChecks", count("ok"), count("warn"), count("fail"))}`, { bold: true }));
  const items = checkItems(model, page.checks, width);
  return [
    ...head,
    ...listRows(items, page.sel, height - head.length, width, page.view, model.glyphs, model.paint, (k, n) =>
      model.t(k, n),
    ),
  ];
}
