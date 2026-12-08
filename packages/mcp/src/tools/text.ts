import { isoTime } from "@agent-whisker/core";
import { clipUnits, cut } from "../instructions.ts";

export function joinNotes(...sentences: (string | null | undefined)[]): string | undefined {
  const given = sentences.filter((sentence): sentence is string => typeof sentence === "string" && sentence !== "");
  return given.length === 0 ? undefined : given.join(" ");
}

export function noteField(note: string | undefined): { note?: string } {
  return note === undefined ? {} : { note };
}

export function counted(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function listed(items: readonly string[], last: string): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;
}

export function isoSecond(ms: number): string {
  return isoTime(Math.floor(ms / 1000) * 1000).replace(/\.\d{3}Z$/u, "Z");
}

export function shown(text: string): string {
  return JSON.stringify(clipUnits(text, 64));
}

/** Ingest's bound on a location, so that no ingested source is cut. */
const SOURCE_QUOTE_BYTES = 1024;

/** Not cut at shown's 64 units: the end of a long path, the file's own name, is what names the document. */
export function quotedSource(text: string): string {
  return JSON.stringify(cut(text, SOURCE_QUOTE_BYTES));
}
