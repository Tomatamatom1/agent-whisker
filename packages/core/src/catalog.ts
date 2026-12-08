// The library catalog: lists, counts, the MCP overview, and hiding a document. A list or count opens no blob: a listed
// size is the one the version declared.
import type { DatabaseSync } from "node:sqlite";
import { appendInTx, withStoreWriteTx } from "./append.ts";
import type { CallContext } from "./context.ts";
import { placeholders, requireCurrentVersion, withReadSnapshot } from "./db.ts";
import { asArgumentCheck, invalidArgument, StoreError } from "./errors.ts";
import { checkActor, checkDocId, checkEntry, checkScope, checkTier, type Tier } from "./ids.ts";
import {
  checkDocKinds,
  checkFolder,
  checkScopes,
  folderCondition,
  folderPrefix,
  normalizeTitle,
  onWindows,
  sourceFolder,
  TITLE_KEY_SQL,
} from "./library-filters.ts";
import { DOC_KINDS, type DocKind } from "./reducers/library.ts";
import { STATE_SCHEMA } from "./schema.ts";
import { readState, readStateInWriteTx } from "./state.ts";
import { checkIntegerFrom, checkQueryObject } from "./validation.ts";

/** Changes neither the version, blobs nor source file. */
export type SetDocumentDeletedInput = {
  scope: string;
  docId: string;
  maxTier: Tier;
  deleted: boolean;
  actor: string;
  entry: string;
};

export type SetDocumentDeletedResult = Pick<SetDocumentDeletedInput, "scope" | "docId" | "deleted"> & {
  changed: boolean;
};

const DOCUMENT_DELETE_FIELDS = new Set(["scope", "docId", "maxTier", "deleted", "actor", "entry"]);

/** Appends at the document's own tier, and nothing when the flag is already as asked. */
export function storeSetDocumentDeleted(ctx: CallContext, input: SetDocumentDeletedInput): SetDocumentDeletedResult {
  const { scope, docId, maxTier, deleted, actor, entry } = asArgumentCheck(() => {
    const fields = checkQueryObject(input, DOCUMENT_DELETE_FIELDS, "setDocumentDeleted");
    if (typeof fields.deleted !== "boolean") throw new StoreError("InvalidArgument", "deleted must be a boolean");
    return {
      scope: checkScope(fields.scope),
      docId: checkDocId(fields.docId),
      maxTier: checkTier(fields.maxTier),
      deleted: fields.deleted,
      actor: checkActor(fields.actor),
      entry: checkEntry(fields.entry),
    };
  });
  return withStoreWriteTx(ctx, (tx) => {
    const row = readStateInWriteTx(tx, ctx, (db) =>
      db
        .prepare("SELECT tier, deleted FROM documents WHERE scope = ? AND doc_id = ? AND max_tier = ?")
        .get(scope, docId, maxTier),
    );
    if (row === undefined) throw new StoreError("NoSuchDocument", `no visible document ${docId} in ${scope}`);
    const changed = (row.deleted === 1) !== deleted;
    if (changed) {
      appendInTx(tx, {
        scope,
        tier: checkTier(row.tier),
        stream: "library",
        subject: docId,
        actor,
        entry,
        kind: deleted ? "doc.delete" : "doc.restore",
        payload: {},
      });
    }
    return { docId, scope, deleted, changed };
  });
}

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/** No maximum: the limit only bounds one call, and the caller decides how much its task needs. */
const CATALOG_DEFAULT_LIMIT = 50;

export type CatalogQuery = {
  scopes: readonly string[];
  maxTier: Tier;
  docKinds?: readonly DocKind[];
  limit?: number;
  /** next from the previous result, unchanged. */
  after?: string;
  /** Matched in titles only, never document bodies (see catalogFilter). */
  title?: string;
  /**
   * As countBy folder prints it, or with the leading `~/` the instructions' map puts before user-scope folders. With
   * countBy folder or both, the groups are one level below it.
   */
  folder?: string;
  /**
   * Ignores limit and after. Every folder group is a folder to pass back as folder: the first two components of the
   * source's folder, or with folder, that folder and one more component.
   */
  countBy?: "kind" | "folder" | "both";
  /** Lists the documents doc.delete hid instead. The CLI's `catalog --removed`; MCP never passes it. */
  removed?: boolean;
};

