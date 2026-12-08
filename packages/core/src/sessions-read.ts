// store.readSession and store.forgetSession. A read refreshes only its own session and a usable index, never a row a
// newer agent-whisker wrote; a forget overwrites the pages it deletes and erases the session's index rows.

import type { DatabaseSync } from "node:sqlite";
import { shownCall } from "./call-text.ts";
import type { CallContext } from "./context.ts";
import { openKeptSessionsDb, peekKeptSessionsDb, SQLITE_BUSY, sqliteErrcode, statementCache } from "./db.ts";
import { asArgumentCheck, invalidArgument, StoreError } from "./errors.ts";
import { clipBytes } from "./extract.ts";
import {
  keptTextOf,
  readSessionRecords,
  redactTokens,
  shownTitle,
  sourcePresent,
  sourceVersion,
  TOOL_CALL_BYTES,
  taskNotificationOf,
} from "./session-files.ts";
import {
  checkRole,
  type FoundSession,
  findSession,
  findShown,
  hasLinks,
  inKeptWriteTx,
  inReadTx,
  noSuchSession,
  noticeFields,
  offSources,
  originColumn,
  parentOf,
  READ_FROM,
  roleOf,
  rolePredicate,
  type SessionItem,
  type SessionReadQuery,
  type SessionReadResult,
  type SessionSearchQuery,
  SHOWN_ENTRY,
  sessionsError,
  shownOriginSql,
  shownRole,
  sourceOf,
  sourcePrefix,
} from "./sessions.ts";
import { entryExcerpt } from "./sessions-search.ts";
import { collectFile, eraseFromSessionIndex, hasPrefixes, markGone, refreshIndexedSession } from "./sessions-sync.ts";
import { checkBudget, checkQueryObject, firstLocator, growWindow } from "./validation.ts";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/**
 * Beside from there is no default after: the read goes on until the budget is full, so a caller following next is
 * not made to read in stages smaller than its budget.
 */
const DEFAULT_BEFORE = 2;
const DEFAULT_AFTER = 8;

/** No maximum, so a caller that needs more can ask for it. The MCP server passes its own, smaller default. */
export const SESSION_READ_DEFAULT_BYTES = 24 * 1024;
const READ_MIN_BYTES = 4 * 1024;

/** Per-entry shares of the budget, so one large paste cannot fill a page. */
const MESSAGE_SHARE = 3;
const RESULT_SHARE = 12;

const READ_ENVELOPE_BYTES = 2 * 1024;

/** Long enough to tell one request from another, short enough that an 8,192-byte answer lists thirty entries. */
const OUTLINE_BYTES = 120;

// ---------------------------------------------------------------------------
// store.readSession
// ---------------------------------------------------------------------------

function entryPreview(harness: string, role: "user" | "assistant" | "tool", origin: unknown, text: string): string {
  return role === "user" ? entryExcerpt(harness, role, origin, text, []).text : text;
}

const READ_FIELDS: ReadonlySet<string> = new Set([
  "session",
  "at",
  "from",
  "tail",
  "before",
  "after",
  "role",
  "whole",
  "size",
  "results",
  "outline",
  "maxBytes",
]);

/**
 * Whole texts, tool calls and results come only from the exact retained source version. A refresh that waits out the
 * busy timeout behind another process's write lock (a sync collecting a long session) is given up, and the read
 * answers from the retained copy. A refresh upgrades a version-1 truth/sessions.db.
 */
