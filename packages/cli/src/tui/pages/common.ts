// What the pages share: how long ago a time was, a tier's glyph, the header of a pane.
import { posix, win32 } from "node:path";
import type { Model } from "../model.ts";
import type { Row, Style } from "../term/screen.ts";

/** How long before nowMs the time at was, in the interface's language: `3m`, `2h`, `5d` (`3分钟`, `2小时`, `5天`). */
export function ago(model: Model, at: string | number | null, nowMs: number): string {
  if (at === null) return "";
  const ms = typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(ms)) return "";
  const s = Math.max(0, Math.round((nowMs - ms) / 1000));
  const zh = model.lang === "zh-CN";
  if (s < 60) return zh ? `${s}秒` : `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return zh ? `${m}分钟` : `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return zh ? `${h}小时` : `${h}h`;
  const d = Math.round(h / 24);
  return zh ? `${d}天` : `${d}d`;
}

/** A tier's glyph: ◯ open, ◎ personal (sensitive never reaches the interface: its ceiling is personal). */
export function tierGlyph(model: Model, tier: string): string {
  return tier === "open" ? model.glyphs.open : model.glyphs.personal;
}

/** A pane's title row: bold, inverse when the pane has the focus in the wide layout. */
export function titleRow(text: string, focused: boolean): Row {
  const style: Style = focused ? { bold: true, inverse: true } : { bold: true };
  return [{ text: ` ${text} `, style }];
}

/** An empty-state or error row, dim. */
export function noteRow(text: string): Row {
  return [{ text: ` ${text}`, style: { dim: true } }];
}

/** The user's home shown as `~`. */
export function tilde(model: Model, path: string): string {
  const home = model.homeDir;
  // A Windows home (drive or share form) names the same folder in any case: c:\users\me is C:\Users\me.
  const windows = /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(home);
  const head = path.slice(0, home.length);
  if (!(windows ? head.toLowerCase() === home.toLowerCase() : head === home)) return path;
  const rest = path.slice(home.length);
  if (rest === "") return "~";
  if (rest.startsWith("/") || rest.startsWith("\\")) return `~${rest.replaceAll("\\", "/")}`;
  return path;
}

/**
 * The parent directory of a document's file from its catalog label: under homeDir for user scope, under projectRoot
 * for a project scope, or the label itself when absolute. Returns null when the root is unknown, at the filesystem
 * root, or at homeDir itself (excluding homeDir would keep every later user ingest out).
 */
export function documentParentDir(
  doc: { scope: string; source: string },
  homeDir: string,
  projectRoot: string | null,
): string | null {
  const label = doc.source.startsWith("~/") || doc.source.startsWith("~\\") ? doc.source.slice(2) : doc.source;
  const base = doc.scope === "user" ? homeDir : projectRoot;
  const win =
    /^[A-Za-z]:[\\/]/u.test(label) ||
    label.includes("\\") ||
    /^[A-Za-z]:[\\/]/u.test(base ?? homeDir) ||
    (base ?? homeDir).includes("\\");
  const p = win ? win32 : posix;
  const full = p.isAbsolute(label) ? p.normalize(label) : base === null ? null : p.join(base, label);
  if (full === null) return null;
  const dir = p.dirname(full);
  // A Windows folder is the home in any case (c:\users\me is C:\Users\me), as tilde takes it; a trailing separator
  // of homeDir does not count.
  const home = p.normalize(homeDir).replace(/(?<=.)[\\/]+$/u, "");
  const atHome = win ? dir.toLowerCase() === home.toLowerCase() : dir === home;
  if (dir === full || dir === "." || p.parse(dir).root === dir || atHome) return null;
  return dir;
}
