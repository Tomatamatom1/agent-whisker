// Wording several tools' answers share: sentences joined into one note field, counts and lists in a sentence, a name
// a client gave or a store holds quoted (as JSON, cut) for a message, and a time to the second. Pure.
import { isoTime } from "@agent-whisker/core";
import { clipUnits, cut } from "../instructions.ts";

/** Join the sentences given, in order, into one note, or undefined when none is given. Pure. */
export function joinNotes(...sentences: (string | null | undefined)[]): string | undefined {
  const given = sentences.filter((sentence): sentence is string => typeof sentence === "string" && sentence !== "");
  return given.length === 0 ? undefined : given.join(" ");
}

/** A note field for an answer: { note } when note is defined, otherwise nothing. Pure. */
export function noteField(note: string | undefined): { note?: string } {
  return note === undefined ? {} : { note };
}

/** Count of entries with a noun, singular for one: `1 tool entry`, `2 subagent-session entries`. Pure. */
export function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "a", "a or b", "a, b or c": the items joined by commas and a final word. Pure. */
export function listed(items: readonly string[], last: string): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;
}

/** Format milliseconds as ISO 8601 UTC to the second (2026-11-20T10:00:00Z), the millisecond part cut off. */
export function isoSecond(ms: number): string {
  return isoTime(Math.floor(ms / 1000) * 1000).replace(/\.\d{3}Z$/u, "Z");
}

/** Quote a name a client gave for a sentence, as JSON, escaping controls/quotes and cut beyond 64 UTF-16 units (clipUnits). */
export function shown(text: string): string {
  return JSON.stringify(clipUnits(text, 64));
}

/** The UTF-8 bytes beyond which quotedSource cuts: ingest's bound on a location, so no ingested source is cut. */
const SOURCE_QUOTE_BYTES = 1024;

/**
 * Quote a source a store holds (a document's file name or label) for a sentence, as JSON like shown, cut only beyond
 * SOURCE_QUOTE_BYTES of UTF-8, at a character, with `…` within the bound (cut). Why not shown's 64 units: the end of a
 * long path, the file's own name, is what names the document.
 */
export function quotedSource(text: string): string {
  return JSON.stringify(cut(text, SOURCE_QUOTE_BYTES));
}