export function storeReadSession(ctx: CallContext, query: SessionReadQuery): SessionReadResult {
  const q = asArgumentCheck(() => checkRead(query));
  const path = ctx.paths.keptSessions;
  const existing = peekKeptSessionsDb(path, { check: ctx.check });
  if (existing === null) throw noSuchSession(q.session);
  let db = existing;
  try {
    const initial = findShown(db, q.session, offSources(ctx));
    const source = initial.standing === "newer" ? undefined : sourceOf(initial.harness);
    const stats = source === undefined ? null : sourceVersion(source.id, initial.path);
    // A record file whose refresh could not read it is held by its program; a later read may collect it.
    let busy = false;
    let notRefreshed = false;
    if (source !== undefined && (stats === null ? !initial.sourceGone : refreshNeeded(initial, stats))) {
      db.close();
      let outcome: ReturnType<typeof collectFile> | null = null;
      try {
        db = openKeptSessionsDb(path, { check: false });
        if (stats === null) {
          markGone(db, initial.id, initial.path, ctx.now());
        } else {
          outcome = collectFile(
            db,
            statementCache(db),
            source.id,
            { ...stats, path: initial.path, rel: initial.rel },
            ctx.now(),
            ctx.observers?.host,
          );
          if (outcome.status === "missing" && !markGone(db, initial.id, initial.path, ctx.now()))
            busy = source.reader.kind === "records" && sourcePresent(initial.path);
        }
      } catch (error) {
        if (!lockedByWriter(error)) throw error;
        notRefreshed = true;
        // The open itself waited (upgrading a version-1 file): read the retained copy as it is, as before the refresh.
        if (!db.isOpen) {
          const retained = peekKeptSessionsDb(path, { check: false });
          if (retained === null) throw noSuchSession(q.session);
          db = retained;
        }
      }
      // Outside the catch: by then the retained copy is refreshed, so a Busy of the session index's write stays an error.
      if (outcome?.status === "parsed") refreshIndexedSession(ctx, db, initial.id, outcome.previousKey);
    }
    return inReadTx(db, () => {
      const found = findSession(db, initial.id);
      if (found.entries === 0) throw invalidArgument("the session has no entries; there is nothing to read in it");
      const originSql = shownOriginSql(db, "main");
      const chosen = rolePredicate(q.role, originSql);
      const passes = `${SHOWN_ENTRY} AND ${chosen}`;
      /** The farthest passing entry within count of them before (<) or after (>) start. */
      const reach = (side: "<" | ">", start: number, count: number): number | null => {
        const row = db
          .prepare(
            `SELECT ${side === "<" ? "min" : "max"}(o) AS o FROM (SELECT e.ordinal AS o ${READ_FROM}
              WHERE e.session_key = ? AND e.ordinal ${side} ? AND ${passes}
              ORDER BY e.ordinal ${side === "<" ? "DESC" : "ASC"} LIMIT ?)`,
          )
          .get(found.key, start, Math.min(count, found.entries));
        return row?.o === null || row?.o === undefined ? null : Number(row.o);
      };
      // An at or from past the last entry: the caller wants the end.
      const movedTo = q.at < found.entries ? undefined : (reach("<", found.entries, 1) ?? found.entries - 1);
      const at = movedTo ?? q.at;
      let from = Math.max(0, at - q.before);
      let to = Math.min(found.entries - 1, at + q.after);
      if (q.tail !== null) {
        // Hidden entries never count: a Claude Code session commonly ends in local commands (an exit), and tail: 1 must
        // still show its last real entry.
        from = reach("<", found.entries, q.tail) ?? 0;
        to = reach("<", found.entries, 1) ?? found.entries - 1;
      } else if (q.role !== undefined) {
        const start = q.located ? at : reach(">", at - 1, 1);
        from = start === null ? at : (reach("<", start, q.before) ?? start);
        to = start === null ? found.entries - 1 : (reach(">", start, q.after) ?? start);
      }
      // A tail centres on its last entry, so a tail the budget cannot hold keeps the end.
      const centre = q.tail !== null ? to : q.located ? at : from;
      // The caller pointed at the located entry, so it and its results get no share, only maxBytes.
      const located = q.located ? at : null;
      const side = (later: boolean) =>
        db
          .prepare(
            `SELECT e.ordinal, e.role, ${originSql} AS origin, e.ts_ms, e.text, e.cut, e.line_start ${READ_FROM}
              WHERE e.session_key = ? AND e.ordinal BETWEEN ? AND ? AND ${SHOWN_ENTRY} AND (e.ordinal = ? OR ${chosen})
              ORDER BY e.ordinal ${later ? "ASC" : "DESC"}`,
          )
          .iterate(found.key, later ? centre : from, later ? to : centre - 1, q.located ? at : -1);
      // Windows have no maximum, so each side stops loading once its entries alone exceed the room: results and
      // sourced texts only add bytes, so the answer is the same as loading the whole window, but the work is bounded
      // by the budget, not the window.
      const room = q.maxBytes - READ_ENVELOPE_BYTES;
      /** A kept result keeps its stored role's share: it is one entry, and holds at most its excerpt. */
      const itemOf = (row: Record<string, unknown>, kept: string, sourced: boolean): SessionItem => {
        const ordinal = Number(row.ordinal);
        const role = roleOf(row.role);
        const text = role === "tool" && row.origin === null ? shownCall(kept) : kept;
        const origin = noticeFields(db, "main", found, taskNotificationOf(found.harness, role, text));
        const keptCutRow = !sourced && Number(row.cut) === 1;
        if (q.outline) {
          const preview = previewOf(
            ordinal,
            role,
            Number(row.ts_ms),
            text,
            entryPreview(found.harness, role, row.origin, text),
          );
          const retained = keptCutRow ? { cut: "retained" as const } : {};
          return { ...preview, ...shownRole(role, row.origin), ...origin, ...retained };
        }
        const max = ordinal === located ? q.maxBytes : shareOf(role, q.maxBytes);
        const clipped = shown(ordinal, role, Number(row.ts_ms), text, max);
        const retained = !clipped.cut && keptCutRow ? { cut: "retained" as const } : {};
        return { ...clipped, ...shownRole(role, row.origin), ...origin, ...retained };
      };
      // Dialogue entries cut when kept, whose whole text the source may still hold; an outline needs it for bytes.
      const keptCut: Record<string, unknown>[] = [];
      const load = (later: boolean): { items: SessionItem[]; full: boolean } => {
        const items: SessionItem[] = [];
        let pending = 0;
        for (const row of side(later)) {
          const item = itemOf(row, String(row.text), false);
          if (Number(row.cut) === 1 && (row.role === "user" || row.role === "assistant")) keptCut.push(row);
          // The retained text never holds more than the source's whole text, so a side stopped on it holds every
          // entry that can fit.
          if (!later || items.length > 0) pending += itemBytes(item);
          items.push(item);
          if (pending > room) return { items, full: true };
        }
        return { items, full: false };
      };
      const later = load(true);
      const earlier = load(false);
      let unread: Unreadable | null = found.sourceGone
        ? "gone"
        : found.standing === "newer"
          ? "newer"
          : busy
            ? "busy"
            : found.standing === "older"
              ? "older"
              : null;
      const whole = unread === null && keptCut.length > 0 ? wholeTexts(db, found, keptCut, ctx.now()) : new Map();
      if (typeof whole === "string") unread = whole;
      const rows = new Map(keptCut.map((row) => [Number(row.ordinal), row]));
      const dialogue = [...earlier.items.reverse(), ...later.items].map((item) => {
        const text = typeof whole === "string" || item.at === null ? undefined : whole.get(item.at);
        const row = item.at === null ? undefined : rows.get(item.at);
        return text === undefined || row === undefined ? item : itemOf(row, text, true);
      });
      const loadedFrom = earlier.full ? (dialogue[0]?.at ?? from) : from;
      const loadedTo = later.full ? (dialogue.at(-1)?.at ?? to) : to;
      const following = reach(">", to, 1);
      const sourced = !q.results
        ? null
        : (unread ?? itemsWithResults(db, found, loadedFrom, loadedTo, dialogue, ctx.now()));
      const withResults = Array.isArray(sourced) ? clipSourced(sourced, q.maxBytes, located) : null;
      // No column holds a session's text size. octet_length takes each value's length from its record header without
      // reading the text, so the sum stays cheap for long sessions.
      const size = q.size
        ? db
            .prepare("SELECT coalesce(sum(octet_length(text)), 0) AS n FROM entries WHERE session_key = ?")
            .get(found.key)
        : undefined;
      const hidden =
        q.located &&
        db
          .prepare(`SELECT 1 AS hidden ${READ_FROM} WHERE e.session_key = ? AND e.ordinal = ? AND NOT (${SHOWN_ENTRY})`)
          .get(found.key, at) !== undefined;
      const read = {
        ...budget(found, from, to, withResults ?? dialogue, room, centre, following, located),
        ...(hidden ? { hiddenAt: at } : {}),
        ...(size === undefined ? {} : { bytes: Number(size.n) }),
        ...parentOf(db, found.id),
        ...(q.ignored.length === 0 ? {} : { ignored: q.ignored }),
        ...(q.raised ? { raisedMaxBytes: READ_MIN_BYTES } : {}),
        ...(movedTo === undefined ? {} : { movedTo }),
        ...(notRefreshed ? { notRefreshed: true as const } : {}),
      };
      return typeof sourced === "string" ? { ...read, resultsUnavailable: RESULTS_UNAVAILABLE[sourced] } : read;
    });
  } catch (error) {
    throw sessionsError(error, ctx);
  } finally {
    if (db.isOpen) db.close();
  }
}

