// store.syncSessions: collects every source's session files into the retained copy, truth/sessions.db (a grown file
// resumed from its checkpoint, what is retained kept where a program reduced its records, missing parent links
// backfilled), and catches the derived session index up with it; and what sessions-read.ts runs of it: for a read's
// refresh, the collection of one file, marking it gone and the index update of its session; for a forget, the erase.
// Missing sources and shorter reparses never lose retained dialogue, and rows a newer agent-whisker wrote are left
// as they are. A session written again gets a new session key and one contiguous range of entries, so that an older
// process catches its index up or rebuilds it; the derived index stores only tokens and ranges.

import { isAbsolute } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { CallContext } from "./context.ts";
import { openKeptSessionsDb, peekSessionsDb, statementCache } from "./db.ts";
import { asArgumentCheck, invalidArgument } from "./errors.ts";
import type { Host } from "./host.ts";
import { KEPT_SESSION_PREFIXES_DDL, KEPT_SESSIONS_RECENT_INDEX } from "./schema.ts";
import {
  type EntryOrigin,
  HARNESSES,
  type Harness,
  isDirectory,
  listSessionFiles,
  type ParsedEntry,
  type ParsedFile,
  type ParsedTail,
  parseSessionFile,
  type ResumePoint,
  recheckSessionFile,
  resumeSessionFile,
  SESSION_SOURCES,
  type SessionFile,
  type SessionRoots,
  type SessionSource,
  type SourceTitles,
  sessionIdOf,
  sessionSource,
  sourceIdentity,
  sourceLinks,
  sourcePresent,
  titleOf,
} from "./session-files.ts";
import type { RecordFacts, SessionLinks } from "./session-reader.ts";
import {
  hasLinks,
  inKeptWriteTx,
  inReadTx,
  inWriteTx,
  offSources,
  revisionOf,
  type SyncSessionsResult,
  sameTokenizerRev,
  sessionsError,
  sourceOf,
  sourcePrefix,
  standingOf,
  usableSyncedMs,
} from "./sessions.ts";
import { TOKENIZER_REV, tokenizeForIndex } from "./tokenize.ts";
import { checkQueryObject } from "./validation.ts";

// ---------------------------------------------------------------------------
// store.syncSessions
// ---------------------------------------------------------------------------

/**
 * Collect every session source's files from its absolute root, in table order, backfill missing parent links by each
 * row's rule, and catch up the derived index. Rows a newer agent-whisker wrote (standingOf) are left alone. Return
 * collection counts and missing roots. Hold the handle's maintenance shared lock; do not write sources or the journal.
 * Opening truth/sessions.db read-write upgrades a version-1 file (openKeptSessionsDb). Throw InvalidArgument, Busy,
 * Corrupt, StoreTooNew (truth/sessions.db newer than this code, also when met in a write transaction), or the
 * original filesystem error.
 */
export function storeSyncSessions(ctx: CallContext, roots: SessionRoots): SyncSessionsResult {
  const checked = asArgumentCheck(() => checkRoots(roots));
  const off = offSources(ctx);
  const db = openKeptSessionsDb(ctx.paths.keptSessions, { check: ctx.check });
  try {
    inKeptWriteTx(db, () => {
      installLinks(db);
      installPrefixes(db);
      db.exec(KEPT_SESSIONS_RECENT_INDEX);
    });
    const result: SyncSessionsResult = { files: 0, parsed: 0, removed: 0, unchanged: 0, missing: [] };
    const seen = new Set<string>();
    const lookups = statementCache(db);
    const setHarness = db.prepare(
      `INSERT INTO harnesses(harness, root, present, synced_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT(harness) DO UPDATE SET root = excluded.root, present = excluded.present, synced_ms = excluded.synced_ms`,
    );
    for (const harness of HARNESSES) {
      // A source that is off: its directory is not read and its harnesses row keeps the last sync's.
      if (off.includes(harness)) continue;
      const root = checked[harness];
      const present = isDirectory(root);
      if (!present) result.missing.push(harness);
      for (const file of present ? listSessionFiles(harness, root) : []) {
        result.files++;
        const outcome = collectFile(db, lookups, harness, file, ctx.now(), ctx.observers?.host);
        if (outcome.status === "missing") continue;
        seen.add(file.path);
        if (outcome.status === "parsed") result.parsed++;
        else result.unchanged++;
      }
      inKeptWriteTx(db, () => setHarness.run(harness, root, present ? 1 : 0, ctx.now()));
    }
    for (const row of db.prepare("SELECT id, path, harness, parser_rev FROM files WHERE gone_ms IS NULL").all()) {
      const path = String(row.path);
      if (seen.has(path) || off.includes(row.harness as Harness) || standingOf(row.harness, row.parser_rev) === "newer")
        continue;
      if (markGone(db, String(row.id), path, ctx.now())) result.removed++;
    }
    backfillLinks(db, off);
    inKeptWriteTx(db, () => {
      db.exec(
        "DELETE FROM session_prefixes WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.id = session_prefixes.id AND sessions.session_key = session_prefixes.session_key)",
      );
      setMeta(db).run("synced_ms", String(ctx.now()));
    });
    syncSessionIndex(ctx.sessions(), db, ctx.now());
    return off.length === 0 ? result : { ...result, off: [...off] };
  } catch (error) {
    throw sessionsError(error, ctx);
  } finally {
    db.close();
  }
}

