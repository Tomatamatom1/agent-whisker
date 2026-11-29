// What library_grep and session_grep share beyond their arguments: how long a search runs before it stops
// (GREP_DEADLINE_MS), since a call holds the server's one thread, and the sentences on a search that stopped there or
// a listing its limits cut. Both tools answer every exact occurrence, counted, in the view and with the filters of
// their search sibling.

/**
 * How long library_grep and session_grep search before they stop: 10 seconds, which core checks between documents
 * and between entries, never inside one. A tool call runs on the server's one thread, so a search that ran on would
 * hold every other call; a whole scan of a library of some 9,000 documents took 0.5 to 1.3 seconds where it was
 * measured, so only a pattern that backtracks across many documents or entries, or a far larger record, reaches it.
 */
export const GREP_DEADLINE_MS = 10_000;

/**
 * The sentence on a grep answer whose search stopped at GREP_DEADLINE_MS (core's stopped): that its counts are of
 * what (documents or entries) was searched until then, and the arguments that narrow the search (narrow). Pure.
 */
export function stoppedNote(what: string, narrow: string): string {
  return `The search stopped after ${GREP_DEADLINE_MS / 1000} seconds, so the counts are partial, of the ${what} searched until then; narrow with ${narrow}.`;
}

/**
 * The sentence on a grep listing that holds fewer of what (lines, documents, entries or sessions) than matched, or
 * null when it holds all of them: with listed at limit, to raise limit or narrow with narrow (the arguments that do);
 * otherwise per, the bound per document or session that cut it (`<n> a document: raise per_document`), when given.
 * Pure.
 */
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