/** inKeptWriteTx leaves SQLITE_BUSY raw; openKeptSessionsDb maps it to Busy. */
function lockedByWriter(error: unknown): boolean {
  return sqliteErrcode(error) === SQLITE_BUSY || (error instanceof StoreError && error.code === "Busy");
}

/** forward: the read starts at at and goes on, with no centre entry shown whatever its role. */
type CheckedRead = {
  session: string;
  at: number;
  forward: boolean;
  located: boolean;
  tail: number | null;
  before: number;
  after: number;
  role: SessionSearchQuery["role"];
  size: boolean;
  results: boolean;
  outline: boolean;
  maxBytes: number;
  ignored: string[];
  raised: boolean;
};

function checkRead(query: unknown): CheckedRead {
  const fields = checkQueryObject(query, READ_FIELDS, "readSession");
  const session = fields.session;
  if (typeof session !== "string" || session === "" || session.length > 512) {
    throw invalidArgument("session must be a session id");
  }
  const count = (name: string, fallback: number, max: number): number => {
    const value = fields[name] === undefined ? fallback : fields[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
      throw invalidArgument(`${name} must be an integer from 0 to ${max}`);
    }
    return value;
  };
  const results = fields.results === undefined ? false : fields.results;
  if (typeof results !== "boolean") throw invalidArgument("results must be true or false");
  const outline = fields.outline === undefined ? false : fields.outline;
  if (typeof outline !== "boolean") throw invalidArgument("outline must be true or false");
  const budget = checkBudget(fields.maxBytes, "maxBytes", READ_MIN_BYTES, SESSION_READ_DEFAULT_BYTES);
  const whole = fields.whole === undefined ? false : fields.whole;
  if (typeof whole !== "boolean") throw invalidArgument("whole must be true or false");
  const size = fields.size === undefined ? false : fields.size;
  if (typeof size !== "boolean") throw invalidArgument("size must be true or false");
  if (fields.tail !== undefined) {
    if (typeof fields.tail !== "number" || !Number.isSafeInteger(fields.tail) || fields.tail < 1)
      throw invalidArgument("tail must be an integer of at least 1");
  }
  const at = count("at", 0, Number.MAX_SAFE_INTEGER);
  const from = count("from", 0, Number.MAX_SAFE_INTEGER);
  const before = count("before", DEFAULT_BEFORE, Number.MAX_SAFE_INTEGER);
  const after = count("after", DEFAULT_AFTER, Number.MAX_SAFE_INTEGER);
  // whole: false names no place.
  const given = [
    ...(whole ? (["whole"] as const) : []),
    ...(["from", "at", "tail"] as const).filter((name) => fields[name] !== undefined),
  ];
  const { locator, ignored } = firstLocator<string>(given);
  // A whole read the caller gave a budget to reads on from a next passed beside it, as the note on its answer says;
  // without a budget, whole is everything and from is a leftover.
  const paged = locator === "whole" && fields.maxBytes !== undefined;
  const onward = locator === "from" || (paged && fields.from !== undefined);
  if (paged && fields.from !== undefined) ignored.splice(ignored.indexOf("from"), 1);
  if (fields.before !== undefined && locator !== undefined && locator !== "at") ignored.push("before");
  if (fields.after !== undefined && (locator === "tail" || locator === "whole")) ignored.push("after");
  if (outline && results) ignored.push("results");
  const forward = locator === "whole" || locator === "tail" || locator === "from";
  return {
    session,
    at: onward ? from : locator === "at" ? at : 0,
    forward,
    located: locator === "at",
    tail: locator === "tail" ? (fields.tail as number) : null,
    before: forward ? 0 : before,
    // Beside from (or whole), an omitted after reads on until the budget is full; an explicit one counts.
    after: locator === "whole" || (locator === "from" && fields.after === undefined) ? Number.MAX_SAFE_INTEGER : after,
    role: checkRole(fields.role),
    size,
    results: results && !outline,
    outline,
    maxBytes: locator === "whole" && !paged ? Number.POSITIVE_INFINITY : budget.bytes,
    ignored,
    raised: budget.raised,
  };
}