type CatalogEntry = {
  docId: string;
  scope: string;
  /** The document's own tier, not the view's maxTier. */
  tier: Tier;
  docKind: DocKind;
  title: string;
  source: string;
  /** null when no version exists yet. */
  version: string | null;
  /** The size the version declared, not verified against blobs; 0 when no version exists yet. */
  bytes: number;
};

/** total ignores pagination. ignored is present only in count mode when limit or after was given. */
export type CatalogResult = {
  documents: CatalogEntry[];
  total: number;
  next?: string;
  byKind?: Record<string, number>;
  byFolder?: Record<string, number>;
  ignored?: string[];
};

// ---------------------------------------------------------------------------
// catalog
// ---------------------------------------------------------------------------

const CATALOG_FIELDS: ReadonlySet<string> = new Set([
  "scopes",
  "maxTier",
  "docKinds",
  "limit",
  "after",
  "title",
  "folder",
  "countBy",
  "removed",
]);

type CheckedCatalogQuery = {
  scopes: string[];
  maxTier: Tier;
  docKinds: DocKind[] | undefined;
  limit: number;
  after: { scope: string; docId: string } | null;
  title: string | undefined;
  folder: string | undefined;
  countBy: "kind" | "folder" | "both" | undefined;
  removed: boolean;
  ignored: string[];
};

/**
 * Paging with next never skips or repeats a document that stays visible throughout: the cursor is a position in
 * (scope, doc_id) order, not an offset.
 */
export function storeCatalog(ctx: CallContext, query: CatalogQuery): CatalogResult {
  const checked = asArgumentCheck(() => checkCatalogQuery(query));
  if (checked.title !== undefined)
    ctx.state.function(TITLE_KEY_SQL, { deterministic: true }, (title) => normalizeTitle(String(title)));
  return readState(ctx, (db) => {
    if (checked.countBy !== undefined) {
      const counts = catalogCounts(db, checked, onWindows(ctx));
      return checked.ignored.length === 0 ? counts : { ...counts, ignored: checked.ignored };
    }
    const { rows, total } = catalogRows(db, checked, onWindows(ctx));
    const documents = rows.slice(0, checked.limit);
    const last = documents.at(-1);
    return {
      documents,
      total,
      ...(rows.length > checked.limit && last !== undefined ? { next: `${last.scope} ${last.docId}` } : {}),
    };
  });
}

/** after's scope need not be in scopes: it is only a position in (scope, docId) byte order. */
function checkCatalogQuery(query: unknown): CheckedCatalogQuery {
  const fields = checkQueryObject(query, CATALOG_FIELDS, "catalog");
  const scopes = checkScopes(fields.scopes);
  const maxTier = checkTier(fields.maxTier);
  const docKinds = checkDocKinds(fields.docKinds);
  const limit = checkIntegerFrom(fields.limit, "limit", 1, CATALOG_DEFAULT_LIMIT);
  let after: CheckedCatalogQuery["after"] = null;
  if (fields.after !== undefined) {
    const parts = typeof fields.after === "string" ? fields.after.split(" ") : [];
    if (parts.length !== 2) throw invalidArgument("after must be '<scope> <docId>' as returned in next");
    try {
      after = { scope: checkScope(parts[0]), docId: checkDocId(parts[1]) };
    } catch (cause) {
      throw new StoreError("InvalidArgument", "after must be '<scope> <docId>' as returned in next", { cause });
    }
  }
  const title = fields.title;
  if (
    title !== undefined &&
    (typeof title !== "string" ||
      !title.trim() ||
      title.includes("\0") ||
      !title.isWellFormed() ||
      Buffer.byteLength(title) > 1024)
  )
    throw invalidArgument("title must be a non-empty string of at most 1024 UTF-8 bytes");
  const countBy = fields.countBy;
  if (countBy !== undefined && countBy !== "kind" && countBy !== "folder" && countBy !== "both")
    throw invalidArgument("countBy must be kind, folder or both");
  const ignored =
    countBy === undefined ? [] : (["limit", "after"] as const).filter((name) => fields[name] !== undefined);
  if (fields.removed !== undefined && typeof fields.removed !== "boolean")
    throw invalidArgument("removed must be a boolean");
  return {
    removed: fields.removed === true,
    scopes,
    maxTier,
    docKinds,
    limit,
    after,
    title: title?.trim(),
    folder: checkFolder(fields.folder),
    countBy,
    ignored,
  };
}

