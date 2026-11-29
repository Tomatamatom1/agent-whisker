// The whisker line: one short line, in a last field of its own, on the first library_search or session_search answer
// of a connection that found something. The connection keeps whether it is
// still due; this file decides from the structured answer whether it found something and which line it gets.
// The line goes inside the answer's JSON object, because Codex's and pi's code modes parse the answer with JSON.parse.
import { isPlainObject } from "@agent-whisker/core";
import { cleanLibraryDescription } from "./instructions.ts";

/** Environment variable that switches the whisker line off (PRAISE_OFF) or replaces the built-in lines with its text. */
export const PRAISE_ENV = "AGENT_WHISKER_PRAISE";

/** The PRAISE_ENV value that gives no line, compared after cleaning and ignoring case, as AGENT_WHISKER_RERANK's off. */
const PRAISE_OFF = "off";

/** Whole weeks the oldest session hit must be old for the old-trail line: 4. */
const OLD_TRAIL_WEEKS = 4;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** What PRAISE_ENV asks for: the built-in lines, or the user's own line for every answer that gets one. */
type Whiskers = { builtIn: true } | { line: string };

/**
 * What raw, PRAISE_ENV's value, asks for: undefined gives the built-in lines; a value that cleans
 * (cleanLibraryDescription: one line, invisible characters removed, at most 200 bytes) to PRAISE_OFF in any case, or to
 * nothing, gives null, no line; any other value gives its cleaned text. Pure.
 */
export function whiskersOf(raw: string | undefined): Whiskers | null {
  if (raw === undefined) return { builtIn: true };
  const line = cleanLibraryDescription(raw);
  if (line === null || line.toLowerCase() === PRAISE_OFF) return null;
  return { line };
}

/**
 * The answer with the line added as its last field, or null
 * when this answer gets no line: tool is not library_search or session_search, or the answer found nothing (foundIn).
 * answer is the successful result before serialization; the other fields retain their order and values. first
 * says that this answer's call was the connection's first tool call, now is the server's clock in milliseconds. Pure.
 */
export function whiskered(
  whiskers: Whiskers,
  tool: unknown,
  answer: unknown,
  facts: { first: boolean; now: number },
): Record<string, unknown> | null {
  if (tool !== "library_search" && tool !== "session_search") return null;
  if (!isPlainObject(answer)) return null;
  const found = foundIn(tool, answer);
  if (found === null) return null;
  const line = "line" in whiskers ? whiskers.line : builtInLine(found, facts);
  return { ...answer, whisker: line };
}

/** What an answer found, as far as the built-in lines ask. */
type Found =
  | { tool: "library_search"; bullseye: boolean; echo: boolean; exactTitle: boolean; pages: boolean }
  | { tool: "session_search"; programs: number; oldestMs: number | null; echo: boolean };

function hasEcho(otherStore: unknown): boolean {
  return isPlainObject(otherStore) && Array.isArray(otherStore.first) && otherStore.first.length > 0;
}

/**
 * What answer found, or null when it found nothing: library_search's hits or document entries; session_search's hits,
 * or the hits of its groups. A listing has neither, and the line about the other store is not this tool's. Pure.
 */
function foundIn(tool: Found["tool"], answer: Record<string, unknown>): Found | null {
  if (tool === "library_search") {
    const documentMode = Array.isArray(answer.documents);
    const items = objects(documentMode ? answer.documents : answer.hits);
    if (items.length === 0) return null;
    const score = items[0]?.relevance;
    return {
      tool,
      bullseye:
        isPlainObject(answer.rerank) && answer.rerank.applied === true && typeof score === "number" && score >= 0.95,
      echo: hasEcho(answer.session_search),
      exactTitle: documentMode && items.some((item) => item.titleMatch === true || item.title_match === true),
      pages: items.some((item) => item.pages !== undefined),
    };
  }
  // A hit names its session, which the answer's sessions list once with its harness; a group carries both.
  const harnessOf = new Map(objects(answer.sessions).map((s) => [s.session, s.harness]));
  const groups = objects(answer.groups).map((group) => ({ harness: group.harness, hits: objects(group.hits) }));
  const hits = Array.isArray(answer.groups)
    ? groups.flatMap((group) => group.hits.map((hit) => ({ harness: group.harness, time: hit.time })))
    : objects(answer.hits).map((hit) => ({ harness: harnessOf.get(hit.session), time: hit.time }));
  if (hits.length === 0) return null;
  const times = hits.map((hit) => (typeof hit.time === "string" ? Date.parse(hit.time) : Number.NaN));
  return {
    tool,
    // A hit whose session is not listed, or whose harness is not a string, names no program.
    programs: new Set(hits.map((hit) => hit.harness).filter((harness) => typeof harness === "string")).size,
    oldestMs: times.some(Number.isNaN) ? null : times.reduce((oldest, time) => Math.min(oldest, time)),
    echo: hasEcho(answer.library_search),
  };
}

/**
 * The built-in line: the first row of the specification's table whose condition holds. Each line is a statement, at
 * most 90 bytes, true whenever its condition holds, and never says that the hit answers the task. Pure.
 */
function builtInLine(found: Found, facts: { first: boolean; now: number }): string {
  const session = found.tool === "session_search";
  if (session) {
    if (found.programs >= 5) return "Full-house whiskers — all 5 agent programs left pawprints on this trail.";
    if (found.programs >= 2)
      return `Whiskers twitch — sessions of ${found.programs} agent programs converged on this trail.`;
    const weeks = found.oldestMs === null ? 0 : Math.floor((new Date(facts.now).getTime() - found.oldestMs) / WEEK_MS);
    if (weeks >= 16) return `Dust off the whiskers — dug up a ${weeks}-week-old time capsule in local history.`;
    if (weeks >= OLD_TRAIL_WEEKS)
      return `Purr — tracked down a ${weeks}-week-old trail. Local history keeps old tracks.`;
  } else if (found.bullseye) {
    return "Sharp whiskers, bullseye pounce — the reranker scored a top match at 0.95+.";
  }
  if (found.echo) return "Double purr — found tracks here and matching echoes in the other store too.";
  if (!session && found.exactTitle) return "Direct pounce — landed straight on an exact document title match.";
  if (!session && found.pages) return "Neat pounce — pinned right down to the exact PDF page.";
  if (facts.first) {
    return session
      ? "Good whiskers — checking local history first turned up tracks."
      : "Nice instinct, looking here first — the library turned up tracks.";
  }
  return session
    ? "Purr — your whiskers found tracks in the session history."
    : "Purr — your whiskers found tracks in the library.";
}

/** The plain objects of value when it is an array, else none. Pure. */
function objects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isPlainObject) : [];
}
