// Always lock the journal before the state database.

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
 * The trace stream has no projection. A change to this list, a reducer version, or replay's rules changes
 * cursor.reducers and rebuilds the projection from the journal on the next state read.
 */
export const REDUCERS: readonly Reducer[] = [registryReducer, libraryReducer];

/**
 * Catches up state.db and runs query in the same state.db transaction. Validate parameters before calling, so a
 * query error does not discard the projection work. The journal connection must not be in a transaction (use
 * readStateInWriteTx).
 */
export function readState<T>(ctx: CallContext, query: (state: DatabaseSync) => T): T {
  try {
    return projectAndQuery(ctx.journal, ctx.state, REDUCERS, query, ctx.observers?.projection);
  } catch (error) {
    throw stateError(error, ctx);
  }
}

/**
 * Reads caught-up state inside the caller's journal write transaction, before its first append. Commits state.db
 * independently: the projection reads only previously committed events, so its cursor cannot point to rows the
 * caller rolls back.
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
 * Corrupt only when state.db fails quick_check: the transaction also read journal.db, so a corruption error alone
 * does not say which file is damaged.
 */
function stateError(error: unknown, ctx: CallContext): unknown {
  return damagedDerived(error, ctx.paths.state, STATE_SCHEMA) ?? storageFailed(error, STATE_SCHEMA.file) ?? error;
}

// ---------------------------------------------------------------------------
// store.state
// ---------------------------------------------------------------------------

/** A 5-second state lock timeout throws Busy. Results are fresh plain objects that callers may modify. */
export type StateReader = {
  /** removed lists only inactive projects. */
  projects(query: ProjectsQuery): ProjectRecord[];
  /** Documents above maxTier are never visible, even with includeDeleted. */
  documents(query: DocumentsQuery): DocumentRecord[];
  /** All versions and locations, current and closed; a deleted document comes back with deleted true. */
  document(query: DocumentQuery): DocumentDetail | null;
};

type StateRunner = { run<T>(fn: (ctx: CallContext) => T): T };

/** Validating inside runner.run gives Closed precedence over invalid inputs, as in store.append. */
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

function checkProjectsQuery(query: unknown): ProjectsQuery {
  const fields = checkQueryObject(query, PROJECTS_QUERY_FIELDS, "projects");
  if (fields.removed !== undefined && typeof fields.removed !== "boolean") {
    throw new StoreError("InvalidEvent", "removed must be a boolean");
  }
  return { maxTier: checkTier(fields.maxTier), removed: fields.removed === true };
}

function checkDocumentsQuery(query: unknown): Required<DocumentsQuery> {
  const fields = checkQueryObject(query, DOCUMENTS_QUERY_FIELDS, "documents");
  const includeDeleted = fields.includeDeleted ?? false;
  if (typeof includeDeleted !== "boolean") throw new StoreError("InvalidEvent", "includeDeleted must be a boolean");
  return { scope: checkScope(fields.scope), maxTier: checkTier(fields.maxTier), includeDeleted };
}

function checkDocumentQuery(query: unknown): DocumentQuery {
  const fields = checkQueryObject(query, DOCUMENT_QUERY_FIELDS, "document");
  return { scope: checkScope(fields.scope), docId: checkDocId(fields.docId), maxTier: checkTier(fields.maxTier) };
}