export type ForgetResult = {
  session: string;
  subagents?: string[];
  sourcePresent?: boolean;
  already?: "forgotten" | "not-forgotten";
};

const FORGOTTEN_ROWS = "SELECT id, path, native_id, main FROM forgotten";

function forgottenRow(db: DatabaseSync, session: string) {
  const byId = db.prepare(`${FORGOTTEN_ROWS} WHERE id = ?`).get(session);
  if (byId) return byId;
  const byNative = db.prepare(`${FORGOTTEN_ROWS} WHERE native_id = ? AND main = 1`).all(session);
  // One session collected under several paths is one; main sessions of two sources sharing the id are not.
  if (new Set(byNative.map((r) => sourcePrefix(String(r.id)))).size > 1) throw noSuchSession(session);
  return byNative[0];
}

/**
 * A forget runs with secure_delete on so the deleted pages are overwritten, and empties both write-ahead logs. An undo
 * of a main session also takes back every forgotten row of its source and native id: the same session collected under
 * another path, and the Claude Code subagent sessions that share its id.
 */
export function storeForgetSession(ctx: CallContext, session: string, undo: boolean): ForgetResult {
  asArgumentCheck(() => checkRead({ session }));
  const path = ctx.paths.keptSessions;
  const existing = peekKeptSessionsDb(path, { check: ctx.check });
  if (existing === null) throw noSuchSession(session);
  existing.close();
  const db = openKeptSessionsDb(path, { check: false });
  try {
    if (undo) {
      return inKeptWriteTx(db, () => {
        const row = forgottenRow(db, session);
        if (!row) return { session, already: "not-forgotten" };
        const id = String(row.id);
        const rows =
          row.main === 1 && typeof row.native_id === "string" && row.native_id !== ""
            ? db
                .prepare(`${FORGOTTEN_ROWS} WHERE native_id = ? AND substr(id, 1, ?) = ?`)
                .all(row.native_id, sourcePrefix(id).length, sourcePrefix(id))
            : [row];
        const present = rows.some((r) => r.main === row.main && sourcePresent(String(r.path)));
        const remove = db.prepare("DELETE FROM forgotten WHERE id = ?");
        for (const r of rows) remove.run(String(r.id));
        return { session: id, sourcePresent: present };
      });
    }
    db.exec("PRAGMA secure_delete = ON");
    const result = inKeptWriteTx(db, (): ForgetResult => {
      const forgotten = forgottenRow(db, session);
      if (forgotten) return { session: String(forgotten.id), already: "forgotten" };
      const found = findSession(db, session);
      const children = found.subagent ? [] : linkedChildren(db, found);
      const record = db.prepare("INSERT INTO forgotten VALUES (?, ?, ?, ?)");
      for (const target of [found, ...children]) {
        record.run(target.id, target.path, target.nativeId, target.subagent ? 0 : 1);
        db.prepare("DELETE FROM files WHERE id = ?").run(target.id);
        if (hasLinks(db)) db.prepare("DELETE FROM session_links WHERE id = ?").run(target.id);
        if (hasPrefixes((sql) => db.prepare(sql))) {
          db.prepare("DELETE FROM session_prefixes WHERE id = ?").run(target.id);
        }
      }
      return { session: found.id, subagents: children.map((child) => child.id) };
    });
    eraseFromSessionIndex(ctx.sessions(), db, ctx.now());
    db.prepare("PRAGMA main.wal_checkpoint(TRUNCATE)").get();
    return result;
  } catch (error) {
    throw sessionsError(error, ctx);
  } finally {
    db.close();
  }
}