/**
 * Install or extend session_links under the caller's write transaction.
 * checked_* identifies the last inspected source with no parent ID. Add only
 * nullable columns so older writers naming the first three columns still work.
 */
function installLinks(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS session_links(
    id TEXT PRIMARY KEY, parent_native_id TEXT, agent_id TEXT
  ) STRICT`);
  const columns = new Set(
    db
      .prepare("SELECT name FROM pragma_table_info('session_links')")
      .all()
      .map((row) => String(row.name)),
  );
  for (const [name, type] of LINK_CHECK_COLUMNS) {
    if (!columns.has(name)) db.exec(`ALTER TABLE session_links ADD COLUMN ${name} ${type}`);
  }
}

const LINK_CHECK_COLUMNS = [
  ["checked_path", "TEXT"],
  ["checked_stamp", "TEXT"],
] as const;

/**
 * Links do not cascade so older writers can replace dialogue without deleting
 * them. Write in the caller's transaction. Older databases without the table
 * remain readable.
 */
function saveLinks(db: DatabaseSync, id: string, links: SessionLinks): void {
  if (!hasLinks(db) || (links.parentNativeId === undefined && links.agentId === undefined)) return;
  db.prepare(`INSERT INTO session_links(id, parent_native_id, agent_id) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET parent_native_id = COALESCE(excluded.parent_native_id, parent_native_id),
    agent_id = COALESCE(excluded.agent_id, agent_id)`).run(id, links.parentNativeId ?? null, links.agentId ?? null);
}

/**
 * Install or extend session_prefixes under the caller's write transaction: the nullable column title, the source's
 * titles in the parsed prefix as JSON (SourceTitles), added as installLinks adds its columns. A checkpoint without it
 * (written by older code, or where only a read refreshed the session) is not resumed.
 */
function installPrefixes(db: DatabaseSync): void {
  db.exec(KEPT_SESSION_PREFIXES_DDL);
  if (!hasPrefixTitles((sql) => db.prepare(sql))) db.exec("ALTER TABLE session_prefixes ADD COLUMN title TEXT");
}

/** Check for session_prefixes. Only sync creates it; without it, reparse fully. */
export function hasPrefixes(prepare: (sql: string) => StatementSync): boolean {
  return prepare("SELECT 1 FROM sqlite_schema WHERE name = 'session_prefixes' AND type = 'table'").get() !== undefined;
}

/** Check for session_prefixes.title, which only sync adds (installPrefixes); false without the table. */
function hasPrefixTitles(prepare: (sql: string) => StatementSync): boolean {
  return prepare("SELECT 1 FROM pragma_table_info('session_prefixes') WHERE name = 'title'").get() !== undefined;
}

/**
 * Which retained subagents sync backfills: those of `path` rows, and of `source` rows while their source is present
 * ("0" when no row backfills). Ids are lowercase letters and digits, so they need no quoting.
 */
const BACKFILLED =
  SESSION_SOURCES.filter((source) => source.backfill !== "none")
    .map(({ id, backfill }) =>
      backfill === "path" ? `s.harness = '${id}'` : `(s.harness = '${id}' AND f.gone_ms IS NULL)`,
    )
    .join(" OR ") || "0";

/**
 * Backfill missing parent links and remove orphaned links. Requires session_links
 * and no active caller transaction. Follow each row's backfill rule: a `path` row
 * reads files.rel; a `source` row checks the actual source (sourceLinks), since a shortened source
 * may not have replaced dialogue. A row a newer agent-whisker wrote (standingOf) is
 * left alone. Read files outside the write transaction, then recheck both source
 * and retained row before saving. Skip the write transaction if nothing changed.
 */
function backfillLinks(db: DatabaseSync, off: readonly Harness[]): void {
  const rows = db
    .prepare(`SELECT s.id, s.harness, s.session_key, f.rel, f.path, f.parser_rev, l.checked_path, l.checked_stamp
    FROM sessions s JOIN files f USING(id) LEFT JOIN session_links l USING(id)
    WHERE s.subagent = 1 AND l.parent_native_id IS NULL
    AND (${BACKFILLED})`)
    .all();
  const found: { id: string; key: number; path: string; links: SessionLinks; stamp: string | null }[] = [];
  for (const row of rows) {
    const id = String(row.id);
    const key = Number(row.session_key);
    const path = String(row.path);
    const source = sourceOf(row.harness);
    if (source === undefined || off.includes(source.id) || standingOf(row.harness, row.parser_rev) === "newer")
      continue;
    if (source.backfill === "path") {
      const links = source.reader.links(String(row.rel));
      if (links.parentNativeId !== undefined || links.agentId !== undefined)
        found.push({ id, key, path, links, stamp: null });
      continue;
    }
    const stamp = sourceIdentity(path);
    if (stamp === null || (row.checked_path === path && row.checked_stamp === stamp)) continue;
    const links = sourceLinks(source.id, path, String(row.rel), stamp);
    if (links !== null) found.push({ id, key, path, links, stamp });
  }
  const orphan = db.prepare("SELECT 1 FROM session_links WHERE id NOT IN (SELECT id FROM sessions) LIMIT 1");
  if (found.length === 0 && orphan.get() === undefined) return;
  inKeptWriteTx(db, () => {
    const current = db.prepare(`SELECT f.gone_ms FROM sessions s JOIN files f USING(id)
      WHERE s.id = ? AND s.session_key = ? AND f.path = ?`);
    const save = db.prepare(`INSERT INTO session_links(id, parent_native_id, agent_id, checked_path, checked_stamp)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET parent_native_id = COALESCE(excluded.parent_native_id, parent_native_id),
      agent_id = COALESCE(excluded.agent_id, agent_id), checked_path = excluded.checked_path,
      checked_stamp = excluded.checked_stamp WHERE parent_native_id IS NULL`);
    for (const { id, key, path, links, stamp } of found) {
      const row = current.get(id, key, path);
      if (row === undefined || (stamp !== null && (row.gone_ms !== null || sourceIdentity(path) !== stamp))) continue;
      const checked = links.parentNativeId === undefined ? stamp : null;
      save.run(id, links.parentNativeId ?? null, links.agentId ?? null, checked === null ? null : path, checked);
    }
    db.exec("DELETE FROM session_links WHERE id NOT IN (SELECT id FROM sessions)");
  });
}

/**
 * Require exactly one root per row, each an absolute path, and return a copy. Translate
 * invalid input to InvalidArgument; the first offending id in table order is named.
 */
function checkRoots(roots: unknown): SessionRoots {
  const fields = checkQueryObject(roots, new Set(HARNESSES), "syncSessions");
  const out: Partial<Record<Harness, string>> = {};
  for (const harness of HARNESSES) {
    const value = fields[harness];
    if (typeof value !== "string" || !isAbsolute(value)) {
      throw invalidArgument(`syncSessions: the ${harness} directory must be an absolute path`);
    }
    out[harness] = value;
  }
  return out as SessionRoots;
}

/**
 * Mark the retained file id at path gone at now, unless its source is present or its row was written by a newer
 * agent-whisker (standingOf), both checked again under the write lock: a source may be restored, and a newer process may
 * collect the row, after the caller read it. Return whether the row was marked. Throws as inKeptWriteTx does.
 */
export function markGone(db: DatabaseSync, id: string, path: string, now: number): boolean {
  if (sourcePresent(path)) return false;
  return inKeptWriteTx(db, () => {
    const row = db
      .prepare("SELECT harness, parser_rev FROM files WHERE id = ? AND path = ? AND gone_ms IS NULL")
      .get(id, path);
    if (row === undefined || standingOf(row.harness, row.parser_rev) === "newer" || sourcePresent(path)) return false;
    return db.prepare("UPDATE files SET gone_ms = ? WHERE id = ? AND path = ?").run(now, id, path).changes !== 0;
  });
}

/** Whether a and b are the same path or a plain/compressed (.zst) sibling pair of the same session file. */
function sameOrZstSibling(a: unknown, b: string): boolean {
  return a === b || a === `${b}.zst` || `${String(a)}.zst` === b;
}

/**
 * Whether the retained row already holds this version of the file: its stamp, at the source's current revision; or a
 * version rejected as shorter, under any revision (the kinds of entry the retained copy knows are counted the same
 * under a later one, so the same bytes would be rejected again), including a compressed `.zst` sibling when the plain
 * source is gone. Neither holds once the source disappeared and returned.
 */
function wasScanned(row: Record<string, unknown> | undefined, file: SessionFile): boolean {
  if (row === undefined) return false;
  if (
    row.path === file.path &&
    row.gone_ms === null &&
    standingOf(row.harness, row.parser_rev) === "current" &&
    row.size === file.size &&
    row.mtime_us === file.mtimeUs
  ) {
    return true;
  }
  return (
    sameOrZstSibling(row.path, file.path) &&
    (row.path === file.path ? row.gone_ms === null : !sourcePresent(String(row.path))) &&
    row.rejected_size === file.size &&
    row.rejected_mtime_us === file.mtimeUs
  );
}

type CollectOutcome = { status: "unchanged" | "missing" } | { status: "parsed"; previousKey: number | undefined };

/**
 * Collect one source file of harness into truth/sessions.db: unchanged when forgotten, written by a newer agent-whisker
 * (left alone, whatever the file holds) or already held (wasScanned); else resumed or parsed in full. A record source's
 * file already held is still asked for its facts, updated in place when only they changed, and for a tail it held back
 * before, which is then resumed (recheckSessionFile). Parse outside the transaction. Compare with the prior row inside
 * the transaction so a concurrent replacement or forget is not overwritten, keep what is retained at the positions of
 * records the program reduced (keepRetained), and never replace a retained copy by a parse with fewer entries
 * (mayReplace). Reuse the sync's statement cache to avoid recompiling lookups for unchanged files. missing: the file is
 * gone or, for a record source, cannot be read this round; the caller marks it gone only when it is not present.
 * Throws StoreTooNew from a write transaction that finds truth/sessions.db newer, Busy, or the original filesystem error.
 */
export function collectFile(
  db: DatabaseSync,
  prepare: (sql: string) => StatementSync,
  harness: Harness,
  file: SessionFile,
  now: number,
  host?: Pick<Host, "storeIO">,
): CollectOutcome {
  const id = sessionIdOf(harness, file.rel);
  const forgotten = prepare("SELECT 1 FROM forgotten WHERE id = ?");
  const prefixes = hasPrefixes(prepare);
  const titled = prefixes && hasPrefixTitles(prepare);
  const current = prepare(
    `SELECT f.*, s.session_key, s.entries, s.native_id, s.cwd, s.first_ms, s.last_ms, s.subagent${
      prefixes
        ? `, p.session_key AS p_key, p.parsed AS p_parsed, p.sha256 AS p_sha256, p.last_ts AS p_last_ts${titled ? ", p.title AS p_title" : ""}`
        : ""
    } FROM files f LEFT JOIN sessions s USING(id)${prefixes ? " LEFT JOIN session_prefixes p USING(id)" : ""} WHERE f.id = ?`,
  );
  const before = current.get(id);
  if (
    forgotten.get(id) !== undefined ||
    (before !== undefined && standingOf(before.harness, before.parser_rev) === "newer")
  )
    return { status: "unchanged" };
  if (wasScanned(before, file)) {
    const again =
      before !== undefined && standingOf(before.harness, before.parser_rev) === "current"
        ? recheckSessionFile(harness, file.path, file.rel, Number(before.parsed), now)
        : null;
    if (again === null || !again.more) {
      if (again !== null && before !== undefined) refreshFacts(db, current, id, before, again.facts);
      return { status: "unchanged" };
    }
  }
  host?.storeIO?.sessions?.beforeFile?.(file.path);
  const grows = sessionSource(harness).reader.kind === "lines";
  const from = before === undefined ? null : resumePointOf(before, file, grows);
  const tail = from === null ? "changed" : resumeSessionFile(harness, file.path, file.rel, from, now);
  if (tail === null) return { status: "missing" };
  if (tail !== "changed" && before !== undefined) {
    const key = Number(before.session_key);
    const previousKey = inKeptWriteTx(db, () => {
      if (forgotten.get(id) !== undefined || JSON.stringify(current.get(id)) !== JSON.stringify(before)) return;
      replaceKeptFile(db, id, file.rel, combineKeptPrefix(db, id, key, before, tail), now);
      return key;
    });
    return { status: "parsed", previousKey };
  }
  const fresh = parseSessionFile(harness, file.path, file.rel, id, now);
  if (fresh === null) return { status: "missing" };
  const previousKey = inKeptWriteTx(db, () => {
    if (forgotten.get(id) !== undefined) return;
    const old = current.get(id);
    if (JSON.stringify(old) !== JSON.stringify(before)) return;
    if (old === undefined && forgottenElsewhere(db, fresh)) return;
    const parsed = old === undefined ? fresh : keepRetained(db, harness, old, fresh);
    if (old !== undefined && !mayReplace(parsed, revisionOf(old.parser_rev), Number(old.entries))) {
      if (old.path === parsed.path) {
        db.prepare("UPDATE files SET gone_ms = NULL, rejected_size = ?, rejected_mtime_us = ? WHERE id = ?").run(
          parsed.size,
          parsed.mtimeUs,
          id,
        );
      } else if (sameOrZstSibling(old.path, parsed.path) && !sourcePresent(String(old.path))) {
        db.prepare("UPDATE files SET rejected_size = ?, rejected_mtime_us = ? WHERE id = ?").run(
          parsed.size,
          parsed.mtimeUs,
          id,
        );
      }
      db.prepare(`INSERT INTO session_meta VALUES ('rejected', '1') ON CONFLICT(key)
                    DO UPDATE SET value = CAST(value AS INTEGER) + 1`).run();
      return;
    }
    replaceKeptFile(db, id, file.rel, parsed, now);
    return typeof old?.session_key === "number" ? old.session_key : undefined;
  });
  return { status: "parsed", previousKey };
}

/**
 * Whether a parsed file sync has not kept before is a session already forgotten under another id, as when its file
 * moved: a forgotten main session of the same source has its native id. A Claude Code subagent session shares its
 * parent's native id, so the subagents of a forgotten main session match too. When it is, record the file's id in
 * forgotten as well, so later syncs pass over the file before parsing it, and undo takes both back. In the caller's
 * write transaction.
 */
function forgottenElsewhere(db: DatabaseSync, parsed: ParsedFile): boolean {
  const session = parsed.session;
  if (session === null || session.nativeId === "") return false;
  const match = db
    .prepare("SELECT 1 FROM forgotten WHERE native_id = ? AND main = 1 AND substr(id, 1, ?) = ? LIMIT 1")
    .get(session.nativeId, sourcePrefix(session.id).length, sourcePrefix(session.id));
  if (match === undefined) return false;
  db.prepare("INSERT INTO forgotten VALUES (?, ?, ?, ?)").run(
    session.id,
    parsed.path,
    session.nativeId,
    session.subagent ? 0 : 1,
  );
  return true;
}

/**
 * Return a resume checkpoint only for a file on the same live source, grown when grows (a line file, which only
 * grows), with matching parser revision, no rejected shortening, and prefix metadata matching the retained session and
 * parsed offset, titles included. Otherwise return null. Pure; resumeSessionFile verifies the digest against the file.
 */
function resumePointOf(row: Record<string, unknown>, file: SessionFile, grows: boolean): ResumePoint | null {
  const titles = titlesOf(row.p_title);
  if (
    titles === null ||
    row.path !== file.path ||
    row.gone_ms !== null ||
    standingOf(row.harness, row.parser_rev) !== "current" ||
    row.rejected_size !== null ||
    typeof row.session_key !== "number" ||
    row.p_key !== row.session_key ||
    row.p_parsed !== row.parsed ||
    typeof row.p_sha256 !== "string" ||
    typeof row.p_last_ts !== "number" ||
    (grows && file.size <= Number(row.size))
  ) {
    return null;
  }
  // Missing cwd or native ID is stored as an empty string; parsed values are nonempty.
  return {
    parsed: Number(row.parsed),
    size: Number(row.size),
    sha256: row.p_sha256,
    lastTs: row.p_last_ts,
    cwd: row.cwd === "" ? null : String(row.cwd),
    nativeId: row.native_id === "" ? null : String(row.native_id),
    subagent: row.subagent === 1,
    titles,
  };
}

/** The SourceTitles a checkpoint's title column holds, or null when it holds none (absent, NULL or not such JSON). */
function titlesOf(value: unknown): SourceTitles | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const { user, generated, ...rest } = parsed as Record<string, unknown>;
    const valid = (text: unknown) => text === undefined || (typeof text === "string" && text !== "");
    if (Object.keys(rest).length > 0 || !valid(user) || !valid(generated)) return null;
    return { ...(typeof user === "string" ? { user } : {}), ...(typeof generated === "string" ? { generated } : {}) };
  } catch {
    // Not JSON: no titles to resume with, so the file is parsed again in full.
    return null;
  }
}

/**
 * Combine retained and new entries under the authoritative database's write lock.
 * Allocate a new session key and contiguous row range so older processes can
 * catch up without deleting another session's index rows. Retained entries get
 * since 1: a resumed parse is never compared by since, since resuming needs the
 * source's current revision. The title is chosen again from the titles carried on
 * from the checkpoint and every entry.
 */
function combineKeptPrefix(
  db: DatabaseSync,
  id: string,
  key: number,
  before: Record<string, unknown>,
  tail: ParsedTail,
): ParsedFile {
  const entries = keptEntries(db, key).concat(tail.entries);
  return {
    ...tail,
    reduced: [],
    skipped: {
      unknown: Number(before.unknown) + tail.skipped.unknown,
      bad: Number(before.bad) + tail.skipped.bad,
      huge: Number(before.huge) + tail.skipped.huge,
    },
    session: {
      id,
      nativeId: tail.nativeId ?? "",
      cwd: tail.cwd ?? "",
      firstMs: Number(before.first_ms),
      lastMs: tail.entries.reduce((latest, entry) => Math.max(latest, entry.tsMs), Number(before.last_ms)),
      title: titleOf(tail.harness, entries, tail.titles),
      subagent: tail.subagent,
      ...tail.links,
      entries,
    },
  };
}

/** The entries retained under session key, in order, with since 1: the kinds every retained row holds so far. */
function keptEntries(db: DatabaseSync, key: number): ParsedEntry[] {
  return db
    .prepare(
      "SELECT role, origin, ts_ms, line_start, line_bytes, part, text, cut FROM entries WHERE session_key = ? ORDER BY ordinal",
    )
    .all(key)
    .map(
      (row): ParsedEntry => ({
        role: row.role as ParsedEntry["role"],
        origin: row.origin === null ? null : (String(row.origin) as EntryOrigin),
        tsMs: Number(row.ts_ms),
        lineStart: Number(row.line_start),
        lineBytes: Number(row.line_bytes),
        part: Number(row.part),
        text: String(row.text),
        cut: row.cut === 1,
        since: 1,
      }),
    );
}

/**
 * A full parse with what is retained kept at the positions of records the program reduced in place (ParsedFile.reduced):
 * there, the retained entries stand as they are wherever each of the parse's entries at that position can be one of
 * them (sameRecord), and the parse's entries stand where one cannot, since the record at that key is then another
 * Done before mayReplace compares the parse with the retained copy, since a
 * reduction does not lower the number of entries. old is the retained file row, read in the caller's write
 * transaction. Pure apart from reading old's entries.
 */
function keepRetained(
  db: DatabaseSync,
  harness: Harness,
  old: Record<string, unknown>,
  parsed: ParsedFile,
): ParsedFile {
  const session = parsed.session;
  if (parsed.reduced.length === 0 || session === null || typeof old.session_key !== "number" || old.harness !== harness)
    return parsed;
  const reduced = new Set(parsed.reduced);
  const retained = new Map<number, ParsedEntry[]>();
  for (const entry of keptEntries(db, old.session_key)) {
    if (!reduced.has(entry.lineStart)) continue;
    const list = retained.get(entry.lineStart) ?? [];
    list.push(entry);
    retained.set(entry.lineStart, list);
  }
  if (retained.size === 0) return parsed;
  const fresh = new Map<number, ParsedEntry[]>();
  for (const entry of session.entries) {
    const list = fresh.get(entry.lineStart) ?? [];
    list.push(entry);
    fresh.set(entry.lineStart, list);
  }
  const positions = [...new Set([...fresh.keys(), ...retained.keys()])].sort((a, b) => a - b);
  const entries = positions.flatMap((position) => {
    const kept = retained.get(position);
    const made = fresh.get(position) ?? [];
    return kept !== undefined && made.every((entry) => kept.some((one) => sameRecord(one, entry))) ? kept : made;
  });
  const first = entries[0];
  if (first === undefined) return parsed;
  return {
    ...parsed,
    session: {
      ...session,
      firstMs: first.tsMs,
      lastMs: entries.reduce((latest, entry) => Math.max(latest, entry.tsMs), first.tsMs),
      title: titleOf(harness, entries, parsed.titles),
      entries,
    },
  };
}

/**
 * Whether kept, retained at a reduced record's position, can be what the reduced record still gives as made: the same
 * role and origin, and the same text (what a reduction leaves of a message is whole), or for a tool call the same tool,
 * the reduction having removed its arguments (made's text is then the tool's name alone). Entries hold no call id, so
 * two calls of one tool at one position are not told apart. Pure.
 */
function sameRecord(kept: ParsedEntry, made: ParsedEntry): boolean {
  if (kept.role !== made.role || kept.origin !== made.origin) return false;
  return kept.text === made.text || (made.role === "tool" && kept.text.startsWith(`${made.text} `));
}

/**
 * Update in place what a record source's own index says about a session sync already holds, where it says something
 * other than what is retained: title, working directory, subagent flag and links. Nothing is cleared that the index no
 * longer names, the session keeps its session_key, and the index of entries is untouched (none of these is in it).
 * before is the file row read before the facts were; nothing is written when it changed meanwhile. Opens a write
 * transaction only when something differs. Throws StoreTooNew or Busy from the write transaction.
 */
function refreshFacts(
  db: DatabaseSync,
  current: StatementSync,
  id: string,
  before: Record<string, unknown>,
  facts: RecordFacts,
): void {
  const key = before.session_key;
  if (typeof key !== "number") return;
  const links = hasLinks(db);
  const row = db
    .prepare(
      `SELECT s.title, s.cwd, s.subagent${links ? ", l.parent_native_id, l.agent_id" : ""} FROM sessions s${
        links ? " LEFT JOIN session_links l USING(id)" : ""
      } WHERE s.id = ?`,
    )
    .get(id);
  if (row === undefined) return;
  const title = facts.title ?? String(row.title);
  const cwd = facts.cwd ?? String(row.cwd);
  const subagent = facts.subagent || row.subagent === 1;
  const parent = facts.links.parentNativeId;
  const agent = facts.links.agentId;
  const linked =
    (parent === undefined || parent === row.parent_native_id) && (agent === undefined || agent === row.agent_id);
  if (title === row.title && cwd === row.cwd && subagent === (row.subagent === 1) && linked) return;
  inKeptWriteTx(db, () => {
    if (JSON.stringify(current.get(id)) !== JSON.stringify(before)) return;
    db.prepare("UPDATE sessions SET title = ?, cwd = ?, subagent = ? WHERE id = ? AND session_key = ?").run(
      title,
      cwd,
      subagent ? 1 : 0,
      id,
      key,
    );
    saveLinks(db, id, facts.links);
  });
}

/**
 * Record the next resume checkpoint, with the source's titles in the parsed prefix, under the authoritative write
 * lock if the table exists. Clear it when mtime supplied any timestamp (a later mtime would change those entries in a
 * full reparse), when a web lookup waits for its result at the end of the prefix (a resumed parse would not know the
 * call it belongs to), or when the table has no title column yet (a read refreshed the session before any sync
 * installed it).
 */
function savePrefix(
  db: DatabaseSync,
  id: string,
  key: number,
  read: {
    parsed: number;
    sha256: string;
    lastTs: number | null;
    usedMtime: boolean;
    pending: boolean;
    titles: SourceTitles;
  },
): void {
  const prepare = (sql: string) => db.prepare(sql);
  if (!hasPrefixes(prepare)) return;
  if (read.usedMtime || read.lastTs === null || read.pending || !hasPrefixTitles(prepare)) {
    db.prepare("DELETE FROM session_prefixes WHERE id = ?").run(id);
    return;
  }
  db.prepare(`INSERT INTO session_prefixes(id, session_key, parsed, sha256, last_ts, title) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session_key = excluded.session_key, parsed = excluded.parsed, sha256 = excluded.sha256,
    last_ts = excluded.last_ts, title = excluded.title`).run(
    id,
    key,
    read.parsed,
    read.sha256,
    read.lastTs,
    JSON.stringify(read.titles),
  );
}

/** Insert entries starting at ordinal first under the authoritative write lock. */
function insertEntries(db: DatabaseSync, key: number, first: number, entries: readonly ParsedEntry[]): void {
  const insert =
    db.prepare(`INSERT INTO entries(session_key, ordinal, role, ts_ms, line_start, line_bytes, part, text, cut, origin)
                             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [i, entry] of entries.entries()) {
    insert.run(
      key,
      first + i,
      entry.role,
      entry.tsMs,
      entry.lineStart,
      entry.lineBytes,
      entry.part,
      entry.text,
      entry.cut ? 1 : 0,
      entry.origin,
    );
  }
}

