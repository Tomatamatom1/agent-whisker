// A list's viewport counts every row an item takes (group headings and wrapped lines included), so the selected item
// can never scroll out of sight.
import type { Glyphs } from "../glyphs.ts";
import type { Paint, Row, Span, Style } from "../term/screen.ts";
import { type Ambiguous, displayWidth, fit, sliceColumns, wrap } from "../term/width.ts";

/** The encoder fits rows too; panes need it before joining. */
export function fitRow(row: Row, width: number, ambiguous: Ambiguous): Row {
  const out: Row = [];
  let col = 0;
  for (const span of row) {
    if (col >= width) break;
    const w = displayWidth(span.text, ambiguous);
    if (col + w <= width) {
      out.push(span);
      col += w;
    } else {
      const cut = sliceColumns(span.text, 0, width - col, ambiguous);
      out.push({ text: fit(cut, width - col, ambiguous, false), ...(span.style ? { style: span.style } : {}) });
      col = width;
    }
  }
  if (col < width) out.push({ text: " ".repeat(width - col) });
  return out;
}

/** A glyph drawn two columns wide is repeated half as often. */
export function rule(glyph: string, width: number, ambiguous: Ambiguous): string {
  const each = Math.max(1, displayWidth(glyph, ambiguous));
  const count = Math.max(0, Math.floor(width / each));
  return glyph.repeat(count) + " ".repeat(Math.max(0, width - count * each));
}

function styled(row: Row, style: Style): Row {
  return row.map((span) => ({ text: span.text, style: { ...span.style, ...style } }));
}

export function line(text: string, style?: Style): Row {
  return [style ? { text, style } : { text }];
}

export function wrapped(text: string, width: number, ambiguous: Ambiguous, style?: Style, indent = 0): Row[] {
  const room = Math.max(1, width - indent);
  return wrap(text, room, ambiguous).map((piece) => line(" ".repeat(indent) + piece, style));
}

export type Item = { rows: Row[]; selectable: boolean; key?: string };

/** Kept in the page's state so moving the cursor does not jump the view. */
export type Viewport = { top: number };

export function listRows(
  items: readonly Item[],
  selected: number,
  height: number,
  width: number,
  viewport: Viewport,
  glyphs: Glyphs,
  paint: Paint,
  t: (key: "moreAbove" | "moreBelow", n: number) => string,
): Row[] {
  if (height <= 0) return [];
  const sizes = items.map((item) => item.rows.length);
  const total = sizes.reduce((a, b) => a + b, 0);
  const marked = (index: number): Row[] =>
    items[index]?.rows.map((row, n) => {
      const lead = index === selected && n === 0 ? glyphs.cursor : " ";
      const full = fitRow([{ text: lead }, ...row], width, paint.ambiguous);
      return index === selected ? styled(full, { inverse: true }) : full;
    }) ?? [];
  if (total <= height) {
    viewport.top = 0;
    const out = items.flatMap((_, index) => marked(index));
    return out;
  }
  // The first item not shown when the view starts at top: a line for `↑ more` when top > 0, and a line kept for
  // `↓ more` after each item that is not the last.
  const fits = (top: number): number => {
    let used = top > 0 ? 1 : 0;
    let index = top;
    while (index < items.length) {
      const need = (sizes[index] ?? 0) + (index + 1 < items.length ? 1 : 0);
      if (used + need > height) break;
      used += sizes[index] ?? 0;
      index++;
    }
    return Math.max(index, Math.min(top + 1, items.length));
  };
  let top = Math.min(Math.max(0, viewport.top), Math.max(0, items.length - 1));
  if (selected >= 0) {
    if (selected < top) top = selected;
    while (top < selected && fits(top) <= selected) top++;
  }
  // Fill from the bottom when the end is reached, so no empty rows show below the last item.
  while (top > 0 && fits(top - 1) >= items.length) top--;
  viewport.top = top;
  const end = fits(top);
  const out: Row[] = [];
  if (top > 0) out.push(fitRow(line(` ${t("moreAbove", top)}`, { dim: true }), width, paint.ambiguous));
  for (let index = top; index < end; index++) out.push(...marked(index));
  if (end < items.length)
    out.push(fitRow(line(` ${t("moreBelow", items.length - end)}`, { dim: true }), width, paint.ambiguous));
  return out.slice(0, height);
}

export function moveSelection(items: readonly Item[], selected: number, delta: number): number {
  const selectable = items.map((item, index) => (item.selectable ? index : -1)).filter((index) => index >= 0);
  if (selectable.length === 0) return -1;
  const at = selectable.indexOf(selected);
  if (at < 0) return selectable[0] ?? -1;
  const next = Math.min(selectable.length - 1, Math.max(0, at + delta));
  return selectable[next] ?? -1;
}

/** So a list that shrank keeps a valid cursor. */
export function clampSelection(items: readonly Item[], selected: number): number {
  if (items[selected]?.selectable) return selected;
  for (let index = Math.min(selected, items.length - 1); index >= 0; index--)
    if (items[index]?.selectable) return index;
  return items.findIndex((item) => item.selectable);
}

