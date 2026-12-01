// The Tasks page: taskstate's tasks, and for each expectation three columns read off taskstate's own facts
// (baseline: a red run of the same command; evidence: a usable passing run; conclusion: the latest verdict). Shapes
// carry the meaning: ◆ met or passed, ◇ needs review or no red baseline, ⊘ void, ✕ not met, · nothing yet. A claim is
// shown only as the agent's own words, never as evidence; a gap's proposed check is shown as text and never offered
// to run. Nothing here decides a verdict: every mark comes from `taskstate show --json` and `list --json`.
import type { ExpectationJson, Model, TaskListItem } from "../model.ts";
import type { Row, Span, Style } from "../term/screen.ts";
import { displayWidth, fit } from "../term/width.ts";
import { fitRow, type Item, line, listRows, wrapped } from "../ui/widgets.ts";
import { ago, noteRow, tilde, titleRow } from "./common.ts";

/** A mark for the list: one glyph per expectation, from its latest conclusion. */
function markOf(model: Model, e: TaskListItem["expectations"][number]): Span {
  const g = model.glyphs;
  if (e.verdict === null) return { text: g.none, style: { dim: true } };
  if (e.stale) return { text: g.review, style: { fg: "yellow" } };
  if (e.verdict === "met") return { text: g.met, style: { fg: "green" } };
  if (e.verdict === "not-met") return { text: g.notMet, style: { fg: "red" } };
  return { text: g.review, style: { fg: "yellow" } };
}

/** The tasks as list items: open and held first, then a parked heading and the parked, then closed. */
export function taskItems(model: Model, width: number, nowMs: number): Item[] {
  const list = model.tasks.list ?? [];
  const a = model.paint.ambiguous;
  const groups: [string | null, TaskListItem[]][] = [
    [null, list.filter((task) => task.state === "open" || task.state === "held").reverse()],
    [model.t("groupParked"), list.filter((task) => task.state === "parked").reverse()],
    [model.t("groupClosed"), list.filter((task) => task.state === "closed").reverse()],
  ];
  const items: Item[] = [];
  for (const [heading, tasks] of groups) {
    if (tasks.length === 0) continue;
    if (heading !== null)
      items.push({
        rows: [
          [
            {
              text: `${model.glyphs.hline}${model.glyphs.hline} ${heading} ${model.glyphs.hline}${model.glyphs.hline}`,
              style: { dim: true },
            },
          ],
        ],
        selectable: false,
      });
    for (const task of tasks) {
      const marks = task.expectations.slice(0, 8).map((e) => markOf(model, e));
      const age = ago(model, task.last, nowMs);
      const id = `${task.id}${task.state === "held" ? "*" : ""}`;
      const room = Math.max(4, width - 1 - displayWidth(id, a) - 2 - 9 - 7);
      items.push({
        key: task.id,
        selectable: true,
        rows: [
          [
            { text: id, style: { bold: true } },
            { text: `  ${fit(task.goal, room, a)} ` },
            ...marks,
            { text: " ".repeat(Math.max(1, 9 - marks.reduce((sum, mark) => sum + displayWidth(mark.text, a), 0))) },
            { text: fit(age, 6, a), style: { dim: true } },
          ],
        ],
      });
    }
  }
  return items;
}

/** The task list with its summary line above. */
export function taskListRows(model: Model, width: number, height: number, nowMs: number): Row[] {
  const page = model.tasks;
  if (page.error !== null) return [noteRow(model.t("tasksNoTaskstate", page.error))];
  if (page.list === null) return [noteRow(model.t("loading"))];
  if (page.list.length === 0) return [noteRow(model.t("tasksNone"))];
  const count = (state: string) => page.list?.filter((task) => task.state === state).length ?? 0;
  const head = line(` ${model.t("tasksSummary", count("open") + count("held"), count("parked"), count("closed"))}`, {
    dim: true,
  });
  const items = taskItems(model, width, nowMs);
  return [
    head,
    ...listRows(items, page.sel, height - 1, width, page.view, model.glyphs, model.paint, (k, n) => model.t(k, n)),
  ];
}

type Cell = { text: string; style?: Style; note?: string };

/**
 * A cell as spans in width columns: its glyph (the first character) in the cell's colour, the words after it plain,
 * so colour stays a small share of the screen and only repeats what the shape says.
 */
function cellSpans(cell: Cell, width: number, model: Model): Span[] {
  const text = fit(cell.text, width, model.paint.ambiguous);
  const glyph = [...text][0] ?? "";
  const rest = text.slice(glyph.length);
  const words: Style | undefined = cell.style?.dim ? { dim: true } : undefined;
  return [
    { text: glyph, ...(cell.style ? { style: cell.style } : {}) },
    { text: rest, ...(words ? { style: words } : {}) },
  ];
}

/**
 * A target path's last name, split at / and at \ (taskstate keeps a Windows target as C:\...\auth.ts); a trailing
 * separator (a folder target) is skipped, and a path with no name at all is kept whole.
 */
function fileName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

