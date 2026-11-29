// Replays the journal into state in seq order, with tier visibility: every view applies its events in the order they
// were appended, so a later event never sorts earlier and catch-up only applies what came after the cursor.
// Runs queries in the projection transaction. In a journal write transaction, project before the first append.
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { WriteTx } from "./append.ts";
import { crashPoint } from "./crashpoints.ts";
import {
  derivedTooNew,
  placeholders,
  readDeviceId,
  readJournalId,
  requireCurrentVersion,
  SQLITE_BUSY,
  sqliteErrcode,
  statementCache,
  storageFailed,
  withImmediateTransaction,
  withReadSnapshot,
} from "./db.ts";
import { InternalError, StoreError } from "./errors.ts";
import { type Stream, TIERS, type Tier, tierAtMost, tierOfId, tiersUpTo } from "./ids.ts";
import type { ProjectionObserver, ProjectionOutcome, ProjectionSnapshot } from "./observers.ts";
import { STATE_SCHEMA } from "./schema.ts";

// ---------------------------------------------------------------------------
// Reducer interfaces
// ---------------------------------------------------------------------------

/** A visible journal event: its place, time, scope and tier, and its body. Values come from the journal; payload text was validated at append. */
export type ReplayEvent = {
  /** The event's seq: replay applies events in this order, and an event is named by it. */
  readonly seq: number;
  /** The time of the append in milliseconds; information only. */
  readonly atMs: number;
  readonly scope: string;
  /** The event's tier. */
  readonly tier: Tier;
  readonly stream: Stream;
  readonly kind: string;
  readonly subject: string;
  /** Actor: human, agent:<name>, or system:<task-name>. */
  readonly actor: string;
  readonly entry: string;
  /** Original payload text. */
  readonly payloadText: string;
};

/**
 * The state.db connection in the projector's BEGIN IMMEDIATE transaction, and the
 * current scope and tier view. A reducer may touch only its own stream's tables
 * and rows for that maxTier and scope.
 */
export type ReducerView = {
  readonly db: DatabaseSync;
  /** Cache prepared statements by SQL during this projection to avoid compiling them per event. */
  readonly prepare: (sql: string) => StatementSync;
  readonly stream: Stream;
  readonly scope: string;
  readonly maxTier: Tier;
  /**
   * This store's device id, journal.db's meta.device_id, which never changes. The library reducer computes labels
   * with it, so two stores can hold different labels for one document while every other row is equal.
   */
  readonly device: string;
};

/**
 * applied means the transition was handled, including an intentional no-op.
 * malformed means invalid fields or payload; the framework counts it as <kind>!.
 * A reducer must not have written anything before returning malformed.
 */
export type ReduceResult = "applied" | "malformed";

/**
 * Deterministically reduce one stream into state for the current scope and view.
 * Do not read clocks, configuration, models, or other views, and do not write the journal;
 * the view's device id is the one input from outside the events.
 */
export type Reducer = {
  /** Stream handled by this reducer. A roster may contain at most one reducer per stream. */
  readonly stream: Stream;
  /** Positive replay version. Bump it when transitions change to invalidate cursor.reducers. */
  readonly version: number;
  /**
   * State tables for this stream. Each primary key starts with (max_tier, scope)
   * so a full replay can clear the view.
   */
  readonly tables: readonly string[];
  /**
   * Recognized kinds. The framework counts unknown kinds without calling apply.
   * A subject with a mismatched object tier is counted as <kind>!tier first.
   */
  readonly kinds: ReadonlySet<string>;
  /**
   * Optional check for tier-bearing object IDs, such as document IDs on library events.
   * A recognized kind with an invalid ID is counted as <kind>!. A valid ID with
   * a mismatched tier is counted as <kind>!tier even for unknown kinds.
   * The check must be pure and non-throwing.
   */
  readonly objectId?: (subject: string) => boolean;
  /**
   * Apply an event to view. payload is the parsed plain JSON object from event.payloadText.
   * See ReduceResult for the outcome. A malformed event should not make the whole
   * view unreadable; an exception rolls back the projection and propagates unchanged.
   */
  apply(view: ReducerView, event: ReplayEvent, payload: Readonly<Record<string, unknown>>): ReduceResult;
};

/**
 * Version the rules shared across streams: seq order, validation order, skip tags and tier visibility.
 * Bump this value to rebuild state on the next read if any of those change.
 * Reducer versions describe their own transitions only.
 */
const REPLAY_RULES_VERSION = 4;

