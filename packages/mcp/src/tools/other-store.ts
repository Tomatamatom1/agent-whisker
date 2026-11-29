// The line a search with queries ends with, on what the other store holds for the same queries: sessionLine on a
// library_search answer, libraryLine on a session_search answer. It is looked up on the same handle as the call's
// last access to the store, without the relevance judge or the library's index catch-up, and never fails or changes
// the search's own answer: a lookup that fails becomes a sentence saying the store was not checked. Each entry's
// title and text are clipped so that a line stays under about 700 bytes.
import { type Store, StoreError } from "@agent-whisker/core";
import { cut } from "../instructions.ts";
import { MCP_MAX_TIER } from "./context.ts";
import { noticeOf } from "./session-entries.ts";
import { isoSecond } from "./text.ts";

/** Entries a line shows; the library lookup asks for one more, to tell whether there are more. */
const LINE_ENTRIES = 2;

/**
 * UTF-8 bytes of an entry's title and text, `…` included: two entries of the longest kind, a session hit's, keep a
 * line under about 700 bytes.
 */
const LINE_TITLE_BYTES = 48;
const LINE_TEXT_BYTES = 160;

/** UTF-8 bytes an entry's text keeps before the first query word in it, so the clip shows what matched. */
const LINE_LEAD_BYTES = 40;
const CJK_WORDS = new Intl.Segmenter("zh-CN", { granularity: "word" });

/**
 * A line on what the other store holds, with a note when the library lookup was incomplete, or the one sentence saying
 * the other store was not checked.
 */
type Line = { first: Record<string, unknown>[]; more: number | boolean; note?: string } | { note: string };

/**
 * What session_search with these queries and no other argument finds, for a library_search answer: core's
 * searchSessions on the open handle with this layer's defaults (dialogue entries of main sessions, the default limit),
 * as `{ first, more }`, the first LINE_ENTRIES hits as `{ session, at, time, who, origin?, child?, title, text }` and
 * how many more hits that search returns; `{ note }` when there is no usable session index (none built, one of another
 * revision, or no completed sync: core's null syncedMs) or it cannot be read. Reads the index as it stands, as
 * session_search does: it starts no sync and refreshes no session. Never throws.
 */
export function sessionLine(store: Store, queries: readonly string[]): Line {
  try {
    const found = store.searchSessions({ queries, role: "dialogue", subagents: false });
    if (found.syncedMs === null) return notChecked("Sessions were", "no usable session index");
    const hits = found.mode === "hits" ? found.hits : [];
    return {
      first: hits.slice(0, LINE_ENTRIES).map((hit) => ({
        session: hit.session,
        at: hit.at,
        time: isoSecond(hit.timeMs),
        who: hit.role,
        ...noticeOf(hit),
        title: lineTitle(hit.title),
        text: lineText(hit.excerpt, queries),
      })),
      more: Math.max(0, hits.length - LINE_ENTRIES),
    };
  } catch (error) {
    return notChecked("Sessions were", reasonOf(error));
  }
}

/**
 * What library_search finds for these queries without the judge, for a session_search answer: core's search on the
 * open handle, in the view library_search searches by default from cwd (the registered project there and the user
 * scope, or the user scope alone), passages in lexical order, as `{ first, more, note? }`, the first LINE_ENTRIES
 * passages as `{ doc, chunk, title, text }` and whether the library holds more. It searches the document index as it
 * stands (syncIndex: false): catching it up is library_search's work, which can index pending documents and wait on
 * the index's write lock. note, one sentence, says the lookup was incomplete when core's stale or dropped says so, and
 * more is true when unreadable passages took slots. Contacts nothing outside the store. `{ note }` when the library
 * cannot be read. Never throws.
 */
export function libraryLine(store: Store, queries: readonly string[], cwd: string): Line {
  try {
    const project = store.resolveProject({ cwd, maxTier: MCP_MAX_TIER });
    const found = store.search({
      scopes: project === null ? ["user"] : [project.scope, "user"],
      maxTier: MCP_MAX_TIER,
      queries,
      limit: LINE_ENTRIES + 1,
      syncIndex: false,
    });
    const missed = [
      ...(found.stale ? ["the document index is out of date"] : []),
      ...(found.dropped > 0 ? ["some passages could not be read"] : []),
    ];
    return {
      first: found.hits.slice(0, LINE_ENTRIES).map((hit) => ({
        doc: hit.docId,
        chunk: hit.ordinal,
        title: lineTitle(hit.title),
        text: lineText(hit.text, queries),
      })),
      // An unreadable passage keeps its slot and is not replaced, so more passages match than first shows.
      more: found.hits.length > LINE_ENTRIES || found.dropped > 0,
      ...(missed.length === 0
        ? {}
        : {
            note: `The library was only partly checked (${missed.join(" and ")}); library_search gives the full answer.`,
          }),
    };
  } catch (error) {
    return notChecked("The library was", reasonOf(error));
  }
}

/** The line saying the other store was not checked: `<subject> not checked (<reason>).` Pure. */
function notChecked(subject: string, reason: string): { note: string } {
  return { note: `${subject} not checked (${reason}).` };
}

/** Why a lookup failed, in the line's note: a store error's code, or that the error was unexpected. Pure. */
export function reasonOf(error: unknown): string {
  return error instanceof StoreError ? error.code : "an unexpected error";
}

/** An entry's title: whitespace runs collapsed, cut to LINE_TITLE_BYTES. Pure. */
function lineTitle(title: string): string {
  return cut(title.replace(/\s+/gu, " ").trim(), LINE_TITLE_BYTES);
}

/**
 * An entry's text: whitespace runs collapsed, starting at the word that begins at most LINE_LEAD_BYTES before the first
 * query word found in it (case-insensitively; from its start when none is found), cut to LINE_TEXT_BYTES, with `…`
 * where either end was cut. Pure.
 */
function lineText(text: string, queries: readonly string[]): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  const lowered = flat.toLowerCase();
  // An offset in the lowered text is one in flat only when lowering kept every length.
  let found = Infinity;
  if (lowered.length === flat.length) {
    for (const query of queries) {
      for (const word of query.toLowerCase().split(/[\s\p{P}\p{S}]+/u)) {
        if (!word) continue;
        const exact = lowered.indexOf(word);
        if (exact !== -1) found = Math.min(found, exact);
        else if (/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(word)) {
          for (const part of CJK_WORDS.segment(word)) {
            if (!part.isWordLike) continue;
            const at = lowered.indexOf(part.segment);
            if (at !== -1) found = Math.min(found, at);
          }
        }
      }
    }
  }
  if (
    !Number.isFinite(found) ||
    (found <= LINE_LEAD_BYTES && Buffer.byteLength(flat.slice(0, found)) <= LINE_LEAD_BYTES)
  )
    return cut(flat, LINE_TEXT_BYTES);
  const before = Array.from(flat.slice(Math.max(0, found - LINE_LEAD_BYTES), found));
  let lead = "";
  for (let i = before.length - 1; i >= 0 && Buffer.byteLength(`${before[i]}${lead}`) <= LINE_LEAD_BYTES; i--)
    lead = `${before[i]}${lead}`;
  const space = lead.indexOf(" ");
  const start = found - lead.length + (space >= 0 ? space + 1 : 0);
  return cut(`…${flat.slice(start)}`, LINE_TEXT_BYTES);
}
