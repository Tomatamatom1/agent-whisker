// How the entry points print two kinds of value they all print: a time core gives in milliseconds, and a message
// that must stay on one line. The CLI, the MCP server and the background service use these, so that what they print
// agrees. Pure functions.

/**
 * Milliseconds since the epoch as ISO 8601 in UTC, to the millisecond (`2026-11-20T10:00:00.000Z`). A value Date
 * cannot hold (NaN, or beyond its range of ±8.64e15) prints as the epoch, `1970-01-01T00:00:00.000Z`, instead of
 * throwing toISOString's RangeError; core's times come from clocks and session files, so that does not happen in use.
 */
export function isoTime(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

/** text with each run of line breaks (`\r`, `\n`) replaced by one space, so that a message takes one line. */
export function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}
