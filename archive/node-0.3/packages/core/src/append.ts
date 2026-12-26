// Sole entry point for appending events. Callers may append repeatedly in one write transaction; projection reads
// must precede writes to preserve lock ordering.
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

/** Callers never set the seq or the time. */
export type AppendInput = {
  scope: string;
  tier: Tier;
  stream: Stream;
  /** Unknown kinds are accepted so old versions can store newer kinds. */
  kind: string;
  /** For the library stream, a document ID whose tier letter matches tier. */
  subject: string;
  actor: string;
  entry: string;
  /** Must not contain a requires field. */
  payload: Readonly<Record<string, unknown>>;
  evidence?: Readonly<Record<string, unknown>>;
  /** Sorted and deduplicated into payload's top-level requires field. */
  requires?: readonly string[];
};

export type AppendReceipt = {
  seq: number;
  atMs: number;
};

/** Both text fields are serialized JSON, stored unchanged. */
export type EventBody = {
  scope: string;
  tier: Tier;
  stream: Stream;
  kind: string;
  subject: string;
  actor: string;
  entry: string;
  /** Required blobs are read only from its top-level requires field. */
  payloadText: string;
  evidenceText: string | null;
};

type WriteTxDeps = {
  readonly now: () => number;
  readonly hasBlob: (hash: string) => boolean;
};

const activeWrites = new WeakMap<WriteTx, boolean>();

/**
 * The projector may run only before the first append in the same transaction: later, it would advance its cursor
 * over uncommitted rows that might be rolled back. hasAppended() tells it. node:sqlite cannot tell an IMMEDIATE
 * transaction from another, only whether one is open. Never use a WriteTx after its transaction ends.
 */
export class WriteTx {
  readonly #db: DatabaseSync;
  readonly now: () => number;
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

type WriteTxHooks = { readonly beforeCommit?: () => void };

/**
 * BEGIN IMMEDIATE takes the write lock before fn reads anything, so no other writer appends between fn's reads and
 * commit. Never start a read transaction and then write: if another process commits in between, the write keeps
 * reporting "database locked". Busy is retryable as a fresh append.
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

/** ctx is valid only inside StoreHandle.run's callback. */
export function withStoreWriteTx<T>(ctx: CallContext, fn: (tx: WriteTx) => T, hooks: WriteTxHooks = {}): T {
  const blobs = ctx.paths.blobs;
  return withWriteTx(ctx.journal, { now: ctx.now, hasBlob: (hash) => hasBlob(blobs, hash) }, fn, hooks);
}

function busyOr(error: unknown): unknown {
  if (error instanceof StoreError) return error;
  if (sqliteErrcode(error) === SQLITE_BUSY)
    return new StoreError("Busy", "the database is locked by another writer; try again", { cause: error });
  return storageFailed(error, "journal.db") ?? error;
}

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
