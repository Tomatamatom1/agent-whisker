// store.readSession and store.forgetSession: a read of one retained session (a window around an entry, from an
// entry on, its tail, or whole) within a byte budget, with whole texts, tool calls and tool results read back from
// the exact source version retained, after refreshing a changed source through sessions-sync.ts; and the forget of
// a session with the subagent sessions linked to it, or its undo.
// A read updates only its own session and a usable index, never a row a newer agent-whisker wrote, which it answers
// from the retained copy as it is; a forget overwrites the pages it deletes and erases the session's index rows.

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
 * Default readSession context before and after at. Neither count has a maximum: the byte budget bounds the answer.
 * Beside from there is no default after: the read goes on until the budget is full, so a caller following next is
 * not made to read in stages smaller than its budget.
 */
const DEFAULT_BEFORE = 2;
const DEFAULT_AFTER = 8;

/**
 * readSession byte budget for the serialized answer: default 24 KB, no maximum, so a caller that needs more can ask
 * for it. The minimum leaves room for at least one entry beside READ_ENVELOPE_BYTES; a smaller budget is raised to it.
 * The default is also what the CLI's read names when it stops; the MCP server's session_read passes its own, smaller
 * default (SESSION_READ_TOOL_BYTES in packages/mcp).
 */
export const SESSION_READ_DEFAULT_BYTES = 24 * 1024;
const READ_MIN_BYTES = 4 * 1024;

/**
 * Per-entry clipping as a fraction of the budget, so one large paste cannot fill a page: a third for each user or
 * assistant entry and a twelfth for each tool result, which is 8 KB and 2 KB at the default budget. A larger budget
 * lifts both, up to the retained text for dialogue. A tool call's retained text is at most TOOL_CALL_BYTES; read whole
 * from the source (with results), it gets a third too, never less than TOOL_CALL_BYTES. The entry an explicit at
 * names and its tool results have no share: the caller pointed at them (located in storeReadSession).
 */
const MESSAGE_SHARE = 3;
const RESULT_SHARE = 12;

/** Reserve space in the response for metadata and truncation information. */
const READ_ENVELOPE_BYTES = 2 * 1024;

/**
 * The UTF-8 bytes of an outline read's preview of an entry at most, its ellipsis included: a line long enough to tell
 * one request from another, short enough that an 8,192-byte answer lists thirty entries.
 */
const OUTLINE_BYTES = 120;

// ---------------------------------------------------------------------------
// store.readSession
// ---------------------------------------------------------------------------