/**
 * Build cursor.reducers from replay@<version> followed by sorted stream@version
 * entries separated by spaces. compareRosters orders two such values; an older
 * stored roster triggers a full rebuild on the next read, a newer one a refusal.
 * Throw InternalError for duplicate streams or nonpositive or noninteger reducer versions.
 */
export function reducersVersion(reducers: readonly Reducer[]): string {
  const seen = new Set<Stream>();
  for (const reducer of reducers) {
    if (seen.has(reducer.stream)) throw new InternalError(`two reducers for stream ${reducer.stream}`);
    if (!Number.isSafeInteger(reducer.version) || reducer.version < 1) {
      throw new InternalError(`reducer ${reducer.stream} has an invalid version`);
    }
    seen.add(reducer.stream);
  }
  const streams = reducers.map((r) => `${r.stream}@${r.version}`).sort();
  return [`replay@${REPLAY_RULES_VERSION}`, ...streams].join(" ");
}

/**
 * How a stored roster compares with the code's: the same, older (state.db is rebuilt) or newer (refused).
 * - same: equal as sets of name@n.
 * - older: every stored name is in the code's roster with an equal or lower number, and the two differ (the code
 *   added a reducer or raised a version).
 * - newer: anything else: a stored name the code lacks, a higher number, or a value that is not a roster. So code
 *   that removes a reducer must also raise state.db's version, or every existing state.db would read as newer.
 * stored is a cursor.reducers value, code the result of reducersVersion; the order of entries does not matter.
 * Pure; throws InternalError when code itself is not a roster (a core bug).
 */
export function compareRosters(stored: string, code: string): "same" | "older" | "newer" {
  const ours = parseRoster(code);
  if (ours === null) throw new InternalError(`the code's reducer roster ${JSON.stringify(code)} does not parse`);
  const found = parseRoster(stored);
  if (found === null) return "newer";
  for (const [name, version] of found) {
    const supported = ours.get(name);
    if (supported === undefined || version > supported) return "newer";
  }
  return found.size === ours.size && [...found].every(([name, version]) => ours.get(name) === version)
    ? "same"
    : "older";
}