/** The three columns of an expectation, from its facts and conclusion. */
function columnsOf(model: Model, e: ExpectationJson): { baseline: Cell; evidence: Cell; conclusion: Cell } {
  const g = model.glyphs;
  const t = model.t;
  const red = e.seenRed.at(-1);
  const baseline: Cell = red
    ? { text: `${g.met} ${t("redSeen", red)}`, style: { fg: "green" } }
    : e.core
      ? { text: `${g.review} ${t("noRedBaseline")}`, style: { fg: "yellow" } }
      : { text: "—", style: { dim: true } };
  const usable = e.usable.at(-1);
  const voidRun = e.passing.filter((id) => !e.usable.includes(id)).at(-1);
  let evidence: Cell;
  if (usable) evidence = { text: `${g.met} ${t("passed", usable)}`, style: { fg: "green" } };
  else if (voidRun) {
    const why = e.changed[voidRun]?.map(fileName).join(", ");
    const again = e.failed[voidRun]?.join(", ");
    const note = why ? t("changedNote", why) : again ? t("failedAgainNote", again) : null;
    evidence = { text: `${g.void} ${t("voided", voidRun)}`, style: { fg: "red" }, ...(note === null ? {} : { note }) };
  } else {
    const last = e.runs.filter((run) => !run.expectFail).at(-1);
    evidence = last
      ? { text: `${g.notMet} ${t("failedRun", last.id)}`, style: { fg: "red" } }
      : { text: g.none, style: { dim: true } };
  }
  const v = e.conclusion;
  let conclusion: Cell;
  if (v === null) conclusion = { text: g.none, style: { dim: true } };
  else {
    const word = v.verdict === "met" ? t("met") : v.verdict === "not-met" ? t("notMet") : t("notVerified");
    const glyph = v.verdict === "met" ? g.met : v.verdict === "not-met" ? g.notMet : g.review;
    const extra = [v.stale ? `→ ${t("stale")}` : "", v.selfReview ? t("selfReview") : ""].filter(Boolean).join(" · ");
    conclusion = {
      text: `${glyph} ${word}${extra ? ` ${extra}` : ""}`,
      style: {
        fg:
          v.stale || v.selfReview
            ? "yellow"
            : v.verdict === "met"
              ? "green"
              : v.verdict === "not-met"
                ? "red"
                : "yellow",
      },
    };
  }
  return { baseline, evidence, conclusion };
}

/** The selected task's detail: its head, the three-column table, the gaps. */
export function taskDetailRows(model: Model, width: number, height: number, focused: boolean): Row[] {
  const page = model.tasks;
  const show = page.detail;
  const a = model.paint.ambiguous;
  if (show === null) return [noteRow(page.list === null ? model.t("loading") : "")];
  const task = show.task;
  const rows: Row[] = [];
  rows.push(fitRow([...titleRow(task.id, focused), { text: ` ${task.goal}`, style: { bold: true } }], width, a));
  const where = [
    task.cwd ? tilde(model, task.cwd) : "",
    model.t("sessionsOfTask", task.sessions.length),
    stateWord(model, task.state),
  ]
    .filter(Boolean)
    .join(" · ");
  rows.push(line(` ${where}`, { dim: true }));
  const exps = show.expectations;
  const withEvidence = exps.filter((e) => e.usable.length > 0).length;
  const met = exps.filter((e) => e.conclusion?.verdict === "met" && !e.conclusion.stale).length;
  rows.push(line(` ${model.t("expSummary", exps.length, withEvidence, met, show.gaps.length)}`));
  const label = Math.max(9, Math.min(24, Math.floor(width * 0.24)));
  const col = Math.max(8, Math.floor((width - label - 1) / 3));
  const last = Math.max(8, width - label - 1 - col * 2);
  rows.push([
    { text: " ".repeat(label + 1) },
    { text: fit(model.t("colBaseline"), col, a), style: { dim: true } },
    { text: fit(model.t("colEvidence"), col, a), style: { dim: true } },
    { text: fit(model.t("colConclusion"), last, a), style: { dim: true } },
  ]);
  exps.forEach((e, index) => {
    const { baseline, evidence, conclusion } = columnsOf(model, e);
    const selected = page.layer !== "list" && index === page.detailSel;
    const name = `${selected ? model.glyphs.cursor : " "}${e.id}${e.core ? ` ${model.t("core")}` : ""}`;
    const cells: Row = [
      { text: fit(name, label + 1, a), style: selected ? { inverse: true, bold: true } : { bold: true } },
      ...cellSpans(baseline, col, model),
      ...cellSpans(evidence, col, model),
      ...cellSpans(conclusion, last, model),
    ];
    rows.push(cells);
    // A reason that does not fit its column goes on the next line, never cut away.
    for (const note of [evidence.note].filter((n): n is string => n !== undefined))
      rows.push(...wrapped(`${model.glyphs.branch} ${note}`, width, a, { dim: true }, 3));
    if (width >= 72) rows.push(...wrapped(e.text, width, a, { dim: true }, 3).slice(0, 1));
  });
  if (show.gaps.length > 0) {
    rows.push([]);
    rows.push(line(` ${model.t("gapsTitle", show.gaps.length)}`, { dim: true }));
    for (const gap of show.gaps) {
      rows.push(...wrapped(`${model.glyphs.quote} ${gap.id} ${gap.text}`, width, a, { dim: true }, 2));
      if (gap.check)
        rows.push(...wrapped(`${model.glyphs.quote}    ${model.t("gapCheck", gap.check)}`, width, a, { dim: true }, 2));
    }
  }
  return rows.slice(0, height);
}

