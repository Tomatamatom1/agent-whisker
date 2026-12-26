// Only changed rows are written, inside a synchronized update (`?2026h` … `?2026l`, ignored by terminals without it). A
// row is drawn whole, so a cluster whose width a terminal draws differently can disturb only its own row.
import { type Ambiguous, clusters } from "./width.ts";

type Colour = "red" | "green" | "yellow";

export type Style = { bold?: boolean; dim?: boolean; inverse?: boolean; fg?: Colour };

/** Its text must already be sanitized (width.ts sanitize). */
export type Span = { text: string; style?: Style };

export type Row = Span[];

const FG: Record<Colour, string> = { red: "31", green: "32", yellow: "33" };

export type Paint = { ambiguous: Ambiguous; colour: boolean };

function sgr(style: Style | undefined, paint: Paint): string {
  if (style === undefined) return "";
  const codes: string[] = [];
  if (style.bold) codes.push("1");
  if (style.dim) codes.push("2");
  if (style.inverse) codes.push("7");
  if (style.fg !== undefined && paint.colour) codes.push(FG[style.fg]);
  return codes.length === 0 ? "" : `\x1b[${codes.join(";")}m`;
}

/** A wide cluster that would cross cols becomes a space. */
export function encodeRow(row: Row, cols: number, paint: Paint): string {
  let out = "";
  let col = 0;
  for (const span of row) {
    if (col >= cols) break;
    let text = "";
    for (const found of clusters(span.text, paint.ambiguous)) {
      // A control character never reaches the terminal: a newline left in one-line text is a space, anything else `?`.
      const code = found.text.codePointAt(0) ?? 0;
      const control = code < 0x20 || (code >= 0x7f && code < 0xa0);
      const cluster = control ? { text: found.text === "\n" ? " " : "?", width: 1 as const } : found;
      if (col + cluster.width > cols) {
        text += " ".repeat(cols - col);
        col = cols;
        break;
      }
      text += cluster.text;
      col += cluster.width;
    }
    if (text === "") continue;
    const open = sgr(span.style, paint);
    out += open === "" ? text : `${open}${text}\x1b[0m`;
  }
  if (col < cols) out += " ".repeat(cols - col);
  return out;
}

export type Frame = string[];

/** EL clears them anyway. */
function trimEnd(row: string): string {
  return row.replace(/ +$/u, "");
}

export function flush(next: Frame, prev: Frame | null): string {
  let out = "";
  if (prev === null || prev.length !== next.length) out += "\x1b[0m\x1b[2J";
  const full = prev === null || prev.length !== next.length;
  for (let r = 0; r < next.length; r++) {
    if (!full && prev?.[r] === next[r]) continue;
    out += `\x1b[${r + 1};1H${trimEnd(next[r] ?? "")}\x1b[0m\x1b[K`;
  }
  return out === "" ? "" : `\x1b[?2026h${out}\x1b[?2026l`;
}