/**
 * Replace a source with its complete parsed entries and resume checkpoint under
 * the authoritative write lock, at its source's revision. Never reuse row IDs
 * that a stale index may hold. collected_ms stays as it was when the source's
 * size and modification time did not change, so that collecting again after a
 * revision change does not make every such session look newly collected.
 */
function replaceKeptFile(db: DatabaseSync, id: string, rel: string, parsed: ParsedFile, now: number): void {
  const prior = db.prepare("SELECT size, mtime_us, collected_ms FROM files WHERE id = ?").get(id);
  const collected =
    prior !== undefined && prior.size === parsed.size && prior.mtime_us === parsed.mtimeUs
      ? Number(prior.collected_ms)
      : now;
  db.prepare("DELETE FROM files WHERE id = ?").run(id);
  if (hasPrefixes((sql) => db.prepare(sql))) db.prepare("DELETE FROM session_prefixes WHERE id = ?").run(id);
  db.prepare(`INSERT INTO files(id, path, rel, harness, size, mtime_us, parsed, unknown, bad, huge, parser_rev, collected_ms)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id,
    parsed.path,
    rel,
    parsed.harness,
    parsed.size,
    parsed.mtimeUs,
    parsed.parsed,
    parsed.skipped.unknown,
    parsed.skipped.bad,
    parsed.skipped.huge,
    parserRevOf(sessionSource(parsed.harness)),
    collected,
  );
  const session = parsed.session;
  if (session === null) return;
  saveLinks(db, id, session);
  const row = db
    .prepare(`INSERT INTO sessions(id, harness, native_id, cwd, first_ms, last_ms, title, subagent, entries)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      id,
      parsed.harness,
      session.nativeId,
      session.cwd,
      session.firstMs,
      session.lastMs,
      session.title,
      session.subagent ? 1 : 0,
      session.entries.length,
    );
  const key = Number(row.lastInsertRowid);
  insertEntries(db, key, 0, session.entries);
  savePrefix(db, id, key, parsed);
}

