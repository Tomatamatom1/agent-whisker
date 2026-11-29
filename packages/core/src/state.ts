// Registers the reducers and runs state queries in a caught-up projection transaction.
// Write callers may read before their first append. Always lock the journal before the state database.

import type { DatabaseSync } from "node:sqlite";
import type { WriteTx } from "./append.ts";
import type { CallContext } from "./context.ts";
import { damagedDerived, storageFailed } from "./db.ts";
import { InternalError, StoreError } from "./errors.ts";
import { checkDocId, checkScope, checkTier } from "./ids.ts";
import {
  type DocumentDetail,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentsQuery,
  documentQuery,
  documentsQuery,
  libraryReducer,
} from "./reducers/library.ts";
import { type ProjectRecord, type ProjectsQuery, projectsQuery, registryReducer } from "./reducers/registry.ts";
import { projectAndQuery, projectInWriteTx, type Reducer } from "./replay.ts";
import { STATE_SCHEMA } from "./schema.ts";
import { checkQueryObject } from "./validation.ts";

/**
 * Reducers for registry and library events. The trace stream has no projection.
 * A change to this list, a reducer version, or replay's rules changes cursor.reducers
 * and causes the next state read to rebuild the projection from the journal.
 */
export const REDUCERS: readonly Reducer[] = [registryReducer, libraryReducer];

/**
 * Open a journal.db read transaction, catch up state.db, and run query in the same
 * state.db transaction before committing. Return query's value unchanged.
 *
 * ctx comes from StoreHandle.run and its journal connection must not be in a transaction.
 * query receives the state connection and must only read. Validate parameters first
 * so a query error does not discard the projection work.
 *
 * Writes projection rows and cursors, not the journal. Throw Busy on state lock
 * timeout (retryable), InternalError if the journal connection is already in a
 * transaction (use readStateInWriteTx), Corrupt naming the repair command when a
 * SQLite corruption error comes from a damaged state.db (stateError), StorageFailed
 * when state.db or journal.db cannot be read or written, or propagate the query's error.
 */
export function readState<T>(ctx: CallContext, query: (state: DatabaseSync) => T): T {
  try {
    return projectAndQuery(ctx.journal, ctx.state, REDUCERS, query, ctx.observers?.projection);
  } catch (error) {
    throw stateError(error, ctx);
  }
}

/**
 * Read caught-up state using the caller's journal.db write transaction, before its first append.
 * Pass the tx from withStoreWriteTx on ctx.journal; ctx and query are as in readState.
 * Throw InternalError after an append, for a different connection, or with no active
 * transaction. May throw Busy, Corrupt, StorageFailed as readState does, or propagate a query error.
 *
 * Commits state.db independently, leaving the caller to commit or roll back the
 * journal transaction. The projection reads only previously committed events, so
 * its cursor cannot end up pointing to rows that the caller rolls back.
 */
export function readStateInWriteTx<T>(tx: WriteTx, ctx: CallContext, query: (state: DatabaseSync) => T): T {
  if (tx.db !== ctx.journal) throw new InternalError("readStateInWriteTx needs a write transaction on this handle");
  try {
    return projectInWriteTx(tx, ctx.state, REDUCERS, query, ctx.observers?.projection);
  } catch (error) {
    throw stateError(error, ctx);
  }
}

/**
 * A state read's error as it is thrown: state.db's Corrupt, naming the repair command, when error is a SQLite
 * corruption error and state.db fails quick_check (damagedDerived; the transaction also read journal.db, so the
 * error alone does not say which file is damaged); StorageFailed of state.db for a failure to read or write that the
 * projector's own mapping left (storageFailed); otherwise error unchanged. Opens on a failure only.
 */
function stateError(error: unknown, ctx: CallContext): unknown {
  return damagedDerived(error, ctx.paths.state, STATE_SCHEMA) ?? storageFailed(error, STATE_SCHEMA.file) ?? error;
}

// ---------------------------------------------------------------------------
// store.state
// ---------------------------------------------------------------------------