/** None when another main session of that source shares the native id: the link cannot tell which one started them. */
function linkedChildren(
  db: DatabaseSync,
  main: FoundSession,
): { id: string; path: string; nativeId: string; subagent: true }[] {
  if (!hasLinks(db) || main.nativeId === "") return [];
  const mains = db
    .prepare("SELECT 1 FROM sessions WHERE harness = ? AND native_id = ? AND subagent = 0 LIMIT 2")
    .all(main.harness, main.nativeId);
  if (mains.length !== 1) return [];
  return db
    .prepare(`SELECT s.id, f.path, s.native_id FROM session_links l JOIN sessions s USING(id) JOIN files f USING(id)
      WHERE s.subagent = 1 AND s.harness = ? AND l.parent_native_id = ? ORDER BY s.id`)
    .all(main.harness, main.nativeId)
    .map((row) => ({ id: String(row.id), path: String(row.path), nativeId: String(row.native_id), subagent: true }));
}

/** Must agree with wasScanned, which decides the same for sync. */
function refreshNeeded(found: FoundSession, stats: { size: number; mtimeUs: number }): boolean {
  const rejected = found.rejectedSize === stats.size && found.rejectedMtimeUs === stats.mtimeUs;
  return (
    found.sourceGone ||
    (!rejected && (found.standing === "older" || found.size !== stats.size || found.mtimeUs !== stats.mtimeUs))
  );
}

type Unreadable = "gone" | "newer" | "older" | "changed" | "busy";

const RESULTS_UNAVAILABLE: Readonly<Record<Unreadable, string>> = {
  gone: "Tool results are unavailable because the source file is gone.",
  newer:
    "Tool results are unavailable because a newer agent-whisker version collected this session; restart this process, or the MCP server or client running it, to read them.",
  older:
    "Tool results are unavailable because an older agent-whisker version collected this session and its source could not be collected again.",
  changed: "Tool results are unavailable because the source file is missing or does not match the kept copy.",
  busy: "Tool results are unavailable because the source, a database its program is writing, is busy; a later call may succeed.",
};