/**
 * The session index's revision as session_meta's rev records it: TOKENIZER_REV, a slash, and the Unicode version of
 * the Node that built the index. The retained database tracks parser revisions by file.
 */
function currentRev(): string {
  return `${TOKENIZER_REV}/${process.versions.unicode ?? ""}`;
}

/** Write a status value. FTS can leave last_insert_rowid outside Number's safe range. */
function setMeta(db: DatabaseSync): StatementSync {
  const statement = db.prepare(
    "INSERT INTO session_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );
  statement.setReadBigInts(true);
  return statement;
}

/**
 * Lock the derived database before taking an authoritative read snapshot so
 * concurrent syncs cannot overwrite a new index with old data. Do not write truth.
 * optimize: end the transaction with an FTS5 optimize (eraseFromSessionIndex).
 */
function syncSessionIndex(index: DatabaseSync, kept: DatabaseSync, now: number, optimize = false): void {
  inWriteTx(index, () =>
    inReadTx(kept, () => {
      const meta = setMeta(index);
      if (!sameTokenizerRev(index.prepare("SELECT value FROM session_meta WHERE key = 'rev'").get()?.value)) {
        index.exec("DELETE FROM entry_fts; DELETE FROM indexed_sessions;");
        meta.run("rev", currentRev());
      }
      const keys = new Set(
        kept
          .prepare("SELECT session_key FROM sessions")
          .all()
          .map((row) => Number(row.session_key)),
      );
      const { remove, add } = sessionIndexWriter(index, kept);
      for (const row of index.prepare("SELECT session_key, first_entry, last_entry FROM indexed_sessions").all()) {
        const key = Number(row.session_key);
        if (keys.delete(key)) continue;
        remove(key, Number(row.first_entry), Number(row.last_entry));
      }
      for (const key of keys) add(key);
      meta.run("synced_ms", String(now));
      if (optimize) index.exec("INSERT INTO entry_fts(entry_fts) VALUES('optimize')");
    }),
  );
}

/**
 * syncSessionIndex for a forget, so that no file of the index holds the forgotten sessions' tokens afterwards: a
 * delete from this contentless table only marks its rows, and their tokens stay in the segments until they merge, so
 * the transaction ends with an optimize, which merges every segment into one; secure_delete overwrites the pages the
 * rewrite frees; a TRUNCATE checkpoint then empties the write-ahead log, which still holds the old pages. The optimize
 * rewrites the whole index, about a second for 3,000 sessions (77 MB). Restores the connection's secure_delete.
 */
export function eraseFromSessionIndex(index: DatabaseSync, kept: DatabaseSync, now: number): void {
  const was = index.prepare("PRAGMA main.secure_delete").get()?.secure_delete;
  index.exec("PRAGMA main.secure_delete = ON");
  try {
    syncSessionIndex(index, kept, now, true);
    index.prepare("PRAGMA main.wal_checkpoint(TRUNCATE)").get();
  } finally {
    index.exec(`PRAGMA main.secure_delete = ${was === 1 ? "ON" : "OFF"}`);
  }
}

/**
 * Update one session's FTS rows and range in an index write transaction and
 * authoritative read snapshot.
 */
function sessionIndexWriter(index: DatabaseSync, kept: DatabaseSync) {
  const remove = index.prepare("DELETE FROM entry_fts WHERE rowid BETWEEN ? AND ?");
  const untrack = index.prepare("DELETE FROM indexed_sessions WHERE session_key = ?");
  const track = index.prepare("INSERT INTO indexed_sessions VALUES (?, ?, ?)");
  const add = index.prepare("INSERT INTO entry_fts(rowid, terms, pairs, h_terms, h_pairs) VALUES (?, ?, ?, '', '')");
  for (const statement of [remove, untrack, track, add]) statement.setReadBigInts(true);
  const entries = kept.prepare("SELECT entry_id, text FROM entries WHERE session_key = ? ORDER BY entry_id");
  return {
    remove(key: number, first: number, last: number) {
      remove.run(first, last);
      untrack.run(key);
    },
    add(key: number) {
      const rows = entries.all(key);
      const first = rows[0];
      const last = rows.at(-1);
      if (first === undefined || last === undefined) return;
      for (const row of rows) {
        const words = tokenizeForIndex(String(row.text));
        add.run(Number(row.entry_id), words.terms, words.pairs);
      }
      track.run(key, Number(first.entry_id), Number(last.entry_id));
    },
  };
}

/** Refresh only the requested session. Leave index creation or rebuild to normal sync. */
export function refreshIndexedSession(
  ctx: CallContext,
  kept: DatabaseSync,
  id: string,
  previousKey: number | undefined,
): void {
  const opened = ctx.openedSessions();
  const existing = opened ?? peekSessionsDb(ctx.paths.sessions, { check: false });
  if (existing === null) return;
  try {
    if (usableSyncedMs(existing) === null) return;
  } finally {
    if (opened === null) existing.close();
  }
  const index = ctx.sessions();
  inWriteTx(index, () => {
    if (usableSyncedMs(index) === null) return;
    inReadTx(kept, () => {
      // Lock the index first, then read the current retained version. Do not reindex
      // a version that was replaced or forgotten after collection.
      const currentKey = kept.prepare("SELECT session_key FROM sessions WHERE id = ?").get(id)?.session_key;
      const tracked = index.prepare("SELECT first_entry, last_entry FROM indexed_sessions WHERE session_key = ?");
      const { remove, add } = sessionIndexWriter(index, kept);
      if (previousKey !== undefined && previousKey !== currentKey) {
        const range = tracked.get(previousKey);
        if (range !== undefined) remove(previousKey, Number(range.first_entry), Number(range.last_entry));
      }
      if (typeof currentKey === "number" && tracked.get(currentKey) === undefined) add(currentKey);
    });
  });
}

/** The files.parser_rev value of a file that source parses now. Pure. */
function parserRevOf(source: SessionSource): string {
  return `s${source.rev}`;
}

/**
 * Whether a full parse may replace a retained copy of revision rev holding count entries: it has at least as many
 * entries of the kinds that revision knew (ParsedEntry.since at most rev). The source only appends to its file, so
 * fewer means the file was shortened or replaced, and the retained copy is the one to keep. Revision 0, a stored value
 * that does not parse, is compared as 1, the oldest revision there is: a copy of unknown kinds is never replaced by a
 * parse that would count none of its own. Under equal revisions every entry counts, the rule sessions always had. Pure.
 */
function mayReplace(parsed: ParsedFile, rev: number, count: number): boolean {
  const known = Math.max(rev, 1);
  return (parsed.session?.entries.filter((entry) => entry.since <= known).length ?? 0) >= count;
}