/**
 * Both groupings run in the caller's state transaction, so the two maps count the same rows. SQLite's length and substr
 * both count characters, so the offsets agree.
 */
function catalogCounts(db: DatabaseSync, query: CheckedCatalogQuery, windows: boolean): CatalogResult {
  const filter = catalogFilter(query, windows);
  const grouped = (sql: string, params: (string | number)[]) =>
    Object.fromEntries(
      db
        .prepare(sql)
        .all(...params)
        .map((row) => [String(row.bucket), Number(row.n)]),
    );
  const byKind =
    query.countBy === "folder"
      ? undefined
      : {
          note: 0,
          paper: 0,
          web: 0,
          skill: 0,
          ...grouped(
            `SELECT d.doc_kind AS bucket, count(*) AS n FROM documents d ${filter.sql} GROUP BY bucket ORDER BY bucket`,
            filter.params,
          ),
        };
  if (windows) db.function(FOLDER_SQL, { deterministic: true }, (source) => sourceFolder(String(source), true));
  const top = windows
    ? `${FOLDER_SQL}(d.source)`
    : `CASE WHEN instr(d.source, '/') = 0 THEN ''
    WHEN instr(substr(d.source, instr(d.source, '/') + 1), '/') = 0 THEN substr(d.source, 1, instr(d.source, '/') - 1)
    ELSE substr(d.source, 1, instr(d.source, '/') + instr(substr(d.source, instr(d.source, '/') + 1), '/') - 1) END`;
  const below = query.folder;
  const prefix = below === undefined ? "" : folderPrefix(below, windows);
  const sep = prefix.slice(-1);
  const byFolder =
    query.countBy === "kind"
      ? undefined
      : below === undefined
        ? grouped(
            `SELECT ${top} AS bucket, count(*) AS n FROM documents d ${filter.sql} GROUP BY bucket ORDER BY bucket`,
            filter.params,
          )
        : grouped(
            `SELECT CASE WHEN instr(rest, ?) = 0 THEN ? ELSE ? || substr(rest, 1, instr(rest, ?) - 1) END AS bucket,
                    count(*) AS n
               FROM (SELECT substr(d.source, length(?) + 1) AS rest FROM documents d ${filter.sql})
              GROUP BY bucket ORDER BY bucket`,
            [sep, prefix.slice(0, -1), prefix, sep, prefix, ...filter.params],
          );
  return {
    documents: [],
    total: Object.values(byKind ?? byFolder ?? {}).reduce((sum, n) => sum + n, 0),
    ...(byKind === undefined ? {} : { byKind }),
    ...(byFolder === undefined ? {} : { byFolder }),
  };
}

const FOLDER_SQL = "agent_whisker_folder";

/**
 * A title matches literally (ASCII case-insensitive) or by normalizeTitle form. The second arm finds "Orchard Handbook"
 * in a PDF titled by its file stem orchard-handbook, which lower() misses (it folds ASCII only and keeps separators). A
 * one-character form is left to the literal arm: C++ and C# normalise to c, which would match nearly every title.
 */
function catalogFilter(query: CheckedCatalogQuery, windows: boolean): { sql: string; params: (string | number)[] } {
  const params: (string | number)[] = [query.maxTier, ...query.scopes];
  let sql = `WHERE d.max_tier = ? AND d.deleted = ${query.removed ? 1 : 0} AND d.scope IN (${placeholders(query.scopes.length)})`;
  if (query.docKinds !== undefined) {
    sql += ` AND d.doc_kind IN (${placeholders(query.docKinds.length)})`;
    params.push(...query.docKinds);
  }
  if (query.folder !== undefined) {
    const folder = folderCondition("d.source", query.folder, windows);
    sql += ` AND ${folder.sql}`;
    params.push(...folder.params);
  }
  if (query.title !== undefined) {
    const key = normalizeTitle(query.title);
    const normalised = [...key].length >= 2 ? ` OR instr(${TITLE_KEY_SQL}(d.title), ?) > 0` : "";
    sql += ` AND (instr(lower(d.title), lower(?)) > 0${normalised})`;
    params.push(query.title, ...(normalised === "" ? [] : [key]));
  }
  return { sql, params };
}

