// Sole entry point for appending events; validates and encodes an event and writes it with its required blobs in one
// write transaction. The journal numbers events in seq order, which replay follows; nothing is hashed or signed.
// Callers may append repeatedly in a write transaction; projection reads must precede writes to preserve lock ordering.
import type { DatabaseSync } from "node:sqlite";
import { hasBlob } from "./blobs.ts";
import type { CallContext } from "./context.ts";
import { crashPoint } from "./crashpoints.ts";
import { SQLITE_BUSY, sqliteErrcode, storageFailed, withImmediateTransaction } from "./db.ts";
import { InternalError, invalidEvent, StoreError } from "./errors.ts";
import {
  checkActor,
  checkEntry,
  checkKind,
  checkScope,
  checkStream,
  checkString,
  checkTier,
  type Stream,
  type Tier,
  tierOfId,
} from "./ids.ts";
import {
  EVIDENCE_MAX_BYTES,
  encodeJson,
  isPlainJsonObject,
  parseObjectText,
  preparePayload,
  requiredBlobs,
} from "./json.ts";
import { checkKnownFields } from "./validation.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Input to store.append and appendInTx. Only these fields are allowed: callers do not set the seq or the time. Extra
 * fields throw InvalidEvent.
 */
export type AppendInput = {
  /** `user`, `agent:<agent name>`, or `project:<project ID>`. */
  scope: string;
  /** open, personal, or sensitive. */
  tier: Tier;
  /** library, registry, or trace. */
  stream: Stream;
  /** `[a-z][a-z0-9_.]{0,62}`. Unknown kinds are accepted so old versions can store newer kinds. */
  kind: string;
  /**
   * General string rules apply. For the library stream, this is a document ID with a tier letter matching tier.
   */
  subject: string;
  /** `human`, `agent:<agent name>`, or `system:<task name>`. */
  actor: string;
  /** `[a-z][a-z0-9-]{0,30}`. */
  entry: string;
  /** Plain object encoded as text by encodeJson, at most 1 MiB UTF-8. Must not contain a requires field. */
  payload: Readonly<Record<string, unknown>>;
  /** Optional plain object, same rules as payload, at most 256 KiB UTF-8. Omitted or undefined means no evidence. */
  evidence?: Readonly<Record<string, unknown>>;
  /** Optional blob-hash array, sorted and deduplicated into payload's final top-level requires field; omit the field for an empty array. */
  requires?: readonly string[];
};

/** Result of appending an event. */
export type AppendReceipt = {
  /** The event's seq: its place in the journal, from 1, which names it (a doc.unlocate's closes lists seqs). */
  seq: number;
  /** The time of the append in milliseconds (events.at_ms), as the transaction's now() gave it. */
  atMs: number;
};

/**
 * Input to appendBodyInTx: an already assembled body. Both text fields are serialized JSON, stored unchanged; null
 * evidenceText means no evidence.
 */
export type EventBody = {
  scope: string;
  tier: Tier;
  stream: Stream;
  kind: string;
  subject: string;
  actor: string;
  entry: string;
  /** Payload JSON object text, at most 1 MiB UTF-8. Required blobs are read only from its top-level requires field (requiredBlobs). */
  payloadText: string;
  /** Evidence text: null or a JSON object, at most 256 KiB UTF-8. */
  evidenceText: string | null;
};

/** Two externally supplied write-transaction dependencies. Injection decouples appending from handles. */
type WriteTxDeps = {
  /**
   * Local time in milliseconds, called once per append for at_ms. A result that is not a non-negative safe integer
   * makes that append throw InvalidEvent.
   */
  readonly now: () => number;
  /** Check whether a blob exists; takes 64 lowercase hex characters. Handles use hasBlob from blobs.ts. */
  readonly hasBlob: (hash: string) => boolean;
};

const activeWrites = new WeakMap<WriteTx, boolean>();

/**
 * A write transaction: a journal.db connection already in BEGIN IMMEDIATE, plus injected clock and blob-existence checks.
 * appendInTx and appendBodyInTx accept this, not a handle.
 *
 * Acquire the write lock before reading: the projector may run only before the first append in the same transaction.
 * Running it later would advance its cursor over uncommitted rows that might be rolled back. hasAppended() supplies this flag to the projector.
 *
 * Construction requires a write transaction (BEGIN IMMEDIATE) already open on db. node:sqlite cannot distinguish IMMEDIATE transactions,
 * only whether one is open; absence throws InternalError. Use a WriteTx only for the transaction in which it was created, never after commit or rollback.
 */
