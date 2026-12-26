/**
 * Core checks it between documents and between entries, never inside one. A tool call runs on the server's one
 * thread, so a search that ran on would hold every other call; a whole scan of a library of some 9,000 documents took
 * 0.5 to 1.3 seconds where it was measured, so only a pattern that backtracks across many documents or a far larger
 * record reaches it.
 */
export const GREP_DEADLINE_MS = 10_000;

export function stoppedNote(what: string, narrow: string): string {
  return `The search stopped after ${GREP_DEADLINE_MS / 1000} seconds, so the counts are partial, of the ${what} searched until then; narrow with ${narrow}.`;
}

/** per is the bound per document or session that cut the listing, as `<n> a document: raise per_document`. */
export function grepCutNote(
  listed: number,
  matched: number,
  what: string,
  limit: number,
  per: string | null,
  narrow: string,
): string | null {
  if (listed >= matched) return null;
  const how = listed >= limit || per === null ? `: raise limit, or narrow with ${narrow}` : `, at most ${per}`;
  return `Listed ${listed} of ${matched} matching ${what}${how}.`;
}
