// The Sessions page: the five programs' sessions agent-whisker keeps, filtered by program, time range and a search,
// each marked when its file is gone and only the kept copy remains, and linked both ways with the task whose
// sessions name it (↔T#); under each title its matching text (after its role and origin when no person typed it), or
// without a search the start of its latest request.
// The reader shows a session's entries wrapped to the width, never cutting a character, each head naming the origin
// of an entry no person typed.
import type { Model, SessionJson } from "../model.ts";
import type { Row } from "../term/screen.ts";
import { displayWidth, fit } from "../term/width.ts";
import { fitRow, type Item, line, listRows, wrapped } from "../ui/widgets.ts";
import { ago, noteRow, tilde, titleRow } from "./common.ts";

/** The time ranges ←/→ step through, in days; 0 means any time. */
export const RANGES = [7, 30, 90, 0, 1] as const;
/** The programs h steps through; null means all. */
export const HARNESS_FILTERS = [null, "claude", "codex", "pi", "antigravity", "dsh"] as const;

export function sessionItems(model: Model, width: number, nowMs: number): Item[] {
  const a = model.paint.ambiguous;
  return (model.sessions.list ?? []).map((session: SessionJson) => {
    const link = model.sessions.links[session.session];
    const tag = session.sourceGone ? model.t("sessGone") : link ? `${model.glyphs.link}${link}` : "";
    const age = fit(ago(model, session.lastMs, nowMs), 6, a);
    const harness = fit(session.harness, 8, a);
    const tagWidth = tag === "" ? 0 : displayWidth(tag, a) + 1;
    const room = Math.max(4, width - 1 - 6 - 8 - tagWidth - 1);
    const second = `${tilde(model, session.cwd)} · ${model.t("sessEntries", session.entries)}`;
    // A matching entry no person typed is named by its role and origin, as the CLI prints a hit.
    const excerpt =
      session.excerpt === undefined || session.origin === undefined
        ? session.excerpt
        : `${session.role ?? "user"} (${session.origin}): ${session.excerpt}`;
    return {
      key: session.session,
      selectable: true,
      rows: [
        [
          { text: age, style: { dim: true } },
          { text: harness },
          { text: fit(session.title, room, a) },
          ...(tag === ""
            ? []
            : [{ text: ` ${tag}`, style: session.sourceGone ? { fg: "yellow" as const } : { dim: true } }]),
        ],
        [
          {
            text: `${" ".repeat(14)}${fit(excerpt ?? session.recent ?? second, Math.max(1, width - 15), a)}`,
            style: { dim: true },
          },
        ],
      ],
    };
  });
}

function sessionHeader(model: Model, width: number): Row {
  const page = model.sessions;
  const range = RANGES[page.range] ?? 7;
  const parts = [page.harness ?? model.t("sessAll"), range === 0 ? model.t("sessAny") : model.t("sessDays", range)];
  return fitRow(
    [
      { text: ` ${parts.join(" · ")}`, style: { dim: true } },
      ...(page.query ? [{ text: `   ${model.glyphs.prompt} ${page.query}` }] : []),
    ],
    width,
    model.paint.ambiguous,
  );
}

export function sessionListRows(model: Model, width: number, height: number, nowMs: number): Row[] {
  const page = model.sessions;
  const head = [sessionHeader(model, width)];
  if (page.error !== null) return [...head, noteRow(page.error)];
  if (page.list === null) return [...head, noteRow(model.t("loading"))];
  if (page.list.length === 0) return [...head, noteRow(model.t("sessNone"))];
  const items = sessionItems(model, width, nowMs);
  return [
    ...head,
    ...listRows(items, page.sel, height - 1, width, page.view, model.glyphs, model.paint, (k, n) => model.t(k, n)),
  ];
}

/** The reader: a head line and every entry, its own head then its text wrapped. All rows; the caller scrolls. */
export function readerRows(model: Model, width: number, focused: boolean): Row[] {
  const reader = model.sessions.reader;
  if (reader === null) return [];
  const a = model.paint.ambiguous;
  const s = reader.session;
  const rows: Row[] = [
    fitRow(titleRow(s.title || s.session, focused), width, a),
    line(
      ` ${s.harness} · ${tilde(model, s.cwd)} · ${model.t("sessReader", s.session, s.entries)}${model.sessions.links[s.session] ? ` · ${model.glyphs.link} ${model.sessions.links[s.session]}` : ""}`,
      { dim: true },
    ),
  ];
  for (const item of reader.items) {
    const time = item.timeMs === null ? "" : new Date(item.timeMs).toISOString().slice(11, 16);
    const who = item.origin === undefined ? item.role : `${item.role} (${item.origin})`;
    // An entry no person typed (a notice, another agent's message, an interrupt marker) is dimmed as tool output is.
    const dim = item.role === "tool" || item.role === "result" || (item.role === "user" && item.origin !== undefined);
    rows.push(line(` [${item.at}] ${who} ${time}${item.cut ? " …" : ""}`, { bold: true }));
    rows.push(...wrapped(item.text, width, a, dim ? { dim: true } : undefined, 3));
  }
  return rows;
}