export class WriteTx {
  readonly #db: DatabaseSync;
  /** See WriteTxDeps.now. */
  readonly now: () => number;
  /** See WriteTxDeps.hasBlob. */
  readonly hasBlob: (hash: string) => boolean;

  constructor(db: DatabaseSync, deps: WriteTxDeps) {
    if (!db.isTransaction) throw new InternalError("a WriteTx needs a journal.db connection inside BEGIN IMMEDIATE");
    this.#db = db;
    this.now = deps.now;
    this.hasBlob = deps.hasBlob;
  }

  get db(): DatabaseSync {
    if (!activeWrites.has(this) || !this.#db.isTransaction)
      throw new InternalError("an open write transaction is required");
    return this.#db;
  }

  hasAppended(): boolean {
    return activeWrites.get(this) === true;
  }
}

// ---------------------------------------------------------------------------
// Write transactions
// ---------------------------------------------------------------------------

/** Hook withWriteTx calls before commit. Operations place their crash point here (store.append uses append.inserted). */
type WriteTxHooks = { readonly beforeCommit?: () => void };

/**
 * Open a write transaction on db, run fn, and commit. Roll back and propagate errors if fn or a hook throws.
 *
 * - BEGIN IMMEDIATE takes the write lock before fn reads anything, so no other writer appends between fn's reads and commit.
 *   Do not start a read transaction and then write: if another process commits between them, the write keeps reporting "database locked".
 * - Wait for the write lock using the connection's busy timeout (5000 milliseconds). On expiry throw Busy; callers may retry as a fresh append.
 *   Translate SQLite BUSY from any step in the transaction to Busy as well, and a failure to read or write journal.db
 *   (a read-only truth/, a full disk, I/O) to StorageFailed (busyOr).
 *
 * Parameters: db is the journal.db connection and must not already have a transaction (nesting is a core bug: InternalError);
 * deps is WriteTxDeps; fn receives WriteTx and its result is returned unchanged; hooks.beforeCommit runs after fn returns, before COMMIT.
 * Throws Busy, StorageFailed, InternalError if db is already in a transaction, or fn/hook errors unchanged after
 * rollback.
 * Side effects: fn's writes persist after COMMIT (synchronous = FULL).
 */
export function withWriteTx<T>(
  db: DatabaseSync,
  deps: WriteTxDeps,
  fn: (tx: WriteTx) => T,
  hooks: WriteTxHooks = {},
): T {
  if (db.isTransaction) throw new InternalError("a transaction is already open on this journal.db connection");
  return withImmediateTransaction(
    db,
    () => {
      const tx = new WriteTx(db, deps);
      activeWrites.set(tx, false);
      try {
        const result = fn(tx);
        hooks.beforeCommit?.();
        return result;
      } finally {
        activeWrites.delete(tx);
      }
    },
    busyOr,
  );
}

/**
 * Apply withWriteTx to a handle connection: db is ctx.journal, now is the handle's injected clock, and hasBlob checks this data directory's truth/blobs.
 * ctx comes from StoreHandle.run and is valid only inside its callback. Otherwise identical to withWriteTx.
 */
export function withStoreWriteTx<T>(ctx: CallContext, fn: (tx: WriteTx) => T, hooks: WriteTxHooks = {}): T {
  const blobs = ctx.paths.blobs;
  return withWriteTx(ctx.journal, { now: ctx.now, hasBlob: (hash) => hasBlob(blobs, hash) }, fn, hooks);
}

/**
 * Translate SQLite BUSY to Busy and a failure to read or write journal.db to StorageFailed (storageFailed); leave
 * other errors unchanged.
 */
function busyOr(error: unknown): unknown {
  if (error instanceof StoreError) return error;
  if (sqliteErrcode(error) === SQLITE_BUSY)
    return new StoreError("Busy", "the database is locked by another writer; try again", { cause: error });
  return storageFailed(error, "journal.db") ?? error;
}

// ---------------------------------------------------------------------------
// store.append
// ---------------------------------------------------------------------------

const INPUT_FIELDS: ReadonlySet<string> = new Set([
  "scope",
  "tier",
  "stream",
  "kind",
  "subject",
  "actor",
  "entry",
  "payload",
  "evidence",
  "requires",
]);
const SQLITE_CONSTRAINT_CHECK = 275;

function checkInput(input: AppendInput): void {
  if (!isPlainJsonObject(input)) throw invalidEvent("the append input must be a plain object");
  checkKnownFields(input, INPUT_FIELDS, "the append input");
}

type EventFields = Omit<EventBody, "payloadText" | "evidenceText">;

function checkFields(input: EventFields): EventFields {
  return {
    scope: checkScope(input.scope),
    tier: checkTier(input.tier),
    stream: checkStream(input.stream),
    actor: checkActor(input.actor),
    entry: checkEntry(input.entry),
    kind: checkKind(input.kind),
    subject: checkString(input.subject, "subject"),
  };
}

export function storeAppend(ctx: CallContext, input: AppendInput): AppendReceipt {
  checkInput(input);
  const receipt = withStoreWriteTx(ctx, (tx) => appendFieldsInTx(tx, input), {
    beforeCommit: () => crashPoint("append.inserted"),
  });
  crashPoint("append.committed");
  return receipt;
}

export function appendInTx(tx: WriteTx, input: AppendInput): AppendReceipt {
  checkInput(input);
  return appendFieldsInTx(tx, input);
}

function appendFieldsInTx(tx: WriteTx, input: AppendInput): AppendReceipt {
  const fields = checkFields(input);
  if (fields.stream === "library" && tierOfId(fields.subject) !== fields.tier) {
    throw invalidEvent(`the subject's tier letter does not match tier ${fields.tier}`);
  }
  const { text: payloadText, blobs } = preparePayload(input.payload, input.requires);
  const evidenceText = input.evidence === undefined ? null : encodeJson(input.evidence, EVIDENCE_MAX_BYTES);
  return insertEvent(tx, { ...fields, payloadText, evidenceText }, blobs);
}

export function appendBodyInTx(tx: WriteTx, body: EventBody): AppendReceipt {
  if (typeof body !== "object" || body === null) throw invalidEvent("a body must be an object");
  const fields = checkFields(body);
  const { payloadText, evidenceText } = body;
  const blobs = requiredBlobs(payloadText);
  if (evidenceText !== null) parseObjectText(evidenceText, EVIDENCE_MAX_BYTES, "evidence");
  return insertEvent(tx, { ...fields, payloadText, evidenceText }, blobs);
}

function insertEvent(tx: WriteTx, body: EventBody, blobs: readonly string[]): AppendReceipt {
  if (!(tx instanceof WriteTx)) throw new InternalError("append needs a WriteTx");
  const db = tx.db;
  for (const blob of blobs) {
    if (!tx.hasBlob(blob)) {
      throw new StoreError("MissingBlob", `required blob ${blob} is not in the blob store`, { details: { blob } });
    }
  }
  const atMs = tx.now();
  if (!Number.isSafeInteger(atMs) || atMs < 0) {
    throw invalidEvent("the time of an append must be a non-negative integer of milliseconds");
  }
  const { scope, tier, stream, actor, entry, kind, subject, payloadText, evidenceText } = body;
  if (blobs.length) db.exec("SAVEPOINT append_event");
  try {
    const inserted = db
      .prepare(`INSERT INTO events(at_ms, scope, tier, stream, actor, entry, kind, subject, payload, evidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(atMs, scope, tier, stream, actor, entry, kind, subject, payloadText, evidenceText);
    const seq = Number(inserted.lastInsertRowid);
    if (blobs.length) {
      const insertRequire = db.prepare("INSERT INTO requires(seq, blob) VALUES (?, ?)");
      for (const blob of blobs) insertRequire.run(seq, blob);
      db.exec("RELEASE append_event");
    }
    activeWrites.set(tx, true);
    return { seq, atMs };
  } catch (error) {
    if (blobs.length && db.isTransaction) db.exec("ROLLBACK TO append_event; RELEASE append_event");
    if (error instanceof Error && "errcode" in error && error.errcode === SQLITE_CONSTRAINT_CHECK) {
      throw new StoreError("InvalidEvent", "the event violates a journal constraint", { cause: error });
    }
    throw error;
  }
}