export type Hint = { key: string; label: string; prio: number };

export function hintBar(hints: readonly Hint[], width: number, ambiguous: Ambiguous, moreLabel: string): Row {
  const cell = (hint: Hint) => `${hint.key} ${hint.label}`;
  const widthOf = (chosen: readonly Hint[], more: boolean) =>
    chosen.reduce((sum, hint) => sum + displayWidth(cell(hint), ambiguous) + 2, 1) +
    (more && moreLabel ? displayWidth(`? ${moreLabel}`, ambiguous) : 0);
  const byPrio = [...hints].sort((a, b) => b.prio - a.prio);
  const chosen = new Set<Hint>();
  for (const hint of byPrio) {
    const next = [...chosen, hint];
    const more = next.length < hints.length;
    if (widthOf(next, more) <= width) chosen.add(hint);
  }
  const spans: Span[] = [{ text: " " }];
  for (const hint of hints) {
    if (!chosen.has(hint)) continue;
    spans.push({ text: hint.key, style: { bold: true } }, { text: ` ${hint.label}  `, style: { dim: true } });
  }
  if (moreLabel && chosen.size < hints.length)
    spans.push({ text: "?", style: { bold: true } }, { text: ` ${moreLabel}`, style: { dim: true } });
  return fitRow(spans, width, ambiguous);
}

export function shellQuote(argv: readonly string[]): string {
  return argv
    .map((word) => (/^[A-Za-z0-9_/.:=@%+,~-]+$/u.test(word) ? word : `'${word.replace(/'/gu, `'\\''`)}'`))
    .join(" ");
}

/** cursor counts code units of text, at cluster bounds. */
export type Input = { text: string; cursor: number };

export function editInput(input: Input, key: { name: string; ctrl?: boolean; alt?: boolean; paste?: string }): Input {
  const { text, cursor } = input;
  const insert = (more: string) => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: pasted control characters are dropped.
    const clean = more.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, " ");
    return { text: text.slice(0, cursor) + clean + text.slice(cursor), cursor: cursor + clean.length };
  };
  if (key.paste !== undefined) return insert(key.paste);
  const prev = () => {
    const chars = [...text.slice(0, cursor)];
    return cursor - (chars.at(-1)?.length ?? 0);
  };
  const next = () => cursor + ([...text.slice(cursor)][0]?.length ?? 0);
  if (key.ctrl) {
    if (key.name === "a") return { text, cursor: 0 };
    if (key.name === "e") return { text, cursor: text.length };
    if (key.name === "u") return { text: text.slice(cursor), cursor: 0 };
    if (key.name === "w") {
      const head = text.slice(0, cursor).replace(/\S+\s*$/u, "");
      return { text: head + text.slice(cursor), cursor: head.length };
    }
    return input;
  }
  if (key.name === "backspace") {
    const at = prev();
    return { text: text.slice(0, at) + text.slice(cursor), cursor: at };
  }
  if (key.name === "delete") return { text: text.slice(0, cursor) + text.slice(next()), cursor };
  if (key.name === "left") return { text, cursor: prev() };
  if (key.name === "right") return { text, cursor: next() };
  if (key.name === "home") return { text, cursor: 0 };
  if (key.name === "end") return { text, cursor: text.length };
  if (key.name === "space") return insert(" ");
  // A C1 or bidirectional control typed alone becomes a space in insert, as a pasted one does.
  if (!key.alt && [...key.name].length === 1 && key.name >= " ") return insert(key.name);
  return input;
}

export function inputRow(prompt: string, input: Input, width: number, ambiguous: Ambiguous): Row {
  const room = Math.max(1, width - displayWidth(prompt, ambiguous) - 1);
  const before = input.text.slice(0, input.cursor);
  const at = [...input.text.slice(input.cursor)][0] ?? " ";
  const after = input.text.slice(input.cursor + (at === " " && input.cursor >= input.text.length ? 0 : at.length));
  let head = before;
  while (displayWidth(head, ambiguous) + displayWidth(at, ambiguous) > room && head !== "")
    head = [...head].slice(1).join("");
  return fitRow(
    [{ text: prompt, style: { bold: true } }, { text: head }, { text: at, style: { inverse: true } }, { text: after }],
    width,
    ambiguous,
  );
}

export function besideRows(
  left: Row[],
  right: Row[],
  leftWidth: number,
  rightWidth: number,
  height: number,
  sep: string,
  ambiguous: Ambiguous,
): Row[] {
  const out: Row[] = [];
  for (let r = 0; r < height; r++) {
    out.push([
      ...fitRow(left[r] ?? [], leftWidth, ambiguous),
      { text: sep, style: { dim: true } },
      ...fitRow(right[r] ?? [], rightWidth, ambiguous),
    ]);
  }
  return out;
}
