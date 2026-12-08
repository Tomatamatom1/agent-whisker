// Shared by the CLI, the MCP server and the service, so that what they print agrees.

/** A value Date cannot hold prints as the epoch instead of throwing toISOString's RangeError. */
export function isoTime(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

export function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}
