// Frames and their output. A frame is one encoded string per terminal row, each exactly `cols` columns wide, built
// from styled spans; flush turns the difference between two frames into the bytes to write: only changed rows, each
// placed with an absolute cursor move (CUP) and ended with erase-to-end-of-line (EL), inside a synchronized update
// (`?2026h` … `?2026l`, ignored by terminals without it). A row is drawn whole, so a cluster whose width a terminal
// draws differently can disturb only its own row.
import { type Ambiguous, clusters } from "./width.ts";

/** The 16-colour foregrounds this interface uses: 31 red (fault), 32 green (ok), 33 yellow (warn). */
type Colour = "red" | "green" | "yellow";

/** A span's style: bold (titles), dim (secondary text), inverse (selection, current tab) and a foreground. */
export type Style = { bold?: boolean; dim?: boolean; inverse?: boolean; fg?: Colour };

/** A run of text in one style. Its text must already be sanitized (width.ts sanitize). */
export type Span = { text: string; style?: Style };

/** One row: spans drawn left to right, cut or padded to the row's width when encoded. */
export type Row = Span[];

const FG: Record<Colour, string> = { red: "31", green: "32", yellow: "33" };

/** How spans become bytes: the measured ambiguous width, and whether colours are drawn (NO_COLOR drops them). */
export type Paint = { ambiguous: Ambiguous; colour: boolean };

/** The SGR sequence for a style, or "" for the default style. */
function sgr(style: Style | undefined, paint: Paint): string {
  if (style === undefined) return "";
  const codes: string[] = [];
  if (style.bold) codes.push("1");
  if (style.dim) codes.push("2");
  if (style.inverse) codes.push("7");
  if (style.fg !== undefined && paint.colour) codes.push(FG[style.fg]);
  return codes.length === 0 ? "" : `\x1b[${codes.join(";")}m`;
}

/**
 * A row encoded to exactly cols columns: spans in order, each in its style followed by a reset; cut at cols (a wide
 * cluster that would cross it becomes a space) and padded with plain spaces. Returns the bytes.
 */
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

/** A frame: the encoded rows, one per terminal row. */
export type Frame = string[];

/** Trailing plain spaces of an encoded row, which EL clears anyway. */
function trimEnd(row: string): string {
  return row.replace(/ +$/u, "");
}

/**
 * The bytes that turn the screen showing prev into next: every row when prev is null (after a resize or a resume, with
 * a clear first), otherwise only the rows that differ. Each row: CUP to its start, its bytes, SGR reset, EL.
 */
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