function stateWord(model: Model, state: string): string {
  return state === "parked"
    ? model.t("stateParked")
    : state === "held"
      ? model.t("stateHeld")
      : state === "closed"
        ? model.t("stateClosed")
        : model.t("stateOpen");
}

/** One expectation in full: its runs with their notes, the conclusion, the reasons, the claims, the latest run's log. */
export function expectationRows(model: Model, width: number): Row[] {
  const show = model.tasks.detail;
  const e = show?.expectations[model.tasks.detailSel];
  if (!show || !e) return [];
  const a = model.paint.ambiguous;
  const g = model.glyphs;
  const t = model.t;
  const rows: Row[] = [];
  rows.push(
    ...wrapped(`${show.task.id} › ${e.id}${e.core ? ` ${t("core")}` : ""}  ${e.text}`, width, a, { bold: true }, 1),
  );
  const { baseline, evidence, conclusion } = columnsOf(model, e);
  const names = [t("colBaseline"), t("colEvidence"), t("colConclusion")];
  const nameWidth = Math.max(...names.map((name) => displayWidth(name, a)));
  for (const [index, cell] of [baseline, evidence, conclusion].entries()) {
    rows.push([
      { text: ` ${fit(names[index] ?? "", nameWidth, a)}  `, style: { dim: true } },
      ...cellSpans(cell, width - nameWidth - 3, model),
    ]);
    if (cell.note) rows.push(...wrapped(`${g.branch} ${cell.note}`, width, a, { dim: true }, nameWidth + 3));
  }
  rows.push(line(` ${t("runsTitle")}`, { bold: true }));
  for (const run of e.runs) {
    const ok = run.ok;
    const mark = run.expectFail ? g.met : e.usable.includes(run.id) ? g.met : ok ? g.void : g.notMet;
    const style: Style = { fg: run.expectFail || e.usable.includes(run.id) ? "green" : ok ? "red" : "red" };
    rows.push(
      fitRow(
        [
          { text: ` ${mark} `, style },
          { text: `${run.id} exit ${run.exit}${run.expectFail ? " (expect-fail)" : ""}`, style: { bold: true } },
          { text: `  ${run.commit ?? ""}  ${run.command}`, style: { dim: true } },
        ],
        width,
        a,
      ),
    );
    if (run.dirty) rows.push(...wrapped(t("dirtyNote"), width, a, { dim: true }, 5));
    const changed = e.changed[run.id];
    if (changed)
      rows.push(
        ...wrapped(
          `${g.branch} ${t("changedNote", changed.map((p) => tilde(model, p)).join(", "))}`,
          width,
          a,
          { dim: true },
          3,
        ),
      );
    const again = e.failed[run.id];
    if (again)
      rows.push(...wrapped(`${g.branch} ${t("failedAgainNote", again.join(", "))}`, width, a, { dim: true }, 3));
  }
  const v = e.conclusion;
  rows.push(
    v === null
      ? line(` ${t("noConclusion")}`, { dim: true })
      : line(` ${v.id} ${t("conclusionBy", v.verdict, v.basis.join(","), v.agent ?? v.session ?? "?")}`, { dim: true }),
  );
  if (v?.notCovered) rows.push(...wrapped(`${g.quote} ${v.notCovered}`, width, a, { dim: true }, 2));
  if (e.reasons.length > 0) {
    rows.push(line(` ${t("reasonsTitle")}`, { bold: true }));
    for (const why of e.reasons) rows.push(...wrapped(`- ${why}`, width, a, undefined, 2));
  }
  const claims = show.claims.filter((claim) => claim.for === e.id || claim.for === null).slice(-3);
  if (claims.length > 0) {
    rows.push(line(` ${t("claimsTitle")}`, { dim: true }));
    for (const claim of claims)
      rows.push(...wrapped(`${g.quote} "${claim.text}"  ${claim.id}`, width, a, { dim: true }, 2));
  }
  const log = model.tasks.log;
  if (log !== null) {
    rows.push(line(` ${t("logTitle", log.run, log.lines.length)}`, { bold: true }));
    if (log.lines.length === 0) rows.push(line(`  ${t("logMissing", log.run)}`, { dim: true }));
    for (const text of log.lines)
      rows.push(fitRow([{ text: `  ${g.quote} `, style: { dim: true } }, { text }], width, a));
  }
  return rows;
}

/** The latest run of the selected expectation, whose log the expectation view shows. */
export function latestRun(model: Model): string | null {
  const e = model.tasks.detail?.expectations[model.tasks.detailSel];
  return e?.runs.at(-1)?.id ?? null;
}
