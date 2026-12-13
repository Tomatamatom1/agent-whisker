// Replays the journal into state.db in seq order, one view per (stream, scope, maxTier).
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

export type ReplayEvent = {
  readonly seq: number;
  /** Information only; replay order is seq. */
  readonly atMs: number;
  readonly scope: string;
  readonly tier: Tier;
  readonly stream: Stream;
  readonly kind: string;
  readonly subject: string;
  readonly actor: string;
  readonly entry: string;
  readonly payloadText: string;
  readonly evidenceText: string | null;
};

/** A reducer may touch only its own stream's tables, and only the rows for this maxTier and scope. */
export type ReducerView = {
  readonly db: DatabaseSync;
  readonly prepare: (sql: string) => StatementSync;
  readonly stream: Stream;
  readonly scope: string;
  readonly maxTier: Tier;
  /**
   * The library reducer computes labels with it, so two stores can hold different labels for one document while
   * every other row is equal.
   */
  readonly device: string;
};

/** A reducer must not have written anything before returning malformed. */
export type ReduceResult = "applied" | "malformed";

/**
 * Deterministic: no clocks, configuration, models or other views, and no journal writes; the view's device id is the
 * one input from outside the events.
 */
export type Reducer = {
  readonly stream: Stream;
  /** Bump it when transitions change, so cursor.reducers forces a rebuild. */
  readonly version: number;
  /** Each primary key starts with (max_tier, scope) so a full replay can clear the view. */
  readonly tables: readonly string[];
  readonly kinds: ReadonlySet<string>;
  /** Recognizes tier-bearing object ids (document ids on library events); must be pure and never throw. */
  readonly objectId?: (subject: string) => boolean;
  /** A malformed event should not make the whole view unreadable; a throw rolls back the projection. */
  apply(view: ReducerView, event: ReplayEvent, payload: Readonly<Record<string, unknown>>): ReduceResult;
};

/**
 * Versions the rules shared across streams: seq order, validation order, skip tags and tier visibility. Bump it to
 * rebuild state on the next read when any of those change.
 */
const REPLAY_RULES_VERSION = 4;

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
 * Older state.db is rebuilt, newer is refused. A stored name the code lacks reads as newer, so code that removes a
 * reducer must also raise state.db's version, or every existing state.db would be refused.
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

function parseRoster(roster: string): Map<string, number> | null {
  const entries = new Map<string, number>();
  for (const entry of roster.split(" ")) {
    const match = /^([a-z][a-z0-9-]*)@(0|[1-9][0-9]{0,8})$/.exec(entry);
    if (match === null || entries.has(match[1] as string)) return null;
    entries.set(match[1] as string, Number(match[2]));
  }
  return entries;
}

/**
 * Catches state.db up to a journal read snapshot and runs query (read-only) in the same state transaction. Journal is
 * acquired before state. Busy after 5 seconds waiting for the state write lock.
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
 * Only before the first append: projecting after one could commit a state cursor pointing to uncommitted rows that
 * may roll back.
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

type Cursor = { seq: number; reducers: string; journalId: string };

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
        // A projector that acquired the lock late may hold an older snapshot than the cursor.
        path = "fresh";
      } else {
        if (cursor === null || !sameJournal || roster !== "same") {
          run.rebuildAll();
          path = "rebuild";
        } else {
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

function readSnapshot(journal: DatabaseSync): ProjectionSnapshot {
  try {
    const maxRow = journal.prepare("SELECT coalesce(max(seq), 0) AS m FROM events").get();
    return { seq: Number(maxRow?.m ?? 0), journalId: readJournalId(journal) };
  } catch (error) {
    throw busyOr(error, "journal.db");
  }
}

export function readCursor(state: DatabaseSync): Cursor | null {
  const row = state.prepare("SELECT seq, reducers, journal_id FROM cursor WHERE id = 1").get();
  if (row === undefined) return null;
  return { seq: Number(row.seq), reducers: String(row.reducers), journalId: String(row.journal_id) };
}

/** Records the snapshot's seq, not the journal position at commit time. */
function writeCursor(state: DatabaseSync, snapshot: ProjectionSnapshot, version: string): void {
  state
    .prepare(
      `INSERT INTO cursor(id, seq, reducers, journal_id) VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, reducers = excluded.reducers, journal_id = excluded.journal_id`,
    )
    .run(snapshot.seq, version, snapshot.journalId);
}

/** The state transaction reports state.db, the file it writes, though it reads journal.db too. */
function busyOr(error: unknown, file: "state.db" | "journal.db"): unknown {
  if (error instanceof StoreError) return error;
  if (sqliteErrcode(error) === SQLITE_BUSY)
    return new StoreError("Busy", "state.db is locked by another projector; try again", { cause: error });
  return storageFailed(error, file) ?? error;
}

const EVENT_COLUMNS = "seq, at_ms, scope, tier, stream, kind, subject, actor, entry, payload, evidence";

const CLEARED_ON_REBUILD = STATE_SCHEMA.tables.filter((table) => table !== "cursor");

/** Every read is bounded by the snapshot's seq rather than relying on transaction isolation alone. */
class Projection {
  readonly #journal: DatabaseSync;
  readonly #state: DatabaseSync;
  readonly #byStream: ReadonlyMap<Stream, Reducer>;
  readonly #snapshot: ProjectionSnapshot;
  readonly #device: string;
  readonly #prepare: (sql: string) => StatementSync;
  viewsReplayed = 0;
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
    evidenceText: row.evidence === null ? null : String(row.evidence),
  };
}

function applyOne(view: ReducerView, reducer: Reducer, event: ReplayEvent): void {
  const label = reduceOne(view, reducer, event);
  if (label !== null) bumpSkipped(view, label);
}

/**
 * The skip label, or null when applied; the first failure wins. Bump REPLAY_RULES_VERSION when this order or its
 * tags change. A tier mismatch is checked before the kind because a body appended as given (appendBodyInTx) can
 * carry one; an unknown kind's subject may use a future id format. The payload check guards against database damage,
 * since stored payloads were validated at append.
 */
function reduceOne(view: ReducerView, reducer: Reducer, event: ReplayEvent): string | null {
  const isObjectId = reducer.objectId?.(event.subject) === true;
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

function bumpSkipped(view: ReducerView, label: string): void {
  view
    .prepare(
      `INSERT INTO skipped(stream, scope, max_tier, kind, n) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(stream, scope, max_tier, kind) DO UPDATE SET n = n + 1`,
    )
    .run(view.stream, view.scope, view.maxTier, label);
}