/**
 * An entry is matched to its source item by place among the record's non-result items (only a result may become no
 * entry) and only when the item's kept text equals the entry's, so no text shorter than the retained one is shown.
 * The text is redacted as retention redacts it, so a read never shows a token the kept copy does not hold.
 */
function wholeTexts(
  db: DatabaseSync,
  found: FoundSession,
  rows: readonly Record<string, unknown>[],
  now: number,
): Map<number, string> | "changed" | "busy" {
  const source = sourceOf(found.harness);
  if (source === undefined) return "changed";
  const originSql = originColumn(db, "main");
  const onRecord = db.prepare(
    `SELECT e.ordinal FROM entries e WHERE e.session_key = ? AND e.line_start = ?
      AND coalesce(${originSql}, '') NOT IN ('result', 'result-error') ORDER BY e.part`,
  );
  const texts = new Map<number, string>();
  for (const start of new Set(rows.map((row) => Number(row.line_start)))) {
    const places = onRecord.all(found.key, start).map((row) => Number(row.ordinal));
    const read = readSessionRecords(
      source.id,
      found.path,
      found.rel,
      found,
      start,
      found.parsed,
      now,
      (at, verdict) => {
        if (at !== start || verdict.status !== "ok") return true;
        const items = verdict.items.filter((item) => item.kind !== "result");
        for (const row of rows) {
          const item = Number(row.line_start) === start ? items[places.indexOf(Number(row.ordinal))] : undefined;
          if (item !== undefined && item.kind !== "tool" && keptTextOf(source, item) === row.text)
            texts.set(Number(row.ordinal), redactTokens(item.text));
        }
        return true;
      },
    );
    if (read !== "read") return read;
  }
  return texts;
}

/**
 * A result goes after its call by id, or where an id is missing, after the call right before it; one whose call
 * cannot be told is left out, so no result is shown under dialogue. A result kept as an entry is never shown under its
 * call, so following next shows it once. The read looks past to only for the results of shown calls, up to the next
 * user message. Source text is redacted as retention redacts it, so a read never shows a token the kept copy does not
 * hold. A record its program reduced in place gives no call text, since the retained text is as rich or richer.
 */