/** A roster as a map from name to version, or null when an entry is not name@n or a name repeats. */
function parseRoster(roster: string): Map<string, number> | null {
  const entries = new Map<string, number>();
  for (const entry of roster.split(" ")) {
    const match = /^([a-z][a-z0-9-]*)@(0|[1-9][0-9]{0,8})$/.exec(entry);
    if (match === null || entries.has(match[1] as string)) return null;
    entries.set(match[1] as string, Number(match[2]));
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Projection entry points
// ---------------------------------------------------------------------------

/**
 * Open a journal read snapshot, catch state.db up, and run query in the same
 * state transaction. Return its result after committing state and ending the
 * journal read transaction. Neither input connection may already be in a
 * transaction; use projectInWriteTx if the journal has an active write transaction.
 *
 * reducers lists the streams to project. query gets the state connection and must
 * only read. An optional observer applies to this invocation. Acquire journal
 * before state, using BEGIN IMMEDIATE only for state.
 *
 * Updates state tables, skip counts, and cursor, but never commits
 * journal writes. Throw Busy after 5 seconds waiting for the state write lock
 * (retryable), StorageFailed when state.db or journal.db cannot be read or
 * written (busyOr), StoreTooNew when a newer agent-whisker has rebuilt state.db
 * (details { file: "state.db", found, supported }: its user_version, or its
 * cursor.reducers when compareRosters finds it newer), Corrupt when journal.db lacks
 * meta.journal_id or meta.device_id, or InternalError for active
 * transactions. Query and observer exceptions propagate and roll back the state work.
 */
export function projectAndQuery<T>(
  journal: DatabaseSync,
  state: DatabaseSync,
  reducers: readonly Reducer[],
  query: (state: DatabaseSync) => T,
  observer: Partial<ProjectionObserver> = {},
): T {
  if (journal.isTransaction) {
    throw new InternalError("projectAndQuery needs a journal.db connection outside any transaction");
  }
  // BEGIN is deferred. The first read pins the journal snapshot for the entire projection.
  return withReadSnapshot(journal, () => catchUpAndQuery(journal, state, reducers, query, observer));
}

/**
 * Project and query before the first append in the caller's journal write transaction.
 * The write lock prevents concurrent appends. Projecting after an append could
 * commit a state cursor pointing to uncommitted rows that may roll back.
 *
 * Pass the WriteTx from withWriteTx or withStoreWriteTx and the same handle's
 * state connection. reducers, query, and observer are as in projectAndQuery.
 * Throw InternalError after an append, for an invalid or inactive WriteTx,
 * or for an active state transaction. Other failures and state writes are as
 * in projectAndQuery. The caller still owns journal commit or rollback.
 */
export function projectInWriteTx<T>(
  tx: WriteTx,
  state: DatabaseSync,
  reducers: readonly Reducer[],
  query: (state: DatabaseSync) => T,
  observer: Partial<ProjectionObserver> = {},
): T {
  if (!(tx instanceof WriteTx)) throw new InternalError("projectInWriteTx needs a WriteTx");
  if (tx.hasAppended()) {
    throw new InternalError("the projector cannot run after an append in the same write transaction");
  }
  if (!tx.db.isTransaction) throw new InternalError("projectInWriteTx needs an open write transaction");
  return catchUpAndQuery(tx.db, state, reducers, query, observer);
}

// ---------------------------------------------------------------------------
// Catch up and query
// ---------------------------------------------------------------------------

/** The state.db projection cursor row: the journal seq projected up to, the reducer roster and the journal's id. */
type Cursor = { seq: number; reducers: string; journalId: string };

/**
 * Catch up under BEGIN IMMEDIATE on state while journal is already in a read or
 * write transaction. Fire project.written only when state was updated, before the
 * query. Fire project.committed after state commits, before returning to the caller
 * that owns the journal transaction.
 */
function catchUpAndQuery<T>(
  journal: DatabaseSync,
  state: DatabaseSync,
  reducers: readonly Reducer[],
  query: (state: DatabaseSync) => T,
  observer: Partial<ProjectionObserver> = {},
): T {
  if (state.isTransaction) throw new InternalError("the projector needs a state.db connection outside any transaction");
  const version = reducersVersion(reducers);

  const snapshot = readSnapshot(journal);
  observer.afterSnapshot?.(snapshot);

  const result = withImmediateTransaction(
    state,
    () => {
      // A newer agent-whisker may have rebuilt state.db since this handle opened it: check before reading its tables.
      requireCurrentVersion(state, STATE_SCHEMA);
      const cursor = readCursor(state);
      const roster = cursor === null ? "older" : compareRosters(cursor.reducers, version);
      if (cursor !== null && roster === "newer") throw derivedTooNew(STATE_SCHEMA.file, cursor.reducers, version);
      const run = new Projection(journal, state, reducers, snapshot, readDeviceId(journal));
      // A cursor from another journal says nothing about this one: a journal put in place of another can sit at a
      // seq the cursor has already passed.
      const sameJournal = cursor !== null && cursor.journalId === snapshot.journalId;
      let path: ProjectionOutcome["path"];
      if (cursor !== null && sameJournal && roster === "same" && cursor.seq >= snapshot.seq) {
        // A projector that acquired the lock late may hold an older journal snapshot.
        // If state is already caught up to that snapshot, leave it unchanged.
        path = "fresh";
      } else {
        if (cursor === null || !sameJournal || roster !== "same") {
          run.rebuildAll();
          path = "rebuild";
        } else {
          // Events after the cursor come after everything it applied: apply only them.
          run.applyAppended(cursor.seq);
          path = "incremental";
        }
        writeCursor(state, snapshot, version);
        crashPoint("project.written");
      }
      observer.onProjected?.({
        path,
        seq: snapshot.seq,
        viewsReplayed: run.viewsReplayed,
        eventsApplied: run.eventsApplied,
      });
      return query(state);
    },
    (error) => busyOr(error, "state.db"),
  );
  crashPoint("project.committed");
  return result;
}

/** Read the largest seq and the journal id. Throw Corrupt if meta.journal_id is missing. */
function readSnapshot(journal: DatabaseSync): ProjectionSnapshot {
  try {
    const maxRow = journal.prepare("SELECT coalesce(max(seq), 0) AS m FROM events").get();
    return { seq: Number(maxRow?.m ?? 0), journalId: readJournalId(journal) };
  } catch (error) {
    throw busyOr(error, "journal.db");
  }
}

/**
 * The cursor row of state.db, or null when there is none (a new or rebuilt state.db before its first projection).
 * Read on the caller's state.db connection, inside its transaction when it has one: the projector reads it under
 * BEGIN IMMEDIATE before catching up, and the index, ingest and search read it in a projection's query step, after
 * the catch-up wrote it. Read-only; SQLite errors propagate.
 */
export function readCursor(state: DatabaseSync): Cursor | null {
  const row = state.prepare("SELECT seq, reducers, journal_id FROM cursor WHERE id = 1").get();
  if (row === undefined) return null;
  return { seq: Number(row.seq), reducers: String(row.reducers), journalId: String(row.journal_id) };
}

/** Record the initial snapshot, its journal and current rules, not the journal position at commit time. */
function writeCursor(state: DatabaseSync, snapshot: ProjectionSnapshot, version: string): void {
  state
    .prepare(
      `INSERT INTO cursor(id, seq, reducers, journal_id) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, reducers = excluded.reducers, journal_id = excluded.journal_id`,
    )
    .run(snapshot.seq, version, snapshot.journalId);
}

/**
 * Translate SQLite BUSY to Busy and a failure to read or write to StorageFailed of file (storageFailed): state.db
 * for the state transaction, the file it writes, though it reads journal.db too; journal.db for the snapshot read.
 * Propagate other errors unchanged.
 */
function busyOr(error: unknown, file: "state.db" | "journal.db"): unknown {
  if (error instanceof StoreError) return error;
  if (sqliteErrcode(error) === SQLITE_BUSY)
    return new StoreError("Busy", "state.db is locked by another projector; try again", { cause: error });
  return storageFailed(error, file) ?? error;
}

// ---------------------------------------------------------------------------
// Rebuild, incremental catch-up, and full view replay
// ---------------------------------------------------------------------------

/** Columns read from a journal event row. */
const EVENT_COLUMNS = "seq, at_ms, scope, tier, stream, kind, subject, actor, entry, payload";

/** Tables cleared in a rebuild. The cursor is overwritten separately after replay. */
const CLEARED_ON_REBUILD = STATE_SCHEMA.tables.filter((table) => table !== "cursor");

/**
 * One projection pass. The caller holds the journal snapshot, and state is in
 * BEGIN IMMEDIATE. Bound every read by the snapshot's seq rather than relying
 * on transaction isolation alone.
 */
class Projection {
  readonly #journal: DatabaseSync;
  readonly #state: DatabaseSync;
  readonly #byStream: ReadonlyMap<Stream, Reducer>;
  readonly #snapshot: ProjectionSnapshot;
  readonly #device: string;
  readonly #prepare: (sql: string) => StatementSync;
  /** Number of views fully replayed in this pass. */
  viewsReplayed = 0;
  /** Number of event deliveries to reducers in this pass. */
  eventsApplied = 0;

  constructor(
    journal: DatabaseSync,
    state: DatabaseSync,
    reducers: readonly Reducer[],
    snapshot: ProjectionSnapshot,
    device: string,
  ) {
    this.#journal = journal;
    this.#state = state;
    this.#prepare = statementCache(state);
    this.#byStream = new Map(reducers.map((r) => [r.stream, r]));
    this.#snapshot = snapshot;
    this.#device = device;
  }

  /** Clear state and skip counts. Replay every view of every stream and scope, skipping streams without a reducer. */
  rebuildAll(): void {
    for (const table of CLEARED_ON_REBUILD) this.#state.exec(`DELETE FROM ${table}`);
    const cells = this.#journal
      .prepare("SELECT DISTINCT stream, scope FROM events WHERE seq <= ?")
      .all(this.#snapshot.seq);
    for (const cell of cells) {
      const reducer = this.#byStream.get(cell.stream as Stream);
      if (reducer === undefined) continue;
      for (const maxTier of TIERS) this.#replayView(reducer, String(cell.scope), maxTier);
    }
  }

  /**
   * Read the events after the cursor through the snapshot in seq order and group them by stream and scope. For each
   * view, apply the visible ones in that order: each comes after everything the view has applied.
   */
  applyAppended(cursorSeq: number): void {
    const rows = this.#journal
      .prepare(`SELECT ${EVENT_COLUMNS} FROM events WHERE seq > ? AND seq <= ? ORDER BY seq`)
      .all(cursorSeq, this.#snapshot.seq);
    const groups = new Map<string, { reducer: Reducer; scope: string; events: ReplayEvent[] }>();
    for (const row of rows) {
      const event = eventOfRow(row);
      const reducer = this.#byStream.get(event.stream);
      if (reducer === undefined) continue;
      const groupKey = `${event.stream}\u0000${event.scope}`;
      let group = groups.get(groupKey);
      if (group === undefined) {
        group = { reducer, scope: event.scope, events: [] };
        groups.set(groupKey, group);
      }
      group.events.push(event);
    }
    for (const { reducer, scope, events } of groups.values()) {
      for (const maxTier of TIERS) {
        const visible = events.filter((event) => tierAtMost(event.tier, maxTier));
        if (visible.length > 0) this.#applyInOrder(reducer, scope, maxTier, visible);
      }
    }
  }

  /** Clear state rows and skip counts for this scope, stream, and maxTier, then replay that view from empty state. */
  #replayView(reducer: Reducer, scope: string, maxTier: Tier): void {
    this.viewsReplayed++;
    for (const table of reducer.tables) {
      this.#state.prepare(`DELETE FROM ${table} WHERE max_tier = ? AND scope = ?`).run(maxTier, scope);
    }
    this.#state
      .prepare("DELETE FROM skipped WHERE stream = ? AND scope = ? AND max_tier = ?")
      .run(reducer.stream, scope, maxTier);
    const tiers = tiersUpTo(maxTier);
    const rows = this.#journal
      .prepare(
        `SELECT ${EVENT_COLUMNS} FROM events
          WHERE stream = ? AND scope = ? AND seq <= ? AND tier IN (${placeholders(tiers.length)})
          ORDER BY seq`,
      )
      .all(reducer.stream, scope, this.#snapshot.seq, ...tiers);
    this.#applyInOrder(reducer, scope, maxTier, rows.map(eventOfRow));
  }

  /** Apply events, already in seq order, to one view. */
  #applyInOrder(reducer: Reducer, scope: string, maxTier: Tier, events: readonly ReplayEvent[]): void {
    const view: ReducerView = {
      db: this.#state,
      prepare: this.#prepare,
      stream: reducer.stream,
      scope,
      maxTier,
      device: this.#device,
    };
    for (const event of events) {
      applyOne(view, reducer, event);
      this.eventsApplied++;
    }
  }
}

/** Convert checked journal columns to a ReplayEvent. */
function eventOfRow(row: Record<string, unknown>): ReplayEvent {
  return {
    seq: Number(row.seq),
    atMs: Number(row.at_ms),
    scope: String(row.scope),
    tier: row.tier as Tier,
    stream: row.stream as Stream,
    kind: String(row.kind),
    subject: String(row.subject),
    actor: String(row.actor),
    entry: String(row.entry),
    payloadText: String(row.payload),
  };
}

/**
 * Run shared validation and count skipped events. The first failure wins:
 *
 * 1. A tier-bearing object ID with a mismatched tier: <kind>!tier, even for an
 *    unknown kind. store.append prevents this; a body appended as given (appendBodyInTx) can carry it.
 * 2. An unrecognized kind: <kind>. Its subject may use a future ID format.
 * 3. An invalid required object ID, a payload that is not a readable plain object,
 *    or a malformed reducer result: <kind>!. The payload check guards against
 *    database damage, since stored payloads have already been validated.
 *
 * Bump REPLAY_RULES_VERSION when this order or its tags change.
 */
function applyOne(view: ReducerView, reducer: Reducer, event: ReplayEvent): void {
  const label = reduceOne(view, reducer, event);
  if (label !== null) bumpSkipped(view, label);
}

/** Return null if validation and application succeeded, or the skip label otherwise. */
function reduceOne(view: ReducerView, reducer: Reducer, event: ReplayEvent): string | null {
  const isObjectId = reducer.objectId?.(event.subject) === true;
  // A valid tier-bearing object ID lets tierOfId read the tier without throwing.
  if (isObjectId && tierOfId(event.subject) !== event.tier) return `${event.kind}!tier`;
  if (!reducer.kinds.has(event.kind)) return event.kind;
  if (reducer.objectId !== undefined && !isObjectId) return `${event.kind}!`;
  let payload: unknown;
  try {
    payload = JSON.parse(event.payloadText);
  } catch {
    return `${event.kind}!`;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return `${event.kind}!`;
  return reducer.apply(view, event, payload as Record<string, unknown>) === "applied" ? null : `${event.kind}!`;
}

/** Increment the skip count for this stream, scope, tier view, and label, inserting at 1. */
function bumpSkipped(view: ReducerView, label: string): void {
  view
    .prepare(
      `INSERT INTO skipped(stream, scope, max_tier, kind, n) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(stream, scope, max_tier, kind) DO UPDATE SET n = n + 1`,
    )
    .run(view.stream, view.scope, view.maxTier, label);
}
