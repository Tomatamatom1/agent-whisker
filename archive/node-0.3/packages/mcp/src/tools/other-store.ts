// The line a search ends with, on what the other store holds for the same queries. It never fails or changes the
// search's own answer: a lookup that fails becomes a sentence saying the store was not checked.
import { type SessionSearchQuery, type Store, StoreError } from "@agent-whisker/core";
import { cut } from "../instructions.ts";
import { MCP_MAX_TIER } from "./context.ts";
import { evidenceFields } from "./evidence.ts";
import { noticeOf } from "./session-entries.ts";
import { isoSecond } from "./text.ts";

const LINE_ENTRIES = 2;

/** UTF-8 bytes, `…` included: two session hits, the longest kind, keep a line under about 700 bytes. */
const LINE_TITLE_BYTES = 48;
const LINE_TEXT_BYTES = 160;

/** Bytes kept before the first query word, so that the clip shows what matched. */
const LINE_LEAD_BYTES = 40;
const CJK_WORDS = new Intl.Segmenter("zh-CN", { granularity: "word" });

type Line = { first: Record<string, unknown>[]; more: number | boolean; note?: string } | { note: string };

/** Reads the session index as it stands, as session_search does: it starts no sync and refreshes no session. */
export function sessionLine(
  store: Store,
  queries: readonly string[],
  caller?: SessionSearchQuery["caller"],
  cap?: number,
  projectCwd?: string,
  projectEvidence = true,
): Line {
  try {
    const found = store.searchSessions({
      queries,
      role: "dialogue",
      subagents: false,
      ...(caller && { caller }),
      ...(projectCwd && { projectCwd, projectEvidence }),
    });
    if (found.syncedMs === null) return notChecked("Sessions were", "no usable session index");
    const hits = found.mode === "hits" ? found.hits : [];
    return {
      ...evidenceFields(found, cap, true),
      first: hits.slice(0, LINE_ENTRIES).map((hit) => ({
        session: hit.session,
        at: hit.at,
        time: isoSecond(hit.timeMs),
        who: hit.role,
        ...noticeOf(hit),
        title: lineTitle(hit.title),
        ...preview(hit.excerpt, queries, cap),
      })),
      more: Math.max(0, hits.length - LINE_ENTRIES),
    };
  } catch (error) {
    return notChecked("Sessions were", reasonOf(error));
  }
}

/**
 * Without the judge, and on the document index as it stands: catching it up is library_search's work, which can
 * index pending documents and wait on the index's write lock.
 */
export function libraryLine(store: Store, queries: readonly string[], cwd: string, cap?: number): Line {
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
      ...evidenceFields(found, cap, true),
      first: found.hits.slice(0, LINE_ENTRIES).map((hit) => ({
        doc: hit.docId,
        chunk: hit.ordinal,
        title: lineTitle(hit.title),
        ...preview(hit.text, queries, cap),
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

function preview(text: string, queries: readonly string[], cap = LINE_TEXT_BYTES) {
  if (cap < 3) return {};
  return { text: cut(lineText(text, queries), cap) };
}

function notChecked(subject: string, reason: string): { note: string } {
  return { note: `${subject} not checked (${reason}).` };
}

export function reasonOf(error: unknown): string {
  return error instanceof StoreError ? error.code : "an unexpected error";
}

function lineTitle(title: string): string {
  return cut(title.replace(/\s+/gu, " ").trim(), LINE_TITLE_BYTES);
}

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