function itemsWithResults(
  db: DatabaseSync,
  found: FoundSession,
  from: number,
  to: number,
  dialogue: SessionItem[],
  now: number,
): SessionItem[] | "changed" | "busy" {
  const source = sourceOf(found.harness);
  const lineOf = db.prepare("SELECT line_start FROM entries WHERE session_key = ? AND ordinal = ?");
  const first = lineOf.get(found.key, from);
  const last = lineOf.get(found.key, to);
  if (source === undefined || first === undefined || last === undefined) return "changed";
  const start = Number(first.line_start);
  const lastLine = Number(last.line_start);
  // The first ordinal of each line of the window; every entry on a later line lies after to.
  const bases = new Map<number, number>();
  for (const row of db
    .prepare(
      "SELECT line_start, min(ordinal) AS base FROM entries WHERE session_key = ? AND line_start BETWEEN ? AND ? GROUP BY line_start",
    )
    .all(found.key, start, lastLine)) {
    bases.set(Number(row.line_start), Number(row.base));
  }
  const shownAt = new Map(dialogue.map((item) => [item.at, item]));
  const keptOn = new Map<number, { at: number; text: string; error: boolean }[]>();
  const originSql = originColumn(db, "main");
  for (const row of db
    .prepare(
      `SELECT e.ordinal, e.line_start, e.text, ${originSql} AS origin FROM entries e
        WHERE e.session_key = ? AND e.line_start >= ? AND ${originSql} IN ('result', 'result-error') ORDER BY e.ordinal`,
    )
    .all(found.key, start)) {
    const line = Number(row.line_start);
    const kept = { at: Number(row.ordinal), text: String(row.text), error: row.origin === "result-error" };
    keptOn.set(line, [...(keptOn.get(line) ?? []), kept]);
  }
  const results = new Map<number, SessionItem[]>();
  const calls = new Map<number, string>();
  const replaced = new Map<number, { text: string; error: boolean }>();
  let lastTs = 0;
  const callAt = new Map<string, number>();
  const callName = new Map<string, string>();
  let previous: { at: number; call: boolean; id: string | undefined } | undefined;
  // The ids of shown calls whose results have not come yet.
  const waiting = new Set<string>();
  const webLookups: readonly string[] = source.keptResults.webLookups;
  const reducedLines = new Set<number>();
  const read = readSessionRecords(
    source.id,
    found.path,
    found.rel,
    found,
    start,
    found.parsed,
    now,
    (offset, verdict, reduced) => {
      if (verdict.status !== "ok") return;
      if (reduced) reducedLines.add(offset);
      if (verdict.tsMs !== null) lastTs = verdict.tsMs;
      const holdsResult = verdict.items.some((item) => item.kind === "result");
      let ordinal = offset > lastLine ? Number.POSITIVE_INFINITY : (bases.get(offset) ?? -1);
      for (const item of verdict.items) {
        // Its text tells a kept result from another success on its line when its call is outside this read.
        const kept = item.kind === "result" ? keptOn.get(offset)?.[0] : undefined;
        const call = item.id === undefined ? undefined : callName.get(item.id);
        if (
          kept !== undefined &&
          kept.error === (item.error === true) &&
          kept.text === keptTextOf(source, item) &&
          (item.error === true || call === undefined || webLookups.includes(call))
        ) {
          keptOn.get(offset)?.shift();
          if (item.id !== undefined) waiting.delete(item.id);
          if (shownAt.has(kept.at))
            replaced.set(kept.at, { text: redactTokens(item.text), error: item.error === true });
          if (ordinal >= 0 && ordinal !== Number.POSITIVE_INFINITY) ordinal = kept.at + 1;
          continue;
        }
        if (item.kind === "result") {
          const owner =
            item.id !== undefined && callAt.has(item.id)
              ? callAt.get(item.id)
              : previous?.call === true && (item.id === undefined || previous.id === undefined)
                ? previous.at
                : undefined;
          if (owner === undefined || !shownAt.has(owner)) continue;
          if (item.id !== undefined) waiting.delete(item.id);
          if (item.text.trim() === "") continue;
          const shownResult = shown(null, "result", lastTs, redactTokens(item.text), Number.POSITIVE_INFINITY);
          const list = results.get(owner) ?? [];
          list.push(item.error ? { ...shownResult, error: true } : shownResult);
          results.set(owner, list);
          continue;
        }
        // A human user message ends a turn: no result of an earlier call comes after it; an arrived delivery may sit
        // between a tool call and its result.
        if (item.kind === "user" && item.arrived !== true && !holdsResult) waiting.clear();
        if (ordinal > to && waiting.size === 0) return true;
        const entry = shownAt.get(ordinal);
        if (item.kind === "tool") {
          if (item.id !== undefined) callAt.set(item.id, ordinal);
          if (item.id !== undefined && item.name !== undefined) callName.set(item.id, item.name);
          if (entry !== undefined) {
            if (!reduced) calls.set(ordinal, shownCall(redactTokens(item.text)));
            if (item.id !== undefined) waiting.add(item.id);
          }
        }
        previous = { at: ordinal, call: item.kind === "tool", id: item.id };
        if (ordinal >= 0) ordinal++;
      }
      return undefined;
    },
  );
  if (read !== "read") return read;
  const reducedAt = new Set<number>();
  if (reducedLines.size > 0) {
    for (const row of db
      .prepare(
        "SELECT ordinal, line_start FROM entries WHERE session_key = ? AND ordinal BETWEEN ? AND ? AND role = 'tool'",
      )
      .all(found.key, from, to)) {
      if (reducedLines.has(Number(row.line_start))) reducedAt.add(Number(row.ordinal));
    }
  }
  return dialogue.flatMap((item) => {
    const call = item.at === null ? undefined : calls.get(item.at);
    const result = item.at === null ? undefined : replaced.get(item.at);
    const entry =
      call !== undefined
        ? shown(item.at, "tool", item.timeMs, call, Number.POSITIVE_INFINITY)
        : result !== undefined
          ? {
              ...shown(item.at, "result", item.timeMs, result.text, Number.POSITIVE_INFINITY),
              ...(result.error ? { error: true as const } : {}),
            }
          : item;
    const marked = item.at !== null && reducedAt.has(item.at) ? { ...entry, reduced: true as const } : entry;
    return [marked, ...(item.at === null ? [] : (results.get(item.at) ?? []))];
  });
}

/**
 * A tool call never gets less than TOOL_CALL_BYTES, so its retained text is never clipped and the sourced text never
 * shows less of it.
 */
function shareOf(role: SessionItem["role"], maxBytes: number): number {
  if (role === "user" || role === "assistant") return Math.floor(maxBytes / MESSAGE_SHARE);
  if (role === "tool") return Math.max(TOOL_CALL_BYTES, Math.floor(maxBytes / MESSAGE_SHARE));
  return Math.floor(maxBytes / RESULT_SHARE);
}