/**
 * Reads limit + 1 rows: the extra one says there are more. The ORDER BY matches the (max_tier, scope, doc_id) primary
 * key, so its index serves it. bytes is the size the doc.version declared, not checked against blobs, which would read
 * the whole text of every listed entry.
 */
function catalogRows(
  db: DatabaseSync,
  query: CheckedCatalogQuery,
  windows: boolean,
): { rows: CatalogEntry[]; total: number } {
  const filter = catalogFilter(query, windows);
  const params = filter.params;
  let sql = `SELECT d.doc_id, d.scope, d.tier, d.doc_kind, d.title, d.source, d.current_version, v.bytes
      FROM documents d
      LEFT JOIN versions v
        ON v.max_tier = d.max_tier AND v.scope = d.scope AND v.doc_id = d.doc_id AND v.version = d.current_version
     ${filter.sql}`;
  // Before the cursor applies, so total holds even on an empty page.
  const total = Number(db.prepare(`SELECT count(*) AS n FROM (${sql})`).get(...params)?.n);
  if (query.after !== null) {
    sql += " AND (d.scope, d.doc_id) > (?, ?)";
    params.push(query.after.scope, query.after.docId);
  }
  sql += " ORDER BY d.scope, d.doc_id LIMIT ?";
  params.push(query.limit + 1);
  const rows = db
    .prepare(sql)
    .all(...params)
    .map((row) => {
      const version = row.current_version === null ? null : String(row.current_version);
      return {
        docId: String(row.doc_id),
        scope: String(row.scope),
        tier: row.tier as Tier,
        docKind: row.doc_kind as DocKind,
        title: String(row.title),
        source: String(row.source),
        version,
        bytes: version === null || row.bytes === null ? 0 : Number(row.bytes),
      };
    });
  return { rows, total };
}

// ---------------------------------------------------------------------------
// store.libraryOverview
// ---------------------------------------------------------------------------

/**
 * folders counts user-scope documents only: a project's labels are relative to its root, so one name such as `docs`
 * summed over both would name no single place on disk.
 */
export type LibraryOverview = {
  documents: number;
  userDocuments: number;
  byKind: Record<DocKind, number>;
  folders: { folder: string; documents: number }[];
};

/**
 * Not restricted to the current project: the map helps agents decide whether searching is worthwhile at all.
 * Reads state.db as it stands, without catching up the projector: MCP initialize computes this every session and must
 * not wait up to 5 seconds for the projector's write lock. The background service catches up each round, and a rough
 * map tolerates being one round behind.
 */
export function storeLibraryOverview(ctx: CallContext): LibraryOverview {
  const db = ctx.state;
  return withReadSnapshot(db, () => {
    requireCurrentVersion(db, STATE_SCHEMA);
    const counts = new Map<string, number>();
    const windows = onWindows(ctx);
    const byKind = Object.fromEntries(DOC_KINDS.map((kind) => [kind, 0])) as Record<DocKind, number>;
    let documents = 0;
    let userDocuments = 0;
    for (const row of db
      .prepare(
        `SELECT d.source, d.scope, d.doc_kind FROM documents d
          WHERE d.max_tier = 'personal' AND d.deleted = 0 AND d.current_version IS NOT NULL
            AND (d.scope = 'user' OR EXISTS (
              SELECT 1 FROM projects p WHERE p.scope = d.scope AND p.max_tier = d.max_tier AND p.removed = 0))`,
      )
      .all()) {
      // The library reducer stores only DOC_KINDS values, as catalogRows also assumes.
      byKind[row.doc_kind as DocKind]++;
      documents++;
      if (row.scope !== "user") continue;
      userDocuments++;
      const folder = sourceFolder(String(row.source), windows);
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
    const folders = [...counts.entries()]
      .map(([folder, count]) => ({ folder, documents: count }))
      .sort((a, b) => b.documents - a.documents || (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0));
    return { documents, userDocuments, byKind, folders };
  });
}