/**
 * The text an outline previews of an entry of harness, stored role and shown origin: what a search hit's excerpt shows
 * of it without queries (entryExcerpt), so a task notification shows what it reports and an agent message its report,
 * and a request is shown without its leading system reminders and pasted_content tags. Pure.
 */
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
 * Read a retained session window, its last entries (tail), or with whole the whole session, attempting to refresh a
 * changed source first.
 * Take user and assistant entries cut when they were kept whole (wholeTexts), and include tool results, each after its
 * own call, and tool calls whole (itemsWithResults), only from the exact retained source version of a session at its
 * source's current revision, clipped for the read (clipSourced); say why not with results (RESULTS_UNAVAILABLE).
 * Keep a window's response within the maxBytes budget (24 KB by default), spent from at outward and reading only the
 * entries that can reach it (budget); whole reads every entry that passes role, without a budget unless maxBytes was
 * given. Report ignored arguments, a raised budget and an at or
 * from moved to the last entry (ignored, raisedMaxBytes, movedTo). Hold the handle's maintenance shared lock; update
 * only this session and a usable index if its source changed, never one a newer agent-whisker wrote (standingOf), which
 * is read from the retained copy as it is. A refresh whose write to truth/sessions.db waited out the busy timeout
 * because another process held the write lock (a sync collecting a long session) is given up: the read answers from
 * the retained copy and says so (notRefreshed), and a later read collects the source. Do not create databases or
 * write the journal; a refresh upgrades a version-1 truth/sessions.db (openKeptSessionsDb). Throw NoSuchSession,
 * InvalidArgument, Busy (the session index's write, or a read waiting for a lock), Corrupt, StorageFailed, or
 * StoreTooNew (truth/sessions.db newer than this code).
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
    // The refresh could not write: another process held truth/sessions.db's write lock (lockedByWriter).
    let notRefreshed = false;
    if (source !== undefined && (stats === null ? !initial.sourceGone : refreshNeeded(initial, stats))) {
      db.close();
      let outcome: ReturnType<typeof collectFile> | null = null;
      try {
        db = openKeptSessionsDb(path, { check: false });
        if (stats === null) {
          markGone(db, initial.id, initial.path, ctx.now());
        } else {
          // The handle's session observer sees this collection as it sees a sync's.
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
      // A retained session has at least one entry; one without any has nothing to read, at its end or elsewhere.
      if (found.entries === 0) throw invalidArgument("the session has no entries; there is nothing to read in it");
      // An entry passes when it is shown and the role filter keeps it (rolePredicate: any entry without a filter; with
      // role user, only what a person typed). The harness comes from the joined session row, not from a value written
      // into the SQL.
      const originSql = shownOriginSql(db, "main");
      const chosen = rolePredicate(q.role, originSql);
      const passes = `${SHOWN_ENTRY} AND ${chosen}`;
      /** The farthest passing entry within count of them before (<) or after (>) start, or null if there is none. */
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
      // An at or from past the last entry names no entry; the caller wants the end, so the last passing entry is
      // read, and movedTo says so.
      const movedTo = q.at < found.entries ? undefined : (reach("<", found.entries, 1) ?? found.entries - 1);
      const at = movedTo ?? q.at;
      let from = Math.max(0, at - q.before);
      let to = Math.min(found.entries - 1, at + q.after);
      if (q.tail !== null) {
        // The last tail passing entries. Unlike before and after without a role, hidden entries never count: a Claude
        // Code session commonly ends in local commands (an exit), and tail: 1 must still show its last real entry.
        from = reach("<", found.entries, q.tail) ?? 0;
        to = reach("<", found.entries, 1) ?? found.entries - 1;
      } else if (q.role !== undefined) {
        // With a role, before and after count passing entries around an explicit at, which is shown whatever its
        // role; any other read starts at the first passing entry at or after its place.
        const start = q.located ? at : reach(">", at - 1, 1);
        from = start === null ? at : (reach("<", start, q.before) ?? start);
        to = start === null ? found.entries - 1 : (reach(">", start, q.after) ?? start);
      }
      // The budget goes first to the centre: an explicit at, which is shown whatever its role (if shown at all), the
      // first entry of any other read, or the last of a tail, so that a tail the budget cannot hold keeps the end.
      const centre = q.tail !== null ? to : q.located ? at : from;
      // The entry an explicit at names is located: it and its tool results are clipped only at maxBytes, not to a
      // share, since the caller pointed at them; its neighbours keep their shares.
      const located = q.located ? at : null;
      const side = (later: boolean) =>
        db
          .prepare(
            `SELECT e.ordinal, e.role, ${originSql} AS origin, e.ts_ms, e.text, e.cut, e.line_start ${READ_FROM}
              WHERE e.session_key = ? AND e.ordinal BETWEEN ? AND ? AND ${SHOWN_ENTRY} AND (e.ordinal = ? OR ${chosen})
              ORDER BY e.ordinal ${later ? "ASC" : "DESC"}`,
          )
          .iterate(found.key, later ? centre : from, later ? to : centre - 1, q.located ? at : -1);
      // Windows have no maximum, so each side stops loading, nearest first, once its entries (the centre aside)
      // exceed the room on their own: budget() keeps fewer on that side, and tool results, and a tool call's whole
      // text from the source, only add bytes. The answer is the same as loading the whole window, but the work is
      // bounded by the budget, not the window.
      const room = q.maxBytes - READ_ENVELOPE_BYTES;
      /**
       * The item of an entry row showing text: the row's own, or its whole text from the source (sourced), which
       * says nothing of the retention cut. A kept result keeps its stored role's share: it is one entry, and holds at
       * most its excerpt. An outline item is the text's preview, its bytes the size of that text: the source's whole
       * text when sourced; otherwise, for an entry cut when it was kept, cut "retained" and the retained size. A tool
       * call shows its arguments as their own characters (shownCall).
       */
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
      /**
       * The rows of the user and assistant entries loaded that were cut when they were kept, whose whole text the
       * source may still hold: an outline too takes it from there, for the whole size its bytes gives.
       */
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
      // What keeps the read from the source, if anything: then entries cut when kept show the retained text, and a
      // read with results has none.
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
      // The first passing entry after the window: an answer that ends before the session does says where to read on.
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
      // An explicit at on a hidden entry is answered with its neighbours, and says so.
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

/**
 * Whether error says a write to truth/sessions.db waited out the busy timeout for another process's write lock: SQLite's
 * SQLITE_BUSY from a write transaction (inKeptWriteTx leaves it raw) or the Busy openKeptSessionsDb maps it to. Pure.
 */
function lockedByWriter(error: unknown): boolean {
  return sqliteErrcode(error) === SQLITE_BUSY || (error instanceof StoreError && error.code === "Busy");
}

/**
 * Validated read arguments with defaults applied, for the locator used; forward is true for a read that starts at
 * at (from, or entry 0 for whole) and goes on, ignored lists what readSession reports as ignored, and raised says
 * maxBytes was raised. located is true when an explicit at is the locator used: that entry is not clipped to a share.
 * whole without an explicit maxBytes reads forward from entry 0 with no limit on entries and an infinite maxBytes, so
 * neither the budget nor its per-entry shares clip; beside one, it reads forward from from (or entry 0) within it, as
 * from without after does. A forward read has no before: nothing before its first entry is asked for. outline shows
 * previews in place of texts and takes no tool output, so results beside it is ignored. tail, when
 * given, replaces the window that at, before and after describe; forward is then true too, since no centre entry is
 * shown whatever its role.
 */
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

/**
 * Validate readSession arguments, each on its own, then choose the locator used: the first given of whole, from, at
 * and tail (firstLocator); the other locators (but from beside whole with an explicit maxBytes, where it says where to
 * read on), before beside anything but at and after beside tail or whole go to ignored, and a maxBytes below
 * READ_MIN_BYTES is raised. Pure; throw InvalidArgument for invalid input.
 */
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
    // A forward read starts exactly at its first entry: before never counts there.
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

/**
 * What a forget did: the stable id of the session forgotten and, of a main session, those of the subagent sessions
 * forgotten with it (linkedChildren), in id order; or, on undo, the id taken back and whether its source still exists.
 */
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
 * Forget a session, with the subagent sessions the store links to it, or undo a forget.
 * A forget deletes their retained rows, links and checkpoints and records each in forgotten, with
 * secure_delete on so the deleted pages are overwritten, then erases their rows from the session index
 * (eraseFromSessionIndex) and empties both write-ahead logs. An undo takes the session named, by id or by the native
 * id of one source's main session, out of forgotten, and with a main session every other forgotten row of its source
 * and native id: the same session collected under another path (forgottenElsewhere), and the Claude Code subagent
 * sessions that share its id. An absent source cannot be collected again. Hold the maintenance shared lock; write no
 * journal. Throw InvalidArgument, NoSuchSession, Busy, or Corrupt.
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

/**
 * The retained subagent sessions whose link names main's native id as their parent, of main's source, in id order, as
 * parentOf resolves a parent: none when another main session of that source shares the native id, since the link
 * cannot tell which one started them, or when the store has no session_links. In the caller's transaction.
 */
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

/**
 * Whether a read collects the session's present source first, as wasScanned decides for sync: after it disappeared
 * and returned, or at an older revision or a changed source, unless this version was rejected as shorter. The caller
 * never asks for a session a newer agent-whisker wrote.
 */
function refreshNeeded(found: FoundSession, stats: { size: number; mtimeUs: number }): boolean {
  const rejected = found.rejectedSize === stats.size && found.rejectedMtimeUs === stats.mtimeUs;
  return (
    found.sourceGone ||
    (!rejected && (found.standing === "older" || found.size !== stats.size || found.mtimeUs !== stats.mtimeUs))
  );
}

/**
 * Why a read takes nothing from a session's source: the source is gone; a newer agent-whisker collected the session; an
 * older one did and the source could not be collected again (its parse was rejected as shorter); the source is not the
 * version kept; or it is a record file its program holds, so a later read may take it (readSessionRecords).
 */
type Unreadable = "gone" | "newer" | "older" | "changed" | "busy";

/** The resultsUnavailable sentence of each reason a read with results has none. */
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
 * The whole source text of the user and assistant entries of rows, cut when they were kept, by ordinal, read from the
 * retained source version of found, a session at its source's current revision (readSessionRecords). An entry is the
 * item of its source record at its place among the record's items that are no tool result (only a result may become no
 * entry), when the text that item is kept as (keptTextOf) is the entry's retained text; an entry for which that fails
 * is left out, and its retained text is all a read shows.
 * The text is redacted as retention redacts it (redactTokens), so a read never shows a token the kept copy does
 * not hold; no tool text is taken here. A record its program reduced is read as any other: a reduction leaves a message
 * whole (sameRecord), and the text check keeps any other text out, so no text shorter than the retained one is shown.
 * "changed" or "busy" when that version cannot be read. One read of the source per record; read-only, in the caller's
 * snapshot.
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
 * The dialogue items of the window [from, to] with each tool result placed directly after its own call and each shown
 * tool call's text taken whole from its source line, read from the retained source version of found, a session at its
 * source's current revision (readSessionRecords; "changed" or "busy" when that version cannot be read). A result is
 * matched to its call by id, or where an id is missing to the call right before it (the order rule); one whose call
 * cannot be told or is not in dialogue is left out, so no result is shown under dialogue; one without text is not
 * shown. A result kept as an entry (origin result or result-error) is that entry: its whole text replaces the kept
 * excerpt where the entry is shown, and it is never shown under its call, so following next shows it once. The
 * source's result is the next entry kept on its line when it is kept as that entry's text (keptTextOf), with the same
 * failure mark, and, not failed, its call, when seen in this read, is a web lookup.
 * The read starts at the line holding from and looks past to only for the results of shown calls, up to
 * the next user message ("Tool results and their calls"). Calls and results taken from the source come whole, their
 * token shapes redacted as retention redacts them (redactTokens), so a read never shows a token the kept copy does
 * not hold; clipSourced clips them for the read. A record its program reduced in place gives no call text, since the
 * retained text is as rich or richer, and the window's tool entries (calls and kept results) at such a record carry
 * reduced (SessionItem): the source no longer holds their arguments and output.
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
  /** The kept results from the window's first line on, by line, in order: their ordinal, text and failure mark. */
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
  /** Results by the ordinal of their call, the whole text of each shown call, and of each kept result, from the source. */
  const results = new Map<number, SessionItem[]>();
  const calls = new Map<number, string>();
  const replaced = new Map<number, { text: string; error: boolean }>();
  let lastTs = 0;
  /** The ordinal and tool of each call seen by its id, the last entry seen, and the ids of shown calls still waiting. */
  const callAt = new Map<string, number>();
  const callName = new Map<string, string>();
  let previous: { at: number; call: boolean; id: string | undefined } | undefined;
  const waiting = new Set<string>();
  const webLookups: readonly string[] = source.keptResults.webLookups;
  /** The positions of the records read that their program reduced in place. */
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
        // A result kept as an entry is that entry, never shown under its call (keptOn names them in order). Its text
        // tells it from another success on its line when its call is outside this read.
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
          // By id when a call seen has it; by order, to the call right before it, when the result or that call has
          // none. A result after another kind of entry has no call that can be told.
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
 * The bytes of text an entry or result of role may show beside the one located: its share of the maxBytes budget. A
 * tool call gets the dialogue share but never less than its retained TOOL_CALL_BYTES, so its retained text is never
 * clipped and the whole text a read with results takes from the source never shows less of it.
 */
function shareOf(role: SessionItem["role"], maxBytes: number): number {
  if (role === "user" || role === "assistant") return Math.floor(maxBytes / MESSAGE_SHARE);
  if (role === "tool") return Math.max(TOOL_CALL_BYTES, Math.floor(maxBytes / MESSAGE_SHARE));
  return Math.floor(maxBytes / RESULT_SHARE);
}

/**
 * The item of text clipped to max UTF-8 bytes (infinite: whole). A shortened item has cut true and bytes, the size of
 * the text given, which is all this store can show of it; a whole one has cut false and no bytes.
 */
function shown(at: number | null, role: SessionItem["role"], timeMs: number, text: string, max: number): SessionItem {
  const clipped = clipBytes(text, max);
  return clipped.length < text.length
    ? { at, role, timeMs, text: clipped, cut: true, bytes: Buffer.byteLength(text) }
    : { at, role, timeMs, text, cut: false };
}

/**
 * The outline item of an entry: shown, its text as a preview shows it (entryPreview), on one line (whitespace runs as
 * one space), clipped to OUTLINE_BYTES with an ellipsis and cut true when longer, and bytes, the UTF-8 size of the
 * whole text, on every item. Pure.
 */
function previewOf(at: number, role: SessionItem["role"], timeMs: number, text: string, shown: string): SessionItem {
  const line = shown.replace(/\s+/gu, " ").trim();
  const bytes = Buffer.byteLength(text);
  if (Buffer.byteLength(line) <= OUTLINE_BYTES) return { at, role, timeMs, text: line, cut: false, bytes };
  return { at, role, timeMs, text: `${clipBytes(line, OUTLINE_BYTES - 3).trimEnd()}…`, cut: true, bytes };
}

/**
 * Clip the whole tool calls and results itemsWithResults took from the source for a read with budget maxBytes: each to
 * its share, except the located entry and each result after it, each clipped at maxBytes, so a tool output a caller
 * points at by its call's at comes whole when maxBytes is at least its bytes, also beside other outputs of that call.
 * A kept result's entry (role result with its at) is clipped as a tool call is. An item from the retained copy (not
 * cut false) is already clipped and stays as it is. Pure.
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

/** Bytes one item adds to an answer: its JSON and a separator. */
function itemBytes(item: SessionItem): number {
  return Buffer.byteLength(JSON.stringify(item)) + 1;
}

/**
 * Keep the entries of the window [from, to] that fit in room, the budget minus the 2 KB envelope. items are in file
 * order; each entry and the tool results after it form one unit, kept or left out whole. The unit of centre (the
 * first entry at or after it) comes first, then neighbouring units nearest first (growWindow).
 * If the centre's entry alone is too large, its text is cut so the reader can move
 * on, unless it is the located entry, already clipped at the budget (its neighbours then fit in what is left, or are
 * left out); the centre's results stay with it even past room, since the budget is no ceiling. leftOut says on which
 * sides units were left out: before, from becomes the first entry kept; after, next is the first entry left out.
 * Otherwise next is following, the first shown entry after the window, or null at the end of the session.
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