function shown(at: number | null, role: SessionItem["role"], timeMs: number, text: string, max: number): SessionItem {
  const clipped = clipBytes(text, max);
  return clipped.length < text.length
    ? { at, role, timeMs, text: clipped, cut: true, bytes: Buffer.byteLength(text) }
    : { at, role, timeMs, text, cut: false };
}

function previewOf(at: number, role: SessionItem["role"], timeMs: number, text: string, shown: string): SessionItem {
  const line = shown.replace(/\s+/gu, " ").trim();
  const bytes = Buffer.byteLength(text);
  if (Buffer.byteLength(line) <= OUTLINE_BYTES) return { at, role, timeMs, text: line, cut: false, bytes };
  return { at, role, timeMs, text: `${clipBytes(line, OUTLINE_BYTES - 3).trimEnd()}…`, cut: true, bytes };
}

/**
 * The located entry and each result after it are clipped at maxBytes each, so a tool output a caller points at by its
 * call's at comes whole when maxBytes is at least its bytes, even beside other outputs of that call.
 */
function clipSourced(items: readonly SessionItem[], maxBytes: number, located: number | null): SessionItem[] {
  let owner: number | null = null;
  return items.map((item) => {
    if (item.at !== null) {
      owner = item.at;
      if ((item.role !== "tool" && item.role !== "result") || item.cut !== false) return item;
      const max = item.at === located ? maxBytes : shareOf("tool", maxBytes);
      return {
        ...shown(item.at, item.role, item.timeMs, item.text, max),
        ...(item.error ? { error: true as const } : {}),
        ...(item.reduced ? { reduced: true as const } : {}),
      };
    }
    const max = located !== null && owner === located ? maxBytes : shareOf("result", maxBytes);
    return { ...shown(null, "result", item.timeMs, item.text, max), ...(item.error ? { error: true as const } : {}) };
  });
}

function itemBytes(item: SessionItem): number {
  return Buffer.byteLength(JSON.stringify(item)) + 1;
}

/**
 * An entry and the tool results after it are one unit, kept or left out whole. If the centre's entry alone is too
 * large, its text is cut so the reader can move on, unless it is the located entry, already clipped at the budget;
 * the centre's results stay with it even past room, since the budget is no ceiling.
 */
function budget(
  found: FoundSession,
  from: number,
  to: number,
  items: SessionItem[],
  room: number,
  centre: number,
  following: number | null,
  located: number | null,
): SessionReadResult {
  const units: SessionItem[][] = [];
  for (const item of items) {
    const unit = units.at(-1);
    if (item.at === null && unit !== undefined) unit.push(item);
    else units.push([item]);
  }
  const index = units.findIndex(([entry]) => (entry?.at ?? -1) >= centre);
  const middle = index === -1 ? units.length - 1 : index;
  const [entry, ...results] = units[middle] ?? [];
  if (entry !== undefined && entry.at !== located && itemBytes(entry) > room) {
    const overhead = itemBytes(entry) - Buffer.byteLength(JSON.stringify(entry.text));
    const text = clipBytes(entry.text, Math.max(0, Math.floor((room - overhead) / 2)));
    const bytes = entry.bytes ?? Buffer.byteLength(entry.text);
    units[middle] = [{ ...entry, text, cut: true, bytes }, ...results];
  }
  const sums = [0];
  for (const unit of units) sums.push((sums.at(-1) ?? 0) + unit.reduce((sum, item) => sum + itemBytes(item), 0));
  const { first, last } =
    units.length === 0
      ? { first: 0, last: -1 }
      : growWindow(middle, 0, units.length - 1, (a, b) => (sums[b + 1] ?? 0) - (sums[a] ?? 0), room);
  const kept = units.slice(first, last + 1).flat();
  const leftOut = { before: first > 0, after: last < units.length - 1 };
  const next = leftOut.after ? (units[last + 1]?.[0]?.at ?? following) : following;
  return {
    session: found.id,
    harness: found.harness,
    cwd: found.cwd,
    title: shownTitle(found.title),
    subagent: found.subagent,
    entries: found.entries,
    from: leftOut.before ? (kept[0]?.at ?? from) : from,
    to: leftOut.after && next !== null ? Math.min(to, next - 1) : to,
    items: kept,
    truncated: leftOut.before || leftOut.after,
    leftOut,
    next,
    ...(found.sourceGone ? { sourceGone: true } : {}),
  };
}