/**
 * Read-only query methods on store.state. They check the handle (Closed or
 * MaintenanceInProgress), validate inputs (InvalidEvent), then query in the same
 * state.db transaction that catches up the projection. A 5-second state lock
 * timeout throws Busy. Results are fresh plain objects that callers may modify.
 */
export type StateReader = {
  /** List active projects in the maxTier view by scope; removed lists only inactive projects. */
  projects(query: ProjectsQuery): ProjectRecord[];
  /**
   * List documents in scope in the maxTier view by docId. includeDeleted includes
   * deleted documents; documents above maxTier are never visible.
   */
  documents(query: DocumentsQuery): DocumentRecord[];
  /**
   * Return a document with all versions by seq and all locations, current and closed,
   * including deleted documents with deleted set to true. Return null if it is not in
   * the maxTier view.
   */
  document(query: DocumentQuery): DocumentDetail | null;
};

/** The StoreHandle.run interface needed by createStateReader. */
type StateRunner = { run<T>(fn: (ctx: CallContext) => T): T };

/**
 * Create a frozen store.state reader. Each method checks the handle via runner.run,
 * then validates its inputs before readState. Checking inside run gives Closed
 * precedence over invalid inputs, as in store.append.
 */
export function createStateReader(runner: StateRunner): StateReader {
  return Object.freeze({
    projects: (query: ProjectsQuery) =>
      runner.run((ctx) => {
        const checked = checkProjectsQuery(query);
        return readState(ctx, (db) => projectsQuery(db, checked));
      }),
    documents: (query: DocumentsQuery) =>
      runner.run((ctx) => {
        const checked = checkDocumentsQuery(query);
        return readState(ctx, (db) => documentsQuery(db, checked));
      }),
    document: (query: DocumentQuery) =>
      runner.run((ctx) => {
        const checked = checkDocumentQuery(query);
        return readState(ctx, (db) => documentQuery(db, checked));
      }),
  });
}

// ---------------------------------------------------------------------------
// Query parameters
// ---------------------------------------------------------------------------

const PROJECTS_QUERY_FIELDS: ReadonlySet<string> = new Set(["maxTier", "removed"]);
const DOCUMENTS_QUERY_FIELDS: ReadonlySet<string> = new Set(["scope", "maxTier", "includeDeleted"]);
const DOCUMENT_QUERY_FIELDS: ReadonlySet<string> = new Set(["scope", "docId", "maxTier"]);

/** Validate store.state.projects parameters. Throw InvalidEvent for invalid input. */
function checkProjectsQuery(query: unknown): ProjectsQuery {
  const fields = checkQueryObject(query, PROJECTS_QUERY_FIELDS, "projects");
  if (fields.removed !== undefined && typeof fields.removed !== "boolean") {
    throw new StoreError("InvalidEvent", "removed must be a boolean");
  }
  return { maxTier: checkTier(fields.maxTier), removed: fields.removed === true };
}

/**
 * Validate store.state.documents input and return a new object with a boolean
 * includeDeleted. Throw InvalidEvent for a non-object, extra fields, an invalid
 * scope or maxTier, or a nonboolean includeDeleted.
 */
function checkDocumentsQuery(query: unknown): Required<DocumentsQuery> {
  const fields = checkQueryObject(query, DOCUMENTS_QUERY_FIELDS, "documents");
  const includeDeleted = fields.includeDeleted ?? false;
  if (typeof includeDeleted !== "boolean") throw new StoreError("InvalidEvent", "includeDeleted must be a boolean");
  return { scope: checkScope(fields.scope), maxTier: checkTier(fields.maxTier), includeDeleted };
}

/**
 * Validate store.state.document parameters. Throw InvalidEvent for a non-object,
 * extra fields, an invalid scope or maxTier, or a docId that is not a document ID.
 */
function checkDocumentQuery(query: unknown): DocumentQuery {
  const fields = checkQueryObject(query, DOCUMENT_QUERY_FIELDS, "document");
  return { scope: checkScope(fields.scope), docId: checkDocId(fields.docId), maxTier: checkTier(fields.maxTier) };
}
